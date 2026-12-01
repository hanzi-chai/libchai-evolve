/**
 * 方案无关的多样化精英解池（SolutionPool）：
 * - 以官方评分器（score.ts）独立验算的精确目标值为唯一入池准绳；
 * - 使用通用行级/键值对归一化汉明距离实施确定性拥挤替换（Deterministic Crowding），
 *   在始终锁定历史全局最优解的同时，保留多个不同盆地的高质量解，供多核热启动精修与深水破壁使用；
 * - 全程持久化到 `run_dir/solutions/pool.json`，实时同步全局最优解到 `run_dir/champion/`。
 */

import fs from "node:fs";
import path from "node:path";
import { isObjectiveBetter, orientMetric } from "./problem.ts";
import type {
  Direction,
  ProblemConfig,
  SolutionImprovementEvent,
  SolutionPoolState,
  SolutionRecord,
} from "./types.ts";
import {
  ensureDir,
  formatDurationSecs,
  nowTimestamp,
  readJsonIfExists,
  sha256Hex,
  writeJsonAtomic,
} from "./utils.ts";

interface ParsedSolutionSignature {
  isKv: boolean;
  kv: Map<string, string>;
  lines: Set<string>;
}

function normalizeSolutionText(raw: string): string {
  return raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .join("\n");
}

function parseSignature(normalized: string): ParsedSolutionSignature {
  const rows = normalized ? normalized.split("\n") : [];
  const kv = new Map<string, string>();
  let tabRows = 0;
  for (const row of rows) {
    const idx = row.indexOf("\t");
    if (idx > 0) {
      tabRows += 1;
      kv.set(row.slice(0, idx), row.slice(idx + 1));
    }
  }
  const isKv = rows.length > 0 && tabRows >= rows.length * 0.8 && kv.size > 0;
  return { isKv, kv, lines: new Set(rows) };
}

/** 方案无关的结构距离：TSV 键值映射使用归一化汉明距离，否则使用行集合 Jaccard 距离，返回 [0, 1] */
export function computeSolutionDistance(a: ParsedSolutionSignature, b: ParsedSolutionSignature): number {
  if (a.isKv && b.isKv) {
    let diff = 0;
    let total = 0;
    for (const [k, va] of a.kv.entries()) {
      total += 1;
      if (b.kv.get(k) !== va) diff += 1;
    }
    for (const k of b.kv.keys()) {
      if (!a.kv.has(k)) {
        total += 1;
        diff += 1;
      }
    }
    return total > 0 ? diff / total : 0;
  }
  let inter = 0;
  for (const line of a.lines) {
    if (b.lines.has(line)) inter += 1;
  }
  const union = a.lines.size + b.lines.size - inter;
  return union > 0 ? 1 - inter / union : 0;
}

/** 计算磁盘上两个解文件的方案无关归一化结构距离（0=完全相同，1=完全不同） */
export function computeSolutionFileDistance(pathA: string, pathB: string): number | null {
  try {
    if (!fs.existsSync(pathA) || !fs.existsSync(pathB)) return null;
    const sigA = parseSignature(normalizeSolutionText(fs.readFileSync(pathA, "utf-8")));
    const sigB = parseSignature(normalizeSolutionText(fs.readFileSync(pathB, "utf-8")));
    return Math.round(computeSolutionDistance(sigA, sigB) * 10000) / 10000;
  } catch {
    return null;
  }
}

export interface AdmitSolutionOptions {
  solutionPath: string;
  objective: number;
  metrics: Record<string, number>;
  sourceAlgorithmId: string;
  sourceAlgorithmName: string;
  sourceMode: "cold" | "warm" | "eval";
  parentSolutionId?: string;
  seed: number;
  elapsedWallSecs: number;
}

export interface AdmitSolutionResult {
  admitted: boolean;
  isNewBest: boolean;
  duplicate: boolean;
  record?: SolutionRecord;
  previousBestObjective: number | null;
}

export class SolutionPool {
  readonly runDir: string;
  readonly problem: ProblemConfig;
  readonly solutionsDir: string;
  /** 始终仅保留当前在池活跃解的同步目录，专供支持 `--init-dir` 的多解交叉/共识算法读取 */
  readonly activePoolDir: string;
  readonly poolPath: string;
  readonly championArtifactPath: string;
  readonly championMetaPath: string;
  readonly direction: Direction;
  readonly poolSize: number;
  readonly minCrowdingDistance: number;
  /** 若设置，则本实例仅做只读查询，`admit()` 通过原子文件投递至该队列目录，避免与后台守护进程写冲突 */
  readonly inboxDir?: string;

  totalEvaluated = 0;
  totalAdmitted = 0;
  bestSolutionId: string | null = null;
  bestObjective: number | null = null;
  lastImprovedWallSecs = 0;
  solutions: SolutionRecord[] = [];
  improvements: SolutionImprovementEvent[] = [];

  private seqCounter = 0;
  private readonly sigCache = new Map<string, ParsedSolutionSignature>();

  constructor(opts: {
    runDir: string;
    problem: ProblemConfig;
    poolSize?: number;
    minCrowdingDistance?: number;
    inboxDir?: string;
  }) {
    this.runDir = path.resolve(opts.runDir);
    this.problem = opts.problem;
    this.direction = opts.problem.objective.direction;
    this.poolSize = Math.max(4, opts.poolSize ?? 24);
    this.minCrowdingDistance = opts.minCrowdingDistance ?? 0.03;
    this.inboxDir = opts.inboxDir ? path.resolve(opts.inboxDir) : undefined;
    this.solutionsDir = path.join(this.runDir, "solutions");
    this.activePoolDir = path.join(this.solutionsDir, "active_pool");
    this.poolPath = path.join(this.solutionsDir, "pool.json");
    const artName = opts.problem.verifier.artifactFilename ?? "best_solution.txt";
    this.championArtifactPath = path.join(this.runDir, "champion", artName);
    this.championMetaPath = path.join(this.runDir, "champion", "best_solution_meta.json");
    ensureDir(this.solutionsDir);
    ensureDir(this.activePoolDir);
    if (this.inboxDir) ensureDir(this.inboxDir);
    this.loadIfExists();
    if (!this.inboxDir) {
      this.syncActivePoolDir();
    }
  }

  private loadIfExists(): void {
    const raw = readJsonIfExists<SolutionPoolState>(this.poolPath);
    if (!raw) return;
    this.totalEvaluated = Number(raw.totalEvaluated ?? 0);
    this.totalAdmitted = Number(raw.totalAdmitted ?? 0);
    this.bestSolutionId = raw.bestSolutionId ?? null;
    this.bestObjective = typeof raw.bestObjective === "number" ? raw.bestObjective : null;
    this.lastImprovedWallSecs = Number(raw.lastImprovedWallSecs ?? 0);
    this.solutions = Array.isArray(raw.solutions)
      ? raw.solutions.filter((s) => s && typeof s.filePath === "string" && fs.existsSync(s.filePath))
      : [];
    this.improvements = Array.isArray(raw.improvements) ? raw.improvements : [];
    this.seqCounter = this.totalAdmitted;
    this.sortSolutions();
    for (const s of this.solutions) {
      this.getSignature(s);
    }
  }

  save(): void {
    ensureDir(this.solutionsDir);
    const payload: SolutionPoolState = {
      schemaVersion: 1,
      problemName: this.problem.name,
      direction: this.direction,
      poolSize: this.poolSize,
      totalEvaluated: this.totalEvaluated,
      totalAdmitted: this.totalAdmitted,
      bestSolutionId: this.bestSolutionId,
      bestObjective: this.bestObjective,
      lastImprovedWallSecs: this.lastImprovedWallSecs,
      solutions: this.solutions,
      improvements: this.improvements,
    };
    writeJsonAtomic(this.poolPath, payload);
  }

  private sortSolutions(): void {
    this.solutions.sort((a, b) => {
      const oa = orientMetric(this.direction, a.objective);
      const ob = orientMetric(this.direction, b.objective);
      if (oa !== ob) return oa - ob;
      return a.elapsedWallSecs - b.elapsedWallSecs || a.id.localeCompare(b.id);
    });
  }

  private getSignature(rec: SolutionRecord): ParsedSolutionSignature {
    const cached = this.sigCache.get(rec.id);
    if (cached) return cached;
    const raw = fs.existsSync(rec.filePath) ? fs.readFileSync(rec.filePath, "utf-8") : "";
    const sig = parseSignature(normalizeSolutionText(raw));
    this.sigCache.set(rec.id, sig);
    return sig;
  }

  get size(): number {
    return this.solutions.length;
  }

  bestSolution(): SolutionRecord | null {
    return this.solutions.length > 0 ? this.solutions[0] : null;
  }

  /** 将经官方评分器验算合法的候选解尝试纳入多样化精英解池 */
  admit(opts: AdmitSolutionOptions): AdmitSolutionResult {
    const prevBest = this.bestObjective;
    if (!fs.existsSync(opts.solutionPath)) {
      return { admitted: false, isNewBest: false, duplicate: false, previousBestObjective: prevBest };
    }

    // 只读代理模式：将官方验算解原子投递到 inboxDir，由唯一主写者（foundry-daemon）统一入池，杜绝并发覆盖
    if (this.inboxDir) {
      const artDir = path.join(this.inboxDir, "artifacts");
      ensureDir(artDir);
      const ext = path.extname(this.championArtifactPath) || ".txt";
      const token = `${Date.now()}_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
      const stagedPath = path.join(artDir, `sol_${token}${ext}`);
      fs.copyFileSync(opts.solutionPath, stagedPath);
      writeJsonAtomic(path.join(this.inboxDir, `admit_${token}.json`), {
        ...opts,
        solutionPath: stagedPath,
      });
      const isNewBest =
        this.bestObjective === null || isObjectiveBetter(this.direction, opts.objective, this.bestObjective);
      if (isNewBest) this.bestObjective = opts.objective;
      return { admitted: true, isNewBest, duplicate: false, previousBestObjective: prevBest };
    }

    this.totalEvaluated += 1;

    const rawText = fs.readFileSync(opts.solutionPath, "utf-8");
    const normalized = normalizeSolutionText(rawText);
    const hash = sha256Hex(normalized);

    // 完全相同解去重
    if (this.solutions.some((s) => s.hash === hash)) {
      return { admitted: false, isNewBest: false, duplicate: true, previousBestObjective: prevBest };
    }

    const candSig = parseSignature(normalized);
    const isNewBest =
      this.bestObjective === null || isObjectiveBetter(this.direction, opts.objective, this.bestObjective);

    // 决定是否入池以及替换槽位（确定性拥挤替换，保证多盆地多样性与全局最优永不丢失）
    let replaceIndex = -1;
    if (this.solutions.length < this.poolSize) {
      replaceIndex = this.solutions.length;
    } else {
      let nearestIdx = -1;
      let nearestDist = Number.POSITIVE_INFINITY;
      for (let i = 0; i < this.solutions.length; i++) {
        const d = computeSolutionDistance(candSig, this.getSignature(this.solutions[i]));
        if (d < nearestDist) {
          nearestDist = d;
          nearestIdx = i;
        }
      }

      if (nearestIdx >= 0 && nearestDist < this.minCrowdingDistance) {
        // 与已有盆地非常接近：仅当严格优于近邻时原地升级替换
        if (isObjectiveBetter(this.direction, opts.objective, this.solutions[nearestIdx].objective)) {
          replaceIndex = nearestIdx;
        } else {
          return { admitted: false, isNewBest: false, duplicate: false, previousBestObjective: prevBest };
        }
      } else {
        // 全新盆地：只要严格优于池中最差解即可替换最差解
        const worstIdx = this.solutions.length - 1;
        if (isObjectiveBetter(this.direction, opts.objective, this.solutions[worstIdx].objective)) {
          replaceIndex = worstIdx;
        } else {
          return { admitted: false, isNewBest: false, duplicate: false, previousBestObjective: prevBest };
        }
      }
    }

    this.seqCounter += 1;
    this.totalAdmitted += 1;
    const objTag = String(opts.objective).replace(/[^0-9a-zA-Z.-]/g, "_");
    const id = `sol_${String(this.seqCounter).padStart(4, "0")}_${objTag}`;
    const ext = path.extname(this.championArtifactPath) || ".txt";
    const destPath = path.join(this.solutionsDir, `${id}${ext}`);
    fs.copyFileSync(opts.solutionPath, destPath);

    const rec: SolutionRecord = {
      id,
      objective: opts.objective,
      metrics: { ...opts.metrics },
      filePath: destPath,
      hash,
      sourceAlgorithmId: opts.sourceAlgorithmId,
      sourceAlgorithmName: opts.sourceAlgorithmName,
      sourceMode: opts.sourceMode,
      parentSolutionId: opts.parentSolutionId,
      seed: opts.seed,
      elapsedWallSecs: Math.round(opts.elapsedWallSecs * 10) / 10,
      foundAt: nowTimestamp(),
    };
    this.sigCache.set(rec.id, candSig);

    if (replaceIndex >= this.solutions.length) {
      this.solutions.push(rec);
    } else {
      this.solutions[replaceIndex] = rec;
    }
    this.sortSolutions();

    const top = this.solutions[0];
    this.bestSolutionId = top.id;
    this.bestObjective = top.objective;

    if (isNewBest) {
      this.lastImprovedWallSecs = rec.elapsedWallSecs;
      this.improvements.push({
        elapsedWallSecs: rec.elapsedWallSecs,
        objective: rec.objective,
        solutionId: rec.id,
        algorithmId: rec.sourceAlgorithmId,
        algorithmName: rec.sourceAlgorithmName,
        mode: rec.sourceMode,
        timestamp: rec.foundAt,
      });
      this.syncChampionSolution(top);
    }

    this.syncActivePoolDir();
    this.save();
    return { admitted: true, isNewBest, duplicate: false, record: rec, previousBestObjective: prevBest };
  }

  /** 消费跨进程投递到 inboxDir 的官方验算解（仅由唯一主写者调用） */
  drainInbox(inboxDir: string): number {
    if (!fs.existsSync(inboxDir)) return 0;
    const files = fs
      .readdirSync(inboxDir)
      .filter((f) => f.startsWith("admit_") && f.endsWith(".json"))
      .sort();
    let processed = 0;
    for (const f of files) {
      const fp = path.join(inboxDir, f);
      const payload = readJsonIfExists<AdmitSolutionOptions>(fp);
      try {
        fs.unlinkSync(fp);
      } catch {
        // 忽略并发清理异常
      }
      if (!payload || typeof payload.solutionPath !== "string") continue;
      this.admit(payload);
      processed += 1;
      try {
        if (payload.solutionPath.startsWith(path.join(path.resolve(inboxDir), "artifacts"))) {
          fs.unlinkSync(payload.solutionPath);
        }
      } catch {
        // 忽略临时副本清理异常
      }
    }
    return processed;
  }

  /** 将当前在池活跃解同步到只读快照目录 `solutions/active_pool/`，供支持 `--init-dir` 的多解求解器读取 */
  syncActivePoolDir(): void {
    try {
      ensureDir(this.activePoolDir);
      const ext = path.extname(this.championArtifactPath) || ".txt";
      const keep = new Set<string>();
      for (let i = 0; i < this.solutions.length; i++) {
        const rec = this.solutions[i];
        if (!fs.existsSync(rec.filePath)) continue;
        const fname = `rank_${String(i + 1).padStart(2, "0")}_${rec.id}${ext}`;
        keep.add(fname);
        const dest = path.join(this.activePoolDir, fname);
        if (!fs.existsSync(dest)) {
          fs.copyFileSync(rec.filePath, dest);
        }
      }
      for (const f of fs.readdirSync(this.activePoolDir)) {
        if (!keep.has(f)) {
          fs.rmSync(path.join(this.activePoolDir, f), { force: true });
        }
      }
    } catch {
      // 同步活跃目录失败不影响主解池入池
    }
  }

  /** 将当前全局最优解原子写入 champion 目录 */
  syncChampionSolution(rec: SolutionRecord): void {
    ensureDir(path.dirname(this.championArtifactPath));
    const tmp = `${this.championArtifactPath}.tmp`;
    fs.copyFileSync(rec.filePath, tmp);
    fs.renameSync(tmp, this.championArtifactPath);
    writeJsonAtomic(this.championMetaPath, {
      ...rec,
      championArtifactPath: this.championArtifactPath,
      updatedAt: nowTimestamp(),
    });
  }

  /** 按策略从精英解池抽取热启动父解（用于多核深水精修与破壁） */
  sampleForWarmStart(strategy: "best" | "tournament" | "diverse"): SolutionRecord | null {
    const n = this.solutions.length;
    if (n === 0) return null;
    if (n === 1 || strategy === "best") return this.solutions[0];
    if (strategy === "tournament") {
      let picked = this.solutions[Math.floor(Math.random() * n)];
      for (let k = 0; k < 2; k++) {
        const cand = this.solutions[Math.floor(Math.random() * n)];
        if (isObjectiveBetter(this.direction, cand.objective, picked.objective)) {
          picked = cand;
        }
      }
      return picked;
    }
    // diverse：优先从前半池或较远盆地中均匀采样，防止所有核塌缩到同一局部坑
    const span = Math.min(n, Math.max(4, Math.ceil(n * 0.75)));
    return this.solutions[Math.floor(Math.random() * span)];
  }

  /** 为给定主父解挑选一个「结构距离最远」的异盆地配偶解（供 `--init-mate` 跨盆地交叉/路径重连使用） */
  sampleDistinctMate(primaryId: string): SolutionRecord | null {
    if (this.solutions.length < 2) return null;
    const primary = this.solutions.find((s) => s.id === primaryId) ?? this.solutions[0];
    const primarySig = this.getSignature(primary);
    const others = this.solutions
      .filter((s) => s.id !== primary.id)
      .map((s) => ({ rec: s, dist: computeSolutionDistance(primarySig, this.getSignature(s)) }))
      .sort((a, b) => b.dist - a.dist);
    if (others.length === 0) return null;
    const topK = Math.min(3, others.length);
    return others[Math.floor(Math.random() * topK)].rec;
  }

  /** 计算池内平均成对结构距离（用于衡量盆地多样性） */
  averagePairwiseDistance(): number {
    const n = this.solutions.length;
    if (n < 2) return 0;
    let sum = 0;
    let pairs = 0;
    const limit = Math.min(n, 12);
    for (let i = 0; i < limit; i++) {
      const sa = this.getSignature(this.solutions[i]);
      for (let j = i + 1; j < limit; j++) {
        sum += computeSolutionDistance(sa, this.getSignature(this.solutions[j]));
        pairs += 1;
      }
    }
    return pairs > 0 ? Math.round((sum / pairs) * 1000) / 1000 : 0;
  }

  /** 生成面向 Agent 提示词与 Markdown 报告的中文解池摘要 */
  formatSummary(nowWallSecs: number, maxRows = 6): string {
    const best = this.bestSolution();
    if (!best) return "（解池为空，尚未获得有效解）";
    const stagnantSecs = Math.max(0, nowWallSecs - this.lastImprovedWallSecs);
    const avgDist = this.averagePairwiseDistance();
    const lines = [
      `- **历史全局最优解**：\`${best.id}\` | 目标=\`${best.objective}\` | 来源=\`${best.sourceAlgorithmId}\`（${best.sourceAlgorithmName}, mode=${best.sourceMode}）| 发现于 \`${formatDurationSecs(best.elapsedWallSecs)}\` | 文件=\`${best.filePath}\``,
      `- **解池状态**：在池 ${this.solutions.length}/${this.poolSize} 个不同盆地解 | 累计验算 ${this.totalEvaluated} 次、入池 ${this.totalAdmitted} 次 | 平均结构距离=${(avgDist * 100).toFixed(1)}% | 距上次破纪录已过 \`${formatDurationSecs(stagnantSecs)}\` | 活跃解目录=\`${this.activePoolDir}\``,
    ];
    const topList = this.solutions.slice(0, maxRows).map((s, idx) => {
      const distToBest =
        idx === 0
          ? "0.0%"
          : `${(computeSolutionDistance(this.getSignature(best), this.getSignature(s)) * 100).toFixed(1)}%`;
      return `  ${idx + 1}. \`${s.id}\` 目标=${s.objective}（距最优=${distToBest}，来源=${s.sourceAlgorithmId}/${s.sourceMode}，@${formatDurationSecs(s.elapsedWallSecs)}）`;
    });
    if (topList.length > 0) {
      lines.push("- **当前精英解池 Top 列表**：", ...topList);
    }
    return lines.join("\n");
  }
}

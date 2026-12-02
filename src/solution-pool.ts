/**
 * 方案无关的多样化精英解池（SolutionPool）：
 * - 以官方评分器（score.ts）独立验算的精确目标值为唯一入池准绳；
 * - 零领域对称性假设：仅使用通用原始结构距离（TSV 归一化汉明距离 / 行集合 Jaccard 距离）
 *   结合「谱系根追踪（rootBasinId）+ 单盆地席位封顶 + 精英/多样性双层拥挤替换」，
 *   彻底防止单一盆地及其热启后代洗空解池；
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
  return { isKv: rows.length > 0 && tabRows >= rows.length * 0.8 && kv.size > 0, kv, lines: new Set(rows) };
}

/** 方案无关的纯原始结构距离（零对称性假设）：TSV 映射用归一化汉明距离，其余用行集合 Jaccard 距离，返回 [0, 1] */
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
  readonly activePoolDir: string;
  readonly poolPath: string;
  readonly championArtifactPath: string;
  readonly championMetaPath: string;
  readonly direction: Direction;
  readonly poolSize: number;
  readonly eliteSlots: number;
  readonly minCrowdingDistance: number;
  readonly basinRadius: number;
  readonly maxPerBasin: number;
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
  private readonly knownHashes = new Set<string>();
  /** 历史解 ID -> 谱系根映射，确保即使父解后续被替换，子代仍能正确追溯谱系根 */
  private readonly lineageRoots = new Map<string, string>();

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
    this.eliteSlots = Math.max(2, Math.min(this.poolSize - 1, Math.ceil(this.poolSize * 0.7)));
    this.minCrowdingDistance = opts.minCrowdingDistance ?? 0.12;
    this.basinRadius = 0.25;
    this.maxPerBasin = Math.max(2, Math.min(3, Math.floor(this.poolSize / 6)));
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
    if (!this.inboxDir) this.syncActivePoolDir();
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
      if (s.hash) this.knownHashes.add(s.hash);
      this.lineageRoots.set(s.id, s.rootBasinId ?? s.id);
    }
  }

  hasHashOfFile(solutionPath: string): boolean {
    try {
      if (!fs.existsSync(solutionPath)) return false;
      const hash = sha256Hex(normalizeSolutionText(fs.readFileSync(solutionPath, "utf-8")));
      return this.knownHashes.has(hash) || this.solutions.some((s) => s.hash === hash);
    } catch {
      return false;
    }
  }

  save(): void {
    ensureDir(this.solutionsDir);
    writeJsonAtomic(this.poolPath, {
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
    } satisfies SolutionPoolState);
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

    if (this.inboxDir) {
      const artDir = path.join(this.inboxDir, "artifacts");
      ensureDir(artDir);
      const ext = path.extname(this.championArtifactPath) || ".txt";
      const token = `${Date.now()}_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
      const stagedPath = path.join(artDir, `sol_${token}${ext}`);
      fs.copyFileSync(opts.solutionPath, stagedPath);
      writeJsonAtomic(path.join(this.inboxDir, `admit_${token}.json`), { ...opts, solutionPath: stagedPath });
      const isNewBest =
        this.bestObjective === null || isObjectiveBetter(this.direction, opts.objective, this.bestObjective);
      if (isNewBest) this.bestObjective = opts.objective;
      return { admitted: true, isNewBest, duplicate: false, previousBestObjective: prevBest };
    }

    this.totalEvaluated += 1;
    const normalized = normalizeSolutionText(fs.readFileSync(opts.solutionPath, "utf-8"));
    const hash = sha256Hex(normalized);
    if (this.solutions.some((s) => s.hash === hash)) {
      return { admitted: false, isNewBest: false, duplicate: true, previousBestObjective: prevBest };
    }

    const candSig = parseSignature(normalized);
    const isNewBest =
      this.bestObjective === null || isObjectiveBetter(this.direction, opts.objective, this.bestObjective);

    // 推断候选解的谱系根：热启动默认继承父解谱系根，杜绝单一父解及其变体（哪怕重标号）洗空整个解池
    const parentRoot = opts.parentSolutionId
      ? (this.lineageRoots.get(opts.parentSolutionId) ?? opts.parentSolutionId)
      : undefined;

    let replaceIndex = -1;
    let nearestIdx = -1;
    let nearestDist = Number.POSITIVE_INFINITY;
    const sameBasinIndices: number[] = [];
    for (let i = 0; i < this.solutions.length; i++) {
      const s = this.solutions[i];
      const d = computeSolutionDistance(candSig, this.getSignature(s));
      if (d < nearestDist) {
        nearestDist = d;
        nearestIdx = i;
      }
      const sameLineage = Boolean(parentRoot && (s.rootBasinId ?? s.id) === parentRoot);
      if (d < this.basinRadius || sameLineage) {
        sameBasinIndices.push(i);
      }
    }

    if (nearestIdx >= 0 && nearestDist < this.minCrowdingDistance) {
      if (isObjectiveBetter(this.direction, opts.objective, this.solutions[nearestIdx].objective)) {
        replaceIndex = nearestIdx;
      } else {
        return { admitted: false, isNewBest: false, duplicate: false, previousBestObjective: prevBest };
      }
    } else if (sameBasinIndices.length >= this.maxPerBasin) {
      // 同谱系/同邻域盆地已达席位上限：仅允许严格优于该盆地最弱代表并原地升级，绝不挤占其他独立盆地
      let worstIdx = sameBasinIndices[0];
      for (const idx of sameBasinIndices) {
        if (isObjectiveBetter(this.direction, this.solutions[worstIdx].objective, this.solutions[idx].objective)) {
          worstIdx = idx;
        }
      }
      if (isObjectiveBetter(this.direction, opts.objective, this.solutions[worstIdx].objective)) {
        replaceIndex = worstIdx;
      } else {
        return { admitted: false, isNewBest: false, duplicate: false, previousBestObjective: prevBest };
      }
    } else if (this.solutions.length < this.poolSize) {
      replaceIndex = this.solutions.length;
    } else {
      const candOriented = orientMetric(this.direction, opts.objective);
      const bestOriented = orientMetric(this.direction, this.solutions[0].objective);
      const eliteLastIdx = Math.min(this.eliteSlots - 1, this.solutions.length - 1);
      const eliteWorstOriented = orientMetric(this.direction, this.solutions[eliteLastIdx].objective);
      const entersElite = isObjectiveBetter(this.direction, opts.objective, this.solutions[eliteLastIdx].objective);
      const maxAllowedGap = Math.max(Math.abs(bestOriented) * 0.18, (eliteWorstOriented - bestOriented) * 2.5, 1e-6);
      if (!entersElite && candOriented - bestOriented > maxAllowedGap) {
        return { admitted: false, isNewBest: false, duplicate: false, previousBestObjective: prevBest };
      }

      const all = this.solutions.map((s, i) => ({
        idx: i,
        objective: s.objective,
        elapsedWallSecs: s.elapsedWallSecs,
        sig: this.getSignature(s),
      }));
      all.push({ idx: -1, objective: opts.objective, elapsedWallSecs: opts.elapsedWallSecs, sig: candSig });
      all.sort((a, b) => {
        const oa = orientMetric(this.direction, a.objective);
        const ob = orientMetric(this.direction, b.objective);
        return oa !== ob ? oa - ob : a.elapsedWallSecs - b.elapsedWallSecs || a.idx - b.idx;
      });

      const elites = all.slice(0, this.eliteSlots);
      const overflow = all.slice(this.eliteSlots);
      const newBestOriented = orientMetric(this.direction, elites[0].objective);
      let dropCand = overflow[0];
      let lowestDivScore = Number.POSITIVE_INFINITY;
      for (const item of overflow) {
        let minDist = Number.POSITIVE_INFINITY;
        for (const el of elites) {
          const d = computeSolutionDistance(item.sig, el.sig);
          if (d < minDist) minDist = d;
        }
        const normGap = Math.max(0, orientMetric(this.direction, item.objective) - newBestOriented) / maxAllowedGap;
        const divScore = minDist - 0.35 * normGap;
        if (divScore < lowestDivScore) {
          lowestDivScore = divScore;
          dropCand = item;
        }
      }
      if (dropCand.idx === -1) {
        return { admitted: false, isNewBest: false, duplicate: false, previousBestObjective: prevBest };
      }
      replaceIndex = dropCand.idx;
    }

    this.seqCounter += 1;
    this.totalAdmitted += 1;
    const objTag = String(opts.objective).replace(/[^0-9a-zA-Z.-]/g, "_");
    const id = `sol_${String(this.seqCounter).padStart(4, "0")}_${objTag}`;
    const ext = path.extname(this.championArtifactPath) || ".txt";
    const destPath = path.join(this.solutionsDir, `${id}${ext}`);
    fs.copyFileSync(opts.solutionPath, destPath);

    // 确定持久谱系根：若原地升级已有盆地或热启继承父解，保留谱系根；全新冷启/导入自成独立谱系根
    const resolvedRoot =
      parentRoot ??
      (replaceIndex < this.solutions.length && nearestDist < this.basinRadius
        ? (this.solutions[replaceIndex].rootBasinId ?? this.solutions[replaceIndex].id)
        : id);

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
      rootBasinId: resolvedRoot,
      seed: opts.seed,
      elapsedWallSecs: Math.round(opts.elapsedWallSecs * 10) / 10,
      foundAt: nowTimestamp(),
    };
    this.sigCache.set(rec.id, candSig);
    this.knownHashes.add(hash);
    this.lineageRoots.set(rec.id, resolvedRoot);

    if (replaceIndex >= this.solutions.length) this.solutions.push(rec);
    else this.solutions[replaceIndex] = rec;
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
    const files = fs.readdirSync(inboxDir).filter((f) => f.startsWith("admit_") && f.endsWith(".json")).sort();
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
        if (!fs.existsSync(dest)) fs.copyFileSync(rec.filePath, dest);
      }
      for (const f of fs.readdirSync(this.activePoolDir)) {
        if (!keep.has(f)) fs.rmSync(path.join(this.activePoolDir, f), { force: true });
      }
    } catch {
      // 同步活跃目录失败不影响主解池入池
    }
  }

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

  sampleForWarmStart(strategy: "best" | "tournament" | "diverse", sprintMode = false): SolutionRecord | null {
    const n = this.solutions.length;
    if (n === 0) return null;
    if (n === 1 || strategy === "best") return this.solutions[0];
    if (strategy === "tournament") {
      const span = sprintMode ? Math.min(n, 4) : n;
      let picked = this.solutions[Math.floor(Math.random() * span)];
      for (let k = 0; k < 2; k++) {
        const cand = this.solutions[Math.floor(Math.random() * span)];
        if (isObjectiveBetter(this.direction, cand.objective, picked.objective)) picked = cand;
      }
      return picked;
    }
    if (n > this.eliteSlots && Math.random() < 0.65) {
      return this.solutions[this.eliteSlots + Math.floor(Math.random() * (n - this.eliteSlots))];
    }
    return this.solutions[Math.floor(Math.random() * n)];
  }

  topContributorAlgorithmIds(topK = 3): Set<string> {
    const out = new Set<string>();
    for (const s of this.solutions.slice(0, Math.max(1, topK))) {
      if (s.sourceAlgorithmId) out.add(s.sourceAlgorithmId);
    }
    return out;
  }

  coldWarmBestBreakdown(): { coldBest: SolutionRecord | null; warmBest: SolutionRecord | null } {
    let coldBest: SolutionRecord | null = null;
    let warmBest: SolutionRecord | null = null;
    for (const s of this.solutions) {
      if (s.sourceMode === "warm") {
        if (!warmBest || isObjectiveBetter(this.direction, s.objective, warmBest.objective)) warmBest = s;
      } else if (!coldBest || isObjectiveBetter(this.direction, s.objective, coldBest.objective)) {
        coldBest = s;
      }
    }
    return { coldBest, warmBest };
  }

  sampleMidTierForWarmEval(): SolutionRecord | null {
    const best = this.bestSolution();
    if (!best || this.solutions.length < 2) return null;
    const worse = this.solutions.filter((s) => isObjectiveBetter(this.direction, best.objective, s.objective));
    if (worse.length === 0) return null;
    return worse[Math.min(worse.length - 1, Math.floor(worse.length * 0.45))];
  }

  /** 为给定主父解优先挑选「不同谱系根且原始结构距离最远」的异盆地配偶解 */
  sampleDistinctMate(primaryId: string): SolutionRecord | null {
    if (this.solutions.length < 2) return null;
    const primary = this.solutions.find((s) => s.id === primaryId) ?? this.solutions[0];
    const pRoot = primary.rootBasinId ?? primary.id;
    const primarySig = this.getSignature(primary);
    const others = this.solutions
      .filter((s) => s.id !== primary.id)
      .map((s) => ({
        rec: s,
        diffRoot: (s.rootBasinId ?? s.id) !== pRoot ? 1 : 0,
        dist: computeSolutionDistance(primarySig, this.getSignature(s)),
      }))
      .sort((a, b) => b.diffRoot - a.diffRoot || b.dist - a.dist);
    if (others.length === 0) return null;
    const topK = Math.min(3, others.length);
    return others[Math.floor(Math.random() * topK)].rec;
  }

  distinctBasinCount(): number {
    return new Set(this.solutions.map((s) => s.rootBasinId ?? s.id)).size;
  }

  averagePairwiseDistance(): number {
    const n = Math.min(this.solutions.length, 12);
    if (n < 2) return 0;
    let sum = 0;
    let pairs = 0;
    for (let i = 0; i < n; i++) {
      const sa = this.getSignature(this.solutions[i]);
      for (let j = i + 1; j < n; j++) {
        sum += computeSolutionDistance(sa, this.getSignature(this.solutions[j]));
        pairs += 1;
      }
    }
    return pairs > 0 ? Math.round((sum / pairs) * 1000) / 1000 : 0;
  }

  formatSummary(nowWallSecs: number, maxRows = 6): string {
    const best = this.bestSolution();
    if (!best) return "（解池为空，尚未获得有效解）";
    const stagnantSecs = Math.max(0, nowWallSecs - this.lastImprovedWallSecs);
    const avgDist = this.averagePairwiseDistance();
    const worstObj = this.solutions[this.solutions.length - 1]?.objective;
    const { coldBest, warmBest } = this.coldWarmBestBreakdown();
    const cwTag =
      coldBest || warmBest
        ? ` | 冷启最优=${coldBest ? `${coldBest.objective}(${coldBest.sourceAlgorithmId})` : "-"} / 热启最优=${warmBest ? `${warmBest.objective}(${warmBest.sourceAlgorithmId})` : "-"}`
        : "";
    const rangeTag =
      worstObj !== undefined
        ? `（跨度=${best.objective}..${worstObj}，独立谱系=${this.distinctBasinCount()}，单盆地上限=${this.maxPerBasin}）`
        : "";
    const lines = [
      `- **历史全局最优解**：\`${best.id}\` | 目标=\`${best.objective}\` | 来源=\`${best.sourceAlgorithmId}\`（${best.sourceAlgorithmName}, mode=${best.sourceMode}）| 发现于 \`${formatDurationSecs(best.elapsedWallSecs)}\` | 文件=\`${best.filePath}\``,
      `- **解池状态**：在池 ${this.solutions.length}/${this.poolSize} 个解${rangeTag}${cwTag} | 累计验算 ${this.totalEvaluated} 次、入池 ${this.totalAdmitted} 次 | 平均距离=${(avgDist * 100).toFixed(1)}% | 距上次破纪录 \`${formatDurationSecs(stagnantSecs)}\` | 活跃目录=\`${this.activePoolDir}\``,
    ];
    const topList = this.solutions.slice(0, maxRows).map((s, idx) => {
      const d =
        idx === 0
          ? "0.0%"
          : `${(computeSolutionDistance(this.getSignature(best), this.getSignature(s)) * 100).toFixed(1)}%`;
      return `  ${idx + 1}. \`${s.id}\` 目标=${s.objective}（距最优=${d}，来源=${s.sourceAlgorithmId}/${s.sourceMode}，@${formatDurationSecs(s.elapsedWallSecs)}）`;
    });
    if (topList.length > 0) lines.push("- **当前精英解池 Top 列表**：", ...topList);
    return lines.join("\n");
  }
}

/** 从任意多个历史运行目录、解目录或具体解文件收集去重后的待验算解文件清单 */
export function collectSolutionFilesFromSources(sources: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const pushFile = (p: string) => {
    const resolved = path.resolve(p);
    if (!seen.has(resolved) && fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
      seen.add(resolved);
      out.push(resolved);
    }
  };

  for (const raw of sources) {
    for (const tok of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
      const resolved = path.resolve(tok);
      if (!fs.existsSync(resolved)) continue;
      const st = fs.statSync(resolved);
      if (st.isFile()) {
        pushFile(resolved);
        continue;
      }
      if (!st.isDirectory()) continue;
      const poolState = readJsonIfExists<SolutionPoolState>(path.join(resolved, "solutions", "pool.json"));
      if (poolState && Array.isArray(poolState.solutions) && poolState.solutions.length > 0) {
        for (const s of poolState.solutions) {
          if (typeof s.filePath === "string") pushFile(s.filePath);
        }
        continue;
      }
      const activeDir = path.join(resolved, "solutions", "active_pool");
      const champDir = path.join(resolved, "champion");
      const scanDir =
        fs.existsSync(activeDir) && fs.statSync(activeDir).isDirectory()
          ? activeDir
          : fs.existsSync(champDir) && fs.statSync(champDir).isDirectory()
            ? champDir
            : resolved;
      for (const name of fs.readdirSync(scanDir).sort()) {
        if (name.startsWith(".") || name.endsWith(".json") || name.endsWith(".md") || name.endsWith(".rs")) continue;
        pushFile(path.join(scanDir, name));
      }
    }
  }
  return out;
}

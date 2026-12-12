/**
 * 方案无关的多样化精英解池（SolutionPool）：
 * - 以官方评分器（score.ts）独立验算的精确目标值为唯一入池准绳；
 * - 零领域对称性假设：仅使用通用原始结构距离（JSON 叶节点的归一化汉明距离）
 *   结合「谱系根追踪（rootBasinId）+ 单盆地席位封顶 + 精英/多样性双层拥挤替换」，
 *   彻底防止单一盆地及其热启后代洗空解池；
 * - 全程持久化到 `run_dir/solutions/pool.json`，实时同步全局最优解到 `run_dir/champion/`。
 */

import fs from "node:fs";
import path from "node:path";
import { dominance, equalObjectives, type Objectives, rankByFront } from "./objectives.ts";
import { parseSolution, SOLUTION_FILENAME, scoreSolutionFile } from "./solution.ts";
import type {
  ProblemConfig,
  Solution,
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

interface PersistedPool extends SolutionPoolState {
  coldDistances?: number[];
  warmDistances?: number[];
  lineageRoots?: Record<string, string>;
  admittedHashes?: string[];
  coldReference?: { id: string; origin: string };
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length ? (sorted[mid] + sorted[Math.floor((sorted.length - 1) / 2)]) / 2 : 0;
}

/** 按本次运行根目录定位历史快照，避免沿旧绝对路径读取另一份运行。 */
function localArtifact(dir: string, name: string): string | null {
  if (!name || name === "." || path.basename(name) !== name) return null;
  const file = path.join(dir, name);
  if (!fs.existsSync(file) || !fs.lstatSync(file).isFile()) return null;
  return file;
}

type ParsedSolutionSignature = Map<string, string>;

function normalizeSolutionText(raw: string): string {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join("\n");
}

function flattenSolution(value: Solution, prefix: string, out: ParsedSolutionSignature): void {
  if (Array.isArray(value) && value.length > 0) {
    for (const [index, item] of value.entries()) flattenSolution(item, `${prefix}/a${index}`, out);
  } else if (value !== null && typeof value === "object" && Object.keys(value).length > 0) {
    for (const [key, item] of Object.entries(value)) {
      const segment = key.replaceAll("~", "~0").replaceAll("/", "~1");
      flattenSolution(item, `${prefix}/o${segment}`, out);
    }
  } else {
    out.set(prefix, JSON.stringify(value));
  }
}

function parseSignature(text: string): ParsedSolutionSignature {
  const signature: ParsedSolutionSignature = new Map();
  flattenSolution(parseSolution(text), "", signature);
  return signature;
}

/** 对 JSON 解的原始结构计算距离，忽略对象字段顺序和排版。 */
export function computeSolutionDistance(a: ParsedSolutionSignature, b: ParsedSolutionSignature): number {
  let same = 0;
  let total = b.size;
  for (const [key, value] of a) {
    if (b.has(key)) {
      if (b.get(key) === value) same++;
    } else {
      total++;
    }
  }
  return total > 0 ? 1 - same / total : 0;
}

/** 计算磁盘上两个解文件的方案无关归一化结构距离（0=完全相同，1=完全不同） */
export function computeSolutionFileDistance(pathA: string, pathB: string): number | null {
  try {
    if (!fs.existsSync(pathA) || !fs.existsSync(pathB)) return null;
    const sigA = parseSignature(fs.readFileSync(pathA, "utf-8"));
    const sigB = parseSignature(fs.readFileSync(pathB, "utf-8"));
    return Math.round(computeSolutionDistance(sigA, sigB) * 10000) / 10000;
  } catch {
    return null;
  }
}

export interface AdmitSolutionOptions {
  solutionPath: string;
  objectives: Objectives;
  metrics: Record<string, number>;
  sourceAlgorithmId: string;
  sourceAlgorithmName: string;
  sourceMode: "cold" | "warm" | "eval";
  parentSolutionId?: string;
  /** 导入快照携带的原始谱系（跨运行去重后的标识） */
  sourceRoot?: string;
  seed: number;
  elapsedWallSecs: number;
}

export interface AdmitSolutionResult {
  admitted: boolean;
  isNewBest: boolean;
  duplicate: boolean;
  record?: SolutionRecord;
}

export class SolutionPool {
  readonly runDir: string;
  readonly problem: ProblemConfig;
  readonly solutionsDir: string;
  readonly activePoolDir: string;
  readonly poolPath: string;
  readonly championArtifactPath: string;
  readonly championMetaPath: string;
  readonly poolSize: number;
  private readonly crowdingOverride?: number;
  private coldDistances: number[] = [];
  private warmDistances: number[] = [];
  private coldReference?: { id: string; origin: string };
  private coldReferenceSig?: ParsedSolutionSignature;
  readonly maxPerBasin: number;

  totalEvaluated = 0;
  totalAdmitted = 0;
  bestSolutionId: string | null = null;
  frontier: SolutionRecord[] = [];
  recommendation?: { id: string; reason: string };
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
  }) {
    this.runDir = path.resolve(opts.runDir);
    this.problem = opts.problem;
    this.poolSize = Math.max(4, opts.poolSize ?? 24);
    this.crowdingOverride = opts.minCrowdingDistance;
    this.maxPerBasin = Math.max(2, Math.min(3, Math.floor(this.poolSize / 6)));
    this.solutionsDir = path.join(this.runDir, "solutions");
    this.activePoolDir = path.join(this.solutionsDir, "active_pool");
    this.poolPath = path.join(this.solutionsDir, "pool.json");
    this.championArtifactPath = path.join(this.runDir, "champion", SOLUTION_FILENAME);
    this.championMetaPath = path.join(this.runDir, "champion", "best_solution_meta.json");
    ensureDir(this.solutionsDir);
    ensureDir(this.activePoolDir);
    this.loadIfExists();
    const best = this.bestSolution();
    if (best) this.syncChampionSolution(best);
    this.syncActivePoolDir();
  }

  private loadIfExists(): void {
    const raw = readJsonIfExists<PersistedPool>(this.poolPath);
    if (!raw) return;
    this.totalEvaluated = Number(raw.totalEvaluated ?? 0);
    this.totalAdmitted = Number(raw.totalAdmitted ?? 0);
    this.bestSolutionId = raw.bestSolutionId ?? null;
    if (JSON.stringify(raw.targets) !== JSON.stringify(this.problem.targets))
      throw new Error("解池的目标配置与本次运行不一致");
    this.frontier = raw.frontier.map((s) => {
      const filePath = localArtifact(this.solutionsDir, path.basename(s.filePath));
      if (!filePath) throw new Error(`前沿解文件缺失：${s.id}`);
      return { ...s, filePath };
    });
    this.recommendation = raw.recommendation;
    this.lastImprovedWallSecs = Number(raw.lastImprovedWallSecs ?? 0);
    this.solutions = [];
    for (const rec of raw.solutions ?? []) {
      if (!rec || typeof rec.filePath !== "string") continue;
      const filePath = localArtifact(this.solutionsDir, path.basename(rec.filePath));
      if (filePath) this.solutions.push({ ...rec, filePath });
    }
    this.coldDistances = raw.coldDistances ?? [];
    this.warmDistances = raw.warmDistances ?? [];
    this.coldReference = raw.coldReference;
    if (this.coldReference) {
      const file = localArtifact(this.solutionsDir, `${this.coldReference.id}.json`);
      if (file) this.coldReferenceSig = parseSignature(fs.readFileSync(file, "utf8"));
    }
    for (const h of raw.admittedHashes ?? []) this.knownHashes.add(h);
    for (const [id, root] of Object.entries(raw.lineageRoots ?? {})) this.lineageRoots.set(id, root);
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
      schemaVersion: 3,
      problemName: this.problem.name,
      poolSize: this.poolSize,
      totalEvaluated: this.totalEvaluated,
      totalAdmitted: this.totalAdmitted,
      bestSolutionId: this.bestSolutionId,
      targets: this.problem.targets,
      frontier: this.frontier,
      frontierSize: this.frontier.length,
      recommendation: this.recommendation,
      lastImprovedWallSecs: this.lastImprovedWallSecs,
      solutions: this.solutions,
      improvements: this.improvements,
      coldDistances: this.coldDistances,
      warmDistances: this.warmDistances,
      lineageRoots: Object.fromEntries(this.lineageRoots),
      admittedHashes: [...this.knownHashes],
      coldReference: this.coldReference,
    } satisfies PersistedPool);
  }

  private sortSolutions(): void {
    this.solutions = rankByFront(this.solutions, (s) => s.objectives, this.problem.targets);
  }

  private getSignature(rec: SolutionRecord): ParsedSolutionSignature {
    const cached = this.sigCache.get(rec.id);
    if (cached) return cached;
    const raw = fs.existsSync(rec.filePath) ? fs.readFileSync(rec.filePath, "utf-8") : "";
    const sig = parseSignature(raw);
    this.sigCache.set(rec.id, sig);
    return sig;
  }

  get size(): number {
    return this.solutions.length;
  }

  bestSolution(): SolutionRecord | null {
    return this.frontier.find((s) => s.id === this.bestSolutionId) ?? this.frontier[0] ?? null;
  }

  /** 冷样本与最近入池的独立冷起点比较，热样本取已知父子距离。只采集有位移的解。 */
  private observeDistance(opts: AdmitSolutionOptions, sig: ParsedSolutionSignature): void {
    let ref: ParsedSolutionSignature | undefined;
    let window = this.coldDistances;
    if (opts.sourceMode === "warm" && opts.parentSolutionId) {
      window = this.warmDistances;
      ref = this.sigCache.get(opts.parentSolutionId);
      if (!ref) {
        const file = localArtifact(this.solutionsDir, `${opts.parentSolutionId}.json`);
        if (file) ref = parseSignature(fs.readFileSync(file, "utf8"));
      }
    } else if (opts.sourceMode !== "warm" && !opts.sourceRoot && opts.sourceAlgorithmId !== "imported_sol") {
      const origin = opts.sourceAlgorithmId + "/" + opts.seed;
      if (this.coldReference?.origin !== origin) ref = this.coldReferenceSig;
    }
    if (!ref) return;
    const distance = computeSolutionDistance(sig, ref);
    if (distance > 0) {
      window.push(distance);
      if (window.length > this.poolSize * 2) window.shift();
    }
  }

  /** 两类典型距离中点分隔盆地。若父子比独立解更远，距离本身缺少区分力。 */
  get basinRadius(): number {
    const cold = median(this.coldDistances);
    const warm = median(this.warmDistances);
    return warm < cold ? (cold + warm) / 2 : 0;
  }

  get minCrowdingDistance(): number {
    return this.crowdingOverride ?? Math.min(this.basinRadius, median(this.warmDistances));
  }

  /** 将经官方评分器验算合法的候选解尝试纳入多样化精英解池 */
  admit(opts: AdmitSolutionOptions): AdmitSolutionResult {
    const targets = this.problem.targets;
    if (!fs.existsSync(opts.solutionPath)) {
      return { admitted: false, isNewBest: false, duplicate: false };
    }

    this.totalEvaluated += 1;
    const normalized = normalizeSolutionText(fs.readFileSync(opts.solutionPath, "utf-8"));
    const hash = sha256Hex(normalized);
    const rejected = (duplicate = false): AdmitSolutionResult => {
      this.save();
      return { admitted: false, isNewBest: false, duplicate };
    };
    if (this.knownHashes.has(hash)) return rejected(true);
    const candSig = parseSignature(normalized);
    this.observeDistance(opts, candSig);
    const isNewBest = !this.frontier.some(
      (p) =>
        dominance(p.objectives, opts.objectives, targets) < 0 ||
        equalObjectives(p.objectives, opts.objectives),
    );

    // 推断候选解的谱系根：热启动默认继承父解谱系根，杜绝单一父解及其变体（哪怕重标号）洗空整个解池
    const parentRoot = opts.parentSolutionId
      ? (this.lineageRoots.get(opts.parentSolutionId) ?? opts.parentSolutionId)
      : opts.sourceRoot;

    let replaceIndex = -1;
    let nearestIdx = -1;
    let nearestDist = Number.POSITIVE_INFINITY;
    const distances = this.solutions.map((s) => computeSolutionDistance(candSig, this.getSignature(s)));
    for (let i = 0; i < distances.length; i++) {
      if (distances[i] < nearestDist) {
        nearestDist = distances[i];
        nearestIdx = i;
      }
    }
    if (nearestDist === 0 && equalObjectives(opts.objectives, this.solutions[nearestIdx].objectives))
      return rejected(true);

    // 谱系是独立的名额单位。冷启仅在有证据时归入最近盆地，热启始终归于父谱系。
    const nearest = this.solutions[nearestIdx];
    const nearExisting = nearestDist <= Math.max(this.basinRadius, this.minCrowdingDistance);
    const root = parentRoot ?? (nearest && nearExisting ? (nearest.rootBasinId ?? nearest.id) : undefined);
    const sameBasinIndices = this.solutions.flatMap((s, i) => ((s.rootBasinId ?? s.id) === root ? [i] : []));
    const near = sameBasinIndices.reduce(
      (idx, i) => (idx < 0 || distances[i] < distances[idx] ? i : idx),
      -1,
    );
    if (isNewBest) {
      replaceIndex = sameBasinIndices.length >= this.maxPerBasin ? near : this.solutions.length;
    } else if (near >= 0 && distances[near] <= this.minCrowdingDistance) {
      if (dominance(opts.objectives, this.solutions[near].objectives, targets) >= 0) return rejected();
      replaceIndex = near;
    } else if (sameBasinIndices.length >= this.maxPerBasin) {
      replaceIndex =
        sameBasinIndices.findLast(
          (i) => dominance(opts.objectives, this.solutions[i].objectives, targets) < 0,
        ) ?? -1;
      if (replaceIndex < 0) return rejected();
    } else if (this.solutions.length < this.poolSize) {
      replaceIndex = this.solutions.length;
    } else {
      replaceIndex = this.solutions.findLastIndex(
        (p) => dominance(opts.objectives, p.objectives, targets) < 0,
      );
      if (replaceIndex < 0) return rejected();
    }

    this.seqCounter += 1;
    this.totalAdmitted += 1;
    const id = `sol_${String(this.seqCounter).padStart(6, "0")}`;
    const destPath = path.join(this.solutionsDir, `${id}.json`);
    fs.copyFileSync(opts.solutionPath, destPath);

    const resolvedRoot = root ?? id;
    if (opts.sourceMode !== "warm" && !opts.sourceRoot && opts.sourceAlgorithmId !== "imported_sol") {
      this.coldReference = { id, origin: opts.sourceAlgorithmId + "/" + opts.seed };
      this.coldReferenceSig = candSig;
    }
    const rec: SolutionRecord = {
      id,
      objectives: opts.objectives,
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
    else {
      this.sigCache.delete(this.solutions[replaceIndex].id);
      this.solutions[replaceIndex] = rec;
    }
    if (isNewBest) {
      const previous = this.bestSolution();
      this.frontier = this.frontier.filter((p) => dominance(rec.objectives, p.objectives, targets) >= 0);
      this.frontier.push(rec);
      if (!previous || !this.frontier.includes(previous)) {
        this.bestSolutionId = rec.id;
        this.recommendation = undefined;
        this.syncChampionSolution(rec);
      }
      this.lastImprovedWallSecs = rec.elapsedWallSecs;
      this.improvements.push({
        elapsedWallSecs: rec.elapsedWallSecs,
        objectives: rec.objectives,
        solutionId: id,
        algorithmId: rec.sourceAlgorithmId,
        algorithmName: rec.sourceAlgorithmName,
        mode: rec.sourceMode,
        timestamp: rec.foundAt,
      });
    }
    this.sortSolutions();
    if (this.solutions.length > this.poolSize) {
      // 活跃热启动池有容量上限，完整前沿独立保存。优先保留结构差异大的点。
      const eligible = this.solutions.filter((p) => p.id !== this.bestSolutionId);
      const layer = eligible.filter(
        (p) => !eligible.some((q) => dominance(p.objectives, q.objectives, targets) < 0),
      );
      const drop = layer.reduce(
        (worst, p) => {
          const distance = Math.min(
            ...this.solutions
              .filter((q) => q.id !== p.id)
              .map((q) => computeSolutionDistance(this.getSignature(p), this.getSignature(q))),
          );
          return distance < worst.distance ? { p, distance } : worst;
        },
        { p: layer[0], distance: Infinity },
      ).p;
      this.solutions = this.solutions.filter((p) => p.id !== drop.id);
      this.sigCache.delete(drop.id);
    }

    this.syncActivePoolDir();
    this.save();
    return { admitted: true, isNewBest, duplicate: false, record: rec };
  }

  syncActivePoolDir(): void {
    try {
      ensureDir(this.activePoolDir);
      const keep = new Set<string>();
      for (let i = 0; i < this.solutions.length; i++) {
        const rec = this.solutions[i];
        if (!fs.existsSync(rec.filePath)) continue;
        const fname = `rank_${String(i + 1).padStart(2, "0")}_${rec.id}.json`;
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
    if (strategy === "best") return this.bestSolution();
    const candidates = strategy === "tournament" || sprintMode ? this.frontier : this.solutions;
    return candidates[Math.floor(Math.random() * candidates.length)] ?? null;
  }

  sampleMidTierForWarmEval(): SolutionRecord | null {
    const candidates = this.solutions.filter((s) => s.id !== this.bestSolutionId);
    return candidates[Math.floor(candidates.length / 2)] ?? null;
  }

  /** 为给定主父解优先挑选「不同谱系根且原始结构距离最远」的异盆地配偶解 */
  sampleDistinctMate(primaryId: string): SolutionRecord | null {
    if (this.solutions.length < 2) return null;
    const primary =
      this.frontier.find((s) => s.id === primaryId) ??
      this.solutions.find((s) => s.id === primaryId) ??
      this.solutions[0];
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
    const crossRootCount = others.filter((o) => o.diffRoot).length;
    const topK = Math.min(3, crossRootCount || others.length);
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
    return [
      `实测前沿 ${this.frontier.length} 个点，活跃解池 ${this.size}/${this.poolSize}，上次扩展距今 ${formatDurationSecs(nowWallSecs - this.lastImprovedWallSecs)}。完整前沿见 ${this.poolPath} 的 frontier。`,
      ...this.frontier.slice(-maxRows).map((s) => `${s.id}　${JSON.stringify(s.objectives)}　${s.filePath}`),
    ].join("\n");
  }

  recommend(id: string, reason: string): void {
    const point = this.frontier.find((p) => p.id === id);
    if (!point || !reason.trim()) throw new Error("推荐必须指向当前前沿点并给出理由");
    this.bestSolutionId = id;
    this.recommendation = { id, reason };
    this.syncChampionSolution(point);
    this.save();
  }

  async recheck(): Promise<void> {
    for (const p of this.frontier) {
      const result = await scoreSolutionFile(this.problem, p.filePath);
      if (!result.valid || !equalObjectives(result.objectives, p.objectives))
        throw new Error(`前沿解复核失败：${p.id}`);
    }
  }
}

/** 从任意多个历史运行目录、解目录或具体解文件收集去重后的待验算解文件清单 */
export function collectSolutionFilesFromSources(
  sources: string[],
  sourceRoots?: Map<string, string>,
): string[] {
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
    for (const tok of raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)) {
      const resolved = path.resolve(tok);
      if (!fs.existsSync(resolved)) continue;
      const st = fs.statSync(resolved);
      if (st.isFile()) {
        pushFile(resolved);
        continue;
      }
      if (!st.isDirectory()) continue;
      const poolDir = fs.existsSync(path.join(resolved, "solutions", "pool.json"))
        ? path.join(resolved, "solutions")
        : resolved;
      const poolState = readJsonIfExists<SolutionPoolState>(path.join(poolDir, "pool.json"));
      if (Array.isArray(poolState?.solutions)) {
        let found = false;
        for (const rec of [...poolState.frontier, ...poolState.solutions]) {
          if (typeof rec?.filePath !== "string") continue;
          const file = localArtifact(poolDir, path.basename(rec.filePath));
          if (!file) continue;
          pushFile(file);
          found = true;
          if (sourceRoots) {
            const root = rec.rootBasinId ?? rec.id;
            const rootFile = localArtifact(poolDir, root + path.extname(file));
            const identity = rootFile
              ? normalizeSolutionText(fs.readFileSync(rootFile, "utf8"))
              : [poolState.problemName, path.basename(path.dirname(poolDir)), root].join("/");
            sourceRoots.set(
              file,
              /^import_[a-f0-9]{64}$/.test(root) ? root : "import_" + sha256Hex(identity),
            );
          }
        }
        if (found) continue;
      }
      const dirs = [
        path.join(resolved, "solutions", "active_pool"),
        path.join(resolved, "active_pool"),
        path.join(resolved, "champion"),
        resolved,
      ];
      const isRun = fs.existsSync(path.join(resolved, "state.json"));
      for (const dir of dirs) {
        if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) continue;
        let found = false;
        for (const name of fs.readdirSync(dir).sort()) {
          if (name.startsWith(".") || name === "pool.json" || name.endsWith("_meta.json")) continue;
          if (/\.(?:rs|md|log|ts)$/i.test(name)) continue;
          if (
            dir === resolved &&
            isRun &&
            name !== SOLUTION_FILENAME &&
            !name.startsWith("best_") &&
            !name.startsWith("sol_")
          )
            continue;
          const file = localArtifact(dir, name);
          if (file) {
            pushFile(file);
            found = true;
          }
        }
        if (found) break;
      }
    }
  }
  return out;
}

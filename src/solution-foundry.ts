/**
 * 统一多核解池执行工厂（SolutionFoundry，第一性原理精简版）：
 * - 统一管理编译好的异构单核求解器组合，严格在目标核数（含 0 核软让核）内调度；
 * - 极简多臂调度：近期滑动窗口回报 + 近期热启严改率 + 逼近最优质量分 + UCB 探索，
 *   暖池 baseline 交棒退场、保护头部贡献者防误休眠；
 * - 冷/热完全解耦的对数时间阶梯（R0=1m，60*2^k 秒）：各自独立 ×2 升挡 / ÷2 降挡 / 冷却，
 *   全局停滞时自动提高高挡位（R2=4m+）占比并向长程冷启与跨盆地重组倾斜。
 */

import fs from "node:fs";
import path from "node:path";
import { isObjectiveBetter, orientMetric } from "./problem.ts";
import { compileRustSolver, runRustSolverSeed } from "./rust-runner.ts";
import type { SolutionPool } from "./solution-pool.ts";
import type { FoundryAlgorithmStat, FoundrySummary, ProblemConfig, ProblemScorerModule } from "./types.ts";
import {
  budgetLevelToSecs,
  ensureDir,
  formatBudgetLevel,
  formatDurationSecs,
  secsToMaxBudgetLevel,
  writeJsonAtomic,
} from "./utils.ts";
import { loadProblemScorer } from "./verifier.ts";

export type FoundryAlgoRole = "explore" | "refine" | "breaker" | "general";

interface ModeBucket {
  runs: number;
  validCount: number;
  best: number | null;
  sum: number;
  strictImps: number;
  recentScores: number[];
  recentHits: number[];
  cooldownUntilSeq: number;
}

interface LevelStat {
  cold: ModeBucket;
  warm: ModeBucket;
}

interface CompiledFoundryAlgo {
  id: string;
  name: string;
  codePath: string;
  binPath: string;
  role: FoundryAlgoRole;
  supportsWarmStart: boolean;
  supportsInitMate: boolean;
  supportsInitDir: boolean;
  warmSuccessCount: number;
  warmFailCount: number;
  evalPrimaryMetric: number | null;
  evalScalingGain2x: number | null;
  coldLevel: number;
  warmLevel: number;
  levelStats: Map<number, LevelStat>;
  runs: number;
  coldRuns: number;
  warmRuns: number;
  longRuns: number;
  warmImprovements: number;
  pruned: boolean;
  admitted: number;
  bestImprovements: number;
  bestObjective: number | null;
  totalCpuSecs: number;
  lastDispatchedSeq: number;
  recentRewards: number[];
  recentWarmResults: number[];
  recentEffectiveHits: number[];
}

export interface FoundryOptions {
  problem: ProblemConfig;
  pool: SolutionPool;
  workDir: string;
  startedAtMs: number;
  deadlineAtMs: number;
  maxCores: number;
  initialTargetCores?: number;
  threadsPerWorker?: number;
  baseEvalLevel?: number;
  /** 可选覆盖冷启动比例（0..1，如 1.0 表示纯冷启探索、0.5 表示冷热各半） */
  coldRatio?: number;
  log?: (msg: string) => void;
}

function emptyBucket(): ModeBucket {
  return {
    runs: 0,
    validCount: 0,
    best: null,
    sum: 0,
    strictImps: 0,
    recentScores: [],
    recentHits: [],
    cooldownUntilSeq: 0,
  };
}

function pushBounded(arr: number[], val: number, cap: number): void {
  arr.push(val);
  if (arr.length > cap) arr.shift();
}

function meanOf(arr: number[]): number | null {
  return arr.length > 0 ? arr.reduce((s, x) => s + x, 0) / arr.length : null;
}

export class SolutionFoundry {
  readonly problem: ProblemConfig;
  readonly pool: SolutionPool;
  readonly workDir: string;
  readonly binsDir: string;
  readonly runsDir: string;
  readonly statsPath: string;
  readonly startedAtMs: number;
  readonly deadlineAtMs: number;
  readonly maxCores: number;
  readonly threadsPerWorker: number;
  readonly baseEvalLevel: number;
  readonly coldRatio?: number;
  private readonly log: (msg: string) => void;

  private scorer: ProblemScorerModule | null = null;
  private scorerData: unknown = undefined;
  private readonly algorithms = new Map<string, CompiledFoundryAlgo>();

  private targetCores: number;
  private activeWorkers = 0;
  private activeHighWorkers = 0;
  private running = false;
  private sprintMode = false;
  private champAlgorithmId: string | null = null;
  private seedSeq = 10001;
  private workerSeq = 0;
  private totalWorkersRuns = 0;
  private totalCpuSecs = 0;

  private abortController = new AbortController();
  private idleResolvers: Array<() => void> = [];
  private deadlineTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(opts: FoundryOptions) {
    this.problem = opts.problem;
    this.pool = opts.pool;
    this.workDir = path.resolve(opts.workDir);
    this.binsDir = path.join(this.workDir, "bins");
    this.runsDir = path.join(this.workDir, "runs");
    this.statsPath = path.join(this.workDir, "foundry_stats.json");
    this.startedAtMs = opts.startedAtMs;
    this.deadlineAtMs = opts.deadlineAtMs;
    this.maxCores = Math.max(1, opts.maxCores);
    this.threadsPerWorker = Math.max(1, opts.threadsPerWorker ?? 1);
    this.baseEvalLevel = opts.baseEvalLevel ?? 0;
    this.coldRatio =
      typeof opts.coldRatio === "number" && Number.isFinite(opts.coldRatio)
        ? Math.max(0, Math.min(1, opts.coldRatio))
        : undefined;
    this.targetCores = Math.min(this.maxCores, Math.max(0, opts.initialTargetCores ?? this.maxCores));
    this.log = opts.log ?? console.log;
    ensureDir(this.binsDir);
    ensureDir(this.runsDir);
  }

  private elapsedWallSecs(): number {
    return Math.max(0, (Date.now() - this.startedAtMs) / 1000);
  }

  remainingWallSecs(): number {
    return Math.max(0, (this.deadlineAtMs - Date.now()) / 1000);
  }

  get algorithmCount(): number {
    return this.algorithms.size;
  }

  get isRunning(): boolean {
    return this.running;
  }

  get activeWorkerCount(): number {
    return this.activeWorkers;
  }

  private async ensureScorerLoaded(): Promise<{ scorer: ProblemScorerModule; data: unknown }> {
    if (!this.scorer) {
      this.scorer = await loadProblemScorer(this.problem);
      this.scorerData = this.scorer.loadData
        ? await this.scorer.loadData(this.problem.scorer?.dataDir ?? path.join(this.problem.problemDir, "data"))
        : undefined;
    }
    return { scorer: this.scorer, data: this.scorerData };
  }

  /** 编译并热注入求解器到多核组合（运行时自动兼容降级 --init / --init-mate / --init-dir） */
  async registerAlgorithm(opts: {
    id: string;
    name: string;
    codePath: string;
    role?: FoundryAlgoRole;
    supportsWarmStart?: boolean;
    evalPrimaryMetric?: number | null;
    evalScalingGain2x?: number | null;
  }): Promise<boolean> {
    const existing = this.algorithms.get(opts.id);
    if (existing) {
      if (opts.name && opts.name !== opts.id) existing.name = opts.name;
      if (opts.role) existing.role = opts.role;
      if (opts.evalPrimaryMetric !== undefined) existing.evalPrimaryMetric = opts.evalPrimaryMetric;
      if (opts.evalScalingGain2x !== undefined) {
        existing.evalScalingGain2x = opts.evalScalingGain2x;
        if (existing.runs < 3 && opts.evalScalingGain2x !== null && opts.evalScalingGain2x <= 1.0) {
          existing.coldLevel = Math.max(-1, this.baseEvalLevel - 1);
          existing.warmLevel = Math.max(-1, this.baseEvalLevel - 1);
        }
      }
      return true;
    }
    if (!fs.existsSync(opts.codePath) || this.remainingWallSecs() <= 5) return false;

    const safeId = opts.id.replace(/[^a-zA-Z0-9_-]/g, "_");
    const buildDir = path.join(this.binsDir, safeId);
    ensureDir(buildDir);
    const compiled = await compileRustSolver({
      candidatePath: opts.codePath,
      workDir: buildDir,
      binaryName: `solver_${safeId}`,
      signal: this.abortController.signal,
    });
    if (!compiled.ok || !compiled.binPath) {
      this.log(`  [Foundry] 编译 ${opts.id} 失败，跳过注入：${compiled.message.slice(0, 120)}`);
      return false;
    }

    const srcText = fs.readFileSync(opts.codePath, "utf-8");
    const initLevel =
      opts.evalScalingGain2x !== undefined && opts.evalScalingGain2x !== null && opts.evalScalingGain2x <= 1.0
        ? Math.max(-1, this.baseEvalLevel - 1)
        : this.baseEvalLevel;

    const entry: CompiledFoundryAlgo = {
      id: opts.id,
      name: opts.name || opts.id,
      codePath: opts.codePath,
      binPath: compiled.binPath,
      role: opts.role ?? "general",
      supportsWarmStart: opts.supportsWarmStart ?? srcText.includes("--init"),
      supportsInitMate: srcText.includes("--init-mate"),
      supportsInitDir: srcText.includes("--init-dir"),
      warmSuccessCount: 0,
      warmFailCount: 0,
      evalPrimaryMetric: opts.evalPrimaryMetric ?? null,
      evalScalingGain2x: opts.evalScalingGain2x ?? null,
      coldLevel: initLevel,
      warmLevel: initLevel,
      levelStats: new Map<number, LevelStat>(),
      runs: 0,
      coldRuns: 0,
      warmRuns: 0,
      longRuns: 0,
      warmImprovements: 0,
      pruned: false,
      admitted: 0,
      bestImprovements: 0,
      bestObjective: null,
      totalCpuSecs: 0,
      lastDispatchedSeq: 0,
      recentRewards: [],
      recentWarmResults: [],
      recentEffectiveHits: [],
    };

    this.algorithms.set(entry.id, entry);
    const caps = [
      entry.supportsWarmStart ? "init" : "",
      entry.supportsInitMate ? "mate" : "",
      entry.supportsInitDir ? "dir" : "",
    ]
      .filter(Boolean)
      .join("+");
    this.log(
      `  [Foundry 注入] ${entry.id}（${entry.name}, role=${entry.role}, warm=[${caps || "无"}]）| 组合=${this.algorithms.size} 个`,
    );
    this.maybeRetireBaseline();
    if (this.running) this.pumpWorkers();
    return true;
  }

  setChampionAlgorithm(id: string | null): void {
    this.champAlgorithmId = id;
  }

  unregisterAlgorithm(id: string): void {
    if (this.algorithms.delete(id)) {
      this.log(`  [Foundry 移除] ${id} 未通过正式验证，已移出多核组合。`);
    }
  }

  /** 动态调整并发核数（允许设为 0 实现官方验证期无损软让核） */
  setTargetCores(cores: number, sprint = false): void {
    const next = Math.min(this.maxCores, Math.max(0, Math.floor(cores)));
    const changed = next !== this.targetCores || sprint !== this.sprintMode;
    this.targetCores = next;
    this.sprintMode = sprint;
    if (changed) {
      const modeTag = next === 0 ? "验证让核" : this.sprintMode ? "全核冲刺" : "协同求解";
      this.log(
        `  [Foundry 调度] 并发核数调整为 ${this.targetCores}/${this.maxCores}（${modeTag}，剩余 ${formatDurationSecs(this.remainingWallSecs())}）`,
      );
      if (this.sprintMode) this.maybeRetireBaseline();
    }
    if (this.running && next > 0) this.pumpWorkers();
  }

  async start(): Promise<void> {
    if (this.running) return;
    await this.ensureScorerLoaded();
    this.running = true;
    this.deadlineTimer = setTimeout(() => {
      this.log(`  [Foundry] 到达全局墙钟截止时间，停止派发并收尾在途进程...`);
      this.running = false;
      this.abortController.abort();
    }, Math.max(0, this.deadlineAtMs - Date.now()));
    this.log(
      `  [Foundry 启动] 多核解池工厂已启动（目标核数=${this.targetCores}/${this.maxCores}，剩余墙钟=${formatDurationSecs(this.remainingWallSecs())}）`,
    );
    this.pumpWorkers();
  }

  async stopAndWait(abortImmediately = false): Promise<FoundrySummary> {
    this.running = false;
    if (abortImmediately) this.abortController.abort();
    if (this.activeWorkers > 0) {
      await new Promise<void>((resolve) => this.idleResolvers.push(resolve));
    }
    if (this.deadlineTimer) {
      clearTimeout(this.deadlineTimer);
      this.deadlineTimer = null;
    }
    const summary = this.getSummary();
    writeJsonAtomic(this.statsPath, summary);
    return summary;
  }

  async waitUntilDeadline(): Promise<FoundrySummary> {
    if (this.deadlineAtMs > Date.now() && this.running) {
      await new Promise<void>((resolve) => {
        const check = setInterval(() => {
          if (!this.running || Date.now() >= this.deadlineAtMs) {
            clearInterval(check);
            resolve();
          }
        }, 1000);
      });
    }
    return await this.stopAndWait(true);
  }

  private maxConcurrentWorkers(): number {
    return Math.floor(this.targetCores / this.threadsPerWorker);
  }

  /** 高时长挡位（R2=4m 及以上）核数上限：随停滞时间自动上调（35% -> 50% -> 65%） */
  private maxHighLevelWorkers(): number {
    const cap = this.maxConcurrentWorkers();
    if (cap <= 2) return 0;
    const stagnantSecs = Math.max(0, this.elapsedWallSecs() - this.pool.lastImprovedWallSecs);
    const tMed = budgetLevelToSecs(Math.max(0, this.baseEvalLevel + 2));
    const tLong = budgetLevelToSecs(Math.max(1, this.baseEvalLevel + 3));
    const ratio = stagnantSecs > tLong || (this.sprintMode && stagnantSecs > tMed) ? 0.65 : stagnantSecs > tMed ? 0.5 : 0.35;
    return Math.max(1, Math.floor(cap * ratio));
  }

  private pumpWorkers(): void {
    if (!this.running || this.algorithms.size === 0) return;
    const limit = this.maxConcurrentWorkers();
    while (this.running && this.activeWorkers < limit && this.remainingWallSecs() > 10) {
      const wantHighSlot =
        this.activeHighWorkers < this.maxHighLevelWorkers() &&
        this.remainingWallSecs() > budgetLevelToSecs(2) * 1.15;
      this.launchOneWorker(wantHighSlot);
    }
  }

  private getOrCreateLevelStat(algo: CompiledFoundryAlgo, level: number): LevelStat {
    let st = algo.levelStats.get(level);
    if (!st) {
      st = { cold: emptyBucket(), warm: emptyBucket() };
      algo.levelStats.set(level, st);
    }
    return st;
  }

  private getProtectedAlgorithmIds(): Set<string> {
    const out = this.pool.topContributorAlgorithmIds(3);
    out.delete("baseline");
    if (this.champAlgorithmId && this.champAlgorithmId !== "baseline") out.add(this.champAlgorithmId);
    const dir = this.problem.objective.direction;
    const ranked = Array.from(this.algorithms.values())
      .filter((a): a is CompiledFoundryAlgo & { bestObjective: number } => a.id !== "baseline" && a.bestObjective !== null)
      .sort((a, b) => orientMetric(dir, a.bestObjective) - orientMetric(dir, b.bestObjective));
    for (const a of ranked.slice(0, 3)) out.add(a.id);
    return out;
  }

  private maybeRetireBaseline(): void {
    const dir = this.problem.objective.direction;
    const base = this.algorithms.get("baseline");
    const activeEvolved = Array.from(this.algorithms.values()).filter(
      (a) => a.id !== "baseline" && !a.id.startsWith("imp_") && !a.pruned,
    );
    if (base && !base.pruned && activeEvolved.length >= 3) {
      const matched =
        base.bestObjective === null ||
        activeEvolved.some(
          (a) => a.bestObjective !== null && orientMetric(dir, a.bestObjective) <= orientMetric(dir, base.bestObjective!),
        );
      if (this.sprintMode || (activeEvolved.length >= 4 && matched)) {
        base.pruned = true;
        this.log(`  [Foundry 交棒] 已有 ${activeEvolved.length} 个新演化算法接管，暖池 baseline 自动退场。`);
      }
    }

    // 历史导入算法反先发占坑：当本轮已有 >=4 个活跃新演化算法时，连续 6 次零有效产出的滞后 imp_* 自动交棒退场
    if (activeEvolved.length < 4) return;
    const champ = this.champAlgorithmId ? this.algorithms.get(this.champAlgorithmId) : undefined;
    const bestSolAlgo = this.pool.bestSolution()?.sourceAlgorithmId;
    for (const a of this.algorithms.values()) {
      if (a.pruned || !a.id.startsWith("imp_")) continue;
      if (a.id === bestSolAlgo || a.bestImprovements > 0) continue;
      if (a.runs < 10 || a.recentEffectiveHits.length < 6) continue;
      const last6Zero = a.recentEffectiveHits.slice(-6).every((h) => h === 0);
      if (!last6Zero) continue;
      const strictlyBeatsChamp =
        champ?.evalPrimaryMetric !== null &&
        champ?.evalPrimaryMetric !== undefined &&
        a.evalPrimaryMetric !== null &&
        isObjectiveBetter(dir, a.evalPrimaryMetric, champ.evalPrimaryMetric);
      if (!strictlyBeatsChamp) {
        a.pruned = true;
        this.log(`  [Foundry 导入交棒] ${a.id}（近 6 次零有效产出且已被新演化算法赶超），自动休眠让出核数。`);
      }
    }
  }

  /** 第一性原理 4 项精简调度：近期回报 + 近期热改率 + 近期活跃衰减质量分 + UCB 探索（保障官方冠军与新算法不被旧占坑者饿死） */
  private selectAlgorithm(): CompiledFoundryAlgo {
    const allList = Array.from(this.algorithms.values());
    if (allList.length === 1) return allList[0];
    const active = allList.filter((a) => !a.pruned);
    const list = active.length > 0 ? active : allList;
    if (list.length === 1) return list[0];

    // 新算法至少保证 4 次试用，官方冠军至少 8 次试用（防止尾声才出炉的融合冠军来不及升挡）
    const coldNew = list.filter((a) => a.runs < (a.id === this.champAlgorithmId ? 8 : 4));
    if (coldNew.length > 0) return coldNew[Math.floor(Math.random() * coldNew.length)];

    const totalRuns = Math.max(1, this.totalWorkersRuns);
    const dir = this.problem.objective.direction;
    const bestPoolObj = this.pool.bestObjective;
    const scores = list.map((a) => {
      const recentReward = meanOf(a.recentRewards) ?? 0.2;
      const recentWarm = meanOf(a.recentWarmResults) ?? 0;
      let quality = 0;
      if (a.bestObjective !== null && bestPoolObj !== null) {
        const diff = Math.max(0, orientMetric(dir, a.bestObjective) - orientMetric(dir, bestPoolObj));
        quality = 1 / (1 + diff / Math.max(1, Math.abs(bestPoolObj) * 0.05 + 1));
      }
      // 近期活跃度衰减：已跑 >=10 次但近期零有效产出的旧占坑者平滑交出历史极值红利，杜绝陈旧最佳解永久霸核
      const recentActive = meanOf(a.recentEffectiveHits) ?? 0.5;
      const freshness = a.runs >= 10 ? 0.35 + 0.65 * Math.min(1, recentActive * 3) : 1.0;
      quality *= freshness;
      const ucb = Math.sqrt(((this.sprintMode ? 0.35 : 0.7) * Math.log(totalRuns + 1)) / (a.runs + 1));
      return recentReward * 2.0 + recentWarm * (this.sprintMode ? 1.4 : 1.0) + quality * 1.1 + ucb;
    });

    let candIndices = list.map((_, i) => i);
    if (this.sprintMode && list.length > 4 && Math.random() < 0.85) {
      candIndices = [...candIndices].sort((a, b) => scores[b] - scores[a]).slice(0, 4);
      // 冲刺 Top-4 硬保障：官方校准冠军若在活跃列表中且未入 Top-4，保底占领第 4 槽位
      if (this.champAlgorithmId) {
        const champIdx = list.findIndex((a) => a.id === this.champAlgorithmId);
        if (champIdx >= 0 && !candIndices.includes(champIdx)) {
          candIndices[candIndices.length - 1] = champIdx;
        }
      }
    }
    const temp = this.sprintMode ? 0.25 : 0.45;
    const maxScore = Math.max(...candIndices.map((i) => scores[i]));
    const weights = candIndices.map((i) => Math.exp((scores[i] - maxScore) / temp));
    let r = Math.random() * weights.reduce((acc, w) => acc + w, 0);
    for (let k = 0; k < candIndices.length; k++) {
      r -= weights[k];
      if (r <= 0) return list[candIndices[k]];
    }
    return list[candIndices[candIndices.length - 1]];
  }

  /** 冷/热独立对数时间级别选择（×2 向上试探 / ÷2 回测对照 / 尾声自适应降挡） */
  private chooseBudgetLevel(algo: CompiledFoundryAlgo, mode: "cold" | "warm", wantHighSlot: boolean): number {
    const rem = this.remainingWallSecs();
    const hardMax = secsToMaxBudgetLevel(Math.max(7.5, rem - 10), -3, 10);
    const algoMax = algo.id === "baseline" ? Math.min(0, hardMax) : hardMax;
    const probeMax = Math.min(
      algoMax,
      secsToMaxBudgetLevel(Math.max(7.5, (rem - 10) * (this.sprintMode ? 0.78 : 0.65)), -3, 10),
    );
    const cur = Math.min(mode === "cold" ? algo.coldLevel : algo.warmLevel, algoMax);
    const curBucket = this.getOrCreateLevelStat(algo, cur)[mode];
    const nextLv = cur + 1;
    const nextBucket = algo.levelStats.get(nextLv)?.[mode];
    const stagnantSecs = Math.max(0, this.elapsedWallSecs() - this.pool.lastImprovedWallSecs);

    const minBeforeProbe =
      mode === "cold" && algo.evalScalingGain2x !== null && algo.evalScalingGain2x >= 4 ? 2 : 3;
    if (
      nextLv <= probeMax &&
      (wantHighSlot || nextLv < 2) &&
      curBucket.runs >= minBeforeProbe &&
      this.workerSeq >= (nextBucket?.cooldownUntilSeq ?? 0)
    ) {
      const prob = wantHighSlot ? (stagnantSecs > budgetLevelToSecs(Math.max(0, cur)) * 2.5 ? 0.8 : 0.6) : 0.3;
      if (Math.random() < prob) return nextLv;
    }

    if (!wantHighSlot && cur > -1) {
      const downProb = stagnantSecs < budgetLevelToSecs(Math.max(-1, cur - 1)) ? 0.3 : 0.15;
      if (Math.random() < downProb) return cur - 1;
    }
    if (!wantHighSlot && cur >= 2 && this.activeHighWorkers >= this.maxHighLevelWorkers()) {
      return Math.min(1, algoMax);
    }
    return cur;
  }

  /** 冷/热完全独立的 ×2 升挡 / ÷2 降挡 / 饱和冷却状态机 */
  private updateLevelDynamics(
    algo: CompiledFoundryAlgo,
    level: number,
    mode: "cold" | "warm",
    scoredObjective: number,
    strictlyImprovedInit: boolean,
    isRealScore: boolean,
    effectiveHit: boolean,
    isNewBest: boolean,
  ): void {
    const dir = this.problem.objective.direction;
    const b = this.getOrCreateLevelStat(algo, level)[mode];
    b.runs += 1;
    if (strictlyImprovedInit) b.strictImps += 1;
    pushBounded(b.recentHits, effectiveHit ? 1 : 0, 6);
    if (isRealScore) {
      b.validCount += 1;
      b.sum += scoredObjective;
      pushBounded(b.recentScores, scoredObjective, 6);
      if (b.best === null || isObjectiveBetter(dir, scoredObjective, b.best)) b.best = scoredObjective;
    }

    if (isNewBest) {
      for (const a of this.algorithms.values()) {
        for (const ls of a.levelStats.values()) {
          ls.cold.cooldownUntilSeq = 0;
          ls.warm.cooldownUntilSeq = 0;
        }
      }
    }
    if (algo.id === "baseline" && level > 0) return;

    const curLv = mode === "cold" ? algo.coldLevel : algo.warmLevel;
    const modeLabel = mode === "cold" ? "冷启" : "热启";

    if (level > curLv) {
      if (!isNewBest && this.workerSeq < b.cooldownUntilSeq) return;
      const curB = algo.levelStats.get(curLv)?.[mode];
      const beatsBest = b.best !== null && curB?.best !== null && curB?.best !== undefined && isObjectiveBetter(dir, b.best, curB.best);
      let beatsCur = beatsBest;
      let samples = b.runs;
      if (mode === "cold") {
        samples = b.validCount;
        const hiM = meanOf(b.recentScores);
        const loM = curB ? meanOf(curB.recentScores) : null;
        if (hiM !== null && loM !== null && orientMetric(dir, loM) - orientMetric(dir, hiM) >= Math.max(0.5, Math.abs(loM) * 0.005)) {
          beatsCur = true;
        }
      } else {
        const hiRate = b.runs > 0 ? b.strictImps / b.runs : 0;
        const loRate = curB && curB.runs > 0 ? curB.strictImps / curB.runs : 0;
        if (b.strictImps >= 2 && hiRate > loRate + 0.08) beatsCur = true;
      }

      if (isNewBest || (samples >= 2 && beatsCur)) {
        if (mode === "cold") algo.coldLevel = level;
        else algo.warmLevel = level;
        this.log(`  [Foundry ${modeLabel}升挡 ×2] ${algo.id}：${formatBudgetLevel(curLv)} -> ${formatBudgetLevel(level)}`);
      } else if (samples >= 3 && !beatsCur) {
        b.cooldownUntilSeq = this.workerSeq + 24;
        this.log(`  [Foundry ${modeLabel}饱和止步] ${algo.id} 在 ${formatBudgetLevel(level)} 试探 ${samples} 次未占优，独立冷却上探。`);
      }
      return;
    }

    if (level === curLv && curLv > -1) {
      const lowB = algo.levelStats.get(curLv - 1)?.[mode];
      const stalled = b.recentHits.length >= 6 && b.recentHits.every((h) => h === 0);
      const noBetterThanLow = lowB && lowB.best !== null && (b.best === null || !isObjectiveBetter(dir, b.best, lowB.best));
      if (stalled && noBetterThanLow) {
        if (mode === "cold") algo.coldLevel -= 1;
        else algo.warmLevel -= 1;
        b.cooldownUntilSeq = this.workerSeq + 24;
        this.log(
          `  [Foundry ${modeLabel}降挡 ÷2] ${algo.id}：${formatBudgetLevel(curLv)} -> ${formatBudgetLevel(curLv - 1)}`,
        );
      }
    }
  }

  private planWorkUnit(algo: CompiledFoundryAlgo, wantHighSlot: boolean) {
    const rem = this.remainingWallSecs();
    const stagnantSecs = Math.max(0, this.elapsedWallSecs() - this.pool.lastImprovedWallSecs);
    const deepStagnant = stagnantSecs > budgetLevelToSecs(Math.max(0, this.baseEvalLevel + 2));
    const severeStagnant = stagnantSecs > budgetLevelToSecs(Math.max(1, this.baseEvalLevel + 3));

    const canWarm = algo.supportsWarmStart && this.pool.size > 0;
    let warmProb =
      this.coldRatio !== undefined
        ? 1 - this.coldRatio
        : wantHighSlot
          ? deepStagnant
            ? 0.38
            : 0.48
          : 0.6;
    if (this.coldRatio === undefined) {
      if (algo.role === "breaker") warmProb = wantHighSlot && severeStagnant ? 0.7 : 0.86;
      else if (algo.role === "refine") warmProb = wantHighSlot && severeStagnant ? 0.6 : 0.8;
      else if (algo.role === "explore") warmProb = wantHighSlot ? 0.22 : 0.32;
    }

    const mode: "cold" | "warm" = canWarm && Math.random() < warmProb ? "warm" : "cold";
    const budgetLevel = this.chooseBudgetLevel(algo, mode, wantHighSlot);
    let initSol = null;
    if (mode === "warm") {
      const r = Math.random();
      const strat: "best" | "tournament" | "diverse" = this.sprintMode
        ? severeStagnant
          ? r < 0.5 ? "best" : r < 0.78 ? "tournament" : "diverse"
          : r < 0.62 ? "best" : r < 0.88 ? "tournament" : "diverse"
        : algo.role === "breaker"
          ? r < 0.58 ? "best" : r < 0.88 ? "tournament" : "diverse"
          : r < 0.35 ? "best" : r < 0.75 ? "tournament" : "diverse";
      initSol = this.pool.sampleForWarmStart(strat, this.sprintMode);
    }

    const bestPool = this.pool.bestSolution();
    const dir = this.problem.objective.direction;
    const isInitAtBest = Boolean(
      initSol && bestPool && (initSol.id === bestPool.id || !isObjectiveBetter(dir, bestPool.objective, initSol.objective)),
    );
    const recombineProb = severeStagnant ? 0.45 : deepStagnant ? 0.35 : 0.25;
    const usePoolDir = Boolean(
      initSol && algo.supportsInitDir && this.pool.size >= 2 && (isInitAtBest || Math.random() < recombineProb),
    );
    const rawMate = initSol && algo.supportsInitMate && this.pool.size >= 2 ? this.pool.sampleDistinctMate(initSol.id) : null;
    const mateSol =
      initSol && rawMate && (usePoolDir || isInitAtBest || !isObjectiveBetter(dir, rawMate.objective, initSol.objective))
        ? rawMate
        : null;
    const initDirPath = usePoolDir ? this.pool.activePoolDir : undefined;

    let effectiveInputObj = initSol?.objective;
    if (mateSol && effectiveInputObj !== undefined && isObjectiveBetter(dir, mateSol.objective, effectiveInputObj)) {
      effectiveInputObj = mateSol.objective;
    }
    if (initDirPath && bestPool && effectiveInputObj !== undefined && isObjectiveBetter(dir, bestPool.objective, effectiveInputObj)) {
      effectiveInputObj = bestPool.objective;
    }

    const budgetSecs = Math.max(5, Math.min(budgetLevelToSecs(budgetLevel), Math.max(5, rem - 8)));
    return {
      mode: (initSol ? "warm" : "cold") as "cold" | "warm",
      budgetLevel,
      isHighLevel: budgetLevel >= 2,
      initSolutionId: initSol?.id,
      initSolutionPath: initSol?.filePath,
      initSolutionObjective: effectiveInputObj,
      initMatePath: mateSol?.filePath,
      initDirPath,
      budgetSecs: Math.round(budgetSecs * 10) / 10,
    };
  }

  private launchOneWorker(wantHighSlot: boolean): void {
    const algo = this.selectAlgorithm();
    const plan = this.planWorkUnit(algo, wantHighSlot);
    const seed = ++this.seedSeq;
    const wid = ++this.workerSeq;
    const workDir = path.join(this.runsDir, `w${wid}_${algo.id}_${plan.mode}_R${String(plan.budgetLevel).replace("-", "m")}`);

    this.activeWorkers += 1;
    if (plan.isHighLevel) this.activeHighWorkers += 1;
    algo.runs += 1;
    algo.lastDispatchedSeq = wid;
    if (plan.mode === "cold") algo.coldRuns += 1;
    else algo.warmRuns += 1;
    if (plan.budgetLevel >= 1) algo.longRuns += 1;

    void (async () => {
      ensureDir(workDir);
      try {
        const { scorer, data } = await this.ensureScorerLoaded();
        const run = await runRustSolverSeed({
          binPath: algo.binPath,
          dataDir: this.problem.solver?.dataDir ?? path.join(this.problem.problemDir, "data"),
          timeBudget: plan.budgetSecs,
          seed,
          threads: this.threadsPerWorker,
          workDir,
          outputFilename: `sol_${wid}.txt`,
          initSolutionPath: plan.initSolutionPath,
          initMatePath: plan.initMatePath,
          initDirPath: plan.initDirPath,
          extraArgs: this.problem.solver?.extraArgs,
          signal: this.abortController.signal,
        });

        this.totalWorkersRuns += 1;
        this.totalCpuSecs += run.wallSecs * this.threadsPerWorker;
        algo.totalCpuSecs += run.wallSecs * this.threadsPerWorker;

        if (!run.ok) {
          pushBounded(algo.recentRewards, 0, 20);
          if (plan.mode === "warm") pushBounded(algo.recentWarmResults, 0, 16);
          pushBounded(algo.recentEffectiveHits, 0, 16);
          if (plan.mode === "warm" && !this.abortController.signal.aborted) {
            const err = run.error ?? "";
            const isTransient = err.includes("超时") || err.includes("时间预算") || err.includes("取消");
            if (!isTransient) {
              if (plan.initMatePath || plan.initDirPath) {
                algo.supportsInitMate = false;
                algo.supportsInitDir = false;
              } else if (algo.warmSuccessCount === 0 && ++algo.warmFailCount >= 2) {
                algo.supportsWarmStart = false;
                this.log(`  [Foundry] ${algo.id} 不兼容 --init，降级为纯冷启动。`);
              }
            }
          }
          return;
        }

        const scored = await scorer.evaluateSolution(run.outputPath, data);
        if (!scored.valid || scored.objective === undefined || !Number.isFinite(scored.objective)) {
          pushBounded(algo.recentRewards, 0, 20);
          if (plan.mode === "warm") pushBounded(algo.recentWarmResults, 0, 16);
          pushBounded(algo.recentEffectiveHits, 0, 16);
          return;
        }
        if (plan.mode === "warm") algo.warmSuccessCount += 1;

        const dir = this.problem.objective.direction;
        const existedBefore = this.pool.hasHashOfFile(run.outputPath);
        const strictlyImprovedInit =
          plan.mode === "warm" &&
          !existedBefore &&
          plan.initSolutionObjective !== undefined &&
          isObjectiveBetter(dir, scored.objective, plan.initSolutionObjective);

        if (plan.mode === "warm") pushBounded(algo.recentWarmResults, strictlyImprovedInit ? 1 : 0, 16);
        if (strictlyImprovedInit) algo.warmImprovements += 1;
        if (plan.mode === "cold" || strictlyImprovedInit) {
          if (algo.bestObjective === null || isObjectiveBetter(dir, scored.objective, algo.bestObjective)) {
            algo.bestObjective = scored.objective;
          }
        }

        const adm = this.pool.admit({
          solutionPath: run.outputPath,
          objective: scored.objective,
          metrics: scored.metrics ?? {},
          sourceAlgorithmId: algo.id,
          sourceAlgorithmName: algo.name,
          sourceMode: plan.mode,
          parentSolutionId: plan.initSolutionId,
          seed,
          elapsedWallSecs: this.elapsedWallSecs(),
        });

        const effectiveAdmit = adm.admitted && (plan.mode === "cold" || strictlyImprovedInit || adm.isNewBest);
        const reward = adm.isNewBest ? 3.0 : effectiveAdmit ? 1.0 : strictlyImprovedInit ? 0.5 : adm.admitted ? 0.05 : 0.0;
        const effectiveHit = effectiveAdmit || strictlyImprovedInit || adm.isNewBest;
        pushBounded(algo.recentRewards, reward, 20);
        pushBounded(algo.recentEffectiveHits, effectiveHit ? 1 : 0, 16);

        this.updateLevelDynamics(
          algo,
          plan.budgetLevel,
          plan.mode,
          scored.objective,
          strictlyImprovedInit,
          plan.mode === "cold" || strictlyImprovedInit || adm.isNewBest,
          effectiveHit,
          adm.isNewBest,
        );

        if (effectiveAdmit) algo.admitted += 1;
        if (adm.isNewBest) {
          algo.bestImprovements += 1;
          const prevStr = adm.previousBestObjective !== null ? `${adm.previousBestObjective} -> ` : "";
          const parentTag = plan.initSolutionId ? ` (from ${plan.initSolutionId})` : "";
          this.log(
            `  ★★★ [新历史最优解!] ${prevStr}${scored.objective} | 算法=${algo.id}（${algo.name}）| [${formatBudgetLevel(plan.budgetLevel)}] mode=${plan.mode}${parentTag} | 墙钟=${formatDurationSecs(this.elapsedWallSecs())} | 剩余=${formatDurationSecs(this.remainingWallSecs())}`,
          );
        }

        this.maybeRetireBaseline();
        const protectedIds = this.getProtectedAlgorithmIds();
        const stalledLong =
          algo.runs >= 16 && algo.recentEffectiveHits.length >= 16 && algo.recentEffectiveHits.every((h) => h === 0);
        if (!algo.pruned && !protectedIds.has(algo.id) && stalledLong) {
          const otherActive = Array.from(this.algorithms.values()).filter((x) => x.id !== algo.id && !x.pruned).length;
          if (otherActive >= 4) {
            algo.pruned = true;
            this.log(`  [Foundry 休眠] ${algo.id}（近 16 次零有效产出），移出常规调度以集中算力。`);
          }
        }
      } catch {
        // 单 worker 异常不影响其他核
      } finally {
        fs.rmSync(workDir, { recursive: true, force: true });
        this.activeWorkers -= 1;
        if (plan.isHighLevel) this.activeHighWorkers -= 1;
        writeJsonAtomic(this.statsPath, this.getSummary());
        if (this.running && this.remainingWallSecs() > 10) this.pumpWorkers();
        if (this.activeWorkers === 0 && !this.running) {
          for (const r of this.idleResolvers.splice(0, this.idleResolvers.length)) r();
        }
      }
    })();
  }

  getSummary(): FoundrySummary {
    const dir = this.problem.objective.direction;
    const algorithms: FoundryAlgorithmStat[] = Array.from(this.algorithms.values())
      .map((a) => {
        const levelCurve: NonNullable<FoundryAlgorithmStat["levelCurve"]> = {};
        for (const lv of Array.from(a.levelStats.keys()).sort((x, y) => x - y)) {
          const st = a.levelStats.get(lv);
          if (!st) continue;
          const totalRuns = st.cold.runs + st.warm.runs;
          const validCnt = st.cold.validCount + st.warm.validCount;
          const bests = [st.cold.best, st.warm.best].filter((v): v is number => v !== null);
          const best =
            bests.length === 0
              ? null
              : bests.reduce((x, y) => (isObjectiveBetter(dir, y, x) ? y : x));
          levelCurve[`R${lv}`] = {
            runs: totalRuns,
            best,
            mean: validCnt > 0 ? Math.round(((st.cold.sum + st.warm.sum) / validCnt) * 10) / 10 : null,
            coldRuns: st.cold.runs,
            coldBest: st.cold.best,
            coldMean: st.cold.validCount > 0 ? Math.round((st.cold.sum / st.cold.validCount) * 10) / 10 : null,
            warmRuns: st.warm.runs,
            warmBest: st.warm.best,
            warmImps: st.warm.strictImps,
          };
        }
        return {
          id: a.id,
          name: a.name,
          role: a.role,
          supportsWarmStart: a.supportsWarmStart,
          supportsInitMate: a.supportsInitMate,
          supportsInitDir: a.supportsInitDir,
          runs: a.runs,
          coldRuns: a.coldRuns,
          warmRuns: a.warmRuns,
          longRuns: a.longRuns,
          warmImprovements: a.warmImprovements,
          pruned: a.pruned,
          currentLevel: Math.max(a.coldLevel, a.warmLevel),
          coldLevel: a.coldLevel,
          warmLevel: a.warmLevel,
          levelCurve: Object.keys(levelCurve).length > 0 ? levelCurve : undefined,
          admitted: a.admitted,
          bestImprovements: a.bestImprovements,
          bestObjective: a.bestObjective,
          totalCpuSecs: Math.round(a.totalCpuSecs * 10) / 10,
        };
      })
      .sort((a, b) => {
        if (b.bestImprovements !== a.bestImprovements) return b.bestImprovements - a.bestImprovements;
        if (b.admitted !== a.admitted) return b.admitted - a.admitted;
        if ((b.warmImprovements ?? 0) !== (a.warmImprovements ?? 0)) {
          return (b.warmImprovements ?? 0) - (a.warmImprovements ?? 0);
        }
        if (a.bestObjective !== null && b.bestObjective !== null && a.bestObjective !== b.bestObjective) {
          return orientMetric(dir, a.bestObjective) - orientMetric(dir, b.bestObjective);
        }
        return b.runs - a.runs;
      });

    return {
      totalWorkersRuns: this.totalWorkersRuns,
      totalCpuSecs: Math.round(this.totalCpuSecs * 10) / 10,
      wallElapsedSecs: Math.round(this.elapsedWallSecs() * 10) / 10,
      bestObjective: this.pool.bestObjective,
      bestSolutionPath: this.pool.bestSolution()?.filePath ?? null,
      algorithms,
    };
  }

  formatStatsForPrompt(maxRows = 10): string {
    const s = this.getSummary();
    if (s.algorithms.length === 0) return "（多核求解工厂尚未注入算法）";
    const highCap = this.maxHighLevelWorkers();
    const activeCnt = s.algorithms.filter((a) => !a.pruned).length;
    const { coldBest, warmBest } = this.pool.coldWarmBestBreakdown();
    const stagnantSecs = Math.max(0, this.elapsedWallSecs() - this.pool.lastImprovedWallSecs);
    const warmSamples = Array.from(this.algorithms.values())
      .filter((a) => !a.pruned)
      .flatMap((a) => a.recentWarmResults);
    const warmRate = warmSamples.length > 0 ? `${((warmSamples.reduce((a, b) => a + b, 0) / warmSamples.length) * 100).toFixed(1)}%` : "-";
    const gapNote =
      coldBest && warmBest
        ? `冷启池最优=${coldBest.objective} vs 热启最优=${warmBest.objective} | `
        : coldBest
          ? `冷启池最优=${coldBest.objective} | `
          : "";
    const lines = [
      `- **多核工厂**：已跑 ${s.totalWorkersRuns} 次（活跃 ${activeCnt}/${s.algorithms.length} 算法，高挡位≥R2 上限 ${highCap} 核）| CPU \`${formatDurationSecs(s.totalCpuSecs)}\` | 剩余 \`${formatDurationSecs(this.remainingWallSecs())}\``,
      `- **冷热诊断**：${gapNote}活跃热改率=${warmRate} | 距上次破纪录=${formatDurationSecs(stagnantSecs)}`,
    ];
    for (const a of s.algorithms.slice(0, maxRows)) {
      const statusTag = a.pruned ? ", 已休眠" : "";
      const lvTag =
        a.coldLevel !== undefined && a.warmLevel !== undefined
          ? `, 冷=${formatBudgetLevel(a.coldLevel)}/热=${formatBudgetLevel(a.warmLevel)}`
          : "";
      let curvePart = "";
      if (a.levelCurve && Object.keys(a.levelCurve).length > 0) {
        const pts = Object.entries(a.levelCurve)
          .sort((x, y) => Number(x[0].slice(1)) - Number(y[0].slice(1)))
          .map(([k, v]) => {
            const p: string[] = [];
            if ((v.coldRuns ?? 0) > 0) p.push(`冷${v.coldBest ?? "-"}(均${v.coldMean ?? "-"}/${v.coldRuns})`);
            if ((v.warmRuns ?? 0) > 0) p.push(`热${v.warmBest ?? "-"}(改${v.warmImps ?? 0}/${v.warmRuns})`);
            return `${k}:${p.join("|")}`;
          })
          .join(" → ");
        curvePart = `，曲线=[${pts}]`;
      }
      lines.push(
        `  - \`${a.id}\`（${a.name}, role=${a.role}${lvTag}${statusTag}）：运行=${a.runs}（冷${a.coldRuns}/热${a.warmRuns}），入池=${a.admitted}，热改=${a.warmImprovements ?? 0}，破纪录=${a.bestImprovements}，最优=${a.bestObjective ?? "-"}${curvePart}`,
      );
    }
    return lines.join("\n");
  }
}

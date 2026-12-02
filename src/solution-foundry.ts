/**
 * 进程级多核协同解池求解工厂（SolutionFoundry）：
 * - 统一管理编译好的异构单核求解器二进制组合（Portfolio），动态按可用核数并发调度；
 * - 后台常驻运行：当演化 Agent 在等待模型推理时，后台多核持续刷解池、零 CPU 空转；
 *   每当新算法或深水破壁器通过验证，立即热注入组合上核干活；进入终极冲刺期时拉满全部核心；
 * - 采用 UCB / 贡献加权多臂老虎机调度算法组合，动态混合「冷启动新盆地探索」与「热启动精英解深水精修」，
 *   所有产出的解均经过问题官方只读 `score.ts` 独立验算后进入 `SolutionPool`。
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

interface LevelStat {
  runs: number;
  validCount: number;
  bestObjective: number | null;
  sumObjective: number;
  /** 冷启动分桶实测（与热启解耦，避免冷热均值混算误导 ×2 / ÷2） */
  coldRuns: number;
  coldValidCount: number;
  coldBest: number | null;
  coldSum: number;
  coldRecentScores: number[];
  /** 热启动分桶实测 */
  warmRuns: number;
  warmBest: number | null;
  warmStrictImps: number;
  effectiveHits: number;
  recentHits: number[];
  cooldownUntilSeq: number;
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
  warmStartFailedCount: number;
  /** 官方评测阶段的停滞率（0~1） */
  evalStagnationRate: number;
  /** 官方评测阶段在当前冠军上的热启动增量（minimize 下负值代表直接破壁） */
  evalWarmDelta: number | null;
  /** 官方评测阶段在次精英层上的热启动增量（当全局最优饱和时提供有梯度的精修信号） */
  evalWarmMidDelta: number | null;
  /** 官方评测实测的相邻 2 倍时长缩放收益（正值代表预算翻倍带来净提升） */
  evalScalingGain2x: number | null;
  /** 当前动态主力时长级别（以 1 分钟为零点 R0，60*2^k 秒，运行时按实测动态 ×2 / ÷2） */
  currentLevel: number;
  /** 按对数时间级别分桶的独立实测档案 */
  levelStats: Map<number, LevelStat>;
  runs: number;
  coldRuns: number;
  warmRuns: number;
  longRuns: number;
  /** 热启动严格改进父解的次数（原样透传 --init 不计入） */
  warmImprovements: number;
  /** 是否已因长期或近期深水区零有效产出而降权休眠 */
  pruned: boolean;
  admitted: number;
  bestImprovements: number;
  /** 仅记录冷启动或严格改进 --init 父解后取得的真实最优目标，防止零收益热启透传骗取质量分 */
  bestObjective: number | null;
  totalCpuSecs: number;
  lastDispatchedSeq: number;
  /** 最近滑动窗口（20 次）内的入池/破纪录回报，防止早期历史收益永久垄断算力 */
  recentRewards: number[];
  /** 最近滑动窗口（16 次）热启动严格改进记录（1=严格改进父解，0=未改进），消除早期浅水刷分偏差 */
  recentWarmResults: number[];
  /** 最近滑动窗口（16 次）任意有效产出记录（1=有效入池/严格热改/破纪录，0=无），用于近期深水停滞休眠 */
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
  /** 基准对数时间级别（以 1 分钟为零点 R0，默认 0=1m；运行时按各算法实测动态 ×2 / ÷2） */
  baseEvalLevel?: number;
  log?: (msg: string) => void;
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
    this.targetCores = Math.min(this.maxCores, Math.max(1, opts.initialTargetCores ?? this.maxCores));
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

  private async ensureScorerLoaded(): Promise<{ scorer: ProblemScorerModule; data: unknown }> {
    if (!this.scorer) {
      this.scorer = await loadProblemScorer(this.problem);
      this.scorerData = this.scorer.loadData
        ? await this.scorer.loadData(
            this.problem.scorer?.dataDir ?? path.join(this.problem.problemDir, "data"),
          )
        : undefined;
    }
    return { scorer: this.scorer, data: this.scorerData };
  }

  /** 编译并热注入一个求解器算法到多核组合中（可随时在运行中调用） */
  async registerAlgorithm(opts: {
    id: string;
    name: string;
    codePath: string;
    role?: FoundryAlgoRole;
    supportsWarmStart?: boolean;
    evalStagnationRate?: number;
    evalWarmDelta?: number | null;
    evalWarmMidDelta?: number | null;
    evalScalingGain2x?: number | null;
  }): Promise<boolean> {
    const existing = this.algorithms.get(opts.id);
    if (existing) {
      if (opts.name && opts.name !== opts.id) existing.name = opts.name;
      if (opts.role) existing.role = opts.role;
      if (typeof opts.evalStagnationRate === "number" && Number.isFinite(opts.evalStagnationRate)) {
        existing.evalStagnationRate = opts.evalStagnationRate;
      }
      if (opts.evalWarmDelta !== undefined) existing.evalWarmDelta = opts.evalWarmDelta;
      if (opts.evalWarmMidDelta !== undefined) existing.evalWarmMidDelta = opts.evalWarmMidDelta;
      if (opts.evalScalingGain2x !== undefined) {
        existing.evalScalingGain2x = opts.evalScalingGain2x;
        // 仅在该算法刚流式注入、尚未积累足够实测前，按官方实测缩放行为微调起始挡位
        if (existing.runs < 3 && opts.evalScalingGain2x !== null && opts.evalScalingGain2x <= 1.0) {
          existing.currentLevel = Math.max(-1, this.baseEvalLevel - 1);
        }
      }
      return true;
    }
    if (!fs.existsSync(opts.codePath)) return false;
    if (this.remainingWallSecs() <= 5) return false;

    const buildDir = path.join(this.binsDir, opts.id.replace(/[^a-zA-Z0-9_-]/g, "_"));
    ensureDir(buildDir);
    const compiled = await compileRustSolver({
      candidatePath: opts.codePath,
      workDir: buildDir,
      binaryName: `solver_${opts.id.replace(/[^a-zA-Z0-9_-]/g, "_")}`,
      signal: this.abortController.signal,
    });
    if (!compiled.ok || !compiled.binPath) {
      this.log(`  [Foundry] 编译 ${opts.id} 失败，跳过注入：${compiled.message.slice(0, 120)}`);
      return false;
    }

    // 静态快速初筛是否声明了可选的双亲 / 解池多解 CLI 参数（随后再通过运行探针实测验证）
    const srcText = fs.existsSync(opts.codePath) ? fs.readFileSync(opts.codePath, "utf-8") : "";
    const declaresInitMate = srcText.includes("--init-mate");
    const declaresInitDir = srcText.includes("--init-dir");

    const initLevel =
      opts.evalScalingGain2x !== undefined &&
      opts.evalScalingGain2x !== null &&
      opts.evalScalingGain2x <= 1.0
        ? Math.max(-1, this.baseEvalLevel - 1)
        : this.baseEvalLevel;

    const entry: CompiledFoundryAlgo = {
      id: opts.id,
      name: opts.name || opts.id,
      codePath: opts.codePath,
      binPath: compiled.binPath,
      role: opts.role ?? "general",
      supportsWarmStart: opts.supportsWarmStart ?? true,
      supportsInitMate: declaresInitMate,
      supportsInitDir: declaresInitDir,
      warmSuccessCount: 0,
      warmStartFailedCount: 0,
      evalStagnationRate:
        typeof opts.evalStagnationRate === "number" && Number.isFinite(opts.evalStagnationRate)
          ? opts.evalStagnationRate
          : 0.5,
      evalWarmDelta: opts.evalWarmDelta ?? null,
      evalWarmMidDelta: opts.evalWarmMidDelta ?? null,
      evalScalingGain2x: opts.evalScalingGain2x ?? null,
      currentLevel: initLevel,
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

    // 若解池已有最优解且未明确关闭热启动，做一次 1.5s 快速热启动（及双亲/解池）兼容探针
    const curBest = this.pool.bestSolution();
    if (entry.supportsWarmStart && curBest && this.remainingWallSecs() > 12) {
      const probeDir = path.join(this.runsDir, `probe_${entry.id}`);
      ensureDir(probeDir);
      const mateRec = entry.supportsInitMate ? this.pool.sampleDistinctMate(curBest.id) : null;
      const poolDirArg = entry.supportsInitDir ? this.pool.activePoolDir : undefined;
      try {
        const { scorer, data } = await this.ensureScorerLoaded();
        const probe = await runRustSolverSeed({
          binPath: entry.binPath,
          dataDir: this.problem.solver?.dataDir ?? path.join(this.problem.problemDir, "data"),
          timeBudget: 1.5,
          seed: this.nextSeed(),
          threads: this.threadsPerWorker,
          workDir: probeDir,
          initSolutionPath: curBest.filePath,
          initMatePath: mateRec?.filePath,
          initDirPath: poolDirArg,
          extraArgs: this.problem.solver?.extraArgs,
          signal: this.abortController.signal,
        });
        if (!probe.ok) {
          const isTimeoutErr =
            probe.error?.includes("超时") ||
            probe.error?.includes("时间预算") ||
            probe.error?.includes("取消");
          if (!isTimeoutErr) {
            // 若带了 --init-mate / --init-dir 失败，先关闭扩展参数并退回仅测 --init
            if (mateRec || poolDirArg) {
              entry.supportsInitMate = false;
              entry.supportsInitDir = false;
              const fallback = await runRustSolverSeed({
                binPath: entry.binPath,
                dataDir: this.problem.solver?.dataDir ?? path.join(this.problem.problemDir, "data"),
                timeBudget: 1.5,
                seed: this.nextSeed(),
                threads: this.threadsPerWorker,
                workDir: probeDir,
                initSolutionPath: curBest.filePath,
                extraArgs: this.problem.solver?.extraArgs,
                signal: this.abortController.signal,
              });
              if (fallback.ok) {
                const sc2 = await scorer.evaluateSolution(fallback.outputPath, data);
                if (sc2.valid && sc2.objective !== undefined && Number.isFinite(sc2.objective)) {
                  entry.warmSuccessCount += 1;
                } else {
                  entry.supportsWarmStart = false;
                }
              } else {
                entry.supportsWarmStart = false;
              }
            } else {
              entry.supportsWarmStart = false;
            }
          }
        } else {
          const scored = await scorer.evaluateSolution(probe.outputPath, data);
          if (scored.valid && scored.objective !== undefined && Number.isFinite(scored.objective)) {
            entry.warmSuccessCount += 1;
            const adm = this.pool.admit({
              solutionPath: probe.outputPath,
              objective: scored.objective,
              metrics: scored.metrics ?? {},
              sourceAlgorithmId: entry.id,
              sourceAlgorithmName: entry.name,
              sourceMode: "warm",
              parentSolutionId: curBest.id,
              seed: probe.seed,
              elapsedWallSecs: this.elapsedWallSecs(),
            });
            if (adm.isNewBest) {
              this.log(
                `  ★ [Foundry 热启动探针刷新最优] ${entry.id} -> ${scored.objective}（@${formatDurationSecs(this.elapsedWallSecs())}）`,
              );
            }
          } else {
            entry.supportsWarmStart = false;
            entry.supportsInitMate = false;
            entry.supportsInitDir = false;
          }
        }
      } catch {
        entry.supportsWarmStart = false;
        entry.supportsInitMate = false;
        entry.supportsInitDir = false;
      } finally {
        fs.rmSync(probeDir, { recursive: true, force: true });
      }
    }

    this.algorithms.set(entry.id, entry);
    const caps = [
      entry.supportsWarmStart ? "init" : "",
      entry.supportsInitMate ? "mate" : "",
      entry.supportsInitDir ? "dir" : "",
    ]
      .filter(Boolean)
      .join("+");
    this.log(
      `  [Foundry 注入] ${entry.id}（${entry.name}, role=${entry.role}, warm=[${caps || "无"}]）| 当前算法组合=${this.algorithms.size} 个`,
    );
    if (this.running) this.pumpWorkers();
    return true;
  }

  /** 同步最新官方算法冠军 ID，防止新冠军在冲刺期仅因 role=general 或试用次数少而被边缘化 */
  setChampionAlgorithm(id: string | null): void {
    this.champAlgorithmId = id;
  }

  /** 若某流式预注入的算法未通过正式验证，将其从活跃组合中移除 */
  unregisterAlgorithm(id: string): void {
    if (this.algorithms.delete(id)) {
      this.log(`  [Foundry 移除] ${id} 未通过正式验证，已移出多核组合。`);
    }
  }

  /** 动态调整并发核数（如演化期留 4 核给编译与自测，冲刺期拉满全部 16 核） */
  setTargetCores(cores: number, sprint = false): void {
    const next = Math.min(this.maxCores, Math.max(0, Math.floor(cores)));
    const changed = next !== this.targetCores || sprint !== this.sprintMode;
    this.targetCores = next;
    this.sprintMode = sprint;
    if (changed) {
      this.log(
        `  [Foundry 调度] 并发核数调整为 ${this.targetCores}/${this.maxCores}（模式=${this.sprintMode ? "全核冲刺" : "后台协同"}，剩余 ${formatDurationSecs(this.remainingWallSecs())}）`,
      );
      if (this.sprintMode) this.maybeRetireBaseline();
    }
    if (this.running) this.pumpWorkers();
  }

  /** 启动后台多核求解工厂 */
  async start(): Promise<void> {
    if (this.running) return;
    await this.ensureScorerLoaded();
    this.running = true;

    const remMs = Math.max(0, this.deadlineAtMs - Date.now());
    this.deadlineTimer = setTimeout(() => {
      this.log(`  [Foundry] 到达全局墙钟截止时间，停止派发并收尾当前工作进程...`);
      this.running = false;
      this.abortController.abort();
    }, remMs);

    this.log(
      `  [Foundry 启动] 多核解池工厂已启动（目标核数=${this.targetCores}/${this.maxCores}，剩余墙钟=${formatDurationSecs(this.remainingWallSecs())}）`,
    );
    this.pumpWorkers();
  }

  /** 优雅停止并等待全部在途 Worker 结束（到达 deadline 时自动强制中止） */
  async stopAndWait(abortImmediately = false): Promise<FoundrySummary> {
    this.running = false;
    if (abortImmediately) {
      this.abortController.abort();
    }
    if (this.activeWorkers > 0) {
      await new Promise<void>((resolve) => {
        this.idleResolvers.push(resolve);
      });
    }
    if (this.deadlineTimer) {
      clearTimeout(this.deadlineTimer);
      this.deadlineTimer = null;
    }
    const summary = this.getSummary();
    writeJsonAtomic(this.statsPath, summary);
    return summary;
  }

  /** 等待直到 deadline 耗尽（用于终极冲刺阶段或独立 `solve` 命令） */
  async waitUntilDeadline(): Promise<FoundrySummary> {
    const remMs = this.deadlineAtMs - Date.now();
    if (remMs > 0 && this.running) {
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

  private nextSeed(): number {
    this.seedSeq += 1;
    return this.seedSeq;
  }

  private maxConcurrentWorkers(): number {
    return Math.floor(this.targetCores / this.threadsPerWorker);
  }

  /** 高时长挡位（R2=4m 及以上）并发核数软上限，兼顾深水长程突破与低中挡位高频解池流动 */
  private maxHighLevelWorkers(): number {
    const cap = this.maxConcurrentWorkers();
    if (cap <= 2) return 0;
    const stagnantSecs = Math.max(0, this.elapsedWallSecs() - this.pool.lastImprovedWallSecs);
    const ratio = this.sprintMode && stagnantSecs > budgetLevelToSecs(this.baseEvalLevel + 2) ? 0.6 : 0.4;
    return Math.max(1, Math.floor(cap * ratio));
  }

  private pumpWorkers(): void {
    if (!this.running) return;
    if (this.algorithms.size === 0) return;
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
      st = {
        runs: 0,
        validCount: 0,
        bestObjective: null,
        sumObjective: 0,
        coldRuns: 0,
        coldValidCount: 0,
        coldBest: null,
        coldSum: 0,
        coldRecentScores: [],
        warmRuns: 0,
        warmBest: null,
        warmStrictImps: 0,
        effectiveHits: 0,
        recentHits: [],
        cooldownUntilSeq: 0,
      };
      algo.levelStats.set(level, st);
    }
    return st;
  }

  /** 判断某算法是否属于头部受保护主力（池内 Top-3 解贡献者 / 最新官方冠军 / 演化算法独立最优前 3），严禁因深水停滞被误休眠 */
  private getProtectedAlgorithmIds(): Set<string> {
    const out = this.pool.topContributorAlgorithmIds(3);
    out.delete("baseline");
    if (this.champAlgorithmId && this.champAlgorithmId !== "baseline") {
      out.add(this.champAlgorithmId);
    }
    const dir = this.problem.objective.direction;
    const evolvedRanked = Array.from(this.algorithms.values())
      .filter((a): a is CompiledFoundryAlgo & { bestObjective: number } => a.id !== "baseline" && a.bestObjective !== null)
      .sort((a, b) => orientMetric(dir, a.bestObjective) - orientMetric(dir, b.bestObjective));
    for (const a of evolvedRanked.slice(0, 3)) {
      out.add(a.id);
    }
    return out;
  }

  /** 若已有足够正式演化算法接棒，自动让过渡性质的 baseline 退场休眠，避免基线长期抢占多核算力 */
  private maybeRetireBaseline(): void {
    const base = this.algorithms.get("baseline");
    if (!base || base.pruned) return;
    const activeEvolved = Array.from(this.algorithms.values()).filter(
      (a) => a.id !== "baseline" && !a.pruned,
    );
    if (activeEvolved.length < 3) return;
    const dir = this.problem.objective.direction;
    const baseBest = base.bestObjective;
    const evolvedMatchedOrBeatBase =
      baseBest === null ||
      activeEvolved.some(
        (a) =>
          a.bestObjective !== null &&
          orientMetric(dir, a.bestObjective) <= orientMetric(dir, baseBest),
      );
    if ((this.sprintMode && activeEvolved.length >= 3) || (activeEvolved.length >= 4 && evolvedMatchedOrBeatBase)) {
      base.pruned = true;
      this.log(
        `  [Foundry 交棒] 已有 ${activeEvolved.length} 个活跃演化算法接管求解，暖池基线 baseline（累计 ${base.runs} 次）自动退场休眠。`,
      );
    }
  }

  /** 基于滑动窗口近期收益 + 官方热启与 2x 缩放增益 + 僵尸休眠 + Softmax 概率组合采样的多臂算法调度 */
  private selectAlgorithm(wantHighSlot: boolean): CompiledFoundryAlgo {
    const allList = Array.from(this.algorithms.values());
    if (allList.length === 1) return allList[0];

    // 剔除已长期零入池且零热启改进的休眠算法，避免冲刺期算力被僵尸算法稀释
    const activeList = allList.filter((a) => !a.pruned);
    const list = activeList.length > 0 ? activeList : allList;
    if (list.length === 1) return list[0];

    // 1. 优先保证刚注入的新算法至少获得 5 次试用机会，最新官方算法冠军至少获得 8 次试用机会（防止冲刺期被过早饿死）
    const coldNew = list.filter((a) => a.runs < (a.id === this.champAlgorithmId ? 8 : 5));
    if (coldNew.length > 0) {
      return coldNew[Math.floor(Math.random() * coldNew.length)];
    }

    // 2. 非冲刺期防饿死保底；冲刺期禁止强行复活陈旧/低贡献算法，确保算力聚焦头部精英
    const starveThreshold = Math.max(10, list.length * 4);
    const starved = list.filter((a) => this.workerSeq - a.lastDispatchedSeq >= starveThreshold);
    if (!this.sprintMode && starved.length > 0 && Math.random() < 0.3) {
      return starved[Math.floor(Math.random() * starved.length)];
    }

    const totalRuns = Math.max(1, this.totalWorkersRuns);
    const dir = this.problem.objective.direction;
    const bestPoolObj = this.pool.bestObjective;

    const scores = list.map((a) => {
      // 近期滑动窗口收益（最近 20 次）占主导，避免历史高分算法在停滞后永久垄断算力
      const recentMean =
        a.recentRewards.length > 0
          ? a.recentRewards.reduce((s, x) => s + x, 0) / a.recentRewards.length
          : 0.2;
      const lifetimeAdmit = (a.admitted + a.warmImprovements * 0.5) / Math.max(1, a.runs);
      // 近期滑动窗口（近 16 次）热启动严格改进率，彻底消除早期浅水刷分造成的霸榜偏差
      const warmImproveRate =
        a.recentWarmResults.length > 0
          ? a.recentWarmResults.reduce((s, x) => s + x, 0) / a.recentWarmResults.length
          : 0;
      let qualityBonus = 0;
      // 仅使用真实冷启动或严格改进 --init 父解后的 bestObjective 计算质量分，杜绝透传父解骗分
      if (a.bestObjective !== null && bestPoolObj !== null) {
        const diff = Math.max(0, orientMetric(dir, a.bestObjective) - orientMetric(dir, bestPoolObj));
        qualityBonus = 1 / (1 + diff / Math.max(1, Math.abs(bestPoolObj) * 0.05 + 1));
      }
      // 官方热启动评测已验证能直接破壁（或次精英层有显著推进）的算法获得加分
      let warmProofBoost = 0;
      if (a.supportsWarmStart && a.evalWarmDelta !== null) {
        const orientedDelta = dir === "minimize" ? -a.evalWarmDelta : a.evalWarmDelta;
        if (orientedDelta > 0) warmProofBoost = Math.min(0.85, 0.25 + orientedDelta * 0.12);
      }
      if (warmProofBoost === 0 && a.supportsWarmStart && a.evalWarmMidDelta !== null) {
        const orientedMidDelta = dir === "minimize" ? -a.evalWarmMidDelta : a.evalWarmMidDelta;
        if (orientedMidDelta > 0) warmProofBoost = Math.min(0.55, 0.12 + orientedMidDelta * 0.06);
      }
      // 高时长挡位优先分配给已验证具备正向 2x 缩放能力或已自然爬升至高挡位的活跃算法
      const hasContribution = a.admitted > 0 || a.warmImprovements > 0 || a.runs < 8;
      const scalingBoost =
        wantHighSlot && hasContribution
          ? a.currentLevel >= 1
            ? Math.min(0.65, 0.25 + a.currentLevel * 0.12)
            : a.evalScalingGain2x !== null && a.evalScalingGain2x > 2
              ? Math.min(0.55, 0.15 + a.evalScalingGain2x * 0.04)
              : a.role === "explore" || a.role === "refine"
                ? 0.18
                : 0
          : 0;
      // 冲刺期偏向支持热启动的深水精修/破壁器，给予最新官方算法冠军适当保底加权；已有 >=2 个演化算法时温和压低 baseline 权重
      const evolvedCount = list.filter((x) => x.id !== "baseline").length;
      const baselinePenalty = a.id === "baseline" && evolvedCount >= 2 ? -0.65 : 0;
      const champBoost = a.id === this.champAlgorithmId ? 0.25 : 0;
      const roleBoost =
        this.sprintMode && a.supportsWarmStart && (a.role === "breaker" || a.role === "refine")
          ? 0.45
          : this.sprintMode && a.supportsWarmStart
            ? 0.12
            : 0;
      const ucb = Math.sqrt(((this.sprintMode ? 0.35 : 0.7) * Math.log(totalRuns + 1)) / (a.runs + 1));
      return (
        recentMean * 2.2 +
        warmImproveRate * (this.sprintMode ? 1.4 : 0.8) +
        lifetimeAdmit * 0.5 +
        qualityBonus * 1.1 +
        warmProofBoost +
        scalingBoost +
        roleBoost +
        champBoost +
        baselinePenalty +
        ucb
      );
    });

    // 3. 冲刺期聚焦 Top-K（85% 概率仅从综合得分前 4 精英中采样，15% 保留异构长尾探索），防旧算法稀释算力
    let candIndices = list.map((_, i) => i);
    if (this.sprintMode && list.length > 4 && Math.random() < 0.85) {
      candIndices = [...candIndices].sort((a, b) => scores[b] - scores[a]).slice(0, 4);
    }
    const temp = this.sprintMode ? 0.22 : 0.46;
    const maxScore = Math.max(...candIndices.map((i) => scores[i]));
    const weights = candIndices.map((i) => Math.exp((scores[i] - maxScore) / temp));
    const sumW = weights.reduce((acc, w) => acc + w, 0);
    let r = Math.random() * sumW;
    for (let k = 0; k < candIndices.length; k++) {
      r -= weights[k];
      if (r <= 0) return list[candIndices[k]];
    }
    return list[candIndices[candIndices.length - 1]];
  }

  /** 根据算法当前挡位、历史实测缩放曲线与剩余墙钟动态选择本次运行的对数时间级别（×2 向上试探 / ÷2 回调 / 尾声自适应降挡） */
  private chooseBudgetLevel(algo: CompiledFoundryAlgo, wantHighSlot: boolean): number {
    const rem = this.remainingWallSecs();
    const hardMaxLevel = secsToMaxBudgetLevel(Math.max(7.5, rem - 10), -3, 10);
    // 暖池过渡性质的 baseline 封顶在 R0(1m)，避免它在 G1 独跑期升到 R2/R3 霸占长核阻碍新算法接棒
    const algoMaxLevel = algo.id === "baseline" ? Math.min(0, hardMaxLevel) : hardMaxLevel;
    const probeMaxLevel = Math.min(
      algoMaxLevel,
      secsToMaxBudgetLevel(Math.max(7.5, (rem - 10) * (this.sprintMode ? 0.78 : 0.65)), -3, 10),
    );
    const cur = Math.min(algo.currentLevel, algoMaxLevel);
    const curStat = this.getOrCreateLevelStat(algo, cur);
    const nextLevel = cur + 1;
    const nextStat = algo.levelStats.get(nextLevel);
    const stagnantSecs = Math.max(0, this.elapsedWallSecs() - this.pool.lastImprovedWallSecs);
    const stagnantLong = stagnantSecs > budgetLevelToSecs(Math.max(0, cur)) * 2.5;
    const recentlyImproved = stagnantSecs < budgetLevelToSecs(Math.max(-1, cur - 1));

    // 1. 动态 ×2 向上试探：在当前挡位积累足够样本且目标挡位不在冷却期时，试探下一挡位以验证是否随预算翻倍持续变强
    const minSamplesBeforeProbe =
      algo.evalScalingGain2x !== null && algo.evalScalingGain2x >= 5 ? 2 : 3;
    const canProbeUp =
      nextLevel <= probeMaxLevel &&
      (wantHighSlot || nextLevel < 2) &&
      curStat.runs >= minSamplesBeforeProbe &&
      this.workerSeq >= (nextStat?.cooldownUntilSeq ?? 0);
    if (canProbeUp) {
      const probeProb = wantHighSlot ? (stagnantLong ? 0.78 : 0.58) : 0.3;
      if (Math.random() < probeProb) {
        return nextLevel;
      }
    }

    // 2. 动态 ÷2 向下采样：非高挡位槽位小概率回测 cur-1，既在刚破纪录时快速收割新盆地红利，也为升/降挡提供实时对照基线
    if (!wantHighSlot && cur > -1) {
      const downProb = recentlyImproved ? 0.32 : 0.15;
      if (Math.random() < downProb) {
        return cur - 1;
      }
    }

    // 3. 常规运行当前主力挡位（非高挡位槽位在高核已满时自动封在 R1=2m 内，保障低中挡位流动性）
    if (!wantHighSlot && cur >= 2 && this.activeHighWorkers >= this.maxHighLevelWorkers()) {
      return Math.min(1, algoMaxLevel);
    }
    return cur;
  }

  /** 按本次实测终值更新该算法在各对数时间级别上的冷/热分桶档案，并动态裁决 ×2 升挡或 ÷2 降挡（带冷却防乒乓） */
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
    const st = this.getOrCreateLevelStat(algo, level);
    st.runs += 1;
    if (effectiveHit) st.effectiveHits += 1;
    st.recentHits.push(effectiveHit ? 1 : 0);
    if (st.recentHits.length > 6) st.recentHits.shift();

    if (mode === "cold") {
      st.coldRuns += 1;
      if (isRealScore) {
        st.coldValidCount += 1;
        st.coldSum += scoredObjective;
        st.coldRecentScores.push(scoredObjective);
        if (st.coldRecentScores.length > 6) st.coldRecentScores.shift();
        if (st.coldBest === null || isObjectiveBetter(dir, scoredObjective, st.coldBest)) {
          st.coldBest = scoredObjective;
        }
      }
    } else {
      st.warmRuns += 1;
      if (strictlyImprovedInit) st.warmStrictImps += 1;
      if (isRealScore) {
        if (st.warmBest === null || isObjectiveBetter(dir, scoredObjective, st.warmBest)) {
          st.warmBest = scoredObjective;
        }
      }
    }

    if (isRealScore) {
      st.validCount += 1;
      st.sumObjective += scoredObjective;
      if (st.bestObjective === null || isObjectiveBetter(dir, scoredObjective, st.bestObjective)) {
        st.bestObjective = scoredObjective;
      }
    }

    // 全局破纪录时清零全部算法的高挡位冷却，让各强算法在新盆地上重新获得 ×2 试探机会
    if (isNewBest) {
      for (const a of this.algorithms.values()) {
        for (const ls of a.levelStats.values()) {
          ls.cooldownUntilSeq = 0;
        }
      }
    }

    // 暖池基线封顶在 R0，不参与高挡位升挡
    if (algo.id === "baseline" && level > 0) return;

    const recentMeanOf = (arr: number[]): number | null =>
      arr.length > 0 ? arr.reduce((s, x) => s + x, 0) / arr.length : null;

    // 判定 ×2 升挡或饱和冷却（严格同口径：冷启比冷启近窗均值/最优，热启比热启最优/严改；冷却期内仅破纪录可升挡，杜绝在途任务乒乓回弹！）
    if (level > algo.currentLevel) {
      if (!isNewBest && this.workerSeq < st.cooldownUntilSeq) {
        return;
      }
      const curStat = algo.levelStats.get(algo.currentLevel);
      let beatsCur = false;
      let sampleCount = 0;
      let detail = "";

      if (mode === "cold") {
        sampleCount = st.coldValidCount;
        const highMean = recentMeanOf(st.coldRecentScores);
        const curMean = curStat ? recentMeanOf(curStat.coldRecentScores) : null;
        const beatsColdBest =
          st.coldBest !== null &&
          curStat?.coldBest !== null &&
          curStat?.coldBest !== undefined &&
          isObjectiveBetter(dir, st.coldBest, curStat.coldBest);
        const beatsColdMean =
          highMean !== null &&
          curMean !== null &&
          orientMetric(dir, curMean) - orientMetric(dir, highMean) >=
            Math.max(0.5, Math.abs(curMean) * 0.005);
        beatsCur = beatsColdBest || beatsColdMean;
        detail = `冷最优 ${curStat?.coldBest ?? "-"} -> ${st.coldBest ?? "-"}${curMean !== null && highMean !== null ? `，冷近均 ${curMean.toFixed(1)} -> ${highMean.toFixed(1)}` : ""}`;
      } else {
        sampleCount = st.warmRuns;
        const beatsWarmBest =
          st.warmBest !== null &&
          curStat?.warmBest !== null &&
          curStat?.warmBest !== undefined &&
          isObjectiveBetter(dir, st.warmBest, curStat.warmBest);
        const highWarmRate = st.warmRuns > 0 ? st.warmStrictImps / st.warmRuns : 0;
        const curWarmRate = curStat && curStat.warmRuns > 0 ? curStat.warmStrictImps / curStat.warmRuns : 0;
        beatsCur = beatsWarmBest || (st.warmStrictImps >= 2 && highWarmRate > curWarmRate + 0.08);
        detail = `热最优 ${curStat?.warmBest ?? "-"} -> ${st.warmBest ?? "-"}，热改率 ${(curWarmRate * 100).toFixed(0)}% -> ${(highWarmRate * 100).toFixed(0)}%`;
      }

      if (isNewBest || (sampleCount >= 2 && beatsCur)) {
        const oldLv = algo.currentLevel;
        algo.currentLevel = level;
        this.log(
          `  [Foundry 升挡 ×2] ${algo.id}：${formatBudgetLevel(oldLv)} -> ${formatBudgetLevel(level)}（${detail}）`,
        );
      } else if (sampleCount >= 3 && !beatsCur) {
        st.cooldownUntilSeq = this.workerSeq + 24;
        this.log(
          `  [Foundry 饱和止步] ${algo.id} 在 ${formatBudgetLevel(level)} 试探 ${sampleCount} 次未显著优于 ${formatBudgetLevel(algo.currentLevel)}，保持当前挡位并冷却上探。`,
        );
      }
      return;
    }

    // 判定 ÷2 降挡：若在当前高挡位近 6 次连续零有效产出，且低一挡位在同口径上不劣于当前挡位，则自动回落 ÷2 并挂冷却
    if (level === algo.currentLevel && algo.currentLevel > -1) {
      const lowStat = algo.levelStats.get(algo.currentLevel - 1);
      const stalledAtCur = st.recentHits.length >= 6 && st.recentHits.every((h) => h === 0);
      const noBetterThanLow =
        lowStat &&
        lowStat.bestObjective !== null &&
        (st.bestObjective === null || !isObjectiveBetter(dir, st.bestObjective, lowStat.bestObjective));
      if (stalledAtCur && noBetterThanLow) {
        const oldLv = algo.currentLevel;
        algo.currentLevel -= 1;
        st.cooldownUntilSeq = this.workerSeq + 24;
        this.log(
          `  [Foundry 降挡 ÷2] ${algo.id}：${formatBudgetLevel(oldLv)} -> ${formatBudgetLevel(algo.currentLevel)}（近 6 次零有效产出且未优于低一挡位）`,
        );
      }
    }
  }

  /** 按算法角色、动态对数时间级别、解池状态与剩余时间决定冷/热启动、双亲解及单次时间预算 */
  private planWorkUnit(
    algo: CompiledFoundryAlgo,
    wantHighSlot: boolean,
  ): {
    mode: "cold" | "warm";
    budgetLevel: number;
    isHighLevel: boolean;
    initSolutionId?: string;
    initSolutionPath?: string;
    initSolutionObjective?: number;
    initMatePath?: string;
    initDirPath?: string;
    budgetSecs: number;
  } {
    const rem = this.remainingWallSecs();
    const budgetLevel = this.chooseBudgetLevel(algo, wantHighSlot);
    const isHighLevel = budgetLevel >= 2;
    const canWarm = algo.supportsWarmStart && this.pool.size > 0;
    let warmProb = isHighLevel ? 0.52 : 0.62;
    if (algo.role === "breaker") warmProb = 0.9;
    else if (algo.role === "refine") warmProb = 0.82;
    else if (algo.role === "explore") warmProb = isHighLevel ? 0.28 : 0.35;

    const mode: "cold" | "warm" = canWarm && Math.random() < warmProb ? "warm" : "cold";
    let initSol = null;
    if (mode === "warm") {
      const r = Math.random();
      let strat: "best" | "tournament" | "diverse";
      if (this.sprintMode) {
        // 冲刺期单点热启强聚焦顶尖精英（65% best + 25% Top-4 + 10% 异盆地），不再把 70% 算力耗在中浅水盆地
        strat = r < 0.65 ? "best" : r < 0.9 ? "tournament" : "diverse";
      } else {
        strat =
          algo.role === "breaker"
            ? r < 0.6
              ? "best"
              : "tournament"
            : r < 0.35
              ? "best"
              : r < 0.78
                ? "tournament"
                : "diverse";
      }
      initSol = this.pool.sampleForWarmStart(strat, this.sprintMode);
    }

    const bestPoolSol = this.pool.bestSolution();
    const isInitAtBest =
      initSol !== null &&
      bestPoolSol !== null &&
      (initSol.id === bestPoolSol.id ||
        !isObjectiveBetter(this.problem.objective.direction, bestPoolSol.objective, initSol.objective));

    // 防答案泄露：仅当主父解已达池最优（或 25% 专门做跨盆地解池重组）时才传 --init-dir；
    // 其余单盆地精修只传 --init（以及不优于 init 的配偶解），杜绝求解器直接拷贝 active_pool 最优解刷假热改！
    const usePoolDir = Boolean(
      initSol && algo.supportsInitDir && this.pool.size >= 2 && (isInitAtBest || Math.random() < 0.25),
    );
    const rawMate =
      initSol && algo.supportsInitMate && this.pool.size >= 2
        ? this.pool.sampleDistinctMate(initSol.id)
        : null;
    const mateSol =
      initSol &&
      rawMate &&
      (usePoolDir ||
        isInitAtBest ||
        !isObjectiveBetter(this.problem.objective.direction, rawMate.objective, initSol.objective))
        ? rawMate
        : null;
    const initDirPath = usePoolDir ? this.pool.activePoolDir : undefined;

    // 真实输入基准：取传给求解器的全部初始解（--init / --init-mate / --init-dir）中最优者，彻底封死透传池解骗热改
    let effectiveInputObjective = initSol?.objective;
    const dir = this.problem.objective.direction;
    if (
      mateSol &&
      effectiveInputObjective !== undefined &&
      isObjectiveBetter(dir, mateSol.objective, effectiveInputObjective)
    ) {
      effectiveInputObjective = mateSol.objective;
    }
    if (
      initDirPath &&
      bestPoolSol &&
      effectiveInputObjective !== undefined &&
      isObjectiveBetter(dir, bestPoolSol.objective, effectiveInputObjective)
    ) {
      effectiveInputObjective = bestPoolSol.objective;
    }

    const desired = budgetLevelToSecs(budgetLevel);
    const budgetSecs = Math.max(5, Math.min(desired, Math.max(5, rem - 8)));
    return {
      mode: initSol ? "warm" : "cold",
      budgetLevel,
      isHighLevel,
      initSolutionId: initSol?.id,
      initSolutionPath: initSol?.filePath,
      initSolutionObjective: effectiveInputObjective,
      initMatePath: mateSol?.filePath,
      initDirPath,
      budgetSecs: Math.round(budgetSecs * 10) / 10,
    };
  }

  private launchOneWorker(wantHighSlot: boolean): void {
    const algo = this.selectAlgorithm(wantHighSlot);
    const plan = this.planWorkUnit(algo, wantHighSlot);
    const seed = this.nextSeed();
    this.workerSeq += 1;
    const wid = this.workerSeq;
    const lvTag = `R${String(plan.budgetLevel).replace("-", "m")}`;
    const workDir = path.join(this.runsDir, `w${wid}_${algo.id}_${plan.mode}_${lvTag}`);

    this.activeWorkers += 1;
    if (plan.isHighLevel) this.activeHighWorkers += 1;
    algo.runs += 1;
    algo.lastDispatchedSeq = wid;
    if (plan.mode === "cold") algo.coldRuns += 1;
    else algo.warmRuns += 1;
    if (plan.budgetLevel >= 1) algo.longRuns += 1;

    const pushRecentReward = (reward: number) => {
      algo.recentRewards.push(reward);
      if (algo.recentRewards.length > 20) algo.recentRewards.shift();
    };
    const pushRecentWarmResult = (improved: boolean) => {
      algo.recentWarmResults.push(improved ? 1 : 0);
      if (algo.recentWarmResults.length > 16) algo.recentWarmResults.shift();
    };
    const pushRecentEffectiveHit = (hit: boolean) => {
      algo.recentEffectiveHits.push(hit ? 1 : 0);
      if (algo.recentEffectiveHits.length > 16) algo.recentEffectiveHits.shift();
    };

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
          pushRecentReward(0);
          if (plan.mode === "warm") pushRecentWarmResult(false);
          pushRecentEffectiveHit(false);
          if (plan.mode === "warm" && !this.abortController.signal.aborted) {
            const errMsg = run.error ?? "";
            const isTransientTimeout =
              errMsg.includes("超时") || errMsg.includes("时间预算") || errMsg.includes("取消");
            if (algo.warmSuccessCount === 0 && !isTransientTimeout) {
              algo.warmStartFailedCount += 1;
              if (algo.warmStartFailedCount >= 2) {
                algo.supportsWarmStart = false;
                algo.supportsInitMate = false;
                algo.supportsInitDir = false;
                this.log(`  [Foundry] ${algo.id} 不兼容 --init 热启动，降级为纯冷启动模式。`);
              }
            }
          }
          return;
        }

        const scored = await scorer.evaluateSolution(run.outputPath, data);
        if (!scored.valid || scored.objective === undefined || !Number.isFinite(scored.objective)) {
          pushRecentReward(0);
          if (plan.mode === "warm") pushRecentWarmResult(false);
          pushRecentEffectiveHit(false);
          return;
        }
        if (plan.mode === "warm") {
          algo.warmSuccessCount += 1;
        }

        const dir = this.problem.objective.direction;
        // 在入池前先核验输出哈希是否已是解池中现有/历史解，彻底杜绝从 --init-dir / --init-mate 原样拷贝池解骗取热改信用
        const existedInPoolBefore = this.pool.hasHashOfFile(run.outputPath);
        const strictlyImprovedInit =
          plan.mode === "warm" &&
          !existedInPoolBefore &&
          plan.initSolutionObjective !== undefined &&
          isObjectiveBetter(dir, scored.objective, plan.initSolutionObjective);

        if (plan.mode === "warm") {
          pushRecentWarmResult(strictlyImprovedInit);
        }
        if (strictlyImprovedInit) {
          algo.warmImprovements += 1;
        }

        // 仅当冷启动或热启动严格改进父解时，才更新该算法的真实 bestObjective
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

        // 剥离热启等值漂移的伪入池信用：仅冷启动新盆地、严格改进父解或破纪录才计为有效入池
        const effectiveAdmit = adm.admitted && (plan.mode === "cold" || strictlyImprovedInit || adm.isNewBest);
        const reward = adm.isNewBest
          ? 3.0
          : effectiveAdmit
            ? 1.0
            : strictlyImprovedInit
              ? 0.5
              : adm.admitted
                ? 0.05
                : plan.mode === "cold"
                  ? 0.05
                  : 0.0;
        pushRecentReward(reward);
        const effectiveHit = effectiveAdmit || strictlyImprovedInit || adm.isNewBest;
        pushRecentEffectiveHit(effectiveHit);
        const isRealScore = plan.mode === "cold" || strictlyImprovedInit || adm.isNewBest;
        this.updateLevelDynamics(
          algo,
          plan.budgetLevel,
          plan.mode,
          scored.objective,
          strictlyImprovedInit,
          isRealScore,
          effectiveHit,
          adm.isNewBest,
        );

        if (effectiveAdmit) algo.admitted += 1;
        if (adm.isNewBest) {
          algo.bestImprovements += 1;
          const prevStr = adm.previousBestObjective !== null ? `${adm.previousBestObjective} -> ` : "";
          const parentTag = plan.initSolutionId ? ` (from ${plan.initSolutionId})` : "";
          const lvTag = `[${formatBudgetLevel(plan.budgetLevel)}]`;
          this.log(
            `  ★★★ [新历史最优解!] ${prevStr}${scored.objective} | 算法=${algo.id}（${algo.name}）| ${lvTag} mode=${plan.mode}${parentTag} | 墙钟=${formatDurationSecs(this.elapsedWallSecs())} | 剩余=${formatDurationSecs(this.remainingWallSecs())}`,
          );
        }

        // 先检查是否可将暖池基线 baseline 交棒休眠
        this.maybeRetireBaseline();

        // 自动休眠（仅淘汰低质弱算法，严禁误杀池内 Top-3 贡献者 / 官方冠军 / 独立最优前 3 的主力算法！）
        const protectedIds = this.getProtectedAlgorithmIds();
        const lifetimeZero =
          algo.runs >= 16 &&
          algo.admitted === 0 &&
          algo.warmImprovements === 0 &&
          algo.bestImprovements === 0;
        const recentStalled =
          algo.runs >= 20 &&
          algo.recentEffectiveHits.length >= 16 &&
          algo.recentEffectiveHits.every((h) => h === 0);
        if (!algo.pruned && !protectedIds.has(algo.id) && (lifetimeZero || recentStalled)) {
          const otherActive = Array.from(this.algorithms.values()).filter(
            (x) => x.id !== algo.id && !x.pruned,
          ).length;
          if (otherActive >= 4) {
            algo.pruned = true;
            this.log(
              `  [Foundry 休眠] ${algo.id}（${lifetimeZero ? `累计 ${algo.runs} 次零有效产出` : `近 16 次连续零有效产出，累计 ${algo.runs} 次`}），已移出常规调度以集中算力。`,
            );
          }
        }
      } catch {
        // 单个 worker 异常不影响其他核
      } finally {
        fs.rmSync(workDir, { recursive: true, force: true });
        this.activeWorkers -= 1;
        if (plan.isHighLevel) this.activeHighWorkers -= 1;
        writeJsonAtomic(this.statsPath, this.getSummary());
        if (this.running && this.remainingWallSecs() > 10) {
          this.pumpWorkers();
        }
        if (this.activeWorkers === 0 && !this.running) {
          const resolvers = this.idleResolvers.splice(0, this.idleResolvers.length);
          for (const r of resolvers) r();
        }
      }
    })();
  }

  getSummary(): FoundrySummary {
    const algorithms: FoundryAlgorithmStat[] = Array.from(this.algorithms.values())
      .map((a) => {
        const levelCurve: NonNullable<FoundryAlgorithmStat["levelCurve"]> = {};
        const sortedLevels = Array.from(a.levelStats.keys()).sort((x, y) => x - y);
        for (const lv of sortedLevels) {
          const st = a.levelStats.get(lv);
          if (!st) continue;
          levelCurve[`R${lv}`] = {
            runs: st.runs,
            best: st.bestObjective,
            mean: st.validCount > 0 ? Math.round((st.sumObjective / st.validCount) * 10) / 10 : null,
            coldRuns: st.coldRuns,
            coldBest: st.coldBest,
            coldMean: st.coldValidCount > 0 ? Math.round((st.coldSum / st.coldValidCount) * 10) / 10 : null,
            warmRuns: st.warmRuns,
            warmBest: st.warmBest,
            warmImps: st.warmStrictImps,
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
          currentLevel: a.currentLevel,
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
          return (
            orientMetric(this.problem.objective.direction, a.bestObjective) -
            orientMetric(this.problem.objective.direction, b.bestObjective)
          );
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

  /** 生成供 Meta-Director 与 Island Worker 共用的多核工厂实战反馈（分桶展示冷启缩放曲线、热启实效与停滞瓶颈诊断） */
  formatStatsForPrompt(maxRows = 10): string {
    const s = this.getSummary();
    if (s.algorithms.length === 0) return "（多核求解工厂尚未注入算法）";
    const highCap = this.maxHighLevelWorkers();
    const baseCap = Math.max(0, this.maxConcurrentWorkers() - highCap);
    const activeCnt = s.algorithms.filter((a) => !a.pruned).length;
    const { coldBest, warmBest } = this.pool.coldWarmBestBreakdown();
    const stagnantSecs = Math.max(0, this.elapsedWallSecs() - this.pool.lastImprovedWallSecs);
    const recentWarmSamples = Array.from(this.algorithms.values())
      .filter((a) => !a.pruned)
      .flatMap((a) => a.recentWarmResults);
    const recentWarmRatePct =
      recentWarmSamples.length > 0
        ? ((recentWarmSamples.reduce((acc, x) => acc + x, 0) / recentWarmSamples.length) * 100).toFixed(1)
        : "-";
    const gapNote =
      coldBest && warmBest
        ? `冷启池最优=${coldBest.objective} vs 热启最优=${warmBest.objective}（落差=${Math.abs(coldBest.objective - warmBest.objective)}）`
        : coldBest
          ? `冷启池最优=${coldBest.objective}`
          : "";
    const lines = [
      `- **多核工厂总计**：已跑 ${s.totalWorkersRuns} 次（活跃 ${activeCnt}/${s.algorithms.length} 算法，常规 ${baseCap} 核 + 高挡位≥R2 上限 ${highCap} 核）| 累计 CPU \`${formatDurationSecs(s.totalCpuSecs)}\` | 剩余 \`${formatDurationSecs(this.remainingWallSecs())}\``,
      `- **冷热实战诊断**：${gapNote ? `${gapNote} | ` : ""}活跃算法近期热启严格改进率=${recentWarmRatePct}% | 距上次破纪录=${formatDurationSecs(stagnantSecs)}`,
    ];
    for (const a of s.algorithms.slice(0, maxRows)) {
      const statusTag = a.pruned ? ", 已休眠" : "";
      const lvTag = a.currentLevel !== undefined ? `, 主挡=${formatBudgetLevel(a.currentLevel)}` : "";
      let coldCurvePart = "";
      if (a.levelCurve && Object.keys(a.levelCurve).length > 0) {
        const pts = Object.entries(a.levelCurve)
          .sort((x, y) => Number(x[0].slice(1)) - Number(y[0].slice(1)))
          .filter(([, v]) => (v.coldRuns ?? 0) > 0 || v.runs > 0)
          .map(([k, v]) =>
            (v.coldRuns ?? 0) > 0
              ? `${k}:${v.coldBest ?? "-"}(均${v.coldMean ?? "-"}/${v.coldRuns}次)`
              : `${k}:热${v.warmBest ?? "-"}(${v.warmRuns ?? v.runs}次)`,
          )
          .join("→");
        coldCurvePart = `，冷启曲线=[${pts}]`;
      }
      lines.push(
        `  - \`${a.id}\`（${a.name}, role=${a.role}${lvTag}${statusTag}）：运行=${a.runs}（冷${a.coldRuns}/热${a.warmRuns}），入池=${a.admitted}，热改=${a.warmImprovements ?? 0}，破纪录=${a.bestImprovements}，最优=${a.bestObjective ?? "-"}${coldCurvePart}`,
      );
    }
    return lines.join("\n");
  }
}

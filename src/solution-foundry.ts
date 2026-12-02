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
import { ensureDir, formatDurationSecs, writeJsonAtomic } from "./utils.ts";
import { loadProblemScorer } from "./verifier.ts";

export type FoundryAlgoRole = "explore" | "refine" | "breaker" | "general";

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
  /** 官方评测阶段的停滞率（0~1，越低说明给更长时间片越有继续下降空间） */
  evalStagnationRate: number;
  /** 官方评测阶段在当前冠军上的热启动增量（minimize 下负值代表直接破壁） */
  evalWarmDelta: number | null;
  runs: number;
  coldRuns: number;
  warmRuns: number;
  longRuns: number;
  /** 热启动严格改进父解的次数（原样透传 --init 不计入） */
  warmImprovements: number;
  /** 是否已因长期零入池/零热启改进而降权休眠 */
  pruned: boolean;
  admitted: number;
  bestImprovements: number;
  /** 仅记录冷启动或严格改进 --init 父解后取得的真实最优目标，防止零收益热启透传骗取质量分 */
  bestObjective: number | null;
  totalCpuSecs: number;
  lastDispatchedSeq: number;
  /** 最近滑动窗口（20 次）内的入池/破纪录回报，防止早期历史收益永久垄断算力 */
  recentRewards: number[];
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
  /** 可选后台协同期短轨工作片目标时长（秒） */
  bgWorkUnitSecs?: number;
  /** 可选后台协同期长轨深度工作片目标时长（秒） */
  bgLongWorkUnitSecs?: number;
  /** 可选终极冲刺期短轨工作片目标时长（秒） */
  sprintWorkUnitSecs?: number;
  /** 可选终极冲刺期长轨深度工作片目标时长（秒） */
  sprintLongWorkUnitSecs?: number;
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
  readonly bgWorkUnitSecs: number;
  readonly bgLongWorkUnitSecs: number;
  readonly sprintWorkUnitSecs: number;
  readonly sprintLongWorkUnitSecs: number;
  private readonly log: (msg: string) => void;

  private scorer: ProblemScorerModule | null = null;
  private scorerData: unknown = undefined;
  private readonly algorithms = new Map<string, CompiledFoundryAlgo>();

  private targetCores: number;
  private activeWorkers = 0;
  private activeLongWorkers = 0;
  private running = false;
  private sprintMode = false;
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
    const totalWall = Math.max(60, (opts.deadlineAtMs - opts.startedAtMs) / 1000);
    this.bgWorkUnitSecs = opts.bgWorkUnitSecs ?? Math.round(Math.min(180, Math.max(30, totalWall * 0.0085)));
    this.bgLongWorkUnitSecs =
      opts.bgLongWorkUnitSecs ?? Math.round(Math.min(900, Math.max(120, totalWall * 0.042)));
    this.sprintWorkUnitSecs =
      opts.sprintWorkUnitSecs ?? Math.round(Math.min(300, Math.max(60, totalWall * 0.017)));
    this.sprintLongWorkUnitSecs =
      opts.sprintLongWorkUnitSecs ?? Math.round(Math.min(1800, Math.max(180, totalWall * 0.067)));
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
  }): Promise<boolean> {
    const existing = this.algorithms.get(opts.id);
    if (existing) {
      if (opts.name && opts.name !== opts.id) existing.name = opts.name;
      if (opts.role) existing.role = opts.role;
      if (typeof opts.evalStagnationRate === "number" && Number.isFinite(opts.evalStagnationRate)) {
        existing.evalStagnationRate = opts.evalStagnationRate;
      }
      if (opts.evalWarmDelta !== undefined) existing.evalWarmDelta = opts.evalWarmDelta;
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

  /** 长轨深度槽位上限（常规占约 1/3 核，冲刺期深度停滞时自动升至约 45% 核，兼顾长程深挖与短程高频接力） */
  private maxLongTrackWorkers(): number {
    const cap = this.maxConcurrentWorkers();
    if (cap <= 2) return 0;
    const stagnantSecs = Math.max(0, this.elapsedWallSecs() - this.pool.lastImprovedWallSecs);
    const ratio = this.sprintMode && stagnantSecs > this.bgLongWorkUnitSecs * 2 ? 0.45 : 1 / 3;
    return Math.max(1, Math.floor(cap * ratio));
  }

  private pumpWorkers(): void {
    if (!this.running) return;
    if (this.algorithms.size === 0) return;
    const limit = this.maxConcurrentWorkers();
    while (this.running && this.activeWorkers < limit && this.remainingWallSecs() > 8) {
      const wantLong =
        this.activeLongWorkers < this.maxLongTrackWorkers() &&
        this.remainingWallSecs() > Math.max(90, this.bgWorkUnitSecs * 1.8);
      this.launchOneWorker(wantLong);
    }
  }

  /** 基于滑动窗口近期收益 + 官方热启动增益 + 低停滞长轨倾向 + 僵尸清理 + Softmax 概率组合采样的多臂算法调度 */
  private selectAlgorithm(isLongTrack: boolean): CompiledFoundryAlgo {
    const allList = Array.from(this.algorithms.values());
    if (allList.length === 1) return allList[0];

    // 剔除已长期零入池且零热启改进的休眠算法，避免冲刺期算力被僵尸算法稀释
    const activeList = allList.filter((a) => !a.pruned);
    const list = activeList.length > 0 ? activeList : allList;
    if (list.length === 1) return list[0];

    // 1. 优先保证刚注入的新算法至少获得 3 次试用机会（兼顾冷/热启动）
    const coldNew = list.filter((a) => a.runs < 3);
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
      // 热启动真实改进率（区分「真能改父解」的深水精修主力与「仅靠早期刷池」的旧算法）
      const warmImproveRate = a.warmRuns > 0 ? a.warmImprovements / a.warmRuns : 0;
      let qualityBonus = 0;
      // 仅使用真实冷启动或严格改进 --init 父解后的 bestObjective 计算质量分，杜绝透传父解骗分
      if (a.bestObjective !== null && bestPoolObj !== null) {
        const diff = Math.max(0, orientMetric(dir, a.bestObjective) - orientMetric(dir, bestPoolObj));
        qualityBonus = 1 / (1 + diff / Math.max(1, Math.abs(bestPoolObj) * 0.05 + 1));
      }
      // 官方热启动评测已验证能直接破壁（warmDelta 在优化方向上为正收益）的算法获得显著加分
      let warmProofBoost = 0;
      if (a.supportsWarmStart && a.evalWarmDelta !== null) {
        const orientedDelta = dir === "minimize" ? -a.evalWarmDelta : a.evalWarmDelta;
        if (orientedDelta > 0) warmProofBoost = Math.min(0.85, 0.25 + orientedDelta * 0.12);
      }
      // 长轨深度槽位倾向低停滞率（给更长时间片仍在持续下降）且有真实产出的算法
      const hasContribution = a.admitted > 0 || a.warmImprovements > 0 || a.runs < 8;
      const longTrackBoost =
        isLongTrack && hasContribution && a.evalStagnationRate < 0.35
          ? 0.65 * (1 - a.evalStagnationRate)
          : isLongTrack && hasContribution && (a.role === "explore" || a.role === "refine")
            ? 0.25
            : 0;
      // 冲刺期偏向支持热启动的深水精修/破壁器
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
        longTrackBoost +
        roleBoost +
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

  /** 按算法角色、轨道类型（长轨/短轨）、解池状态与剩余时间决定冷/热启动、双亲解及单次时间片长度 */
  private planWorkUnit(
    algo: CompiledFoundryAlgo,
    isLongTrack: boolean,
  ): {
    mode: "cold" | "warm";
    isLongTrack: boolean;
    initSolutionId?: string;
    initSolutionPath?: string;
    initSolutionObjective?: number;
    initMatePath?: string;
    initDirPath?: string;
    budgetSecs: number;
  } {
    const rem = this.remainingWallSecs();
    const canWarm = algo.supportsWarmStart && this.pool.size > 0;
    let warmProb = isLongTrack ? 0.5 : 0.62;
    if (algo.role === "breaker") warmProb = 0.9;
    else if (algo.role === "refine") warmProb = 0.82;
    else if (algo.role === "explore") warmProb = isLongTrack ? 0.25 : 0.35;

    const mode: "cold" | "warm" = canWarm && Math.random() < warmProb ? "warm" : "cold";
    let initSol = null;
    if (mode === "warm") {
      const r = Math.random();
      const strat: "best" | "tournament" | "diverse" =
        algo.role === "breaker"
          ? r < 0.6
            ? "best"
            : "tournament"
          : r < 0.3
            ? "best"
            : r < 0.75
              ? "tournament"
              : "diverse";
      initSol = this.pool.sampleForWarmStart(strat);
    }

    const mateSol =
      initSol && algo.supportsInitMate && this.pool.size >= 2
        ? this.pool.sampleDistinctMate(initSol.id)
        : null;
    const initDirPath =
      initSol && algo.supportsInitDir && this.pool.size >= 2 ? this.pool.activePoolDir : undefined;

    // 多尺度工作片 + 停滞自适应升级：当解池长时间未刷新时，冲刺长轨自动升级至超长连续轨迹（封顶 45 分钟）
    const stagnantSecs = Math.max(0, this.elapsedWallSecs() - this.pool.lastImprovedWallSecs);
    let desired: number;
    if (isLongTrack) {
      const deepStagnant = stagnantSecs > this.bgLongWorkUnitSecs * 2;
      const baseLong = this.sprintMode ? this.sprintLongWorkUnitSecs : this.bgLongWorkUnitSecs;
      const targetLong =
        this.sprintMode && deepStagnant
          ? Math.min(2700, Math.round(baseLong * 1.8))
          : deepStagnant
            ? Math.min(1200, Math.round(baseLong * 1.35))
            : baseLong;
      desired = Math.min(targetLong, Math.max(90, rem * (this.sprintMode ? 0.72 : 0.48)));
    } else if (this.sprintMode) {
      desired = Math.min(this.sprintWorkUnitSecs, Math.max(45, rem * 0.28));
    } else {
      const stagBoost = stagnantSecs > this.bgWorkUnitSecs * 3 ? 1.3 : 1.0;
      const base = mode === "cold" ? this.bgWorkUnitSecs : Math.round(this.bgWorkUnitSecs * 0.9);
      desired = Math.min(this.bgLongWorkUnitSecs * 0.6, Math.round(base * stagBoost));
    }

    const budgetSecs = Math.max(5, Math.min(desired, Math.max(5, rem - 8)));
    return {
      mode: initSol ? "warm" : "cold",
      isLongTrack,
      initSolutionId: initSol?.id,
      initSolutionPath: initSol?.filePath,
      initSolutionObjective: initSol?.objective,
      initMatePath: mateSol?.filePath,
      initDirPath,
      budgetSecs: Math.round(budgetSecs * 10) / 10,
    };
  }

  private launchOneWorker(isLongTrack: boolean): void {
    const algo = this.selectAlgorithm(isLongTrack);
    const plan = this.planWorkUnit(algo, isLongTrack);
    const seed = this.nextSeed();
    this.workerSeq += 1;
    const wid = this.workerSeq;
    const workDir = path.join(
      this.runsDir,
      `w${wid}_${algo.id}_${plan.mode}${plan.isLongTrack ? "_long" : ""}`,
    );

    this.activeWorkers += 1;
    if (plan.isLongTrack) this.activeLongWorkers += 1;
    algo.runs += 1;
    algo.lastDispatchedSeq = wid;
    if (plan.mode === "cold") algo.coldRuns += 1;
    else algo.warmRuns += 1;
    if (plan.isLongTrack) algo.longRuns += 1;

    const pushRecentReward = (reward: number) => {
      algo.recentRewards.push(reward);
      if (algo.recentRewards.length > 20) algo.recentRewards.shift();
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
          return;
        }
        if (plan.mode === "warm") {
          algo.warmSuccessCount += 1;
        }

        const dir = this.problem.objective.direction;
        // 判断本次热启动是否真正严格改进了输入父解（绝不把原样吐回 --init 记作有效产出或质量分！）
        const strictlyImprovedInit =
          plan.mode === "warm" &&
          plan.initSolutionObjective !== undefined &&
          isObjectiveBetter(dir, scored.objective, plan.initSolutionObjective);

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

        const reward = adm.isNewBest
          ? 3.0
          : adm.admitted
            ? 1.0
            : strictlyImprovedInit
              ? 0.5
              : plan.mode === "cold"
                ? 0.05
                : 0.0;
        pushRecentReward(reward);

        if (adm.admitted) algo.admitted += 1;
        if (adm.isNewBest) {
          algo.bestImprovements += 1;
          const prevStr = adm.previousBestObjective !== null ? `${adm.previousBestObjective} -> ` : "";
          const parentTag = plan.initSolutionId ? ` (from ${plan.initSolutionId})` : "";
          const trackTag = plan.isLongTrack ? "[长轨]" : "[短轨]";
          this.log(
            `  ★★★ [新历史最优解!] ${prevStr}${scored.objective} | 算法=${algo.id}（${algo.name}）| ${trackTag} mode=${plan.mode}${parentTag} | budget=${plan.budgetSecs}s | 墙钟=${formatDurationSecs(this.elapsedWallSecs())} | 剩余=${formatDurationSecs(this.remainingWallSecs())}`,
          );
        }

        // 自动休眠长期零贡献算法（≥16 次运行且 0 入池、0 热启改进、0 破纪录，且池中至少保留 3 个其他活跃算法）
        if (
          !algo.pruned &&
          algo.runs >= 16 &&
          algo.admitted === 0 &&
          algo.warmImprovements === 0 &&
          algo.bestImprovements === 0
        ) {
          const otherActive = Array.from(this.algorithms.values()).filter(
            (x) => x.id !== algo.id && !x.pruned,
          ).length;
          if (otherActive >= 3) {
            algo.pruned = true;
            this.log(
              `  [Foundry 休眠] ${algo.id} 累计 ${algo.runs} 次运行零入池且零热启改进，已移出常规调度以集中算力。`,
            );
          }
        }
      } catch {
        // 单个 worker 异常不影响其他核
      } finally {
        fs.rmSync(workDir, { recursive: true, force: true });
        this.activeWorkers -= 1;
        if (plan.isLongTrack) this.activeLongWorkers -= 1;
        writeJsonAtomic(this.statsPath, this.getSummary());
        if (this.running && this.remainingWallSecs() > 8) {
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
      .map((a) => ({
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
        admitted: a.admitted,
        bestImprovements: a.bestImprovements,
        bestObjective: a.bestObjective,
        totalCpuSecs: Math.round(a.totalCpuSecs * 10) / 10,
      }))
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

  /** 生成供 Meta-Director / 报告使用的多核工厂战报 */
  formatStatsForPrompt(): string {
    const s = this.getSummary();
    if (s.algorithms.length === 0) return "（多核求解工厂尚未注入算法）";
    const longCap = this.maxLongTrackWorkers();
    const shortCap = Math.max(0, this.maxConcurrentWorkers() - longCap);
    const activeCnt = s.algorithms.filter((a) => !a.pruned).length;
    const lines = [
      `- **多核工厂总计**：已跑 ${s.totalWorkersRuns} 次任务（活跃 ${activeCnt}/${s.algorithms.length} 算法，当前 ${shortCap} 核短轨 + ${longCap} 核长轨）| 累计消耗 CPU \`${formatDurationSecs(s.totalCpuSecs)}\` | 剩余 \`${formatDurationSecs(this.remainingWallSecs())}\``,
    ];
    for (const a of s.algorithms.slice(0, 10)) {
      const caps = [
        a.supportsWarmStart ? "init" : "",
        a.supportsInitMate ? "mate" : "",
        a.supportsInitDir ? "dir" : "",
      ]
        .filter(Boolean)
        .join("+");
      const statusTag = a.pruned ? ", 已休眠" : "";
      lines.push(
        `  - \`${a.id}\`（${a.name}, role=${a.role}, warm=[${caps || "无"}]${statusTag}）：运行=${a.runs}（冷${a.coldRuns}/热${a.warmRuns}/长轨${a.longRuns ?? 0}），入池=${a.admitted}，热改父解=${a.warmImprovements ?? 0}，破纪录=${a.bestImprovements}，独立最优=${a.bestObjective ?? "-"}`,
      );
    }
    return lines.join("\n");
  }
}

/**
 * 多维异构资源全时计算调度引擎（ComputeFabric）：
 * - 严格维护多维物理资源守恒：Σ cpuCores ≤ C、Σ gpuSlots ≤ G、Σ memoryMB ≤ M；
 * - 独立 GPU 通道与 CPU 多线程并发装箱，彻底取消停机集中评测；
 * - 探索/利用完全由 BasinGraph 未枯竭鲜度 Φ 闭环驱动；
 * - 成本归一化折扣 UCB Bandit + 下游流水线联合归因 + 边际收益自标定时间阶梯（t0 * 2^k）。
 */

import path from "node:path";
import type { BasinGraph } from "./basin-graph.ts";
import { runOperator } from "./operator.ts";
import type {
  EnvCapabilities,
  LoadedProblem,
  OperatorRole,
  RegisteredOperator,
  ResourceVector,
} from "./types.ts";
import {
  affineInvariantGain,
  ensureDir,
  formatDuration,
  formatObjective,
  isStrictlyBetter,
  writeJsonAtomic,
} from "./utils.ts";

/** 折扣因子：让非平稳寻优前沿自动遗忘过时战绩 */
const DISCOUNT_GAMMA = 0.88;
/** UCB 探索系数（尺度自适应乘以当前活跃算子平均单位回报率） */
const UCB_BETA = 0.7;

export interface ActiveDispatch {
  seq: number;
  operatorId: string;
  role: OperatorRole;
  allocated: ResourceVector;
  budgetSecs: number;
  startedAtMs: number;
  targetDesc: string;
}

export interface FabricTelemetry {
  updatedAt: string;
  elapsedSecs: number;
  remainingSecs: number;
  capacity: ResourceVector;
  used: ResourceVector;
  freshnessPhi: number;
  totalDispatches: number;
  totalCpuSecs: number;
  totalGpuSecs: number;
  gpuLaneIdleSecs: number;
  bestObjective: number | null;
  macroBasinCount: number;
  frontierCount: number;
  exhaustedCertificates: number;
  /** 当前活跃宏观盆地中，按源头造盆算子（originOperatorId）统计的实际占盆席位数 */
  ownedBasinsByOrigin: Record<string, number>;
  activeTasks: ActiveDispatch[];
  operators: RegisteredOperator[];
}

export interface DispatchCandidate {
  op: RegisteredOperator;
  allocated: ResourceVector;
  budgetSecs: number;
  targetDesc: string;
  initPath?: string;
  initMatePath?: string;
  poolDir?: string;
  parentIds?: string[];
  parentRootBasinId?: string;
  originOperatorId?: string;
  targetBasinIds?: string[];
  targetSolutionIds?: string[];
  frontierSolutionId?: string;
}

/**
 * 纯函数：多维资源弹性装箱判定。
 * 独立导出便于单元测试严格验证零过载不变式。
 */
export function allocateResourcesForOperator(
  op: RegisteredOperator,
  available: ResourceVector,
  eligibleCpuPeers: number,
): ResourceVector | null {
  const req = op.manifest.resources;
  const memNeed = req.memoryMB ?? 256;
  if (available.cpuCores < req.minCores) return null;
  if (available.gpuSlots < req.gpuSlots) return null;
  if (available.memoryMB < memNeed) return null;

  let cpu: number;
  if (req.gpuSlots > 0) {
    // GPU 算子优先按 minCores 紧凑申请 CPU 伴随核，把其余 CPU 核留给 CPU 通道并发
    cpu = Math.min(req.maxCores, Math.max(req.minCores, Math.min(2, available.cpuCores)));
  } else {
    // 弹性核数：有多个可执行 CPU 同伴时平分空闲核并发；若无同伴则吃满 maxCores 不空转
    const share = Math.max(1, Math.floor(available.cpuCores / Math.max(1, eligibleCpuPeers)));
    cpu = Math.min(req.maxCores, Math.max(req.minCores, share));
  }
  return {
    cpuCores: cpu,
    gpuSlots: req.gpuSlots,
    memoryMB: memNeed,
  };
}

/**
 * 纯函数：算力成本归一化折扣 UCB 打分（严格仿射不变且对任务时长尺度不变）。
 */
export function scoreOperatorBandit(
  op: RegisteredOperator,
  meanYieldRate: number,
  totalDispatches: number,
): number {
  const effectiveRuns = op.runs;
  const empiricalRate =
    op.discountedCost > 0 ? op.discountedReward / op.discountedCost : meanYieldRate;
  // 若尚无任何历史收益，以 1.0 单位基线维持纯 UCB 均匀冷探索
  const scale = meanYieldRate > 0 ? meanYieldRate : 1.0;
  const exploreBonus = UCB_BETA * scale * Math.sqrt(Math.log(totalDispatches + 2) / (effectiveRuns + 1));
  return empiricalRate + exploreBonus;
}

export class ComputeFabric {
  readonly problem: LoadedProblem;
  readonly env: EnvCapabilities;
  readonly basinGraph: BasinGraph;
  readonly workDir: string;
  readonly runsDir: string;
  readonly statePath: string;
  readonly capacity: ResourceVector;
  readonly startedAtMs: number;
  readonly deadlineAtMs: number;
  private readonly log: (msg: string) => void;

  private readonly operators = new Map<string, RegisteredOperator>();
  private readonly active = new Map<number, ActiveDispatch>();
  private used: ResourceVector = { cpuCores: 0, gpuSlots: 0, memoryMB: 0 };
  private dispatchSeq = 0;
  private totalCpuSecs = 0;
  private totalGpuSecs = 0;
  private gpuLastActiveMs: number;
  private running = false;
  private endgameMode = false;
  private abortController = new AbortController();
  private loopPromise: Promise<void> | null = null;
  private wakeResolver: (() => void) | null = null;
  /** 高优先级资源预留等待队列（防止满核时 scheduleLoop 饿死新算子冒烟热注册） */
  private pendingReservations = 0;
  private readonly reservationWaiters: Array<() => void> = [];

  constructor(opts: {
    problem: LoadedProblem;
    env: EnvCapabilities;
    basinGraph: BasinGraph;
    workDir: string;
    capacity: ResourceVector;
    startedAtMs: number;
    deadlineAtMs: number;
    log?: (msg: string) => void;
  }) {
    this.problem = opts.problem;
    this.env = opts.env;
    this.basinGraph = opts.basinGraph;
    this.workDir = path.resolve(opts.workDir);
    this.runsDir = path.join(this.workDir, "runs");
    this.statePath = path.join(this.workDir, "fabric_state.json");
    this.capacity = { ...opts.capacity };
    this.startedAtMs = opts.startedAtMs;
    this.deadlineAtMs = opts.deadlineAtMs;
    this.gpuLastActiveMs = opts.startedAtMs;
    this.log = opts.log ?? ((m) => console.log(m));
    ensureDir(this.runsDir);
  }

  registerOperator(op: RegisteredOperator): void {
    this.operators.set(op.manifest.id, op);
    this.persistState();
    this.wake();
  }

  retireOperator(id: string, reason: string): boolean {
    const op = this.operators.get(id);
    if (!op || op.retired) return false;
    op.retired = true;
    op.retireReason = reason;
    this.persistState();
    return true;
  }

  getOperators(): RegisteredOperator[] {
    return [...this.operators.values()];
  }

  getActiveOperators(): RegisteredOperator[] {
    return [...this.operators.values()].filter((o) => !o.retired && o.manifest.role !== "analyst");
  }

  getAvailableResources(): ResourceVector {
    return {
      cpuCores: Math.max(0, this.capacity.cpuCores - this.used.cpuCores),
      gpuSlots: Math.max(0, this.capacity.gpuSlots - this.used.gpuSlots),
      memoryMB: Math.max(0, this.capacity.memoryMB - this.used.memoryMB),
    };
  }

  /** 为高优先级操作（如新算子冒烟或交互式探测）优先预留资源，暂停常规派发防饥饿 */
  async withReservedResources<T>(req: ResourceVector, fn: () => Promise<T>): Promise<T> {
    this.pendingReservations += 1;
    let reserved = false;
    try {
      while (
        this.used.cpuCores + req.cpuCores > this.capacity.cpuCores ||
        this.used.gpuSlots + req.gpuSlots > this.capacity.gpuSlots ||
        this.used.memoryMB + req.memoryMB > this.capacity.memoryMB
      ) {
        if (Date.now() >= this.deadlineAtMs) break;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 250);
          this.reservationWaiters.push(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
      this.reserve(req);
      reserved = true;
    } finally {
      this.pendingReservations = Math.max(0, this.pendingReservations - 1);
      if (this.pendingReservations === 0) this.wake();
    }
    try {
      return await fn();
    } finally {
      if (reserved) this.release(req);
      this.wake();
    }
  }

  private reserve(r: ResourceVector): void {
    this.used.cpuCores += r.cpuCores;
    this.used.gpuSlots += r.gpuSlots;
    this.used.memoryMB += r.memoryMB;
  }

  private release(r: ResourceVector): void {
    this.used.cpuCores = Math.max(0, this.used.cpuCores - r.cpuCores);
    this.used.gpuSlots = Math.max(0, this.used.gpuSlots - r.gpuSlots);
    this.used.memoryMB = Math.max(0, this.used.memoryMB - r.memoryMB);
    // 优先唤醒正在等待高优先级预留的冒烟/热注册协程
    while (this.reservationWaiters.length > 0) {
      const fn = this.reservationWaiters.shift();
      fn?.();
    }
  }

  private wake(): void {
    if (this.wakeResolver) {
      const fn = this.wakeResolver;
      this.wakeResolver = null;
      fn();
    }
  }

  private waitForEvent(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.wakeResolver = null;
        resolve();
      }, ms);
      this.wakeResolver = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }

  getTelemetry(): FabricTelemetry {
    const now = Date.now();
    const activeOps = this.getActiveOperators();
    const state = this.basinGraph.getState();
    const exhaustedCerts = Object.values(state.certificates).filter((c) => c.exhausted).length;
    const gpuActiveNow = [...this.active.values()].some((a) => a.allocated.gpuSlots > 0);
    if (gpuActiveNow) this.gpuLastActiveMs = now;
    const ownedBasinsByOrigin: Record<string, number> = {};
    for (const basin of state.macroBasins) {
      ownedBasinsByOrigin[basin.originOperatorId] = (ownedBasinsByOrigin[basin.originOperatorId] ?? 0) + 1;
    }
    return {
      updatedAt: new Date(now).toISOString(),
      elapsedSecs: Math.max(0, (now - this.startedAtMs) / 1000),
      remainingSecs: Math.max(0, (this.deadlineAtMs - now) / 1000),
      capacity: { ...this.capacity },
      used: { ...this.used },
      freshnessPhi: this.basinGraph.computeFreshness(activeOps),
      totalDispatches: this.dispatchSeq,
      totalCpuSecs: Number(this.totalCpuSecs.toFixed(1)),
      totalGpuSecs: Number(this.totalGpuSecs.toFixed(1)),
      gpuLaneIdleSecs: this.capacity.gpuSlots > 0 ? Math.max(0, (now - this.gpuLastActiveMs) / 1000) : 0,
      bestObjective: this.basinGraph.getBestObjective(),
      macroBasinCount: state.macroBasins.length,
      frontierCount: state.frontier.length,
      exhaustedCertificates: exhaustedCerts,
      ownedBasinsByOrigin,
      activeTasks: [...this.active.values()],
      operators: this.getOperators(),
    };
  }

  persistState(): void {
    writeJsonAtomic(this.statePath, this.getTelemetry());
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.loopPromise = this.scheduleLoop();
  }

  /** 进入终局全核冲刺模式：放宽单任务收尾预算上限并优先收敛利用头部宏观盆地 */
  enterEndgameSprint(): void {
    if (this.endgameMode) return;
    this.endgameMode = true;
    this.wake();
  }

  async stop(waitRunning = true): Promise<void> {
    this.running = false;
    if (!waitRunning) {
      this.abortController.abort();
    }
    this.wake();
    if (this.loopPromise) {
      await this.loopPromise;
      this.loopPromise = null;
    }
    // 若等待在途任务自然收尾，最多等到截止时间后强制中止
    while (this.active.size > 0) {
      if (Date.now() > this.deadlineAtMs + 5000) {
        this.abortController.abort();
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    this.persistState();
  }

  /** 按边际收益自标定算子单次运行时间预算（t0 * 2^k，并受剩余总墙钟封顶；终局冲刺期适当放宽单任务比例） */
  private computeBudgetSecs(op: RegisteredOperator, remainingSecs: number): number {
    const totalWall = Math.max(1, (this.deadlineAtMs - this.startedAtMs) / 1000);
    const raw = op.baseBudgetSecs * 2 ** op.budgetLevel;
    const remShare = this.endgameMode ? 0.85 : 0.65;
    const wallShare = this.endgameMode ? 0.35 : 0.22;
    const cap = Math.min(remainingSecs * remShare, Math.max(op.baseBudgetSecs * 2, totalWall * wallShare));
    return Math.max(Math.min(3, remainingSecs * 0.8), Math.min(raw, cap));
  }

  /** 根据本档实测单位算力边际回报决定是否 ×2 升档或 ÷2 降档 */
  private updateTimeLadder(op: RegisteredOperator, level: number, reward: number, cost: number, obj: number | null): void {
    const stat = op.levelStats[level] ?? {
      runs: 0,
      discountedReward: 0,
      discountedCost: 0,
      bestObjective: null,
    };
    stat.runs += 1;
    stat.discountedReward = DISCOUNT_GAMMA * stat.discountedReward + reward;
    stat.discountedCost = DISCOUNT_GAMMA * stat.discountedCost + cost;
    if (
      obj !== null &&
      (stat.bestObjective === null || isStrictlyBetter(obj, stat.bestObjective, this.problem.objective))
    ) {
      stat.bestObjective = obj;
    }
    op.levelStats[level] = stat;

    if (stat.runs < 2) return;
    const curYield = stat.discountedCost > 0 ? stat.discountedReward / stat.discountedCost : 0;
    const prevStat = level > 0 ? op.levelStats[level - 1] : undefined;
    const prevYield = prevStat && prevStat.discountedCost > 0 ? prevStat.discountedReward / prevStat.discountedCost : 0;

    if (curYield > 0 && (level === 0 || curYield >= prevYield)) {
      // 当前档持续产出不劣于低一档的单位算力回报 -> 尝试升档探索更深时间尺度
      const totalWall = Math.max(1, (this.deadlineAtMs - this.startedAtMs) / 1000);
      if (op.baseBudgetSecs * 2 ** (level + 1) <= totalWall * 0.25) {
        op.budgetLevel = level + 1;
      }
    } else if (level > 0 && (curYield <= 0 || curYield < prevYield * 0.7)) {
      // 边际收益递减 -> 自动退回更高效档位
      op.budgetLevel = level - 1;
    }
  }

  /** 选择下一项可装箱且具有最高期望单位算力价值的调度任务 */
  private async selectNextCandidate(avail: ResourceVector, remainingSecs: number): Promise<DispatchCandidate | null> {
    const activeOps = this.getActiveOperators();
    if (activeOps.length === 0) return null;

    const meanRate = (() => {
      const rates = activeOps
        .filter((o) => o.discountedCost > 0)
        .map((o) => o.discountedReward / o.discountedCost);
      return rates.length > 0 ? rates.reduce((a, b) => a + b, 0) / rates.length : 0;
    })();

    const tryBuildForOp = async (op: RegisteredOperator, peerCount: number): Promise<DispatchCandidate | null> => {
      const allocated = allocateResourcesForOperator(op, avail, peerCount);
      if (!allocated) return null;
      const budgetSecs = this.computeBudgetSecs(op, remainingSecs);
      if (budgetSecs < 1.5) return null;

      if (op.manifest.role === "generator") {
        return { op, allocated, budgetSecs, targetDesc: "cold-gen" };
      }

      if (op.manifest.role === "refiner") {
        // 优先让非发证的快速精修算子抛光 Frontier 新拓扑；带精确发证能力（supports.certificates）的精确算子
        // 优先作用于已收敛的宏观盆地（仅在无其他活跃普通精修器时兜底抛光 Frontier），避免空耗精确求解器预算
        const hasHeuristicRefiner = activeOps.some(
          (o) => !o.retired && o.manifest.role === "refiner" && !o.manifest.supports?.certificates,
        );
        const allowFrontierPolish = !op.manifest.supports?.certificates || !hasHeuristicRefiner;
        const front = allowFrontierPolish ? this.basinGraph.pickFrontierCandidate(op.manifest.id) : null;
        if (front) {
          return {
            op,
            allocated,
            budgetSecs: Math.min(budgetSecs, Math.max(op.baseBudgetSecs, budgetSecs * 0.5)),
            targetDesc: `frontier:${front.solution.id}`,
            initPath: front.solution.filePath,
            poolDir: this.basinGraph.activePoolDir,
            parentIds: [front.solution.id],
            originOperatorId: front.originOperatorId,
            targetBasinIds: [front.solution.rootBasinId],
            targetSolutionIds: [front.solution.id],
            frontierSolutionId: front.solution.id,
          };
        }
        const target = this.basinGraph.pickRefinerTarget(op.manifest.id);
        if (!target) return null;
        return {
          op,
          allocated,
          budgetSecs,
          targetDesc: `basin:${target.basin.id}(${formatObjective(target.best.objective)})`,
          initPath: target.best.filePath,
          poolDir: this.basinGraph.activePoolDir,
          parentIds: [target.best.id],
          parentRootBasinId: target.basin.id,
          originOperatorId: target.basin.originOperatorId,
          targetBasinIds: [target.basin.id],
          targetSolutionIds: [target.best.id],
        };
      }

      if (op.manifest.role === "recombiner") {
        const pair = await this.basinGraph.pickRecombinerPair(op.manifest.id);
        if (!pair) return null;
        return {
          op,
          allocated,
          budgetSecs,
          targetDesc: `pair:${pair.a.id}+${pair.b.id}`,
          initPath: pair.a.filePath,
          initMatePath: pair.b.filePath,
          poolDir: this.basinGraph.activePoolDir,
          parentIds: [pair.a.id, pair.b.id],
          originOperatorId: pair.a.originOperatorId,
          targetBasinIds: pair.basinIds,
          targetSolutionIds: [pair.a.id, pair.b.id],
        };
      }

      return null;
    };

    // 通道 1：GPU 正交优先通道（只要 GPU 槽位空闲且有 GPU 算子可执行，立刻填满，绝不空转）
    if (avail.gpuSlots > 0) {
      const gpuOps = activeOps
        .filter((o) => o.manifest.resources.gpuSlots > 0 && o.manifest.resources.gpuSlots <= avail.gpuSlots)
        .sort(
          (a, b) =>
            scoreOperatorBandit(b, meanRate, this.dispatchSeq) -
            scoreOperatorBandit(a, meanRate, this.dispatchSeq),
        );
      for (const op of gpuOps) {
        const cand = await tryBuildForOp(op, 1);
        if (cand) return cand;
      }
    }

    // 通道 2：CPU 通道——由 BasinGraph 未枯竭鲜度 Φ 闭环驱动探索/利用均衡
    const cpuOps = activeOps.filter((o) => o.manifest.resources.gpuSlots === 0);
    if (cpuOps.length === 0) return null;

    const generators = cpuOps.filter((o) => o.manifest.role === "generator");
    const exploiters = cpuOps.filter((o) => o.manifest.role === "refiner" || o.manifest.role === "recombiner");

    const phi = this.basinGraph.computeFreshness(activeOps);
    const hasSolutions = this.basinGraph.getState().macroBasins.length > 0;
    const heuristicRefiners = exploiters.filter((o) => o.manifest.role === "refiner" && !o.manifest.supports?.certificates);
    const hasFrontier = this.basinGraph.getState().frontier.some(
      (f) => f.polishAttempts < 4 && heuristicRefiners.some((op) => (f.polishedBy?.[op.manifest.id] ?? 0) < 1),
    );

    // 鲜度 Φ 越高越偏重利用（常规上限 80% 保留探索底线；终局冲刺提升至 95% 聚焦深挖头部盆地）
    const exploitCap = this.endgameMode ? 0.95 : 0.8;
    const effectivePhi = this.endgameMode ? Math.max(0.5, phi) : phi;
    const wantExploit =
      hasSolutions &&
      exploiters.length > 0 &&
      (hasFrontier || generators.length === 0 || Math.random() < Math.min(exploitCap, exploitCap * effectivePhi));

    const primaryGroup = wantExploit ? exploiters : generators;
    const fallbackGroup = wantExploit ? generators : exploiters;

    for (const group of [primaryGroup, fallbackGroup]) {
      const ranked = [...group].sort(
        (a, b) =>
          scoreOperatorBandit(b, meanRate, this.dispatchSeq) -
          scoreOperatorBandit(a, meanRate, this.dispatchSeq),
      );
      const fitCount = ranked.filter((o) => o.manifest.resources.minCores <= avail.cpuCores).length;
      for (const op of ranked) {
        const cand = await tryBuildForOp(op, Math.max(1, fitCount));
        if (cand) return cand;
      }
    }

    return null;
  }

  private async scheduleLoop(): Promise<void> {
    while (this.running) {
      const remainingSecs = (this.deadlineAtMs - Date.now()) / 1000;
      if (remainingSecs <= 2.0) break;

      // 有高优先级冒烟/热注册在等核时，暂停派发新的低优先级后台任务，确保在途任务一结束立刻让核
      if (this.pendingReservations > 0) {
        await this.waitForEvent(250);
        continue;
      }

      const avail = this.getAvailableResources();
      if (avail.cpuCores <= 0) {
        await this.waitForEvent(400);
        continue;
      }

      const cand = await this.selectNextCandidate(avail, remainingSecs);
      if (!cand) {
        await this.waitForEvent(600);
        continue;
      }

      this.launchDispatch(cand);
    }
  }

  private launchDispatch(cand: DispatchCandidate): void {
    const seq = ++this.dispatchSeq;
    const levelAtStart = cand.op.budgetLevel;
    cand.op.lastDispatchedSeq = seq;
    this.reserve(cand.allocated);

    const activeInfo: ActiveDispatch = {
      seq,
      operatorId: cand.op.manifest.id,
      role: cand.op.manifest.role,
      allocated: cand.allocated,
      budgetSecs: cand.budgetSecs,
      startedAtMs: Date.now(),
      targetDesc: cand.targetDesc,
    };
    this.active.set(seq, activeInfo);
    this.persistState();

    const seed = 1000 + seq * 7919;
    const runWorkDir = path.join(this.runsDir, `job_${String(seq).padStart(5, "0")}_${cand.op.manifest.id}`);

    void (async () => {
      try {
        const res = await runOperator({
          manifest: cand.op.manifest,
          opDir: cand.op.dir,
          problem: this.problem,
          env: this.env,
          workDir: runWorkDir,
          budgetSecs: cand.budgetSecs,
          allocated: cand.allocated,
          seed,
          initPath: cand.initPath,
          initMatePath: cand.initMatePath,
          poolDir: cand.poolDir,
          signal: this.abortController.signal,
        });

        const cpuCost = res.wallSecs * cand.allocated.cpuCores;
        const gpuCost = res.wallSecs * cand.allocated.gpuSlots;
        this.totalCpuSecs += cpuCost;
        this.totalGpuSecs += gpuCost;
        cand.op.runs += 1;
        cand.op.totalCpuSecs += cpuCost;
        cand.op.totalGpuSecs += gpuCost;

        // 提取并更新问题无关微架构性能遥测（外层步速、候选评估吞吐、停滞占比）
        const mm = res.meta?.metrics;
        if (mm && typeof mm === "object") {
          const outer =
            mm.outer_moves_per_sec ??
            mm.iters_per_sec ??
            mm.outer_iters_per_sec ??
            (res.wallSecs > 0
              ? (mm.single_root_moves ?? mm.polish_moves ?? mm.moves) !== undefined
                ? Number(mm.single_root_moves ?? mm.polish_moves ?? mm.moves) / res.wallSecs
                : undefined
              : undefined);
          const candRate =
            mm.candidate_evals_per_sec ?? mm.moves_per_sec ?? mm.evals_per_sec ?? mm.candidates_per_sec;
          const stag = mm.stagnant_fraction;
          if (typeof outer === "number" && Number.isFinite(outer) && outer > 0) {
            cand.op.lastOuterRate = Number(outer.toFixed(1));
          }
          if (typeof candRate === "number" && Number.isFinite(candRate) && candRate > 0) {
            cand.op.lastCandidateRate = Number(candRate.toFixed(1));
          }
          if (typeof stag === "number" && Number.isFinite(stag) && stag >= 0 && stag <= 1) {
            cand.op.lastStagnantFraction = Number(stag.toFixed(3));
          }
        }

        // 按所属主通道计算归一化成本（GPU 任务按 gpu-sec，CPU 任务按 core-sec）
        const channelCost = Math.max(0.5, cand.allocated.gpuSlots > 0 ? gpuCost : cpuCost);
        let reward = 0;
        let observedObj: number | null = null;
        const elapsedSecs = (Date.now() - this.startedAtMs) / 1000;

        if (res.ok && res.score?.valid && res.score.objective !== undefined && res.outputPath) {
          cand.op.validRuns += 1;
          observedObj = res.score.objective;
          if (
            cand.op.bestObjective === null ||
            isStrictlyBetter(observedObj, cand.op.bestObjective, this.problem.objective)
          ) {
            cand.op.bestObjective = observedObj;
          }

          const admit = await this.basinGraph.admit({
            sourcePath: res.outputPath,
            objective: observedObj,
            metrics: res.score.metrics,
            evalSecs: res.score.evalSecs,
            producerOperatorId: cand.op.manifest.id,
            originOperatorId: cand.originOperatorId ?? cand.op.manifest.id,
            parentIds: cand.parentIds,
            parentRootBasinId: cand.parentRootBasinId,
            elapsedSecs,
          });

          const refObj = this.basinGraph.getReferenceObjective();
          if (admit.isNewRecord) {
            cand.op.records += 1;
            cand.op.improvements += 1;
            const gain =
              admit.previousBestObjective !== null
                ? affineInvariantGain(observedObj, admit.previousBestObjective, refObj, this.problem.objective)
                : 1.0;
            reward = 0.6 + 0.4 * gain;
            this.log(
              `  🔥 [Fabric #${seq} t=${formatDuration(elapsedSecs)}] 新全局纪录 ${formatObjective(observedObj)} ` +
                `| 算子=${cand.op.manifest.id} (${cand.targetDesc}, ${cand.allocated.cpuCores}c/${cand.allocated.gpuSlots}g, ${res.wallSecs.toFixed(1)}s)`,
            );
          } else if (admit.isNewMacroBasin) {
            cand.op.newMacroBasins += 1;
            const worstObj = this.basinGraph.getWorstPoolObjective();
            const gain =
              worstObj !== null
                ? affineInvariantGain(observedObj, worstObj, refObj, this.problem.objective)
                : 0.5;
            reward = 0.25 + 0.35 * gain;
          } else if (admit.strictlyImprovedBasin) {
            cand.op.improvements += 1;
            const base = admit.parentObjective ?? this.basinGraph.getWorstPoolObjective();
            const gain =
              base !== null ? affineInvariantGain(observedObj, base, refObj, this.problem.objective) : 0.5;
            reward = 0.25 + 0.35 * gain;
          } else if (admit.placedInFrontier) {
            reward = 0.15;
          }

          // 若抛光 Frontier 成功入主池，移除旧 Frontier 并向源头造盆算子执行下游流水线联合归因（含显式整数计数）！
          if (cand.frontierSolutionId && admit.admitted) {
            this.basinGraph.removeFrontierBySolutionId(cand.frontierSolutionId);
          }
          if (
            reward >= 0.25 &&
            cand.originOperatorId &&
            cand.originOperatorId !== cand.op.manifest.id
          ) {
            const originOp = this.operators.get(cand.originOperatorId);
            if (originOp) {
              originOp.discountedReward += 0.5 * reward;
              if (admit.isNewRecord) {
                originOp.downstreamRecords += 1;
                originOp.downstreamImprovements += 1;
              } else if (admit.isNewMacroBasin) {
                originOp.downstreamMacroBasins += 1;
              } else if (admit.strictlyImprovedBasin) {
                originOp.downstreamImprovements += 1;
              }
            }
          }

          // 回写利用类算子的成败/不可行证书
          if (
            (cand.op.manifest.role === "refiner" || cand.op.manifest.role === "recombiner") &&
            cand.targetSolutionIds &&
            cand.targetBasinIds &&
            !cand.frontierSolutionId
          ) {
            const certKind =
              admit.isNewRecord || admit.strictlyImprovedBasin
                ? "improved"
                : res.meta?.certificate === "proven_infeasible"
                  ? "proven_infeasible"
                  : "stagnated";
            if (certKind === "proven_infeasible") {
              cand.op.certificatesIssued += 1;
              reward = Math.max(reward, 0.08);
            }
            this.basinGraph.recordCertificate({
              role: cand.op.manifest.role,
              solutionIds: cand.targetSolutionIds,
              basinIds: cand.targetBasinIds,
              operatorId: cand.op.manifest.id,
              kind: certKind,
              scope: res.meta?.certificate_scope,
            });
          }
        } else if (
          res.ok &&
          res.meta?.certificate === "proven_infeasible" &&
          (cand.op.manifest.role === "refiner" || cand.op.manifest.role === "recombiner") &&
          cand.targetSolutionIds &&
          cand.targetBasinIds
        ) {
          // 精确求解器给出数学不可行证书，本身即高价值信息产出（节省未来数小时无效搜索）
          cand.op.validRuns += 1;
          cand.op.certificatesIssued += 1;
          reward = 0.08;
          this.basinGraph.recordCertificate({
            role: cand.op.manifest.role,
            solutionIds: cand.targetSolutionIds,
            basinIds: cand.targetBasinIds,
            operatorId: cand.op.manifest.id,
            kind: "proven_infeasible",
            scope: res.meta.certificate_scope,
          });
        }

        // 更新折扣 Bandit 与自标定时间阶梯
        cand.op.discountedReward = DISCOUNT_GAMMA * cand.op.discountedReward + reward;
        cand.op.discountedCost = DISCOUNT_GAMMA * cand.op.discountedCost + channelCost;
        this.updateTimeLadder(cand.op, levelAtStart, reward, channelCost, observedObj);
      } finally {
        this.active.delete(seq);
        this.release(cand.allocated);
        this.persistState();
        this.wake();
      }
    })();
  }
}

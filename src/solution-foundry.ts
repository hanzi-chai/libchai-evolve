/** 单核运行工厂。正式评测与实战样本共同决定每个算法的冷、热派工及其独立时长。 */
import fs from "node:fs";
import path from "node:path";
import { compileRustSolver, runRustSolverSeed } from "./rust-runner.ts";
import { scoreSolutionFile } from "./solution.ts";
import type { SolutionPool } from "./solution-pool.ts";
import { appendTrial, TrialCursor, type TrialMode, type TrialRecord, withSolverCores } from "./trials.ts";
import type { FoundryAlgorithmStat, FoundrySummary, ProblemConfig, SolutionRecord } from "./types.ts";
import {
  budgetLevelToSecs,
  ensureDir,
  formatBudgetLevel,
  formatDurationSecs,
  secsToMaxBudgetLevel,
  writeJsonAtomic,
} from "./utils.ts";

export type FoundryAlgoRole = "explore" | "refine" | "breaker" | "general";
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
  coldRatio?: number;
  log?: (msg: string) => void;
}

interface Inputs {
  seed: number;
  parent?: SolutionRecord;
  mate?: SolutionRecord;
  donors?: SolutionRecord[];
  reference?: number;
}

interface PairedRun {
  inputs: Inputs;
  objective: number;
  cost: number;
  level: number;
  /** 冷启用同挡位独立试次的中位数。热启用本轮实际提供的最优亲本。 */
  reference: number;
}

interface Arm {
  level: number;
  pending: number;
  nextProbe: number;
  probeDirection: number;
  probing: boolean;
  anchor?: PairedRun;
}

interface Algorithm {
  id: string;
  name: string;
  role: FoundryAlgoRole;
  bin: string;
  warm: boolean;
  mate: boolean;
  dir: boolean;
  warmFailures: number;
  arms: Record<TrialMode, Arm>;
}

interface Stats {
  runs: number;
  valid: number;
  strict: number;
  admitted: number;
  records: number;
  sum: number;
  best: number | null;
  productiveBest: number | null;
  cpu: number;
  factoryRuns: number;
  factoryCpu: number;
}

interface Evidence {
  cold: TrialRecord[];
  warm: TrialRecord[];
  levels: Map<number, Record<TrialMode, Stats>>;
  lastLevel: Partial<Record<TrialMode, number>>;
}

interface Choice {
  algo: Algorithm;
  mode: TrialMode;
  arm: Arm;
}

function emptyStats(): Stats {
  return {
    runs: 0,
    valid: 0,
    strict: 0,
    admitted: 0,
    records: 0,
    sum: 0,
    best: null,
    productiveBest: null,
    cpu: 0,
    factoryRuns: 0,
    factoryCpu: 0,
  };
}

function median(values: number[]): number | undefined {
  if (!values.length) return undefined;
  values.sort((a, b) => a - b);
  const i = Math.floor(values.length / 2);
  return values.length % 2 ? values[i] : (values[i - 1] + values[i]) / 2;
}

const modes = ["cold", "warm"] as const;
const levelOf = (secs: number) => Math.round(Math.log2(Math.max(0.001, secs) / 60));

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
  private readonly trials: TrialCursor;
  private readonly algorithms = new Map<string, Algorithm>();
  private readonly evidence = new Map<string, Evidence>();
  private readonly waiting = new Set<AbortController>();
  private readonly tasks = new Set<Promise<void>>();
  private readonly abort = new AbortController();
  private target: number;
  private sprint = false;
  private running = false;
  private seq = 0;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(opts: FoundryOptions) {
    this.problem = opts.problem;
    this.pool = opts.pool;
    this.workDir = path.resolve(opts.workDir);
    this.binsDir = path.join(this.workDir, "bins");
    this.runsDir = path.join(this.workDir, "runs");
    this.statsPath = path.join(this.workDir, "foundry_stats.json");
    this.startedAtMs = opts.startedAtMs;
    this.deadlineAtMs = opts.deadlineAtMs;
    this.maxCores = Math.max(1, Math.floor(opts.maxCores));
    this.threadsPerWorker = Math.max(1, Math.floor(opts.threadsPerWorker ?? 1));
    if (this.threadsPerWorker > this.maxCores) throw new Error("单任务线程数超过工厂总核数");
    this.baseEvalLevel = opts.baseEvalLevel ?? 0;
    this.coldRatio =
      typeof opts.coldRatio === "number" && Number.isFinite(opts.coldRatio)
        ? Math.max(0, Math.min(1, opts.coldRatio))
        : undefined;
    this.target = Math.min(this.maxCores, Math.max(0, opts.initialTargetCores ?? this.maxCores));
    this.log = opts.log ?? console.log;
    this.trials = new TrialCursor(this.pool.runDir);
    ensureDir(this.binsDir);
    ensureDir(this.runsDir);
    this.refresh();
  }

  get algorithmCount(): number {
    return this.algorithms.size;
  }
  get isRunning(): boolean {
    return this.running;
  }
  get activeWorkerCount(): number {
    return this.tasks.size;
  }
  remainingWallSecs(): number {
    return Math.max(0, (this.deadlineAtMs - Date.now()) / 1000);
  }
  private elapsed(): number {
    return Math.max(0, (Date.now() - this.startedAtMs) / 1000);
  }
  private better(a: number, b: number): boolean {
    return a < b;
  }
  private gain(before: number, after: number): number {
    return Math.max(0, before - after);
  }

  private refresh(): void {
    for (const t of this.trials.drain()) {
      let e = this.evidence.get(t.algorithmId);
      if (!e) {
        e = { cold: [], warm: [], levels: new Map(), lastLevel: {} };
        this.evidence.set(t.algorithmId, e);
      }
      const level = levelOf(t.budgetSecs);
      let pair = e.levels.get(level);
      if (!pair) {
        pair = { cold: emptyStats(), warm: emptyStats() };
        e.levels.set(level, pair);
      }
      const s = pair[t.mode];
      s.runs++;
      const cost = t.wallSecs * (t.threads ?? 1);
      s.cpu += cost;
      if (t.source === "foundry") {
        s.factoryRuns++;
        s.factoryCpu += cost;
        this.seq = Math.max(this.seq, t.seed - 10001);
        if (t.nextBudgetLevel !== undefined) e.lastLevel[t.mode] = t.nextBudgetLevel;
      }
      if (t.objective !== null) {
        s.valid++;
        s.sum += t.objective;
        if (s.best === null || this.better(t.objective, s.best)) s.best = t.objective;
        const improved =
          t.mode === "warm" && t.parentObjective !== undefined && this.better(t.objective, t.parentObjective);
        if (improved) s.strict++;
        if (
          (improved || t.mode === "cold") &&
          (s.productiveBest === null || this.better(t.objective, s.productiveBest))
        ) {
          s.productiveBest = t.objective;
        }
      }
      if (t.admitted) s.admitted++;
      if (t.newBest) s.records++;
      if (t.status !== "cancelled") {
        e[t.mode].push(t);
        if (e[t.mode].length > 16) e[t.mode].shift();
      }
    }
  }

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
      existing.name = opts.name || existing.name;
      existing.role = opts.role ?? existing.role;
      return true;
    }
    if (!fs.existsSync(opts.codePath) || this.remainingWallSecs() <= 5) return false;
    const id = opts.id.replace(/[^0-9a-zA-Z_-]/g, "_");
    const dir = path.join(this.binsDir, id);
    ensureDir(dir);
    const compiled = await compileRustSolver({
      candidatePath: opts.codePath,
      workDir: dir,
      binaryName: "solver_" + id,
      signal: this.abort.signal,
    });
    if (!compiled.ok || !compiled.binPath) {
      this.log(`  [工厂] 编译 ${id} 失败，${compiled.message.slice(0, 120)}`);
      return false;
    }
    const source = fs.readFileSync(opts.codePath, "utf8");
    const arm = (mode: TrialMode): Arm => ({
      level: this.evidence.get(opts.id)?.lastLevel[mode] ?? this.baseEvalLevel,
      pending: 0,
      nextProbe: 2,
      probeDirection: 1,
      probing: false,
    });
    this.algorithms.set(opts.id, {
      id: opts.id,
      name: opts.name,
      role: opts.role ?? "general",
      bin: compiled.binPath,
      warm: opts.supportsWarmStart ?? /["']--init["']/.test(source),
      mate: source.includes("--init-mate"),
      dir: source.includes("--init-dir"),
      warmFailures: 0,
      arms: { cold: arm("cold"), warm: arm("warm") },
    });
    if (this.running) this.pump();
    return true;
  }

  unregisterAlgorithm(id: string): void {
    this.algorithms.delete(id);
  }

  setTargetCores(cores: number, sprint = false): void {
    const next = Math.max(0, Math.min(this.maxCores, Math.floor(cores)));
    if (next < this.target) for (const waiter of this.waiting) waiter.abort();
    if (next !== this.target || sprint !== this.sprint)
      this.log(`  [工厂] 目标并发 ${next}/${this.maxCores} 核`);
    this.target = next;
    this.sprint = sprint;
    if (this.running) this.pump();
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.timer = setTimeout(
      () => {
        this.running = false;
        this.abort.abort();
      },
      Math.max(0, this.deadlineAtMs - Date.now()),
    );
    this.pump();
  }

  async stopAndWait(abortImmediately = false): Promise<FoundrySummary> {
    this.running = false;
    for (const waiter of this.waiting) waiter.abort();
    if (abortImmediately) this.abort.abort();
    await Promise.allSettled(this.tasks);
    clearTimeout(this.timer);
    const summary = this.getSummary();
    writeJsonAtomic(this.statsPath, summary);
    return summary;
  }

  async waitUntilDeadline(): Promise<FoundrySummary> {
    while (this.running && this.remainingWallSecs() > 0)
      await Bun.sleep(Math.min(1000, this.remainingWallSecs() * 1000));
    return this.stopAndWait(true);
  }

  /** 冷启在相同墙钟档位比较同场样本。热启对照实际提供给求解器的最佳亲本。 */
  private coldReferences(): Map<number, number> {
    const buckets = new Map<number, number[]>();
    for (const id of this.algorithms.keys()) {
      for (const t of this.evidence.get(id)?.cold ?? []) {
        if (t.objective === null) continue;
        const level = levelOf(t.budgetSecs);
        const scores = buckets.get(level) ?? [];
        scores.push(t.objective);
        buckets.set(level, scores);
      }
    }
    return new Map([...buckets].map(([k, v]) => [k, median(v)!]));
  }

  private choose(refs: Map<number, number>): Choice | undefined {
    const options = [];
    const maxRate = { cold: 0, warm: 0 };
    const factory = { cold: 0, warm: 0 };
    let total = 0;
    for (const algo of this.algorithms.values()) {
      const e = this.evidence.get(algo.id);
      for (const mode of modes) {
        if (mode === "warm" && (!algo.warm || !this.pool.size)) continue;
        const arm = algo.arms[mode];
        const levels = [...(e?.levels.values() ?? [])];
        const tried = levels.reduce((n, s) => n + s[mode].runs, arm.pending);
        factory[mode] += levels.reduce((n, s) => n + s[mode].factoryRuns, arm.pending);
        let gain = 0;
        let cost = arm.pending * budgetLevelToSecs(arm.level) * this.threadsPerWorker;
        for (const t of e?.[mode] ?? []) {
          const ref = mode === "cold" ? refs.get(levelOf(t.budgetSecs)) : t.parentObjective;
          cost += t.wallSecs * (t.threads ?? 1);
          if (t.objective !== null && ref !== undefined) gain += this.gain(ref, t.objective);
        }
        const rate = cost > 0 ? gain / cost : 0;
        maxRate[mode] = Math.max(maxRate[mode], rate);
        options.push({ algo, mode, arm, tried, rate });
        total += tried;
      }
    }
    let eligible = options;
    if (this.coldRatio !== undefined && options.some((x) => x.mode === "warm")) {
      const mode =
        this.coldRatio === 0 || factory.cold >= this.coldRatio * (factory.cold + factory.warm + 1)
          ? "warm"
          : "cold";
      eligible = options.filter((x) => x.mode === mode);
    }
    let winner: Choice | undefined;
    let best = -Infinity;
    for (const opt of eligible) {
      // 未知算法或模式先各试一次，在途任务占用探索次数，避免同一批挤到同一臂。
      const quality = maxRate[opt.mode] > 0 ? opt.rate / maxRate[opt.mode] : 0;
      const score = opt.tried === 0 ? Infinity : quality + Math.sqrt((2 * Math.log(total + 1)) / opt.tried);
      if (score > best) {
        best = score;
        winner = opt;
      }
    }
    return winner;
  }

  private pump(): void {
    this.refresh();
    const refs = this.coldReferences();
    while (
      this.running &&
      this.tasks.size < Math.floor(this.target / this.threadsPerWorker) &&
      this.remainingWallSecs() > 10
    ) {
      const choice = this.choose(refs);
      if (!choice) break;
      const task = this.dispatch(choice, refs).catch(async (error) => {
        this.log(`  [工厂] ${choice.algo.id}：${String(error)}`);
        // 文件或数据库暂时不可用时，让出事件循环，以便截止与停止信号仍能送达。
        await Bun.sleep(100);
      });
      this.tasks.add(task);
      void task.finally(() => {
        this.tasks.delete(task);
        if (this.running) this.pump();
      });
    }
  }

  private inputsFor(algo: Algorithm, mode: TrialMode, seed: number): Inputs {
    const input: Inputs = { seed, reference: this.pool.bestObjective ?? undefined };
    if (mode === "cold") return input;
    // 轮换选用最优、锦标赛、不同结构的亲本，避免长程热启反复从同一解出发。
    const strategies = ["best", "tournament", "diverse"] as const;
    input.parent =
      this.pool.sampleForWarmStart(strategies[seed % strategies.length], this.sprint) ?? undefined;
    if (input.parent && algo.mate) input.mate = this.pool.sampleDistinctMate(input.parent.id) ?? undefined;
    if (algo.dir && this.pool.size > 1) input.donors = [...this.pool.solutions];
    return input;
  }

  private async dispatch(choice: Choice, refs: Map<number, number>): Promise<void> {
    const { algo, arm, mode } = choice;
    const maxLevel = secsToMaxBudgetLevel(this.remainingWallSecs() - 3, -3, 10);
    const n = [...(this.evidence.get(algo.id)?.levels.values() ?? [])].reduce(
      (s, x) => s + x[mode].factoryRuns,
      0,
    );
    const compare = !arm.probing && arm.anchor && n >= arm.nextProbe ? arm.anchor : undefined;
    let level = Math.min(arm.level, maxLevel);
    let probe: PairedRun | undefined;
    if (compare && compare.level === arm.level) {
      const probeLevel = arm.level + arm.probeDirection;
      if (probeLevel >= -3 && probeLevel <= maxLevel) {
        probe = compare;
        level = probeLevel;
        arm.probing = true;
        arm.nextProbe = n + Math.ceil(Math.sqrt(n + 1));
      }
    }
    const serial = ++this.seq;
    const input = probe?.inputs ?? this.inputsFor(algo, mode, 10001 + serial);
    const parents = [input.parent, input.mate, ...(input.donors ?? [])].filter(
      (p): p is SolutionRecord => p !== undefined,
    );
    const parentObjective = parents.reduce<number | undefined>(
      (b, p) => (b === undefined || this.better(p.objective, b) ? p.objective : b),
      undefined,
    );
    const waiter = new AbortController();
    const signal = AbortSignal.any([this.abort.signal, waiter.signal]);
    this.waiting.add(waiter);
    arm.pending++;
    let started = false;
    let startMs = 0;
    const trial: TrialRecord = {
      algorithmId: algo.id,
      mode,
      source: "foundry",
      seed: input.seed,
      kind: probe ? "paired-budget" : "search",
      budgetSecs: budgetLevelToSecs(level),
      wallSecs: 0,
      threads: this.threadsPerWorker,
      parentId: input.parent?.id,
      mateId: input.mate?.id,
      donorIds: input.donors?.map((s) => s.id),
      comparisonBudgetSecs: probe ? budgetLevelToSecs(probe.level) : undefined,
      parentObjective,
      referenceObjective: input.reference,
      objective: null,
      status: "failed",
    };
    const workDir = path.join(this.runsDir, `w${process.pid}_${serial}`);
    try {
      await withSolverCores(
        this.pool.runDir,
        this.maxCores,
        "foundry",
        async () => {
          this.waiting.delete(waiter);
          if (!this.running || this.remainingWallSecs() < trial.budgetSecs + 2) return;
          ensureDir(workDir);
          let donorsDir: string | undefined;
          if (input.donors) {
            donorsDir = path.join(workDir, "parents");
            ensureDir(donorsDir);
            for (const [i, donor] of input.donors.entries()) {
              const rank = String(i + 1).padStart(2, "0");
              fs.copyFileSync(
                donor.filePath,
                path.join(donorsDir, `rank_${rank}_${path.basename(donor.filePath)}`),
              );
            }
          }
          started = true;
          startMs = Date.now();
          const run = await runRustSolverSeed({
            binPath: algo.bin,
            dataDir: this.problem.dataDir,
            timeBudget: trial.budgetSecs,
            threads: this.threadsPerWorker,
            seed: input.seed,
            workDir,
            initSolutionPath: input.parent?.filePath,
            initMatePath: input.mate?.filePath,
            initDirPath: donorsDir,
            signal: this.abort.signal,
          });
          trial.wallSecs = run.wallSecs;
          if (!run.ok) {
            trial.error = run.error;
            if (this.abort.signal.aborted) trial.status = "cancelled";
            else if (mode === "warm" && /异常退出/.test(run.error ?? "")) {
              if (input.mate || input.donors) {
                algo.mate = false;
                algo.dir = false;
              } else if (++algo.warmFailures >= 2) algo.warm = false;
            }
            return;
          }
          const scored = await scoreSolutionFile(this.problem, run.outputPath);
          if (!scored.valid || typeof scored.objective !== "number" || !Number.isFinite(scored.objective)) {
            trial.status = "invalid";
            trial.error = scored.error;
            return;
          }
          if (mode === "warm") algo.warmFailures = 0;
          trial.objective = scored.objective;
          trial.status = "valid";
          const adm = this.pool.admit({
            solutionPath: run.outputPath,
            objective: scored.objective,
            metrics: scored.metrics ?? {},
            sourceAlgorithmId: algo.id,
            sourceAlgorithmName: algo.name,
            sourceMode: mode,
            parentSolutionId: input.parent?.id,
            seed: input.seed,
            elapsedWallSecs: this.elapsed(),
          });
          trial.admitted = adm.admitted;
          trial.newBest = adm.isNewBest;
          if (adm.isNewBest)
            this.log(
              `  ★ [新历史最优解] ${scored.objective} | ${algo.id} ${mode} ${formatBudgetLevel(level)}`,
            );
          const ref = parentObjective ?? refs.get(level) ?? input.reference ?? scored.objective;
          const cost = Math.max(0.001, trial.wallSecs * this.threadsPerWorker);
          if (probe) {
            const oldRate = this.gain(probe.reference, probe.objective) / probe.cost;
            const rate = this.gain(probe.reference, scored.objective) / cost;
            if (
              rate > oldRate ||
              (rate === oldRate &&
                (this.better(scored.objective, probe.objective) ||
                  (scored.objective === probe.objective && level < arm.level)))
            ) {
              arm.level = level;
              this.log(`  [工厂同种子时长对照] ${algo.id} ${mode} 主挡位 ${formatBudgetLevel(level)}`);
            }
            arm.probeDirection = arm.level <= -3 ? 1 : -arm.probeDirection;
            trial.nextBudgetLevel = arm.level;
            arm.anchor = undefined;
          } else if (level === arm.level) {
            arm.anchor = { inputs: input, level, objective: scored.objective, cost, reference: ref };
          }
        },
        { threads: this.threadsPerWorker, signal },
      );
    } catch (error) {
      if (!signal.aborted) {
        trial.error = String(error);
        throw error;
      }
      trial.status = "cancelled";
    } finally {
      this.waiting.delete(waiter);
      arm.pending--;
      if (probe) arm.probing = false;
      if (started) {
        if (!trial.wallSecs) trial.wallSecs = (Date.now() - startMs) / 1000;
        appendTrial(this.pool.runDir, trial);
      }
      fs.rmSync(workDir, { recursive: true, force: true });
      if (started) writeJsonAtomic(this.statsPath, this.getSummary());
    }
  }

  getSummary(): FoundrySummary {
    this.refresh();
    const algorithms: FoundryAlgorithmStat[] = [];
    let totalWorkersRuns = 0,
      totalCpuSecs = 0;
    for (const e of this.evidence.values())
      for (const pair of e.levels.values())
        for (const s of Object.values(pair)) {
          totalWorkersRuns += s.factoryRuns;
          totalCpuSecs += s.factoryCpu;
        }
    for (const a of this.algorithms.values()) {
      const stat: FoundryAlgorithmStat = {
        id: a.id,
        name: a.name,
        role: a.role,
        supportsWarmStart: a.warm,
        supportsInitMate: a.mate,
        supportsInitDir: a.dir,
        runs: 0,
        coldRuns: 0,
        warmRuns: 0,
        warmImprovements: 0,
        longRuns: 0,
        admitted: 0,
        bestImprovements: 0,
        bestObjective: null,
        totalCpuSecs: 0,
        currentLevel: Math.max(a.arms.cold.level, a.arms.warm.level),
        coldLevel: a.arms.cold.level,
        warmLevel: a.arms.warm.level,
        levelCurve: {},
      };
      for (const [level, p] of this.evidence.get(a.id)?.levels ?? []) {
        const { cold, warm } = p;
        const bests = [cold.best, warm.productiveBest].filter((v): v is number => v !== null);
        const best = bests.reduce<number | null>((b, v) => (b === null || this.better(v, b) ? v : b), null);
        const valid = cold.valid + warm.valid;
        const runs = cold.runs + warm.runs;
        stat.levelCurve![`R${level}`] = {
          runs,
          best,
          mean: valid ? (cold.sum + warm.sum) / valid : null,
          coldRuns: cold.runs,
          coldBest: cold.best,
          coldMean: cold.valid ? cold.sum / cold.valid : null,
          warmRuns: warm.runs,
          warmBest: warm.productiveBest,
          warmImps: warm.strict,
        };
        stat.runs += runs;
        stat.coldRuns += cold.runs;
        stat.warmRuns += warm.runs;
        stat.warmImprovements! += warm.strict;
        if (level > 0) stat.longRuns! += runs;
        stat.admitted += cold.admitted + warm.admitted;
        stat.bestImprovements += cold.records + warm.records;
        stat.totalCpuSecs += cold.cpu + warm.cpu;
        if (best !== null && (stat.bestObjective === null || this.better(best, stat.bestObjective)))
          stat.bestObjective = best;
      }
      algorithms.push(stat);
    }
    algorithms.sort((a, b) => b.bestImprovements - a.bestImprovements || b.admitted - a.admitted);
    return {
      totalWorkersRuns,
      totalCpuSecs,
      wallElapsedSecs: this.elapsed(),
      bestObjective: this.pool.bestObjective,
      bestSolutionPath: this.pool.bestSolution()?.filePath ?? null,
      algorithms,
    };
  }

  formatStatsForPrompt(maxRows = 10): string {
    const s = this.getSummary();
    const lines = [
      `工厂完成 ${s.totalWorkersRuns} 次，累计 ${formatDurationSecs(s.totalCpuSecs)} 核时，剩余墙钟 ${formatDurationSecs(this.remainingWallSecs())}。`,
    ];
    for (const a of s.algorithms.slice(0, maxRows)) {
      lines.push(
        `- ${a.id}（${a.name}）：正式与工厂合计，冷 ${a.coldRuns} / 热 ${a.warmRuns}，热改 ${a.warmImprovements}，破纪录 ${a.bestImprovements}，独立最优 ${a.bestObjective ?? "—"}，冷/热主挡 ${formatBudgetLevel(a.coldLevel!)}/${formatBudgetLevel(a.warmLevel!)}。`,
      );
    }
    return lines.join("\n");
  }
}

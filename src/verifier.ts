/**
 * 框架级客观算法验证引擎：
 * - 统一承担「合规策略检查 -> 编译隔离 -> 多种子单核运行 -> 调用问题纯评分器验解 -> 自报值一致性核验 -> 统计聚合与摘要渲染」；
 * - 问题目录本身只需提供纯粹的 `score.ts`（给定一个解，核验约束并计算目标向量及附加统计量），不再编写任何运行与编排样板。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { IslandDB } from "./archive.ts";
import { dominance, equalObjectives, frontier, meanObjectives, type Objectives } from "./objectives.ts";
import { checkCandidatePolicy, SELF_TEST_SEEDS } from "./problem.ts";
import { type CompileResult, compileRustSolver, runRustSolverSeed, type SolverMeta } from "./rust-runner.ts";
import { SOLUTION_FILENAME, scoreSolutionFile } from "./solution.ts";
import type { SolutionPool } from "./solution-pool.ts";
import { appendTrial, type TrialRecord, withSolverCores } from "./trials.ts";
import type { EvalReport, Individual, ProblemConfig, SeedEvaluation, TelemetryDiagnostic } from "./types.ts";
import {
  budgetLevelToSecs,
  ensureDir,
  formatBudgetLevel,
  RESULTS_DIR,
  runSubprocess,
  Semaphore,
  secsToNearestBudgetLevel,
  writeJsonAtomic,
} from "./utils.ts";

function roundTo(val: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(val * f) / f;
}

interface Experiment {
  runDir: string;
  cores: number;
  algorithmId: string;
  algorithmName: string;
  pool?: SolutionPool;
  startedAtMs?: number;

  mateId?: string;
  kind?: string;
  log?: (message: string) => void;
}

/** 从 SolverMeta 提取标准化的吞吐、外层迭代速率、停滞率及遥测口径异常自检。 */
export function summarizeTelemetry(meta?: SolverMeta): TelemetryDiagnostic | undefined {
  if (!meta) return undefined;
  const elapsed = Number(meta.elapsed_secs ?? 0);
  const iterations = Number(meta.iterations ?? 0);
  const moves = Number(meta.moves_evaluated ?? 0);
  const traj = meta.trajectory ?? [];
  let lastImproveSec = 0;
  if (traj.length > 0) {
    let bestSeen = traj[0][1];
    lastImproveSec = traj[0][0];
    for (let i = 1; i < traj.length; i++) {
      if (traj[i][1] < bestSeen) {
        bestSeen = traj[i][1];
        lastImproveSec = traj[i][0];
      }
    }
  }
  const stride = Math.max(1, Math.floor(traj.length / 10));
  const sampled = traj.filter((_, idx) => idx % stride === 0);
  if (traj.length > 0) sampled.push(traj[traj.length - 1]);

  const movesPerSec = elapsed > 0 ? roundTo(moves / elapsed, 1) : 0;
  const itersPerSec = elapsed > 0 ? roundTo(iterations / elapsed, 1) : 0;
  const movesPerIter = iterations > 0 ? roundTo(moves / iterations, 2) : 0;

  let telemetryWarning: string | undefined;
  if (movesPerSec > 30_000_000 && itersPerSec > 0 && movesPerIter > 500) {
    telemetryWarning = `口径疑似虚高（moves/iter=${movesPerIter}x）：可能将整表/内层元素循环计入了 moves_evaluated，真实外层仅 ${Math.round(itersPerSec).toLocaleString("en-US")} iters/s`;
  } else if (movesPerSec > 200_000_000) {
    telemetryWarning = `吞吐超出常规单核物理量级（${Math.round(movesPerSec).toLocaleString("en-US")}/s），请核查 moves_evaluated 是否计入了内层元素循环`;
  } else if (movesPerSec > 0 && itersPerSec > 0 && movesPerIter < 0.5) {
    telemetryWarning = `口径疑似偏窄（moves/iter=${movesPerIter}x）：moves_evaluated 可能仅计了外层轮次（外层 ${Math.round(itersPerSec).toLocaleString("en-US")} iters/s）`;
  }

  return {
    solveElapsedSecs: roundTo(elapsed, 4),
    iterations,
    itersPerSec,
    movesEvaluated: moves,
    movesPerSec,
    movesPerIter,
    telemetryWarning,
    lastImprovementSecs: roundTo(lastImproveSec, 3),
    stagnantFraction: elapsed > 0 ? roundTo(Math.max(0, elapsed - lastImproveSec) / elapsed, 3) : 0,
    trajectorySample: sampled,
  };
}

/** 渲染统一的官方客观验证摘要 */
export function formatVerificationSummary(problem: ProblemConfig, report: EvalReport): string {
  if (!report.valid) {
    return `[验证失败 - ${report.stage ?? "unknown"}]\n错误：${report.error ?? "未知错误"}\n`;
  }

  return [
    `=== ${problem.title} 官方验证 ===`,
    `主预算各维均值 ${JSON.stringify(report.objectives)}`,
    ...(report.runs ?? []).map(
      (r) => `种子 ${r.seed}　${formatBudgetLevel(r.level)}　${r.mode}　${JSON.stringify(r.objectives)}`,
    ),
    `前沿 ${report.frontier?.length ?? 0} 个向量`,
  ].join("\n");
}

interface CompileOptions {
  problem: ProblemConfig;
  candidatePath: string;
  checkPolicy?: boolean;
  allowMultithread?: boolean;
  frameworkHardLineLimit?: number;
  signal?: AbortSignal;
}

async function withCompiledSolver<T>(
  opts: CompileOptions,
  failure: (stage: string, error: string, compileSecs?: number) => T,
  work: (binPath: string, workDir: string, compiled: CompileResult) => Promise<T>,
): Promise<T> {
  if (opts.checkPolicy !== false) {
    const error = checkCandidatePolicy(opts.candidatePath, opts.frameworkHardLineLimit, {
      allowMultithread: opts.allowMultithread,
    });
    if (error) return failure("policy", error);
  }
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `evolve_verify_${opts.problem.name}_`));
  try {
    const compiled = await compileRustSolver({
      candidatePath: path.resolve(opts.candidatePath),
      workDir,
      binaryName: "solver",
      signal: opts.signal,
    });
    if (!compiled.ok || !compiled.binPath) return failure("compile", compiled.message, compiled.compileSecs);
    return await work(compiled.binPath, workDir, compiled);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

/**
 * 框架级统一验证入口：以对数级别指定时间预算（R0=1m, 60*2^k 秒），支持单/多时长并行实测、热启动与官方独立验算。
 */
export async function verifyCandidate(opts: {
  problem: ProblemConfig;
  candidatePath: string;
  /** 主评估对数时间级别（以 1 分钟为零点 R0，60*2^k 秒；如 -1=30s, 0=1m, 1=2m） */
  timeBudgetLevel: number;
  /** 可选附加对数时间级别列表（如 [-1] 与 R0 配对实测 2x 缩放行为，或 [-3,-2] 用于多时长自测） */
  extraBudgetLevels?: number[];
  seeds: number[];
  threads?: number;
  seedConcurrency?: number;
  initSolutionPath?: string | null;
  /** solution 模式可选：在冷启动多种子之外，并行加跑一个以当前全局最优解为起点的热启动种子以实测破壁能力 */
  warmEvalInitId?: string | null;
  warmEvalInitPath?: string | null;
  warmEvalBaseObjectives?: Objectives | null;
  /** solution 模式可选：再并行加跑一个次精英层热启动种子，在全局最优饱和时提供有梯度的深水精修信号 */
  warmEvalMidInitId?: string | null;
  warmEvalMidInitPath?: string | null;
  warmEvalMidBaseObjectives?: Objectives | null;
  warmEvalMatePath?: string | null;
  warmEvalPoolDir?: string | null;
  warmEvalSeed?: number;
  warmEvalMidSeed?: number;
  /** 可选全局共享核信号量：用于跨候选统一硬控总并发进程数 <= cores，彻底杜绝 CPU 争抢污染测速 */
  sharedSeedSem?: Semaphore;
  experiment?: Experiment;
  coreBudget?: { runDir: string; cores: number };
  saveArtifactTo?: string | null;
  collectAllArtifactsDir?: string | null;
  checkPolicy?: boolean;
  allowMultithread?: boolean;
  frameworkHardLineLimit?: number;
  signal?: AbortSignal;
}): Promise<EvalReport> {
  const { problem, timeBudgetLevel: level } = opts;
  const seeds = [...new Set(opts.seeds.length ? opts.seeds : [101])];
  const failure = (stage: string, error: string, compileSecs?: number): EvalReport => ({
    valid: false,
    stage,
    error,
    compile_secs: compileSecs,
  });
  return withCompiledSolver(opts, failure, async (binPath, workDir, compiled) => {
    type Job = {
      seed: number;
      level: number;
      kind: string;
      init?: string;
      parentId?: string;
      parentObjectives?: Objectives;
    };
    const init = opts.initSolutionPath ? path.resolve(opts.initSolutionPath) : undefined;
    const jobs: Job[] = seeds.map((seed) => ({
      seed,
      level,
      kind: "main",
      init,
      parentId: init ? (opts.warmEvalInitId ?? undefined) : undefined,
      parentObjectives: init ? (opts.warmEvalBaseObjectives ?? undefined) : undefined,
    }));
    for (const extra of new Set(opts.extraBudgetLevels))
      if (extra !== level) jobs.push({ ...jobs[0], level: extra, kind: "budget" });
    if (!init && opts.warmEvalInitPath)
      jobs.push({
        seed: opts.warmEvalSeed ?? 303,
        level,
        kind: "elite",
        init: opts.warmEvalInitPath,
        parentId: opts.warmEvalInitId ?? undefined,
        parentObjectives: opts.warmEvalBaseObjectives ?? undefined,
      });
    if (!init && opts.warmEvalMidInitPath)
      jobs.push({
        seed: opts.warmEvalMidSeed ?? 404,
        level,
        kind: "mid",
        init: opts.warmEvalMidInitPath,
        parentId: opts.warmEvalMidInitId ?? undefined,
        parentObjectives: opts.warmEvalMidBaseObjectives ?? undefined,
      });
    const source = fs.readFileSync(opts.candidatePath, "utf8");
    const sem = opts.sharedSeedSem ?? new Semaphore(opts.seedConcurrency ?? 1);
    const exp = opts.experiment;
    const capacity = opts.coreBudget ?? exp;
    const threads = opts.threads ?? 1;
    const execute = async (job: Job, index: number) => {
      const budget = budgetLevelToSecs(job.level);
      const trial: TrialRecord = {
        algorithmId: exp?.algorithmId ?? "",
        source: "official",
        mode: job.init ? "warm" : "cold",
        seed: job.seed,
        budgetSecs: budget,
        wallSecs: 0,
        objectives: null,
        parentId: job.parentId,
        parentObjectives: job.parentObjectives,
        kind: exp?.kind ?? job.kind,
        threads,
      };
      try {
        const run = await runRustSolverSeed({
          binPath,
          problemDir: problem.problemDir,
          seed: job.seed,
          timeBudget: budget,
          threads,
          workDir: fs.mkdtempSync(path.join(workDir, "seed_")),
          initSolutionPath: job.init,
          initMatePath:
            job.init && source.includes("--init-mate") ? (opts.warmEvalMatePath ?? undefined) : undefined,
          initDirPath:
            job.init && source.includes("--init-dir") ? (opts.warmEvalPoolDir ?? undefined) : undefined,
          signal: opts.signal,
        });
        trial.wallSecs = run.wallSecs;
        if (!run.ok) {
          trial.status = "failed";
          throw new Error(run.error);
        }
        const result = await scoreSolutionFile(problem, run.outputPath);
        if (!result.valid) throw new Error(result.error);
        const { objectives } = result;
        if (run.meta?.reported_objectives) {
          const reported = run.meta.reported_objectives;
          if (
            !Object.keys(objectives).every((k) => Object.hasOwn(reported, k) && reported[k] === objectives[k])
          )
            throw new Error("自报目标与官方独立验算不一致");
        }
        const tel = summarizeTelemetry(run.meta);
        const metrics = {
          ...result.metrics,
          ...(tel && {
            moves_per_sec: tel.movesPerSec,
            iters_per_sec: tel.itersPerSec,
            moves_per_iter: tel.movesPerIter,
          }),
        };
        trial.status = "valid";
        trial.objectives = objectives;
        if (exp?.pool) {
          const admitted = exp.pool.admit({
            solutionPath: run.outputPath,
            objectives,
            metrics,
            sourceAlgorithmId: exp.algorithmId,
            sourceAlgorithmName: exp.algorithmName,
            sourceMode: job.init ? "warm" : "eval",
            parentSolutionId: job.parentId,
            seed: job.seed,
            elapsedWallSecs: exp.startedAtMs ? (Date.now() - exp.startedAtMs) / 1000 : 0,
          });
          trial.admitted = admitted.admitted;
          trial.newBest = admitted.isNewBest;
        }
        const record: SeedEvaluation = {
          seed: job.seed,
          level: job.level,
          mode: trial.mode,
          objectives,
          metrics,
          wallSecs: run.wallSecs,
          parentSolutionId: job.parentId,
          telemetry: tel,
        };
        if (opts.collectAllArtifactsDir) {
          ensureDir(opts.collectAllArtifactsDir);
          record.artifact = path.join(opts.collectAllArtifactsDir, `${index}_${job.kind}_${job.seed}.json`);
          fs.copyFileSync(run.outputPath, record.artifact);
        }
        return { record, path: run.outputPath };
      } catch (e) {
        trial.status = opts.signal?.aborted ? "cancelled" : trial.status === "failed" ? "failed" : "invalid";
        trial.error = String(e);
        throw e;
      } finally {
        if (exp) appendTrial(exp.runDir, trial);
      }
    };
    const outcomes = await Promise.allSettled(
      jobs.map((j, i) =>
        sem.withPermit(() =>
          capacity
            ? withSolverCores(capacity.runDir, capacity.cores, "official", () => execute(j, i), {
                threads,
                signal: opts.signal,
              })
            : execute(j, i),
        ),
      ),
    );
    const successes = outcomes.flatMap((o) => (o.status === "fulfilled" ? [o.value] : []));
    const runs = successes.map((o) => o.record);
    const errors = outcomes.flatMap((o, i) =>
      o.status === "rejected" ? [`种子 ${jobs[i].seed} (${jobs[i].kind})：${o.reason}`] : [],
    );
    const main = outcomes
      .slice(0, seeds.length)
      .flatMap((o) => (o.status === "fulfilled" ? [o.value.record] : []));
    const points = frontier(successes, (o) => o.record.objectives, problem.targets).filter(
      (p, i, arr) => arr.findIndex((q) => equalObjectives(q.record.objectives, p.record.objectives)) === i,
    );
    if (opts.saveArtifactTo && points.length) {
      ensureDir(path.dirname(opts.saveArtifactTo));
      fs.copyFileSync(points[0].path, opts.saveArtifactTo);
      if (!points[0].record.artifact) points[0].record.artifact = opts.saveArtifactTo;
    }
    const valid = main.length === seeds.length;
    const report: EvalReport = {
      valid,
      stage: valid ? undefined : "validate",
      error: valid ? undefined : errors.join("\n"),
      errors,
      objectives: main.length ? meanObjectives(main.map((r) => r.objectives)) : undefined,
      metrics: {
        moves_per_sec: main.reduce((sum, r) => sum + (r.metrics.moves_per_sec ?? 0), 0) / (main.length || 1),
      },
      runs,
      frontier: points.map((o) => o.record),
      seed_scores: Object.fromEntries(main.map((r) => [r.seed, r.objectives])),
      compile_secs: compiled.compileSecs,
      budget_level: level,
      threads,
    };
    report.summary = formatVerificationSummary(problem, report);
    return report;
  });
}

function parseSeedList(seeds: string): number[] {
  const parsed = seeds
    .split(",")
    .map((s) => Number(s.trim()))
    .filter(Number.isFinite);
  return parsed.length > 0 ? parsed : [101];
}

/** 面向演化批次的官方单候选验证包装（策略检查 -> 内置 verifyCandidate -> 落盘 JSON） */
export async function runOfficialVerifier(opts: {
  problem: ProblemConfig;
  candidatePath: string;
  /** 主评估对数时间级别（以 1 分钟为零点 R0，60*2^k 秒） */
  budgetLevel: number;
  /** 可选附加对数时间级别列表（如 [budgetLevel - 1] 并行实测 2x 缩放行为） */
  extraBudgetLevels?: number[];
  seeds: string;
  jsonOut: string;
  artifactOut: string | null;
  collectAllArtifactsDir?: string | null;
  initSolutionPath?: string | null;
  warmEvalInitId?: string | null;
  warmEvalInitPath?: string | null;
  warmEvalBaseObjectives?: Objectives | null;
  warmEvalMidInitId?: string | null;
  warmEvalMidInitPath?: string | null;
  warmEvalMidBaseObjectives?: Objectives | null;
  warmEvalMatePath?: string | null;
  warmEvalPoolDir?: string | null;
  seedConcurrency?: number;
  sharedSeedSem?: Semaphore;
  experiment?: Experiment;
  coreBudget?: { runDir: string; cores: number };
  allowMultithread?: boolean;
  frameworkHardLineLimit?: number;
  signal?: AbortSignal;
  sem: Semaphore;
}): Promise<{ report: EvalReport; summary: string }> {
  const policyErr = checkCandidatePolicy(opts.candidatePath, opts.frameworkHardLineLimit, {
    allowMultithread: opts.allowMultithread,
  });
  if (policyErr !== null) {
    const errReport: EvalReport = { valid: false, stage: "policy", error: policyErr };
    writeJsonAtomic(opts.jsonOut, errReport);
    return { report: errReport, summary: `[验证失败 - policy]\n错误：${policyErr}` };
  }

  ensureDir(path.dirname(opts.jsonOut));
  const report = await opts.sem.withPermit(() =>
    verifyCandidate({
      problem: opts.problem,
      candidatePath: opts.candidatePath,
      timeBudgetLevel: opts.budgetLevel,
      extraBudgetLevels: opts.extraBudgetLevels,
      seeds: parseSeedList(opts.seeds),
      threads: 1,
      seedConcurrency: opts.seedConcurrency,
      sharedSeedSem: opts.sharedSeedSem,
      experiment: opts.experiment,
      coreBudget: opts.coreBudget,
      initSolutionPath: opts.initSolutionPath,
      warmEvalInitId: opts.warmEvalInitId,
      warmEvalInitPath: opts.warmEvalInitPath,
      warmEvalBaseObjectives: opts.warmEvalBaseObjectives,
      warmEvalMidInitId: opts.warmEvalMidInitId,
      warmEvalMidInitPath: opts.warmEvalMidInitPath,
      warmEvalMidBaseObjectives: opts.warmEvalMidBaseObjectives,
      warmEvalMatePath: opts.warmEvalMatePath,
      warmEvalPoolDir: opts.warmEvalPoolDir,
      saveArtifactTo: opts.artifactOut,
      collectAllArtifactsDir: opts.collectAllArtifactsDir,
      checkPolicy: false,
      allowMultithread: opts.allowMultithread,
      signal: opts.signal,
    }),
  );
  writeJsonAtomic(opts.jsonOut, report);
  return { report, summary: String(report.summary || report.error || "") };
}

/** 最佳努力运行 Agent 自建诊断脚本 `run_dir/tools/diagnose.ts <artifact>`，绝不影响官方评分。 */
export async function runCustomDiagnoseTool(db: IslandDB, artifactPath: string | null): Promise<string> {
  if (!artifactPath || !fs.existsSync(artifactPath)) return "";
  if (!fs.existsSync(db.diagnoseToolPath)) return "";
  const res = await runSubprocess({
    cmd: ["bun", db.diagnoseToolPath, artifactPath],
    cwd: db.problem.problemDir,
    timeoutSecs: 15,
  });
  if (res.code !== 0 || res.timedOut) return "";
  return res.stdout.trim().slice(0, 3000);
}

/** 批量官方验证（直跑正式预算、全局单信号量严格限核防过载、实时吸收解池并运行自建诊断工具） */
export async function evaluateBatch(opts: {
  db: IslandDB;
  candidates: Individual[];
  log: (msg: string) => void;
  pool?: SolutionPool;
  startedAtMs?: number;
  seedConcurrency?: number;
  /** 可选验证期总可用 CPU 核数硬上限（默认在 solution 下取 cfg.cores，确保全机零 CPU 过载争抢） */
  maxTotalCores?: number;
  signal?: AbortSignal;
}): Promise<void> {
  const { db, candidates, log, pool, startedAtMs, signal } = opts;
  const problem = db.problem;
  const cfg = db.config;
  const totalCores = Math.max(1, opts.maxTotalCores ?? cfg.cores);
  const compileSem = new Semaphore(
    Math.max(1, Math.min(candidates.length || 1, cfg.maxEvalConcurrency, totalCores)),
  );
  const globalSeedSem = new Semaphore(totalCores);
  const problemResultsDir = path.join(RESULTS_DIR, problem.name);
  if (!candidates.length) return;
  const batchDir = path.dirname(path.dirname(candidates[0].codePath));
  const cohortPath = path.join(batchDir, "evaluation_cohort.json");
  type Cohort = {
    champion?: { id: string; filePath: string; objectives: Objectives };
    mid?: { id: string; filePath: string; objectives: Objectives };
    mate?: { id: string; filePath: string; objectives: Objectives };
    donors: Array<{ id: string; filePath: string }>;
    preferredParents: Record<string, { id: string; filePath: string; objectives: Objectives }>;
    holdoutSeeds: number[];
  };
  let cohort: Cohort;
  if (fs.existsSync(cohortPath)) {
    cohort = JSON.parse(fs.readFileSync(cohortPath, "utf8")) as Cohort;
  } else {
    const champ = pool?.bestSolution();
    const used = new Set([...parseSeedList(cfg.evalSeeds), ...parseSeedList(SELF_TEST_SEEDS), 303, 404]);
    const holdoutSeeds: number[] = [];
    while (holdoutSeeds.length < 2) {
      const seed = crypto.getRandomValues(new Uint32Array(1))[0];
      if (!used.has(seed)) {
        used.add(seed);
        holdoutSeeds.push(seed);
      }
    }
    cohort = {
      champion: champ ?? undefined,
      preferredParents: Object.fromEntries(
        candidates.flatMap((ind) => {
          const point = pool?.frontier.find((p) => p.id === ind.preferredParentId);
          return point
            ? [[ind.id, { id: point.id, filePath: point.filePath, objectives: point.objectives }]]
            : [];
        }),
      ),
      mid: pool?.sampleMidTierForWarmEval() ?? undefined,
      mate: champ ? (pool?.sampleDistinctMate(champ.id) ?? undefined) : undefined,
      donors: (pool?.solutions ?? []).map(({ id, filePath }) => ({ id, filePath })),
      holdoutSeeds,
    };
    writeJsonAtomic(cohortPath, cohort);
  }
  const frozenPoolDir = path.join(batchDir, "evaluation_donors");
  if (cohort.donors.length) {
    ensureDir(frozenPoolDir);
    for (const [i, donor] of cohort.donors.entries()) {
      const dest = path.join(
        frozenPoolDir,
        `rank_${String(i + 1).padStart(2, "0")}_${donor.id}${path.extname(donor.filePath)}`,
      );
      if (!fs.existsSync(dest)) fs.copyFileSync(donor.filePath, dest);
    }
  }
  const experiment = (ind: Individual): Experiment => ({
    runDir: db.runDir,
    cores: cfg.cores,
    pool,
    startedAtMs,
    log,
    algorithmId: ind.id,
    algorithmName: ind.algorithmName || ind.islandSlug,

    mateId: cohort.mate?.id,
  });

  const evalLevel = cfg.evalBudgetLevel ?? secsToNearestBudgetLevel(cfg.evalFullBudget);
  const extraLevels = evalLevel > -3 ? [evalLevel - 1] : [];

  log(
    `官方正式验证（主挡位=${formatBudgetLevel(evalLevel)}${extraLevels.length > 0 ? `, 对照=${formatBudgetLevel(extraLevels[0])}` : ""}, seeds=${cfg.evalSeeds}, 总核硬限=${totalCores}）评估 ${candidates.length} 个候选...`,
  );

  const fullResults = await Promise.all(
    candidates.map(async (ind) => {
      const cdir = path.dirname(ind.codePath);
      const fullJson = path.join(cdir, "eval_full.json");
      const warmParent = cohort.preferredParents[ind.id] ?? cohort.champion;
      const artOut = path.join(cdir, SOLUTION_FILENAME);
      const collectDir = pool ? path.join(cdir, "eval_artifacts") : null;
      const { report, summary } = await runOfficialVerifier({
        problem,
        candidatePath: ind.codePath,
        budgetLevel: evalLevel,
        extraBudgetLevels: extraLevels,
        seeds: cfg.evalSeeds,
        jsonOut: fullJson,
        artifactOut: artOut,
        collectAllArtifactsDir: collectDir,
        warmEvalInitId: warmParent?.id ?? null,
        warmEvalInitPath: warmParent?.filePath ?? null,
        warmEvalBaseObjectives: warmParent?.objectives ?? null,
        warmEvalMidInitId: cohort.mid?.id ?? null,
        warmEvalMidInitPath: cohort.mid?.filePath ?? null,
        warmEvalMidBaseObjectives: cohort.mid?.objectives ?? null,
        warmEvalMatePath: cohort.mate?.filePath ?? null,
        warmEvalPoolDir: cohort.donors.length ? frozenPoolDir : null,
        sharedSeedSem: globalSeedSem,
        experiment: experiment(ind),
        allowMultithread: cfg.allowMultithread,
        frameworkHardLineLimit: cfg.codeLineHardLimit,
        signal,
        sem: compileSem,
      });

      const customDiag = report.valid ? await runCustomDiagnoseTool(db, artOut) : "";
      if (customDiag) {
        fs.writeFileSync(path.join(cdir, "custom_diagnose.txt"), `${customDiag}\n`, "utf-8");
      }
      return { ind, report, summary, fullJson, artOut, customDiag };
    }),
  );

  for (const { ind, report, summary, fullJson, artOut, customDiag } of fullResults) {
    db.populateFromEvalReport(ind, report, summary, fullJson, artOut, customDiag);
    if (ind.valid) {
      const parent = db.individuals[ind.parentIds[0]];
      if (parent?.valid && !ind.unchangedFromParent) {
        const shared = Object.keys(ind.seedScores).filter((k) => parent.seedScores[k] !== undefined);
        const gains = shared.map((k) => dominance(parent.seedScores[k], ind.seedScores[k], problem.targets));
        const uncertain = gains.some((v) => v === 0) || (gains.includes(1) && gains.includes(-1));
        const mode = db.specs.find((spec) => spec.idx === ind.islandIdx)?.mode;
        const warm =
          cohort.champion && (mode === "breaker" || mode === "refine") ? cohort.champion : undefined;
        if (uncertain) {
          const evidence: NonNullable<Individual["pairedEvidence"]> = {
            parentId: parent.id,
            hypothesis: ind.hypothesis,
            mode: warm ? "warm" : "cold",
            parentSolutionId: warm?.id,
            budgetSecs: budgetLevelToSecs(evalLevel),
            pairs: [],
            verdict: "uncertain",
          };
          const remainingSecs = db.deadlineAtMs ? (db.deadlineAtMs - Date.now()) / 1000 : Infinity;
          if (!signal?.aborted && remainingSecs > Math.ceil(4 / totalCores) * evidence.budgetSecs + 10) {
            const reports = await Promise.all(
              [ind, parent].map((subject) =>
                verifyCandidate({
                  problem,
                  candidatePath: subject.codePath,
                  timeBudgetLevel: evalLevel,
                  seeds: cohort.holdoutSeeds,
                  sharedSeedSem: globalSeedSem,
                  signal,
                  initSolutionPath: warm?.filePath,
                  warmEvalInitId: warm?.id,
                  warmEvalBaseObjectives: warm?.objectives,
                  experiment: { ...experiment(subject), kind: `holdout:${ind.id}` },
                  allowMultithread: cfg.allowMultithread,
                  frameworkHardLineLimit: cfg.codeLineHardLimit,
                }),
              ),
            );
            for (const seed of cohort.holdoutSeeds) {
              const candidate = reports[0].seed_scores?.[String(seed)],
                control = reports[1].seed_scores?.[String(seed)];
              if (candidate !== undefined && control !== undefined)
                evidence.pairs.push({ seed, candidate, parent: control });
            }
            const ds = evidence.pairs.map((p) => dominance(p.parent, p.candidate, problem.targets));
            if (ds.length === cohort.holdoutSeeds.length) {
              if (ds.every((d) => d > 0)) evidence.verdict = "supported";
              if (ds.every((d) => d < 0)) evidence.verdict = "worse";
            }
          }
          ind.pairedEvidence = evidence;
          report.paired_evidence = evidence;
          writeJsonAtomic(fullJson, report);
        }
      }
    }
    db.add(ind);
    if (ind.valid) {
      log(
        `  [正式通过] ${ind.id} [${ind.agentName}]（${ind.algorithmName || ind.islandSlug}）: ${db.formatBriefMetrics(ind)}`,
      );
      if (cfg.recordToLedger) {
        db.recordToProblemLedger(ind, problemResultsDir);
      }
    } else {
      log(`  [正式失败] ${ind.id}: ${ind.error.slice(0, 160)}`);
    }
  }

  db.syncChampionFiles();
  db.writeMarkdownReport();
}

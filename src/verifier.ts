/**
 * 框架级客观算法验证引擎：
 * - 统一承担「合规策略检查 -> 编译隔离 -> 多种子单核运行 -> 调用问题纯评分器验解 -> 自报值一致性核验 -> 统计聚合与摘要渲染」；
 * - 问题目录本身只需提供纯粹的 `score.ts`（给定一个解，核验约束并计算主目标及附加统计量），不再编写任何运行与编排样板。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { IslandDB } from "./archive.ts";
import { checkCandidatePolicy, SELF_TEST_SEEDS } from "./problem.ts";
import { compileRustSolver, runRustSolverSeed, type SolverMeta } from "./rust-runner.ts";
import { SOLUTION_FILENAME, scoreSolutionFile } from "./solution.ts";
import { computeSolutionFileDistance, type SolutionPool } from "./solution-pool.ts";
import { appendTrial, type TrialRecord, withSolverCores } from "./trials.ts";
import type { EvalReport, Individual, ProblemConfig } from "./types.ts";
import {
  budgetLevelToSecs,
  ensureDir,
  formatBudgetLevel,
  formatMetricValue,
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
  referenceObjective?: number;
  mateId?: string;
  kind?: string;
  log?: (message: string) => void;
}

export interface TelemetryDiagnostic {
  solveElapsedSecs: number;
  iterations: number;
  itersPerSec: number;
  movesEvaluated: number;
  movesPerSec: number;
  movesPerIter: number;
  telemetryWarning?: string;
  lastImprovementSecs: number;
  stagnantFraction: number;
  trajectorySample: Array<[number, number]>;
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

  const seedScores = (report.seed_scores ?? {}) as Record<string, number>;
  const seedList = Object.entries(seedScores)
    .map(([s, v]) => `${s}:${v}`)
    .join(", ");

  const metrics = report.metrics ?? {};
  const primaryDisp = problem.objective.displayMetrics.find((d) => d.metric === problem.objective.metric);
  const primaryLabel = primaryDisp?.label ?? problem.objective.metric;
  const meanVal = formatMetricValue(metrics.mean_objective, "g");
  const bestVal = formatMetricValue(metrics.best_objective, "g");
  const worstVal = formatMetricValue(metrics.worst_objective, "g");
  const spreadVal = formatMetricValue(metrics.seed_spread, "g");

  const budgetLabel =
    typeof report.budget_level === "number" && Number.isFinite(report.budget_level)
      ? formatBudgetLevel(report.budget_level)
      : `${report.time_budget_secs}s`;
  const lines = [
    `=== ${problem.title} 官方客观验证摘要 ===`,
    `预算: ${budgetLabel} | 线程: ${report.threads} | 编译: ${report.compile_secs}s | 分种子: [${seedList}]`,
    `${primaryLabel}: 均值=${meanVal} | 最优=${bestVal} | 最差=${worstVal} | 极差=${spreadVal}`,
  ];

  // 展示其余自定义附加指标（排除已展示的均值/最优/最差/极差与遥测项）
  const skipSet = new Set<string>([
    problem.objective.metric,
    "mean_objective",
    "best_objective",
    "worst_objective",
    "seed_spread",
    "moves_per_sec",
    "stagnant_fraction",
    "code_lines",
  ]);
  const extraPairs: string[] = [];
  for (const dm of problem.objective.displayMetrics) {
    if (skipSet.has(dm.metric)) continue;
    if (metrics[dm.metric] !== undefined) {
      extraPairs.push(`${dm.label}=${formatMetricValue(metrics[dm.metric], dm.fmt)}`);
      skipSet.add(dm.metric);
    }
  }
  const bestRun = report.best_run_diagnostics as Record<string, unknown> | undefined;
  const bestMetrics = (bestRun?.metrics ?? {}) as Record<string, number>;
  for (const [k, v] of Object.entries(bestMetrics)) {
    if (skipSet.has(k) || !Number.isFinite(v)) continue;
    extraPairs.push(`${k}=${v}`);
  }
  if (extraPairs.length > 0) {
    lines.push(`附加统计（最优种子）: ${extraPairs.join(" | ")}`);
  }

  const tel = bestRun?.telemetry as
    | {
        moves_per_sec?: number;
        moves_evaluated?: number;
        iters_per_sec?: number;
        moves_per_iter?: number;
        telemetry_warning?: string;
        solve_elapsed_secs?: number;
        last_improvement_secs?: number;
        stagnant_fraction?: number;
      }
    | undefined;
  if (tel) {
    const nsPerMove = tel.moves_per_sec && tel.moves_per_sec > 0 ? Math.round(1e9 / tel.moves_per_sec) : 0;
    const iterPart =
      tel.iters_per_sec && tel.iters_per_sec > 0
        ? ` | 外层迭代=${Math.round(tel.iters_per_sec).toLocaleString("en-US")} iters/s (moves/iter=${tel.moves_per_iter ?? 0}x)`
        : "";
    lines.push(
      `求解遥测（最优种子）: ${Math.round(tel.moves_per_sec ?? 0).toLocaleString("en-US")} moves/s${nsPerMove > 0 ? ` (~${nsPerMove}ns/步)` : ""}${iterPart} (${(tel.moves_evaluated ?? 0).toLocaleString("en-US")} 步 / ${tel.solve_elapsed_secs ?? 0}s) | 末次改进=${tel.last_improvement_secs ?? 0}s（停滞率=${((tel.stagnant_fraction ?? 0) * 100).toFixed(1)}%）`,
    );
    if (tel.telemetry_warning || report.telemetry_warning) {
      lines.push(`⚠️ 遥测口径提醒: ${tel.telemetry_warning ?? report.telemetry_warning}`);
    }
  }

  if (typeof report.warm_start_objective === "number" && Number.isFinite(report.warm_start_objective)) {
    const base = report.warm_base_objective;
    const delta = report.warm_delta;
    const deltaStr =
      typeof delta === "number" && Number.isFinite(delta)
        ? `相对起点 Δ=${delta >= 0 ? "+" : ""}${delta}`
        : "";
    const dist = report.warm_distance;
    let distStr = "";
    if (typeof dist === "number" && Number.isFinite(dist)) {
      const pct = (dist * 100).toFixed(1);
      const stateTag =
        delta !== undefined && delta < 0 ? "破壁改进" : dist <= 0.0001 ? "原地冻结/未改动" : "等值漂移";
      distStr = `，结构位移=${pct}% [${stateTag}]`;
    }
    lines.push(
      `热启动验证${typeof base === "number" ? `（起点=${base}）` : ""}: 目标=${report.warm_start_objective}${deltaStr || distStr ? `（${deltaStr}${distStr}）` : ""}`,
    );
  } else if (report.warm_supported === false) {
    lines.push("热启动验证: 未兼容 --init 热启动协议");
  }

  if (typeof report.warm_mid_objective === "number" && Number.isFinite(report.warm_mid_objective)) {
    const mBase = report.warm_mid_base_objective;
    const mDelta = report.warm_mid_delta;
    const mDeltaStr =
      typeof mDelta === "number" && Number.isFinite(mDelta)
        ? `相对起点 Δ=${mDelta >= 0 ? "+" : ""}${mDelta}`
        : "";
    const mDist = report.warm_mid_distance;
    const mDistStr =
      typeof mDist === "number" && Number.isFinite(mDist) ? `，结构位移=${(mDist * 100).toFixed(1)}%` : "";
    lines.push(
      `次精英热启动验证${typeof mBase === "number" ? `（起点=${mBase}）` : ""}: 目标=${report.warm_mid_objective}${mDeltaStr || mDistStr ? `（${mDeltaStr}${mDistStr}）` : ""}`,
    );
  }

  if (report.level_scores && Object.keys(report.level_scores).length >= 2) {
    const entries = Object.entries(report.level_scores)
      .map(([k, v]) => ({ key: k, lv: Number(k.replace(/^R/, "")), val: v }))
      .sort((a, b) => a.lv - b.lv);
    const chain = entries
      .map((e) => `${Number.isFinite(e.lv) ? formatBudgetLevel(e.lv) : e.key}=${e.val}`)
      .join(" → ");
    const gain = report.scaling_gain_2x;
    const gainStr =
      typeof gain === "number" && Number.isFinite(gain)
        ? `（顶层 2x 缩放增益=${gain >= 0 ? "+" : ""}${gain}）`
        : "";
    lines.push(`多时长实测缩放: ${chain}${gainStr}`);
  }

  return lines.join("\n");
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
  warmEvalBaseObjective?: number | null;
  /** solution 模式可选：再并行加跑一个次精英层热启动种子，在全局最优饱和时提供有梯度的深水精修信号 */
  warmEvalMidInitId?: string | null;
  warmEvalMidInitPath?: string | null;
  warmEvalMidBaseObjective?: number | null;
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
  const { problem, candidatePath, timeBudgetLevel, saveArtifactTo, collectAllArtifactsDir } = opts;
  const timeBudget = budgetLevelToSecs(timeBudgetLevel);
  const extraLevels = Array.from(
    new Set((opts.extraBudgetLevels ?? []).filter((lv) => Number.isFinite(lv) && lv !== timeBudgetLevel)),
  ).sort((a, b) => a - b);
  const threads = opts.threads ?? 1;
  const seeds = opts.seeds.length > 0 ? opts.seeds : [101];
  const resolvedCandidate = path.resolve(candidatePath);
  const resolvedInit = opts.initSolutionPath ? path.resolve(opts.initSolutionPath) : undefined;
  const resolvedWarmEvalInit =
    !resolvedInit && opts.warmEvalInitPath && fs.existsSync(opts.warmEvalInitPath)
      ? path.resolve(opts.warmEvalInitPath)
      : undefined;
  const resolvedWarmEvalMidInit =
    !resolvedInit && opts.warmEvalMidInitPath && fs.existsSync(opts.warmEvalMidInitPath)
      ? path.resolve(opts.warmEvalMidInitPath)
      : undefined;
  const totalTasks =
    seeds.length + extraLevels.length + (resolvedWarmEvalInit ? 1 : 0) + (resolvedWarmEvalMidInit ? 1 : 0);
  const seedConcurrency = Math.max(1, Math.min(totalTasks, opts.seedConcurrency ?? 1));

  if (opts.checkPolicy !== false) {
    const policyErr = checkCandidatePolicy(resolvedCandidate, opts.frameworkHardLineLimit, {
      allowMultithread: opts.allowMultithread,
    });
    if (policyErr !== null) {
      const rep: EvalReport = { valid: false, stage: "policy", error: policyErr };
      rep.summary = formatVerificationSummary(problem, rep);
      return rep;
    }
  }

  const { dataDir } = problem;
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `evolve_verify_${problem.name}_`));
  try {
    const compiled = await compileRustSolver({
      candidatePath: resolvedCandidate,
      workDir,
      binaryName: "solver",
      signal: opts.signal,
    });
    if (!compiled.ok || !compiled.binPath) {
      const rep: EvalReport = {
        valid: false,
        stage: "compile",
        compile_secs: roundTo(compiled.compileSecs, 3),
        error: compiled.message,
      };
      rep.summary = formatVerificationSummary(problem, rep);
      return rep;
    }

    interface SeedEvalRecord {
      valid: true;
      seed: number;
      primary_metric: number;
      wall_secs: number;
      metrics: Record<string, number>;
      telemetry?: {
        solve_elapsed_secs: number;
        iterations: number;
        iters_per_sec: number;
        moves_evaluated: number;
        moves_per_sec: number;
        moves_per_iter: number;
        telemetry_warning?: string;
        last_improvement_secs: number;
        stagnant_fraction: number;
        trajectory_sample: Array<[number, number]>;
      };
      _artifact_path: string;
    }

    type SeedOutcome =
      | { ok: true; record: SeedEvalRecord }
      | { ok: false; stage: string; error: string; wallSecs?: number };

    const seedSem = opts.sharedSeedSem ?? new Semaphore(seedConcurrency);
    const binPath = compiled.binPath;

    const evaluateSeed = async (
      seed: number,
      warmInit?: string,
      matePath?: string,
      poolDir?: string,
      budgetSecsOverride?: number,
    ): Promise<SeedOutcome> => {
      const effectiveBudget = budgetSecsOverride ?? timeBudget;
      const run = await runRustSolverSeed({
        binPath,
        dataDir,
        timeBudget: effectiveBudget,
        seed,
        threads,
        workDir: fs.mkdtempSync(path.join(workDir, "seed_")),
        initSolutionPath: warmInit,
        initMatePath: matePath,
        initDirPath: poolDir,
        signal: opts.signal,
      });
      if (!run.ok) {
        return { ok: false, stage: "run", wallSecs: run.wallSecs, error: run.error ?? "求解器运行失败" };
      }

      const scored = await scoreSolutionFile(problem, run.outputPath);
      if (!scored.valid) {
        return {
          ok: false,
          stage: "validate",
          wallSecs: run.wallSecs,
          error: scored.error ?? "解未通过官方约束核验",
        };
      }
      if (scored.objective === undefined || !Number.isFinite(scored.objective)) {
        return {
          ok: false,
          stage: "validate",
          wallSecs: run.wallSecs,
          error: "问题评分器未返回有效的数值目标 objective。",
        };
      }

      const reported = run.meta?.reported_objective;
      if (typeof reported === "number" && Number.isFinite(reported) && reported !== scored.objective) {
        return {
          ok: false,
          stage: "verify",
          wallSecs: run.wallSecs,
          error: `自报值与独立验算不一致：求解器报告 ${reported}，官方验算为 ${scored.objective}。`,
        };
      }

      const normalizedMeta: SolverMeta | undefined = run.meta
        ? {
            ...run.meta,
            elapsed_secs:
              typeof run.meta.elapsed_secs === "number" && run.meta.elapsed_secs > 0
                ? run.meta.elapsed_secs
                : run.wallSecs,
          }
        : undefined;
      const tel = summarizeTelemetry(normalizedMeta);
      return {
        ok: true,
        record: {
          valid: true,
          seed,
          primary_metric: scored.objective,
          wall_secs: roundTo(run.wallSecs, 4),
          metrics: { ...(scored.metrics ?? {}) },
          telemetry: tel
            ? {
                solve_elapsed_secs: tel.solveElapsedSecs,
                iterations: tel.iterations,
                iters_per_sec: tel.itersPerSec,
                moves_evaluated: tel.movesEvaluated,
                moves_per_sec: tel.movesPerSec,
                moves_per_iter: tel.movesPerIter,
                telemetry_warning: tel.telemetryWarning,
                last_improvement_secs: tel.lastImprovementSecs,
                stagnant_fraction: tel.stagnantFraction,
                trajectory_sample: tel.trajectorySample,
              }
            : undefined,
          _artifact_path: run.outputPath,
        },
      };
    };

    // 许可证跨工厂进程共享。每次独立验算后立即入池，其他种子失败也保留这次结果。
    const runOneSeed = async (
      ...args: [...Parameters<typeof evaluateSeed>, trialKind?: string]
    ): Promise<SeedOutcome> => {
      const [seed, initPath, mate, poolDir, budget = timeBudget, tag] = args;
      const exp = opts.experiment;
      const capacity = opts.coreBudget ?? exp;
      const execute = async () => {
        const referenceObjective = exp?.pool?.bestObjective ?? exp?.referenceObjective;
        const outcome = await evaluateSeed(seed, initPath, mate, poolDir, budget);
        if (!exp) return outcome;
        const parentId =
          (initPath && (tag === "warm_mid" ? opts.warmEvalMidInitId : opts.warmEvalInitId)) || undefined;
        const parentObjective = initPath
          ? tag === "warm_mid"
            ? opts.warmEvalMidBaseObjective
            : opts.warmEvalBaseObjective
          : undefined;
        const record: TrialRecord = {
          source: "official",
          algorithmId: exp.algorithmId,
          kind: exp.kind ?? tag ?? (initPath ? "elite" : "calibration"),
          mode: initPath ? "warm" : "cold",
          seed,
          budgetSecs: budget,
          threads,
          parentId,
          parentObjective: parentObjective ?? undefined,
          referenceObjective: referenceObjective ?? undefined,
          mateId: mate ? exp.mateId : undefined,
          wallSecs: outcome.ok ? outcome.record.wall_secs : (outcome.wallSecs ?? 0),
          objective: outcome.ok ? outcome.record.primary_metric : null,
          status: outcome.ok
            ? "valid"
            : opts.signal?.aborted
              ? "cancelled"
              : outcome.stage === "run"
                ? "failed"
                : "invalid",
        };
        if (outcome.ok && exp.pool) {
          const r = outcome.record;
          const admitted = exp.pool.admit({
            solutionPath: r._artifact_path,
            objective: r.primary_metric,
            metrics: r.metrics,
            sourceAlgorithmId: exp.algorithmId,
            sourceAlgorithmName: exp.algorithmName,
            sourceMode: initPath ? "warm" : "eval",
            parentSolutionId: parentId,
            seed,
            elapsedWallSecs: exp.startedAtMs ? (Date.now() - exp.startedAtMs) / 1000 : 0,
          });
          record.admitted = admitted.admitted;
          record.newBest = admitted.isNewBest;
          if (admitted.isNewBest)
            exp.log?.(
              `  ★ 官方验算新纪录 ${admitted.previousBestObjective ?? "—"} → ${r.primary_metric}（${exp.algorithmId}，种子 ${seed}）`,
            );
        }
        appendTrial(exp.runDir, record);
        return outcome;
      };
      try {
        return capacity
          ? await withSolverCores(capacity.runDir, capacity.cores, "official", execute, {
              threads,
              signal: opts.signal,
            })
          : await execute();
      } catch (err) {
        if (!opts.signal?.aborted) throw err;
        return { ok: false, stage: "run", error: "已到达求解截止时间" };
      }
    };

    // 检查源码是否声明 --init-mate / --init-dir（仅对支持的算法传入，避免非目标参数导致 CLI 报错）
    const candSrcText = fs.existsSync(resolvedCandidate) ? fs.readFileSync(resolvedCandidate, "utf-8") : "";
    const warmMateArg =
      resolvedWarmEvalInit && opts.warmEvalMatePath && candSrcText.includes("--init-mate")
        ? path.resolve(opts.warmEvalMatePath)
        : undefined;
    const warmPoolDirArg =
      resolvedWarmEvalInit && opts.warmEvalPoolDir && candSrcText.includes("--init-dir")
        ? path.resolve(opts.warmEvalPoolDir)
        : undefined;
    const warmEvalSeed = opts.warmEvalSeed ?? 303;
    const warmEvalMidSeed = opts.warmEvalMidSeed ?? 404;

    const coldPromises = seeds.map((seed) => seedSem.withPermit(() => runOneSeed(seed, resolvedInit)));
    const extraLevelPromises = extraLevels.map((lv) =>
      seedSem.withPermit(async () => {
        const out = await runOneSeed(
          seeds[0],
          resolvedInit,
          undefined,
          undefined,
          budgetLevelToSecs(lv),
          `L${String(lv).replace("-", "m").replace(".", "_")}`,
        );
        return { level: lv, outcome: out };
      }),
    );
    const warmPromise: Promise<SeedOutcome | null> = resolvedWarmEvalInit
      ? seedSem.withPermit(() => runOneSeed(warmEvalSeed, resolvedWarmEvalInit, warmMateArg, warmPoolDirArg))
      : Promise.resolve(null);
    // 次精英热启验证严禁传入含更优解的 --init-dir / --init-mate，并采用低一挡位（R_eval-1=30s）与对照冷启凑满 1 核 60s，杜绝 16 核排队翻倍耗时
    const warmMidBudgetSecs =
      extraLevels.length > 0 ? budgetLevelToSecs(Math.max(timeBudgetLevel - 1, -3)) : timeBudget;
    const warmMidPromise: Promise<SeedOutcome | null> = resolvedWarmEvalMidInit
      ? seedSem.withPermit(() =>
          runOneSeed(
            warmEvalMidSeed,
            resolvedWarmEvalMidInit,
            undefined,
            undefined,
            warmMidBudgetSecs,
            "warm_mid",
          ),
        )
      : Promise.resolve(null);

    const [outcomes, extraLevelResults, warmOutcome, warmMidOutcome] = await Promise.all([
      Promise.all(coldPromises),
      Promise.all(extraLevelPromises),
      warmPromise,
      warmMidPromise,
    ]);

    const firstFail = outcomes.find((o): o is Extract<SeedOutcome, { ok: false }> => !o.ok);
    if (firstFail) {
      const rep: EvalReport = {
        valid: false,
        stage: firstFail.stage,
        compile_secs: roundTo(compiled.compileSecs, 3),
        error: firstFail.error,
      };
      rep.summary = formatVerificationSummary(problem, rep);
      return rep;
    }

    const runs: SeedEvalRecord[] = outcomes.map((o) => (o as Extract<SeedOutcome, { ok: true }>).record);
    const seedScores: Record<string, number> = {};
    for (const r of runs) {
      seedScores[String(r.seed)] = r.primary_metric;
    }

    const bestRun = runs.reduce((a, b) => (b.primary_metric < a.primary_metric ? b : a));
    const worstRun = runs.reduce((a, b) => (a.primary_metric < b.primary_metric ? b : a));

    if (saveArtifactTo && fs.existsSync(bestRun._artifact_path)) {
      fs.mkdirSync(path.dirname(saveArtifactTo), { recursive: true });
      fs.copyFileSync(bestRun._artifact_path, saveArtifactTo);
    }

    const collectedArtifacts: NonNullable<EvalReport["collected_artifacts"]> = [];
    if (collectAllArtifactsDir) {
      fs.mkdirSync(collectAllArtifactsDir, { recursive: true });
      for (const r of runs) {
        if (!fs.existsSync(r._artifact_path)) continue;
        const dest = path.join(
          collectAllArtifactsDir,
          `seed_${r.seed}_${resolvedInit ? "warm" : "cold"}.json`,
        );
        fs.copyFileSync(r._artifact_path, dest);
        collectedArtifacts.push({
          seed: r.seed,
          objective: r.primary_metric,
          path: dest,
          warmStart: Boolean(resolvedInit),
          metrics: r.metrics,
        });
      }
      if (warmOutcome?.ok && fs.existsSync(warmOutcome.record._artifact_path)) {
        const wr = warmOutcome.record;
        const dest = path.join(collectAllArtifactsDir, `seed_${wr.seed}_warm_eval.json`);
        fs.copyFileSync(wr._artifact_path, dest);
        collectedArtifacts.push({
          seed: wr.seed,
          objective: wr.primary_metric,
          path: dest,
          warmStart: true,
          parentSolutionId: opts.warmEvalInitId ?? undefined,
          metrics: wr.metrics,
        });
      }
      if (warmMidOutcome?.ok && fs.existsSync(warmMidOutcome.record._artifact_path)) {
        const wmr = warmMidOutcome.record;
        const dest = path.join(collectAllArtifactsDir, `seed_${wmr.seed}_warm_mid_eval.json`);
        fs.copyFileSync(wmr._artifact_path, dest);
        collectedArtifacts.push({
          seed: wmr.seed,
          objective: wmr.primary_metric,
          path: dest,
          warmStart: true,
          parentSolutionId: opts.warmEvalMidInitId ?? undefined,
          metrics: wmr.metrics,
        });
      }
      for (const el of extraLevelResults) {
        if (el.outcome.ok && fs.existsSync(el.outcome.record._artifact_path)) {
          const er = el.outcome.record;
          const tag = `L${String(el.level).replace("-", "m").replace(".", "_")}`;
          const dest = path.join(collectAllArtifactsDir, `seed_${er.seed}_${tag}.json`);
          fs.copyFileSync(er._artifact_path, dest);
          collectedArtifacts.push({
            seed: er.seed,
            objective: er.primary_metric,
            path: dest,
            warmStart: Boolean(resolvedInit),
            metrics: er.metrics,
          });
        }
      }
    }

    // 汇总多时长对数级别配对得分（统一采用 seeds[0] 同种子对照）与顶层 2x 缩放增益
    const levelScores: Record<string, number> = {};
    const primarySeedRun = runs.find((r) => r.seed === seeds[0]) ?? runs[0];
    const levelKey = (lv: number) => `R${Number.isInteger(lv) ? lv : lv.toFixed(1)}`;
    const validLevelPoints: Array<{ lv: number; val: number }> = [];
    for (const el of extraLevelResults) {
      if (el.outcome.ok) {
        levelScores[levelKey(el.level)] = el.outcome.record.primary_metric;
        validLevelPoints.push({ lv: el.level, val: el.outcome.record.primary_metric });
      }
    }
    if (validLevelPoints.length > 0 && primarySeedRun) {
      levelScores[levelKey(timeBudgetLevel)] = primarySeedRun.primary_metric;
      validLevelPoints.push({ lv: timeBudgetLevel, val: primarySeedRun.primary_metric });
      validLevelPoints.sort((a, b) => a.lv - b.lv);
    }
    let scalingGain2x: number | undefined;
    if (validLevelPoints.length >= 2) {
      const prevPt = validLevelPoints[validLevelPoints.length - 2];
      const topPt = validLevelPoints[validLevelPoints.length - 1];
      const lvDiff = topPt.lv - prevPt.lv;
      if (lvDiff > 0) {
        // 统一折算为每 2 倍时长（+1 级）的定向净增益：正值代表翻倍预算带来改进
        const rawGain = prevPt.val - topPt.val;
        scalingGain2x = rawGain / lvDiff;
      }
    }

    let warmSupported: boolean | undefined;
    let warmStartObjective: number | undefined = resolvedInit ? bestRun.primary_metric : undefined;
    let warmBaseObjective: number | undefined;
    let warmDelta: number | undefined;
    let warmDistance: number | undefined;
    let warmMidBaseObjective: number | undefined;
    let warmMidObjective: number | undefined;
    let warmMidDelta: number | undefined;
    let warmMidDistance: number | undefined;
    if (resolvedWarmEvalInit) {
      if (warmOutcome?.ok) {
        warmSupported = true;
        warmStartObjective = warmOutcome.record.primary_metric;
        if (typeof opts.warmEvalBaseObjective === "number" && Number.isFinite(opts.warmEvalBaseObjective)) {
          warmBaseObjective = opts.warmEvalBaseObjective;
          warmDelta = warmStartObjective - warmBaseObjective;
        }
        const d = computeSolutionFileDistance(resolvedWarmEvalInit, warmOutcome.record._artifact_path);
        if (d !== null) warmDistance = d;
      } else {
        warmSupported = false;
      }
    } else if (resolvedInit) {
      const d = computeSolutionFileDistance(resolvedInit, bestRun._artifact_path);
      if (d !== null) warmDistance = d;
    }
    if (resolvedWarmEvalMidInit && warmMidOutcome?.ok) {
      warmMidObjective = warmMidOutcome.record.primary_metric;
      if (
        typeof opts.warmEvalMidBaseObjective === "number" &&
        Number.isFinite(opts.warmEvalMidBaseObjective)
      ) {
        warmMidBaseObjective = opts.warmEvalMidBaseObjective;
        warmMidDelta = warmMidObjective - warmMidBaseObjective;
      }
      const dm = computeSolutionFileDistance(resolvedWarmEvalMidInit, warmMidOutcome.record._artifact_path);
      if (dm !== null) warmMidDistance = dm;
    }

    const cleanRuns: Array<Record<string, unknown>> = runs.map(({ _artifact_path: _omit, ...rest }) => ({
      ...rest.metrics,
      ...rest,
    }));
    const bestRunClean = cleanRuns.find((r) => r.seed === bestRun.seed) ?? cleanRuns[0];

    const mean = (arr: number[]) => arr.reduce((a, b) => a + b, 0) / arr.length;
    const objectives = runs.map((r) => r.primary_metric);
    const movesPs = runs.map((r) => r.telemetry?.moves_per_sec ?? 0);
    const itersPs = runs.map((r) => r.telemetry?.iters_per_sec ?? 0);

    const meanObjective = mean(objectives);
    const bestObjective = bestRun.primary_metric;
    const worstObjective = worstRun.primary_metric;
    const seedSpread = Math.max(...objectives) - Math.min(...objectives);
    const meanMovesPerSec = roundTo(mean(movesPs), 1);
    const meanItersPerSec = roundTo(mean(itersPs), 1);
    const telemetryWarning = runs.find((r) => r.telemetry?.telemetry_warning)?.telemetry?.telemetry_warning;

    const metrics: Record<string, number> = {
      ...bestRun.metrics,
      mean_objective: meanObjective,
      best_objective: bestObjective,
      worst_objective: worstObjective,
      seed_spread: seedSpread,
      moves_per_sec: meanMovesPerSec,
      ...(meanItersPerSec > 0 ? { iters_per_sec: meanItersPerSec } : {}),
      ...(bestRun.telemetry?.moves_per_iter ? { moves_per_iter: bestRun.telemetry.moves_per_iter } : {}),
      stagnant_fraction: bestRun.telemetry?.stagnant_fraction ?? 0,
      ...(warmStartObjective !== undefined ? { warm_objective: warmStartObjective } : {}),
      ...(warmDelta !== undefined ? { warm_delta: warmDelta } : {}),
      ...(warmDistance !== undefined ? { warm_distance: warmDistance } : {}),
      ...(warmMidObjective !== undefined ? { warm_mid_objective: warmMidObjective } : {}),
      ...(warmMidDelta !== undefined ? { warm_mid_delta: warmMidDelta } : {}),
      ...(warmMidDistance !== undefined ? { warm_mid_distance: warmMidDistance } : {}),
      ...(scalingGain2x !== undefined ? { scaling_gain_2x: scalingGain2x } : {}),
    };

    const report: EvalReport = {
      valid: true,
      problem: problem.name,
      candidate: resolvedCandidate,
      budget_level: timeBudgetLevel,
      time_budget_secs: timeBudget,
      level_scores: Object.keys(levelScores).length >= 2 ? levelScores : undefined,
      scaling_gain_2x: scalingGain2x,
      threads,
      seeds,
      seed_scores: seedScores,
      warm_base_objective: warmBaseObjective,
      warm_start_objective: warmStartObjective,
      warm_delta: warmDelta,
      warm_distance: warmDistance,
      warm_mid_base_objective: warmMidBaseObjective,
      warm_mid_objective: warmMidObjective,
      warm_mid_delta: warmMidDelta,
      warm_mid_distance: warmMidDistance,
      warm_supported: warmSupported,
      telemetry_warning: telemetryWarning,
      collected_artifacts: collectedArtifacts.length > 0 ? collectedArtifacts : undefined,
      compile_secs: roundTo(compiled.compileSecs, 3),
      compile_warnings: compiled.message,
      mean_objective: meanObjective,
      best_objective: bestObjective,
      worst_objective: worstObjective,
      seed_spread: seedSpread,
      mean_moves_per_sec: meanMovesPerSec,
      metrics,
      best_run_diagnostics: bestRunClean,
      runs: cleanRuns,
    };
    report.summary = formatVerificationSummary(problem, report);
    return report;
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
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
  warmEvalBaseObjective?: number | null;
  warmEvalMidInitId?: string | null;
  warmEvalMidInitPath?: string | null;
  warmEvalMidBaseObjective?: number | null;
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
      warmEvalBaseObjective: opts.warmEvalBaseObjective,
      warmEvalMidInitId: opts.warmEvalMidInitId,
      warmEvalMidInitPath: opts.warmEvalMidInitPath,
      warmEvalMidBaseObjective: opts.warmEvalMidBaseObjective,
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
    champion?: { id: string; filePath: string; objective: number };
    mid?: { id: string; filePath: string; objective: number };
    mate?: { id: string; filePath: string; objective: number };
    donors: Array<{ id: string; filePath: string }>;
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
    referenceObjective: cohort.champion?.objective,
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
        warmEvalInitId: cohort.champion?.id ?? null,
        warmEvalInitPath: cohort.champion?.filePath ?? null,
        warmEvalBaseObjective: cohort.champion?.objective ?? null,
        warmEvalMidInitId: cohort.mid?.id ?? null,
        warmEvalMidInitPath: cohort.mid?.filePath ?? null,
        warmEvalMidBaseObjective: cohort.mid?.objective ?? null,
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
        const gains = shared.map((k) => parent.seedScores[k] - ind.seedScores[k]);
        const close =
          gains.length > 0 &&
          Math.abs(gains.reduce((a, b) => a + b, 0) / gains.length) <= cfg.improvementEpsilon;
        const mixed = gains.some((v) => v > 0) && gains.some((v) => v <= 0);
        const mode = db.specs.find((spec) => spec.idx === ind.islandIdx)?.mode;
        const warm =
          cohort.champion && (mode === "breaker" || mode === "refine") ? cohort.champion : undefined;
        if (close || mixed) {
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
                  warmEvalBaseObjective: warm?.objective,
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
            const ds = evidence.pairs.map((p) => p.parent - p.candidate);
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

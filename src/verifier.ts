/**
 * 框架级客观算法验证引擎：
 * - 统一承担「合规策略检查 -> 编译隔离 -> 多种子单核运行 -> 调用问题纯评分器验解 -> 自报值一致性核验 -> 统计聚合与摘要渲染」；
 * - 问题目录本身只需提供纯粹的 `score.ts`（给定一个解，核验约束并计算主目标及附加统计量），不再编写任何运行与编排样板。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { summarizeTelemetry } from "./ime-diagnostics.ts";
import { checkCandidatePolicy, isObjectiveBetter } from "./problem.ts";
import { compileRustSolver, runRustSolverSeed, type SolverMeta } from "./rust-runner.ts";
import { computeSolutionFileDistance } from "./solution-pool.ts";
import type { EvalReport, ProblemConfig, ProblemScorerModule, SolutionScoreResult } from "./types.ts";
import { formatMetricValue, Semaphore } from "./utils.ts";

function roundTo(val: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(val * f) / f;
}

const scorerCache = new Map<string, ProblemScorerModule>();

/** 动态加载问题目录的纯评分模块（如 `problems/<name>/score.ts`） */
export async function loadProblemScorer(problem: ProblemConfig): Promise<ProblemScorerModule> {
  if (!problem.scorer) {
    throw new Error(`问题 '${problem.name}' 未配置 scorer 评分模块。`);
  }
  const modulePath = path.resolve(problem.scorer.modulePath);
  const cached = scorerCache.get(modulePath);
  if (cached) return cached;

  if (!fs.existsSync(modulePath)) {
    throw new Error(`找不到问题评分模块：${modulePath}`);
  }

  const raw = (await import(pathToFileURL(modulePath).href)) as Record<string, unknown>;
  const candidate = (
    raw.default && typeof raw.default === "object" ? raw.default : raw
  ) as Partial<ProblemScorerModule>;

  if (typeof candidate.evaluateSolution !== "function") {
    throw new Error(`评分模块 ${modulePath} 必须导出 evaluateSolution(solutionPath, data) 函数。`);
  }

  const mod: ProblemScorerModule = {
    loadData: typeof candidate.loadData === "function" ? candidate.loadData : undefined,
    evaluateSolution: candidate.evaluateSolution,
  };
  scorerCache.set(modulePath, mod);
  return mod;
}

/** 仅对单个已存在的解文件执行官方客观评分（供 `cli score` 与人工验解使用） */
export async function scoreSolutionFile(
  problem: ProblemConfig,
  solutionPath: string,
): Promise<SolutionScoreResult> {
  if (!problem.scorer) {
    throw new Error(`问题 '${problem.name}' 未配置 scorer 评分模块，无法单独评分。`);
  }
  const scorer = await loadProblemScorer(problem);
  const data = scorer.loadData ? await scorer.loadData(problem.scorer.dataDir) : undefined;
  return await scorer.evaluateSolution(path.resolve(solutionPath), data);
}

/** 抽取求解器在可选 meta.json 中自报的主目标值（优先 reported_objective，其次问题配置字段） */
function extractReportedObjective(meta?: SolverMeta, fieldName?: string): number | undefined {
  if (!meta) return undefined;
  if (meta.reported_objective !== undefined) {
    const v = Number(meta.reported_objective);
    if (Number.isFinite(v)) return v;
  }
  if (fieldName && meta[fieldName] !== undefined) {
    const v = Number(meta[fieldName]);
    if (Number.isFinite(v)) return v;
  }
  return undefined;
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
  const meanVal = formatMetricValue(metrics.mean_objective, primaryDisp?.fmt ?? ".3f");
  const bestVal = formatMetricValue(metrics.best_objective, ".3f").replace(/\.000$/, "");
  const worstVal = formatMetricValue(metrics.worst_objective, ".3f").replace(/\.000$/, "");
  const spreadVal = formatMetricValue(metrics.seed_spread, ".3f").replace(/\.000$/, "");

  const lines = [
    `=== ${problem.title} 官方客观验证摘要 ===`,
    `预算: ${report.time_budget_secs}s | 线程: ${report.threads} | 编译: ${report.compile_secs}s | 分种子: [${seedList}]`,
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
  if (problem.objective.metric.startsWith("mean_")) {
    const stem = problem.objective.metric.slice(5);
    skipSet.add(`best_${stem}`);
    skipSet.add(`worst_${stem}`);
  }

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

  return lines.join("\n");
}

/**
 * 框架级统一验证入口：编译候选算法、按多种子运行（支持可选并行、热启动与同步附加热启动评测）、调用问题纯评分器独立验算并汇总报告。
 */
export async function verifyCandidate(opts: {
  problem: ProblemConfig;
  candidatePath: string;
  timeBudget: number;
  seeds: number[];
  threads?: number;
  seedConcurrency?: number;
  initSolutionPath?: string | null;
  /** solution 模式可选：在冷启动多种子之外，并行加跑一个以当前全局最优解为起点的热启动种子以实测破壁能力 */
  warmEvalInitPath?: string | null;
  warmEvalBaseObjective?: number | null;
  warmEvalMatePath?: string | null;
  warmEvalPoolDir?: string | null;
  warmEvalSeed?: number;
  saveArtifactTo?: string | null;
  collectAllArtifactsDir?: string | null;
  checkPolicy?: boolean;
  allowMultithread?: boolean;
  frameworkHardLineLimit?: number;
  signal?: AbortSignal;
}): Promise<EvalReport> {
  const { problem, candidatePath, timeBudget, saveArtifactTo, collectAllArtifactsDir } = opts;
  const threads = opts.threads ?? 1;
  const seeds = opts.seeds.length > 0 ? opts.seeds : [101];
  const resolvedCandidate = path.resolve(candidatePath);
  const resolvedInit = opts.initSolutionPath ? path.resolve(opts.initSolutionPath) : undefined;
  const resolvedWarmEvalInit =
    !resolvedInit && opts.warmEvalInitPath && fs.existsSync(opts.warmEvalInitPath)
      ? path.resolve(opts.warmEvalInitPath)
      : undefined;
  const totalTasks = seeds.length + (resolvedWarmEvalInit ? 1 : 0);
  const seedConcurrency = Math.max(1, Math.min(totalTasks, opts.seedConcurrency ?? 1));

  if (opts.checkPolicy !== false) {
    const policyErr = checkCandidatePolicy(problem, resolvedCandidate, opts.frameworkHardLineLimit, {
      allowMultithread: opts.allowMultithread,
    });
    if (policyErr !== null) {
      const rep: EvalReport = { valid: false, stage: "policy", error: policyErr };
      rep.summary = formatVerificationSummary(problem, rep);
      return rep;
    }
  }

  if (!problem.solver) {
    const rep: EvalReport = {
      valid: false,
      stage: "config",
      error: `问题 '${problem.name}' 未配置 solver 运行参数。`,
    };
    rep.summary = formatVerificationSummary(problem, rep);
    return rep;
  }
  if (!problem.scorer) {
    const rep: EvalReport = {
      valid: false,
      stage: "config",
      error: `问题 '${problem.name}' 未配置 scorer 评分模块。`,
    };
    rep.summary = formatVerificationSummary(problem, rep);
    return rep;
  }

  const solver = problem.solver;
  const scorer = await loadProblemScorer(problem);
  const data = scorer.loadData ? await scorer.loadData(problem.scorer.dataDir) : undefined;

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `evolve_verify_${problem.name}_`));
  try {
    if (solver.kind !== "rust") {
      const rep: EvalReport = {
        valid: false,
        stage: "config",
        error: `暂不支持的求解器运行类型：${String(solver.kind)}`,
      };
      rep.summary = formatVerificationSummary(problem, rep);
      return rep;
    }

    const compiled = await compileRustSolver({
      candidatePath: resolvedCandidate,
      workDir,
      binaryName: solver.binaryName,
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

    type SeedOutcome = { ok: true; record: SeedEvalRecord } | { ok: false; stage: string; error: string };

    const seedSem = new Semaphore(seedConcurrency);
    const binPath = compiled.binPath;

    const runOneSeed = async (
      seed: number,
      warmInit?: string,
      matePath?: string,
      poolDir?: string,
    ): Promise<SeedOutcome> => {
      const run = await runRustSolverSeed({
        binPath,
        dataDir: solver.dataDir,
        timeBudget,
        seed,
        threads,
        workDir,
        outputFilename: warmInit ? `solution_warm_seed_${seed}.txt` : `solution_seed_${seed}.txt`,
        initSolutionPath: warmInit,
        initMatePath: matePath,
        initDirPath: poolDir,
        extraArgs: solver.extraArgs,
        signal: opts.signal,
      });
      if (!run.ok) {
        return { ok: false, stage: "run", error: run.error ?? "求解器运行失败" };
      }

      const scored = await scorer.evaluateSolution(run.outputPath, data);
      if (!scored.valid) {
        return { ok: false, stage: "validate", error: scored.error ?? "解未通过官方约束核验" };
      }
      if (scored.objective === undefined || !Number.isFinite(scored.objective)) {
        return { ok: false, stage: "validate", error: "问题评分器未返回有效的数值目标 objective。" };
      }

      const reported = extractReportedObjective(run.meta, solver.reportedObjectiveField);
      if (reported !== undefined && Math.abs(reported - scored.objective) > solver.reportedTolerance) {
        return {
          ok: false,
          stage: "verify",
          error: `自报值与独立验算不一致：求解器报告 ${reported}，官方验算为 ${scored.objective}（允许容差 ${solver.reportedTolerance}）。`,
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

    const coldPromises = seeds.map((seed) => seedSem.withPermit(() => runOneSeed(seed, resolvedInit)));
    const warmPromise: Promise<SeedOutcome | null> = resolvedWarmEvalInit
      ? seedSem.withPermit(() => runOneSeed(warmEvalSeed, resolvedWarmEvalInit, warmMateArg, warmPoolDirArg))
      : Promise.resolve(null);

    const [outcomes, warmOutcome] = await Promise.all([Promise.all(coldPromises), warmPromise]);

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

    const dir = problem.objective.direction;
    const bestRun = runs.reduce((a, b) =>
      isObjectiveBetter(dir, b.primary_metric, a.primary_metric) ? b : a,
    );
    const worstRun = runs.reduce((a, b) =>
      isObjectiveBetter(dir, a.primary_metric, b.primary_metric) ? b : a,
    );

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
          `seed_${r.seed}_${resolvedInit ? "warm" : "cold"}.txt`,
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
        const dest = path.join(collectAllArtifactsDir, `seed_${wr.seed}_warm_eval.txt`);
        fs.copyFileSync(wr._artifact_path, dest);
        collectedArtifacts.push({
          seed: wr.seed,
          objective: wr.primary_metric,
          path: dest,
          warmStart: true,
          metrics: wr.metrics,
        });
      }
    }

    let warmSupported: boolean | undefined;
    let warmStartObjective: number | undefined = resolvedInit ? bestRun.primary_metric : undefined;
    let warmBaseObjective: number | undefined;
    let warmDelta: number | undefined;
    let warmDistance: number | undefined;
    if (resolvedWarmEvalInit) {
      if (warmOutcome?.ok) {
        warmSupported = true;
        warmStartObjective = warmOutcome.record.primary_metric;
        if (typeof opts.warmEvalBaseObjective === "number" && Number.isFinite(opts.warmEvalBaseObjective)) {
          warmBaseObjective = opts.warmEvalBaseObjective;
          warmDelta = roundTo(warmStartObjective - warmBaseObjective, 3);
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

    const cleanRuns: Array<Record<string, unknown>> = runs.map(({ _artifact_path: _omit, ...rest }) => ({
      ...rest.metrics,
      ...rest,
    }));
    const bestRunClean = cleanRuns.find((r) => r.seed === bestRun.seed) ?? cleanRuns[0];

    const mean = (arr: number[]) => arr.reduce((a, b) => a + b, 0) / arr.length;
    const objectives = runs.map((r) => r.primary_metric);
    const movesPs = runs.map((r) => r.telemetry?.moves_per_sec ?? 0);
    const itersPs = runs.map((r) => r.telemetry?.iters_per_sec ?? 0);

    const meanObjective = roundTo(mean(objectives), 3);
    const bestObjective = bestRun.primary_metric;
    const worstObjective = worstRun.primary_metric;
    const seedSpread = roundTo(Math.max(...objectives) - Math.min(...objectives), 3);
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
    };

    // 按 problem.json 声明的主目标指标名写入对应聚合指标（若为 mean_<stem>，同步生成 best_<stem> / worst_<stem>）
    const primaryMetricName = problem.objective.metric;
    metrics[primaryMetricName] = meanObjective;
    const extraTopLevel: Record<string, unknown> = {};
    if (primaryMetricName.startsWith("mean_")) {
      const stem = primaryMetricName.slice(5);
      metrics[`best_${stem}`] = bestObjective;
      metrics[`worst_${stem}`] = worstObjective;
      extraTopLevel[primaryMetricName] = meanObjective;
      extraTopLevel[`best_${stem}`] = bestObjective;
      extraTopLevel[`worst_${stem}`] = worstObjective;
    } else {
      extraTopLevel[primaryMetricName] = meanObjective;
    }

    const report: EvalReport = {
      valid: true,
      problem: problem.name,
      candidate: resolvedCandidate,
      time_budget_secs: timeBudget,
      threads,
      seeds,
      seed_scores: seedScores,
      warm_base_objective: warmBaseObjective,
      warm_start_objective: warmStartObjective,
      warm_delta: warmDelta,
      warm_distance: warmDistance,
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
      ...extraTopLevel,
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

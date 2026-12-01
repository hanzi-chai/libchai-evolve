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
import type { EvalReport, ProblemConfig, ProblemScorerModule, SolutionScoreResult } from "./types.ts";
import { formatMetricValue } from "./utils.ts";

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
        solve_elapsed_secs?: number;
        last_improvement_secs?: number;
        stagnant_fraction?: number;
      }
    | undefined;
  if (tel) {
    lines.push(
      `求解遥测（最优种子）: ${Math.round(tel.moves_per_sec ?? 0).toLocaleString("en-US")} moves/s (${(tel.moves_evaluated ?? 0).toLocaleString("en-US")} 步 / ${tel.solve_elapsed_secs ?? 0}s) | 末次改进=${tel.last_improvement_secs ?? 0}s（停滞率=${((tel.stagnant_fraction ?? 0) * 100).toFixed(1)}%）`,
    );
  }

  return lines.join("\n");
}

/**
 * 框架级统一验证入口：编译候选算法、按多种子单核运行、调用问题纯评分器独立验算并汇总报告。
 */
export async function verifyCandidate(opts: {
  problem: ProblemConfig;
  candidatePath: string;
  timeBudget: number;
  seeds: number[];
  threads?: number;
  saveArtifactTo?: string | null;
  checkPolicy?: boolean;
  frameworkHardLineLimit?: number;
}): Promise<EvalReport> {
  const { problem, candidatePath, timeBudget, saveArtifactTo } = opts;
  const threads = opts.threads ?? 1;
  const seeds = opts.seeds.length > 0 ? opts.seeds : [101];
  const resolvedCandidate = path.resolve(candidatePath);

  if (opts.checkPolicy !== false) {
    const policyErr = checkCandidatePolicy(problem, resolvedCandidate, opts.frameworkHardLineLimit);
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
        moves_evaluated: number;
        moves_per_sec: number;
        last_improvement_secs: number;
        stagnant_fraction: number;
        trajectory_sample: Array<[number, number]>;
      };
      _artifact_path: string;
    }

    const runs: SeedEvalRecord[] = [];
    const seedScores: Record<string, number> = {};

    for (const seed of seeds) {
      const run = await runRustSolverSeed({
        binPath: compiled.binPath,
        dataDir: solver.dataDir,
        timeBudget,
        seed,
        threads,
        workDir,
        outputFilename: `solution_seed_${seed}.txt`,
        extraArgs: solver.extraArgs,
      });
      if (!run.ok) {
        const rep: EvalReport = {
          valid: false,
          stage: "run",
          compile_secs: roundTo(compiled.compileSecs, 3),
          error: run.error ?? "求解器运行失败",
        };
        rep.summary = formatVerificationSummary(problem, rep);
        return rep;
      }

      const scored = await scorer.evaluateSolution(run.outputPath, data);
      if (!scored.valid) {
        const rep: EvalReport = {
          valid: false,
          stage: "validate",
          compile_secs: roundTo(compiled.compileSecs, 3),
          error: scored.error ?? "解未通过官方约束核验",
        };
        rep.summary = formatVerificationSummary(problem, rep);
        return rep;
      }

      if (scored.objective === undefined || !Number.isFinite(scored.objective)) {
        const rep: EvalReport = {
          valid: false,
          stage: "validate",
          compile_secs: roundTo(compiled.compileSecs, 3),
          error: "问题评分器未返回有效的数值目标 objective。",
        };
        rep.summary = formatVerificationSummary(problem, rep);
        return rep;
      }

      const reported = extractReportedObjective(run.meta, solver.reportedObjectiveField);
      if (reported !== undefined && Math.abs(reported - scored.objective) > solver.reportedTolerance) {
        const rep: EvalReport = {
          valid: false,
          stage: "verify",
          compile_secs: roundTo(compiled.compileSecs, 3),
          error: `自报值与独立验算不一致：求解器报告 ${reported}，官方验算为 ${scored.objective}（允许容差 ${solver.reportedTolerance}）。`,
        };
        rep.summary = formatVerificationSummary(problem, rep);
        return rep;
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
      seedScores[String(seed)] = scored.objective;
      runs.push({
        valid: true,
        seed,
        primary_metric: scored.objective,
        wall_secs: roundTo(run.wallSecs, 4),
        metrics: { ...(scored.metrics ?? {}) },
        telemetry: tel
          ? {
              solve_elapsed_secs: tel.solveElapsedSecs,
              iterations: tel.iterations,
              moves_evaluated: tel.movesEvaluated,
              moves_per_sec: tel.movesPerSec,
              last_improvement_secs: tel.lastImprovementSecs,
              stagnant_fraction: tel.stagnantFraction,
              trajectory_sample: tel.trajectorySample,
            }
          : undefined,
        _artifact_path: run.outputPath,
      });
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

    const cleanRuns: Array<Record<string, unknown>> = runs.map(({ _artifact_path: _omit, ...rest }) => ({
      ...rest.metrics,
      ...rest,
    }));
    const bestRunClean = cleanRuns.find((r) => r.seed === bestRun.seed) ?? cleanRuns[0];

    const mean = (arr: number[]) => arr.reduce((a, b) => a + b, 0) / arr.length;
    const objectives = runs.map((r) => r.primary_metric);
    const movesPs = runs.map((r) => r.telemetry?.moves_per_sec ?? 0);

    const meanObjective = roundTo(mean(objectives), 3);
    const bestObjective = bestRun.primary_metric;
    const worstObjective = worstRun.primary_metric;
    const seedSpread = roundTo(Math.max(...objectives) - Math.min(...objectives), 3);
    const meanMovesPerSec = roundTo(mean(movesPs), 1);

    const metrics: Record<string, number> = {
      ...bestRun.metrics,
      mean_objective: meanObjective,
      best_objective: bestObjective,
      worst_objective: worstObjective,
      seed_spread: seedSpread,
      moves_per_sec: meanMovesPerSec,
      stagnant_fraction: bestRun.telemetry?.stagnant_fraction ?? 0,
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

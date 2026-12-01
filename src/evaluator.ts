/**
 * 方案无关的官方级联验证器 + Agent 自建诊断工具执行器（严格物理隔离）：
 * - 唯一裁判权归属框架级验证引擎 + 问题只读客观评分模块（score.ts），亦兼容自定义 verifier.command；
 * - 官方验证通过后，最佳努力运行 `run_dir/tools/diagnose.ts <artifact>` 收集补充解剖（失败绝不影响官方评分）。
 */

import fs from "node:fs";
import path from "node:path";
import type { IslandDB } from "./archive.ts";
import { checkCandidatePolicy, renderVerifierCommand } from "./problem.ts";
import type { SolutionPool } from "./solution-pool.ts";
import type { EvalReport, Individual, ProblemConfig } from "./types.ts";
import {
  ensureDir,
  RESULTS_DIR,
  readJsonIfExists,
  runSubprocess,
  Semaphore,
  writeJsonAtomic,
} from "./utils.ts";
import { verifyCandidate } from "./verifier.ts";

function parseSeedList(seeds: string): number[] {
  const parsed = seeds
    .split(",")
    .map((s) => Number(s.trim()))
    .filter(Number.isFinite);
  return parsed.length > 0 ? parsed : [101];
}

export async function runOfficialVerifier(opts: {
  problem: ProblemConfig;
  candidatePath: string;
  budget: number;
  seeds: string;
  jsonOut: string;
  artifactOut: string | null;
  collectAllArtifactsDir?: string | null;
  initSolutionPath?: string | null;
  warmEvalInitPath?: string | null;
  warmEvalBaseObjective?: number | null;
  warmEvalMatePath?: string | null;
  warmEvalPoolDir?: string | null;
  seedConcurrency?: number;
  allowMultithread?: boolean;
  frameworkHardLineLimit?: number;
  signal?: AbortSignal;
  sem: Semaphore;
}): Promise<{ report: EvalReport; summary: string }> {
  const {
    problem,
    candidatePath,
    budget,
    seeds,
    jsonOut,
    artifactOut,
    collectAllArtifactsDir,
    initSolutionPath,
    warmEvalInitPath,
    warmEvalBaseObjective,
    warmEvalMatePath,
    warmEvalPoolDir,
    seedConcurrency,
    allowMultithread,
    frameworkHardLineLimit,
    signal,
    sem,
  } = opts;

  const policyErr = checkCandidatePolicy(problem, candidatePath, frameworkHardLineLimit, {
    allowMultithread,
  });
  if (policyErr !== null) {
    const errReport: EvalReport = { valid: false, stage: "policy", error: policyErr };
    writeJsonAtomic(jsonOut, errReport);
    return { report: errReport, summary: `[验证失败 - policy]\n错误：${policyErr}` };
  }

  ensureDir(path.dirname(jsonOut));

  // 标准模式：由框架级验证引擎直接编译运行求解器并调用问题纯评分模块（完全异步非阻塞）
  const customCmd = renderVerifierCommand(problem, {
    candidate: candidatePath,
    budget,
    seeds,
    jsonOut,
    artifactOut,
  });

  if (!customCmd) {
    const report = await sem.withPermit(() =>
      verifyCandidate({
        problem,
        candidatePath,
        timeBudget: budget,
        seeds: parseSeedList(seeds),
        threads: 1,
        seedConcurrency,
        initSolutionPath,
        warmEvalInitPath,
        warmEvalBaseObjective,
        warmEvalMatePath,
        warmEvalPoolDir,
        saveArtifactTo: artifactOut,
        collectAllArtifactsDir,
        checkPolicy: false,
        allowMultithread,
        signal,
      }),
    );
    writeJsonAtomic(jsonOut, report);
    const summary = String(report.summary || report.error || "");
    return { report, summary };
  }

  // 自定义命令模式（兼容非标准求解器或外部验证脚本）
  const res = await sem.withPermit(() =>
    runSubprocess({
      cmd: customCmd,
      cwd: problem.problemDir,
    }),
  );

  let report: EvalReport;
  const parsed = readJsonIfExists<EvalReport>(jsonOut);
  if (parsed) {
    report = parsed;
  } else {
    report = {
      valid: false,
      stage: "subprocess",
      error: `验证器退出码 ${res.code} 且未写出 ${path.basename(jsonOut)}。stderr=${res.stderr.trim().slice(0, 400)}`,
    };
    writeJsonAtomic(jsonOut, report);
  }

  const summary = String(report.summary || res.stdout.trim() || report.error || "");
  return { report, summary };
}

/** 最佳努力运行 Agent 自建诊断脚本 `run_dir/tools/diagnose.ts <artifact>`，只做辅助剖析，绝不影响官方分数。 */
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

function shouldPruneStage1(
  problem: ProblemConfig,
  s1Val: number,
  baselineS1Val: number | null,
): { pruned: boolean; reason: string } {
  if (baselineS1Val === null) return { pruned: false, reason: "" };
  const ev = problem.verifier;
  if (problem.objective.direction === "minimize") {
    const cutoff = Math.max(baselineS1Val * ev.stage1PruneRatio, baselineS1Val + ev.stage1PruneAbsMargin);
    if (s1Val > cutoff) {
      return {
        pruned: true,
        reason: `${problem.objective.metric}=${s1Val.toFixed(2)} > 快筛阈值 ${cutoff.toFixed(2)}`,
      };
    }
  } else {
    const ratio = ev.stage1PruneRatio > 0 ? ev.stage1PruneRatio : 1.5;
    const cutoff = Math.min(baselineS1Val / ratio, baselineS1Val - ev.stage1PruneAbsMargin);
    if (s1Val < cutoff) {
      return {
        pruned: true,
        reason: `${problem.objective.metric}=${s1Val.toFixed(2)} < 快筛阈值 ${cutoff.toFixed(2)}`,
      };
    }
  }
  return { pruned: false, reason: "" };
}

export function loadBaselineStage1Value(db: IslandDB): number | null {
  const s1Path = path.join(db.runDir, "baseline", "eval_stage1.json");
  const raw = readJsonIfExists<EvalReport>(s1Path);
  if (!raw?.valid) return null;
  const metricName = db.problem.objective.metric;
  const v = raw.metrics?.[metricName] ?? raw[metricName];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

export async function evaluateBatchCascade(opts: {
  db: IslandDB;
  candidates: Individual[];
  baselineStage1Val: number | null;
  log: (msg: string) => void;
  pool?: SolutionPool;
  startedAtMs?: number;
  seedConcurrency?: number;
  signal?: AbortSignal;
}): Promise<void> {
  const { db, candidates, baselineStage1Val, log, pool, startedAtMs, seedConcurrency, signal } = opts;
  const problem = db.problem;
  const cfg = db.config;
  const useStage1 = cfg.evalStage1Budget > 0 && cfg.evalStage1Budget < cfg.evalFullBudget;
  const sem = new Semaphore(cfg.maxEvalConcurrency);
  const problemResultsDir = path.join(RESULTS_DIR, problem.name);
  const elapsedSecs = () => (startedAtMs ? Math.max(0, (Date.now() - startedAtMs) / 1000) : 0);

  let survivors: Individual[] = [];

  if (useStage1) {
    log(
      `级联 Stage 1 快筛（${cfg.evalStage1Budget}s, seeds=${problem.verifier.stage1Seeds}）检验 ${candidates.length} 个候选...`,
    );
    const s1Results = await Promise.all(
      candidates.map(async (ind) => {
        const cdir = path.dirname(ind.codePath);
        const s1Json = path.join(cdir, "eval_stage1.json");
        const { report, summary } = await runOfficialVerifier({
          problem,
          candidatePath: ind.codePath,
          budget: cfg.evalStage1Budget,
          seeds: problem.verifier.stage1Seeds,
          jsonOut: s1Json,
          artifactOut: null,
          seedConcurrency,
          allowMultithread: cfg.allowMultithread,
          frameworkHardLineLimit: cfg.codeLineHardLimit,
          signal,
          sem,
        });
        return { ind, report, summary, s1Json };
      }),
    );

    for (const { ind, report, summary, s1Json } of s1Results) {
      if (!report.valid) {
        ind.stage1Passed = false;
        db.populateFromEvalReport(ind, report, summary, s1Json, null);
        db.add(ind);
        log(`  [Stage1 失败] ${ind.id}: ${ind.error.slice(0, 140)}`);
        continue;
      }
      const mName = problem.objective.metric;
      const rawVal = report.metrics?.[mName] ?? report[mName];
      const s1Val = typeof rawVal === "number" ? rawVal : Number.NaN;
      const { pruned, reason } = Number.isFinite(s1Val)
        ? shouldPruneStage1(problem, s1Val, baselineStage1Val)
        : { pruned: false, reason: "" };

      if (pruned) {
        ind.stage1Passed = false;
        db.populateFromEvalReport(
          ind,
          { ...report, valid: false, error: `Stage 1 剪枝淘汰：${reason}` },
          summary,
          s1Json,
          null,
        );
        db.add(ind);
        log(`  [Stage1 淘汰] ${ind.id}: ${reason}`);
      } else {
        ind.stage1Passed = true;
        survivors.push(ind);
        log(`  [Stage1 通过] ${ind.id}: ${mName}=${Number.isFinite(s1Val) ? s1Val.toFixed(2) : "?"}`);
      }
    }
  } else {
    for (const c of candidates) c.stage1Passed = true;
    survivors = [...candidates];
  }

  if (survivors.length === 0) {
    log("本批无候选通过 Stage 1 快筛。");
    return;
  }

  log(
    `官方正式验证（budget=${cfg.evalFullBudget}s, seeds=${cfg.evalSeeds}, 并发=${cfg.maxEvalConcurrency}）评估 ${survivors.length} 个候选...`,
  );

  const fullResults = await Promise.all(
    survivors.map(async (ind) => {
      const cdir = path.dirname(ind.codePath);
      const fullJson = path.join(cdir, "eval_full.json");
      const artOut = problem.verifier.artifactFilename
        ? path.join(cdir, problem.verifier.artifactFilename)
        : null;
      const collectDir = pool ? path.join(cdir, "eval_artifacts") : null;
      const curChampion = cfg.goal === "solution" && pool ? pool.bestSolution() : null;
      const curMate = curChampion && pool ? pool.sampleDistinctMate(curChampion.id) : null;
      const { report, summary } = await runOfficialVerifier({
        problem,
        candidatePath: ind.codePath,
        budget: cfg.evalFullBudget,
        seeds: cfg.evalSeeds,
        jsonOut: fullJson,
        artifactOut: artOut,
        collectAllArtifactsDir: collectDir,
        warmEvalInitPath: curChampion?.filePath ?? null,
        warmEvalBaseObjective: curChampion?.objective ?? null,
        warmEvalMatePath: curMate?.filePath ?? null,
        warmEvalPoolDir: curChampion && pool ? pool.activePoolDir : null,
        seedConcurrency: curChampion ? Math.max(3, seedConcurrency ?? 1) : seedConcurrency,
        allowMultithread: cfg.allowMultithread,
        frameworkHardLineLimit: cfg.codeLineHardLimit,
        signal,
        sem,
      });

      // 将评测期间产出的全部有效解（含同步热启动解）实时吸收进解池
      if (pool && report.valid && Array.isArray(report.collected_artifacts)) {
        for (const art of report.collected_artifacts) {
          const adm = pool.admit({
            solutionPath: art.path,
            objective: art.objective,
            metrics: art.metrics ?? {},
            sourceAlgorithmId: ind.id,
            sourceAlgorithmName: ind.algorithmName || ind.islandSlug,
            sourceMode: art.warmStart ? "warm" : "eval",
            parentSolutionId: art.warmStart ? curChampion?.id : undefined,
            seed: art.seed,
            elapsedWallSecs: elapsedSecs(),
          });
          if (adm.isNewBest) {
            log(
              `  ★ [验证阶段刷新全局最优解!] ${adm.previousBestObjective ?? "-"} -> ${art.objective}（来源=${ind.id}, mode=${art.warmStart ? "warm" : "eval"}, seed=${art.seed}）`,
            );
          }
        }
      }

      const customDiag = report.valid ? await runCustomDiagnoseTool(db, artOut) : "";
      if (customDiag) {
        fs.writeFileSync(path.join(cdir, "custom_diagnose.txt"), `${customDiag}\n`, "utf-8");
      }
      return { ind, report, summary, fullJson, artOut, customDiag };
    }),
  );

  for (const { ind, report, summary, fullJson, artOut, customDiag } of fullResults) {
    db.populateFromEvalReport(ind, report, summary, fullJson, artOut, customDiag);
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

  db.syncChampionFiles(cfg.syncBestToTarget);
  db.writeMarkdownReport();
}

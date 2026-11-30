/** Problem-agnostic Cascade Evaluator (Stage 1 quick screen -> Full official eval). */

import fs from "node:fs";
import path from "node:path";
import type { IslandDB } from "./archive.ts";
import { checkCandidatePolicy, renderEvalCommand } from "./problem.ts";
import type { EvalReport, Individual, ProblemConfig } from "./types.ts";
import { RESULTS_DIR, Semaphore, ensureDir, readJsonIfExists, runSubprocess, writeJsonAtomic } from "./utils.ts";

export async function runProblemEvaluator(opts: {
  problem: ProblemConfig;
  candidatePath: string;
  budget: number;
  seeds: string;
  jsonOut: string;
  artifactOut: string | null;
  sem: Semaphore;
}): Promise<{ report: EvalReport; summary: string }> {
  const { problem, candidatePath, budget, seeds, jsonOut, artifactOut, sem } = opts;

  const policyErr = checkCandidatePolicy(problem, candidatePath);
  if (policyErr !== null) {
    const errReport: EvalReport = { valid: false, stage: "policy", error: policyErr };
    writeJsonAtomic(jsonOut, errReport);
    return { report: errReport, summary: `[INVALID - policy]\nError: ${policyErr}` };
  }

  const cmd = renderEvalCommand(problem, {
    candidate: candidatePath,
    budget,
    seeds,
    jsonOut,
    artifactOut,
  });
  ensureDir(path.dirname(jsonOut));

  const res = await sem.withPermit(() =>
    runSubprocess({
      cmd,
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
      error: `Evaluator exited ${res.code} without writing ${path.basename(jsonOut)}. stderr=${res.stderr.trim().slice(0, 400)}`,
    };
    writeJsonAtomic(jsonOut, report);
  }

  const summary = String(report.summary || res.stdout.trim() || report.error || "");
  return { report, summary };
}

function shouldPruneStage1(
  problem: ProblemConfig,
  s1Val: number,
  baselineS1Val: number | null,
): { pruned: boolean; reason: string } {
  if (baselineS1Val === null) return { pruned: false, reason: "" };
  const ev = problem.evaluator;
  if (problem.objective.direction === "minimize") {
    const cutoff = Math.max(
      baselineS1Val * ev.stage1PruneRatio,
      baselineS1Val + ev.stage1PruneAbsMargin,
    );
    if (s1Val > cutoff) {
      return {
        pruned: true,
        reason: `${problem.objective.metric}=${s1Val.toFixed(2)} > stage1 cutoff ${cutoff.toFixed(2)}`,
      };
    }
  } else {
    const ratio = ev.stage1PruneRatio > 0 ? ev.stage1PruneRatio : 1.5;
    const cutoff = Math.min(baselineS1Val / ratio, baselineS1Val - ev.stage1PruneAbsMargin);
    if (s1Val < cutoff) {
      return {
        pruned: true,
        reason: `${problem.objective.metric}=${s1Val.toFixed(2)} < stage1 cutoff ${cutoff.toFixed(2)}`,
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
}): Promise<void> {
  const { db, candidates, baselineStage1Val, log } = opts;
  const problem = db.problem;
  const cfg = db.config;
  const useStage1 = cfg.evalStage1Budget > 0 && cfg.evalStage1Budget < cfg.evalFullBudget;
  const sem = new Semaphore(cfg.maxEvalConcurrency);
  const problemResultsDir = path.join(RESULTS_DIR, problem.name);

  let survivors: Individual[] = [];

  if (useStage1) {
    log(
      `Cascade Stage 1 (${cfg.evalStage1Budget}s, seeds=${problem.evaluator.stage1Seeds}) screening ${candidates.length} candidate(s)...`,
    );
    const s1Results = await Promise.all(
      candidates.map(async (ind) => {
        const cdir = path.dirname(ind.codePath);
        const s1Json = path.join(cdir, "eval_stage1.json");
        const { report, summary } = await runProblemEvaluator({
          problem,
          candidatePath: ind.codePath,
          budget: cfg.evalStage1Budget,
          seeds: problem.evaluator.stage1Seeds,
          jsonOut: s1Json,
          artifactOut: null,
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
        log(`  [Stage1 FAIL] ${ind.id}: ${ind.error.slice(0, 140)}`);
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
          { ...report, valid: false, error: `Pruned at Stage 1: ${reason}` },
          summary,
          s1Json,
          null,
        );
        db.add(ind);
        log(`  [Stage1 PRUNED] ${ind.id}: ${reason}`);
      } else {
        ind.stage1Passed = true;
        survivors.push(ind);
        log(`  [Stage1 PASS] ${ind.id}: ${mName}=${Number.isFinite(s1Val) ? s1Val.toFixed(2) : "?"}`);
      }
    }
  } else {
    for (const c of candidates) c.stage1Passed = true;
    survivors = [...candidates];
  }

  if (survivors.length === 0) {
    log("No candidates survived Stage 1.");
    return;
  }

  log(
    `Official Full Eval (budget=${cfg.evalFullBudget}s, seeds=${cfg.evalSeeds}, concurrency=${cfg.maxEvalConcurrency}) on ${survivors.length} candidate(s)...`,
  );

  const fullResults = await Promise.all(
    survivors.map(async (ind) => {
      const cdir = path.dirname(ind.codePath);
      const fullJson = path.join(cdir, "eval_full.json");
      const artOut = problem.evaluator.artifactFilename
        ? path.join(cdir, problem.evaluator.artifactFilename)
        : null;
      const { report, summary } = await runProblemEvaluator({
        problem,
        candidatePath: ind.codePath,
        budget: cfg.evalFullBudget,
        seeds: cfg.evalSeeds,
        jsonOut: fullJson,
        artifactOut: artOut,
        sem,
      });
      return { ind, report, summary, fullJson, artOut };
    }),
  );

  for (const { ind, report, summary, fullJson, artOut } of fullResults) {
    db.populateFromEvalReport(ind, report, summary, fullJson, artOut);
    db.add(ind);
    if (ind.valid) {
      log(
        `  [OFFICIAL] ${ind.id} [${ind.agentName}] (${ind.algorithmName || ind.islandSlug}): ${db.formatBriefMetrics(ind)}`,
      );
      if (cfg.recordToLedger) {
        db.recordToProblemLedger(ind, problemResultsDir);
      }
    } else {
      log(`  [OFFICIAL FAIL] ${ind.id}: ${ind.error.slice(0, 160)}`);
    }
  }

  db.syncChampionFiles(cfg.syncBestToTarget);
  db.writeMarkdownReport();
}

#!/usr/bin/env node
/**
 * Immutable reference evaluator for `nile-3code` (你乐三码).
 *
 * Reuses the shared IME infrastructure (`src/rust-runner.ts` + `src/ime-diagnostics.ts`) and only
 * implements problem-specific data loading, solution-format validation, and entry encoding.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  analyzeCollisions,
  analyzeKeyLoad,
  summarizeTelemetry,
  type EncodedEntry,
} from "../../src/ime-diagnostics.ts";
import { compileRustSolver, runRustSolverSeed, type SolverMeta } from "../../src/rust-runner.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const PROBLEM_DIR = __dirname;
export const DATA_DIR = path.join(PROBLEM_DIR, "data");
export const SOLVER_SRC_DIR = path.join(PROBLEM_DIR, "solver", "src");
const VALID_KEYS = new Set("abcdefghijklmnopqrstuvwxyz".split(""));

interface Nile3CodeData {
  fixed: Map<string, string>;
  dynList: string[];
  dynSet: Set<string>;
  rows: Array<[string, string]>;
  dynDegree: Map<string, number>;
}

function roundTo(val: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(val * f) / f;
}

function loadNileData(dataDir = DATA_DIR): Nile3CodeData {
  const fixed = new Map<string, string>();
  for (const raw of fs.readFileSync(path.join(dataDir, "固定字根.txt"), "utf-8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const [r, k] = line.split("\t");
    if (!k || !VALID_KEYS.has(k)) throw new Error(`Invalid fixed key ${k} for ${r}`);
    fixed.set(r, k);
  }

  const dynList: string[] = [];
  const dynSet = new Set<string>();
  for (const raw of fs.readFileSync(path.join(dataDir, "动态字根.txt"), "utf-8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (dynSet.has(line)) throw new Error(`Duplicate dynamic root: ${line}`);
    dynList.push(line);
    dynSet.add(line);
  }

  const rows: Array<[string, string]> = [];
  const dynDegree = new Map<string, number>();
  for (const raw of fs.readFileSync(path.join(dataDir, "拆分表.txt"), "utf-8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const [ch, seq] = line.split("\t");
    rows.push([ch, seq]);
    for (const r of new Set(Array.from(seq))) {
      if (dynSet.has(r)) dynDegree.set(r, (dynDegree.get(r) ?? 0) + 1);
    }
  }

  return { fixed, dynList, dynSet, rows, dynDegree };
}

function parseAndValidateMapping(
  mappingPath: string,
  data: Nile3CodeData,
): { ok: boolean; dynMap: Map<string, string>; error: string } {
  const dynMap = new Map<string, string>();
  if (!fs.existsSync(mappingPath)) {
    return { ok: false, dynMap, error: `Mapping file not found: ${mappingPath}` };
  }
  const lines = fs.readFileSync(mappingPath, "utf-8").split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    const parts = line.split("\t");
    if (parts.length !== 2) {
      return { ok: false, dynMap, error: `Line ${i + 1}: expected '<root>\\t<key>'` };
    }
    const [root, key] = parts;
    if (!data.dynSet.has(root)) {
      return { ok: false, dynMap, error: `Line ${i + 1}: unknown or fixed root ${JSON.stringify(root)}` };
    }
    if (dynMap.has(root)) {
      return { ok: false, dynMap, error: `Line ${i + 1}: duplicate dynamic root ${JSON.stringify(root)}` };
    }
    if (!VALID_KEYS.has(key)) {
      return { ok: false, dynMap, error: `Line ${i + 1}: invalid key ${JSON.stringify(key)}` };
    }
    dynMap.set(root, key);
  }
  const missing = data.dynList.filter((r) => !dynMap.has(r));
  if (missing.length > 0) {
    return { ok: false, dynMap, error: `Missing ${missing.length} dynamic roots (e.g. ${missing.slice(0, 5).join(", ")})` };
  }
  return { ok: true, dynMap, error: "" };
}

function scoreMapping(dynMap: Map<string, string>, data: Nile3CodeData, meta?: SolverMeta) {
  const fullMap = new Map<string, string>(data.fixed);
  for (const [r, k] of dynMap.entries()) fullMap.set(r, k);

  const encoded: EncodedEntry[] = data.rows.map(([ch, seq]) => {
    const roots = Array.from(seq);
    return {
      text: ch,
      code: roots.map((r) => fullMap.get(r)!).join(""),
      rawSeqKey: seq,
      mutableElements: roots.filter((r) => data.dynSet.has(r)),
    };
  });

  const coll = analyzeCollisions({
    entries: encoded,
    elementKeyMap: dynMap,
    elementDegree: data.dynDegree,
  });
  const keyLoad = analyzeKeyLoad(dynMap);
  const tel = summarizeTelemetry(meta);
  const len2 = coll.byLength[2];
  const len3 = coll.byLength[3];

  // 统计前 26 个最高频动态字根占据了多少个不同键位（理想情况接近 26/26）
  const top26Roots = [...data.dynList]
    .sort((a, b) => (data.dynDegree.get(b) ?? 0) - (data.dynDegree.get(a) ?? 0))
    .slice(0, 26);
  const top26DistinctKeys = new Set(top26Roots.map((r) => dynMap.get(r)!)).size;

  return {
    total_collisions: coll.totalCollisions,
    avoidable_collisions: coll.avoidableCollisions,
    unavoidable_lower_bound: coll.unavoidableLowerBound,
    len2_collisions: len2?.collisions ?? 0,
    len2_avoidable: len2?.avoidableCollisions ?? 0,
    len3_collisions: len3?.collisions ?? 0,
    len3_avoidable: len3?.avoidableCollisions ?? 0,
    unique_codes: coll.uniqueCodes,
    total_chars: coll.totalEntries,
    bucket_histogram: coll.bucketHistogram,
    hamming_diff_pairs: coll.hammingDiffDist,
    top26_distinct_keys: top26DistinctKeys,
    key_load: {
      min_dyn_per_key: keyLoad.minPerKey,
      max_dyn_per_key: keyLoad.maxPerKey,
      empty_keys: keyLoad.emptyKeys,
      std_dyn_per_key: keyLoad.stdPerKey,
    },
    top_avoidable_buckets: coll.topAvoidableBuckets.map((b) => ({
      code: b.code,
      count: b.count,
      avoidable: b.avoidable,
      examples: b.examples,
    })),
    top_colliding_roots: coll.topCollidingElements.map((e) => ({
      root: e.element,
      key: e.key ?? "",
      degree: e.degree,
      avoidable_hits: e.avoidableHits,
    })),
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
  };
}

function formatSummary(report: Record<string, any>): string {
  if (!report.valid) {
    return `[INVALID - ${report.stage ?? "unknown"}]\nError: ${report.error ?? "Unknown error"}\n`;
  }
  const best = report.best_run_diagnostics;
  const tel = best.telemetry;
  const lines = [
    "=== Nile 3-Code Evaluation Summary ===",
    `Budget: ${report.time_budget_secs}s | Threads: ${report.threads} | Seeds: [${(report.seeds as number[]).join(", ")}] | Compile: ${report.compile_secs}s`,
    `Collisions: mean=${report.mean_collisions} | best=${report.best_collisions} | worst=${report.worst_collisions} (avoidable best=${report.best_avoidable}, lower_bound=${report.unavoidable_lower_bound})`,
    `Breakdown (best run): len2=${best.len2_collisions} (avoidable=${best.len2_avoidable}) | len3=${best.len3_collisions} (avoidable=${best.len3_avoidable}) | buckets=${JSON.stringify(best.bucket_histogram)}`,
    `Residual anatomy (best run): 1-diff=${best.hamming_diff_pairs?.diff1 ?? 0}, 2-diff=${best.hamming_diff_pairs?.diff2 ?? 0}, 3+-diff=${best.hamming_diff_pairs?.diff3Plus ?? 0} | top26_hubs_distinct_keys=${best.top26_distinct_keys ?? 0}/26 | seed_spread=${report.seed_spread ?? 0}`,
    `Throughput: ${Math.round(tel?.moves_per_sec ?? 0).toLocaleString("en-US")} moves/s (${(tel?.moves_evaluated ?? 0).toLocaleString("en-US")} moves in ${tel?.solve_elapsed_secs ?? 0}s) | last_improve=${tel?.last_improvement_secs ?? 0}s (stagnant=${((tel?.stagnant_fraction ?? 0) * 100).toFixed(1)}%)`,
    `Key load (a-z): min=${best.key_load.min_dyn_per_key}, max=${best.key_load.max_dyn_per_key}, empty=${best.key_load.empty_keys}, std=${best.key_load.std_dyn_per_key}`,
    "Top avoidable collision buckets:",
    ...best.top_avoidable_buckets
      .slice(0, 6)
      .map((b: any) => `  code=${b.code} (n=${b.count}, avoidable=${b.avoidable}): ${b.examples.join(", ")}`),
    "Top colliding dynamic roots:",
    "  " +
      best.top_colliding_roots
        .slice(0, 8)
        .map((r: any) => `${r.root}@${r.key}(deg=${r.degree},hits=${r.avoidable_hits})`)
        .join(", "),
  ];
  return lines.join("\n");
}

function evaluateAlgorithm(opts: {
  algorithmRs: string;
  timeBudget: number;
  seeds: number[];
  threads: number;
  saveMappingTo?: string;
}): Record<string, any> {
  const data = loadNileData(DATA_DIR);
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "nile_eval_"));
  try {
    const compiled = compileRustSolver({
      fixedFiles: {
        "main.rs": path.join(SOLVER_SRC_DIR, "main.rs"),
        "io.rs": path.join(SOLVER_SRC_DIR, "io.rs"),
      },
      candidateFile: { srcPath: opts.algorithmRs, destName: "algorithm.rs" },
      workDir,
      binaryName: "nile_solver",
    });
    if (!compiled.ok || !compiled.binPath) {
      const rep = { valid: false, stage: "compile", compile_secs: roundTo(compiled.compileSecs, 3), error: compiled.message };
      return { ...rep, summary: formatSummary(rep) };
    }

    const runs: Array<Record<string, any>> = [];
    for (const seed of opts.seeds) {
      const run = runRustSolverSeed({
        binPath: compiled.binPath,
        dataDir: DATA_DIR,
        timeBudget: opts.timeBudget,
        seed,
        threads: opts.threads,
        workDir,
        outputFilename: `mapping_seed_${seed}.txt`,
      });
      if (!run.ok) {
        const rep = {
          valid: false,
          stage: "run",
          compile_secs: roundTo(compiled.compileSecs, 3),
          error: run.error,
        };
        return { ...rep, summary: formatSummary(rep) };
      }

      const parsed = parseAndValidateMapping(run.outputPath, data);
      if (!parsed.ok) {
        const rep = { valid: false, stage: "validate", error: parsed.error };
        return { ...rep, summary: formatSummary(rep) };
      }

      const diag = scoreMapping(parsed.dynMap, data, run.meta);
      if (
        run.meta.reported_collisions !== undefined &&
        Number(run.meta.reported_collisions) !== diag.total_collisions
      ) {
        const rep = {
          valid: false,
          stage: "verify",
          error: `Discrepancy: solver reported ${run.meta.reported_collisions}, verifier computed ${diag.total_collisions}.`,
        };
        return { ...rep, summary: formatSummary(rep) };
      }

      runs.push({
        ...diag,
        valid: true,
        seed,
        wall_secs: roundTo(run.wallSecs, 4),
        _mapping_path: run.outputPath,
      });
    }

    const bestRun = runs.reduce((a, b) => (b.total_collisions < a.total_collisions ? b : a));
    if (opts.saveMappingTo && fs.existsSync(bestRun._mapping_path)) {
      fs.mkdirSync(path.dirname(opts.saveMappingTo), { recursive: true });
      fs.copyFileSync(bestRun._mapping_path, opts.saveMappingTo);
    }
    for (const r of runs) delete r._mapping_path;

    const mean = (arr: number[]) => arr.reduce((a, b) => a + b, 0) / arr.length;
    const totals = runs.map((r) => r.total_collisions as number);
    const avoidables = runs.map((r) => r.avoidable_collisions as number);
    const movesPs = runs.map((r) => (r.telemetry?.moves_per_sec as number) ?? 0);

    const meanCollisions = roundTo(mean(totals), 3);
    const bestCollisions = Math.min(...totals);
    const worstCollisions = Math.max(...totals);
    const meanAvoidable = roundTo(mean(avoidables), 3);
    const bestAvoidable = Math.min(...avoidables);
    const meanMovesPerSec = roundTo(mean(movesPs), 1);

    const report: Record<string, any> = {
      valid: true,
      algorithm_rs: opts.algorithmRs,
      time_budget_secs: opts.timeBudget,
      threads: opts.threads,
      seeds: opts.seeds,
      compile_secs: roundTo(compiled.compileSecs, 3),
      compile_warnings: compiled.message,
      mean_collisions: meanCollisions,
      best_collisions: bestCollisions,
      worst_collisions: worstCollisions,
      seed_spread: worstCollisions - bestCollisions,
      mean_avoidable: meanAvoidable,
      best_avoidable: bestAvoidable,
      unavoidable_lower_bound: bestRun.unavoidable_lower_bound,
      mean_moves_per_sec: meanMovesPerSec,
      metrics: {
        mean_collisions: meanCollisions,
        best_collisions: bestCollisions,
        worst_collisions: worstCollisions,
        seed_spread: worstCollisions - bestCollisions,
        mean_avoidable: meanAvoidable,
        best_avoidable: bestAvoidable,
        len2_avoidable: bestRun.len2_avoidable,
        diff1_pairs: bestRun.hamming_diff_pairs?.diff1 ?? 0,
        diff2_pairs: bestRun.hamming_diff_pairs?.diff2 ?? 0,
        diff3_pairs: bestRun.hamming_diff_pairs?.diff3Plus ?? 0,
        top26_distinct_keys: bestRun.top26_distinct_keys ?? 0,
        moves_per_sec: meanMovesPerSec,
        stagnant_fraction: bestRun.telemetry?.stagnant_fraction ?? 0,
      },
      best_run_diagnostics: bestRun,
      runs,
    };
    report.summary = formatSummary(report);
    return report;
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

function main(): number {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      algorithm: { type: "string", default: path.join(SOLVER_SRC_DIR, "algorithm.rs") },
      "time-budget": { type: "string", default: "60" },
      seeds: { type: "string", default: "42" },
      threads: { type: "string", default: "1" },
      "json-out": { type: "string" },
      "save-mapping": { type: "string" },
      "verify-only": { type: "string" },
    },
  });

  if (values["verify-only"]) {
    const data = loadNileData(DATA_DIR);
    const parsed = parseAndValidateMapping(path.resolve(values["verify-only"]), data);
    if (!parsed.ok) {
      console.error(`INVALID MAPPING: ${parsed.error}`);
      return 1;
    }
    console.log(JSON.stringify(scoreMapping(parsed.dynMap, data), null, 2));
    return 0;
  }

  const seeds = (values.seeds || "42").split(",").map((s) => Number(s.trim())).filter(Number.isFinite);
  const report = evaluateAlgorithm({
    algorithmRs: path.resolve(values.algorithm!),
    timeBudget: Number(values["time-budget"]),
    seeds: seeds.length ? seeds : [42],
    threads: Number(values.threads),
    saveMappingTo: values["save-mapping"] ? path.resolve(values["save-mapping"]) : undefined,
  });

  if (values["json-out"]) {
    const outPath = path.resolve(values["json-out"]);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n", "utf-8");
  }
  console.log(report.summary || formatSummary(report));
  return report.valid ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  process.exit(main());
}

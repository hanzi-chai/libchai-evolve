#!/usr/bin/env node
/**
 * 你乐三码（nile-3code）纯净客观验证器（只验证硬约束与精确主目标，不内置任何领域诊断提示）。
 *
 * 复用 `src/rust-runner.ts` 完成临时目录隔离编译、严格单核执行与墙钟超时强杀；
 * 读取求解器输出的映射文件后，独立校验全部动态/固定字根约束并从头重算精确选重数。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { summarizeTelemetry } from "../../src/ime-diagnostics.ts";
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
    if (!k || !VALID_KEYS.has(k)) throw new Error(`固定字根键位非法：${r} -> ${k}`);
    fixed.set(r, k);
  }

  const dynList: string[] = [];
  const dynSet = new Set<string>();
  for (const raw of fs.readFileSync(path.join(dataDir, "动态字根.txt"), "utf-8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (dynSet.has(line)) throw new Error(`动态字根重复：${line}`);
    dynList.push(line);
    dynSet.add(line);
  }

  const rows: Array<[string, string]> = [];
  for (const raw of fs.readFileSync(path.join(dataDir, "拆分表.txt"), "utf-8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const [ch, seq] = line.split("\t");
    rows.push([ch, seq]);
  }

  return { fixed, dynList, dynSet, rows };
}

function parseAndValidateMapping(
  mappingPath: string,
  data: Nile3CodeData,
): { ok: boolean; dynMap: Map<string, string>; error: string } {
  const dynMap = new Map<string, string>();
  if (!fs.existsSync(mappingPath)) {
    return { ok: false, dynMap, error: `未找到输出映射文件：${mappingPath}` };
  }
  const lines = fs.readFileSync(mappingPath, "utf-8").split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    const parts = line.split("\t");
    if (parts.length !== 2) {
      return { ok: false, dynMap, error: `第 ${i + 1} 行格式错误：期望 '<字根>\\t<a-z>'` };
    }
    const [root, key] = parts;
    if (!data.dynSet.has(root)) {
      return { ok: false, dynMap, error: `第 ${i + 1} 行包含未知或固定字根：${JSON.stringify(root)}` };
    }
    if (dynMap.has(root)) {
      return { ok: false, dynMap, error: `第 ${i + 1} 行动态字根重复：${JSON.stringify(root)}` };
    }
    if (!VALID_KEYS.has(key)) {
      return { ok: false, dynMap, error: `第 ${i + 1} 行键位非法：${JSON.stringify(key)}` };
    }
    dynMap.set(root, key);
  }
  const missing = data.dynList.filter((r) => !dynMap.has(r));
  if (missing.length > 0) {
    return {
      ok: false,
      dynMap,
      error: `缺少 ${missing.length} 个动态字根（如：${missing.slice(0, 5).join(", ")}）`,
    };
  }
  return { ok: true, dynMap, error: "" };
}

function scoreMappingExact(dynMap: Map<string, string>, data: Nile3CodeData, meta?: SolverMeta) {
  const fullMap = new Map<string, string>(data.fixed);
  for (const [r, k] of dynMap.entries()) fullMap.set(r, k);

  const codeCounts = new Map<string, number>();
  let totalCollisions = 0;
  let len2Collisions = 0;
  let len3Collisions = 0;

  for (const [, seq] of data.rows) {
    const roots = Array.from(seq);
    const code = roots.map((r) => fullMap.get(r)!).join("");
    const prev = codeCounts.get(code) ?? 0;
    if (prev > 0) {
      totalCollisions += 1;
      if (roots.length === 2) len2Collisions += 1;
      else if (roots.length === 3) len3Collisions += 1;
    }
    codeCounts.set(code, prev + 1);
  }

  const tel = summarizeTelemetry(meta);
  return {
    total_collisions: totalCollisions,
    len2_collisions: len2Collisions,
    len3_collisions: len3Collisions,
    unique_codes: codeCounts.size,
    total_chars: data.rows.length,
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
    return `[验证失败 - ${report.stage ?? "unknown"}]\n错误：${report.error ?? "未知错误"}\n`;
  }
  const best = report.best_run_diagnostics;
  const tel = best.telemetry;
  const seedList = Object.entries((report.seed_scores ?? {}) as Record<string, number>)
    .map(([s, v]) => `${s}:${v}`)
    .join(", ");
  return [
    "=== 你乐三码（nile-3code）官方客观验证摘要 ===",
    `预算: ${report.time_budget_secs}s | 线程: ${report.threads} | 编译: ${report.compile_secs}s | 分种子: [${seedList}]`,
    `选重数: 均值=${report.mean_collisions} | 最优=${report.best_collisions} | 最差=${report.worst_collisions} | 极差=${report.seed_spread}`,
    `按码长拆分（最优种子）: 二码=${best.len2_collisions} | 三码=${best.len3_collisions} | 唯一编码数=${best.unique_codes}/${best.total_chars}`,
    `求解遥测（最优种子）: ${Math.round(tel?.moves_per_sec ?? 0).toLocaleString("en-US")} moves/s (${(tel?.moves_evaluated ?? 0).toLocaleString("en-US")} 步 / ${tel?.solve_elapsed_secs ?? 0}s) | 末次改进=${tel?.last_improvement_secs ?? 0}s（停滞率=${((tel?.stagnant_fraction ?? 0) * 100).toFixed(1)}%）`,
  ].join("\n");
}

function verifyAlgorithm(opts: {
  algorithmRs: string;
  timeBudget: number;
  seeds: number[];
  threads: number;
  saveMappingTo?: string;
}): Record<string, any> {
  const data = loadNileData(DATA_DIR);
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "nile_verify_"));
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
      const rep = {
        valid: false,
        stage: "compile",
        compile_secs: roundTo(compiled.compileSecs, 3),
        error: compiled.message,
      };
      return { ...rep, summary: formatSummary(rep) };
    }

    const runs: Array<Record<string, any>> = [];
    const seedScores: Record<string, number> = {};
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

      const scored = scoreMappingExact(parsed.dynMap, data, run.meta);
      if (
        run.meta.reported_collisions !== undefined &&
        Number(run.meta.reported_collisions) !== scored.total_collisions
      ) {
        const rep = {
          valid: false,
          stage: "verify",
          error: `自报值与独立验算不一致：求解器报告 ${run.meta.reported_collisions}，官方验算为 ${scored.total_collisions}。`,
        };
        return { ...rep, summary: formatSummary(rep) };
      }

      seedScores[String(seed)] = scored.total_collisions;
      runs.push({
        ...scored,
        valid: true,
        seed,
        primary_metric: scored.total_collisions,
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
    const movesPs = runs.map((r) => (r.telemetry?.moves_per_sec as number) ?? 0);

    const meanCollisions = roundTo(mean(totals), 3);
    const bestCollisions = Math.min(...totals);
    const worstCollisions = Math.max(...totals);
    const seedSpread = worstCollisions - bestCollisions;
    const meanMovesPerSec = roundTo(mean(movesPs), 1);

    const report: Record<string, any> = {
      valid: true,
      algorithm_rs: opts.algorithmRs,
      time_budget_secs: opts.timeBudget,
      threads: opts.threads,
      seeds: opts.seeds,
      seed_scores: seedScores,
      compile_secs: roundTo(compiled.compileSecs, 3),
      compile_warnings: compiled.message,
      mean_collisions: meanCollisions,
      best_collisions: bestCollisions,
      worst_collisions: worstCollisions,
      seed_spread: seedSpread,
      mean_moves_per_sec: meanMovesPerSec,
      metrics: {
        mean_collisions: meanCollisions,
        best_collisions: bestCollisions,
        worst_collisions: worstCollisions,
        seed_spread: seedSpread,
        len2_collisions: bestRun.len2_collisions,
        len3_collisions: bestRun.len3_collisions,
        unique_codes: bestRun.unique_codes,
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
      algorithm: { type: "string" },
      "time-budget": { type: "string", default: "60" },
      seeds: { type: "string", default: "101" },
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
      console.error(`映射非法：${parsed.error}`);
      return 1;
    }
    console.log(JSON.stringify(scoreMappingExact(parsed.dynMap, data), null, 2));
    return 0;
  }

  if (!values.algorithm) {
    console.error("缺少必填参数：--algorithm <algorithm.rs>");
    return 2;
  }

  const seeds = (values.seeds || "101")
    .split(",")
    .map((s) => Number(s.trim()))
    .filter(Number.isFinite);
  const report = verifyAlgorithm({
    algorithmRs: path.resolve(values.algorithm),
    timeBudget: Number(values["time-budget"]),
    seeds: seeds.length ? seeds : [101],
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

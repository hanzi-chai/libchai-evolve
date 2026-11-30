/**
 * Reusable Rust solver compiler & strict wall-clock single-core runner for IME optimization problems.
 *
 * Isolates every candidate build in an ephemeral temp directory using direct `rustc` invocation
 * (zero Cargo lock contention during parallel island evaluations) and enforces wall-clock budgets.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface SolverMeta {
  elapsed_secs?: number;
  iterations?: number;
  moves_evaluated?: number;
  reported_collisions?: number;
  reported_objective?: number;
  trajectory?: Array<[number, number]>;
  [key: string]: unknown;
}

export interface CompileResult {
  ok: boolean;
  binPath: string | null;
  compileSecs: number;
  message: string;
}

export interface SeedRunResult {
  ok: boolean;
  seed: number;
  wallSecs: number;
  outputPath: string;
  meta: SolverMeta;
  error?: string;
}

export function findRustc(): string {
  const whichRes = spawnSync("which", ["rustc"], { encoding: "utf-8" });
  const fromPath = whichRes.status === 0 ? whichRes.stdout.trim().split("\n")[0] : "";
  const home = os.homedir();
  const candidates = [
    fromPath,
    "/opt/homebrew/opt/rustup/bin/rustc",
    path.join(home, ".rustup", "toolchains", "stable-aarch64-apple-darwin", "bin", "rustc"),
    path.join(home, ".rustup", "toolchains", "stable-x86_64-apple-darwin", "bin", "rustc"),
    path.join(home, ".cargo", "bin", "rustc"),
  ].filter(Boolean);

  for (const cand of candidates) {
    if (!fs.existsSync(cand)) continue;
    const res = spawnSync(cand, ["--version"], { encoding: "utf-8", timeout: 5000 });
    if (res.status === 0) return cand;
  }
  throw new Error(
    "Could not find a working `rustc`. Ensure Rust toolchain is installed (e.g. /opt/homebrew/opt/rustup/bin/rustc).",
  );
}

/**
 * Compile a candidate Rust file alongside fixed harness source files (e.g. `main.rs`, `io.rs`)
 * inside `workDir` into an `-C opt-level=3 -C target-cpu=native` native binary.
 */
export function compileRustSolver(opts: {
  fixedFiles: Record<string, string>;
  candidateFile: { srcPath: string; destName: string };
  entryFile?: string;
  workDir: string;
  binaryName?: string;
  compileTimeoutMs?: number;
}): CompileResult {
  const rustc = findRustc();
  const srcDir = path.join(opts.workDir, "src");
  fs.mkdirSync(srcDir, { recursive: true });

  for (const [destName, srcPath] of Object.entries(opts.fixedFiles)) {
    fs.copyFileSync(srcPath, path.join(srcDir, destName));
  }
  fs.copyFileSync(opts.candidateFile.srcPath, path.join(srcDir, opts.candidateFile.destName));

  const binPath = path.join(opts.workDir, opts.binaryName ?? "ime_solver");
  const entryPath = path.join(srcDir, opts.entryFile ?? "main.rs");

  const t0 = performance.now();
  const proc = spawnSync(
    rustc,
    [
      "--edition=2021",
      "-C",
      "opt-level=3",
      "-C",
      "target-cpu=native",
      "-C",
      "codegen-units=1",
      "-C",
      "panic=abort",
      entryPath,
      "-o",
      binPath,
    ],
    { encoding: "utf-8", timeout: opts.compileTimeoutMs ?? 60_000 },
  );
  const compileSecs = (performance.now() - t0) / 1000;

  if (proc.error && (proc.error as NodeJS.ErrnoException).code === "ETIMEDOUT") {
    return { ok: false, binPath: null, compileSecs, message: "Compilation timed out (>60s)." };
  }
  if (proc.status !== 0) {
    return {
      ok: false,
      binPath: null,
      compileSecs,
      message: (proc.stderr || proc.stdout || String(proc.error || "Unknown compile failure")).trim(),
    };
  }
  return { ok: true, binPath, compileSecs, message: (proc.stderr || "").trim() };
}

/**
 * Execute a compiled solver binary for one RNG seed with strict wall-clock budget enforcement.
 */
export function runRustSolverSeed(opts: {
  binPath: string;
  dataDir: string;
  timeBudget: number;
  seed: number;
  threads?: number;
  workDir: string;
  outputFilename?: string;
  extraArgs?: string[];
}): SeedRunResult {
  const threads = opts.threads ?? 1;
  const outputPath = path.join(opts.workDir, opts.outputFilename ?? `solution_seed_${opts.seed}.txt`);
  const metaPath = path.join(opts.workDir, `meta_seed_${opts.seed}.json`);
  const hardTimeoutMs = Math.round((opts.timeBudget + 3.0) * 1000);

  const cliArgs = [
    "--data-dir",
    opts.dataDir,
    "--time-budget",
    opts.timeBudget.toFixed(3),
    "--seed",
    String(opts.seed),
    "--threads",
    String(threads),
    "--output",
    outputPath,
    "--meta",
    metaPath,
    ...(opts.extraArgs ?? []),
  ];

  const t0 = performance.now();
  const proc = spawnSync(opts.binPath, cliArgs, { encoding: "utf-8", timeout: hardTimeoutMs });
  const wallSecs = (performance.now() - t0) / 1000;

  if (proc.error && (proc.error as NodeJS.ErrnoException).code === "ETIMEDOUT") {
    return {
      ok: false,
      seed: opts.seed,
      wallSecs,
      outputPath,
      meta: {},
      error: `Hard timeout exceeded (${(opts.timeBudget + 3.0).toFixed(1)}s for budget ${opts.timeBudget.toFixed(1)}s).`,
    };
  }
  if (proc.status !== 0) {
    return {
      ok: false,
      seed: opts.seed,
      wallSecs,
      outputPath,
      meta: {},
      error: `Solver exited with code ${proc.status}: ${(proc.stderr || proc.stdout || "").trim()}`,
    };
  }

  let meta: SolverMeta = {};
  if (fs.existsSync(metaPath)) {
    try {
      meta = JSON.parse(fs.readFileSync(metaPath, "utf-8")) as SolverMeta;
    } catch {
      meta = {};
    }
  }

  const solveElapsed = Number(meta.elapsed_secs ?? wallSecs);
  if (solveElapsed > opts.timeBudget + 0.5 || wallSecs > opts.timeBudget + 2.5) {
    return {
      ok: false,
      seed: opts.seed,
      wallSecs,
      outputPath,
      meta,
      error: `Time budget violated: solve_elapsed=${solveElapsed.toFixed(3)}s, wall=${wallSecs.toFixed(3)}s > budget=${opts.timeBudget.toFixed(3)}s.`,
    };
  }

  return { ok: true, seed: opts.seed, wallSecs, outputPath, meta };
}

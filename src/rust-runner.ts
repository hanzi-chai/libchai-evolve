/**
 * 通用单文件 Rust 求解器编译器与严格单核墙钟执行器（异步非阻塞、零模板壳）：
 * - Cargo 缓存统一的 JSON 依赖，rustc 在各自的临时目录并行编译单文件候选；
 * - 统一执行外部墙钟计时与硬超时强杀，不依赖求解器自报耗时；`--meta` 遥测文件为可选。
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SOLUTION_FILENAME } from "./solution.ts";
import { runSubprocess } from "./utils.ts";

export interface SolverMeta {
  elapsed_secs?: number;
  iterations?: number;
  moves_evaluated?: number;
  reported_collisions?: number;
  reported_objectives?: Record<string, number>;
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
  /** 求解器可选写出的 meta.json 遥测内容（未写出或解析失败时为 undefined） */
  meta?: SolverMeta;
  error?: string;
}

let cachedRustcPath: string | null = null;

export function findRustc(): string {
  if (cachedRustcPath && fs.existsSync(cachedRustcPath)) {
    return cachedRustcPath;
  }
  const fromPath = Bun.which("rustc") ?? "";
  const home = os.homedir();
  const exeName = process.platform === "win32" ? "rustc.exe" : "rustc";
  const candidates = [
    fromPath,
    path.join(home, ".cargo", "bin", exeName),
    "/opt/homebrew/opt/rustup/bin/rustc",
    path.join(home, ".rustup", "toolchains", "stable-aarch64-apple-darwin", "bin", "rustc"),
    path.join(home, ".rustup", "toolchains", "stable-x86_64-apple-darwin", "bin", "rustc"),
  ].filter(Boolean);

  for (const cand of candidates) {
    if (!fs.existsSync(cand)) continue;
    const res = spawnSync(cand, ["--version"], { encoding: "utf-8", timeout: 5000 });
    if (res.status === 0) {
      cachedRustcPath = cand;
      return cand;
    }
  }
  throw new Error("未找到可用的 `rustc`。请确认已安装 Rust 工具链并将其加入 PATH。");
}

/**
 * 将单个完整候选 Rust 源文件复制到隔离临时目录，
 * 并以 `-C opt-level=3 -C target-cpu=native` 编译为原生可执行文件。
 */
export async function compileRustSolver(opts: {
  candidatePath: string;
  workDir: string;
  binaryName?: string;
  compileTimeoutSecs?: number;
  signal?: AbortSignal;
}): Promise<CompileResult> {
  const rustc = findRustc();
  const srcDir = path.join(opts.workDir, "src");
  fs.mkdirSync(srcDir, { recursive: true });

  const entryPath = path.join(srcDir, "solver.rs");
  fs.copyFileSync(opts.candidatePath, entryPath);

  const rawBinName = opts.binaryName ?? "ime_solver";
  const binName =
    process.platform === "win32" && !rawBinName.toLowerCase().endsWith(".exe")
      ? `${rawBinName}.exe`
      : rawBinName;
  const binPath = path.join(opts.workDir, binName);
  const compileTimeoutSecs = opts.compileTimeoutSecs ?? 60;

  const t0 = performance.now();
  const manifest = path.join(import.meta.dir, "solver-deps", "Cargo.toml");
  const targetDir = path.join(
    os.tmpdir(),
    `libchai-evolve-rust-${process.getuid?.() ?? os.userInfo().username}`,
  );
  const cargo = path.join(path.dirname(rustc), process.platform === "win32" ? "cargo.exe" : "cargo");
  const deps = await runSubprocess({
    cmd: [
      fs.existsSync(cargo) ? cargo : "cargo",
      "build",
      "--manifest-path",
      manifest,
      "--release",
      "--locked",
      "--jobs",
      "1",
      "--target-dir",
      targetDir,
      "--message-format=json-render-diagnostics",
    ],
    cwd: opts.workDir,
    env: { ...process.env, RUSTC: rustc },
    timeoutSecs: compileTimeoutSecs,
    signal: opts.signal,
  });
  const libs = new Map<string, string>();
  if (deps.code === 0) {
    for (const line of deps.stdout.trim().split("\n").filter(Boolean)) {
      const artifact = JSON.parse(line);
      if (artifact.reason !== "compiler-artifact" || !["serde", "serde_json"].includes(artifact.target.name))
        continue;
      const lib = artifact.filenames.find((file: string) => file.endsWith(".rlib"));
      if (lib) libs.set(artifact.target.name, lib);
    }
  }
  if (libs.size !== 2) {
    const message = deps.aborted ? "编译被取消" : deps.timedOut ? "预编译超时" : deps.stderr.trim();
    return {
      ok: false,
      binPath: null,
      compileSecs: (performance.now() - t0) / 1000,
      message: `准备 Rust JSON 依赖失败：${message}`,
    };
  }
  const libraryArgs = [...libs].flatMap(([name, file]) => [
    "--extern",
    `${name}=${file}`,
    "-L",
    `dependency=${path.dirname(file)}`,
  ]);
  const proc = await runSubprocess({
    cmd: [
      rustc,
      "--edition=2021",
      ...libraryArgs,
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
    cwd: opts.workDir,
    timeoutSecs: Math.max(0.01, compileTimeoutSecs - (performance.now() - t0) / 1000),
    signal: opts.signal,
  });
  const compileSecs = (performance.now() - t0) / 1000;

  if (proc.aborted) {
    return { ok: false, binPath: null, compileSecs, message: "编译因到达预算截止被取消。" };
  }
  if (proc.timedOut) {
    return { ok: false, binPath: null, compileSecs, message: `编译超时（>${compileTimeoutSecs}s）。` };
  }
  if (proc.code !== 0) {
    return {
      ok: false,
      binPath: null,
      compileSecs,
      message: (proc.stderr || proc.stdout || `编译失败（退出码 ${proc.code}）`).trim(),
    };
  }
  return { ok: true, binPath, compileSecs, message: proc.stderr.trim() };
}

/**
 * 按统一 CLI 协议以指定随机种子与外部墙钟预算运行已编译的求解器二进制。
 * 协议参数：--problem-dir <dir> --time-budget <sec> --seed <u64> --threads <N> --output <file> [--meta <json>] [--init <file>] [--init-mate <file>] [--init-dir <dir>]
 */
export async function runRustSolverSeed(opts: {
  binPath: string;
  problemDir: string;
  timeBudget: number;
  seed: number;
  threads?: number;
  workDir: string;
  initSolutionPath?: string;
  initMatePath?: string;
  initDirPath?: string;
  signal?: AbortSignal;
}): Promise<SeedRunResult> {
  const threads = opts.threads ?? 1;
  const outputPath = path.join(opts.workDir, SOLUTION_FILENAME);
  const metaPath = path.join(opts.workDir, `meta_seed_${opts.seed}.json`);
  const hardTimeoutSecs = opts.timeBudget + 3.0;

  const cliArgs = [
    "--problem-dir",
    opts.problemDir,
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
    ...(opts.initSolutionPath ? ["--init", opts.initSolutionPath] : []),
    ...(opts.initMatePath ? ["--init-mate", opts.initMatePath] : []),
    ...(opts.initDirPath ? ["--init-dir", opts.initDirPath] : []),
  ];

  const t0 = performance.now();
  const proc = await runSubprocess({
    cmd: [opts.binPath, ...cliArgs],
    cwd: opts.workDir,
    timeoutSecs: hardTimeoutSecs,
    signal: opts.signal,
  });
  const wallSecs = (performance.now() - t0) / 1000;

  if (proc.aborted) {
    return {
      ok: false,
      seed: opts.seed,
      wallSecs,
      outputPath,
      meta: {},
      error: "运行因到达全局墙钟预算截止而取消。",
    };
  }

  if (proc.timedOut) {
    return {
      ok: false,
      seed: opts.seed,
      wallSecs,
      outputPath,
      error: `超出硬超时限制（超过 ${hardTimeoutSecs.toFixed(1)}s，预算为 ${opts.timeBudget.toFixed(1)}s）。`,
    };
  }
  if (proc.code !== 0) {
    return {
      ok: false,
      seed: opts.seed,
      wallSecs,
      outputPath,
      error: `求解器异常退出（退出码 ${proc.code}）：${(proc.stderr || proc.stdout || "").trim()}`,
    };
  }

  // 以框架外部墙钟为唯一权威预算裁判（留出合理进程启停与文件读写余量）
  if (wallSecs > opts.timeBudget + 2.0) {
    return {
      ok: false,
      seed: opts.seed,
      wallSecs,
      outputPath,
      error: `违反时间预算：外部墙钟=${wallSecs.toFixed(3)}s > 预算上限=${(opts.timeBudget + 2.0).toFixed(3)}s（预算=${opts.timeBudget.toFixed(3)}s）。`,
    };
  }

  let meta: SolverMeta | undefined;
  if (fs.existsSync(metaPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(metaPath, "utf-8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        meta = parsed as SolverMeta;
      }
    } catch {
      meta = undefined;
    }
  }

  return { ok: true, seed: opts.seed, wallSecs, outputPath, meta };
}

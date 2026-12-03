/**
 * 通用底层工具集：
 * - 原子 JSON 读写、哈希、时长解析；
 * - 严格仿射不变的目标比较与进展归一化；
 * - PGID 进程组隔离执行与硬超时强杀（零僵尸子进程 + 线程数硬约束）。
 */

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ObjectiveDirection, ObjectiveSpec } from "./types.ts";

export function ensureDir(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true });
}

export function writeJsonAtomic(filePath: string, data: unknown): void {
  ensureDir(path.dirname(filePath));
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf-8");
  fs.renameSync(tmp, filePath);
}

export function readJsonIfExists<T>(filePath: string): T | null {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf-8")) as T;
  } catch {
    return null;
  }
}

export function sha256Text(text: string): string {
  return crypto.createHash("sha256").update(text).digest("hex");
}

export function sha256File(filePath: string): string {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

/** 对目录内全部源码文件计算稳定内容哈希（忽略构建缓存目录） */
export function hashDirectoryContents(dirPath: string): string {
  const ignore = new Set(["target", "node_modules", "__pycache__", ".git", ".venv"]);
  const files: string[] = [];
  const walk = (cur: string) => {
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      if (ignore.has(ent.name)) continue;
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) files.push(full);
    }
  };
  walk(dirPath);
  files.sort();
  const hash = crypto.createHash("sha256");
  for (const f of files) {
    hash.update(path.relative(dirPath, f));
    hash.update("\0");
    hash.update(fs.readFileSync(f));
    hash.update("\0");
  }
  return hash.digest("hex");
}

export function parseDurationSecs(input: string | number): number {
  if (typeof input === "number") {
    if (!Number.isFinite(input) || input <= 0) throw new Error(`非法时长：${input}`);
    return input;
  }
  const s = input.trim().toLowerCase();
  const m = s.match(/^(\d+(?:\.\d+)?)\s*(s|sec|secs|m|min|mins|h|hr|hrs|d|day|days)?$/);
  if (!m) throw new Error(`无法解析时长格式：${input}（示例：30s / 45m / 2h / 1d）`);
  const val = Number(m[1]);
  const unit = m[2] ?? "s";
  if (unit.startsWith("d")) return val * 86400;
  if (unit.startsWith("h")) return val * 3600;
  if (unit.startsWith("m")) return val * 60;
  return val;
}

export function formatDuration(secs: number): string {
  if (!Number.isFinite(secs) || secs < 0) return "0s";
  if (secs < 60) return `${secs.toFixed(secs < 10 ? 1 : 0)}s`;
  const total = Math.round(secs);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}h${String(m).padStart(2, "0")}m${String(s).padStart(2, "0")}s`;
  return `${m}m${String(s).padStart(2, "0")}s`;
}

export function formatObjective(val: number | null | undefined): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return "-";
  if (Number.isInteger(val)) return String(val);
  const abs = Math.abs(val);
  if (abs !== 0 && (abs < 1e-3 || abs >= 1e7)) return val.toExponential(4);
  return val.toPrecision(6).replace(/\.?0+$/, "");
}

export function runTimestampSlug(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_` +
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  );
}

/** 方向统一映射：返回值越大代表解越优（支持 minimize 与 maximize） */
export function orientScore(value: number, direction: ObjectiveDirection): number {
  return direction === "maximize" ? value : -value;
}

/** 严格更优判定（兼顾整数精确与浮点 epsilon 容差） */
export function isStrictlyBetter(
  candidate: number,
  incumbent: number,
  spec: Pick<ObjectiveSpec, "direction" | "epsilon">,
): boolean {
  if (!Number.isFinite(candidate)) return false;
  if (!Number.isFinite(incumbent)) return true;
  const eps = Math.max(0, spec.epsilon ?? 0);
  return orientScore(candidate, spec.direction) > orientScore(incumbent, spec.direction) + eps;
}

/**
 * 严格仿射不变的标准化进展度量（返回值落于 [0, 1]）：
 * 在任意正仿射变换 J -> a*J + b (a > 0) 以及 minimize/maximize 镜像变换下严格不变。
 *
 * - candidate: 本次观测目标值
 * - baseline: 参照基线（如当前全局最优或父解目标）
 * - worstRef: 当前解池经验尺度锚点（如首批冷启中位值或解池最差值）
 * 返回：
 *   - 若 candidate 严格优于 baseline：返回平滑归一化的正向进展 (0, 1]；
 *   - 否则返回 0。
 */
export function affineInvariantGain(
  candidate: number,
  baseline: number,
  worstRef: number | null,
  spec: Pick<ObjectiveSpec, "direction" | "epsilon">,
): number {
  if (!isStrictlyBetter(candidate, baseline, spec)) return 0;
  const sCand = orientScore(candidate, spec.direction);
  const sBase = orientScore(baseline, spec.direction);
  const delta = sCand - sBase;
  if (worstRef === null || !Number.isFinite(worstRef)) {
    // 尚无跨度参照时，任意严格改进给出固定单位信号 0.5（仍保持仿射不变！）
    return 0.5;
  }
  const sWorst = orientScore(worstRef, spec.direction);
  const span = Math.max(0, sBase - sWorst);
  if (span <= 0) return 0.5;
  // ratio = delta / span 在 J -> a*J + b 下 a 精确约去；u / (1 + u) 单调映射到 (0, 1)
  const ratio = delta / span;
  return ratio / (1 + ratio);
}

/**
 * 仿射不变的解池质量逼近分（位于 [0, 1]）：
 * 仅依赖目标值在当前解池 [worst, best] 中的相对位置，天然对浮点/负值/数量级变化免疫。
 */
export function affineInvariantQuality(
  value: number,
  best: number | null,
  worst: number | null,
  direction: ObjectiveDirection,
): number {
  if (best === null || worst === null) return 0.5;
  const sVal = orientScore(value, direction);
  const sBest = orientScore(best, direction);
  const sWorst = orientScore(worst, direction);
  const span = sBest - sWorst;
  if (span <= 0) return sVal >= sBest ? 1.0 : 0.0;
  return Math.max(0, Math.min(1, (sVal - sWorst) / span));
}

export function medianOf(nums: number[]): number {
  if (nums.length === 0) return 0;
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export function quantileOf(nums: number[], q: number): number {
  if (nums.length === 0) return 0;
  const sorted = [...nums].sort((a, b) => a - b);
  const pos = Math.max(0, Math.min(1, q)) * (sorted.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo]!;
  return sorted[lo]! * (1 - (pos - lo)) + sorted[hi]! * (pos - lo);
}

export interface ProcessGroupOptions {
  cmd: string[];
  cwd: string;
  timeoutSecs: number;
  env?: Record<string, string | undefined>;
  /** 若给定正整数，强制注入主流并行运行时线程上限环境变量 */
  capThreads?: number;
  stdinText?: string;
  signal?: AbortSignal;
  /** 保留标准输出/错误的尾部字节上限（防高频日志打爆内存） */
  maxCaptureBytes?: number;
}

export interface ProcessGroupResult {
  code: number | null;
  stdout: string;
  stderr: string;
  wallSecs: number;
  timedOut: boolean;
  aborted: boolean;
}

function appendBounded(buf: string, chunk: string, limit: number): string {
  const combined = buf + chunk;
  if (combined.length <= limit) return combined;
  return combined.slice(combined.length - limit);
}

/** 向整个进程组（含全部派生子进程）发送终止信号，确保零僵尸残留 */
function killProcessGroup(pid: number | undefined, sig: NodeJS.Signals): void {
  if (!pid || pid <= 0) return;
  try {
    if (process.platform !== "win32") {
      process.kill(-pid, sig);
    } else {
      process.kill(pid, sig);
    }
  } catch {
    // 进程已退出时静默忽略 ESRCH
  }
}

/**
 * 以独立进程组（PGID）方式异步执行外部命令：
 * - 到达硬超时或外部中止信号时，先向整组发 SIGTERM，宽限后再发 SIGKILL；
 * - 强制注入线程约束环境变量，杜绝多核求解库静默偷核。
 */
export function runProcessGroup(opts: ProcessGroupOptions): Promise<ProcessGroupResult> {
  const maxBytes = opts.maxCaptureBytes ?? 256 * 1024;
  const env: NodeJS.ProcessEnv = { ...process.env, ...opts.env };
  if (opts.capThreads && opts.capThreads > 0) {
    const t = String(Math.max(1, Math.floor(opts.capThreads)));
    env.OMP_NUM_THREADS = t;
    env.OPENBLAS_NUM_THREADS = t;
    env.MKL_NUM_THREADS = t;
    env.RAYON_NUM_THREADS = t;
    env.NUMEXPR_NUM_THREADS = t;
    env.VECLIB_MAXIMUM_THREADS = t;
  }

  return new Promise((resolve) => {
    const t0 = performance.now();
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;

    const child = spawn(opts.cmd[0]!, opts.cmd.slice(1), {
      cwd: opts.cwd,
      env,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });

    const terminateGroup = () => {
      killProcessGroup(child.pid, "SIGTERM");
      const graceMs = Math.max(200, Math.min(2000, Math.round(opts.timeoutSecs * 50)));
      killTimer = setTimeout(() => {
        killProcessGroup(child.pid, "SIGKILL");
      }, graceMs);
    };

    const timeoutTimer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      terminateGroup();
    }, Math.max(100, Math.round(opts.timeoutSecs * 1000)));

    const onAbort = () => {
      if (settled) return;
      aborted = true;
      terminateGroup();
    };
    if (opts.signal) {
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout = appendBounded(stdout, chunk.toString("utf-8"), maxBytes);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = appendBounded(stderr, chunk.toString("utf-8"), maxBytes);
    });

    if (opts.stdinText !== undefined) {
      child.stdin?.write(opts.stdinText);
    }
    child.stdin?.end();

    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      opts.signal?.removeEventListener("abort", onAbort);
      // 退出后再补发一次非致命清理，防止脱离父进程的孤儿后台线程残留
      if (timedOut || aborted) {
        killProcessGroup(child.pid, "SIGKILL");
      }
      resolve({
        code,
        stdout,
        stderr,
        wallSecs: (performance.now() - t0) / 1000,
        timedOut,
        aborted,
      });
    };

    child.on("error", (err) => {
      stderr = appendBounded(stderr, `\n${err.message}`, maxBytes);
      finish(null);
    });
    child.on("close", (code) => finish(code));
  });
}

/** 通用异步、子进程、时长解析、哈希、格式化与 JSON 提取工具（零外部依赖） */

import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const PACKAGE_DIR = path.resolve(import.meta.dir, "..");
export const PROJECT_DIR = process.cwd();
export const PROBLEMS_DIR = path.join(PROJECT_DIR, "problems");
export const RESULTS_DIR = path.join(PROJECT_DIR, "results");

export function nowTimestamp(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function runTimestampSlug(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `run_${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

export function ensureDir(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true });
}

export function writeJsonAtomic(filePath: string, data: unknown): void {
  ensureDir(path.dirname(filePath));
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf-8");
  fs.renameSync(tmp, filePath);
}

export function readJsonIfExists<T = Record<string, unknown>>(filePath: string): T | null {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf-8")) as T;
  } catch {
    return null;
  }
}

export function renderTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, key: string) => {
    return Object.hasOwn(vars, key) ? vars[key] : match;
  });
}

export function formatMetricValue(val: number | null | undefined, fmt = ".2f"): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return "-";
  if (fmt === "pct") return `${(val * 100).toFixed(1)}%`;
  if (fmt === ",.0f") return Math.round(val).toLocaleString("en-US");
  if (fmt === "g") return String(Number(val.toPrecision(9)));
  if (fmt === "d") return String(Math.round(val));
  const m = fmt.match(/^\.(\d+)f$/);
  if (m) return val.toFixed(Number(m[1]));
  return String(val);
}

export function sha256Hex(text: string): string {
  return crypto.createHash("sha256").update(text, "utf-8").digest("hex");
}

/** 解析人类可读时长或纯秒数字符串（如 "3600"、"60s"、"30m"、"1h"、"1.5h"、"1d"） */
export function parseDurationSecs(raw: string | number): number {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) throw new Error(`非法时长：${raw}`);
    return raw;
  }
  const s = raw.trim().toLowerCase();
  const m = s.match(/^(\d+(?:\.\d+)?)\s*(s|sec|secs|m|min|mins|h|hr|hrs|d|day|days)?$/);
  if (!m) {
    throw new Error(`无法解析时长 '${raw}'，支持格式如 3600、90s、30m、1h、1.5h、1d`);
  }
  const val = Number(m[1]);
  const unit = m[2] ?? "s";
  const mult = unit.startsWith("d") ? 86400 : unit.startsWith("h") ? 3600 : unit.startsWith("m") ? 60 : 1;
  const secs = val * mult;
  if (!Number.isFinite(secs) || secs <= 0) throw new Error(`非法时长：${raw}`);
  return secs;
}

/** 将秒数格式化为简洁人类可读时长（如 "58m12s"、"1h05m"） */
export function formatDurationSecs(secs: number): string {
  const s = Math.max(0, Math.round(secs));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) return `${h}h${String(m).padStart(2, "0")}m${String(rem).padStart(2, "0")}s`;
  if (m > 0) return `${m}m${String(rem).padStart(2, "0")}s`;
  return `${rem}s`;
}

/** 统一 2 倍对数时间阶梯（以 1 分钟为零点 R0）：k -> 60 * 2^k 秒（R-3=7.5s, R-2=15s, R-1=30s, R0=1m, R1=2m...） */
export function budgetLevelToSecs(level: number): number {
  return Math.round(60 * 2 ** level * 10) / 10;
}

/** 计算不超过给定秒数的最大整数对数级别（向下取整） */
export function secsToMaxBudgetLevel(secs: number, minLevel = -4, maxLevel = 12): number {
  if (!Number.isFinite(secs) || secs <= 0) return minLevel;
  const lv = Math.floor(Math.log2(secs / 60));
  return Math.max(minLevel, Math.min(maxLevel, lv));
}

/** 计算最接近给定秒数的整数对数级别（四舍五入） */
export function secsToNearestBudgetLevel(secs: number, minLevel = -4, maxLevel = 12): number {
  if (!Number.isFinite(secs) || secs <= 0) return 0;
  const lv = Math.round(Math.log2(secs / 60));
  return Math.max(minLevel, Math.min(maxLevel, lv));
}

/** 解析 `verify --time-budget` 对数时间参数（单个或逗号分隔多时长，如 "0"、"-1"、"-2,-1,0" 或 "R-1,R0"） */
export function parseLogBudgetLevels(raw: string): number[] {
  const tokens = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (tokens.length === 0) {
    throw new Error(`非法对数时间预算：--time-budget=${raw}`);
  }
  const levels: number[] = [];
  for (const tok of tokens) {
    const cleaned = tok.replace(/^[Rr]/, "");
    const num = Number(cleaned);
    if (!Number.isFinite(num) || num < -6 || num > 12) {
      throw new Error(
        `非法对数时间预算 '${tok}'：--time-budget 按以 1 分钟为零点的 2 进制对数 k 指定（60*2^k 秒，范围 -6..12，如 -3=7.5s, -2=15s, -1=30s, 0=1m, 1=2m），支持逗号分隔如 -2,-1,0`,
      );
    }
    levels.push(num);
  }
  return levels;
}

/** 格式化对数时间级别标签（如 "R0(1m)"、"R-1(30s)"、"R-3(7.5s)"、"R2(4m)"） */
export function formatBudgetLevel(level: number): string {
  const secs = budgetLevelToSecs(level);
  const label = Number.isInteger(level) ? `R${level}` : `R${level.toFixed(1)}`;
  const dur =
    secs < 60
      ? Number.isInteger(secs)
        ? `${secs}s`
        : `${secs.toFixed(1)}s`
      : secs % 3600 === 0
        ? `${secs / 3600}h`
        : secs % 60 === 0
          ? `${secs / 60}m`
          : formatDurationSecs(secs);
  return `${label}(${dur})`;
}

export function whichBinary(name: string): string | null {
  if ((name.includes(path.sep) || name.includes("/")) && fs.existsSync(name)) {
    return path.resolve(name);
  }
  const found = Bun.which(name);
  if (found) return found;

  if (process.platform === "win32") {
    const localApp = process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
    const roamingApp = process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming");
    const extraDirs = [
      path.join(localApp, "Programs", "DeepSeek Harness", "resources", "runtime", "cli", "bin"),
      path.join(roamingApp, "npm"),
      path.join(os.homedir(), ".cargo", "bin"),
      path.join(os.homedir(), ".bun", "bin"),
    ];
    const exts = /\.(exe|cmd|bat)$/i.test(name) ? [""] : [".exe", ".cmd", ".bat", ""];
    for (const dir of extraDirs) {
      for (const ext of exts) {
        const cand = path.join(dir, `${name}${ext}`);
        if (fs.existsSync(cand)) return path.resolve(cand);
      }
    }
  }
  return null;
}

export function expandEnvMap(extra?: Record<string, string>): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...process.env };
  if (!extra) return out;
  for (const [k, raw] of Object.entries(extra)) {
    out[k] = raw.replace(/\$([A-Za-z_][A-Za-z0-9_]*)|\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, a, b) => {
      const name = a || b;
      return process.env[name] ?? "";
    });
  }
  return out;
}

export class Semaphore {
  private permits: number;
  private queue: Array<() => void> = [];

  constructor(permits: number) {
    this.permits = Math.max(1, permits);
  }

  async acquire(): Promise<void> {
    if (this.permits > 0) {
      this.permits -= 1;
      return;
    }
    await new Promise<void>((resolve) => {
      this.queue.push(resolve);
    });
  }

  release(): void {
    const next = this.queue.shift();
    if (next) {
      next();
    } else {
      this.permits += 1;
    }
  }

  async withPermit<T>(fn: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.release();
    }
  }
}

export interface SubprocessResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted?: boolean;
}

/** 强制终止子进程及其进程树（Windows 下避免 cmd.exe / Electron 子进程残留孤儿） */
function killProcessTree(pid: number | undefined, fallbackKill: () => void): void {
  if (pid && process.platform === "win32") {
    try {
      spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", timeout: 5000 });
      return;
    } catch {
      // 回退到常规信号终止
    }
  }
  try {
    fallbackKill();
  } catch {
    // 忽略已退出进程
  }
}

export async function runSubprocess(options: {
  cmd: string[];
  cwd: string;
  stdinText?: string;
  env?: NodeJS.ProcessEnv;
  timeoutSecs?: number;
  signal?: AbortSignal;
  stdoutLogPath?: string;
  stderrLogPath?: string;
}): Promise<SubprocessResult> {
  if (options.signal?.aborted) {
    return { code: 130, stdout: "", stderr: "任务已取消（AbortSignal）", timedOut: false, aborted: true };
  }
  const [exe, ...args] = options.cmd;
  const needsWindowsShell = process.platform === "win32" && /\.(cmd|bat)$/i.test(exe);

  return await new Promise<SubprocessResult>((resolve) => {
    const child = spawn(exe, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      shell: needsWindowsShell,
      stdio: [options.stdinText !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
    });

    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let timedOut = false;
    let aborted = false;
    let settled = false;

    const doKill = () => killProcessTree(child.pid, () => child.kill("SIGKILL"));

    const timer =
      options.timeoutSecs && options.timeoutSecs > 0
        ? setTimeout(() => {
            timedOut = true;
            doKill();
          }, options.timeoutSecs * 1000)
        : null;

    const onAbort = () => {
      aborted = true;
      doKill();
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (d: Buffer) => outChunks.push(d));
    child.stderr?.on("data", (d: Buffer) => errChunks.push(d));

    if (options.stdinText !== undefined && child.stdin) {
      child.stdin.on("error", () => {
        // 子进程提前关闭时忽略 EPIPE
      });
      child.stdin.write(options.stdinText, "utf-8");
      child.stdin.end();
    }

    const finalize = (code: number) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      const stdout = Buffer.concat(outChunks).toString("utf-8");
      const stderr = Buffer.concat(errChunks).toString("utf-8");
      if (options.stdoutLogPath) {
        ensureDir(path.dirname(options.stdoutLogPath));
        fs.writeFileSync(options.stdoutLogPath, stdout, "utf-8");
      }
      if (options.stderrLogPath) {
        ensureDir(path.dirname(options.stderrLogPath));
        fs.writeFileSync(options.stderrLogPath, stderr, "utf-8");
      }
      resolve({ code, stdout, stderr, timedOut, aborted });
    };

    child.on("error", (err) => {
      errChunks.push(Buffer.from(String(err)));
      finalize(127);
    });
    child.on("close", (code) => {
      finalize(code ?? 1);
    });
  });
}

/** Best-effort extraction of a JSON object from raw CLI agent stdout. */
export function extractJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed) return null;

  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fall through to block extraction
  }

  const fenceRegex = /```(?:json)?\s*(\{[\s\S]*?\})\s*```/g;
  const matches = Array.from(trimmed.matchAll(fenceRegex), (m) => m[1]);
  for (let i = matches.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(matches[i]);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // 忽略无效 JSON 代码块，继续尝试前一个匹配
    }
  }

  const lastClose = trimmed.lastIndexOf("}");
  if (lastClose !== -1) {
    let depth = 0;
    for (let i = lastClose; i >= 0; i--) {
      const ch = trimmed[i];
      if (ch === "}") depth++;
      else if (ch === "{") {
        depth--;
        if (depth === 0) {
          try {
            const parsed = JSON.parse(trimmed.slice(i, lastClose + 1));
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              return parsed as Record<string, unknown>;
            }
          } catch {
            break;
          }
        }
      }
    }
  }
  return null;
}

export function countFileLines(filePath: string): number {
  if (!fs.existsSync(filePath)) return 0;
  const content = fs.readFileSync(filePath, "utf-8");
  if (!content) return 0;
  return content.split("\n").length;
}

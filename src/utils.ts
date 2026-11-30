/** Shared async, subprocess, formatting, and JSON parsing utilities (zero external deps). */

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const ROOT_DIR = path.resolve(__dirname, "..");
export const PROBLEMS_DIR = path.join(ROOT_DIR, "problems");
export const RESULTS_DIR = path.join(ROOT_DIR, "results");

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
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf-8");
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
    return Object.prototype.hasOwnProperty.call(vars, key) ? vars[key] : match;
  });
}

export function formatMetricValue(val: number | null | undefined, fmt = ".2f"): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return "-";
  if (fmt === "pct") return `${(val * 100).toFixed(1)}%`;
  if (fmt === ",.0f") return Math.round(val).toLocaleString("en-US");
  if (fmt === "d") return String(Math.round(val));
  const m = fmt.match(/^\.(\d+)f$/);
  if (m) return val.toFixed(Number(m[1]));
  return String(val);
}

export function whichBinary(name: string): string | null {
  if (name.includes(path.sep) && fs.existsSync(name)) return path.resolve(name);
  const res = spawnSync("which", [name], { encoding: "utf-8" });
  if (res.status === 0 && res.stdout.trim()) {
    return res.stdout.trim().split("\n")[0];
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
}

export async function runSubprocess(options: {
  cmd: string[];
  cwd: string;
  stdinText?: string;
  env?: NodeJS.ProcessEnv;
  timeoutSecs?: number;
  stdoutLogPath?: string;
  stderrLogPath?: string;
}): Promise<SubprocessResult> {
  const [exe, ...args] = options.cmd;
  return await new Promise<SubprocessResult>((resolve) => {
    const child = spawn(exe, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: [options.stdinText !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
    });

    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let timedOut = false;
    let settled = false;

    const timer =
      options.timeoutSecs && options.timeoutSecs > 0
        ? setTimeout(() => {
            timedOut = true;
            child.kill("SIGKILL");
          }, options.timeoutSecs * 1000)
        : null;

    child.stdout?.on("data", (d: Buffer) => outChunks.push(d));
    child.stderr?.on("data", (d: Buffer) => errChunks.push(d));

    if (options.stdinText !== undefined && child.stdin) {
      child.stdin.write(options.stdinText, "utf-8");
      child.stdin.end();
    }

    const finalize = (code: number) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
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
      resolve({ code, stdout, stderr, timedOut });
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
  const matches: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = fenceRegex.exec(trimmed)) !== null) {
    matches.push(m[1]);
  }
  for (let i = matches.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(matches[i]);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      continue;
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

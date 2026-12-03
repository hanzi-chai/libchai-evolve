/**
 * 多 Agent CLI 后端统一适配（claude / codex / custom）：
 * - 全部通过 PGID 隔离执行，防止超时后遗留孤儿进程；
 * - 统一提取结构化 JSON 输出并做健壮解析。
 */

import fs from "node:fs";
import path from "node:path";
import type { AgentBackendConfig, AgentsConfigFile } from "./types.ts";
import { ensureDir, runProcessGroup } from "./utils.ts";

export function loadAgentsConfig(repoRoot: string): AgentsConfigFile {
  const cfgPath = path.join(repoRoot, "agents.json");
  if (!fs.existsSync(cfgPath)) {
    return {
      default: "claude",
      agents: {
        claude: { kind: "claude", command: "claude", description: "Claude Code CLI", timeoutSecs: 900 },
        codex: { kind: "codex", command: "codex", description: "Codex CLI", timeoutSecs: 900 },
      },
    };
  }
  return JSON.parse(fs.readFileSync(cfgPath, "utf-8")) as AgentsConfigFile;
}

export function resolveAgentBackend(cfg: AgentsConfigFile, name?: string): { name: string; backend: AgentBackendConfig } {
  const target = name || cfg.default;
  const backend = cfg.agents[target];
  if (!backend) {
    throw new Error(`未在 agents.json 中找到 Agent 后端：${target}（可用：${Object.keys(cfg.agents).join(", ")}）`);
  }
  return { name: target, backend };
}

/** 从原始文本中稳健提取最后一个合法 JSON 对象（兼容 Claude wrapper 与 ```json 代码块） */
export function extractJsonObject<T>(rawText: string): T | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  // 1) 直接尝试整体解析（兼容 claude --output-format json 的 structured_output/result 包装）
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (parsed && typeof parsed === "object") {
      if (parsed.structured_output && typeof parsed.structured_output === "object") {
        return parsed.structured_output as T;
      }
      if (typeof parsed.result === "string") {
        const inner = extractJsonObject<T>(parsed.result);
        if (inner !== null) return inner;
      }
      return parsed as T;
    }
  } catch {
    // 继续尝试代码块与花括号提取
  }

  // 2) 提取 ```json ... ``` 代码块
  const fenceMatches = [...trimmed.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/gi)];
  for (let i = fenceMatches.length - 1; i >= 0; i--) {
    try {
      return JSON.parse(fenceMatches[i]![1]!.trim()) as T;
    } catch {
      // 忽略无效块
    }
  }

  // 3) 定位最后一个顶层 JSON 对象
  const lastClose = trimmed.lastIndexOf("}");
  if (lastClose >= 0) {
    let depth = 0;
    for (let i = lastClose; i >= 0; i--) {
      if (trimmed[i] === "}") depth += 1;
      else if (trimmed[i] === "{") {
        depth -= 1;
        if (depth === 0) {
          try {
            return JSON.parse(trimmed.slice(i, lastClose + 1)) as T;
          } catch {
            break;
          }
        }
      }
    }
  }
  return null;
}

export interface AgentInvocationResult<T> {
  ok: boolean;
  data?: T;
  wallSecs: number;
  rawOutput: string;
  error?: string;
}

/** 将任意 JSON Schema 规范化为 OpenAI Structured Outputs（codex --output-schema）要求的严格子集 */
function normalizeStrictJsonSchema(node: unknown): unknown {
  if (!node || typeof node !== "object") return node;
  if (Array.isArray(node)) return node.map(normalizeStrictJsonSchema);
  const obj = { ...(node as Record<string, unknown>) };
  if (obj.type === "object" && obj.properties && typeof obj.properties === "object") {
    const origRequired = new Set(Array.isArray(obj.required) ? (obj.required as string[]) : []);
    const props: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj.properties as Record<string, unknown>)) {
      const normalized = normalizeStrictJsonSchema(v);
      if (!origRequired.has(k) && normalized && typeof normalized === "object" && !Array.isArray(normalized)) {
        const propObj = { ...(normalized as Record<string, unknown>) };
        if (typeof propObj.type === "string") {
          propObj.type = [propObj.type, "null"];
        }
        props[k] = propObj;
      } else {
        props[k] = normalized;
      }
    }
    obj.properties = props;
    obj.required = Object.keys(props);
    obj.additionalProperties = false;
  }
  if (obj.items) obj.items = normalizeStrictJsonSchema(obj.items);
  return obj;
}

/** 调用指定外部 Coding Agent 执行一次结构化研发任务 */
export async function invokeAgent<T>(opts: {
  backend: AgentBackendConfig;
  prompt: string;
  schema: Record<string, unknown>;
  cwd: string;
  workDir: string;
  timeoutSecs: number;
  signal?: AbortSignal;
}): Promise<AgentInvocationResult<T>> {
  ensureDir(opts.workDir);
  const schemaPath = path.join(opts.workDir, "output_schema.json");
  const promptPath = path.join(opts.workDir, "prompt.md");
  const lastMsgPath = path.join(opts.workDir, "last_message.json");
  const stdoutLogPath = path.join(opts.workDir, "stdout.log");
  const stderrLogPath = path.join(opts.workDir, "stderr.log");
  const effectiveSchema = opts.backend.kind === "codex" ? normalizeStrictJsonSchema(opts.schema) : opts.schema;
  fs.writeFileSync(schemaPath, JSON.stringify(effectiveSchema, null, 2), "utf-8");
  fs.writeFileSync(promptPath, opts.prompt, "utf-8");

  let cmd: string[];
  let stdinText: string | undefined;

  if (opts.backend.kind === "claude") {
    cmd = [
      opts.backend.command,
      "-p",
      opts.prompt,
      "--output-format",
      "json",
      "--json-schema",
      JSON.stringify(opts.schema),
      "--permission-mode",
      "bypassPermissions",
      ...(opts.backend.model ? ["--model", opts.backend.model] : []),
      ...(opts.backend.args ?? []),
    ];
  } else if (opts.backend.kind === "codex") {
    const extraArgs = opts.backend.args && opts.backend.args.length > 0 ? opts.backend.args : ["--approve-for-me"];
    cmd = [
      opts.backend.command,
      "exec",
      "--ephemeral",
      "--skip-git-repo-check",
      "-C",
      opts.cwd,
      "--output-schema",
      schemaPath,
      "-o",
      lastMsgPath,
      ...(opts.backend.model ? ["-m", opts.backend.model] : []),
      ...extraArgs,
      "-",
    ];
    stdinText = opts.prompt;
  } else {
    cmd = [opts.backend.command, ...(opts.backend.args ?? [])];
    stdinText = opts.prompt;
  }

  const effectiveTimeout = Math.max(30, Math.min(opts.timeoutSecs, opts.backend.timeoutSecs ?? opts.timeoutSecs));
  const proc = await runProcessGroup({
    cmd,
    cwd: opts.cwd,
    timeoutSecs: effectiveTimeout,
    stdinText,
    signal: opts.signal,
    maxCaptureBytes: 512 * 1024,
  });

  fs.writeFileSync(stdoutLogPath, proc.stdout, "utf-8");
  fs.writeFileSync(stderrLogPath, proc.stderr, "utf-8");

  const rawText =
    opts.backend.kind === "codex" && fs.existsSync(lastMsgPath)
      ? fs.readFileSync(lastMsgPath, "utf-8")
      : proc.stdout;

  if (proc.aborted) {
    return { ok: false, wallSecs: proc.wallSecs, rawOutput: rawText, error: "Agent 任务因到达截止预算被中止" };
  }
  if (proc.timedOut) {
    return { ok: false, wallSecs: proc.wallSecs, rawOutput: rawText, error: `Agent 任务超时（>${effectiveTimeout.toFixed(0)}s）` };
  }

  const parsed = extractJsonObject<T>(rawText);
  if (parsed) {
    return { ok: true, data: parsed, wallSecs: proc.wallSecs, rawOutput: rawText };
  }

  return {
    ok: false,
    wallSecs: proc.wallSecs,
    rawOutput: rawText || proc.stderr,
    error: `未能解析符合 Schema 的 JSON 输出（exit=${proc.code}）：${(proc.stderr || rawText).slice(-400)}`,
  };
}

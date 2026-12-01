/** 可插拔 Agent 后端：Claude Code、Codex、DSH、自定义 CLI 与 Antigravity。 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { AgentOutput, AgentPresetConfig, AgentsFileConfig, AgentTask } from "./types.ts";
import {
  ensureDir,
  expandEnvMap,
  extractJsonObject,
  ROOT_DIR,
  readJsonIfExists,
  renderTemplate,
  runSubprocess,
  Semaphore,
  whichBinary,
  writeJsonAtomic,
} from "./utils.ts";

export interface AgentBackend {
  readonly name: string;
  readonly backendType: AgentPresetConfig["type"];
  readonly needsInlineJsonInstructions: boolean;
  readonly timeoutScale?: number;
  checkHealth(): { ok: boolean; message: string };
  run(task: AgentTask, signal?: AbortSignal): Promise<AgentOutput>;
}

export class ClaudeCodeBackend implements AgentBackend {
  readonly name: string;
  readonly backendType = "claude" as const;
  readonly needsInlineJsonInstructions = false;
  private readonly cfg: AgentPresetConfig;

  constructor(name: string, cfg: AgentPresetConfig) {
    this.name = name;
    this.cfg = cfg;
  }

  checkHealth(): { ok: boolean; message: string } {
    const bin = this.cfg.binary || "claude";
    const resolved = whichBinary(bin);
    if (!resolved) return { ok: false, message: `Binary '${bin}' not found on PATH` };
    return {
      ok: true,
      message: `${resolved} (model=${this.cfg.model || "default"}, permission=${this.cfg.permissionMode || "bypassPermissions"})`,
    };
  }

  async run(task: AgentTask, signal?: AbortSignal): Promise<AgentOutput> {
    const t0 = performance.now();
    ensureDir(task.workDir);
    fs.writeFileSync(task.promptPath, task.prompt, "utf-8");

    const resolvedBin = whichBinary(this.cfg.binary || "claude") || this.cfg.binary || "claude";
    const cmd = [
      resolvedBin,
      "-p",
      "--output-format",
      "json",
      "--json-schema",
      JSON.stringify(task.schema),
      "--no-session-persistence",
    ];
    if (this.cfg.model) cmd.push("--model", this.cfg.model);
    if (this.cfg.effort) cmd.push("--effort", this.cfg.effort);
    if (this.cfg.dangerouslySkipPermissions) {
      cmd.push("--dangerously-skip-permissions");
    } else if (this.cfg.permissionMode) {
      cmd.push("--permission-mode", this.cfg.permissionMode);
    }
    if (this.cfg.allowedTools?.length) cmd.push("--allowed-tools", ...this.cfg.allowedTools);
    if (this.cfg.addDirs?.length) cmd.push("--add-dir", ...this.cfg.addDirs);
    if (this.cfg.extraArgs?.length) cmd.push(...this.cfg.extraArgs);

    const stdoutLog = path.join(task.workDir, "agent_stdout.log");
    const stderrLog = path.join(task.workDir, "agent_stderr.log");
    const res = await runSubprocess({
      cmd,
      cwd: task.cwd,
      stdinText: task.prompt,
      env: expandEnvMap(this.cfg.env),
      timeoutSecs: this.cfg.timeoutSecs ?? 1800,
      signal,
      stdoutLogPath: stdoutLog,
      stderrLogPath: stderrLog,
    });
    const elapsedSecs = (performance.now() - t0) / 1000;

    if (res.aborted) {
      return {
        ok: false,
        agentName: this.name,
        data: {},
        error: "Claude Code 任务因达到墙钟预算截止而取消",
        elapsedSecs,
        rawStdoutPath: stdoutLog,
        rawStderrPath: stderrLog,
      };
    }

    if (res.timedOut) {
      return {
        ok: false,
        agentName: this.name,
        data: {},
        error: `Claude Code timed out after ${this.cfg.timeoutSecs ?? 1800}s`,
        elapsedSecs,
        rawStdoutPath: stdoutLog,
        rawStderrPath: stderrLog,
      };
    }

    let parsed: Record<string, unknown> | null = null;
    try {
      const env = JSON.parse(res.stdout) as Record<string, unknown>;
      if (env.structured_output && typeof env.structured_output === "object") {
        parsed = env.structured_output as Record<string, unknown>;
      } else if (env.result && typeof env.result === "object") {
        parsed = env.result as Record<string, unknown>;
      } else if (typeof env.result === "string") {
        parsed = extractJsonObject(env.result);
      }
    } catch {
      parsed = extractJsonObject(res.stdout);
    }
    parsed = parsed ?? readJsonIfExists(task.resultFile) ?? {};

    if (res.code !== 0 && !fs.existsSync(task.candidatePath)) {
      return {
        ok: false,
        agentName: this.name,
        data: parsed,
        error: `Claude Code exited ${res.code}: ${(res.stderr || res.stdout).trim().slice(0, 300)}`,
        elapsedSecs,
        rawStdoutPath: stdoutLog,
        rawStderrPath: stderrLog,
      };
    }

    writeJsonAtomic(task.resultFile, parsed);
    return {
      ok: true,
      agentName: this.name,
      data: parsed,
      error: "",
      elapsedSecs,
      rawStdoutPath: stdoutLog,
      rawStderrPath: stderrLog,
    };
  }
}

/** 将 JSON Schema 规范化为 OpenAI Structured Outputs（codex --output-schema）要求的严格子集 */
function normalizeOpenAiStrictSchema(node: unknown): unknown {
  if (!node || typeof node !== "object") return node;
  if (Array.isArray(node)) return node.map(normalizeOpenAiStrictSchema);
  const obj = { ...(node as Record<string, unknown>) };
  if (obj.type === "object" && obj.properties && typeof obj.properties === "object") {
    const props: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj.properties as Record<string, unknown>)) {
      props[k] = normalizeOpenAiStrictSchema(v);
    }
    obj.properties = props;
    obj.required = Object.keys(props);
    obj.additionalProperties = false;
  }
  if (obj.items) obj.items = normalizeOpenAiStrictSchema(obj.items);
  return obj;
}

export class CodexBackend implements AgentBackend {
  readonly name: string;
  readonly backendType = "codex" as const;
  readonly needsInlineJsonInstructions = false;
  private readonly cfg: AgentPresetConfig;

  constructor(name: string, cfg: AgentPresetConfig) {
    this.name = name;
    this.cfg = cfg;
  }

  checkHealth(): { ok: boolean; message: string } {
    const bin = this.cfg.binary || "codex";
    const resolved = whichBinary(bin);
    if (!resolved) return { ok: false, message: `Binary '${bin}' not found on PATH` };
    return {
      ok: true,
      message: `${resolved} (model=${this.cfg.model || "default"}, sandbox=${this.cfg.sandbox || "workspace-write"})`,
    };
  }

  async run(task: AgentTask, signal?: AbortSignal): Promise<AgentOutput> {
    const t0 = performance.now();
    ensureDir(task.workDir);
    fs.writeFileSync(task.promptPath, task.prompt, "utf-8");
    const schemaPath = path.join(task.workDir, "output_schema.json");
    writeJsonAtomic(schemaPath, normalizeOpenAiStrictSchema(task.schema));

    const resolvedBin = whichBinary(this.cfg.binary || "codex") || this.cfg.binary || "codex";
    const cmd = [
      resolvedBin,
      "exec",
      "--ephemeral",
      "--skip-git-repo-check",
      "-C",
      task.cwd,
      "--output-schema",
      schemaPath,
      "-o",
      task.resultFile,
    ];
    if (this.cfg.model) cmd.push("-m", this.cfg.model);
    if (this.cfg.profile) cmd.push("-p", this.cfg.profile);
    if (this.cfg.dangerouslyBypass) {
      cmd.push("--dangerously-bypass-approvals-and-sandbox");
    } else if (
      this.cfg.approveForMe !== false &&
      (!this.cfg.sandbox || this.cfg.sandbox === "workspace-write")
    ) {
      // codex exec 的 --approve-for-me 已内置 workspace-write 沙箱，且与 -s 参数互斥
      cmd.push("--approve-for-me");
    } else if (this.cfg.sandbox) {
      cmd.push("-s", this.cfg.sandbox);
    }
    if (this.cfg.extraArgs?.length) cmd.push(...this.cfg.extraArgs);
    cmd.push("-");

    const stdoutLog = path.join(task.workDir, "agent_stdout.log");
    const stderrLog = path.join(task.workDir, "agent_stderr.log");
    const res = await runSubprocess({
      cmd,
      cwd: task.cwd,
      stdinText: task.prompt,
      env: expandEnvMap(this.cfg.env),
      timeoutSecs: this.cfg.timeoutSecs ?? 1800,
      signal,
      stdoutLogPath: stdoutLog,
      stderrLogPath: stderrLog,
    });
    const elapsedSecs = (performance.now() - t0) / 1000;

    if (res.aborted) {
      return {
        ok: false,
        agentName: this.name,
        data: {},
        error: "Codex 任务因达到墙钟预算截止而取消",
        elapsedSecs,
        rawStdoutPath: stdoutLog,
        rawStderrPath: stderrLog,
      };
    }

    if (res.timedOut) {
      return {
        ok: false,
        agentName: this.name,
        data: {},
        error: `Codex timed out after ${this.cfg.timeoutSecs ?? 1800}s`,
        elapsedSecs,
        rawStdoutPath: stdoutLog,
        rawStderrPath: stderrLog,
      };
    }

    let parsed = readJsonIfExists(task.resultFile);
    if (!parsed && fs.existsSync(task.resultFile)) {
      parsed = extractJsonObject(fs.readFileSync(task.resultFile, "utf-8"));
    }
    parsed = parsed ?? extractJsonObject(res.stdout) ?? {};

    if (res.code !== 0 && !fs.existsSync(task.candidatePath)) {
      return {
        ok: false,
        agentName: this.name,
        data: parsed,
        error: `Codex exited ${res.code}: ${(res.stderr || res.stdout).trim().slice(0, 300)}`,
        elapsedSecs,
        rawStdoutPath: stdoutLog,
        rawStderrPath: stderrLog,
      };
    }

    writeJsonAtomic(task.resultFile, parsed);
    return {
      ok: true,
      agentName: this.name,
      data: parsed,
      error: "",
      elapsedSecs,
      rawStdoutPath: stdoutLog,
      rawStderrPath: stderrLog,
    };
  }
}

/** 从 ~/.dsh/.env 安全读取仅限 NO_PROXY 条目并合并到子进程环境（不读取任何密钥或凭据） */
function mergeDshNoProxyEnv(env: NodeJS.ProcessEnv): void {
  const dshEnvFile = path.join(os.homedir(), ".dsh", ".env");
  if (!fs.existsSync(dshEnvFile)) return;
  try {
    const lines = fs.readFileSync(dshEnvFile, "utf-8").split(/\r?\n/);
    const extraHosts: string[] = [];
    for (const line of lines) {
      const m = line.trim().match(/^(?:NO_PROXY|no_proxy)=(.+)$/);
      if (m) {
        for (const h of m[1].split(",")) {
          const t = h.trim();
          if (t) extraHosts.push(t);
        }
      }
    }
    if (extraHosts.length === 0) return;
    const merged = new Set<string>();
    for (const raw of [env.NO_PROXY, env.no_proxy]) {
      if (!raw) continue;
      for (const h of raw.split(",")) {
        const t = h.trim();
        if (t) merged.add(t);
      }
    }
    for (const h of extraHosts) merged.add(h);
    const val = Array.from(merged).join(",");
    env.NO_PROXY = val;
    env.no_proxy = val;
  } catch {
    // 忽略读取异常
  }
}

export class DshBackend implements AgentBackend {
  readonly name: string;
  readonly backendType = "dsh" as const;
  readonly needsInlineJsonInstructions = true;
  private readonly cfg: AgentPresetConfig;

  constructor(name: string, cfg: AgentPresetConfig) {
    this.name = name;
    this.cfg = cfg;
  }

  checkHealth(): { ok: boolean; message: string } {
    const bin = this.cfg.binary || "dsh";
    const resolved = whichBinary(bin);
    if (!resolved) return { ok: false, message: `Binary '${bin}' not found on PATH` };
    return {
      ok: true,
      message: `${resolved} (profile=${this.cfg.profile || "headless"})`,
    };
  }

  async run(task: AgentTask, signal?: AbortSignal): Promise<AgentOutput> {
    const t0 = performance.now();
    ensureDir(task.workDir);
    fs.writeFileSync(task.promptPath, task.prompt, "utf-8");

    const profile = this.cfg.profile || "headless";
    const env = expandEnvMap(this.cfg.env);
    mergeDshNoProxyEnv(env);

    const dshArgs: string[] = ["--profile", profile];
    // headless 预设默认禁用本地 credentials 服务；若用户目录已有 .credentials.yaml，则仅在本次调用通过临时 patch 启用，不改写用户配置
    const credFile = path.join(os.homedir(), ".dsh", ".credentials.yaml");
    if (profile === "headless" && fs.existsSync(credFile)) {
      const patchPath = path.join(task.workDir, "dsh_enable_credentials.yml");
      fs.writeFileSync(patchPath, "- id: credentials\n  disabled: false\n", "utf-8");
      dshArgs.push("--patch", patchPath);
    }
    for (const p of this.cfg.patches ?? []) dshArgs.push("--patch", p);
    if (this.cfg.extraArgs?.length) dshArgs.push(...this.cfg.extraArgs);
    dshArgs.push("-");

    const resolvedBin = whichBinary(this.cfg.binary || "dsh") || this.cfg.binary || "dsh";
    let cmd: string[] = [resolvedBin, ...dshArgs];

    // Windows 下若命中 dsh.cmd，优先直接调用内置 Electron-as-Node 可执行文件，避免 cmd.exe 参数转义与子进程泄漏
    if (process.platform === "win32" && resolvedBin.toLowerCase().endsWith("dsh.cmd")) {
      const binDir = path.dirname(resolvedBin);
      const electronExe = path.resolve(binDir, "..", "..", "..", "..", "DeepSeek Harness.exe");
      const cliJs = path.resolve(
        binDir,
        "..",
        "..",
        "..",
        "app.asar",
        "dsh",
        "node_modules",
        "@deepseek-ai",
        "dsh-desktop-host",
        "lib",
        "cli.js",
      );
      if (fs.existsSync(electronExe)) {
        env.ELECTRON_RUN_AS_NODE = "1";
        cmd = [electronExe, "--expose-internals", cliJs, ...dshArgs];
      }
    }

    const stdoutLog = path.join(task.workDir, "agent_stdout.log");
    const stderrLog = path.join(task.workDir, "agent_stderr.log");
    const res = await runSubprocess({
      cmd,
      cwd: task.cwd,
      stdinText: task.prompt,
      env,
      timeoutSecs: this.cfg.timeoutSecs ?? 1800,
      signal,
      stdoutLogPath: stdoutLog,
      stderrLogPath: stderrLog,
    });
    const elapsedSecs = (performance.now() - t0) / 1000;

    if (res.aborted) {
      const existing = readJsonIfExists(task.resultFile) ?? {};
      return {
        ok: false,
        agentName: this.name,
        data: existing,
        error: "dsh 任务因达到墙钟预算截止而取消",
        elapsedSecs,
        rawStdoutPath: stdoutLog,
        rawStderrPath: stderrLog,
      };
    }
    if (res.timedOut) {
      const existing = readJsonIfExists(task.resultFile) ?? {};
      return {
        ok: false,
        agentName: this.name,
        data: existing,
        error: `dsh timed out after ${this.cfg.timeoutSecs ?? 1800}s`,
        elapsedSecs,
        rawStdoutPath: stdoutLog,
        rawStderrPath: stderrLog,
      };
    }

    const parsed = readJsonIfExists(task.resultFile) ?? extractJsonObject(res.stdout) ?? {};
    if (res.code !== 0 && !fs.existsSync(task.candidatePath)) {
      return {
        ok: false,
        agentName: this.name,
        data: parsed,
        error: `dsh exited ${res.code}: ${(res.stderr || res.stdout).trim().slice(0, 300)}`,
        elapsedSecs,
        rawStdoutPath: stdoutLog,
        rawStderrPath: stderrLog,
      };
    }

    writeJsonAtomic(task.resultFile, parsed);
    return {
      ok: true,
      agentName: this.name,
      data: parsed,
      error: "",
      elapsedSecs,
      rawStdoutPath: stdoutLog,
      rawStderrPath: stderrLog,
    };
  }
}

export class CustomCommandBackend implements AgentBackend {
  readonly name: string;
  readonly backendType = "custom" as const;
  readonly needsInlineJsonInstructions: boolean;
  private readonly cfg: AgentPresetConfig;

  constructor(name: string, cfg: AgentPresetConfig) {
    this.name = name;
    this.cfg = cfg;
    this.needsInlineJsonInstructions = cfg.inlineJsonInstructions ?? true;
  }

  checkHealth(): { ok: boolean; message: string } {
    const cmd = this.cfg.command ?? [];
    if (cmd.length === 0) return { ok: false, message: "Empty command template" };
    const resolved = whichBinary(cmd[0]);
    if (!resolved) return { ok: false, message: `Executable '${cmd[0]}' not found` };
    return { ok: true, message: `custom command using ${resolved}` };
  }

  async run(task: AgentTask, signal?: AbortSignal): Promise<AgentOutput> {
    const t0 = performance.now();
    ensureDir(task.workDir);
    fs.writeFileSync(task.promptPath, task.prompt, "utf-8");
    const schemaPath = path.join(task.workDir, "output_schema.json");
    writeJsonAtomic(schemaPath, task.schema);

    const vars: Record<string, string> = {
      prompt_file: task.promptPath,
      schema_file: schemaPath,
      result_file: task.resultFile,
      candidate_path: task.candidatePath,
      work_dir: task.workDir,
      cwd: task.cwd,
      role: task.role,
      task_id: task.taskId,
    };
    const cmd = (this.cfg.command ?? []).map((tok) => renderTemplate(tok, vars));

    const stdoutLog = path.join(task.workDir, "agent_stdout.log");
    const stderrLog = path.join(task.workDir, "agent_stderr.log");
    const res = await runSubprocess({
      cmd,
      cwd: task.cwd,
      stdinText: this.cfg.stdinPrompt ? task.prompt : undefined,
      env: expandEnvMap(this.cfg.env),
      timeoutSecs: this.cfg.timeoutSecs ?? 1800,
      signal,
      stdoutLogPath: stdoutLog,
      stderrLogPath: stderrLog,
    });
    const elapsedSecs = (performance.now() - t0) / 1000;

    if (res.aborted) {
      return {
        ok: false,
        agentName: this.name,
        data: {},
        error: `Custom agent '${this.name}' 任务因达到墙钟预算截止而取消`,
        elapsedSecs,
        rawStdoutPath: stdoutLog,
        rawStderrPath: stderrLog,
      };
    }

    if (res.timedOut) {
      return {
        ok: false,
        agentName: this.name,
        data: {},
        error: `Custom agent '${this.name}' timed out after ${this.cfg.timeoutSecs ?? 1800}s`,
        elapsedSecs,
        rawStdoutPath: stdoutLog,
        rawStderrPath: stderrLog,
      };
    }

    const parsed = readJsonIfExists(task.resultFile) ?? extractJsonObject(res.stdout) ?? {};
    if (res.code !== 0 && !fs.existsSync(task.candidatePath)) {
      return {
        ok: false,
        agentName: this.name,
        data: parsed,
        error: `Custom agent '${this.name}' exited ${res.code}: ${(res.stderr || res.stdout).trim().slice(0, 300)}`,
        elapsedSecs,
        rawStdoutPath: stdoutLog,
        rawStderrPath: stderrLog,
      };
    }

    writeJsonAtomic(task.resultFile, parsed);
    return {
      ok: true,
      agentName: this.name,
      data: parsed,
      error: "",
      elapsedSecs,
      rawStdoutPath: stdoutLog,
      rawStderrPath: stderrLog,
    };
  }
}

export class AntigravityBackend implements AgentBackend {
  readonly name: string;
  readonly backendType = "antigravity" as const;
  readonly needsInlineJsonInstructions = false;
  private readonly cfg: AgentPresetConfig;

  constructor(name: string, cfg: AgentPresetConfig) {
    this.name = name;
    this.cfg = cfg;
  }

  checkHealth(): { ok: boolean; message: string } {
    return {
      ok: true,
      message: `Antigravity native run_workflow bridge (model=${this.cfg.model || "inherit"}; run via antigravity/workflow.py)`,
    };
  }

  async run(_task: AgentTask): Promise<AgentOutput> {
    throw new Error(
      "The 'antigravity' backend executes inside Antigravity `run_workflow` using `antigravity/workflow.py`. " +
        "For terminal runs, select `--agent claude`, `--agent codex`, `--agent dsh`, or a custom backend in `agents.json`.",
    );
  }
}

export function buildBackend(name: string, cfg: AgentPresetConfig): AgentBackend {
  let backend: AgentBackend;
  switch (cfg.type) {
    case "claude":
      backend = new ClaudeCodeBackend(name, cfg);
      break;
    case "codex":
      backend = new CodexBackend(name, cfg);
      break;
    case "dsh":
      backend = new DshBackend(name, cfg);
      break;
    case "custom":
      backend = new CustomCommandBackend(name, cfg);
      break;
    case "antigravity":
      backend = new AntigravityBackend(name, cfg);
      break;
    default:
      throw new Error(
        `Unsupported agent backend type '${String((cfg as { type?: unknown }).type)}' for preset '${name}'`,
      );
  }
  if (typeof cfg.timeoutScale === "number" && cfg.timeoutScale > 0) {
    Object.defineProperty(backend, "timeoutScale", { value: cfg.timeoutScale, enumerable: true });
  }
  return backend;
}

/** Helper for typed TypeScript agents config (`export default defineAgents({...})`). */
export function defineAgents(cfg: AgentsFileConfig): AgentsFileConfig {
  return cfg;
}

export class AgentRegistry {
  readonly defaultAgent: string;
  readonly backends: Record<string, AgentBackend>;
  readonly configPath: string;

  constructor(defaultAgent: string, backends: Record<string, AgentBackend>, configPath: string) {
    this.defaultAgent = defaultAgent;
    this.backends = backends;
    this.configPath = configPath;
  }

  static async load(configPath?: string): Promise<AgentRegistry> {
    let resolved: string;
    if (configPath) {
      resolved = path.resolve(configPath);
    } else if (fs.existsSync(path.join(ROOT_DIR, "agents.ts"))) {
      resolved = path.join(ROOT_DIR, "agents.ts");
    } else {
      resolved = path.join(ROOT_DIR, "agents.json");
    }
    if (!fs.existsSync(resolved)) {
      throw new Error(`Agent config file not found: ${resolved}`);
    }

    let raw: AgentsFileConfig;
    if (resolved.endsWith(".ts") || resolved.endsWith(".mjs") || resolved.endsWith(".js")) {
      const mod = await import(pathToFileURL(resolved).href);
      raw = (mod.default ?? mod) as AgentsFileConfig;
    } else {
      raw = JSON.parse(fs.readFileSync(resolved, "utf-8")) as AgentsFileConfig;
    }

    const backends: Record<string, AgentBackend> = {};
    for (const [name, cfg] of Object.entries(raw.agents ?? {})) {
      backends[name] = buildBackend(name, cfg);
    }
    return new AgentRegistry(raw.defaultAgent || "claude", backends, resolved);
  }

  get(name: string): AgentBackend {
    const b = this.backends[name];
    if (!b) {
      const avail = Object.keys(this.backends).sort().join(", ");
      throw new Error(`Unknown agent preset '${name}'. Available in ${this.configPath}: ${avail}`);
    }
    return b;
  }
}

export class CLIBatchRunner {
  private readonly registry: AgentRegistry;
  private readonly maxConcurrency: number;
  private readonly log: (msg: string) => void;

  constructor(registry: AgentRegistry, maxConcurrency = 5, log: (msg: string) => void = console.log) {
    this.registry = registry;
    this.maxConcurrency = Math.max(1, maxConcurrency);
    this.log = log;
  }

  needsInlineJson(agentName: string): boolean {
    return this.registry.get(agentName).needsInlineJsonInstructions;
  }

  getTimeoutScale(agentName: string): number {
    const b = this.registry.get(agentName) as AgentBackend & { timeoutScale?: number };
    return typeof b.timeoutScale === "number" && b.timeoutScale > 0 ? b.timeoutScale : 1.0;
  }

  async runBatch(
    tasks: AgentTask[],
    signal?: AbortSignal,
    onTaskDone?: (index: number, task: AgentTask, out: AgentOutput) => Promise<void> | void,
  ): Promise<AgentOutput[]> {
    const sem = new Semaphore(this.maxConcurrency);
    return await Promise.all(
      tasks.map((task, index) =>
        sem.withPermit(async () => {
          if (signal?.aborted) {
            const cancelled: AgentOutput = {
              ok: false,
              agentName: task.agentName,
              data: {},
              error: "已达墙钟截止时间，跳过未启动任务",
              elapsedSecs: 0,
            };
            await onTaskDone?.(index, task, cancelled);
            return cancelled;
          }
          const backend = this.registry.get(task.agentName);
          this.log(`  [AGENT START] ${task.taskId} via '${task.agentName}' (${task.role})`);
          let out: AgentOutput;
          try {
            out = await backend.run(task, signal);
          } catch (err) {
            out = {
              ok: false,
              agentName: task.agentName,
              data: {},
              error: String(err),
              elapsedSecs: 0,
            };
          }
          const status = out.ok ? "OK" : `ERR: ${out.error.slice(0, 120)}`;
          this.log(
            `  [AGENT DONE]  ${task.taskId} (${task.agentName}) in ${out.elapsedSecs.toFixed(1)}s -> ${status}`,
          );
          await onTaskDone?.(index, task, out);
          return out;
        }),
      ),
    );
  }
}

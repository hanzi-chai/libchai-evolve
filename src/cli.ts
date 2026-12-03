#!/usr/bin/env bun
/**
 * libchai-evolve v4 极简命令行入口：
 * 仅保留 All-in-Solution 核心子命令：probe / list-problems / list-agents / score / run / solve / report。
 */

import fs from "node:fs";
import path from "node:path";
import { loadAgentsConfig } from "./backends.ts";
import { BasinGraph } from "./basin-graph.ts";
import type { FabricTelemetry } from "./compute-fabric.ts";
import { probeEnvironment, summarizeCapabilities } from "./env-probe.ts";
import { listProblems, loadProblem } from "./problem.ts";
import { runSession, writeRunReport } from "./scientist-loop.ts";
import type { EnvCapabilities, ResearchTicket } from "./types.ts";
import { parseDurationSecs, readJsonIfExists } from "./utils.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");

function parseFlags(argv: string[]): { positional: string[]; flags: Record<string, string | boolean> } {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]!;
    if (tok.startsWith("--")) {
      const key = tok.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("-")) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    } else if (tok === "-p" && argv[i + 1]) {
      flags.problem = argv[i + 1]!;
      i += 1;
    } else {
      positional.push(tok);
    }
  }
  return { positional, flags };
}

function strFlag(flags: Record<string, string | boolean>, key: string): string | undefined {
  const v = flags[key];
  return typeof v === "string" ? v : undefined;
}

function numFlag(flags: Record<string, string | boolean>, key: string): number | undefined {
  const s = strFlag(flags, key);
  if (s === undefined) return undefined;
  const n = Number(s);
  if (!Number.isFinite(n)) throw new Error(`参数 --${key} 必须是合法数字：${s}`);
  return n;
}

function printHelp(): void {
  console.log(`libchai-evolve v4 — All-in-Solution 异构全资源运筹自治求解框架

用法：
  bun src/cli.ts probe [--python <path>] [--json]
      探测当前宿主机的 CPU、GPU、内存、编译器与外部数学求解器能力

  bun src/cli.ts list-problems
      列出 problems/ 下全部已注册问题（零 problem.json，仅需 PROBLEM.md + score.ts）

  bun src/cli.ts list-agents
      列出 agents.json 中配置的全部外部 Coding Agent 后端

  bun src/cli.ts score <problem> <solution_path>
      调用问题只读 score.ts 对单个解文件独立校验硬约束并计算精确目标值

  bun src/cli.ts run -p <problem> --wall-budget <时长> [选项]
      启动全资源异构共演化求解（ComputeFabric + BasinGraph + 异步科学家双环）
      选项：
        --wall-budget <dur>       总墙钟预算（默认 2h，示例 30m / 2h / 12h）
        --cores <N>               限制最大 CPU 核数（默认自动使用全部探测核数）
        --gpu <N>                 限制最大 GPU 槽位数（默认自动使用全部可用 GPU）
        --memory-mb <MB>          限制最大内存预算
        --agent <name>            研发 Specialist 后端（默认读 agents.json）
        --chief-agent <name>      首席科学家后端（默认同 --agent）
        --agents-concurrency <N>  并发异步 Specialist 工单数（默认 2）
        --pool-size <N>           最大宏观盆地席位数（默认 16）
        --import-runs <d1,d2>     从历史运行客观导入精英解与异构算子
        --python <path>           显式指定托管 Python 解释器路径
        --run-name <name>         自定义运行目录名
        --resume <run_dir>        从已有运行目录断点续跑

  bun src/cli.ts solve -p <problem> --from-run <d1,d2> --wall-budget <时长> [选项]
      不消耗 Agent token，直接聚合历史解与异构算子全速运行 ComputeFabric 冲刺

  bun src/cli.ts report <run_dir>
      根据持久化状态重新生成 REPORT.md`);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") {
    printHelp();
    return;
  }

  const { positional, flags } = parseFlags(argv.slice(1));

  if (cmd === "probe") {
    const env = await probeEnvironment({ repoRoot: REPO_ROOT, explicitPython: strFlag(flags, "python") });
    if (flags.json) {
      console.log(JSON.stringify(env, null, 2));
    } else {
      console.log("=== 宿主机异构算力与外部求解工具链探测结果 ===");
      console.log(summarizeCapabilities(env));
    }
    return;
  }

  if (cmd === "list-problems") {
    const problemsRoot = path.join(REPO_ROOT, "problems");
    const names = listProblems(problemsRoot);
    if (names.length === 0) {
      console.log("未在 problems/ 目录下发现合法问题（需同时包含 PROBLEM.md 与 score.ts）。");
      return;
    }
    for (const name of names) {
      const p = await loadProblem(name, problemsRoot);
      console.log(`- ${p.name} | ${p.title} | 目标: ${p.objective.direction} ${p.objective.name} (eps=${p.objective.epsilon})`);
    }
    return;
  }

  if (cmd === "list-agents") {
    const cfg = loadAgentsConfig(REPO_ROOT);
    console.log(`默认后端：${cfg.default}`);
    for (const [name, b] of Object.entries(cfg.agents)) {
      console.log(`- ${name} (${b.kind}): ${b.command}${b.model ? ` [${b.model}]` : ""} — ${b.description ?? ""}`);
    }
    return;
  }

  if (cmd === "score") {
    const problemName = positional[0];
    const solPath = positional[1];
    if (!problemName || !solPath) {
      throw new Error("用法：bun src/cli.ts score <problem> <solution_path>");
    }
    const prob = await loadProblem(problemName, path.join(REPO_ROOT, "problems"));
    const res = await prob.evaluate(path.resolve(solPath));
    console.log(JSON.stringify(res, null, 2));
    if (!res.valid) process.exit(1);
    return;
  }

  if (cmd === "run" || cmd === "solve") {
    const problemName = strFlag(flags, "problem") ?? positional[0];
    if (!problemName) {
      throw new Error(`缺少问题名：请通过 -p <problem> 或位置参数指定`);
    }
    const wallBudgetSecs = parseDurationSecs(strFlag(flags, "wall-budget") ?? "2h");
    const importStr = strFlag(flags, "import-runs") ?? strFlag(flags, "from-run");
    const importRuns = importStr
      ? importStr
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;

    await runSession({
      repoRoot: REPO_ROOT,
      problemName,
      wallBudgetSecs,
      coresOverride: numFlag(flags, "cores"),
      gpuOverride: numFlag(flags, "gpu"),
      memoryOverrideMB: numFlag(flags, "memory-mb"),
      agentName: strFlag(flags, "agent"),
      chiefAgentName: strFlag(flags, "chief-agent"),
      agentConcurrency: numFlag(flags, "agents-concurrency"),
      poolSize: numFlag(flags, "pool-size"),
      pythonPath: strFlag(flags, "python"),
      importRuns,
      runName: strFlag(flags, "run-name"),
      resumeDir: strFlag(flags, "resume"),
      solveOnly: cmd === "solve",
    });
    return;
  }

  if (cmd === "report") {
    const runDir = positional[0] ? path.resolve(positional[0]) : undefined;
    if (!runDir || !fs.existsSync(runDir)) {
      throw new Error("用法：bun src/cli.ts report <run_dir>");
    }
    const sci = readJsonIfExists<{ problemName: string; tickets: ResearchTicket[] }>(
      path.join(runDir, "scientist_state.json"),
    );
    const problemName = sci?.problemName ?? path.basename(path.dirname(runDir));
    const prob = await loadProblem(problemName, path.join(REPO_ROOT, "problems"));
    const env =
      readJsonIfExists<EnvCapabilities>(path.join(runDir, "env_capabilities.json")) ??
      (await probeEnvironment({ repoRoot: REPO_ROOT }));
    const telemetry = readJsonIfExists<FabricTelemetry>(path.join(runDir, "fabric", "fabric_state.json"));
    if (!telemetry) throw new Error(`未找到计算工厂状态文件：${path.join(runDir, "fabric", "fabric_state.json")}`);
    const basinGraph = new BasinGraph({ problem: prob, dir: path.join(runDir, "basins") });
    const reportPath = writeRunReport({
      runDir,
      problem: prob,
      env,
      telemetry,
      basinGraph,
      tickets: sci?.tickets ?? [],
    });
    console.log(`已重新生成报告：${reportPath}`);
    return;
  }

  throw new Error(`未知子命令：${cmd}（使用 --help 查看帮助）`);
}

main().catch((err) => {
  console.error(`错误：${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});

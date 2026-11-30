#!/usr/bin/env node
/** libchai-evolve 命令行入口（汉字输入方案多岛 Agent 演化框架，纯 TypeScript）。 */

import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { IslandDB } from "./archive.ts";
import { AgentRegistry, CLIBatchRunner } from "./backends.ts";
import {
  finishGeneration,
  finishSynthesis,
  initOrResumeRun,
  planGeneration,
  planSynthesis,
  runEvolutionWithCLI,
} from "./engine.ts";
import { listProblems, loadProblem } from "./problem.ts";
import type { PersistedState } from "./types.ts";

function printHelp(): void {
  console.log(`libchai-evolve — 汉字输入方案多岛 Agent 演化框架（TypeScript）

用法:
  node src/cli.ts <命令> [选项]

子命令:
  list-problems                 列出 problems/ 下所有已注册的输入方案优化问题
  list-agents                   列出 agents.json / agents.ts 中配置的 Agent 后端
  check-agent <preset>          检查指定 Agent 后端是否已安装并就绪
  run [选项]                    使用 CLI Agent 启动或续跑多岛演化
  report <run_dir>              重新生成并打印某次运行的 EVOLUTION_REPORT.md
  promote <run_dir>             将某次运行的冠军代码同步到问题目标文件
  step <action> [选项]          面向外部编排器（如 antigravity/workflow.py）的机读步进协议

常用 \`run\` 选项:
  -p, --problem <name|dir>      问题名称（problems/ 下目录名）或问题目录路径（必填）
  -a, --agent <preset>          Agent 预设名（claude | codex | dsh | custom）
      --island-agents <csv>     按岛指定异构 Agent（如 claude,codex,dsh）
      --synthesis-agent <name>  最终跨岛融合阶段使用的 Agent 预设
  -i, --islands <N>             并行岛屿数（默认使用 problem.json 全部岛屿）
  -g, --generations <G>         演化代数（默认 3）
      --run-name <name>         自定义运行目录名（保存于 results/<problem>/）
      --resume <run_dir>        断点续跑已有运行目录（支持跨 Agent 续跑）
      --baseline <file>         覆盖起始基线文件路径（相对于问题目录）
      --self-test-budget <sec>  覆盖 Agent 内部自测时间预算
      --stage1-budget <sec>     覆盖级联第一阶段快筛预算（0 表示关闭）
      --full-budget <sec>       覆盖正式评测时间预算
      --seeds <csv>             覆盖正式评测随机种子列表（如 101,202）
      --agent-concurrency <N>   最大并行 Agent 进程数（默认 5）
      --eval-concurrency <N>    最大并行评测进程数
      --synthesis-variants <N>  跨岛融合候选变体数量
      --agents-config <path>    自定义 agents.json 或 agents.ts 路径
      --no-synthesis            跳过最终跨岛融合阶段
      --no-ledger               不写入 results/<problem>/experiments.tsv 台账
      --no-sync                 不自动将冠军代码写回问题 syncTargetFile
`);
}

async function cmdListProblems(): Promise<number> {
  const problems = await listProblems();
  if (problems.length === 0) {
    console.log("No problems found under problems/.");
    return 0;
  }
  console.log(`${"NAME".padEnd(20)} ${"OBJECTIVE".padEnd(26)} ${"ISLANDS".padEnd(8)} TITLE`);
  console.log("-".repeat(86));
  for (const p of problems) {
    const obj = `${p.objective.direction} ${p.objective.metric}`;
    console.log(`${p.name.padEnd(20)} ${obj.padEnd(26)} ${String(p.islands.length).padEnd(8)} ${p.title}`);
  }
  return 0;
}

async function cmdListAgents(agentsConfig?: string): Promise<number> {
  const reg = await AgentRegistry.load(agentsConfig);
  console.log(`Agent config: ${reg.configPath} (default=${reg.defaultAgent})`);
  console.log(`${"PRESET".padEnd(18)} ${"TYPE".padEnd(14)} ${"STATUS".padEnd(8)} DETAILS`);
  console.log("-".repeat(92));
  for (const [name, backend] of Object.entries(reg.backends)) {
    const { ok, message } = backend.checkHealth();
    const label = name + (name === reg.defaultAgent ? " *" : "");
    console.log(`${label.padEnd(18)} ${backend.backendType.padEnd(14)} ${(ok ? "OK" : "MISSING").padEnd(8)} ${message}`);
  }
  return 0;
}

async function cmdCheckAgent(preset: string, agentsConfig?: string): Promise<number> {
  const reg = await AgentRegistry.load(agentsConfig);
  const backend = reg.get(preset);
  const { ok, message } = backend.checkHealth();
  console.log(`[${ok ? "OK" : "FAIL"}] ${preset} (${backend.backendType}): ${message}`);
  return ok ? 0 : 1;
}

async function cmdRun(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      problem: { type: "string", short: "p" },
      agent: { type: "string", short: "a" },
      "island-agents": { type: "string" },
      "synthesis-agent": { type: "string" },
      islands: { type: "string", short: "i" },
      generations: { type: "string", short: "g" },
      "run-name": { type: "string" },
      resume: { type: "string" },
      baseline: { type: "string" },
      "self-test-budget": { type: "string" },
      "stage1-budget": { type: "string" },
      "full-budget": { type: "string" },
      seeds: { type: "string" },
      "agent-concurrency": { type: "string" },
      "eval-concurrency": { type: "string" },
      "synthesis-variants": { type: "string" },
      "agents-config": { type: "string" },
      "no-synthesis": { type: "boolean" },
      "no-ledger": { type: "boolean" },
      "no-sync": { type: "boolean" },
    },
  });

  if (!values.problem) {
    throw new Error("Missing required option: --problem <name|dir>");
  }
  const problem = await loadProblem(values.problem);
  const reg = await AgentRegistry.load(values["agents-config"]);

  const defaultAgent = values.agent || reg.defaultAgent;
  const islandAgents = values["island-agents"]
    ? values["island-agents"].split(",").map((s) => s.trim()).filter(Boolean)
    : [];
  const synthesisAgent = values["synthesis-agent"] || defaultAgent;

  const toCheck = new Set(islandAgents.length > 0 ? islandAgents : [defaultAgent]);
  if (!values["no-synthesis"]) toCheck.add(synthesisAgent);
  for (const name of toCheck) {
    const b = reg.get(name);
    const { ok, message } = b.checkHealth();
    if (!ok) throw new Error(`Agent preset '${name}' is not ready: ${message}`);
  }

  const runner = new CLIBatchRunner(reg, values["agent-concurrency"] ? Number(values["agent-concurrency"]) : 5);
  const db = await runEvolutionWithCLI(
    {
      problem,
      runName: values["run-name"],
      resumeDir: values.resume,
      baselineOverride: values.baseline,
      numIslands: values.islands ? Number(values.islands) : undefined,
      generations: values.generations ? Number(values.generations) : 3,
      defaultAgent,
      islandAgents,
      synthesisAgent,
      agentSelfTestBudget: values["self-test-budget"] ? Number(values["self-test-budget"]) : undefined,
      evalStage1Budget: values["stage1-budget"] ? Number(values["stage1-budget"]) : undefined,
      evalFullBudget: values["full-budget"] ? Number(values["full-budget"]) : undefined,
      evalSeeds: values.seeds,
      maxEvalConcurrency: values["eval-concurrency"] ? Number(values["eval-concurrency"]) : undefined,
      includeSynthesisPhase: !values["no-synthesis"],
      numSynthesisVariants: values["synthesis-variants"] ? Number(values["synthesis-variants"]) : undefined,
      recordToLedger: !values["no-ledger"],
      syncBestToTarget: !values["no-sync"],
    },
    runner,
  );

  const champ = db.globalBest();
  console.log("\n================================================================");
  console.log(`Evolution Complete — Problem: ${problem.name}`);
  console.log(`Run Dir:   ${db.runDir}`);
  console.log(`Report:    ${db.reportPath}`);
  if (db.baseline()?.valid) console.log(`Baseline:  ${db.formatBriefMetrics(db.baseline()!)}`);
  if (champ?.valid) {
    console.log(
      `Champion:  ${champ.id} (${champ.agentName}) | ${champ.algorithmName} | ${db.formatBriefMetrics(champ)}`,
    );
    console.log(`Best Code: ${path.join(db.runDir, "champion", `best_${problem.candidateFilename}`)}`);
  }
  console.log("================================================================");
  return 0;
}

async function loadDbFromRunDir(runDirArg: string, problemOverride?: string): Promise<IslandDB> {
  const runDir = path.resolve(runDirArg);
  const raw = JSON.parse(fs.readFileSync(path.join(runDir, "state.json"), "utf-8")) as PersistedState;
  const problem = await loadProblem(problemOverride || raw.problemName);
  return IslandDB.load(runDir, problem);
}

async function cmdReport(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { problem: { type: "string", short: "p" } },
  });
  if (!positionals[0]) throw new Error("Usage: report <run_dir> [--problem <name>]");
  const db = await loadDbFromRunDir(positionals[0], values.problem);
  const rp = db.writeMarkdownReport();
  process.stdout.write(fs.readFileSync(rp, "utf-8"));
  return 0;
}

async function cmdPromote(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { problem: { type: "string", short: "p" } },
  });
  if (!positionals[0]) throw new Error("Usage: promote <run_dir> [--problem <name>]");
  const db = await loadDbFromRunDir(positionals[0], values.problem);
  const champ = db.syncChampionFiles(true);
  if (!champ) {
    console.error("No valid champion found in run.");
    return 1;
  }
  console.log(
    `Promoted ${champ.id} (${champ.algorithmName}, ${db.formatBriefMetrics(champ)}) -> ${db.problem.syncTargetFile}`,
  );
  return 0;
}

/** Machine-readable step subcommands used by `antigravity/workflow.py` (and any external orchestrator). */
async function cmdStep(argv: string[]): Promise<number> {
  const action = argv[0];
  const rest = argv.slice(1);
  // Send human logs to stderr so stdout is strictly clean JSON!
  const logErr = (msg: string) => console.error(msg);

  if (action === "init") {
    const { values } = parseArgs({
      args: rest,
      options: {
        problem: { type: "string", short: "p" },
        "run-name": { type: "string" },
        resume: { type: "string" },
        baseline: { type: "string" },
        islands: { type: "string" },
        generations: { type: "string" },
        agent: { type: "string" },
        "self-test-budget": { type: "string" },
        "stage1-budget": { type: "string" },
        "full-budget": { type: "string" },
        seeds: { type: "string" },
        "eval-concurrency": { type: "string" },
        "synthesis-variants": { type: "string" },
        "no-synthesis": { type: "boolean" },
        "no-ledger": { type: "boolean" },
        "no-sync": { type: "boolean" },
      },
    });
    if (!values.problem) throw new Error("step init requires --problem");
    const problem = await loadProblem(values.problem);
    const db = await initOrResumeRun(
      {
        problem,
        runName: values["run-name"],
        resumeDir: values.resume,
        baselineOverride: values.baseline,
        numIslands: values.islands ? Number(values.islands) : undefined,
        generations: values.generations ? Number(values.generations) : 3,
        defaultAgent: values.agent || "antigravity",
        synthesisAgent: values.agent || "antigravity",
        agentSelfTestBudget: values["self-test-budget"] ? Number(values["self-test-budget"]) : undefined,
        evalStage1Budget: values["stage1-budget"] ? Number(values["stage1-budget"]) : undefined,
        evalFullBudget: values["full-budget"] ? Number(values["full-budget"]) : undefined,
        evalSeeds: values.seeds,
        maxEvalConcurrency: values["eval-concurrency"] ? Number(values["eval-concurrency"]) : undefined,
        includeSynthesisPhase: !values["no-synthesis"],
        numSynthesisVariants: values["synthesis-variants"] ? Number(values["synthesis-variants"]) : undefined,
        recordToLedger: !values["no-ledger"],
        syncBestToTarget: !values["no-sync"],
      },
      logErr,
    );
    const base = db.baseline();
    console.log(
      JSON.stringify({
        runDir: db.runDir,
        reportPath: db.reportPath,
        statePath: db.statePath,
        problemName: db.problem.name,
        candidateFilename: db.problem.candidateFilename,
        completedGenerations: db.completedGenerations,
        totalGenerations: db.config.generations,
        synthesisCompleted: db.synthesisCompleted,
        includeSynthesisPhase: db.config.includeSynthesisPhase,
        baselineSummary: base ? db.formatBriefMetrics(base) : "",
      }),
    );
    return 0;
  }

  if (action === "plan-gen") {
    const { values } = parseArgs({
      args: rest,
      options: {
        "run-dir": { type: "string" },
        gen: { type: "string" },
        "inline-json": { type: "boolean" },
      },
    });
    if (!values["run-dir"] || !values.gen) throw new Error("step plan-gen requires --run-dir and --gen");
    const db = await loadDbFromRunDir(values["run-dir"]);
    const batch = planGeneration(db, Number(values.gen), () => Boolean(values["inline-json"]), logErr);
    console.log(
      JSON.stringify({
        phaseLabel: batch.phaseLabel,
        tasks: batch.tasks.map(({ prompt: _omit, ...t }) => t),
      }),
    );
    return 0;
  }

  if (action === "finish-gen") {
    const { values } = parseArgs({
      args: rest,
      options: { "run-dir": { type: "string" }, gen: { type: "string" } },
    });
    if (!values["run-dir"] || !values.gen) throw new Error("step finish-gen requires --run-dir and --gen");
    const db = await loadDbFromRunDir(values["run-dir"]);
    const champ = await finishGeneration(db, Number(values.gen), logErr);
    console.log(
      JSON.stringify({
        championId: champ?.id ?? null,
        championSummary: champ ? db.formatBriefMetrics(champ) : "",
        reportPath: db.reportPath,
      }),
    );
    return 0;
  }

  if (action === "plan-synthesis") {
    const { values } = parseArgs({
      args: rest,
      options: { "run-dir": { type: "string" }, "inline-json": { type: "boolean" } },
    });
    if (!values["run-dir"]) throw new Error("step plan-synthesis requires --run-dir");
    const db = await loadDbFromRunDir(values["run-dir"]);
    const batch = planSynthesis(db, () => Boolean(values["inline-json"]), logErr);
    console.log(
      JSON.stringify(
        batch
          ? { phaseLabel: batch.phaseLabel, tasks: batch.tasks.map(({ prompt: _omit, ...t }) => t) }
          : { phaseLabel: "", tasks: [] },
      ),
    );
    return 0;
  }

  if (action === "finish-synthesis") {
    const { values } = parseArgs({
      args: rest,
      options: { "run-dir": { type: "string" } },
    });
    if (!values["run-dir"]) throw new Error("step finish-synthesis requires --run-dir");
    const db = await loadDbFromRunDir(values["run-dir"]);
    const champ = await finishSynthesis(db, logErr);
    console.log(
      JSON.stringify({
        championId: champ?.id ?? null,
        championAlgorithm: champ?.algorithmName ?? "",
        championSummary: champ ? db.formatBriefMetrics(champ) : "",
        bestCodePath: path.join(db.runDir, "champion", `best_${db.problem.candidateFilename}`),
        reportPath: db.reportPath,
      }),
    );
    return 0;
  }

  throw new Error(`Unknown step action: ${action}`);
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv[0] === "-h" || argv[0] === "--help") {
    printHelp();
    return 0;
  }

  const cmd = argv[0];
  const rest = argv.slice(1);
  if (cmd === "list-problems") return await cmdListProblems();
  if (cmd === "list-agents") {
    const { values } = parseArgs({ args: rest, options: { "agents-config": { type: "string" } } });
    return await cmdListAgents(values["agents-config"]);
  }
  if (cmd === "check-agent") {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: { "agents-config": { type: "string" } },
    });
    if (!positionals[0]) throw new Error("Usage: check-agent <preset>");
    return await cmdCheckAgent(positionals[0], values["agents-config"]);
  }
  if (cmd === "run") return await cmdRun(rest);
  if (cmd === "report") return await cmdReport(rest);
  if (cmd === "promote") return await cmdPromote(rest);
  if (cmd === "step") return await cmdStep(rest);

  console.error(`Unknown command: ${cmd}`);
  printHelp();
  return 1;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });

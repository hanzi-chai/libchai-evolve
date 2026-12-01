#!/usr/bin/env bun
/** libchai-evolve v3 命令行入口（方案无关自适应多岛元演化框架，纯 TypeScript / Bun）。 */

import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { IslandDB } from "./archive.ts";
import { AgentRegistry, CLIBatchRunner } from "./backends.ts";
import {
  finishBootstrap,
  finishGeneration,
  finishMetaDirector,
  finishScout,
  finishSynthesis,
  initOrResumeRun,
  planBootstrap,
  planGeneration,
  planMetaDirector,
  planScout,
  planSynthesis,
  runEvolutionWithCLI,
} from "./engine.ts";
import { listProblems, loadProblem } from "./problem.ts";
import type { EvolutionMode, PersistedState } from "./types.ts";
import { writeJsonAtomic } from "./utils.ts";
import { formatVerificationSummary, scoreSolutionFile, verifyCandidate } from "./verifier.ts";

function printHelp(): void {
  console.log(`libchai-evolve v3 — 汉字输入方案自适应多岛元演化框架（TypeScript）

用法:
  bun src/cli.ts <命令> [选项]

子命令:
  list-problems                 列出 problems/ 下所有已注册的问题定义
  list-agents                   列出 agents.json / agents.ts 中配置的 Agent 后端
  check-agent <preset>          检查指定 Agent 后端是否已安装并就绪
  verify <problem> [选项]       编译、按多种子运行候选算法并调用问题评分器客观验证
  score <problem> <solution>    仅调用问题评分器对单个解文件核验约束并计算目标统计
  run [选项]                    使用 CLI Agent 启动或续跑元演化
  report <run_dir>              重新生成并打印某次运行的 EVOLUTION_REPORT.md
  promote <run_dir>             将某次运行的冠军代码同步到问题 syncTargetFile
  step <action> [选项]          面向外部编排器（如 antigravity/workflow.py）的机读步进协议

常用 \`verify\` 选项:
  --algorithm <file>            待验证的候选算法文件路径（必填，别名 --candidate）
  --time-budget <sec>           单次运行时间预算秒数（默认采用问题 fullBudget）
  --seeds <csv>                 随机种子列表，逗号分隔（默认 101）
  --threads <N>                 求解器线程数（默认 1）
  --json-out <file>             可选，输出完整 JSON 验证报告路径
  --save-artifact <file>        可选，保存最优种子解文件路径（别名 --save-mapping）
  --no-policy                   可选，跳过候选代码静态合规策略检查

常用 \`run\` 选项:
  -p, --problem <name|dir>      问题名称（problems/ 下目录名）或问题目录路径（必填）
      --mode <adaptive|fixed>   演化模式：adaptive（默认，自适应停滞/换血/收敛）或 fixed（固定代数）
  -i, --islands <N>             并行岛屿数（默认 4，由 Scout Agent 自主规划）
  -g, --generations <G>         fixed 模式的目标代数（传入且未指定 --mode 时自动采用 fixed 模式）
      --min-generations <M>     adaptive 模式下允许最早收敛停止的最小代数（默认 2）
      --max-generations <M>     adaptive 模式下的最大安全代数上限（默认 8）
      --refresh-patience <K>    连续多少代无统计显著进展触发强制范式换血（默认 2）
      --stop-patience <K>       换血后连续多少代无进展且新颖度低则自适应收敛（默认 2）
      --max-refreshes <R>       单次运行最多允许的强制范式换血次数（默认 1）
      --epsilon <val>           主目标显著进步的最小绝对阈值（默认 0.25）
      --migration-interval <K>  跨岛迁入间隔代数（默认 2，避免过早趋同）
      --line-soft-limit <N>     反膨胀代码行数软上限（默认 2200）
      --line-hard-limit <N>     反膨胀代码行数硬上限，超出直接拒收（默认 3500）
      --zero-baseline           强制忽略问题参考基线，由 Phase 0B 从零构建初始求解器
      --baseline <file>         指定外部参考基线路径（相对于问题目录）
  -a, --agent <preset>          默认 Agent 预设名（claude | codex | dsh | custom）
      --island-agents <csv>     按岛指定异构 Agent（如 claude,codex,dsh）
      --meta-agent <name>       Scout 与 Meta-Director 使用的 Agent 预设
      --synthesis-agent <name>  最终跨岛融合阶段使用的 Agent 预设
      --run-name <name>         自定义运行目录名（保存于 results/<problem>/）
      --resume <run_dir>        断点续跑已有运行目录（支持跨 Agent 续跑）
      --self-test-budget <sec>  覆盖 Agent 配对 A/B 自测时间预算
      --stage1-budget <sec>     覆盖级联第一阶段快筛预算（0 表示关闭）
      --full-budget <sec>       覆盖官方正式验证时间预算
      --seeds <csv>             覆盖官方正式验证随机种子列表（如 101,202,303,404）
      --agent-concurrency <N>   最大并行 Agent 进程数（默认 5）
      --eval-concurrency <N>    最大并行验证进程数
      --synthesis-variants <N>  最终融合候选变体数量（默认 2）
      --agents-config <path>    自定义 agents.json 或 agents.ts 路径
      --no-synthesis            跳过最终跨岛融合阶段
      --no-ledger               不写入 results/<problem>/experiments.tsv 台账
      --sync-best               将冠军代码自动写回问题 syncTargetFile（默认关闭）
`);
}

function parseMode(val?: string): EvolutionMode | undefined {
  if (!val) return undefined;
  if (val === "fixed" || val === "adaptive") return val;
  throw new Error(`非法演化模式 --mode=${val}，仅支持 fixed 或 adaptive`);
}

async function cmdListProblems(): Promise<number> {
  const problems = await listProblems();
  if (problems.length === 0) {
    console.log("problems/ 目录下暂未找到任何问题定义。");
    return 0;
  }
  console.log(
    `${"问题名".padEnd(18)} ${"主目标".padEnd(26)} ${"预置基线".padEnd(8)} ${"预置岛屿".padEnd(8)} 标题`,
  );
  console.log("-".repeat(92));
  for (const p of problems) {
    const obj = `${p.objective.direction} ${p.objective.metric}`;
    const hasBase = p.baselineFile ? "有" : "无(零启动)";
    const islStr = p.islands.length > 0 ? String(p.islands.length) : "动态(Scout)";
    console.log(
      `${p.name.padEnd(18)} ${obj.padEnd(26)} ${hasBase.padEnd(10)} ${islStr.padEnd(12)} ${p.title}`,
    );
  }
  return 0;
}

async function cmdListAgents(agentsConfig?: string): Promise<number> {
  const reg = await AgentRegistry.load(agentsConfig);
  console.log(`Agent 配置文件: ${reg.configPath}（默认=${reg.defaultAgent}）`);
  console.log(`${"PRESET".padEnd(18)} ${"TYPE".padEnd(14)} ${"STATUS".padEnd(8)} DETAILS`);
  console.log("-".repeat(92));
  for (const [name, backend] of Object.entries(reg.backends)) {
    const { ok, message } = backend.checkHealth();
    const label = name + (name === reg.defaultAgent ? " *" : "");
    console.log(
      `${label.padEnd(18)} ${backend.backendType.padEnd(14)} ${(ok ? "OK" : "MISSING").padEnd(8)} ${message}`,
    );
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

async function cmdVerify(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      problem: { type: "string", short: "p" },
      algorithm: { type: "string" },
      candidate: { type: "string" },
      "time-budget": { type: "string" },
      seeds: { type: "string", default: "101" },
      threads: { type: "string", default: "1" },
      "json-out": { type: "string" },
      "save-artifact": { type: "string" },
      "save-mapping": { type: "string" },
      "no-policy": { type: "boolean" },
    },
  });

  const problemRef = values.problem || positionals[0];
  if (!problemRef) {
    throw new Error("用法：verify <problem> --algorithm <file> [--time-budget 60] [--seeds 101]");
  }
  const candidateRef = values.algorithm || values.candidate;
  if (!candidateRef) {
    throw new Error("缺少必填参数：--algorithm <file>");
  }

  const problem = await loadProblem(problemRef);
  const timeBudget = values["time-budget"] ? Number(values["time-budget"]) : problem.verifier.fullBudget;
  if (!Number.isFinite(timeBudget) || timeBudget <= 0) {
    throw new Error(`非法时间预算：--time-budget=${values["time-budget"]}`);
  }
  const seeds = (values.seeds || "101")
    .split(",")
    .map((s) => Number(s.trim()))
    .filter(Number.isFinite);
  const threads = Number(values.threads ?? "1");
  const saveTarget = values["save-artifact"] || values["save-mapping"];

  const report = await verifyCandidate({
    problem,
    candidatePath: path.resolve(candidateRef),
    timeBudget,
    seeds: seeds.length > 0 ? seeds : [101],
    threads: Number.isFinite(threads) && threads >= 1 ? threads : 1,
    saveArtifactTo: saveTarget ? path.resolve(saveTarget) : null,
    checkPolicy: !values["no-policy"],
  });

  if (values["json-out"]) {
    writeJsonAtomic(path.resolve(values["json-out"]), report);
  }
  console.log(report.summary || formatVerificationSummary(problem, report));
  return report.valid ? 0 : 1;
}

async function cmdScore(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      problem: { type: "string", short: "p" },
    },
  });
  const problemRef = values.problem || positionals[0];
  const solutionRef = values.problem ? positionals[0] : positionals[1];
  if (!problemRef || !solutionRef) {
    throw new Error("用法：score <problem> <solution_file>");
  }

  const problem = await loadProblem(problemRef);
  const res = await scoreSolutionFile(problem, solutionRef);
  if (!res.valid) {
    console.error(`解非法：${res.error ?? "未知错误"}`);
    return 1;
  }
  console.log(JSON.stringify(res, null, 2));
  return 0;
}

async function cmdRun(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      problem: { type: "string", short: "p" },
      mode: { type: "string" },
      agent: { type: "string", short: "a" },
      "island-agents": { type: "string" },
      "meta-agent": { type: "string" },
      "synthesis-agent": { type: "string" },
      islands: { type: "string", short: "i" },
      generations: { type: "string", short: "g" },
      "min-generations": { type: "string" },
      "max-generations": { type: "string" },
      "refresh-patience": { type: "string" },
      "stop-patience": { type: "string" },
      "max-refreshes": { type: "string" },
      epsilon: { type: "string" },
      "migration-interval": { type: "string" },
      "line-soft-limit": { type: "string" },
      "line-hard-limit": { type: "string" },
      "zero-baseline": { type: "boolean" },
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
      "sync-best": { type: "boolean" },
      "no-sync": { type: "boolean" },
    },
  });

  if (!values.problem) {
    throw new Error("缺少必填参数：--problem <name|dir>");
  }
  const problem = await loadProblem(values.problem);
  const reg = await AgentRegistry.load(values["agents-config"]);

  const defaultAgent = values.agent || reg.defaultAgent;
  const islandAgents = values["island-agents"]
    ? values["island-agents"]
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [];
  const metaAgent = values["meta-agent"] || defaultAgent;
  const synthesisAgent = values["synthesis-agent"] || defaultAgent;

  const toCheck = new Set(islandAgents.length > 0 ? islandAgents : [defaultAgent]);
  toCheck.add(metaAgent);
  if (!values["no-synthesis"]) toCheck.add(synthesisAgent);
  for (const name of toCheck) {
    const b = reg.get(name);
    const { ok, message } = b.checkHealth();
    if (!ok) throw new Error(`Agent 预设 '${name}' 未就绪：${message}`);
  }

  const runner = new CLIBatchRunner(
    reg,
    values["agent-concurrency"] ? Number(values["agent-concurrency"]) : 5,
  );
  const db = await runEvolutionWithCLI(
    {
      problem,
      runName: values["run-name"],
      resumeDir: values.resume,
      baselineOverride: values.baseline,
      zeroBaseline: Boolean(values["zero-baseline"]),
      mode: parseMode(values.mode),
      numIslands: values.islands ? Number(values.islands) : undefined,
      generations: values.generations ? Number(values.generations) : undefined,
      minGenerations: values["min-generations"] ? Number(values["min-generations"]) : undefined,
      maxGenerations: values["max-generations"] ? Number(values["max-generations"]) : undefined,
      refreshPatience: values["refresh-patience"] ? Number(values["refresh-patience"]) : undefined,
      stopPatience: values["stop-patience"] ? Number(values["stop-patience"]) : undefined,
      maxRefreshes: values["max-refreshes"] ? Number(values["max-refreshes"]) : undefined,
      improvementEpsilon: values.epsilon ? Number(values.epsilon) : undefined,
      migrationInterval: values["migration-interval"] ? Number(values["migration-interval"]) : undefined,
      codeLineSoftLimit: values["line-soft-limit"] ? Number(values["line-soft-limit"]) : undefined,
      codeLineHardLimit: values["line-hard-limit"] ? Number(values["line-hard-limit"]) : undefined,
      defaultAgent,
      islandAgents,
      metaAgent,
      synthesisAgent,
      agentSelfTestBudget: values["self-test-budget"] ? Number(values["self-test-budget"]) : undefined,
      evalStage1Budget: values["stage1-budget"] ? Number(values["stage1-budget"]) : undefined,
      evalFullBudget: values["full-budget"] ? Number(values["full-budget"]) : undefined,
      evalSeeds: values.seeds,
      maxEvalConcurrency: values["eval-concurrency"] ? Number(values["eval-concurrency"]) : undefined,
      includeSynthesisPhase: !values["no-synthesis"],
      numSynthesisVariants: values["synthesis-variants"] ? Number(values["synthesis-variants"]) : undefined,
      recordToLedger: !values["no-ledger"],
      syncBestToTarget: Boolean(values["sync-best"]) && !values["no-sync"],
    },
    runner,
  );

  const champ = db.globalBest();
  console.log("\n================================================================");
  console.log(`Meta-Evolve 演化完成 — 问题: ${problem.name}（模式: ${db.config.mode}）`);
  console.log(`运行目录:  ${db.runDir}`);
  console.log(`演化报告:  ${db.reportPath}`);
  console.log(
    `已完成代数: ${db.completedGenerations} / 上限 ${db.config.maxGenerations} | 换血次数: ${db.refreshCount}`,
  );
  if (db.stoppedEarly) console.log(`自适应停止: ${db.stopReason}`);
  const base = db.baseline();
  if (base?.valid) console.log(`初始基线:  ${db.formatBriefMetrics(base)}`);
  if (champ?.valid) {
    console.log(
      `全局冠军:  ${champ.id} (${champ.agentName}) | ${champ.algorithmName} | ${db.formatBriefMetrics(champ)}`,
    );
    console.log(`冠军代码:  ${path.join(db.runDir, "champion", `best_${problem.candidateFilename}`)}`);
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
  if (!positionals[0]) throw new Error("用法：report <run_dir> [--problem <name>]");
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
  if (!positionals[0]) throw new Error("用法：promote <run_dir> [--problem <name>]");
  const db = await loadDbFromRunDir(positionals[0], values.problem);
  if (!db.problem.syncTargetFile) {
    console.error("该问题未配置 syncTargetFile，冠军代码已保存在 run_dir/champion/ 下。");
    return 1;
  }
  const champ = db.syncChampionFiles(true);
  if (!champ) {
    console.error("本次运行中未找到有效冠军。");
    return 1;
  }
  console.log(
    `已同步冠军 ${champ.id}（${champ.algorithmName}，${db.formatBriefMetrics(champ)}）-> ${db.problem.syncTargetFile}`,
  );
  return 0;
}

/** 面向外部编排器（antigravity/workflow.py 等）的机读步进协议：日志走 stderr，纯 JSON 走 stdout */
async function cmdStep(argv: string[]): Promise<number> {
  const action = argv[0];
  const rest = argv.slice(1);
  const logErr = (msg: string) => console.error(msg);

  if (action === "init") {
    const { values } = parseArgs({
      args: rest,
      options: {
        problem: { type: "string", short: "p" },
        mode: { type: "string" },
        "run-name": { type: "string" },
        resume: { type: "string" },
        baseline: { type: "string" },
        "zero-baseline": { type: "boolean" },
        islands: { type: "string" },
        generations: { type: "string" },
        "min-generations": { type: "string" },
        "max-generations": { type: "string" },
        "refresh-patience": { type: "string" },
        "stop-patience": { type: "string" },
        "max-refreshes": { type: "string" },
        epsilon: { type: "string" },
        "migration-interval": { type: "string" },
        "line-soft-limit": { type: "string" },
        "line-hard-limit": { type: "string" },
        agent: { type: "string" },
        "meta-agent": { type: "string" },
        "self-test-budget": { type: "string" },
        "stage1-budget": { type: "string" },
        "full-budget": { type: "string" },
        seeds: { type: "string" },
        "eval-concurrency": { type: "string" },
        "synthesis-variants": { type: "string" },
        "no-synthesis": { type: "boolean" },
        "no-ledger": { type: "boolean" },
        "sync-best": { type: "boolean" },
        "no-sync": { type: "boolean" },
      },
    });
    if (!values.problem) throw new Error("step init 缺少 --problem");
    const problem = await loadProblem(values.problem);
    const db = await initOrResumeRun(
      {
        problem,
        mode: parseMode(values.mode),
        runName: values["run-name"],
        resumeDir: values.resume,
        baselineOverride: values.baseline,
        zeroBaseline: Boolean(values["zero-baseline"]),
        numIslands: values.islands ? Number(values.islands) : undefined,
        generations: values.generations ? Number(values.generations) : undefined,
        minGenerations: values["min-generations"] ? Number(values["min-generations"]) : undefined,
        maxGenerations: values["max-generations"] ? Number(values["max-generations"]) : undefined,
        refreshPatience: values["refresh-patience"] ? Number(values["refresh-patience"]) : undefined,
        stopPatience: values["stop-patience"] ? Number(values["stop-patience"]) : undefined,
        maxRefreshes: values["max-refreshes"] ? Number(values["max-refreshes"]) : undefined,
        improvementEpsilon: values.epsilon ? Number(values.epsilon) : undefined,
        migrationInterval: values["migration-interval"] ? Number(values["migration-interval"]) : undefined,
        codeLineSoftLimit: values["line-soft-limit"] ? Number(values["line-soft-limit"]) : undefined,
        codeLineHardLimit: values["line-hard-limit"] ? Number(values["line-hard-limit"]) : undefined,
        defaultAgent: values.agent || "antigravity",
        metaAgent: values["meta-agent"] || values.agent || "antigravity",
        synthesisAgent: values.agent || "antigravity",
        agentSelfTestBudget: values["self-test-budget"] ? Number(values["self-test-budget"]) : undefined,
        evalStage1Budget: values["stage1-budget"] ? Number(values["stage1-budget"]) : undefined,
        evalFullBudget: values["full-budget"] ? Number(values["full-budget"]) : undefined,
        evalSeeds: values.seeds,
        maxEvalConcurrency: values["eval-concurrency"] ? Number(values["eval-concurrency"]) : undefined,
        includeSynthesisPhase: !values["no-synthesis"],
        numSynthesisVariants: values["synthesis-variants"] ? Number(values["synthesis-variants"]) : undefined,
        recordToLedger: !values["no-ledger"],
        syncBestToTarget: Boolean(values["sync-best"]) && !values["no-sync"],
      },
      logErr,
    );
    console.log(
      JSON.stringify({
        runDir: db.runDir,
        reportPath: db.reportPath,
        statePath: db.statePath,
        problemName: db.problem.name,
        candidateFilename: db.problem.candidateFilename,
        mode: db.config.mode,
        scoutCompleted: db.scoutCompleted,
        bootstrapCompleted: db.bootstrapCompleted,
        completedGenerations: db.completedGenerations,
        generations: db.config.generations,
        maxGenerations: db.config.maxGenerations,
        stoppedEarly: db.stoppedEarly,
        synthesisCompleted: db.synthesisCompleted,
        includeSynthesisPhase: db.config.includeSynthesisPhase,
      }),
    );
    return 0;
  }

  if (action === "plan-scout") {
    const { values } = parseArgs({
      args: rest,
      options: { "run-dir": { type: "string" }, "inline-json": { type: "boolean" } },
    });
    if (!values["run-dir"]) throw new Error("step plan-scout 缺少 --run-dir");
    const db = await loadDbFromRunDir(values["run-dir"]);
    const batch = planScout(db, () => Boolean(values["inline-json"]), logErr);
    console.log(
      JSON.stringify(
        batch
          ? { phaseLabel: batch.phaseLabel, tasks: batch.tasks.map(({ prompt: _omit, ...t }) => t) }
          : { phaseLabel: "", tasks: [] },
      ),
    );
    return 0;
  }

  if (action === "finish-scout") {
    const { values } = parseArgs({
      args: rest,
      options: { "run-dir": { type: "string" } },
    });
    if (!values["run-dir"]) throw new Error("step finish-scout 缺少 --run-dir");
    const db = await loadDbFromRunDir(values["run-dir"]);
    const specs = finishScout(db, logErr);
    console.log(
      JSON.stringify({
        islandsCount: specs.length,
        islandSlugs: specs.map((s) => s.slug),
        hypothesesCount: db.hypothesesBacklog.length,
      }),
    );
    return 0;
  }

  if (action === "plan-bootstrap") {
    const { values } = parseArgs({
      args: rest,
      options: { "run-dir": { type: "string" }, "inline-json": { type: "boolean" } },
    });
    if (!values["run-dir"]) throw new Error("step plan-bootstrap 缺少 --run-dir");
    const db = await loadDbFromRunDir(values["run-dir"]);
    const batch = planBootstrap(db, () => Boolean(values["inline-json"]), logErr);
    console.log(
      JSON.stringify(
        batch
          ? { phaseLabel: batch.phaseLabel, tasks: batch.tasks.map(({ prompt: _omit, ...t }) => t) }
          : { phaseLabel: "", tasks: [] },
      ),
    );
    return 0;
  }

  if (action === "finish-bootstrap") {
    const { values } = parseArgs({
      args: rest,
      options: { "run-dir": { type: "string" } },
    });
    if (!values["run-dir"]) throw new Error("step finish-bootstrap 缺少 --run-dir");
    const db = await loadDbFromRunDir(values["run-dir"]);
    const base = await finishBootstrap(db, logErr);
    console.log(
      JSON.stringify({
        baselineId: base.id,
        valid: base.valid,
        baselineSummary: db.formatBriefMetrics(base),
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
    if (!values["run-dir"] || !values.gen) throw new Error("step plan-gen 缺少 --run-dir 或 --gen");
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
    if (!values["run-dir"] || !values.gen) throw new Error("step finish-gen 缺少 --run-dir 或 --gen");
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

  if (action === "plan-meta") {
    const { values } = parseArgs({
      args: rest,
      options: {
        "run-dir": { type: "string" },
        gen: { type: "string" },
        "inline-json": { type: "boolean" },
      },
    });
    if (!values["run-dir"] || !values.gen) throw new Error("step plan-meta 缺少 --run-dir 或 --gen");
    const db = await loadDbFromRunDir(values["run-dir"]);
    const batch = planMetaDirector(db, Number(values.gen), () => Boolean(values["inline-json"]), logErr);
    console.log(
      JSON.stringify({
        phaseLabel: batch.phaseLabel,
        tasks: batch.tasks.map(({ prompt: _omit, ...t }) => t),
      }),
    );
    return 0;
  }

  if (action === "finish-meta") {
    const { values } = parseArgs({
      args: rest,
      options: { "run-dir": { type: "string" }, gen: { type: "string" } },
    });
    if (!values["run-dir"] || !values.gen) throw new Error("step finish-meta 缺少 --run-dir 或 --gen");
    const db = await loadDbFromRunDir(values["run-dir"]);
    const res = finishMetaDirector(db, Number(values.gen), logErr);
    console.log(JSON.stringify(res));
    return 0;
  }

  if (action === "plan-synthesis") {
    const { values } = parseArgs({
      args: rest,
      options: { "run-dir": { type: "string" }, "inline-json": { type: "boolean" } },
    });
    if (!values["run-dir"]) throw new Error("step plan-synthesis 缺少 --run-dir");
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
    if (!values["run-dir"]) throw new Error("step finish-synthesis 缺少 --run-dir");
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

  throw new Error(`未知的 step 动作：${action}`);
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
    if (!positionals[0]) throw new Error("用法：check-agent <preset>");
    return await cmdCheckAgent(positionals[0], values["agents-config"]);
  }
  if (cmd === "verify") return await cmdVerify(rest);
  if (cmd === "score") return await cmdScore(rest);
  if (cmd === "run") return await cmdRun(rest);
  if (cmd === "report") return await cmdReport(rest);
  if (cmd === "promote") return await cmdPromote(rest);
  if (cmd === "step") return await cmdStep(rest);

  console.error(`未知命令：${cmd}`);
  printHelp();
  return 1;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(`错误: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });

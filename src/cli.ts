#!/usr/bin/env bun
/** libchai-evolve v3 命令行入口（方案无关自适应多岛元演化框架，纯 TypeScript / Bun）。 */

import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { IslandDB } from "./archive.ts";
import { AgentRegistry, CLIBatchRunner } from "./backends.ts";
import {
  buildStepLiveContext,
  computeAlgorithmStageBudgets,
  computeStageSchedule,
  finishBootstrap,
  finishGeneration,
  finishMetaDirector,
  finishScout,
  finishSynthesis,
  getFoundryDaemonPaths,
  initOrResumeRun,
  isFoundryDaemonAlive,
  planBootstrap,
  planGeneration,
  planMetaDirector,
  planScout,
  planSynthesis,
  recordBatchTaskClocks,
  runEvolutionWithCLI,
  runFoundryDaemon,
  runStandaloneSolve,
  updateFoundryDaemonCommand,
} from "./engine.ts";
import { listProblems, loadProblem } from "./problem.ts";
import type { FoundryAlgoRole } from "./solution-foundry.ts";
import { SolutionPool } from "./solution-pool.ts";
import type { EvolutionGoal, EvolutionMode, PersistedState, SolutionPoolState } from "./types.ts";
import { formatDurationSecs, parseDurationSecs, readJsonIfExists, writeJsonAtomic } from "./utils.ts";
import { formatVerificationSummary, scoreSolutionFile, verifyCandidate } from "./verifier.ts";

function printHelp(): void {
  console.log(`libchai-evolve v3 — 汉字输入方案自适应多岛元演化与多核极限求解框架（TypeScript）

用法:
  bun src/cli.ts <命令> [选项]

子命令:
  list-problems                 列出 problems/ 下所有已注册的问题定义
  list-agents                   列出 agents.json / agents.ts 中配置的 Agent 后端
  check-agent <preset>          检查指定 Agent 后端是否已安装并就绪
  verify <problem> [选项]       编译、按多种子运行候选算法并调用问题评分器客观验证
  score <problem> <solution>    仅调用问题评分器对单个解文件核验约束并计算目标统计
  run [选项]                    启动或续跑元演化（支持 --goal algorithm 与 --goal solution 双目标）
  solve <problem> [选项]        使用已有演化算法组合启动多核解池协同求解（无需 Agent）
  report <run_dir>              重新生成并打印某次运行的 EVOLUTION_REPORT.md
  promote <run_dir>             将某次运行的冠军代码同步到问题 syncTargetFile
  step <action> [选项]          面向外部编排器（如 antigravity/workflow.py）的机读步进协议

常用 \`verify\` 选项:
  --algorithm <file>            待验证的候选算法文件路径（必填，别名 --candidate）
  --time-budget <sec>           单次运行时间预算秒数（默认采用问题 fullBudget）
  --seeds <csv>                 随机种子列表，逗号分隔（默认 101）
  --threads <N>                 求解器线程数（默认 1）
  --seed-concurrency <N>        多种子并行验证度（默认 1）
  --init <file>                 可选，传入初始解文件验证 --init 热启动精修能力
  --json-out <file>             可选，输出完整 JSON 验证报告路径
  --save-artifact <file>        可选，保存最优种子解文件路径（别名 --save-mapping）
  --no-policy                   可选，跳过候选代码静态合规策略检查

常用 \`run\` 选项:
  -p, --problem <name|dir>      问题名称（problems/ 下目录名）或问题目录路径（必填）
      --goal <algorithm|solution> 终极目标：algorithm（冷启动算法探索，默认）或 solution（限定总预算找极致最优解）
      --wall-budget <duration>  总墙钟预算（solution 模式核心参数，如 3600、30m、1h、24h）
      --cores <N>               总可用 CPU 核数预算（如 16、24；solution 模式下驱动多核解池工厂）
      --sprint-ratio <0..0.5>   solution 模式下最后全核纯冲刺期占总预算比例（默认 0.2）
      --pool-size <N>           solution 模式下多样化精英解池容量（默认 24）
      --allow-multithread       solution 模式下放宽候选算法 std::thread 策略限制（默认关闭，推荐进程级多核）
      --mode <adaptive|fixed>   演化模式：adaptive（默认，自适应停滞/换血/收敛）或 fixed（固定代数）
  -i, --islands <N>             并行岛屿数（默认 4，由 Scout Agent 自主规划）
  -g, --generations <G>         fixed 模式的目标代数（传入且未指定 --mode 时自动采用 fixed 模式）
      --min-generations <M>     adaptive 模式下允许最早收敛停止的最小代数（默认 2）
      --max-generations <M>     adaptive 模式下的最大安全代数上限（默认 8；solution 默认 12）
      --refresh-patience <K>    连续多少代无统计显著进展触发强制范式换血（默认 2）
      --stop-patience <K>       换血后连续多少代无进展且新颖度低则自适应收敛（默认 2）
      --max-refreshes <R>       单次运行最多允许的强制范式换血次数（默认 1；solution 默认 3）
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

常用 \`solve\` 选项:
  --algorithms <csv>            逗号分隔的一个或多个候选求解器文件路径（别名 --algorithm）
  --from-run <run_dir>          自动导入某次演化运行目录的精英算法与已有解池
  --init <csv>                  可选，逗号分隔的初始解文件路径
  --cores <N>                   使用 CPU 核数（默认 8）
  --wall-budget <duration>      总墙钟时间预算（默认 30m，支持 3600 / 1h / 24h）
  --pool-size <N>               精英解池容量（默认 24）
  --out-dir <dir>               可选，求解结果输出目录
`);
}

function parseMode(val?: string): EvolutionMode | undefined {
  if (!val) return undefined;
  if (val === "fixed" || val === "adaptive") return val;
  throw new Error(`非法演化模式 --mode=${val}，仅支持 fixed 或 adaptive`);
}

function parseGoal(val?: string): EvolutionGoal | undefined {
  if (!val) return undefined;
  if (val === "algorithm" || val === "solution") return val;
  throw new Error(`非法演化目标 --goal=${val}，仅支持 algorithm 或 solution`);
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
      "seed-concurrency": { type: "string" },
      init: { type: "string" },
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
  const seedConcurrency = values["seed-concurrency"] ? Number(values["seed-concurrency"]) : 1;
  const saveTarget = values["save-artifact"] || values["save-mapping"];

  const report = await verifyCandidate({
    problem,
    candidatePath: path.resolve(candidateRef),
    timeBudget,
    seeds: seeds.length > 0 ? seeds : [101],
    threads: Number.isFinite(threads) && threads >= 1 ? threads : 1,
    seedConcurrency: Number.isFinite(seedConcurrency) && seedConcurrency >= 1 ? seedConcurrency : 1,
    initSolutionPath: values.init ? path.resolve(values.init) : null,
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
      goal: { type: "string" },
      "wall-budget": { type: "string" },
      cores: { type: "string" },
      "sprint-ratio": { type: "string" },
      "pool-size": { type: "string" },
      "allow-multithread": { type: "boolean" },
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
      goal: parseGoal(values.goal),
      wallBudgetSecs: values["wall-budget"] ? parseDurationSecs(values["wall-budget"]) : undefined,
      cores: values.cores ? Number(values.cores) : undefined,
      sprintRatio: values["sprint-ratio"] ? Number(values["sprint-ratio"]) : undefined,
      poolSize: values["pool-size"] ? Number(values["pool-size"]) : undefined,
      allowMultithread: Boolean(values["allow-multithread"]),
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
  const poolState = readJsonIfExists<SolutionPoolState>(path.join(db.runDir, "solutions", "pool.json"));
  console.log("\n================================================================");
  console.log(`Meta-Evolve 完成 — 问题: ${problem.name}（goal=${db.config.goal}, mode=${db.config.mode}）`);
  console.log(`运行目录:  ${db.runDir}`);
  console.log(`演化报告:  ${db.reportPath}`);
  console.log(
    `已完成代数: ${db.completedGenerations} / 上限 ${db.config.maxGenerations} | 换血次数: ${db.refreshCount}`,
  );
  if (db.stoppedEarly) console.log(`自适应停止: ${db.stopReason}`);
  if (poolState && poolState.bestObjective !== null && poolState.solutions.length > 0) {
    const bestSol = poolState.solutions[0];
    const artName = problem.verifier.artifactFilename ?? "best_solution.txt";
    console.log(
      `全局最优解: ${bestSol.objective}（${bestSol.id} | 来源=${bestSol.sourceAlgorithmId}/${bestSol.sourceMode} | @${formatDurationSecs(bestSol.elapsedWallSecs)}）`,
    );
    console.log(`冠军解文件: ${path.join(db.runDir, "champion", artName)}`);
    if (db.foundrySummary) {
      console.log(
        `多核求解统计: ${db.foundrySummary.totalWorkersRuns} 次求解 | 累计 CPU ${formatDurationSecs(db.foundrySummary.totalCpuSecs)} | 墙钟 ${formatDurationSecs(db.foundrySummary.wallElapsedSecs)}`,
      );
    }
  }
  const base = db.baseline();
  if (base?.valid) console.log(`初始基线:  ${db.formatBriefMetrics(base)}`);
  if (champ?.valid) {
    console.log(
      `算法冠军:  ${champ.id} (${champ.agentName}) | ${champ.algorithmName} | ${db.formatBriefMetrics(champ)}`,
    );
    console.log(`冠军代码:  ${path.join(db.runDir, "champion", `best_${problem.candidateFilename}`)}`);
  }
  console.log("================================================================");
  return 0;
}

async function cmdSolve(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      problem: { type: "string", short: "p" },
      algorithms: { type: "string" },
      algorithm: { type: "string" },
      "from-run": { type: "string" },
      init: { type: "string" },
      cores: { type: "string", default: "8" },
      "wall-budget": { type: "string", default: "30m" },
      "pool-size": { type: "string", default: "24" },
      "out-dir": { type: "string" },
    },
  });

  const problemRef = values.problem || positionals[0];
  if (!problemRef) {
    throw new Error(
      "用法：solve <problem> [--algorithms a.rs,b.rs | --from-run <run_dir>] --cores 16 --wall-budget 1h",
    );
  }
  const problem = await loadProblem(problemRef);
  const algoCsv = values.algorithms || values.algorithm || "";
  const algorithmPaths = algoCsv
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const initPaths = (values.init || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const cores = Math.max(1, Number(values.cores ?? "8"));
  const wallBudgetSecs = parseDurationSecs(values["wall-budget"] ?? "30m");
  const poolSize = Math.max(4, Number(values["pool-size"] ?? "24"));

  const res = await runStandaloneSolve({
    problem,
    algorithmPaths,
    fromRunDir: values["from-run"],
    initSolutionPaths: initPaths,
    wallBudgetSecs,
    cores,
    poolSize,
    outDir: values["out-dir"],
  });

  const best = res.pool.bestSolution();
  console.log("\n================================================================");
  console.log(
    `独立多核求解完成 — 问题: ${problem.name}（${cores} 核 × ${formatDurationSecs(wallBudgetSecs)}）`,
  );
  console.log(`输出目录:   ${res.outDir}`);
  if (best) {
    console.log(
      `全局最优解: ${best.objective}（${best.id} | 来源=${best.sourceAlgorithmId}/${best.sourceMode} | @${formatDurationSecs(best.elapsedWallSecs)}）`,
    );
    console.log(`冠军解文件: ${res.pool.championArtifactPath}`);
  }
  console.log(
    `求解统计:   ${res.summary.totalWorkersRuns} 次任务 | 累计 CPU ${formatDurationSecs(res.summary.totalCpuSecs)} | 在池 ${res.pool.size} 个不同盆地解`,
  );
  console.log("================================================================");
  return best ? 0 : 1;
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

/** 根据 db 与可选 timeoutScale 计算 step 协议下的阶段预算与墙钟信息 */
function resolveStepSchedule(db: IslandDB, timeoutScale = 1.0) {
  const isSolution = db.config.goal === "solution";
  const cores = Math.max(1, db.config.cores);
  const reserveCores = cores >= 8 ? 4 : cores >= 4 ? 2 : 1;
  const bgCores = Math.max(1, cores - reserveCores);
  const evalCores = Math.max(1, Math.min(4, Math.floor(cores / 3)));

  if (isSolution) {
    const wall = db.config.wallBudgetSecs ?? 3600;
    const sched = computeStageSchedule(wall, db.config.sprintRatio, timeoutScale);
    return {
      isSolution: true,
      cores,
      bgCores,
      evalCores,
      sprintReserveSecs: sched.sprintReserveSecs,
      scoutTimeoutSecs: sched.scoutTimeoutSecs,
      bootstrapTimeoutSecs: sched.bootstrapTimeoutSecs,
      islandTimeoutSecs: sched.islandTimeoutSecs,
      metaTimeoutSecs: sched.metaTimeoutSecs,
      synthesisTimeoutSecs: sched.synthesisTimeoutSecs,
    };
  }
  const algo = computeAlgorithmStageBudgets(timeoutScale, db.config.wallBudgetSecs);
  return {
    isSolution: false,
    cores,
    bgCores,
    evalCores,
    sprintReserveSecs: 0,
    ...algo,
  };
}

function buildStepRunTiming(
  db: IslandDB,
  sprintReserveSecs: number,
): { startedAtMs: number; deadlineAtMs?: number; sprintReserveSecs: number } {
  const startedAtMs = db.startedAtMs ?? Date.now();
  const deadlineAtMs =
    db.deadlineAtMs ?? (db.config.wallBudgetSecs ? startedAtMs + db.config.wallBudgetSecs * 1000 : undefined);
  return { startedAtMs, deadlineAtMs, sprintReserveSecs };
}

function makeStepSolutionPool(db: IslandDB): SolutionPool | undefined {
  if (db.config.goal !== "solution") return undefined;
  const useInbox = isFoundryDaemonAlive(db.runDir);
  return new SolutionPool({
    runDir: db.runDir,
    problem: db.problem,
    poolSize: db.config.poolSize,
    inboxDir: useInbox ? getFoundryDaemonPaths(db.runDir).inboxDir : undefined,
  });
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
        goal: { type: "string" },
        "wall-budget": { type: "string" },
        cores: { type: "string" },
        "sprint-ratio": { type: "string" },
        "pool-size": { type: "string" },
        "allow-multithread": { type: "boolean" },
        "timeout-scale": { type: "string" },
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
        goal: parseGoal(values.goal),
        wallBudgetSecs: values["wall-budget"] ? parseDurationSecs(values["wall-budget"]) : undefined,
        cores: values.cores ? Number(values.cores) : undefined,
        sprintRatio: values["sprint-ratio"] ? Number(values["sprint-ratio"]) : undefined,
        poolSize: values["pool-size"] ? Number(values["pool-size"]) : undefined,
        allowMultithread: Boolean(values["allow-multithread"]),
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

    const timeoutScale = values["timeout-scale"] ? Number(values["timeout-scale"]) : 1.0;
    const sched = resolveStepSchedule(
      db,
      Number.isFinite(timeoutScale) && timeoutScale > 0 ? timeoutScale : 1.0,
    );
    const startedAtMs = db.startedAtMs ?? Date.now();
    const deadlineAtMs =
      db.deadlineAtMs ??
      (db.config.wallBudgetSecs ? startedAtMs + db.config.wallBudgetSecs * 1000 : undefined);
    db.startedAtMs = startedAtMs;
    if (deadlineAtMs !== undefined) db.deadlineAtMs = deadlineAtMs;
    db.save();

    console.log(
      JSON.stringify({
        runDir: db.runDir,
        reportPath: db.reportPath,
        statePath: db.statePath,
        problemName: db.problem.name,
        candidateFilename: db.problem.candidateFilename,
        goal: db.config.goal,
        wallBudgetSecs: db.config.wallBudgetSecs ?? null,
        cores: db.config.cores,
        bgCores: sched.bgCores,
        evalCores: sched.evalCores,
        sprintRatio: db.config.sprintRatio,
        sprintReserveSecs: sched.sprintReserveSecs,
        startedAtMs,
        deadlineAtMs: deadlineAtMs ?? null,
        schedule: {
          scoutTimeoutSecs: sched.scoutTimeoutSecs,
          bootstrapTimeoutSecs: sched.bootstrapTimeoutSecs,
          islandTimeoutSecs: sched.islandTimeoutSecs,
          metaTimeoutSecs: sched.metaTimeoutSecs,
          synthesisTimeoutSecs: sched.synthesisTimeoutSecs,
        },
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
      options: {
        "run-dir": { type: "string" },
        "inline-json": { type: "boolean" },
        "stage-budget": { type: "string" },
        "timeout-scale": { type: "string" },
      },
    });
    if (!values["run-dir"]) throw new Error("step plan-scout 缺少 --run-dir");
    const db = await loadDbFromRunDir(values["run-dir"]);
    const scale = values["timeout-scale"] ? Number(values["timeout-scale"]) : 1.0;
    const sched = resolveStepSchedule(db, Number.isFinite(scale) && scale > 0 ? scale : 1.0);
    const stageCap = values["stage-budget"]
      ? Math.max(60, Number(values["stage-budget"]))
      : sched.scoutTimeoutSecs;
    const batch = planScout(db, () => Boolean(values["inline-json"]), logErr, stageCap);
    if (batch) {
      recordBatchTaskClocks(
        db,
        batch.tasks,
        batch.phaseLabel,
        stageCap,
        buildStepRunTiming(db, sched.sprintReserveSecs),
      );
    }
    console.log(
      JSON.stringify(
        batch
          ? {
              phaseLabel: batch.phaseLabel,
              stageBudgetSecs: stageCap,
              tasks: batch.tasks.map(({ prompt: _omit, ...t }) => t),
            }
          : { phaseLabel: "", stageBudgetSecs: stageCap, tasks: [] },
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
      options: {
        "run-dir": { type: "string" },
        "inline-json": { type: "boolean" },
        "stage-budget": { type: "string" },
        "timeout-scale": { type: "string" },
        "retry-hint": { type: "string" },
        "reset-bootstrap": { type: "boolean" },
      },
    });
    if (!values["run-dir"]) throw new Error("step plan-bootstrap 缺少 --run-dir");
    const db = await loadDbFromRunDir(values["run-dir"]);
    if (values["reset-bootstrap"]) {
      db.bootstrapCompleted = false;
      db.save();
    }
    const scale = values["timeout-scale"] ? Number(values["timeout-scale"]) : 1.0;
    const sched = resolveStepSchedule(db, Number.isFinite(scale) && scale > 0 ? scale : 1.0);
    const stageCap = values["stage-budget"]
      ? Math.max(60, Number(values["stage-budget"]))
      : sched.bootstrapTimeoutSecs;
    const batch = planBootstrap(
      db,
      () => Boolean(values["inline-json"]),
      logErr,
      stageCap,
      values["retry-hint"] || undefined,
    );
    if (batch) {
      recordBatchTaskClocks(
        db,
        batch.tasks,
        batch.phaseLabel,
        stageCap,
        buildStepRunTiming(db, sched.sprintReserveSecs),
      );
    }
    console.log(
      JSON.stringify(
        batch
          ? {
              phaseLabel: batch.phaseLabel,
              stageBudgetSecs: stageCap,
              tasks: batch.tasks.map(({ prompt: _omit, ...t }) => t),
            }
          : { phaseLabel: "", stageBudgetSecs: stageCap, tasks: [] },
      ),
    );
    return 0;
  }

  if (action === "finish-bootstrap") {
    const { values } = parseArgs({
      args: rest,
      options: {
        "run-dir": { type: "string" },
        "seed-concurrency": { type: "string" },
      },
    });
    if (!values["run-dir"]) throw new Error("step finish-bootstrap 缺少 --run-dir");
    const db = await loadDbFromRunDir(values["run-dir"]);
    const pool = makeStepSolutionPool(db);
    const seedConc = values["seed-concurrency"] ? Number(values["seed-concurrency"]) : undefined;
    const base = await finishBootstrap(db, logErr, {
      pool,
      startedAtMs: db.startedAtMs,
      seedConcurrency: seedConc && Number.isFinite(seedConc) ? Math.max(1, seedConc) : undefined,
    });
    if (db.config.goal === "solution" && base.valid) {
      updateFoundryDaemonCommand(db.runDir, { bumpSyncDb: true });
    }
    console.log(
      JSON.stringify({
        baselineId: base.id,
        valid: base.valid,
        error: base.error,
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
        "stage-budget": { type: "string" },
        "timeout-scale": { type: "string" },
      },
    });
    if (!values["run-dir"] || !values.gen) throw new Error("step plan-gen 缺少 --run-dir 或 --gen");
    const db = await loadDbFromRunDir(values["run-dir"]);
    const scale = values["timeout-scale"] ? Number(values["timeout-scale"]) : 1.0;
    const sched = resolveStepSchedule(db, Number.isFinite(scale) && scale > 0 ? scale : 1.0);
    const stageCap = values["stage-budget"]
      ? Math.max(60, Number(values["stage-budget"]))
      : sched.islandTimeoutSecs;
    const liveCtx = await buildStepLiveContext(db);
    const batch = planGeneration(
      db,
      Number(values.gen),
      () => Boolean(values["inline-json"]),
      logErr,
      liveCtx,
      stageCap,
    );
    recordBatchTaskClocks(
      db,
      batch.tasks,
      batch.phaseLabel,
      stageCap,
      buildStepRunTiming(db, sched.sprintReserveSecs),
    );
    console.log(
      JSON.stringify({
        phaseLabel: batch.phaseLabel,
        stageBudgetSecs: stageCap,
        bestObjective: liveCtx?.bestObjective ?? null,
        tasks: batch.tasks.map(({ prompt: _omit, ...t }, idx) => ({
          ...t,
          individualId: batch.individuals[idx]?.id ?? t.taskId,
          islandSlug: batch.individuals[idx]?.islandSlug ?? "",
          islandMode: db.specs.find((s) => s.idx === batch.individuals[idx]?.islandIdx)?.mode ?? "explore",
        })),
      }),
    );
    return 0;
  }

  if (action === "finish-gen") {
    const { values } = parseArgs({
      args: rest,
      options: {
        "run-dir": { type: "string" },
        gen: { type: "string" },
        "seed-concurrency": { type: "string" },
      },
    });
    if (!values["run-dir"] || !values.gen) throw new Error("step finish-gen 缺少 --run-dir 或 --gen");
    const db = await loadDbFromRunDir(values["run-dir"]);
    const pool = makeStepSolutionPool(db);
    const seedConc = values["seed-concurrency"] ? Number(values["seed-concurrency"]) : undefined;
    const champ = await finishGeneration(db, Number(values.gen), logErr, {
      pool,
      startedAtMs: db.startedAtMs,
      seedConcurrency: seedConc && Number.isFinite(seedConc) ? Math.max(1, seedConc) : undefined,
    });
    if (db.config.goal === "solution") {
      updateFoundryDaemonCommand(db.runDir, { bumpSyncDb: true });
    }
    console.log(
      JSON.stringify({
        championId: champ?.id ?? null,
        championSummary: champ ? db.formatBriefMetrics(champ) : "",
        bestPoolObjective: pool?.bestObjective ?? null,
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
        "stage-budget": { type: "string" },
        "timeout-scale": { type: "string" },
      },
    });
    if (!values["run-dir"] || !values.gen) throw new Error("step plan-meta 缺少 --run-dir 或 --gen");
    const db = await loadDbFromRunDir(values["run-dir"]);
    const scale = values["timeout-scale"] ? Number(values["timeout-scale"]) : 1.0;
    const sched = resolveStepSchedule(db, Number.isFinite(scale) && scale > 0 ? scale : 1.0);
    const stageCap = values["stage-budget"]
      ? Math.max(60, Number(values["stage-budget"]))
      : sched.metaTimeoutSecs;
    const liveCtx = await buildStepLiveContext(db);
    const batch = planMetaDirector(
      db,
      Number(values.gen),
      () => Boolean(values["inline-json"]),
      logErr,
      liveCtx,
      stageCap,
    );
    recordBatchTaskClocks(
      db,
      batch.tasks,
      batch.phaseLabel,
      stageCap,
      buildStepRunTiming(db, sched.sprintReserveSecs),
    );
    console.log(
      JSON.stringify({
        phaseLabel: batch.phaseLabel,
        stageBudgetSecs: stageCap,
        bestObjective: liveCtx?.bestObjective ?? null,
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
      options: {
        "run-dir": { type: "string" },
        "inline-json": { type: "boolean" },
        "stage-budget": { type: "string" },
        "timeout-scale": { type: "string" },
      },
    });
    if (!values["run-dir"]) throw new Error("step plan-synthesis 缺少 --run-dir");
    const db = await loadDbFromRunDir(values["run-dir"]);
    const scale = values["timeout-scale"] ? Number(values["timeout-scale"]) : 1.0;
    const sched = resolveStepSchedule(db, Number.isFinite(scale) && scale > 0 ? scale : 1.0);
    const stageCap = values["stage-budget"]
      ? Math.max(60, Number(values["stage-budget"]))
      : sched.synthesisTimeoutSecs;
    const liveCtx = await buildStepLiveContext(db);
    const batch = planSynthesis(db, () => Boolean(values["inline-json"]), logErr, liveCtx, stageCap);
    if (batch) {
      recordBatchTaskClocks(
        db,
        batch.tasks,
        batch.phaseLabel,
        stageCap,
        buildStepRunTiming(db, sched.sprintReserveSecs),
      );
    }
    console.log(
      JSON.stringify(
        batch
          ? {
              phaseLabel: batch.phaseLabel,
              stageBudgetSecs: stageCap,
              tasks: batch.tasks.map(({ prompt: _omit, ...t }) => t),
            }
          : { phaseLabel: "", stageBudgetSecs: stageCap, tasks: [] },
      ),
    );
    return 0;
  }

  if (action === "finish-synthesis") {
    const { values } = parseArgs({
      args: rest,
      options: {
        "run-dir": { type: "string" },
        "seed-concurrency": { type: "string" },
      },
    });
    if (!values["run-dir"]) throw new Error("step finish-synthesis 缺少 --run-dir");
    const db = await loadDbFromRunDir(values["run-dir"]);
    const pool = makeStepSolutionPool(db);
    const seedConc = values["seed-concurrency"] ? Number(values["seed-concurrency"]) : undefined;
    const champ = await finishSynthesis(db, logErr, {
      pool,
      startedAtMs: db.startedAtMs,
      seedConcurrency: seedConc && Number.isFinite(seedConc) ? Math.max(1, seedConc) : undefined,
    });
    if (db.config.goal === "solution") {
      updateFoundryDaemonCommand(db.runDir, { bumpSyncDb: true });
    }
    console.log(
      JSON.stringify({
        championId: champ?.id ?? null,
        championAlgorithm: champ?.algorithmName ?? "",
        championSummary: champ ? db.formatBriefMetrics(champ) : "",
        bestCodePath: path.join(db.runDir, "champion", `best_${db.problem.candidateFilename}`),
        bestPoolObjective: pool?.bestObjective ?? null,
        reportPath: db.reportPath,
      }),
    );
    return 0;
  }

  if (action === "foundry-daemon") {
    const { values } = parseArgs({
      args: rest,
      options: {
        "run-dir": { type: "string" },
        "timeout-scale": { type: "string" },
      },
    });
    if (!values["run-dir"]) throw new Error("step foundry-daemon 缺少 --run-dir");
    const db = await loadDbFromRunDir(values["run-dir"]);
    const scale = values["timeout-scale"] ? Number(values["timeout-scale"]) : 1.0;
    const summary = await runFoundryDaemon(db, Number.isFinite(scale) && scale > 0 ? scale : 1.0, logErr);
    console.log(JSON.stringify(summary));
    return 0;
  }

  if (action === "foundry-control") {
    const { values } = parseArgs({
      args: rest,
      options: {
        "run-dir": { type: "string" },
        cores: { type: "string" },
        sprint: { type: "boolean" },
        stop: { type: "boolean" },
        "sync-db": { type: "boolean" },
        "stream-id": { type: "string" },
        "stream-name": { type: "string" },
        "stream-code": { type: "string" },
        "stream-role": { type: "string" },
      },
    });
    if (!values["run-dir"]) throw new Error("step foundry-control 缺少 --run-dir");
    const roleRaw = values["stream-role"];
    const role: FoundryAlgoRole =
      roleRaw === "breaker" || roleRaw === "refine" || roleRaw === "explore" ? roleRaw : "general";
    const next = updateFoundryDaemonCommand(values["run-dir"], {
      targetCores: values.cores ? Number(values.cores) : undefined,
      sprintMode: values.sprint !== undefined ? Boolean(values.sprint) : undefined,
      stop: values.stop !== undefined ? Boolean(values.stop) : undefined,
      bumpSyncDb: Boolean(values["sync-db"]),
      addStreamedCandidate:
        values["stream-id"] && values["stream-code"]
          ? {
              id: values["stream-id"],
              name: values["stream-name"] || values["stream-id"],
              codePath: path.resolve(values["stream-code"]),
              role,
            }
          : undefined,
    });
    console.log(JSON.stringify(next));
    return 0;
  }

  if (action === "finalize") {
    const { values } = parseArgs({
      args: rest,
      options: {
        "run-dir": { type: "string" },
        "stop-reason": { type: "string" },
      },
    });
    if (!values["run-dir"]) throw new Error("step finalize 缺少 --run-dir");
    const db = await loadDbFromRunDir(values["run-dir"]);
    db.runCompleted = true;
    if (values["stop-reason"]) db.stopReason = values["stop-reason"];
    else if (!db.stopReason) {
      db.stopReason = `已完成全部演化代数（G${db.completedGenerations}）`;
    }
    db.syncChampionFiles(db.config.syncBestToTarget);
    db.save();
    db.writeMarkdownReport();
    const champ = db.globalBest();
    const poolState = readJsonIfExists<SolutionPoolState>(path.join(db.runDir, "solutions", "pool.json"));
    console.log(
      JSON.stringify({
        championId: champ?.id ?? null,
        championSummary: champ ? db.formatBriefMetrics(champ) : "",
        bestCodePath: path.join(db.runDir, "champion", `best_${db.problem.candidateFilename}`),
        bestPoolObjective: poolState?.bestObjective ?? null,
        championArtifactPath:
          poolState && poolState.bestObjective !== null
            ? path.join(db.runDir, "champion", db.problem.verifier.artifactFilename ?? "best_solution.txt")
            : null,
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
  if (cmd === "solve") return await cmdSolve(rest);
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

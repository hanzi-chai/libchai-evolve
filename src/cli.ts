#!/usr/bin/env bun
/** libchai-evolve v3 命令行入口（方案无关自适应多岛元演化框架，纯 TypeScript / Bun）。 */

import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { IslandDB } from "./archive.ts";
import { AgentRegistry, CLIBatchRunner, workflowRegistry } from "./backends.ts";
import { runEvolutionWithCLI, runStandaloneSolve } from "./engine.ts";
import { listProblems, loadProblem } from "./problem.ts";
import { SOLUTION_FILENAME, scoreSolutionFile } from "./solution.ts";
import type { EvolutionMode, PersistedState, SolutionPoolState } from "./types.ts";
import {
  formatDurationSecs,
  parseDurationSecs,
  parseLogBudgetLevels,
  readJsonIfExists,
  writeJsonAtomic,
} from "./utils.ts";
import { formatVerificationSummary, verifyCandidate } from "./verifier.ts";

function printHelp(): void {
  console.log(`libchai-evolve v3 — 汉字输入方案自适应多岛元演化与多核极限求解框架（TypeScript）

用法:
  libchai-evolve <命令> [选项]

子命令:
  list-problems                 列出 problems/ 下所有已注册的问题定义
  list-agents                   列出 agents.json / agents.ts 中配置的 Agent 后端
  check-agent <preset>          检查指定 Agent 后端是否已安装并就绪
  verify <problem> [选项]       编译、按多种子运行候选算法并调用问题评分器客观验证
  score <problem> <solution>    仅调用问题评分器对单个解文件核验约束并计算目标统计
  run [选项]                    在限定的核数与墙钟内演化并寻找最优解
  solve <problem> [选项]        使用已有演化算法组合启动多核解池协同求解（无需 Agent）
  report <run_dir>              重新生成并打印某次运行的 EVOLUTION_REPORT.md
  step run [选项]              由外部 Agent 执行相同的限时演化流程（JSONL 协议）

目标选项（run、solve、verify、score 通用）:
  --targets <指标[:min|max]=参考值,...>  选择目标、方向与软参考值，默认最小化全部 objectives

常用 \`verify\` 选项:
  --algorithm <file>            待验证的候选算法文件路径（必填，别名 --candidate）
  --time-budget <log2_csv>      以 1 分钟为零点 R0 的 2 进制对数时间级别（60*2^k 秒，如 -3=7.5s, -2=15s, -1=30s, 0=1m, 1=2m；支持逗号分隔多时长如 -2,-1,0，默认 0）
  --seeds <csv>                 随机种子列表，逗号分隔（默认 101）
  --threads <N>                 求解器线程数（默认 1）
  --seed-concurrency <N>        多种子并行验证度（默认 1）
  --init <file>                 可选，传入初始解文件验证 --init 热启动精修能力
  --json-out <file>             可选，输出完整 JSON 验证报告路径
  --save-artifact <file>        可选，保存一个前沿代表解，并将逐种子解存至同名 .seeds 目录（别名 --save-mapping）
  --no-policy                   可选，跳过候选代码静态合规策略检查

常用 \`run\` 选项:
  -p, --problem <name|dir>      问题名称（problems/ 下目录名）或问题目录路径（必填）
      --wall-budget <duration>  总墙钟预算（默认 1h，如 3600、30m、1h、24h）
      --cores <N>               总可用 CPU 核数预算（如 16、24）
      --sprint-ratio <0..0.5>   终局纯收割尾窗占总预算比例（默认 0.12）
      --pool-size <N>           多样化精英解池容量（默认 24）
      --import-runs <dir_csv>   可选，从任意多个历史运行目录客观导入精英解法与已验算解（保留零知识演化）
      --allow-multithread       放宽候选算法 std::thread 策略限制（默认关闭，推荐进程级多核）
      --mode <adaptive|fixed>   演化模式：adaptive（默认，自适应停滞/换血/收敛）或 fixed（固定代数）
  -i, --islands <N>             并行岛屿数（默认 4，由 Scout Agent 自主规划）
  -g, --generations <G>         fixed 模式的目标代数（传入且未指定 --mode 时自动采用 fixed 模式）
      --min-generations <M>     adaptive 模式下允许最早收敛停止的最小代数（默认 2）
      --max-generations <M>     adaptive 模式下的最大安全代数上限（两小时默认 12）
      --refresh-patience <K>    连续多少代无统计显著进展触发强制范式换血（默认 2）
      --stop-patience <K>       换血后连续多少代无进展且新颖度低则自适应收敛（默认 2）
      --max-refreshes <R>       单次运行最多允许的强制范式换血次数（默认 3）
      --migration-interval <K>  跨岛迁入间隔代数（默认 2，避免过早趋同）
      --line-soft-limit <N>     反膨胀代码行数软上限（默认 2200）
      --line-hard-limit <N>     反膨胀代码行数硬上限，超出直接拒收（默认 3500）
      --zero-baseline           强制忽略问题参考基线，由 Phase 0B 从零构建初始求解器
      --baseline <file>         指定外部参考基线路径（相对于问题目录）
  -a, --agent <preset>          默认 Agent 预设名（claude | codex | dsh）
      --island-agents <csv>     按岛指定异构 Agent（如 claude,codex,dsh）
      --meta-agent <name>       Scout 与 Meta-Director 使用的 Agent 预设
      --synthesis-agent <name>  最终跨岛融合阶段使用的 Agent 预设
      --run-name <name>         自定义运行目录名（保存于 results/<problem>/）
      --resume <run_dir>        断点续跑已有运行目录（支持跨 Agent 续跑）
      --self-test-budget <sec>  覆盖 Agent 快速自测时间预算
      --full-budget <sec>       覆盖官方正式验证时间预算
      --seeds <csv>             覆盖官方正式验证随机种子列表（如 101,202,303,404）
      --agent-concurrency <N>   最大并行 Agent 进程数（默认 5）
      --eval-concurrency <N>    最大并行验证进程数
      --synthesis-variants <N>  最终融合候选变体数量（默认 2）
      --agents-config <path>    自定义 agents.json 或 agents.ts 路径
      --no-synthesis            跳过最终跨岛融合阶段
      --no-ledger               不写入 results/<problem>/experiments.jsonl 台账

常用 \`solve\` 选项:
  --algorithms <csv>            逗号分隔的一个或多个候选求解器文件路径（别名 --algorithm）
  --from-run <dir_csv>          自动导入一个或多个历史演化运行目录的精英算法与已有解池（逗号分隔）
  --init-from-run <dir_csv>     可选，仅从历史运行目录导入初始解池（不导入其算法）
  --init <csv>                  可选，逗号分隔的初始解文件路径
  --cold-ratio <0..1>           可选，指定冷启动比例（如 1.0=纯冷启、0.5=冷热各半；默认自适应）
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

async function cmdListProblems(): Promise<number> {
  const problems = await listProblems();
  if (problems.length === 0) {
    console.log("problems/ 目录下暂未找到任何问题定义。");
    return 0;
  }
  for (const p of problems) {
    console.log(`${p.name}\t${p.title}`);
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
  // 允许负数对数参数直接以 `--time-budget -2,-1,0` 形式传入（node:util parseArgs 默认将 `-` 开头的值视为新选项）
  const normalizedArgv: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const cur = argv[i];
    if (cur === "--time-budget" && i + 1 < argv.length && /^-\d/.test(argv[i + 1])) {
      normalizedArgv.push(`--time-budget=${argv[i + 1]}`);
      i += 1;
    } else {
      normalizedArgv.push(cur);
    }
  }
  const { values, positionals } = parseArgs({
    args: normalizedArgv,
    allowPositionals: true,
    options: {
      problem: { type: "string", short: "p" },
      targets: { type: "string" },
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
    throw new Error("用法：verify <problem> --algorithm <file> [--time-budget 0 或 -2,-1,0] [--seeds 101]");
  }
  const candidateRef = values.algorithm || values.candidate;
  if (!candidateRef) {
    throw new Error("缺少必填参数：--algorithm <file>");
  }

  const problem = await loadProblem(problemRef, values.targets);
  const rawLevels = parseLogBudgetLevels(values["time-budget"] ?? "0");
  const uniqueLevels = Array.from(new Set(rawLevels)).sort((a, b) => a - b);
  const primaryLevel = uniqueLevels[uniqueLevels.length - 1];
  const extraBudgetLevels = uniqueLevels.slice(0, -1);

  const seeds = (values.seeds || "101")
    .split(",")
    .map((s) => Number(s.trim()))
    .filter(Number.isFinite);
  const resolvedSeeds = seeds.length > 0 ? seeds : [101];
  const threads = Number(values.threads ?? "1");
  const defaultConc =
    uniqueLevels.length > 1 || resolvedSeeds.length > 1
      ? Math.min(4, resolvedSeeds.length + extraBudgetLevels.length)
      : 1;
  const seedConcurrency = values["seed-concurrency"] ? Number(values["seed-concurrency"]) : defaultConc;
  const saveTarget = values["save-artifact"] || values["save-mapping"];

  // 岛屿自测与后台、正式评测共用本次运行的核许可。独立 verify 由调用方给定并发。
  let coreBudget: { runDir: string; cores: number } | undefined;
  let ancestor = path.dirname(path.resolve(candidateRef));
  while (ancestor !== path.dirname(ancestor)) {
    const stored = readJsonIfExists<PersistedState>(path.join(ancestor, "state.json"));
    if (stored?.problemName === problem.name && stored.config?.cores) {
      coreBudget = { runDir: ancestor, cores: stored.config.cores };
      break;
    }
    ancestor = path.dirname(ancestor);
  }
  const report = await verifyCandidate({
    coreBudget,
    problem,
    candidatePath: path.resolve(candidateRef),
    timeBudgetLevel: primaryLevel,
    extraBudgetLevels,
    seeds: resolvedSeeds,
    threads: Number.isFinite(threads) && threads >= 1 ? threads : 1,
    seedConcurrency: Number.isFinite(seedConcurrency) && seedConcurrency >= 1 ? seedConcurrency : 1,
    initSolutionPath: values.init ? path.resolve(values.init) : null,
    saveArtifactTo: saveTarget ? path.resolve(saveTarget) : null,
    collectAllArtifactsDir: saveTarget ? path.resolve(saveTarget) + ".seeds" : undefined,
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
      targets: { type: "string" },
    },
  });
  const problemRef = values.problem || positionals[0];
  const solutionRef = values.problem ? positionals[0] : positionals[1];
  if (!problemRef || !solutionRef) {
    throw new Error("用法：score <problem> <solution_file>");
  }

  const problem = await loadProblem(problemRef, values.targets);
  const res = await scoreSolutionFile(problem, solutionRef);
  if (!res.valid) {
    console.error(`解非法：${res.error ?? "未知错误"}`);
    return 1;
  }
  console.log(JSON.stringify(res, null, 2));
  return 0;
}

/** `run` 与 `step init` 共用的演化运行参数表 */
const SHARED_RUN_CLI_OPTIONS = {
  targets: { type: "string" as const },
  problem: { type: "string" as const, short: "p" },
  "wall-budget": { type: "string" as const },
  cores: { type: "string" as const },
  "sprint-ratio": { type: "string" as const },
  "pool-size": { type: "string" as const },
  "import-runs": { type: "string" as const },
  "allow-multithread": { type: "boolean" as const },
  mode: { type: "string" as const },
  agent: { type: "string" as const, short: "a" },
  "island-agents": { type: "string" as const },
  "meta-agent": { type: "string" as const },
  "synthesis-agent": { type: "string" as const },
  islands: { type: "string" as const, short: "i" },
  generations: { type: "string" as const, short: "g" },
  "min-generations": { type: "string" as const },
  "max-generations": { type: "string" as const },
  "refresh-patience": { type: "string" as const },
  "stop-patience": { type: "string" as const },
  "max-refreshes": { type: "string" as const },
  "migration-interval": { type: "string" as const },
  "line-soft-limit": { type: "string" as const },
  "line-hard-limit": { type: "string" as const },
  "zero-baseline": { type: "boolean" as const },
  "run-name": { type: "string" as const },
  resume: { type: "string" as const },
  baseline: { type: "string" as const },
  "self-test-budget": { type: "string" as const },
  "full-budget": { type: "string" as const },
  seeds: { type: "string" as const },
  "eval-concurrency": { type: "string" as const },
  "synthesis-variants": { type: "string" as const },
  "no-synthesis": { type: "boolean" as const },
  "no-ledger": { type: "boolean" as const },
};

function buildRunOptionsFromValues(
  values: Record<string, string | boolean | undefined>,
  problem: Awaited<ReturnType<typeof loadProblem>>,
  agents: { defaultAgent: string; islandAgents?: string[]; metaAgent: string; synthesisAgent: string },
) {
  const num = (k: string) => (typeof values[k] === "string" ? Number(values[k]) : undefined);
  const str = (k: string) => (typeof values[k] === "string" ? values[k] : undefined);
  return {
    problem,
    wallBudgetSecs: str("wall-budget") ? parseDurationSecs(str("wall-budget") as string) : undefined,
    cores: num("cores"),
    sprintRatio: num("sprint-ratio"),
    poolSize: num("pool-size"),
    importRuns: str("import-runs")
      ?.split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    allowMultithread: Boolean(values["allow-multithread"]),
    runName: str("run-name"),
    resumeDir: str("resume"),
    baselineOverride: str("baseline"),
    zeroBaseline: Boolean(values["zero-baseline"]),
    mode: parseMode(str("mode")),
    numIslands: num("islands"),
    generations: num("generations"),
    minGenerations: num("min-generations"),
    maxGenerations: num("max-generations"),
    refreshPatience: num("refresh-patience"),
    stopPatience: num("stop-patience"),
    maxRefreshes: num("max-refreshes"),
    migrationInterval: num("migration-interval"),
    codeLineSoftLimit: num("line-soft-limit"),
    codeLineHardLimit: num("line-hard-limit"),
    defaultAgent: agents.defaultAgent,
    islandAgents: agents.islandAgents,
    metaAgent: agents.metaAgent,
    synthesisAgent: agents.synthesisAgent,
    agentSelfTestBudget: num("self-test-budget"),
    evalFullBudget: num("full-budget"),
    evalSeeds: str("seeds"),
    maxEvalConcurrency: num("eval-concurrency"),
    includeSynthesisPhase: !values["no-synthesis"],
    numSynthesisVariants: num("synthesis-variants"),
    recordToLedger: !values["no-ledger"],
  };
}

async function cmdRun(argv: string[], external = false): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      ...SHARED_RUN_CLI_OPTIONS,
      "agent-concurrency": { type: "string" },
      ...(external ? { "timeout-scale": { type: "string" as const } } : {}),
      "agents-config": { type: "string" },
    },
  });

  if (!values.problem) {
    throw new Error("缺少必填参数：--problem <name|dir>");
  }
  const problem = await loadProblem(values.problem, values.targets);
  const bridge = external ? workflowRegistry(Number(values["timeout-scale"] ?? 1)) : undefined;
  const reg = bridge?.registry ?? (await AgentRegistry.load(values["agents-config"]));
  const log = external ? console.error : console.log;
  const defaultAgent = values.agent || reg.defaultAgent;
  const islandAgents = values["island-agents"]
    ? values["island-agents"]
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [];
  const metaAgent = values["meta-agent"] || defaultAgent;
  const synthesisAgent = values["synthesis-agent"] || defaultAgent;

  const toCheck = new Set([defaultAgent, ...islandAgents]);
  toCheck.add(metaAgent);
  if (!values["no-synthesis"]) toCheck.add(synthesisAgent);
  for (const name of toCheck) {
    if (bridge && name.startsWith("antigravity:")) reg.backends[name] = reg.get("antigravity");
    const b = reg.get(name);
    const { ok, message } = b.checkHealth();
    if (!ok) throw new Error(`Agent 预设 '${name}' 未就绪：${message}`);
  }

  const runner = new CLIBatchRunner(
    reg,
    values["agent-concurrency"] ? Number(values["agent-concurrency"]) : 5,
    log,
  );
  const db = await runEvolutionWithCLI(
    buildRunOptionsFromValues(values, problem, { defaultAgent, islandAgents, metaAgent, synthesisAgent }),
    runner,
    log,
  );
  if (bridge) {
    bridge.close();
    const state = readJsonIfExists<SolutionPoolState>(path.join(db.runDir, "solutions", "pool.json"));
    console.log(
      JSON.stringify({
        type: "done",
        runDir: db.runDir,
        reportPath: db.reportPath,
        frontier: state?.frontier ?? [],
      }),
    );
    return 0;
  }

  const champ = db.globalBest();
  const poolState = readJsonIfExists<SolutionPoolState>(path.join(db.runDir, "solutions", "pool.json"));
  console.log("\n================================================================");
  console.log(`Meta-Evolve 完成 — 问题: ${problem.name}（${db.config.mode}）`);
  console.log(`运行目录:  ${db.runDir}`);
  console.log(`演化报告:  ${db.reportPath}`);
  console.log(
    `已完成代数: ${db.completedGenerations} / 上限 ${db.config.maxGenerations} | 换血次数: ${db.refreshCount}`,
  );
  if (db.stoppedEarly) console.log(`自适应停止: ${db.stopReason}`);
  if (poolState?.frontier.length) {
    const bestSol =
      poolState.frontier.find((s) => s.id === poolState.bestSolutionId) ?? poolState.frontier[0];
    const solutionPath = path.join(db.runDir, "champion", SOLUTION_FILENAME);
    console.log(
      `前沿代表解: ${JSON.stringify(bestSol.objectives)}（${bestSol.id} | 来源=${bestSol.sourceAlgorithmId}/${bestSol.sourceMode} | @${formatDurationSecs(bestSol.elapsedWallSecs)}）`,
    );
    console.log(`代表解文件: ${solutionPath}`);
    console.log(`实测前沿 ${poolState.frontier.length} 个向量，详见 solutions/pool.json`);
    if (poolState.recommendation) console.log(`推荐理由：${poolState.recommendation.reason}`);
    const producerCode = path.join(db.runDir, "champion", `best_${problem.candidateFilename}`);
    if (fs.existsSync(producerCode)) console.log(`产出该解的求解器: ${producerCode}`);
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
      `冷启动校准最佳:  ${champ.id} (${champ.agentName}) | ${champ.algorithmName} | ${db.formatBriefMetrics(champ)}`,
    );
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
      targets: { type: "string" },
      algorithm: { type: "string" },
      "from-run": { type: "string" },
      "init-from-run": { type: "string" },
      init: { type: "string" },
      "cold-ratio": { type: "string" },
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
  const problem = await loadProblem(problemRef, values.targets);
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

  const coldRatio =
    values["cold-ratio"] !== undefined && Number.isFinite(Number(values["cold-ratio"]))
      ? Number(values["cold-ratio"])
      : undefined;

  const res = await runStandaloneSolve({
    problem,
    algorithmPaths,
    fromRunDir: values["from-run"],
    initFromRunDir: values["init-from-run"],
    initSolutionPaths: initPaths,
    wallBudgetSecs,
    cores,
    poolSize,
    coldRatio,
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
      `前沿代表解: ${JSON.stringify(best.objectives)}（${best.id} | 来源=${best.sourceAlgorithmId}/${best.sourceMode} | @${formatDurationSecs(best.elapsedWallSecs)}）`,
    );
    console.log(`代表解文件: ${res.pool.championArtifactPath}`);
    console.log(`实测前沿 ${res.pool.frontier.length} 个向量，详见 ${res.pool.poolPath}`);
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
  const problem = await loadProblem(problemOverride || raw.problemDir || raw.problemName);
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
  if (cmd === "step" && rest[0] === "run") return await cmdRun(rest.slice(1), true);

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

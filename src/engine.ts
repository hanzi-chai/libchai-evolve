/**
 * libchai-evolve v3 元演化与自适应多岛引擎：
 * - 阶段 0A（Scout）：自主侦察问题数据结构、撰写 insights.md、编写自建诊断工具 tools/diagnose.ts、规划动态岛屿
 * - 阶段 0B（Bootstrap）：无预置基线时从零构建干净可验证初始求解器（或验证已有基线）
 * - 阶段 1..G（动态多岛演化 + 每代 Meta-Director 元反思与自适应继续/换血/收敛决策）
 * - 最终阶段（Grand Synthesis）：正交综合 + 极简消融重铸
 * 同时支持独立 CLI 后端（claude / codex / dsh / custom）与外部步进协议（antigravity/workflow.py）。
 */

import fs from "node:fs";
import path from "node:path";
import { IslandDB } from "./archive.ts";
import type { CLIBatchRunner } from "./backends.ts";
import {
  evaluateBatchCascade,
  loadBaselineStage1Value,
  runCustomDiagnoseTool,
  runOfficialVerifier,
} from "./evaluator.ts";
import {
  AGENT_OUTPUT_SCHEMA,
  buildBootstrapPrompt,
  buildIslandPrompt,
  buildMetaDirectorPrompt,
  buildScoutPrompt,
  buildSynthesisPrompt,
  META_DIRECTOR_SCHEMA,
  SCOUT_OUTPUT_SCHEMA,
} from "./prompts.ts";
import type {
  AgentTask,
  EvolutionMode,
  GenerationAudit,
  Individual,
  IslandSpec,
  MetaDecisionKind,
  ProblemConfig,
  RunSettings,
  SynthesisSpec,
} from "./types.ts";
import {
  ensureDir,
  nowTimestamp,
  RESULTS_DIR,
  ROOT_DIR,
  readJsonIfExists,
  runTimestampSlug,
  Semaphore,
  writeJsonAtomic,
} from "./utils.ts";

export interface RunOptions {
  problem: ProblemConfig;
  runName?: string;
  resumeDir?: string;
  baselineOverride?: string;
  zeroBaseline?: boolean;
  mode?: EvolutionMode;
  numIslands?: number;
  generations?: number;
  minGenerations?: number;
  maxGenerations?: number;
  refreshPatience?: number;
  stopPatience?: number;
  maxRefreshes?: number;
  improvementEpsilon?: number;
  migrationInterval?: number;
  codeLineSoftLimit?: number;
  codeLineHardLimit?: number;
  defaultAgent: string;
  islandAgents?: string[];
  metaAgent?: string;
  synthesisAgent?: string;
  agentSelfTestBudget?: number;
  evalStage1Budget?: number;
  evalFullBudget?: number;
  evalSeeds?: string;
  maxEvalConcurrency?: number;
  includeSynthesisPhase?: boolean;
  numSynthesisVariants?: number;
  recordToLedger?: boolean;
  syncBestToTarget?: boolean;
}

export interface PlannedBatch {
  runDir: string;
  phaseLabel: string;
  tasks: AgentTask[];
  individuals: Individual[];
}

export interface MetaFinishResult {
  shouldStop: boolean;
  finalDecision: MetaDecisionKind;
  reason: string;
  audit: GenerationAudit;
}

function agentForIsland(cfg: RunSettings, idx: number): string {
  if (cfg.islandAgents.length > 0) {
    return cfg.islandAgents[idx % cfg.islandAgents.length];
  }
  return cfg.defaultAgent;
}

function sanitizeSlug(raw: string, fallback: string): string {
  const cleaned = String(raw ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 28);
  return cleaned || fallback;
}

function makeUniqueSlug(base: string, used: Set<string>): string {
  let slug = base;
  let k = 2;
  while (used.has(slug)) {
    slug = `${base}_${k}`;
    k += 1;
  }
  used.add(slug);
  return slug;
}

function buildFallbackIslands(count: number): IslandSpec[] {
  const pool: Array<Omit<IslandSpec, "idx">> = [
    {
      slug: "fast_local_tabu",
      title: "极速增量局搜与自适应禁忌",
      paradigm: "紧凑缓存友好数据结构 + 高吞吐增量评估 + 自适应禁忌与动态加权",
      mission: "优先压榨底层增量评估吞吐，用简洁高效的局部搜索与禁忌/动态权重机制深入挖掘深层局部最优。",
      keyIdeas: ["构建极简低开销增量数据结构", "自适应禁忌表打破短周期循环", "动态冲突加权逃逸局部平台"],
      bornAtGen: 0,
      mode: "explore",
    },
    {
      slug: "large_neighborhood",
      title: "热点驱动大邻域破坏与重建",
      paradigm: "聚焦瓶颈变量簇的大邻域破坏-重建（LNS / ALNS）与精确子问题重排",
      mission: "以大尺度结构重组跳出单步局搜无法跨越的盆地壁垒，聚焦误差最集中的耦合子图。",
      keyIdeas: [
        "定位高误差冲突簇做定向破坏",
        "构造高效率贪心或受限精确重建",
        "配合短程快速局搜吸收重建红利",
      ],
      bornAtGen: 0,
      mode: "explore",
    },
    {
      slug: "population_memetic",
      title: "种群精英交叉与盆地漏斗筛选",
      paradigm: "多起点漏斗筛选 + 精英种群结构对齐交叉与路径重连（Memetic）",
      mission: "通过多初始盆地筛优与精英共识交叉降低跨种子方差，在全局盆地间传递优秀结构片段。",
      keyIdeas: [
        "多起点分阶段淘汰筛选优质宏观盆地",
        "识别并保留精英解之间的共识结构",
        "对分歧变量执行冲突引导重组",
      ],
      bornAtGen: 0,
      mode: "explore",
    },
    {
      slug: "smooth_annealing_chain",
      title: "平滑代理势能与链式复合移动",
      paradigm: "多温度平滑代理势能退火/回火 + 深度链式复合移动（Ejection Chain）",
      mission: "借助平滑连续/二次代理目标突破离散零梯度高原，并用多步复合移动解除强耦合死锁。",
      keyIdeas: [
        "设计 O(1) 增量的平滑代理能量函数",
        "多温度副本协同退火兼顾探索与收敛",
        "引入多步链式弹射或联合双变量精确扫描",
      ],
      bornAtGen: 0,
      mode: "explore",
    },
    {
      slug: "structural_decomposition",
      title: "结构分解与分层先验构造",
      paradigm: "问题核心子图提取 + 分层骨架构造 + 精细全目标收敛",
      mission: "先分离问题中起主导作用的强约束或高频核心子结构求高质量骨架，再扩展到完整目标联合优化。",
      keyIdeas: [
        "提取高频或强约束核心子问题",
        "分层构造低冲突骨架再逐步引入全目标",
        "末端执行高精准全目标微调",
      ],
      bornAtGen: 0,
      mode: "explore",
    },
  ];
  const out: IslandSpec[] = [];
  for (let i = 0; i < Math.max(2, count); i++) {
    const base = pool[i % pool.length];
    out.push({
      ...base,
      idx: i,
      slug: i < pool.length ? base.slug : `${base.slug}_${i}`,
    });
  }
  return out;
}

/** 初始化或恢复一次演化运行（轻量、不在此处阻塞跑求解器，具体 Phase 0A/0B 交给 Scout/Bootstrap 步骤） */
export async function initOrResumeRun(
  opts: RunOptions,
  log: (msg: string) => void = console.log,
): Promise<IslandDB> {
  const { problem } = opts;
  const problemResultsDir = path.join(RESULTS_DIR, problem.name);

  if (opts.resumeDir) {
    const runDir = path.resolve(opts.resumeDir);
    if (!fs.existsSync(path.join(runDir, "state.json"))) {
      throw new Error(`无法续跑：缺少 ${path.join(runDir, "state.json")}`);
    }
    const db = IslandDB.load(runDir, problem);
    if (opts.mode) db.config.mode = opts.mode;
    if (opts.maxGenerations !== undefined) {
      db.config.maxGenerations = Math.max(db.config.maxGenerations, opts.maxGenerations);
    }
    if (opts.generations !== undefined) {
      db.config.generations = Math.max(db.config.generations, opts.generations);
      if (db.config.mode === "fixed") {
        db.config.maxGenerations = db.config.generations;
      }
    }
    if (opts.defaultAgent) db.config.defaultAgent = opts.defaultAgent;
    if (opts.islandAgents?.length) db.config.islandAgents = opts.islandAgents;
    if (opts.metaAgent) db.config.metaAgent = opts.metaAgent;
    if (opts.synthesisAgent) db.config.synthesisAgent = opts.synthesisAgent;
    db.ensureWorkspaceDirs();
    db.save();
    log(
      `已恢复运行 ${runDir}（mode=${db.config.mode}, scout=${db.scoutCompleted}, bootstrap=${db.bootstrapCompleted}, completed_gens=${db.completedGenerations}/${db.config.maxGenerations}）`,
    );
    return db;
  }

  const runName = opts.runName || runTimestampSlug();
  const runDir = path.join(problemResultsDir, runName);
  ensureDir(runDir);

  const mode: EvolutionMode = opts.mode ?? (opts.generations !== undefined ? "fixed" : "adaptive");
  const maxGenerations = Math.max(
    1,
    opts.maxGenerations ?? opts.generations ?? (mode === "adaptive" ? 8 : 3),
  );
  const generations = mode === "fixed" ? Math.max(1, opts.generations ?? maxGenerations) : maxGenerations;
  const minGenerations = Math.min(
    maxGenerations,
    Math.max(1, opts.minGenerations ?? (mode === "adaptive" ? 2 : maxGenerations)),
  );

  const numIslands = Math.max(
    2,
    opts.numIslands ?? (problem.islands.length > 0 ? problem.islands.length : 4),
  );
  const presetSpecs = problem.islands.length > 0 ? problem.islands.slice(0, numIslands) : [];
  const islandAgents = opts.islandAgents ?? [];
  const metaAgent = opts.metaAgent || opts.defaultAgent;
  const synthesisAgent = opts.synthesisAgent || opts.defaultAgent;
  const agentsSummary =
    islandAgents.length > 0
      ? Array.from({ length: numIslands }, (_, idx) => islandAgents[idx % islandAgents.length]).join(",")
      : opts.defaultAgent;

  const settings: RunSettings = {
    runName,
    problem: problem.name,
    baselineOverride: opts.baselineOverride,
    zeroBaseline: Boolean(opts.zeroBaseline || (!opts.baselineOverride && !problem.baselineFile)),
    mode,
    numIslands,
    generations,
    minGenerations,
    maxGenerations,
    refreshPatience: Math.max(1, opts.refreshPatience ?? 2),
    stopPatience: Math.max(1, opts.stopPatience ?? 2),
    maxRefreshes: Math.max(0, opts.maxRefreshes ?? 1),
    improvementEpsilon: opts.improvementEpsilon ?? 0.25,
    migrationInterval: Math.max(1, opts.migrationInterval ?? 2),
    codeLineSoftLimit: opts.codeLineSoftLimit ?? problem.policy.codeLineSoftLimit ?? 2200,
    codeLineHardLimit: opts.codeLineHardLimit ?? problem.policy.codeLineHardLimit ?? 3500,
    defaultAgent: opts.defaultAgent,
    islandAgents,
    metaAgent,
    synthesisAgent,
    agentsSummary,
    agentSelfTestBudget: opts.agentSelfTestBudget ?? problem.verifier.selfTestBudget,
    evalStage1Budget: opts.evalStage1Budget ?? problem.verifier.stage1Budget,
    evalFullBudget: opts.evalFullBudget ?? problem.verifier.fullBudget,
    evalSeeds: opts.evalSeeds ?? problem.verifier.fullSeeds,
    maxEvalConcurrency: opts.maxEvalConcurrency ?? problem.verifier.maxEvalConcurrency,
    includeSynthesisPhase: opts.includeSynthesisPhase ?? true,
    numSynthesisVariants: opts.numSynthesisVariants ?? problem.synthesisVariants.length,
    recordToLedger: opts.recordToLedger ?? true,
    syncBestToTarget: opts.syncBestToTarget ?? false,
  };

  const db = new IslandDB(runDir, problem, settings, presetSpecs);
  db.ensureWorkspaceDirs();
  // 若问题未预置岛屿，则必须先跑 Phase 0A Scout 自主侦察并生成岛屿与自建诊断工具
  db.scoutCompleted = presetSpecs.length >= 2;
  db.bootstrapCompleted = false;
  db.save();

  log(
    `启动 Meta-Evolve '${runName}'（问题=${problem.name}，目录=${runDir}）| mode=${mode}（min=${minGenerations}, max=${maxGenerations}）, islands=${numIslands}, zeroBaseline=${settings.zeroBaseline}, budget=${settings.evalFullBudget}s, seeds=${settings.evalSeeds}`,
  );
  return db;
}

/** 阶段 0A：规划 Scout 侦察任务（若已完成或已预置岛屿则返回 null） */
export function planScout(
  db: IslandDB,
  needsInlineJsonFn: (agentName: string) => boolean,
  log: (msg: string) => void = console.log,
): PlannedBatch | null {
  if (db.scoutCompleted && db.specs.length >= 2) return null;

  const scoutDir = path.join(db.runDir, "scout");
  ensureDir(scoutDir);
  ensureDir(path.join(db.runDir, "scratch"));
  const promptPath = path.join(scoutDir, "prompt.md");
  const resultFile = path.join(scoutDir, "scout_result.json");
  const agentName = db.config.metaAgent || db.config.defaultAgent;

  const prompt = buildScoutPrompt({
    db,
    resultFile,
    inlineJsonRequired: needsInlineJsonFn(agentName),
  });
  fs.writeFileSync(promptPath, prompt, "utf-8");

  const task: AgentTask = {
    taskId: "phase0a_scout",
    role: "Phase 0A: Problem Scout",
    agentName,
    prompt,
    promptPath,
    schema: SCOUT_OUTPUT_SCHEMA,
    cwd: ROOT_DIR,
    workDir: scoutDir,
    candidatePath: db.insightsPath,
    resultFile,
  };

  writeJsonAtomic(path.join(scoutDir, "plan.json"), {
    task: (({ prompt: _omit, ...rest }) => rest)(task),
  });
  log(
    `规划阶段 0A（Scout 自主侦察）：将生成 insights.md、tools/diagnose.ts 及 ${db.config.numIslands} 个正交初始岛屿...`,
  );

  return {
    runDir: db.runDir,
    phaseLabel: "Phase 0A: 自主问题侦察、诊断工具构建与初始岛屿规划",
    tasks: [task],
    individuals: [],
  };
}

/** 完成阶段 0A：加载 Scout 产出的动态岛屿与假说队列 */
export function finishScout(db: IslandDB, log: (msg: string) => void = console.log): IslandSpec[] {
  const scoutDir = path.join(db.runDir, "scout");
  const resultFile = path.join(scoutDir, "scout_result.json");
  const raw = readJsonIfExists<Record<string, unknown>>(resultFile);

  const usedSlugs = new Set<string>();
  const parsedSpecs: IslandSpec[] = [];

  if (raw && Array.isArray(raw.islands) && raw.islands.length >= 2) {
    const targetCount = db.config.numIslands;
    const rawIslands = raw.islands.slice(0, targetCount);
    rawIslands.forEach((entry: unknown, idx: number) => {
      const item = (entry && typeof entry === "object" ? entry : {}) as Record<string, unknown>;
      const slug = makeUniqueSlug(sanitizeSlug(String(item.slug ?? ""), `island_${idx}`), usedSlugs);
      parsedSpecs.push({
        idx,
        slug,
        title: String(item.title || `岛 ${idx}`),
        paradigm: String(item.paradigm || "自定义探索范式"),
        mission: String(item.mission || "围绕本岛范式探索最优解"),
        keyIdeas: Array.isArray(item.key_ideas) ? item.key_ideas.map(String) : [],
        bornAtGen: 0,
        mode: "explore",
      });
    });
    // 若 Scout 返回数量略少于请求数，用通用兜底补足至 targetCount
    if (parsedSpecs.length < targetCount) {
      const fallbacks = buildFallbackIslands(targetCount);
      for (let i = parsedSpecs.length; i < targetCount; i++) {
        const fb = fallbacks[i];
        parsedSpecs.push({
          ...fb,
          idx: i,
          slug: makeUniqueSlug(fb.slug, usedSlugs),
        });
      }
    }
  } else {
    log(
      `[警告] Scout 未产出有效 islands 列表（${raw?._error ?? "缺失或不足 2 个"}），启用方案无关通用正交岛屿作为兜底。`,
    );
    parsedSpecs.push(...buildFallbackIslands(db.config.numIslands));
  }

  if (raw && Array.isArray(raw.hypotheses_backlog)) {
    db.hypothesesBacklog = raw.hypotheses_backlog.map((entry: unknown, idx: number) => {
      const h = (entry && typeof entry === "object" ? entry : {}) as Record<string, unknown>;
      return {
        id: String(h.id || `H${idx + 1}`),
        title: String(h.title || `备选假说 ${idx + 1}`),
        rationale: String(h.rationale || ""),
        priority: h.priority === "high" || h.priority === "low" ? h.priority : "medium",
        status: "pending",
      };
    });
  }

  db.specs = parsedSpecs;
  db.config.numIslands = parsedSpecs.length;
  db.scoutCompleted = true;
  db.save();

  log(
    `阶段 0A 完成：已创建 ${parsedSpecs.length} 个动态岛屿 [${parsedSpecs.map((s) => s.slug).join(", ")}]，假说队列 ${db.hypothesesBacklog.length} 条，insights=${fs.existsSync(db.insightsPath) ? "✓" : "✗"}，diagnose.ts=${fs.existsSync(db.diagnoseToolPath) ? "✓" : "✗"}`,
  );
  return parsedSpecs;
}

/** 阶段 0B：规划零基线冷启动求解器（若已有基线文件且非 zeroBaseline，则返回 null，由 finishBootstrap 直接验证） */
export function planBootstrap(
  db: IslandDB,
  needsInlineJsonFn: (agentName: string) => boolean,
  log: (msg: string) => void = console.log,
): PlannedBatch | null {
  if (db.bootstrapCompleted && db.baselineId) return null;

  const baseDir = path.join(db.runDir, "baseline");
  ensureDir(baseDir);
  const baseCode = path.join(baseDir, db.problem.candidateFilename);

  const externalBaseline = db.config.baselineOverride
    ? path.resolve(db.problem.problemDir, db.config.baselineOverride)
    : !db.config.zeroBaseline
      ? db.problem.baselineFile
      : undefined;

  if (externalBaseline && fs.existsSync(externalBaseline)) {
    log(`阶段 0B：检测到外部参考基线 ${externalBaseline}，跳过冷启动编写，直接进入官方验证。`);
    return null;
  }

  const promptPath = path.join(baseDir, "prompt.md");
  const resultFile = path.join(baseDir, "agent_result.json");
  const agentName = db.config.defaultAgent;

  const prompt = buildBootstrapPrompt({
    db,
    candidatePath: baseCode,
    resultFile,
    inlineJsonRequired: needsInlineJsonFn(agentName),
  });
  fs.writeFileSync(promptPath, prompt, "utf-8");

  const task: AgentTask = {
    taskId: "phase0b_bootstrap",
    role: "Phase 0B: Zero-Baseline Bootstrap",
    agentName,
    prompt,
    promptPath,
    schema: AGENT_OUTPUT_SCHEMA,
    cwd: ROOT_DIR,
    workDir: baseDir,
    candidatePath: baseCode,
    resultFile,
  };

  writeJsonAtomic(path.join(baseDir, "plan.json"), {
    task: (({ prompt: _omit, ...rest }) => rest)(task),
  });
  log(`规划阶段 0B（零基线冷启动）：Agent 将从零编写干净的初始求解器 ${baseCode}`);

  return {
    runDir: db.runDir,
    phaseLabel: "Phase 0B: 零基线冷启动初始求解器构建",
    tasks: [task],
    individuals: [],
  };
}

/** 完成阶段 0B：对冷启动基线（或外部参考基线）执行官方 Stage1 + 正式多种子验证 + 自建诊断 */
export async function finishBootstrap(
  db: IslandDB,
  log: (msg: string) => void = console.log,
): Promise<Individual> {
  if (db.bootstrapCompleted && db.baselineId && db.individuals[db.baselineId]) {
    return db.individuals[db.baselineId];
  }

  const problem = db.problem;
  const baseDir = path.join(db.runDir, "baseline");
  ensureDir(baseDir);
  const baseCode = path.join(baseDir, problem.candidateFilename);
  const resultFile = path.join(baseDir, "agent_result.json");

  let algoName = "零基线冷启动求解器";
  let hypothesis = "从零构建的干净初始求解器";
  let keyMechanisms: string[] = [];
  let agentNotes = "";
  let agentName = db.config.defaultAgent;

  const externalBaseline = db.config.baselineOverride
    ? path.resolve(problem.problemDir, db.config.baselineOverride)
    : !db.config.zeroBaseline
      ? problem.baselineFile
      : undefined;

  if (externalBaseline && fs.existsSync(externalBaseline)) {
    fs.copyFileSync(externalBaseline, baseCode);
    algoName = `预置基线 (${path.basename(externalBaseline)})`;
    agentName = "baseline";
  } else {
    const res = readJsonIfExists<Record<string, unknown>>(resultFile);
    if (res) {
      if (typeof res.algorithm_name === "string" && res.algorithm_name) algoName = res.algorithm_name;
      if (typeof res.hypothesis === "string" && res.hypothesis) hypothesis = res.hypothesis;
      if (Array.isArray(res.key_mechanisms)) keyMechanisms = res.key_mechanisms.map(String);
      if (typeof res.notes === "string") agentNotes = res.notes;
      if (typeof res.candidate_path === "string" && !fs.existsSync(baseCode)) {
        const rp = path.isAbsolute(res.candidate_path)
          ? res.candidate_path
          : path.resolve(ROOT_DIR, res.candidate_path);
        if (fs.existsSync(rp)) fs.copyFileSync(rp, baseCode);
      }
    }
  }

  const sem0 = new Semaphore(1);
  if (db.config.evalStage1Budget > 0 && db.config.evalStage1Budget < db.config.evalFullBudget) {
    const { report: s1Rep } = await runOfficialVerifier({
      problem,
      candidatePath: baseCode,
      budget: db.config.evalStage1Budget,
      seeds: problem.verifier.stage1Seeds,
      jsonOut: path.join(baseDir, "eval_stage1.json"),
      artifactOut: null,
      frameworkHardLineLimit: db.config.codeLineHardLimit,
      sem: sem0,
    });
    if (s1Rep.valid) {
      const mv = s1Rep.metrics?.[problem.objective.metric] ?? s1Rep[problem.objective.metric];
      log(`初始基线 Stage 1 (${db.config.evalStage1Budget}s): ${problem.objective.metric}=${mv}`);
    }
  }

  const artOut = problem.verifier.artifactFilename
    ? path.join(baseDir, problem.verifier.artifactFilename)
    : null;
  const fullJson = path.join(baseDir, "eval_full.json");
  const { report: baseRep, summary: baseTxt } = await runOfficialVerifier({
    problem,
    candidatePath: baseCode,
    budget: db.config.evalFullBudget,
    seeds: db.config.evalSeeds,
    jsonOut: fullJson,
    artifactOut: artOut,
    frameworkHardLineLimit: db.config.codeLineHardLimit,
    sem: sem0,
  });

  const customDiag = baseRep.valid ? await runCustomDiagnoseTool(db, artOut) : "";
  if (customDiag) {
    fs.writeFileSync(path.join(baseDir, "custom_diagnose.txt"), `${customDiag}\n`, "utf-8");
  }

  const baseInd: Individual = {
    id: "baseline",
    generation: 0,
    islandIdx: -1,
    islandSlug: "baseline",
    role: "baseline",
    codePath: baseCode,
    agentName,
    parentIds: [],
    migrantIds: [],
    valid: false,
    stage1Passed: true,
    error: "",
    algorithmName: algoName,
    hypothesis,
    keyMechanisms,
    agentNotes,
    primaryMetric: null,
    metrics: {},
    seedScores: {},
    codeLines: 0,
    diagnosticsSummary: "",
    customDiagnostics: "",
    evalJsonPath: fullJson,
    artifactPath: "",
    createdAt: nowTimestamp(),
  };

  db.populateFromEvalReport(baseInd, baseRep, baseTxt, fullJson, artOut, customDiag);
  db.baselineId = baseInd.id;
  db.bootstrapCompleted = true;
  db.add(baseInd);
  db.syncChampionFiles(false);
  db.writeMarkdownReport();
  log(`阶段 0B 完成（官方 ${db.config.evalFullBudget}s）: ${db.formatBriefMetrics(baseInd)}`);
  return baseInd;
}

/** 规划第 `gen` 代并行岛屿任务 */
export function planGeneration(
  db: IslandDB,
  gen: number,
  needsInlineJsonFn: (agentName: string) => boolean,
  log: (msg: string) => void = console.log,
): PlannedBatch {
  const tasks: AgentTask[] = [];
  const individuals: Individual[] = [];
  const genDir = path.join(db.runDir, `gen_${String(gen).padStart(2, "0")}`);
  ensureDir(genDir);

  for (const spec of db.specs) {
    const { parent, migrant, reason } = db.selectParentAndMigrant(spec.idx, gen);
    const agentName = agentForIsland(db.config, spec.idx);
    const indId = `g${String(gen).padStart(2, "0")}_i${spec.idx}_${spec.slug}`;
    const candDir = path.join(genDir, `island_${spec.idx}_${spec.slug}`);
    ensureDir(candDir);
    const candPath = path.join(candDir, db.problem.candidateFilename);
    const promptPath = path.join(candDir, "prompt.md");
    const resultFile = path.join(candDir, "agent_result.json");

    log(
      `  岛 ${spec.idx} (${spec.slug}, mode=${spec.mode ?? "explore"}) [${agentName}]: parent=${parent?.id ?? "none"} | migrant=${migrant ? `${migrant.id} (${reason})` : reason}`,
    );

    const prompt = buildIslandPrompt({
      db,
      spec,
      generation: gen,
      candidatePath: candPath,
      resultFile,
      parent,
      migrant,
      migrationReason: reason,
      inlineJsonRequired: needsInlineJsonFn(agentName),
    });
    fs.writeFileSync(promptPath, prompt, "utf-8");

    tasks.push({
      taskId: indId,
      role: `G${gen} ${spec.title}`,
      agentName,
      prompt,
      promptPath,
      schema: AGENT_OUTPUT_SCHEMA,
      cwd: ROOT_DIR,
      workDir: candDir,
      candidatePath: candPath,
      resultFile,
    });

    individuals.push({
      id: indId,
      generation: gen,
      islandIdx: spec.idx,
      islandSlug: spec.slug,
      role: "island",
      codePath: candPath,
      agentName,
      parentIds: parent ? [parent.id] : [],
      migrantIds: migrant ? [migrant.id] : [],
      valid: false,
      stage1Passed: false,
      error: "",
      algorithmName: "",
      hypothesis: "",
      keyMechanisms: [],
      agentNotes: "",
      primaryMetric: null,
      metrics: {},
      seedScores: {},
      codeLines: 0,
      diagnosticsSummary: "",
      customDiagnostics: "",
      evalJsonPath: "",
      artifactPath: "",
      createdAt: nowTimestamp(),
    });
  }

  const hasRefresh = db.specs.some((s) => s.mode === "refresh");
  const hasSimplify = db.specs.some((s) => s.mode === "simplify");
  const tag =
    gen === 1
      ? "初始范式发散"
      : hasRefresh
        ? "范式换血与消融演化"
        : hasSimplify
          ? "深化与瘦身消融"
          : "多岛深化与定向迁移";

  const batch: PlannedBatch = {
    runDir: db.runDir,
    phaseLabel: `第 ${gen}/${db.config.maxGenerations} 代（${db.config.mode}）：${tag}`,
    tasks,
    individuals,
  };
  writeJsonAtomic(path.join(genDir, "plan.json"), {
    generation: gen,
    tasks: tasks.map(({ prompt: _omit, ...rest }) => rest),
    individuals,
  });
  return batch;
}

/** 收集第 `gen` 代岛屿产物并执行官方级联验证 + 自建诊断 */
export async function finishGeneration(
  db: IslandDB,
  gen: number,
  log: (msg: string) => void = console.log,
): Promise<Individual | null> {
  const genDir = path.join(db.runDir, `gen_${String(gen).padStart(2, "0")}`);
  const planRaw = readJsonIfExists<{ individuals: Individual[]; tasks: Array<Omit<AgentTask, "prompt">> }>(
    path.join(genDir, "plan.json"),
  );
  if (!planRaw) throw new Error(`缺少 ${path.join(genDir, "plan.json")}`);

  const inds = hydrateIndividualsFromDisk(planRaw.individuals, planRaw.tasks);
  const baselineS1 = loadBaselineStage1Value(db);
  await evaluateBatchCascade({ db, candidates: inds, baselineStage1Val: baselineS1, log });

  db.completedGenerations = Math.max(db.completedGenerations, gen);
  db.save();
  db.writeMarkdownReport();

  const champ = db.globalBest();
  if (champ?.valid) {
    log(`=== 第 ${gen} 代验证结束 | 全局冠军: ${champ.id} (${db.formatBriefMetrics(champ)}) ===`);
  }
  return champ;
}

/** 规划第 `gen` 代结束后的 Meta-Director 元反思与自适应决策 */
export function planMetaDirector(
  db: IslandDB,
  gen: number,
  needsInlineJsonFn: (agentName: string) => boolean,
  log: (msg: string) => void = console.log,
): PlannedBatch {
  const cfg = db.config;
  const progress = db.evaluateGenerationProgress(gen);
  const nextStagnant = progress.primaryImproved || progress.paretoExpanded ? 0 : db.stagnantStreak + 1;
  const mustRefresh =
    gen < cfg.maxGenerations && nextStagnant >= cfg.refreshPatience && db.refreshCount < cfg.maxRefreshes;
  const canStopEarly =
    cfg.mode === "adaptive" &&
    gen >= cfg.minGenerations &&
    gen < cfg.maxGenerations &&
    nextStagnant >= cfg.stopPatience &&
    db.refreshCount >= cfg.maxRefreshes;

  const metaDir = path.join(db.runDir, `gen_${String(gen).padStart(2, "0")}`, "meta");
  ensureDir(metaDir);
  const promptPath = path.join(metaDir, "prompt.md");
  const resultFile = path.join(metaDir, "meta_result.json");
  const agentName = cfg.metaAgent || cfg.defaultAgent;

  const prompt = buildMetaDirectorPrompt({
    db,
    generation: gen,
    progress,
    mustRefresh,
    canStopEarly,
    resultFile,
    inlineJsonRequired: needsInlineJsonFn(agentName),
  });
  fs.writeFileSync(promptPath, prompt, "utf-8");

  const task: AgentTask = {
    taskId: `g${String(gen).padStart(2, "0")}_meta_director`,
    role: `G${gen} Meta-Director`,
    agentName,
    prompt,
    promptPath,
    schema: META_DIRECTOR_SCHEMA,
    cwd: ROOT_DIR,
    workDir: metaDir,
    candidatePath: db.insightsPath,
    resultFile,
  };

  writeJsonAtomic(path.join(metaDir, "meta_plan.json"), {
    generation: gen,
    progress,
    nextStagnant,
    mustRefresh,
    canStopEarly,
    task: (({ prompt: _omit, ...rest }) => rest)(task),
  });

  log(
    `规划第 ${gen} 代 Meta-Director 元反思：主目标进步=${progress.primaryImproved}（配对胜场 ${progress.pairedSeedWins}/${progress.pairedSeedTotal}）, 帕累托扩展=${progress.paretoExpanded}, 停滞连计=${nextStagnant}, mustRefresh=${mustRefresh}, canStopEarly=${canStopEarly}`,
  );

  return {
    runDir: db.runDir,
    phaseLabel: `第 ${gen} 代元反思（Meta-Director）：知识更新、岛屿动态调整与自适应决策`,
    tasks: [task],
    individuals: [],
  };
}

/** 完成第 `gen` 代 Meta-Director 决策：更新动态岛屿、假说队列、自适应停止状态机与演化报告 */
export function finishMetaDirector(
  db: IslandDB,
  gen: number,
  log: (msg: string) => void = console.log,
): MetaFinishResult {
  const cfg = db.config;
  const metaDir = path.join(db.runDir, `gen_${String(gen).padStart(2, "0")}`, "meta");
  const planRaw = readJsonIfExists<{
    progress: ReturnType<IslandDB["evaluateGenerationProgress"]>;
    nextStagnant: number;
    mustRefresh: boolean;
    canStopEarly: boolean;
  }>(path.join(metaDir, "meta_plan.json"));

  const progress = planRaw?.progress ?? db.evaluateGenerationProgress(gen);
  const nextStagnant =
    planRaw?.nextStagnant ??
    (progress.primaryImproved || progress.paretoExpanded ? 0 : db.stagnantStreak + 1);
  const mustRefresh =
    planRaw?.mustRefresh ??
    (gen < cfg.maxGenerations && nextStagnant >= cfg.refreshPatience && db.refreshCount < cfg.maxRefreshes);
  const canStopEarly =
    planRaw?.canStopEarly ??
    (cfg.mode === "adaptive" &&
      gen >= cfg.minGenerations &&
      gen < cfg.maxGenerations &&
      nextStagnant >= cfg.stopPatience &&
      db.refreshCount >= cfg.maxRefreshes);

  const res = readJsonIfExists<Record<string, unknown>>(path.join(metaDir, "meta_result.json"));
  const noveltyAssessment: "high" | "medium" | "low" =
    res?.novelty_assessment === "high" || res?.novelty_assessment === "low"
      ? res.novelty_assessment
      : "medium";
  const noveltyScore =
    typeof res?.novelty_score === "number" && Number.isFinite(res.novelty_score)
      ? Math.max(0, Math.min(1, res.novelty_score))
      : noveltyAssessment === "high"
        ? 0.8
        : noveltyAssessment === "low"
          ? 0.2
          : 0.5;
  const metaDecision: MetaDecisionKind =
    res?.recommended_decision === "refresh" || res?.recommended_decision === "stop_to_synthesis"
      ? res.recommended_decision
      : "continue";
  const rationale =
    typeof res?.decision_rationale === "string" && res.decision_rationale.trim()
      ? res.decision_rationale.trim()
      : "按默认状态机继续推进";

  // 更新假说队列
  if (res && Array.isArray(res.hypotheses_backlog)) {
    db.hypothesesBacklog = res.hypotheses_backlog.map((entry: unknown, idx: number) => {
      const h = (entry && typeof entry === "object" ? entry : {}) as Record<string, unknown>;
      return {
        id: String(h.id || `H${idx + 1}`),
        title: String(h.title || `假说 ${idx + 1}`),
        rationale: String(h.rationale || ""),
        priority: h.priority === "high" || h.priority === "low" ? h.priority : "medium",
        status:
          h.status === "active" || h.status === "validated" || h.status === "falsified"
            ? h.status
            : "pending",
        notes: typeof h.notes === "string" ? h.notes : undefined,
      };
    });
  }

  const hasHighPriorityPending = db.hypothesesBacklog.some(
    (h) => h.status === "pending" && h.priority === "high",
  );

  // 确定性自适应状态机仲裁
  let finalDecision: MetaDecisionKind = "continue";
  let finalReason = rationale;

  if (gen >= cfg.maxGenerations) {
    finalDecision = "stop_to_synthesis";
    finalReason = `已达到最大演化代数上限（G${gen}/${cfg.maxGenerations}），转入终极融合`;
  } else if (cfg.mode === "fixed" && gen >= cfg.generations) {
    finalDecision = "stop_to_synthesis";
    finalReason = `已完成固定代数（G${gen}/${cfg.generations}），转入终极融合`;
  } else if (mustRefresh) {
    finalDecision = "refresh";
    finalReason = `连续 ${nextStagnant} 代无统计显著进展，触发第 ${db.refreshCount + 1} 次强制范式换血（${rationale}）`;
    db.refreshCount += 1;
    db.stagnantStreak = 0;
  } else if (
    canStopEarly &&
    (metaDecision === "stop_to_synthesis" || (noveltyAssessment === "low" && !hasHighPriorityPending))
  ) {
    finalDecision = "stop_to_synthesis";
    finalReason = `自适应收敛停止（连续停滞 ${nextStagnant} 代，换血已用 ${db.refreshCount}/${cfg.maxRefreshes}，新颖度=${noveltyAssessment}）：${rationale}`;
    db.stoppedEarly = true;
    db.stopReason = finalReason;
  } else if (metaDecision === "refresh" && db.refreshCount < cfg.maxRefreshes) {
    finalDecision = "refresh";
    finalReason = `Meta-Director 主动触发范式换血：${rationale}`;
    db.refreshCount += 1;
    db.stagnantStreak = 0;
  } else {
    finalDecision = "continue";
    db.stagnantStreak = nextStagnant;
  }

  // 若还将继续下一代，按 Meta-Director 规划动态更新岛屿阵容
  if (finalDecision !== "stop_to_synthesis" && res && Array.isArray(res.next_islands)) {
    const usedSlugs = new Set<string>();
    const updatedSpecs: IslandSpec[] = [];
    let replacedCount = 0;

    const nextIslandsRaw = (res.next_islands as unknown[]).map((entry) =>
      entry && typeof entry === "object" ? (entry as Record<string, unknown>) : undefined,
    );

    for (let slot = 0; slot < db.specs.length; slot++) {
      const oldSpec = db.specs[slot];
      const nextRaw =
        nextIslandsRaw.find((x) => x !== undefined && Number(x.idx) === slot) ?? nextIslandsRaw[slot];

      if (!nextRaw) {
        const keptSlug = makeUniqueSlug(oldSpec.slug, usedSlugs);
        updatedSpecs.push({ ...oldSpec, idx: slot, slug: keptSlug, mode: "deepen" });
        continue;
      }

      const action = String(nextRaw.action ?? "keep_deepen");
      if (action === "replace_with_new") {
        replacedCount += 1;
        db.retiredSpecs.push({
          ...oldSpec,
          retiredAtGen: gen,
          reason: String(nextRaw.retire_reason || "Meta-Director 范式换血淘汰"),
        });
        const newSlug = makeUniqueSlug(
          sanitizeSlug(String(nextRaw.slug ?? ""), `fresh_${gen}_${slot}`),
          usedSlugs,
        );
        updatedSpecs.push({
          idx: slot,
          slug: newSlug,
          title: String(nextRaw.title || `换血新岛 ${slot}`),
          paradigm: String(nextRaw.paradigm || "全新正交范式"),
          mission: String(nextRaw.mission || "跳出旧模板，探索全新假说"),
          keyIdeas: Array.isArray(nextRaw.key_ideas) ? nextRaw.key_ideas.map(String) : [],
          bornAtGen: gen,
          mode: "refresh",
        });
      } else if (action === "assign_simplify") {
        const keepSlug = makeUniqueSlug(
          sanitizeSlug(String(nextRaw.slug || oldSpec.slug), oldSpec.slug),
          usedSlugs,
        );
        updatedSpecs.push({
          idx: slot,
          slug: keepSlug,
          title: String(nextRaw.title || `${oldSpec.title}（精简消融）`),
          paradigm: String(nextRaw.paradigm || oldSpec.paradigm),
          mission: String(nextRaw.mission || "执行配对 A/B 消融瘦身，删除低效冗余代码并压低方差"),
          keyIdeas: Array.isArray(nextRaw.key_ideas) ? nextRaw.key_ideas.map(String) : oldSpec.keyIdeas,
          bornAtGen: oldSpec.bornAtGen ?? 0,
          mode: "simplify",
        });
      } else {
        const keepSlug = makeUniqueSlug(
          sanitizeSlug(String(nextRaw.slug || oldSpec.slug), oldSpec.slug),
          usedSlugs,
        );
        updatedSpecs.push({
          idx: slot,
          slug: keepSlug,
          title: String(nextRaw.title || oldSpec.title),
          paradigm: String(nextRaw.paradigm || oldSpec.paradigm),
          mission: String(nextRaw.mission || oldSpec.mission),
          keyIdeas: Array.isArray(nextRaw.key_ideas) ? nextRaw.key_ideas.map(String) : oldSpec.keyIdeas,
          bornAtGen: oldSpec.bornAtGen ?? 0,
          mode: "deepen",
        });
      }
    }

    // 若已触发强制换血但 Meta-Director 未替换任何岛，自动将最弱的 2 个岛切为 refresh 模式兜底
    if (finalDecision === "refresh" && replacedCount === 0 && updatedSpecs.length >= 2) {
      const ranked = [...updatedSpecs].sort((a, b) => {
        const ia = db.islandBest(a.idx);
        const ib = db.islandBest(b.idx);
        if (!ia && !ib) return 0;
        if (!ia) return -1;
        if (!ib) return 1;
        return db.compareIndividuals(ib, ia); // 最弱在前
      });
      for (const target of ranked.slice(0, Math.min(2, ranked.length))) {
        target.mode = "refresh";
        target.bornAtGen = gen;
      }
    }

    db.specs = updatedSpecs;
  }

  const audit: GenerationAudit = {
    generation: gen,
    prevBestPrimary: progress.prevBestPrimary,
    newBestPrimary: progress.newBestPrimary,
    primaryImproved: progress.primaryImproved,
    pairedSeedWins: progress.pairedSeedWins,
    pairedSeedTotal: progress.pairedSeedTotal,
    paretoExpanded: progress.paretoExpanded,
    newParetoIds: progress.newParetoIds,
    stagnantStreak: db.stagnantStreak,
    refreshCount: db.refreshCount,
    noveltyAssessment,
    noveltyScore,
    metaDecision,
    finalDecision,
    reason: finalReason,
    updatedAt: nowTimestamp(),
  };

  db.audits.push(audit);
  db.save();
  db.writeMarkdownReport();

  log(
    `=== 第 ${gen} 代 Meta-Director 仲裁：${finalDecision}（新颖度=${noveltyAssessment}/${noveltyScore.toFixed(2)}，停滞连计=${db.stagnantStreak}，换血=${db.refreshCount}/${cfg.maxRefreshes}）— ${finalReason} ===`,
  );

  return {
    shouldStop: finalDecision === "stop_to_synthesis",
    finalDecision,
    reason: finalReason,
    audit,
  };
}

/** 规划最终跨岛融合阶段（默认 2 路：正交综合 + 极简消融重铸） */
export function planSynthesis(
  db: IslandDB,
  needsInlineJsonFn: (agentName: string) => boolean,
  log: (msg: string) => void = console.log,
): PlannedBatch | null {
  if (!db.config.includeSynthesisPhase || db.synthesisCompleted || db.specs.length < 2) {
    return null;
  }
  const donors = db.topDistinctParadigms(Math.min(3, db.specs.length));
  if (donors.length < 2) return null;

  log(`规划终极融合，入选异构供体：${donors.map((d) => `${d.id}(${db.formatBriefMetrics(d)})`).join(", ")}`);

  let synthSpecs: SynthesisSpec[] = [...db.problem.synthesisVariants];
  if (db.config.numSynthesisVariants !== undefined) {
    synthSpecs = synthSpecs.slice(0, Math.max(1, db.config.numSynthesisVariants));
  }

  const synthAgent = db.config.synthesisAgent || db.config.defaultAgent;
  const synthRoot = path.join(db.runDir, "synthesis");
  ensureDir(synthRoot);

  const tasks: AgentTask[] = [];
  const individuals: Individual[] = [];

  synthSpecs.forEach((sp, vIdx) => {
    const indId = `synth_${vIdx}_${sp.slug}`;
    const candDir = path.join(synthRoot, indId);
    ensureDir(candDir);
    const candPath = path.join(candDir, db.problem.candidateFilename);
    const promptPath = path.join(candDir, "prompt.md");
    const resultFile = path.join(candDir, "agent_result.json");

    const prompt = buildSynthesisPrompt({
      db,
      synth: sp,
      candidatePath: candPath,
      resultFile,
      donors,
      inlineJsonRequired: needsInlineJsonFn(synthAgent),
    });
    fs.writeFileSync(promptPath, prompt, "utf-8");

    tasks.push({
      taskId: indId,
      role: `Synthesis ${vIdx + 1}: ${sp.slug}`,
      agentName: synthAgent,
      prompt,
      promptPath,
      schema: AGENT_OUTPUT_SCHEMA,
      cwd: ROOT_DIR,
      workDir: candDir,
      candidatePath: candPath,
      resultFile,
    });

    individuals.push({
      id: indId,
      generation: db.completedGenerations + 1,
      islandIdx: 100 + vIdx,
      islandSlug: sp.slug,
      role: "synthesis",
      codePath: candPath,
      agentName: synthAgent,
      parentIds: [donors[0].id],
      migrantIds: donors.slice(1).map((d) => d.id),
      valid: false,
      stage1Passed: false,
      error: "",
      algorithmName: "",
      hypothesis: "",
      keyMechanisms: [],
      agentNotes: "",
      primaryMetric: null,
      metrics: {},
      seedScores: {},
      codeLines: 0,
      diagnosticsSummary: "",
      customDiagnostics: "",
      evalJsonPath: "",
      artifactPath: "",
      createdAt: nowTimestamp(),
    });
  });

  const batch: PlannedBatch = {
    runDir: db.runDir,
    phaseLabel: "最终阶段：跨岛正交融合与极简消融重铸",
    tasks,
    individuals,
  };
  writeJsonAtomic(path.join(synthRoot, "plan.json"), {
    tasks: tasks.map(({ prompt: _omit, ...rest }) => rest),
    individuals,
  });
  return batch;
}

/** 评估最终融合候选并收尾存档 */
export async function finishSynthesis(
  db: IslandDB,
  log: (msg: string) => void = console.log,
): Promise<Individual | null> {
  const synthRoot = path.join(db.runDir, "synthesis");
  const planRaw = readJsonIfExists<{ individuals: Individual[]; tasks: Array<Omit<AgentTask, "prompt">> }>(
    path.join(synthRoot, "plan.json"),
  );
  if (!planRaw) return db.globalBest();

  const inds = hydrateIndividualsFromDisk(planRaw.individuals, planRaw.tasks);
  const baselineS1 = loadBaselineStage1Value(db);
  await evaluateBatchCascade({ db, candidates: inds, baselineStage1Val: baselineS1, log });

  db.synthesisCompleted = true;
  db.save();
  db.syncChampionFiles(db.config.syncBestToTarget);
  db.writeMarkdownReport();
  return db.globalBest();
}

function hydrateIndividualsFromDisk(
  individuals: Individual[],
  tasks: Array<Omit<AgentTask, "prompt">>,
): Individual[] {
  return individuals.map((ind, i) => {
    const task = tasks[i];
    const res = readJsonIfExists<Record<string, unknown>>(task.resultFile);
    if (res) {
      if (typeof res._error === "string" && res._error) {
        ind.error = res._error;
      }
      if (typeof res.algorithm_name === "string" && res.algorithm_name) {
        ind.algorithmName = res.algorithm_name;
      }
      if (typeof res.hypothesis === "string") ind.hypothesis = res.hypothesis;
      if (Array.isArray(res.key_mechanisms)) {
        ind.keyMechanisms = res.key_mechanisms.map(String);
      }
      if (typeof res.notes === "string") ind.agentNotes = res.notes;
      if (typeof res.candidate_path === "string" && !fs.existsSync(task.candidatePath)) {
        const rp = path.isAbsolute(res.candidate_path)
          ? res.candidate_path
          : path.resolve(ROOT_DIR, res.candidate_path);
        if (fs.existsSync(rp)) {
          fs.copyFileSync(rp, task.candidatePath);
        }
      }
    }
    return ind;
  });
}

async function runBatchAndSaveErrors(runner: CLIBatchRunner, tasks: AgentTask[]): Promise<void> {
  const outs = await runner.runBatch(tasks);
  outs.forEach((out, i) => {
    if (!out.ok) {
      writeJsonAtomic(tasks[i].resultFile, { _error: out.error, ...out.data });
    }
  });
}

/** 面向 CLI Agent（Claude / Codex / DSH / Custom）的完整 Meta-Evolve 端到端循环 */
export async function runEvolutionWithCLI(
  opts: RunOptions,
  runner: CLIBatchRunner,
  log: (msg: string) => void = console.log,
  phase: (name: string) => void = (n) => console.log(`\n=== ${n} ===`),
): Promise<IslandDB> {
  const db = await initOrResumeRun(opts, log);
  const needsInline = (a: string) => runner.needsInlineJson(a);

  // 阶段 0A：Scout 自主侦察
  const scoutBatch = planScout(db, needsInline, log);
  if (scoutBatch) {
    phase(scoutBatch.phaseLabel);
    await runBatchAndSaveErrors(runner, scoutBatch.tasks);
    finishScout(db, log);
  }

  // 阶段 0B：冷启动或外部基线验证
  if (!db.bootstrapCompleted) {
    const bootBatch = planBootstrap(db, needsInline, log);
    if (bootBatch) {
      phase(bootBatch.phaseLabel);
      await runBatchAndSaveErrors(runner, bootBatch.tasks);
    } else {
      phase("Phase 0B: 参考基线官方验证");
    }
    await finishBootstrap(db, log);
  }

  // 阶段 1..G：自适应或固定代数多岛演化 + 每代 Meta-Director 元反思
  if (!db.stoppedEarly) {
    const cap = db.config.mode === "fixed" ? db.config.generations : db.config.maxGenerations;
    for (let gen = db.completedGenerations + 1; gen <= cap; gen++) {
      const batch = planGeneration(db, gen, needsInline, log);
      phase(batch.phaseLabel);
      await runBatchAndSaveErrors(runner, batch.tasks);
      await finishGeneration(db, gen, log);

      const metaBatch = planMetaDirector(db, gen, needsInline, log);
      phase(metaBatch.phaseLabel);
      await runBatchAndSaveErrors(runner, metaBatch.tasks);
      const metaRes = finishMetaDirector(db, gen, log);
      if (metaRes.shouldStop) break;
    }
  }

  // 最终阶段：跨岛融合与精简重铸
  const synthBatch = planSynthesis(db, needsInline, log);
  if (synthBatch) {
    phase(synthBatch.phaseLabel);
    await runBatchAndSaveErrors(runner, synthBatch.tasks);
    await finishSynthesis(db, log);
  }

  db.syncChampionFiles(db.config.syncBestToTarget);
  db.writeMarkdownReport();
  return db;
}

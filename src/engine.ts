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
import { checkCandidatePolicy } from "./problem.ts";
import {
  AGENT_OUTPUT_SCHEMA,
  buildBootstrapPrompt,
  buildIslandPrompt,
  buildMetaDirectorPrompt,
  buildScoutPrompt,
  buildSynthesisPrompt,
  META_DIRECTOR_SCHEMA,
  SCOUT_OUTPUT_SCHEMA,
  type SolutionLiveContext,
} from "./prompts.ts";
import { type FoundryAlgoRole, SolutionFoundry } from "./solution-foundry.ts";
import { SolutionPool } from "./solution-pool.ts";
import { formatCheckTimeCommand, installCheckTimeTool, writeTaskClock } from "./task-clock.ts";
import type {
  AgentOutput,
  AgentTask,
  EvolutionGoal,
  EvolutionMode,
  FoundrySummary,
  GenerationAudit,
  Individual,
  IslandSpec,
  MetaDecisionKind,
  ProblemConfig,
  RunSettings,
  SolutionPoolState,
  StageSchedule,
  SynthesisSpec,
} from "./types.ts";
import {
  ensureDir,
  formatDurationSecs,
  nowTimestamp,
  RESULTS_DIR,
  ROOT_DIR,
  readJsonIfExists,
  runTimestampSlug,
  Semaphore,
  writeJsonAtomic,
} from "./utils.ts";
import { scoreSolutionFile } from "./verifier.ts";

export interface RunOptions {
  problem: ProblemConfig;
  goal?: EvolutionGoal;
  wallBudgetSecs?: number;
  cores?: number;
  sprintRatio?: number;
  poolSize?: number;
  allowMultithread?: boolean;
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

function clampInt(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(val)));
}

/**
 * 根据总墙钟预算推导各阶段动态时长（同时设合理上下界封顶）：
 * - 1h~2h 流程验证：给足推理模型思考与自测空间；
 * - 24h~1周长期实战：不该拉长的单阶段（侦察/基线/单代/冲刺）自动封顶，避免浪费总预算。
 */
export function computeStageSchedule(
  wallBudgetSecs: number,
  sprintRatio = 0.2,
  timeoutScale = 1.0,
): StageSchedule {
  const w = Math.max(300, wallBudgetSecs);
  const scale = Math.max(0.5, Math.min(2.5, timeoutScale));
  const minSprint = Math.min(180, Math.round(w * 0.2));
  const sprintReserveSecs = clampInt(w * sprintRatio, minSprint, 14400); // 冲刺期封顶 4 小时
  // 有实时倒计时工具（check_time.ts）后，Agent 可主动收尾，阶段上限更紧凑以便在 2h 内跑满 3~5 代，同时对长周期封顶
  const scoutTimeoutSecs = clampInt(w * 0.095 * scale, 360, 1200); // 2h->~11.4m，封顶 20m
  const bootstrapTimeoutSecs = clampInt(w * 0.095 * scale, 360, 1200); // 2h->~11.4m，封顶 20m
  const islandTimeoutSecs = clampInt(w * 0.12 * scale, 480, 1800); // 2h->~14.4m，封顶 30m
  const metaTimeoutSecs = clampInt(w * 0.07 * scale, 300, 900); // 2h->~8.4m，封顶 15m
  const synthesisTimeoutSecs = clampInt(w * 0.12 * scale, 480, 1800); // 2h->~14.4m，封顶 30m
  const evalFullBudgetSecs = w <= 3600 ? 20 : w <= 14400 ? 30 : 60; // 封顶 60s
  const foundryBgWorkSecs = clampInt(w * 0.0085, 30, 180); // 后台短轨：2h->61s，封顶 3m
  const foundryBgLongWorkSecs = clampInt(w * 0.042, 120, 900); // 后台长轨：2h->302s(5m)，封顶 15m
  const foundrySprintWorkSecs = clampInt(w * 0.017, 60, 300); // 冲刺短轨：2h->122s(2m)，封顶 5m
  const foundrySprintLongWorkSecs = clampInt(w * 0.067, 180, 1800); // 冲刺长轨：2h->482s(8m)，封顶 30m
  const maxGenerations = clampInt(Math.floor(w / 600), 12, 200); // 1h->12, 2h->12, 1d->144, 1w->200
  return {
    wallBudgetSecs: w,
    sprintReserveSecs,
    scoutTimeoutSecs,
    bootstrapTimeoutSecs,
    islandTimeoutSecs,
    metaTimeoutSecs,
    synthesisTimeoutSecs,
    evalFullBudgetSecs,
    foundryBgWorkSecs,
    foundryBgLongWorkSecs,
    foundrySprintWorkSecs,
    foundrySprintLongWorkSecs,
    maxGenerations,
  };
}

/**
 * 计算 `--goal algorithm` 模式下的阶段时间护栏（单位：秒）：
 * - 未显式指定 `--wall-budget` 时，给出经三家模型实测校准的稳健默认单阶段上限，
 *   配合 `check_time.ts` 实时倒计时防止探索型模型（如 DSH）在开放阶段无休止漂移；
 * - 若显式指定 `--wall-budget`，则直接按总墙钟预算动态缩放（sprintRatio=0）。
 */
export function computeAlgorithmStageBudgets(
  timeoutScale = 1.0,
  wallBudgetSecs?: number,
): {
  scoutTimeoutSecs: number;
  bootstrapTimeoutSecs: number;
  islandTimeoutSecs: number;
  metaTimeoutSecs: number;
  synthesisTimeoutSecs: number;
} {
  if (typeof wallBudgetSecs === "number" && wallBudgetSecs > 0) {
    const s = computeStageSchedule(wallBudgetSecs, 0, timeoutScale);
    return {
      scoutTimeoutSecs: s.scoutTimeoutSecs,
      bootstrapTimeoutSecs: s.bootstrapTimeoutSecs,
      islandTimeoutSecs: s.islandTimeoutSecs,
      metaTimeoutSecs: s.metaTimeoutSecs,
      synthesisTimeoutSecs: s.synthesisTimeoutSecs,
    };
  }
  const scale = Math.max(0.5, Math.min(2.5, timeoutScale));
  return {
    scoutTimeoutSecs: clampInt(780 * scale, 360, 1200), // 默认 13m（覆盖三家自然节奏，防无休止漂移）
    bootstrapTimeoutSecs: clampInt(720 * scale, 360, 1200), // 默认 12m
    islandTimeoutSecs: clampInt(900 * scale, 480, 1800), // 默认 15m
    metaTimeoutSecs: clampInt(480 * scale, 300, 900), // 默认 8m
    synthesisTimeoutSecs: clampInt(900 * scale, 480, 1800), // 默认 15m
  };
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
    installCheckTimeTool(runDir);
    db.save();
    log(
      `已恢复运行 ${runDir}（mode=${db.config.mode}, scout=${db.scoutCompleted}, bootstrap=${db.bootstrapCompleted}, completed_gens=${db.completedGenerations}/${db.config.maxGenerations}）`,
    );
    return db;
  }

  const runName = opts.runName || runTimestampSlug();
  const runDir = path.join(problemResultsDir, runName);
  ensureDir(runDir);

  const goal: EvolutionGoal = opts.goal ?? "algorithm";
  const isSolution = goal === "solution";
  const cores = Math.max(
    1,
    opts.cores ?? opts.maxEvalConcurrency ?? problem.verifier.maxEvalConcurrency ?? 4,
  );
  const wallBudgetSecs = opts.wallBudgetSecs ?? (isSolution ? 3600 : undefined);
  const sprintRatio = Math.min(0.5, Math.max(0.05, opts.sprintRatio ?? 0.2));
  const poolSize = Math.max(4, opts.poolSize ?? 24);
  const allowMultithread = Boolean(opts.allowMultithread);
  const sched = isSolution ? computeStageSchedule(wallBudgetSecs ?? 3600, sprintRatio) : null;

  const mode: EvolutionMode = opts.mode ?? (opts.generations !== undefined ? "fixed" : "adaptive");
  const maxGenerations = Math.max(
    1,
    opts.maxGenerations ?? opts.generations ?? (sched ? sched.maxGenerations : mode === "adaptive" ? 8 : 3),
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
    goal,
    wallBudgetSecs,
    cores,
    sprintRatio,
    poolSize,
    allowMultithread,
    baselineOverride: opts.baselineOverride,
    zeroBaseline: Boolean(opts.zeroBaseline || (!opts.baselineOverride && !problem.baselineFile)),
    mode,
    numIslands,
    generations,
    minGenerations,
    maxGenerations,
    refreshPatience: Math.max(1, opts.refreshPatience ?? 2),
    stopPatience: Math.max(1, opts.stopPatience ?? 2),
    maxRefreshes: Math.max(0, opts.maxRefreshes ?? (isSolution ? 3 : 1)),
    improvementEpsilon: opts.improvementEpsilon ?? 0.25,
    migrationInterval: Math.max(1, opts.migrationInterval ?? 2),
    codeLineSoftLimit: opts.codeLineSoftLimit ?? problem.policy.codeLineSoftLimit ?? 2200,
    codeLineHardLimit: opts.codeLineHardLimit ?? problem.policy.codeLineHardLimit ?? 3500,
    defaultAgent: opts.defaultAgent,
    islandAgents,
    metaAgent,
    synthesisAgent,
    agentsSummary,
    agentSelfTestBudget: opts.agentSelfTestBudget ?? (isSolution ? 5 : problem.verifier.selfTestBudget),
    evalStage1Budget: opts.evalStage1Budget ?? (isSolution ? 0 : problem.verifier.stage1Budget),
    evalFullBudget: opts.evalFullBudget ?? (sched ? sched.evalFullBudgetSecs : problem.verifier.fullBudget),
    evalSeeds: opts.evalSeeds ?? (isSolution ? "101,202" : problem.verifier.fullSeeds),
    maxEvalConcurrency:
      opts.maxEvalConcurrency ??
      (isSolution
        ? Math.min(numIslands, Math.max(2, Math.floor(cores / 2)))
        : problem.verifier.maxEvalConcurrency),
    includeSynthesisPhase: opts.includeSynthesisPhase ?? true,
    numSynthesisVariants: opts.numSynthesisVariants ?? problem.synthesisVariants.length,
    recordToLedger: opts.recordToLedger ?? true,
    syncBestToTarget: opts.syncBestToTarget ?? false,
  };

  const db = new IslandDB(runDir, problem, settings, presetSpecs);
  db.ensureWorkspaceDirs();
  installCheckTimeTool(runDir);
  // 若问题未预置岛屿，则必须先跑 Phase 0A Scout 自主侦察并生成岛屿与自建诊断工具
  db.scoutCompleted = presetSpecs.length >= 2;
  db.bootstrapCompleted = false;
  db.save();

  const budgetNote = isSolution
    ? `goal=solution（${cores}核 × ${formatDurationSecs(wallBudgetSecs ?? 3600)}，冲刺占比=${Math.round(sprintRatio * 100)}%）, eval=${settings.evalFullBudget}s`
    : `goal=algorithm, budget=${settings.evalFullBudget}s, seeds=${settings.evalSeeds}`;
  log(
    `启动 Meta-Evolve '${runName}'（问题=${problem.name}，目录=${runDir}）| ${budgetNote} | mode=${mode}（min=${minGenerations}, max=${maxGenerations}）, islands=${numIslands}, zeroBaseline=${settings.zeroBaseline}`,
  );
  return db;
}

/** 阶段 0A：规划 Scout 侦察任务（若已完成或已预置岛屿则返回 null） */
export function planScout(
  db: IslandDB,
  needsInlineJsonFn: (agentName: string) => boolean,
  log: (msg: string) => void = console.log,
  stageBudgetSecs?: number,
): PlannedBatch | null {
  if (db.scoutCompleted && db.specs.length >= 2) return null;

  const scoutDir = path.join(db.runDir, "scout");
  ensureDir(scoutDir);
  ensureDir(path.join(db.runDir, "scratch"));
  const promptPath = path.join(scoutDir, "prompt.md");
  const resultFile = path.join(scoutDir, "scout_result.json");
  const agentName = db.config.metaAgent || db.config.defaultAgent;
  const taskId = "phase0a_scout";

  const prompt = buildScoutPrompt({
    db,
    resultFile,
    inlineJsonRequired: needsInlineJsonFn(agentName),
    stageBudgetSecs,
    checkTimeCmd: formatCheckTimeCommand(db.runDir, taskId),
  });
  fs.writeFileSync(promptPath, prompt, "utf-8");

  const task: AgentTask = {
    taskId,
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
  stageBudgetSecs?: number,
  retryHint?: string,
): PlannedBatch | null {
  if (db.bootstrapCompleted && db.baselineId && db.individuals[db.baselineId]?.valid) return null;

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
  const taskId = "phase0b_bootstrap";

  const prompt = buildBootstrapPrompt({
    db,
    candidatePath: baseCode,
    resultFile,
    inlineJsonRequired: needsInlineJsonFn(agentName),
    stageBudgetSecs,
    checkTimeCmd: formatCheckTimeCommand(db.runDir, taskId),
    retryHint,
  });
  fs.writeFileSync(promptPath, prompt, "utf-8");

  const task: AgentTask = {
    taskId,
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
  runtimeOpts?: {
    pool?: SolutionPool;
    startedAtMs?: number;
    seedConcurrency?: number;
    signal?: AbortSignal;
  },
): Promise<Individual> {
  if (db.bootstrapCompleted && db.baselineId && db.individuals[db.baselineId]?.valid) {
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
      seedConcurrency: runtimeOpts?.seedConcurrency,
      allowMultithread: db.config.allowMultithread,
      frameworkHardLineLimit: db.config.codeLineHardLimit,
      signal: runtimeOpts?.signal,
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
  const collectDir = runtimeOpts?.pool ? path.join(baseDir, "eval_artifacts") : null;
  const fullJson = path.join(baseDir, "eval_full.json");
  const { report: baseRep, summary: baseTxt } = await runOfficialVerifier({
    problem,
    candidatePath: baseCode,
    budget: db.config.evalFullBudget,
    seeds: db.config.evalSeeds,
    jsonOut: fullJson,
    artifactOut: artOut,
    collectAllArtifactsDir: collectDir,
    seedConcurrency: runtimeOpts?.seedConcurrency,
    allowMultithread: db.config.allowMultithread,
    frameworkHardLineLimit: db.config.codeLineHardLimit,
    signal: runtimeOpts?.signal,
    sem: sem0,
  });

  if (runtimeOpts?.pool && baseRep.valid && Array.isArray(baseRep.collected_artifacts)) {
    const elapsed = runtimeOpts.startedAtMs ? Math.max(0, (Date.now() - runtimeOpts.startedAtMs) / 1000) : 0;
    for (const art of baseRep.collected_artifacts) {
      const adm = runtimeOpts.pool.admit({
        solutionPath: art.path,
        objective: art.objective,
        metrics: art.metrics ?? {},
        sourceAlgorithmId: "baseline",
        sourceAlgorithmName: algoName,
        sourceMode: "eval",
        seed: art.seed,
        elapsedWallSecs: elapsed,
      });
      if (adm.isNewBest) {
        log(`  ★ [基线入池刷新全局最优解] ${art.objective}（seed=${art.seed}）`);
      }
    }
  }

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
  solutionContext?: SolutionLiveContext,
  stageBudgetSecs?: number,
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
      solutionContext,
      stageBudgetSecs,
      checkTimeCmd: formatCheckTimeCommand(db.runDir, indId),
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
  const hasBreaker = db.specs.some((s) => s.mode === "breaker");
  const hasSimplify = db.specs.some((s) => s.mode === "simplify");
  const tag =
    gen === 1
      ? "初始范式发散"
      : hasBreaker
        ? "深水破壁与多岛共演化"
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
  runtimeOpts?: {
    pool?: SolutionPool;
    startedAtMs?: number;
    seedConcurrency?: number;
    signal?: AbortSignal;
  },
): Promise<Individual | null> {
  const genDir = path.join(db.runDir, `gen_${String(gen).padStart(2, "0")}`);
  const planRaw = readJsonIfExists<{ individuals: Individual[]; tasks: Array<Omit<AgentTask, "prompt">> }>(
    path.join(genDir, "plan.json"),
  );
  if (!planRaw) throw new Error(`缺少 ${path.join(genDir, "plan.json")}`);

  const inds = hydrateIndividualsFromDisk(planRaw.individuals, planRaw.tasks);
  const baselineS1 = loadBaselineStage1Value(db);
  await evaluateBatchCascade({
    db,
    candidates: inds,
    baselineStage1Val: baselineS1,
    log,
    pool: runtimeOpts?.pool,
    startedAtMs: runtimeOpts?.startedAtMs,
    seedConcurrency: runtimeOpts?.seedConcurrency,
    signal: runtimeOpts?.signal,
  });

  db.completedGenerations = Math.max(db.completedGenerations, gen);
  db.save();
  db.writeMarkdownReport();

  const champ = db.globalBest();
  if (champ?.valid) {
    log(`=== 第 ${gen} 代验证结束 | 算法冠军: ${champ.id} (${db.formatBriefMetrics(champ)}) ===`);
  }
  return champ;
}

/** 规划第 `gen` 代结束后的 Meta-Director 元反思与自适应决策 */
export function planMetaDirector(
  db: IslandDB,
  gen: number,
  needsInlineJsonFn: (agentName: string) => boolean,
  log: (msg: string) => void = console.log,
  solutionContext?: SolutionLiveContext,
  stageBudgetSecs?: number,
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
  const taskId = `g${String(gen).padStart(2, "0")}_meta_director`;

  const prompt = buildMetaDirectorPrompt({
    db,
    generation: gen,
    progress,
    mustRefresh,
    canStopEarly,
    resultFile,
    inlineJsonRequired: needsInlineJsonFn(agentName),
    solutionContext,
    stageBudgetSecs,
    checkTimeCmd: formatCheckTimeCommand(db.runDir, taskId),
  });
  fs.writeFileSync(promptPath, prompt, "utf-8");

  const task: AgentTask = {
    taskId,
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
      } else if (action === "assign_refine" || action === "assign_breaker") {
        const keepSlug = makeUniqueSlug(
          sanitizeSlug(String(nextRaw.slug || oldSpec.slug), oldSpec.slug),
          usedSlugs,
        );
        const modeVal = action === "assign_breaker" ? "breaker" : "refine";
        updatedSpecs.push({
          idx: slot,
          slug: keepSlug,
          title: String(
            nextRaw.title || `${oldSpec.title}（${modeVal === "breaker" ? "深水破壁" : "热启动精修"}）`,
          ),
          paradigm: String(nextRaw.paradigm || oldSpec.paradigm),
          mission: String(
            nextRaw.mission ||
              (modeVal === "breaker"
                ? "直击当前历史最优解残余冲突瓶颈，构建强力 --init 热启动定向破壁精修器"
                : "强化 --init 精英解池深水热启动精修与长程收敛能力"),
          ),
          keyIdeas: Array.isArray(nextRaw.key_ideas) ? nextRaw.key_ideas.map(String) : oldSpec.keyIdeas,
          bornAtGen: oldSpec.bornAtGen ?? 0,
          mode: modeVal,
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
  solutionContext?: SolutionLiveContext,
  stageBudgetSecs?: number,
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
      solutionContext,
      stageBudgetSecs,
      checkTimeCmd: formatCheckTimeCommand(db.runDir, indId),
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
  runtimeOpts?: {
    pool?: SolutionPool;
    startedAtMs?: number;
    seedConcurrency?: number;
    signal?: AbortSignal;
  },
): Promise<Individual | null> {
  const synthRoot = path.join(db.runDir, "synthesis");
  const planRaw = readJsonIfExists<{ individuals: Individual[]; tasks: Array<Omit<AgentTask, "prompt">> }>(
    path.join(synthRoot, "plan.json"),
  );
  if (!planRaw) return db.globalBest();

  const inds = hydrateIndividualsFromDisk(planRaw.individuals, planRaw.tasks);
  const baselineS1 = loadBaselineStage1Value(db);
  await evaluateBatchCascade({
    db,
    candidates: inds,
    baselineStage1Val: baselineS1,
    log,
    pool: runtimeOpts?.pool,
    startedAtMs: runtimeOpts?.startedAtMs,
    seedConcurrency: runtimeOpts?.seedConcurrency,
    signal: runtimeOpts?.signal,
  });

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

export function recordBatchTaskClocks(
  db: IslandDB,
  tasks: AgentTask[],
  phaseLabel: string,
  taskBudgetSecs?: number,
  runTiming?: { startedAtMs: number; deadlineAtMs?: number; sprintReserveSecs?: number },
): void {
  const now = Date.now();
  for (const t of tasks) {
    writeTaskClock(db.runDir, {
      taskId: t.taskId,
      phaseLabel: t.role || phaseLabel,
      taskStartedAtMs: now,
      taskDeadlineAtMs: taskBudgetSecs ? now + taskBudgetSecs * 1000 : undefined,
      taskBudgetSecs,
      runStartedAtMs: runTiming?.startedAtMs,
      runDeadlineAtMs: runTiming?.deadlineAtMs,
      sprintReserveSecs: runTiming?.sprintReserveSecs,
      goal: db.config.goal,
    });
  }
}

async function runBatchAndSaveErrors(
  runner: CLIBatchRunner,
  tasks: AgentTask[],
  signal?: AbortSignal,
  onTaskDone?: (index: number, task: AgentTask, out: AgentOutput) => Promise<void> | void,
): Promise<void> {
  const outs = await runner.runBatch(tasks, signal, onTaskDone);
  outs.forEach((out, i) => {
    if (!out.ok) {
      // 若磁盘上已由 Agent 写出包含有效业务字段的 resultFile（例如刚落盘后在收尾阶段超时），绝不覆盖损毁！
      const existing = readJsonIfExists<Record<string, unknown>>(tasks[i].resultFile);
      const hasValidFields = existing !== null && Object.keys(existing).some((k) => !k.startsWith("_"));
      if (hasValidFields) {
        writeJsonAtomic(tasks[i].resultFile, { ...existing, _warning: out.error });
      } else {
        writeJsonAtomic(tasks[i].resultFile, { _error: out.error, ...out.data });
      }
    }
  });
}

function mapIslandModeToFoundryRole(mode?: IslandSpec["mode"]): FoundryAlgoRole {
  if (mode === "breaker") return "breaker";
  if (mode === "refine") return "refine";
  if (mode === "explore" || mode === "refresh") return "explore";
  return "general";
}

/** 面向 CLI Agent（Claude / Codex / DSH / Custom）的完整 Meta-Evolve 端到端循环（统一支持 algorithm 与 solution 双目标） */
export async function runEvolutionWithCLI(
  opts: RunOptions,
  runner: CLIBatchRunner,
  log: (msg: string) => void = console.log,
  phase: (name: string) => void = (n) => console.log(`\n=== ${n} ===`),
): Promise<IslandDB> {
  const db = await initOrResumeRun(opts, log);
  const needsInline = (a: string) => runner.needsInlineJson(a);

  if (db.config.goal === "solution") {
    return await runSolutionCoEvolutionWithCLI(db, runner, needsInline, log, phase);
  }

  // ===== 目标 A：algorithm（冷启动单核算法公平演化 + 统一阶段时间护栏与实时倒计时） =====
  const timeoutScale = runner.getTimeoutScale(db.config.defaultAgent);
  const algoBudgets = computeAlgorithmStageBudgets(timeoutScale, db.config.wallBudgetSecs);
  const startedAtMs = db.startedAtMs ?? Date.now();
  const deadlineAtMs = db.config.wallBudgetSecs ? startedAtMs + db.config.wallBudgetSecs * 1000 : undefined;
  db.startedAtMs = startedAtMs;
  if (deadlineAtMs !== undefined) db.deadlineAtMs = deadlineAtMs;
  db.save();

  const runTiming = { startedAtMs, deadlineAtMs, sprintReserveSecs: 0 };
  const wallAbort = new AbortController();
  const wallTimer =
    deadlineAtMs !== undefined
      ? setTimeout(
          () => {
            log(`\n[总控] algorithm 模式已达总墙钟预算上限，收敛当前批次并输出最终报告。`);
            wallAbort.abort();
          },
          Math.max(0, deadlineAtMs - Date.now()),
        )
      : null;

  const remainingBudgetSecs = () =>
    deadlineAtMs !== undefined ? Math.max(0, (deadlineAtMs - Date.now()) / 1000) : Number.POSITIVE_INFINITY;
  const capStage = (baseSecs: number): number => {
    const rem = remainingBudgetSecs();
    if (!Number.isFinite(rem)) return baseSecs;
    return Math.max(60, Math.min(baseSecs, Math.floor(rem)));
  };

  log(
    `[算法演化时间护栏] scale=${timeoutScale}${db.config.wallBudgetSecs ? ` | 总墙钟=${formatDurationSecs(db.config.wallBudgetSecs)}` : ""} | 0A=${formatDurationSecs(algoBudgets.scoutTimeoutSecs)}, 0B=${formatDurationSecs(algoBudgets.bootstrapTimeoutSecs)}, 单代=${formatDurationSecs(algoBudgets.islandTimeoutSecs)}, Meta=${formatDurationSecs(algoBudgets.metaTimeoutSecs)}, 融合=${formatDurationSecs(algoBudgets.synthesisTimeoutSecs)}`,
  );

  try {
    if (!wallAbort.signal.aborted && remainingBudgetSecs() > 90) {
      const scoutCap = capStage(algoBudgets.scoutTimeoutSecs);
      const scoutBatch = planScout(db, needsInline, log, scoutCap);
      if (scoutBatch) {
        phase(`${scoutBatch.phaseLabel}（时间上限 ${formatDurationSecs(scoutCap)}）`);
        await runBatchWithCap(
          db,
          runner,
          scoutBatch.tasks,
          scoutBatch.phaseLabel,
          wallAbort.signal,
          scoutCap,
          runTiming,
        );
        finishScout(db, log);
      }
    }

    // 阶段 0B：带最多 2 次自动重试，保障拿到合法冷启动基线
    const maxBootAttempts = 2;
    let bootRetryHint: string | undefined;
    for (let attempt = 1; attempt <= maxBootAttempts; attempt++) {
      if (db.bootstrapCompleted && db.baselineId && db.individuals[db.baselineId]?.valid) break;
      if (wallAbort.signal.aborted || remainingBudgetSecs() <= 90) break;

      const bootCap = capStage(algoBudgets.bootstrapTimeoutSecs);
      const bootBatch = planBootstrap(db, needsInline, log, bootCap, bootRetryHint);
      if (bootBatch) {
        phase(
          `${bootBatch.phaseLabel}${attempt > 1 ? `（第 ${attempt} 次重试）` : ""}（时间上限 ${formatDurationSecs(bootCap)}）`,
        );
        await runBatchWithCap(
          db,
          runner,
          bootBatch.tasks,
          bootBatch.phaseLabel,
          wallAbort.signal,
          bootCap,
          runTiming,
        );
      } else {
        phase("Phase 0B: 参考基线官方验证");
      }
      const baseInd = await finishBootstrap(db, log, { signal: wallAbort.signal });
      if (baseInd.valid) break;
      bootRetryHint = baseInd.error || "未产出合法基线文件";
      if (attempt < maxBootAttempts && !wallAbort.signal.aborted && remainingBudgetSecs() > 180) {
        log(`[Phase 0B 门禁] 第 ${attempt} 次基线未通过（${bootRetryHint.slice(0, 120)}），自动发起重试...`);
        db.bootstrapCompleted = false;
        db.save();
      }
    }

    if (!db.stoppedEarly && !wallAbort.signal.aborted) {
      const cap = db.config.mode === "fixed" ? db.config.generations : db.config.maxGenerations;
      for (let gen = db.completedGenerations + 1; gen <= cap; gen++) {
        if (wallAbort.signal.aborted || remainingBudgetSecs() <= 120) break;
        const islandCap = capStage(algoBudgets.islandTimeoutSecs);
        const batch = planGeneration(db, gen, needsInline, log, undefined, islandCap);
        phase(`${batch.phaseLabel}（时间上限 ${formatDurationSecs(islandCap)}）`);
        await runBatchWithCap(
          db,
          runner,
          batch.tasks,
          batch.phaseLabel,
          wallAbort.signal,
          islandCap,
          runTiming,
        );
        if (wallAbort.signal.aborted) break;
        await finishGeneration(db, gen, log, { signal: wallAbort.signal });

        if (wallAbort.signal.aborted || remainingBudgetSecs() <= 90) break;
        const metaCap = capStage(algoBudgets.metaTimeoutSecs);
        const metaBatch = planMetaDirector(db, gen, needsInline, log, undefined, metaCap);
        phase(`${metaBatch.phaseLabel}（时间上限 ${formatDurationSecs(metaCap)}）`);
        await runBatchWithCap(
          db,
          runner,
          metaBatch.tasks,
          metaBatch.phaseLabel,
          wallAbort.signal,
          metaCap,
          runTiming,
        );
        const metaRes = finishMetaDirector(db, gen, log);
        if (metaRes.shouldStop) break;
      }
    }

    if (!wallAbort.signal.aborted && remainingBudgetSecs() > 120) {
      const synthCap = capStage(algoBudgets.synthesisTimeoutSecs);
      const synthBatch = planSynthesis(db, needsInline, log, undefined, synthCap);
      if (synthBatch) {
        phase(`${synthBatch.phaseLabel}（时间上限 ${formatDurationSecs(synthCap)}）`);
        await runBatchWithCap(
          db,
          runner,
          synthBatch.tasks,
          synthBatch.phaseLabel,
          wallAbort.signal,
          synthCap,
          runTiming,
        );
        if (!wallAbort.signal.aborted) {
          await finishSynthesis(db, log, { signal: wallAbort.signal });
        }
      }
    }
  } finally {
    if (wallTimer) clearTimeout(wallTimer);
  }

  db.runCompleted = true;
  if (!db.stopReason) {
    db.stopReason = wallAbort.signal.aborted
      ? `已达总墙钟预算上限（完成至 G${db.completedGenerations}）`
      : `已完成全部演化代数（G${db.completedGenerations}）与终极融合`;
  }
  db.syncChampionFiles(db.config.syncBestToTarget);
  db.save();
  db.writeMarkdownReport();
  return db;
}

/** 在 solution 模式下为单批 Agent 任务叠加单批上限，防止个别 Agent 陷入长循环拖慢整场总预算 */
function createBatchSignal(
  parent: AbortSignal,
  maxBatchSecs: number,
): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const ctrl = new AbortController();
  const onParentAbort = () => ctrl.abort();
  if (parent.aborted) {
    ctrl.abort();
    return { signal: ctrl.signal, cleanup: () => {} };
  }
  parent.addEventListener("abort", onParentAbort, { once: true });
  const timer = setTimeout(() => ctrl.abort(), Math.max(30, maxBatchSecs) * 1000);
  return {
    signal: ctrl.signal,
    cleanup: () => {
      clearTimeout(timer);
      parent.removeEventListener("abort", onParentAbort);
    },
  };
}

async function runBatchWithCap(
  db: IslandDB,
  runner: CLIBatchRunner,
  tasks: AgentTask[],
  phaseLabel: string,
  parentSignal: AbortSignal,
  maxBatchSecs: number,
  runTiming: { startedAtMs: number; deadlineAtMs?: number; sprintReserveSecs?: number },
  onTaskDone?: (index: number, task: AgentTask, out: AgentOutput) => Promise<void> | void,
): Promise<void> {
  recordBatchTaskClocks(db, tasks, phaseLabel, maxBatchSecs, runTiming);
  const { signal, cleanup } = createBatchSignal(parentSignal, maxBatchSecs);
  try {
    await runBatchAndSaveErrors(runner, tasks, signal, onTaskDone);
  } finally {
    cleanup();
  }
}

/**
 * 目标 B（solution）：限定总算力（cores × wallBudgetSecs）的双轨共演化极限求解闭环：
 * - 严格保持 0A（Scout 侦察）-> 0B（Bootstrap 基线，带失败自动重试）-> 多岛演化顺序；
 * - 所有阶段时长、冲刺时长与长短轨工作片时长均随 wallBudgetSecs 平滑伸缩并合理封顶（适配 1 小时至 1 周）；
 * - 后台轨：SolutionFoundry 多核解池工厂采用长短轨混合调度全程异步运行，单岛一落盘即流式热注入，末期拉满全核冲刺。
 */
async function runSolutionCoEvolutionWithCLI(
  db: IslandDB,
  runner: CLIBatchRunner,
  needsInline: (agentName: string) => boolean,
  log: (msg: string) => void,
  phase: (name: string) => void,
): Promise<IslandDB> {
  const wallBudgetSecs = db.config.wallBudgetSecs ?? 3600;
  const cores = Math.max(1, db.config.cores);
  const timeoutScale = runner.getTimeoutScale(db.config.defaultAgent);
  const sched = computeStageSchedule(wallBudgetSecs, db.config.sprintRatio, timeoutScale);
  const startedAtMs = db.startedAtMs ?? Date.now();
  const deadlineAtMs = startedAtMs + wallBudgetSecs * 1000;
  const sprintReserveSecs = sched.sprintReserveSecs;
  const evolutionCutoffMs = deadlineAtMs - sprintReserveSecs * 1000;
  const runTiming = { startedAtMs, deadlineAtMs, sprintReserveSecs };

  db.startedAtMs = startedAtMs;
  db.deadlineAtMs = deadlineAtMs;
  db.save();

  const remainingWallSecs = () => Math.max(0, (deadlineAtMs - Date.now()) / 1000);
  const elapsedWallSecs = () => Math.max(0, (Date.now() - startedAtMs) / 1000);
  const secsBeforeSprint = () => Math.max(0, (evolutionCutoffMs - Date.now()) / 1000);

  log(
    `[动态阶段排期] 总预算=${formatDurationSecs(wallBudgetSecs)}（scale=${timeoutScale}）| 0A=${formatDurationSecs(sched.scoutTimeoutSecs)}, 0B=${formatDurationSecs(sched.bootstrapTimeoutSecs)}, 单代=${formatDurationSecs(sched.islandTimeoutSecs)}, Meta=${formatDurationSecs(sched.metaTimeoutSecs)}, 终极全核冲刺=${formatDurationSecs(sprintReserveSecs)}, 工厂工作片=后台(${sched.foundryBgWorkSecs}s短/${sched.foundryBgLongWorkSecs}s长) / 冲刺(${sched.foundrySprintWorkSecs}s短/${sched.foundrySprintLongWorkSecs}s长)`,
  );

  // 后台协同期间为 rustc 编译与 Agent 快速自测预留 2~4 核，防止自测争抢超时；冲刺期拉满全部 cores
  const reserveCores = cores >= 8 ? 4 : cores >= 4 ? 2 : 1;
  const bgCores = Math.max(1, cores - reserveCores);
  const evalCores = Math.max(1, Math.min(4, Math.floor(cores / 3)));

  const pool = new SolutionPool({
    runDir: db.runDir,
    problem: db.problem,
    poolSize: db.config.poolSize,
  });
  const foundry = new SolutionFoundry({
    problem: db.problem,
    pool,
    workDir: path.join(db.runDir, "foundry"),
    startedAtMs,
    deadlineAtMs,
    maxCores: cores,
    initialTargetCores: bgCores,
    bgWorkUnitSecs: sched.foundryBgWorkSecs,
    bgLongWorkUnitSecs: sched.foundryBgLongWorkSecs,
    sprintWorkUnitSecs: sched.foundrySprintWorkSecs,
    sprintLongWorkUnitSecs: sched.foundrySprintLongWorkSecs,
    log,
  });

  // 前台演化截止控制：到达冲刺期时干净中止尚在推理的 Agent，保障全核终极冲刺
  const evoAbort = new AbortController();
  const evoCutoffDelayMs = Math.max(0, evolutionCutoffMs - Date.now());
  const evoCutoffTimer = setTimeout(() => {
    log(
      `\n[总控] 已进入终极全核冲刺窗口（剩余 ${formatDurationSecs(remainingWallSecs())}），收敛前台 Agent 并准备释放全部 ${cores} 核！`,
    );
    evoAbort.abort();
  }, evoCutoffDelayMs);

  const buildLiveContext = async (): Promise<SolutionLiveContext> => {
    const bestSol = pool.bestSolution();
    const bestDiag = bestSol ? await runCustomDiagnoseTool(db, bestSol.filePath) : "";
    return {
      poolSummary: pool.formatSummary(elapsedWallSecs(), 8),
      bestSolutionPath: bestSol?.filePath,
      bestObjective: bestSol?.objective ?? null,
      bestSolutionDiag: bestDiag,
      foundryStats: foundry.formatStatsForPrompt(),
      remainingWallSecs: remainingWallSecs(),
      totalWallSecs: wallBudgetSecs,
      cores,
    };
  };

  // 若断点续跑，先将历史有效算法全部重新注入多核工厂
  const existingValids = db.validIndividuals();
  if (existingValids.length > 0) {
    for (const ind of existingValids.slice(0, 12)) {
      const spec = db.specs.find((s) => s.idx === ind.islandIdx);
      await foundry.registerAlgorithm({
        id: ind.id,
        name: ind.algorithmName || ind.islandSlug,
        codePath: ind.codePath,
        role: mapIslandModeToFoundryRole(spec?.mode),
        evalStagnationRate: ind.metrics.stagnant_fraction,
        evalWarmDelta: ind.warmDelta ?? null,
      });
    }
    if (foundry.algorithmCount > 0) {
      await foundry.start();
    }
  }

  try {
    // 阶段 0A：Scout 自主侦察（始终先于 0B，符合先认知后构建的逻辑）
    if (secsBeforeSprint() > 120) {
      const scoutCap = Math.min(sched.scoutTimeoutSecs, Math.max(120, Math.floor(secsBeforeSprint() * 0.45)));
      const scoutBatch = planScout(db, needsInline, log, scoutCap);
      if (scoutBatch) {
        phase(`${scoutBatch.phaseLabel}（时间上限 ${formatDurationSecs(scoutCap)}）`);
        await runBatchWithCap(
          db,
          runner,
          scoutBatch.tasks,
          scoutBatch.phaseLabel,
          evoAbort.signal,
          scoutCap,
          runTiming,
        );
        finishScout(db, log);
      }
    }

    // 阶段 0B：零基线构建（带最多 2 次自动重试，力保拿到合法基线并立即点火启动多核工厂再进 G1）
    const maxBootAttempts = 2;
    let bootRetryHint: string | undefined;
    for (let attempt = 1; attempt <= maxBootAttempts; attempt++) {
      if (db.bootstrapCompleted && db.baselineId && db.individuals[db.baselineId]?.valid) break;
      if (evoAbort.signal.aborted || secsBeforeSprint() <= 90) break;

      const bootCap = Math.min(
        sched.bootstrapTimeoutSecs,
        Math.max(120, Math.floor(secsBeforeSprint() * 0.5)),
      );
      const bootBatch = planBootstrap(db, needsInline, log, bootCap, bootRetryHint);
      if (bootBatch) {
        phase(
          `${bootBatch.phaseLabel}${attempt > 1 ? `（第 ${attempt} 次重试）` : ""}（时间上限 ${formatDurationSecs(bootCap)}）`,
        );
        await runBatchWithCap(
          db,
          runner,
          bootBatch.tasks,
          bootBatch.phaseLabel,
          evoAbort.signal,
          bootCap,
          runTiming,
        );
      } else {
        phase("Phase 0B: 参考基线官方验证");
      }
      const baseInd = await finishBootstrap(db, log, {
        pool,
        startedAtMs,
        seedConcurrency: Math.min(2, evalCores),
        signal: evoAbort.signal,
      });
      if (baseInd.valid) {
        await foundry.registerAlgorithm({
          id: baseInd.id,
          name: baseInd.algorithmName || "baseline",
          codePath: baseInd.codePath,
          role: "general",
          evalStagnationRate: baseInd.metrics.stagnant_fraction,
          evalWarmDelta: baseInd.warmDelta ?? null,
        });
        await foundry.start();
        break;
      }
      bootRetryHint = baseInd.error || "未产出合法基线文件";
      if (attempt < maxBootAttempts && !evoAbort.signal.aborted && secsBeforeSprint() > 180) {
        log(`[Phase 0B 门禁] 第 ${attempt} 次基线未通过（${bootRetryHint.slice(0, 120)}），自动发起重试...`);
        db.bootstrapCompleted = false;
        db.save();
      }
    }

    // 阶段 1..G：双轨共演化（前台多岛算法+破壁器演化 || 后台多核解池工厂持续冲刷 + 流式热注入）
    if (!db.stoppedEarly) {
      const cap = db.config.mode === "fixed" ? db.config.generations : db.config.maxGenerations;
      for (let gen = db.completedGenerations + 1; gen <= cap; gen++) {
        if (evoAbort.signal.aborted || secsBeforeSprint() < 120) {
          log(
            `[总控] 距终极冲刺窗口不足 120s（剩余 ${formatDurationSecs(remainingWallSecs())}），结束新代数派发，转入全核冲刺。`,
          );
          break;
        }

        const islandCap = Math.min(
          sched.islandTimeoutSecs,
          Math.max(120, Math.floor(secsBeforeSprint() - 45)),
        );
        const liveCtx = await buildLiveContext();
        const batch = planGeneration(db, gen, needsInline, log, liveCtx, islandCap);
        phase(
          `${batch.phaseLabel}（本代上限 ${formatDurationSecs(islandCap)}，墙钟剩余 ${formatDurationSecs(remainingWallSecs())}，当前最优解=${pool.bestObjective ?? "-"}）`,
        );

        // 前台 Agent 推理期间，后台工厂稳态运行 bgCores 核；单岛一旦完成并合规，立刻流式热注入工厂！
        if (foundry.isRunning) foundry.setTargetCores(bgCores, false);
        const streamedIds = new Set<string>();
        await runBatchWithCap(
          db,
          runner,
          batch.tasks,
          batch.phaseLabel,
          evoAbort.signal,
          islandCap,
          runTiming,
          async (idx, task) => {
            if (remainingWallSecs() <= 30) return;
            if (!fs.existsSync(task.candidatePath)) return;
            const policyErr = checkCandidatePolicy(
              db.problem,
              task.candidatePath,
              db.config.codeLineHardLimit,
              { allowMultithread: db.config.allowMultithread },
            );
            if (policyErr !== null) return;
            const ind = batch.individuals[idx];
            const spec = db.specs.find((s) => s.idx === ind.islandIdx);
            const ok = await foundry.registerAlgorithm({
              id: ind.id,
              name: ind.islandSlug,
              codePath: task.candidatePath,
              role: mapIslandModeToFoundryRole(spec?.mode),
            });
            if (ok) {
              streamedIds.add(ind.id);
              if (!foundry.isRunning) await foundry.start();
            }
          },
        );

        if (remainingWallSecs() <= 25) break;

        // 短暂让渡部分核心给官方快速验证（冷启动多种子 + 热启动同步并发），剔除未过验证的流式算法，回写实测停滞率与热启动Δ
        if (foundry.isRunning) foundry.setTargetCores(Math.max(1, bgCores - evalCores), false);
        await finishGeneration(db, gen, log, {
          pool,
          startedAtMs,
          seedConcurrency: Math.min(3, evalCores),
        });

        const genInds = Object.values(db.individuals).filter((i) => i.generation === gen);
        for (const ind of genInds) {
          if (!ind.valid) {
            if (streamedIds.has(ind.id)) foundry.unregisterAlgorithm(ind.id);
            continue;
          }
          const spec = db.specs.find((s) => s.idx === ind.islandIdx);
          await foundry.registerAlgorithm({
            id: ind.id,
            name: ind.algorithmName || ind.islandSlug,
            codePath: ind.codePath,
            role: mapIslandModeToFoundryRole(spec?.mode),
            evalStagnationRate: ind.metrics.stagnant_fraction,
            evalWarmDelta: ind.warmDelta ?? null,
          });
        }
        if (!foundry.isRunning && foundry.algorithmCount > 0) {
          await foundry.start();
        } else if (foundry.isRunning) {
          foundry.setTargetCores(bgCores, false);
        }

        // 若距离冲刺期还有充足时间，运行解驱动 Meta-Director 元反思与深水破壁调度
        if (evoAbort.signal.aborted || secsBeforeSprint() < 90) {
          break;
        }
        const metaCap = Math.min(sched.metaTimeoutSecs, Math.max(90, Math.floor(secsBeforeSprint() - 30)));
        const metaCtx = await buildLiveContext();
        const metaBatch = planMetaDirector(db, gen, needsInline, log, metaCtx, metaCap);
        phase(
          `${metaBatch.phaseLabel}（上限 ${formatDurationSecs(metaCap)}，当前最优解=${pool.bestObjective ?? "-"}）`,
        );
        await runBatchWithCap(
          db,
          runner,
          metaBatch.tasks,
          metaBatch.phaseLabel,
          evoAbort.signal,
          metaCap,
          runTiming,
        );
        const metaRes = finishMetaDirector(db, gen, log);
        if (metaRes.shouldStop) break;
      }
    }

    // 终极融合（若在进入全核冲刺前尚有余裕时间）
    if (!evoAbort.signal.aborted && secsBeforeSprint() >= 150) {
      const synthCap = Math.min(
        sched.synthesisTimeoutSecs,
        Math.max(120, Math.floor(secsBeforeSprint() - 45)),
      );
      const synthCtx = await buildLiveContext();
      const synthBatch = planSynthesis(db, needsInline, log, synthCtx, synthCap);
      if (synthBatch) {
        phase(`${synthBatch.phaseLabel}（上限 ${formatDurationSecs(synthCap)}）`);
        await runBatchWithCap(
          db,
          runner,
          synthBatch.tasks,
          synthBatch.phaseLabel,
          evoAbort.signal,
          synthCap,
          runTiming,
        );
        if (remainingWallSecs() > 25) {
          if (foundry.isRunning) foundry.setTargetCores(Math.max(1, bgCores - evalCores), false);
          await finishSynthesis(db, log, {
            pool,
            startedAtMs,
            seedConcurrency: Math.min(3, evalCores),
          });
          const synthValids = Object.values(db.individuals).filter((i) => i.role === "synthesis" && i.valid);
          for (const ind of synthValids) {
            await foundry.registerAlgorithm({
              id: ind.id,
              name: ind.algorithmName || ind.islandSlug,
              codePath: ind.codePath,
              role: "refine",
              evalStagnationRate: ind.metrics.stagnant_fraction,
              evalWarmDelta: ind.warmDelta ?? null,
            });
          }
        }
      }
    }

    // ===== 终极全核冲刺期：100% 释放全部 cores 给多核解池工厂直到墙钟耗尽 =====
    clearTimeout(evoCutoffTimer);
    if (foundry.algorithmCount > 0 && remainingWallSecs() > 10) {
      phase(
        `终极全核冲刺（释放全部 ${cores}/${cores} 核 | 算法组合=${foundry.algorithmCount} 个 | 剩余 ${formatDurationSecs(remainingWallSecs())}）`,
      );
      if (!foundry.isRunning) {
        await foundry.start();
      }
      foundry.setTargetCores(cores, true);

      // 每 60 秒输出一次心跳转播并刷新报告，确保长时间运行可观测
      const progressTimer = setInterval(() => {
        const s = foundry.getSummary();
        log(
          `  [全核冲刺心跳] 已过 ${formatDurationSecs(elapsedWallSecs())} / 剩余 ${formatDurationSecs(remainingWallSecs())} | 历史最优=${pool.bestObjective ?? "-"} | 在池=${pool.size} | 累计求解=${s.totalWorkersRuns} 次 (CPU=${formatDurationSecs(s.totalCpuSecs)})`,
        );
        db.foundrySummary = s;
        db.save();
        db.writeMarkdownReport();
      }, 60_000);

      try {
        db.foundrySummary = await foundry.waitUntilDeadline();
      } finally {
        clearInterval(progressTimer);
      }
    } else {
      db.foundrySummary = await foundry.stopAndWait(true);
    }
  } finally {
    clearTimeout(evoCutoffTimer);
    if (foundry.isRunning) {
      db.foundrySummary = await foundry.stopAndWait(true);
    }
  }

  // 最终官方独立复核冠军解并写入最终报告
  const bestSol = pool.bestSolution();
  if (bestSol && fs.existsSync(pool.championArtifactPath)) {
    const check = await scoreSolutionFile(db.problem, pool.championArtifactPath);
    log(
      `[最终独立验算] ${pool.championArtifactPath} -> valid=${check.valid}, objective=${check.objective ?? "-"}`,
    );
  }
  db.runCompleted = true;
  if (!db.stopReason) {
    db.stopReason = `已完整执行总墙钟预算（${formatDurationSecs(wallBudgetSecs)}）并完成全核冲刺收尾`;
  }
  db.syncChampionFiles(db.config.syncBestToTarget);
  db.save();
  db.writeMarkdownReport();
  return db;
}

/** 独立多核解池求解命令（`bun src/cli.ts solve`）：给定一个或多个已演化算法与总预算，全核协作求解 */
export async function runStandaloneSolve(opts: {
  problem: ProblemConfig;
  algorithmPaths: string[];
  fromRunDir?: string;
  initSolutionPaths?: string[];
  wallBudgetSecs: number;
  cores: number;
  poolSize?: number;
  outDir?: string;
  log?: (msg: string) => void;
}): Promise<{ outDir: string; pool: SolutionPool; summary: FoundrySummary }> {
  const log = opts.log ?? console.log;
  const outDir = path.resolve(
    opts.outDir ?? path.join(RESULTS_DIR, opts.problem.name, `solve_${runTimestampSlug()}`),
  );
  ensureDir(outDir);

  const algoInputs: Array<{ id: string; name: string; codePath: string; role: FoundryAlgoRole }> = [];
  const seenPaths = new Set<string>();

  for (let i = 0; i < opts.algorithmPaths.length; i++) {
    const p = path.resolve(opts.algorithmPaths[i]);
    if (!fs.existsSync(p) || seenPaths.has(p)) continue;
    seenPaths.add(p);
    algoInputs.push({
      id: `algo_${i}_${path.basename(p, path.extname(p))}`,
      name: path.basename(p),
      codePath: p,
      role: "general",
    });
  }

  const initPaths = [...(opts.initSolutionPaths ?? [])];
  if (opts.fromRunDir) {
    const fromDir = path.resolve(opts.fromRunDir);
    if (fs.existsSync(path.join(fromDir, "state.json"))) {
      const prevDb = IslandDB.load(fromDir, opts.problem);
      for (const ind of prevDb.validIndividuals().slice(0, 12)) {
        const p = path.resolve(ind.codePath);
        if (!fs.existsSync(p) || seenPaths.has(p)) continue;
        seenPaths.add(p);
        const spec = prevDb.specs.find((s) => s.idx === ind.islandIdx);
        algoInputs.push({
          id: ind.id,
          name: ind.algorithmName || ind.islandSlug,
          codePath: p,
          role: mapIslandModeToFoundryRole(spec?.mode),
        });
      }
      const prevPool = readJsonIfExists<SolutionPoolState>(path.join(fromDir, "solutions", "pool.json"));
      if (prevPool) {
        for (const s of prevPool.solutions.slice(0, 8)) {
          if (fs.existsSync(s.filePath)) initPaths.push(s.filePath);
        }
      }
    }
  }

  if (algoInputs.length === 0) {
    throw new Error("未找到任何可用的候选求解器文件（请提供 --algorithm <file> 或 --from-run <run_dir>）。");
  }

  const startedAtMs = Date.now();
  const deadlineAtMs = startedAtMs + opts.wallBudgetSecs * 1000;
  const pool = new SolutionPool({
    runDir: outDir,
    problem: opts.problem,
    poolSize: opts.poolSize ?? 24,
  });

  // 预导入初始解并全部过官方评分器核验
  for (let i = 0; i < initPaths.length; i++) {
    const sp = path.resolve(initPaths[i]);
    if (!fs.existsSync(sp)) continue;
    const sc = await scoreSolutionFile(opts.problem, sp);
    if (sc.valid && sc.objective !== undefined && Number.isFinite(sc.objective)) {
      pool.admit({
        solutionPath: sp,
        objective: sc.objective,
        metrics: sc.metrics ?? {},
        sourceAlgorithmId: "init_seed",
        sourceAlgorithmName: path.basename(sp),
        sourceMode: "eval",
        seed: i,
        elapsedWallSecs: 0,
      });
    }
  }

  const foundry = new SolutionFoundry({
    problem: opts.problem,
    pool,
    workDir: path.join(outDir, "foundry"),
    startedAtMs,
    deadlineAtMs,
    maxCores: opts.cores,
    initialTargetCores: opts.cores,
    log,
  });

  log(
    `启动独立多核求解（问题=${opts.problem.name}，${opts.cores} 核 × ${formatDurationSecs(opts.wallBudgetSecs)}，候选算法=${algoInputs.length} 个，初始池=${pool.size} 个）`,
  );
  for (const a of algoInputs) {
    await foundry.registerAlgorithm(a);
  }
  if (foundry.algorithmCount === 0) {
    throw new Error("所有候选算法均编译失败，无法启动多核求解。");
  }

  await foundry.start();
  foundry.setTargetCores(opts.cores, true);
  const progressTimer = setInterval(() => {
    const s = foundry.getSummary();
    log(
      `  [多核求解心跳] 已过 ${formatDurationSecs((Date.now() - startedAtMs) / 1000)} / 剩余 ${formatDurationSecs(foundry.remainingWallSecs())} | 历史最优=${pool.bestObjective ?? "-"} | 在池=${pool.size} | 累计求解=${s.totalWorkersRuns} 次`,
    );
  }, 60_000);

  let summary: FoundrySummary;
  try {
    summary = await foundry.waitUntilDeadline();
  } finally {
    clearInterval(progressTimer);
  }

  writeJsonAtomic(path.join(outDir, "solve_summary.json"), {
    problem: opts.problem.name,
    cores: opts.cores,
    wallBudgetSecs: opts.wallBudgetSecs,
    bestObjective: pool.bestObjective,
    championArtifactPath: pool.championArtifactPath,
    summary,
  });
  return { outDir, pool, summary };
}

// ============================================================================
// 面向外部编排器（antigravity/workflow.py `step` 协议）的解池上下文与多核守护原语
// ============================================================================

export interface FoundryDaemonCommand {
  targetCores?: number;
  sprintMode?: boolean;
  stop?: boolean;
  syncDbSeq?: number;
  streamedCandidates?: Array<{
    id: string;
    name: string;
    codePath: string;
    role: FoundryAlgoRole;
  }>;
}

export interface FoundryDaemonStatus {
  pid: number;
  alive: boolean;
  updatedAtMs: number;
  algorithmCount: number;
  statsForPrompt: string;
  summary: FoundrySummary;
}

export function getFoundryDaemonPaths(runDir: string): {
  foundryDir: string;
  inboxDir: string;
  cmdPath: string;
  statusPath: string;
} {
  const foundryDir = path.join(path.resolve(runDir), "foundry");
  return {
    foundryDir,
    inboxDir: path.join(foundryDir, "inbox"),
    cmdPath: path.join(foundryDir, "daemon_cmd.json"),
    statusPath: path.join(foundryDir, "daemon_status.json"),
  };
}

export function isFoundryDaemonAlive(runDir: string): boolean {
  const { statusPath } = getFoundryDaemonPaths(runDir);
  const st = readJsonIfExists<FoundryDaemonStatus>(statusPath);
  return Boolean(st?.alive && Date.now() - Number(st.updatedAtMs ?? 0) < 15_000);
}

/** 原子合并更新 `foundry/daemon_cmd.json`（供 step 控制命令与 workflow.py 调度后台多核工厂） */
export function updateFoundryDaemonCommand(
  runDir: string,
  patch: Partial<FoundryDaemonCommand> & {
    addStreamedCandidate?: { id: string; name: string; codePath: string; role: FoundryAlgoRole };
    bumpSyncDb?: boolean;
  },
): FoundryDaemonCommand {
  const { foundryDir, cmdPath } = getFoundryDaemonPaths(runDir);
  ensureDir(foundryDir);
  const prev = readJsonIfExists<FoundryDaemonCommand>(cmdPath) ?? {};
  const streamed = Array.isArray(prev.streamedCandidates) ? [...prev.streamedCandidates] : [];
  if (patch.addStreamedCandidate) {
    const idx = streamed.findIndex((c) => c.id === patch.addStreamedCandidate?.id);
    if (idx >= 0) streamed[idx] = patch.addStreamedCandidate;
    else streamed.push(patch.addStreamedCandidate);
  }
  const next: FoundryDaemonCommand = {
    targetCores: patch.targetCores ?? prev.targetCores,
    sprintMode: patch.sprintMode ?? prev.sprintMode,
    stop: patch.stop ?? prev.stop,
    syncDbSeq: patch.bumpSyncDb ? (prev.syncDbSeq ?? 0) + 1 : (patch.syncDbSeq ?? prev.syncDbSeq),
    streamedCandidates: patch.streamedCandidates ?? streamed,
  };
  writeJsonAtomic(cmdPath, next);
  return next;
}

/** 从磁盘只读构建 solution 模式的实时解池上下文（供 `step plan-gen/plan-meta/plan-synthesis` 使用） */
export async function buildStepLiveContext(db: IslandDB): Promise<SolutionLiveContext | undefined> {
  if (db.config.goal !== "solution") return undefined;
  const startedAtMs = db.startedAtMs ?? Date.now();
  const wallBudgetSecs = db.config.wallBudgetSecs ?? 3600;
  const deadlineAtMs = db.deadlineAtMs ?? startedAtMs + wallBudgetSecs * 1000;
  const elapsedWallSecs = Math.max(0, (Date.now() - startedAtMs) / 1000);
  const remainingWallSecs = Math.max(0, (deadlineAtMs - Date.now()) / 1000);

  const pool = new SolutionPool({
    runDir: db.runDir,
    problem: db.problem,
    poolSize: db.config.poolSize,
    inboxDir: getFoundryDaemonPaths(db.runDir).inboxDir,
  });
  const bestSol = pool.bestSolution();
  const bestDiag = bestSol ? await runCustomDiagnoseTool(db, bestSol.filePath) : "";
  const daemonSt = readJsonIfExists<FoundryDaemonStatus>(getFoundryDaemonPaths(db.runDir).statusPath);

  return {
    poolSummary: pool.formatSummary(elapsedWallSecs, 8),
    bestSolutionPath: bestSol?.filePath,
    bestObjective: bestSol?.objective ?? null,
    bestSolutionDiag: bestDiag,
    foundryStats: daemonSt?.statsForPrompt || "",
    remainingWallSecs,
    totalWallSecs: wallBudgetSecs,
    cores: db.config.cores,
  };
}

/** 面向外部编排器的独立常驻多核解池工厂守护进程（唯一主写者，负责 inbox 消费、热注册、动态调核与冲刺收尾） */
export async function runFoundryDaemon(
  db: IslandDB,
  timeoutScale = 1.0,
  log: (msg: string) => void = console.error,
): Promise<FoundrySummary> {
  const wallBudgetSecs = db.config.wallBudgetSecs ?? 3600;
  const cores = Math.max(1, db.config.cores);
  const sched = computeStageSchedule(wallBudgetSecs, db.config.sprintRatio, timeoutScale);
  const startedAtMs = db.startedAtMs ?? Date.now();
  const deadlineAtMs = db.deadlineAtMs ?? startedAtMs + wallBudgetSecs * 1000;
  const reserveCores = cores >= 8 ? 4 : cores >= 4 ? 2 : 1;
  const bgCores = Math.max(1, cores - reserveCores);

  const { foundryDir, inboxDir, cmdPath, statusPath } = getFoundryDaemonPaths(db.runDir);
  ensureDir(foundryDir);
  ensureDir(inboxDir);

  const pool = new SolutionPool({
    runDir: db.runDir,
    problem: db.problem,
    poolSize: db.config.poolSize,
  });
  const foundry = new SolutionFoundry({
    problem: db.problem,
    pool,
    workDir: foundryDir,
    startedAtMs,
    deadlineAtMs,
    maxCores: cores,
    initialTargetCores: bgCores,
    bgWorkUnitSecs: sched.foundryBgWorkSecs,
    bgLongWorkUnitSecs: sched.foundryBgLongWorkSecs,
    sprintWorkUnitSecs: sched.foundrySprintWorkSecs,
    sprintLongWorkUnitSecs: sched.foundrySprintLongWorkSecs,
    log,
  });

  const registeredStreamed = new Set<string>();
  const registeredDbSig = new Map<string, string>();
  let lastSyncDbSeq = -1;
  let lastTargetCores = bgCores;
  let lastSprintMode = false;
  let stopRequested = false;

  const onSig = () => {
    stopRequested = true;
  };
  process.on("SIGINT", onSig);
  process.on("SIGTERM", onSig);

  const syncFromDiskDb = async () => {
    try {
      const freshDb = IslandDB.load(db.runDir, db.problem);
      const validIds = new Set<string>();
      for (const ind of freshDb.validIndividuals().slice(0, 16)) {
        validIds.add(ind.id);
        const spec = freshDb.specs.find((s) => s.idx === ind.islandIdx);
        const role = mapIslandModeToFoundryRole(spec?.mode);
        const sig = `${ind.codePath}|${role}|${ind.metrics.stagnant_fraction ?? ""}|${ind.warmDelta ?? ""}`;
        if (registeredDbSig.get(ind.id) === sig) continue;
        const ok = await foundry.registerAlgorithm({
          id: ind.id,
          name: ind.algorithmName || ind.islandSlug,
          codePath: ind.codePath,
          role,
          evalStagnationRate: ind.metrics.stagnant_fraction,
          evalWarmDelta: ind.warmDelta ?? null,
        });
        if (ok) {
          registeredDbSig.set(ind.id, sig);
          if (!foundry.isRunning) await foundry.start();
        }
      }
      // 剔除流式注入后未通过官方验证的算法
      for (const sid of Array.from(registeredStreamed)) {
        const ind = freshDb.individuals[sid];
        if (ind && !ind.valid && (ind.error || ind.evalJsonPath)) {
          foundry.unregisterAlgorithm(sid);
          registeredStreamed.delete(sid);
        }
      }
    } catch {
      // 忽略瞬时 state.json 读取异常
    }
  };

  const writeStatus = (alive: boolean) => {
    const summary = foundry.getSummary();
    writeJsonAtomic(statusPath, {
      pid: process.pid,
      alive,
      updatedAtMs: Date.now(),
      algorithmCount: foundry.algorithmCount,
      statsForPrompt: foundry.formatStatsForPrompt(),
      summary,
    } satisfies FoundryDaemonStatus);
  };

  log(
    `[Foundry Daemon] 已就绪（pid=${process.pid} | cores=${cores}，后台=${bgCores} 核 | 总预算=${formatDurationSecs(wallBudgetSecs)}）`,
  );

  let lastHeartbeatMs = Date.now();
  try {
    await syncFromDiskDb();
    writeStatus(true);

    while (!stopRequested && foundry.remainingWallSecs() > 1) {
      pool.drainInbox(inboxDir);
      const cmd = readJsonIfExists<FoundryDaemonCommand>(cmdPath);
      if (cmd) {
        if (Array.isArray(cmd.streamedCandidates)) {
          for (const sc of cmd.streamedCandidates) {
            if (registeredStreamed.has(sc.id) || registeredDbSig.has(sc.id)) continue;
            if (!fs.existsSync(sc.codePath)) continue;
            const policyErr = checkCandidatePolicy(db.problem, sc.codePath, db.config.codeLineHardLimit, {
              allowMultithread: db.config.allowMultithread,
            });
            if (policyErr !== null) continue;
            const ok = await foundry.registerAlgorithm(sc);
            if (ok) {
              registeredStreamed.add(sc.id);
              if (!foundry.isRunning) await foundry.start();
            }
          }
        }
        if (typeof cmd.syncDbSeq === "number" && cmd.syncDbSeq !== lastSyncDbSeq) {
          lastSyncDbSeq = cmd.syncDbSeq;
          await syncFromDiskDb();
        }
        const desiredCores =
          typeof cmd.targetCores === "number" && cmd.targetCores >= 1
            ? Math.min(cores, Math.round(cmd.targetCores))
            : lastTargetCores;
        const desiredSprint = Boolean(cmd.sprintMode);
        if (desiredCores !== lastTargetCores || desiredSprint !== lastSprintMode) {
          lastTargetCores = desiredCores;
          lastSprintMode = desiredSprint;
          if (!foundry.isRunning && foundry.algorithmCount > 0) {
            await foundry.start();
          }
          foundry.setTargetCores(desiredCores, desiredSprint);
        }
        if (cmd.stop) {
          stopRequested = true;
          break;
        }
      }

      writeStatus(true);

      if (Date.now() - lastHeartbeatMs >= 60_000 && foundry.isRunning) {
        lastHeartbeatMs = Date.now();
        const s = foundry.getSummary();
        log(
          `  [Foundry 心跳${lastSprintMode ? "/全核冲刺" : ""}] 已过 ${formatDurationSecs((Date.now() - startedAtMs) / 1000)} / 剩余 ${formatDurationSecs(foundry.remainingWallSecs())} | 历史最优=${pool.bestObjective ?? "-"} | 在池=${pool.size} | 累计求解=${s.totalWorkersRuns} 次 (CPU=${formatDurationSecs(s.totalCpuSecs)})`,
        );
      }

      await new Promise((r) => setTimeout(r, 1000));
    }
  } finally {
    process.off("SIGINT", onSig);
    process.off("SIGTERM", onSig);
  }

  pool.drainInbox(inboxDir);
  const summary = await foundry.stopAndWait(true);
  pool.drainInbox(inboxDir);

  const bestSol = pool.bestSolution();
  if (bestSol && fs.existsSync(pool.championArtifactPath)) {
    const check = await scoreSolutionFile(db.problem, pool.championArtifactPath);
    log(
      `[最终独立验算] ${pool.championArtifactPath} -> valid=${check.valid}, objective=${check.objective ?? "-"}`,
    );
  }

  try {
    const finalDb = IslandDB.load(db.runDir, db.problem);
    finalDb.foundrySummary = summary;
    finalDb.runCompleted = true;
    if (!finalDb.stopReason) {
      finalDb.stopReason = `已完整执行总墙钟预算（${formatDurationSecs(wallBudgetSecs)}）并完成全核冲刺收尾`;
    }
    finalDb.syncChampionFiles(finalDb.config.syncBestToTarget);
    finalDb.save();
    finalDb.writeMarkdownReport();
  } catch {
    // 忽略状态写回异常
  }

  writeStatus(false);
  return summary;
}

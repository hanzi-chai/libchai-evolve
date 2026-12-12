/**
 * libchai-evolve v3 元演化与自适应多岛引擎：
 * - 阶段 0A（Scout）：自主侦察问题数据结构、撰写 insights.md、编写自建诊断工具 tools/diagnose.ts、规划动态岛屿
 * - 阶段 0B（Bootstrap）：无预置基线时从零构建干净可验证初始求解器（或验证已有基线）
 * - 阶段 1..G（动态多岛演化 + 每代 Meta-Director 元反思与自适应继续/换血/收敛决策）
 * - 最终阶段（Grand Synthesis）：正交综合 + 极简消融重铸
 * 同时支持独立 CLI 后端（claude / codex / dsh）与外部步进协议（antigravity/workflow.py）。
 */

import fs from "node:fs";
import path from "node:path";
import { IslandDB } from "./archive.ts";
import type { CLIBatchRunner } from "./backends.ts";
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
import { SOLUTION_FILENAME, scoreSolutionFile } from "./solution.ts";
import { type FoundryAlgoRole, SolutionFoundry } from "./solution-foundry.ts";
import { collectSolutionFilesFromSources, SolutionPool } from "./solution-pool.ts";
import { formatCheckTimeCommand, installCheckTimeTool, writeTaskClock } from "./task-clock.ts";
import type {
  AgentOutput,
  AgentTask,
  EvolutionMode,
  FoundrySummary,
  GenerationAudit,
  ImportedAlgorithmRef,
  Individual,
  IslandSpec,
  MetaDecisionKind,
  ProblemConfig,
  RunSettings,
  StageSchedule,
  SynthesisSpec,
} from "./types.ts";
import {
  budgetLevelToSecs,
  countFileLines,
  ensureDir,
  formatBudgetLevel,
  formatDurationSecs,
  nowTimestamp,
  RESULTS_DIR,
  readJsonIfExists,
  runTimestampSlug,
  Semaphore,
  secsToNearestBudgetLevel,
  sha256Hex,
  writeJsonAtomic,
} from "./utils.ts";
import { evaluateBatch, runCustomDiagnoseTool, runOfficialVerifier } from "./verifier.ts";

/** 方案无关的默认最终融合变体：正交融合 + 精简消融 */
const DEFAULT_SYNTHESIS_VARIANTS: SynthesisSpec[] = [
  {
    slug: "hybrid_orthogonal",
    title: "终极融合 A：正交优势引擎综合",
    mission:
      "综合各岛屿在正式多种子验证中经过证明的互补优势（如最快的无损评估内核 + 最强的结构探索与跳坑机制），构建清晰紧凑、跨种子低方差的统一求解器。",
  },
  {
    slug: "lean_ablation",
    title: "终极融合 B：极简消融与低方差重铸",
    mission:
      "专门对抗代码膨胀与算子堆砌！审视所有供体，只保留经实测具有显著净收益的核心机制，彻底删除低效或重叠代码，重铸为极致简洁、高缓存命中、低方差的标杆实现。",
  },
];

export interface RunOptions {
  problem: ProblemConfig;
  wallBudgetSecs?: number;
  cores?: number;
  sprintRatio?: number;
  poolSize?: number;
  importRuns?: string[];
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
  migrationInterval?: number;
  codeLineSoftLimit?: number;
  codeLineHardLimit?: number;
  defaultAgent: string;
  islandAgents?: string[];
  metaAgent?: string;
  synthesisAgent?: string;
  agentSelfTestBudget?: number;
  evalFullBudget?: number;
  evalSeeds?: string;
  maxEvalConcurrency?: number;
  includeSynthesisPhase?: boolean;
  numSynthesisVariants?: number;
  recordToLedger?: boolean;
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
  return Array.from({ length: count }, (_, idx) => ({
    idx,
    slug: `island_${idx}`,
    title: `探索岛 ${idx + 1}`,
    paradigm: "自主探索",
    mission: "根据问题数据和现有实验自主提出可检验的求解假设。",
    keyIdeas: [],
    bornAtGen: 0,
    mode: "explore",
  }));
}

/** 从任意多个历史运行目录客观导入精英「解法」与经官方验算的「解」（不注入主观文本偏见，保持每次从零知识演化） */
export async function importPriorRuns(
  db: IslandDB,
  runDirs: string[],
  log: (msg: string) => void = console.log,
): Promise<{ importedSolutions: number; importedAlgorithms: number }> {
  const cleanedDirs = Array.from(
    new Set(
      runDirs
        .map((d) => d.trim())
        .filter(Boolean)
        .map((d) => path.resolve(d)),
    ),
  );
  if (cleanedDirs.length === 0) return { importedSolutions: 0, importedAlgorithms: 0 };

  // 1. 客观验算并导入历史「解」（自动受谱系根与单盆地封顶保护，天然融合多 run 正交盆地）
  let importedSolutions = 0;
  const sourceRoots = new Map<string, string>();
  const solFiles = collectSolutionFilesFromSources(cleanedDirs, sourceRoots);
  if (solFiles.length > 0) {
    const pool = new SolutionPool({ runDir: db.runDir, problem: db.problem, poolSize: db.config.poolSize });
    for (let i = 0; i < solFiles.length; i++) {
      const sc = await scoreSolutionFile(db.problem, solFiles[i]);
      if (sc.valid) {
        const adm = pool.admit({
          solutionPath: solFiles[i],
          objectives: sc.objectives,
          metrics: sc.metrics ?? {},
          sourceRoot: sourceRoots.get(solFiles[i]),
          sourceAlgorithmId: "imported_sol",
          sourceAlgorithmName: path.basename(solFiles[i]),
          sourceMode: "eval",
          seed: i + 1,
          elapsedWallSecs: 0,
        });
        if (adm.admitted) importedSolutions += 1;
      }
    }
    log(
      `[跨运行导入·解] 扫描 ${cleanedDirs.length} 个目录共 ${solFiles.length} 个候选解 -> 验算入池 ${importedSolutions} 个（前沿点数=${pool.frontier.length}，独立谱系=${pool.distinctBasinCount()}）`,
    );
  }

  // 2. 客观采集并按源码哈希去重导入历史精英「解法」（复制至 run_dir/imported/，自包含只读参考）
  ensureDir(db.importedDir);
  const seenHashes = new Set<string>();
  const collected: ImportedAlgorithmRef[] = [];
  const ext = path.extname(db.problem.candidateFilename) || ".rs";

  const tryAddSolver = (opts: {
    originRun: string;
    originId: string;
    algorithmName: string;
    srcPath: string;
    objectives: ImportedAlgorithmRef["objectives"];
    keyMechanisms: string[];
  }) => {
    if (!fs.existsSync(opts.srcPath)) return;
    if (
      checkCandidatePolicy(opts.srcPath, db.config.codeLineHardLimit, {
        allowMultithread: db.config.allowMultithread,
      }) !== null
    ) {
      return;
    }
    const content = fs.readFileSync(opts.srcPath, "utf-8");
    const h = sha256Hex(content);
    if (seenHashes.has(h)) return;
    seenHashes.add(h);
    const idx = collected.length + 1;
    const safeRun = sanitizeSlug(opts.originRun, "run").slice(0, 24);
    const safeOrig = sanitizeSlug(opts.originId, `algo_${idx}`).slice(0, 28);
    const impId = `imp_${String(idx).padStart(2, "0")}_${safeOrig}`;
    const destPath = path.join(db.importedDir, `${impId}_${safeRun}${ext}`);
    fs.copyFileSync(opts.srcPath, destPath);
    collected.push({
      id: impId,
      originRun: opts.originRun,
      originId: opts.originId,
      algorithmName: opts.algorithmName || opts.originId,
      codePath: destPath,
      codeLines: countFileLines(destPath),
      objectives: opts.objectives,
      keyMechanisms: opts.keyMechanisms.slice(0, 4),
    });
  };

  for (const runPath of cleanedDirs) {
    if (!fs.existsSync(runPath) || !fs.statSync(runPath).isDirectory()) continue;
    const originRun = path.basename(runPath);
    if (fs.existsSync(path.join(runPath, "state.json"))) {
      try {
        const prevDb = IslandDB.load(runPath, db.problem);
        const fStats = readJsonIfExists<FoundrySummary>(path.join(runPath, "foundry", "foundry_stats.json"));
        if (fStats) prevDb.syncFoundryStats(fStats);
        for (const ind of prevDb.selectPortfolioIndividuals(6)) {
          if (ind.role === "baseline" && prevDb.validIndividuals().length > 1) continue;
          tryAddSolver({
            originRun,
            originId: ind.id,
            algorithmName: ind.algorithmName || ind.islandSlug,
            srcPath: ind.codePath,
            objectives: ind.objectives,
            keyMechanisms: ind.keyMechanisms,
          });
        }
      } catch {
        // 忽略损坏的历史 state.json
      }
    }
    const champCode = path.join(runPath, "champion", `best_${db.problem.candidateFilename}`);
    if (fs.existsSync(champCode)) {
      tryAddSolver({
        originRun,
        originId: "champion",
        algorithmName: `${originRun} 冠军解法`,
        srcPath: champCode,
        objectives: null,
        keyMechanisms: [],
      });
    }
  }

  db.importedAlgorithms = collected.slice(0, 12);
  if (db.importedAlgorithms.length > 0) {
    db.save();
    log(
      `[跨运行导入·解法] 已从 ${cleanedDirs.length} 个历史目录导入 ${db.importedAlgorithms.length} 个不重复精英解法至 ${db.importedDir}`,
    );
  }
  return { importedSolutions, importedAlgorithms: db.importedAlgorithms.length };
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
  sprintRatio = 0.12,
  timeoutScale = 1.0,
): StageSchedule {
  const w = wallBudgetSecs;
  const scale = Math.max(0.5, Math.min(2.5, timeoutScale));
  const sprintReserveSecs = clampInt(w * sprintRatio, 0, Math.min(w, 14400)); // 终局纯收割尾窗封顶 4 小时
  // 紧凑高信噪比阶段排期：压缩 0A/0B/Meta 冗余等待，在同样预算内换取更多有效演化代数与波次收割
  const scoutTimeoutSecs = clampInt(w * 0.065 * scale, 360, 720); // 1h->6m, 2h->7.8m，封顶 12m
  const bootstrapTimeoutSecs = clampInt(w * 0.065 * scale, 360, 720); // 1h->6m, 2h->7.8m，封顶 12m
  const islandTimeoutSecs = clampInt(w * 0.105 * scale, 480, 1500); // 1h->8m, 2h->12.6m，封顶 25m
  const metaTimeoutSecs = clampInt(w * 0.055 * scale, 240, 600); // 1h->4m, 2h->6.6m，封顶 10m
  const synthesisTimeoutSecs = clampInt(w * 0.09 * scale, 420, 1200); // 1h->7m, 2h->10.8m，封顶 20m
  const synthesisReserveSecs = clampInt(synthesisTimeoutSecs * 0.65, 360, synthesisTimeoutSecs);
  // 每代验证后的自适应全核收割窗口：让新算法先跑满多核冷/热样本，连续破纪录时自动延长至 harvestMaxSecs
  const harvestBaseSecs = clampInt(w * 0.025, 90, 240); // 1h->90s, 2h->3m, 4h+->4m
  const harvestMaxSecs = clampInt(harvestBaseSecs * 2.2, 180, 540); // 1h->3.3m, 2h->6.6m, 4h+->9m
  // 官方主评测挡位 R_eval：默认 R0(1m)，总时长很长时按对数阶梯适当增长（>6h -> R1=2m, >24h -> R2=4m）
  const evalBudgetLevel = w <= 6 * 3600 ? 0 : w <= 24 * 3600 ? 1 : 2;
  const evalFullBudgetSecs = budgetLevelToSecs(evalBudgetLevel);
  const maxGenerations = clampInt(Math.floor(w / 600), 12, 200); // 1h->12, 2h->12, 1d->144, 1w->200
  return {
    wallBudgetSecs: w,
    sprintReserveSecs,
    synthesisReserveSecs,
    harvestBaseSecs,
    harvestMaxSecs,
    scoutTimeoutSecs,
    bootstrapTimeoutSecs,
    islandTimeoutSecs,
    metaTimeoutSecs,
    synthesisTimeoutSecs,
    evalBudgetLevel,
    evalFullBudgetSecs,
    maxGenerations,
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
    if (problem.targets.length && JSON.stringify(problem.targets) !== JSON.stringify(db.problem.targets))
      throw new Error("续跑目标与保存的配置不一致");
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
  if (fs.existsSync(path.join(runDir, "state.json")))
    throw new Error(`运行目录已存在：${runDir}，续跑请使用 --resume`);
  ensureDir(runDir);

  const cores = opts.cores ?? opts.maxEvalConcurrency ?? 4;
  if (!Number.isInteger(cores) || cores < 1) throw new Error("核数必须为正整数。");
  const wallBudgetSecs = opts.wallBudgetSecs ?? 3600;
  if (!Number.isFinite(wallBudgetSecs) || wallBudgetSecs <= 0) throw new Error("墙钟预算必须大于零。");
  const sprintRatio = Math.min(0.5, Math.max(0, opts.sprintRatio ?? 0.12));
  const poolSize = Math.max(4, opts.poolSize ?? 24);
  const importRuns = (opts.importRuns ?? []).map((s) => s.trim()).filter(Boolean);
  const allowMultithread = Boolean(opts.allowMultithread);
  const sched = computeStageSchedule(wallBudgetSecs, sprintRatio);

  const mode: EvolutionMode = opts.mode ?? (opts.generations !== undefined ? "fixed" : "adaptive");
  const maxGenerations = Math.max(1, opts.maxGenerations ?? opts.generations ?? sched.maxGenerations);
  const generations = mode === "fixed" ? Math.max(1, opts.generations ?? maxGenerations) : maxGenerations;
  const minGenerations = Math.min(
    maxGenerations,
    Math.max(1, opts.minGenerations ?? (mode === "adaptive" ? 2 : maxGenerations)),
  );

  const numIslands = Math.max(2, opts.numIslands ?? 4);
  const islandAgents = opts.islandAgents ?? [];
  const metaAgent = opts.metaAgent || opts.defaultAgent;
  const synthesisAgent = opts.synthesisAgent || opts.defaultAgent;
  const agentsSummary =
    islandAgents.length > 0
      ? Array.from({ length: numIslands }, (_, idx) => islandAgents[idx % islandAgents.length]).join(",")
      : opts.defaultAgent;

  const settings: RunSettings = {
    runName,
    targets: problem.targets,
    problem: problem.name,
    wallBudgetSecs,
    cores,
    sprintRatio,
    poolSize,
    importRuns: importRuns.length > 0 ? importRuns : undefined,
    allowMultithread,
    baselineOverride: opts.baselineOverride,
    zeroBaseline: Boolean(opts.zeroBaseline || (!opts.baselineOverride && importRuns.length === 0)),
    mode,
    numIslands,
    generations,
    minGenerations,
    maxGenerations,
    refreshPatience: Math.max(1, opts.refreshPatience ?? 2),
    stopPatience: Math.max(1, opts.stopPatience ?? 2),
    maxRefreshes: Math.max(0, opts.maxRefreshes ?? 3),
    migrationInterval: Math.max(1, opts.migrationInterval ?? 2),
    codeLineSoftLimit: opts.codeLineSoftLimit ?? 2200,
    codeLineHardLimit: opts.codeLineHardLimit ?? 3500,
    defaultAgent: opts.defaultAgent,
    islandAgents,
    metaAgent,
    synthesisAgent,
    agentsSummary,
    agentSelfTestBudget: opts.agentSelfTestBudget ?? 7.5,
    evalBudgetLevel:
      opts.evalFullBudget !== undefined
        ? secsToNearestBudgetLevel(opts.evalFullBudget)
        : sched.evalBudgetLevel,
    evalFullBudget:
      opts.evalFullBudget !== undefined
        ? budgetLevelToSecs(secsToNearestBudgetLevel(opts.evalFullBudget))
        : sched.evalFullBudgetSecs,
    evalSeeds: opts.evalSeeds ?? "101,202",
    maxEvalConcurrency: opts.maxEvalConcurrency ?? Math.min(numIslands, cores),
    includeSynthesisPhase: opts.includeSynthesisPhase ?? true,
    numSynthesisVariants: opts.numSynthesisVariants ?? DEFAULT_SYNTHESIS_VARIANTS.length,
    recordToLedger: opts.recordToLedger ?? true,
  };

  const db = new IslandDB(runDir, problem, settings, []);
  db.ensureWorkspaceDirs();
  installCheckTimeTool(runDir);
  db.save();

  if (importRuns.length > 0) {
    await importPriorRuns(db, importRuns, log);
  }

  const evalLevelLabel = formatBudgetLevel(settings.evalBudgetLevel ?? 0);
  const budgetNote = `限时求解（${cores} 核 × ${formatDurationSecs(wallBudgetSecs)}），校准 ${evalLevelLabel}`;
  log(
    `启动 Meta-Evolve '${runName}'（问题=${problem.name}，目录=${runDir}）| ${budgetNote} | mode=${mode}（min=${minGenerations}, max=${maxGenerations}）, islands=${numIslands}, zeroBaseline=${settings.zeroBaseline}`,
  );
  return db;
}

/** 阶段 0A：规划 Scout 侦察任务（已完成时返回 null） */
export function planScout(
  db: IslandDB,
  needsInlineJsonFn: (agentName: string) => boolean,
  log: (msg: string) => void = console.log,
  stageBudgetSecs?: number,
  retryHint?: string,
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
    retryHint,
  });
  fs.writeFileSync(promptPath, prompt, "utf-8");

  const task: AgentTask = {
    taskId,
    role: "Phase 0A: Problem Scout",
    agentName,
    prompt,
    promptPath,
    schema: SCOUT_OUTPUT_SCHEMA,
    cwd: db.runDir,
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

function makeEmptyIndividual(
  init: Pick<
    Individual,
    "id" | "generation" | "islandIdx" | "islandSlug" | "role" | "codePath" | "agentName"
  > &
    Partial<Individual>,
): Individual {
  return {
    parentIds: [],
    migrantIds: [],
    valid: false,
    error: "",
    algorithmName: "",
    hypothesis: "",
    keyMechanisms: [],
    agentNotes: "",
    objectives: null,
    metrics: {},
    seedScores: {},
    codeLines: 0,
    diagnosticsSummary: "",
    customDiagnostics: "",
    evalJsonPath: "",
    artifactPath: "",
    createdAt: nowTimestamp(),
    ...init,
  };
}

/** 解析阶段 0B 可直接验证的外部/导入参考基线（若启用 zeroBaseline 则仅尊重显式 baselineOverride） */
function resolveExternalBaseline(db: IslandDB): { codePath: string; label: string } | null {
  if (db.config.baselineOverride) {
    const p = path.resolve(db.problem.problemDir, db.config.baselineOverride);
    if (fs.existsSync(p)) return { codePath: p, label: `预置基线 (${path.basename(p)})` };
  }
  if (db.config.zeroBaseline) return null;
  const topImp = db.importedAlgorithms.find((a) => fs.existsSync(a.codePath));
  if (topImp) {
    return { codePath: topImp.codePath, label: `导入基线 (${topImp.originRun}/${topImp.originId})` };
  }
  return null;
}

/** 阶段 0B：规划零基线冷启动求解器（若已有外部/导入参考基线，则返回 null，由 finishBootstrap 直接验证） */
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

  const extBase = resolveExternalBaseline(db);
  if (extBase) {
    log(
      `阶段 0B：检测到参考基线 ${extBase.label}（${extBase.codePath}），跳过冷启动编写，直接进入官方验证。`,
    );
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
    cwd: db.runDir,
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

  const extBase = resolveExternalBaseline(db);
  if (extBase) {
    fs.copyFileSync(extBase.codePath, baseCode);
    algoName = extBase.label;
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
          : path.resolve(db.runDir, res.candidate_path);
        if (fs.existsSync(rp)) fs.copyFileSync(rp, baseCode);
      }
    }
  }

  const sem0 = new Semaphore(1);
  const artOut = path.join(baseDir, SOLUTION_FILENAME);
  const collectDir = runtimeOpts?.pool ? path.join(baseDir, "eval_artifacts") : null;
  const fullJson = path.join(baseDir, "eval_full.json");
  const evalLevel = db.config.evalBudgetLevel ?? secsToNearestBudgetLevel(db.config.evalFullBudget);
  const { report: baseRep, summary: baseTxt } = await runOfficialVerifier({
    problem,
    candidatePath: baseCode,
    budgetLevel: evalLevel,
    extraBudgetLevels: evalLevel > -3 ? [evalLevel - 1] : [],
    seeds: db.config.evalSeeds,
    jsonOut: fullJson,
    artifactOut: artOut,
    collectAllArtifactsDir: collectDir,
    seedConcurrency: Math.max(3, runtimeOpts?.seedConcurrency ?? 1),
    allowMultithread: db.config.allowMultithread,
    frameworkHardLineLimit: db.config.codeLineHardLimit,
    signal: runtimeOpts?.signal,
    sem: sem0,
    experiment: {
      runDir: db.runDir,
      cores: db.config.cores,
      algorithmId: "baseline",
      algorithmName: algoName,
      pool: runtimeOpts?.pool,
      startedAtMs: runtimeOpts?.startedAtMs,
      log,
    },
  });

  const customDiag = baseRep.valid ? await runCustomDiagnoseTool(db, artOut) : "";
  if (customDiag) {
    fs.writeFileSync(path.join(baseDir, "custom_diagnose.txt"), `${customDiag}\n`, "utf-8");
  }

  const baseInd = makeEmptyIndividual({
    id: "baseline",
    generation: 0,
    islandIdx: -1,
    islandSlug: "baseline",
    role: "baseline",
    codePath: baseCode,
    agentName,
    algorithmName: algoName,
    hypothesis,
    keyMechanisms,
    agentNotes,
    evalJsonPath: fullJson,
  });

  db.populateFromEvalReport(baseInd, baseRep, baseTxt, fullJson, artOut, customDiag);
  db.baselineId = baseInd.id;
  db.bootstrapCompleted = true;
  db.add(baseInd);
  db.syncChampionFiles();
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
  db.captureGenerationStart(gen);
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
      cwd: db.runDir,
      workDir: candDir,
      candidatePath: candPath,
      resultFile,
    });

    individuals.push(
      makeEmptyIndividual({
        id: indId,
        generation: gen,
        islandIdx: spec.idx,
        islandSlug: spec.slug,
        role: "island",
        codePath: candPath,
        agentName,
        parentIds: parent ? [parent.id] : [],
        migrantIds: migrant ? [migrant.id] : [],
      }),
    );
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
  await evaluateBatch({
    db,
    candidates: inds,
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
    log(`=== 第 ${gen} 代验证结束 | 冷启动校准最佳: ${champ.id} (${db.formatBriefMetrics(champ)}) ===`);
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
  const nextStagnant = progress.primaryImproved ? 0 : db.stagnantStreak + 1;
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
    cwd: db.runDir,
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
  const nextStagnant = planRaw?.nextStagnant ?? (progress.primaryImproved ? 0 : db.stagnantStreak + 1);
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

  // 更新假说队列（仅在 Meta-Director 显式提供非空队列时覆盖，允许缺省沿用旧队列）
  if (res && Array.isArray(res.hypotheses_backlog) && res.hypotheses_backlog.length > 0) {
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

  const forceWeakestRefresh = (specs: IslandSpec[]) => {
    const ranks = new Map(db.validIndividuals().map((ind, i) => [ind.id, i]));
    const weakness = (spec: IslandSpec) => ranks.get(db.islandBest(spec.idx)?.id ?? "") ?? Infinity;
    const ranked = [...specs].sort((a, b) => weakness(b) - weakness(a));
    for (const target of ranked.slice(0, Math.min(2, ranked.length))) {
      target.mode = "refresh";
      target.bornAtGen = gen;
    }
  };

  // 若还将继续下一代，按 Meta-Director 规划动态更新岛屿阵容
  if (finalDecision !== "stop_to_synthesis" && res && Array.isArray(res.next_islands)) {
    const usedSlugs = new Set<string>();
    const updatedSpecs: IslandSpec[] = [];
    let replacedCount = 0;
    const nextIslandsRaw = (res.next_islands as unknown[]).map((entry) =>
      entry && typeof entry === "object" ? (entry as Record<string, unknown>) : undefined,
    );
    const modeDefaults: Record<string, { mode: IslandSpec["mode"]; suffix?: string; mission?: string }> = {
      assign_breaker: {
        mode: "breaker",
        suffix: "深水破壁",
        mission: "直击当前历史最优解残余冲突瓶颈，构建强力 --init 热启动定向破壁精修器",
      },
      assign_refine: {
        mode: "refine",
        suffix: "热启动精修",
        mission: "强化 --init 精英解池深水热启动精修与长程收敛能力",
      },
      assign_simplify: {
        mode: "simplify",
        suffix: "精简消融",
        mission: "执行配对 A/B 消融瘦身，删除低效冗余代码并压低方差",
      },
    };

    for (let slot = 0; slot < db.specs.length; slot++) {
      const oldSpec = db.specs[slot];
      const nextRaw =
        nextIslandsRaw.find((x) => x !== undefined && Number(x.idx) === slot) ?? nextIslandsRaw[slot];
      if (!nextRaw) {
        updatedSpecs.push({
          ...oldSpec,
          idx: slot,
          slug: makeUniqueSlug(oldSpec.slug, usedSlugs),
          mode: "deepen",
        });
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
        updatedSpecs.push({
          idx: slot,
          slug: makeUniqueSlug(sanitizeSlug(String(nextRaw.slug ?? ""), `fresh_${gen}_${slot}`), usedSlugs),
          title: String(nextRaw.title || `换血新岛 ${slot}`),
          paradigm: String(nextRaw.paradigm || "全新正交范式"),
          mission: String(nextRaw.mission || "跳出旧模板，探索全新假说"),
          keyIdeas: Array.isArray(nextRaw.key_ideas) ? nextRaw.key_ideas.map(String) : [],
          bornAtGen: gen,
          mode: "refresh",
        });
      } else {
        const meta = modeDefaults[action] ?? { mode: "deepen" as const };
        const baseTitle = oldSpec.title.replace(/(?:（(?:深水破壁|热启动精修|精简消融)）)+$/g, "");
        updatedSpecs.push({
          idx: slot,
          slug: makeUniqueSlug(sanitizeSlug(String(nextRaw.slug || oldSpec.slug), oldSpec.slug), usedSlugs),
          title: String(nextRaw.title || (meta.suffix ? `${baseTitle}（${meta.suffix}）` : oldSpec.title)),
          paradigm: String(nextRaw.paradigm || oldSpec.paradigm),
          mission: String(nextRaw.mission || meta.mission || oldSpec.mission),
          keyIdeas:
            Array.isArray(nextRaw.key_ideas) && nextRaw.key_ideas.length > 0
              ? nextRaw.key_ideas.map(String)
              : oldSpec.keyIdeas,
          bornAtGen: oldSpec.bornAtGen ?? 0,
          mode: meta.mode,
        });
      }
    }

    if (finalDecision === "refresh" && replacedCount === 0 && updatedSpecs.length >= 2) {
      forceWeakestRefresh(updatedSpecs);
    }
    db.specs = updatedSpecs;
  } else if (finalDecision !== "stop_to_synthesis") {
    const fallbackSpecs: IslandSpec[] = db.specs.map((oldSpec) => {
      const latest = db
        .islandHistory(oldSpec.idx)
        .filter((x) => x.valid)
        .slice(-1)[0];
      return { ...oldSpec, mode: latest && latest.codeLines > cfg.codeLineSoftLimit ? "simplify" : "deepen" };
    });
    if (finalDecision === "refresh" && fallbackSpecs.length >= 2) {
      forceWeakestRefresh(fallbackSpecs);
    } else if (fallbackSpecs.length >= 3) {
      const bestChamp = db.globalBest();
      const nonChamp = fallbackSpecs.filter((s) => !bestChamp || s.idx !== bestChamp.islandIdx);
      if (nonChamp.length >= 1) nonChamp[0].mode = "breaker";
      if (nonChamp.length >= 2) nonChamp[1].mode = "refine";
    }
    db.specs = fallbackSpecs;
  }

  const audit: GenerationAudit = {
    generation: gen,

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

  const synthSpecs = DEFAULT_SYNTHESIS_VARIANTS.slice(0, Math.max(1, db.config.numSynthesisVariants));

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
      cwd: db.runDir,
      workDir: candDir,
      candidatePath: candPath,
      resultFile,
    });

    individuals.push(
      makeEmptyIndividual({
        id: indId,
        generation: db.completedGenerations + 1,
        islandIdx: 100 + vIdx,
        islandSlug: sp.slug,
        role: "synthesis",
        codePath: candPath,
        agentName: synthAgent,
        parentIds: [donors[0].id],
        migrantIds: donors.slice(1).map((d) => d.id),
      }),
    );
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
  await evaluateBatch({
    db,
    candidates: inds,
    log,
    pool: runtimeOpts?.pool,
    startedAtMs: runtimeOpts?.startedAtMs,
    seedConcurrency: runtimeOpts?.seedConcurrency,
    signal: runtimeOpts?.signal,
  });

  db.synthesisCompleted = true;
  db.save();
  db.syncChampionFiles();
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
      if (typeof res.warm_start_id === "string") ind.preferredParentId = res.warm_start_id;
      if (typeof res.candidate_path === "string" && !fs.existsSync(task.candidatePath)) {
        const rp = path.isAbsolute(res.candidate_path)
          ? res.candidate_path
          : path.resolve(task.cwd, res.candidate_path);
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

async function registerIndToFoundry(
  foundry: SolutionFoundry,
  db: IslandDB,
  ind: Individual,
  roleOverride?: FoundryAlgoRole,
): Promise<boolean> {
  const spec = db.specs.find((s) => s.idx === ind.islandIdx);
  return foundry.registerAlgorithm({
    id: ind.id,
    name: ind.algorithmName || ind.islandSlug,
    codePath: ind.codePath,
    preferredParentId: ind.preferredParentId,
    role: roleOverride ?? mapIslandModeToFoundryRole(spec?.mode),
  });
}

async function registerImportedToFoundry(
  foundry: SolutionFoundry,
  db: IslandDB,
  registeredSig?: Map<string, string>,
): Promise<void> {
  for (const imp of db.importedAlgorithms) {
    const sig = `imp|${imp.codePath}`;
    if (registeredSig?.get(imp.id) === sig) continue;
    const ok = await foundry.registerAlgorithm({
      id: imp.id,
      name: `[导入] ${imp.algorithmName}`,
      codePath: imp.codePath,
      role: "general",
    });
    if (ok) registeredSig?.set(imp.id, sig);
  }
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
  const limit = AbortSignal.timeout(Math.max(1, Math.ceil(maxBatchSecs * 1000)));
  await runBatchAndSaveErrors(runner, tasks, AbortSignal.any([parentSignal, limit]), onTaskDone);
}

/** 所有后端共用此循环。每阶段的截止时刻由总截止、终局冲刺、融合验证倒排得到。 */
export async function runEvolutionWithCLI(
  opts: RunOptions,
  runner: CLIBatchRunner,
  log: (msg: string) => void = console.log,
  phase: (name: string) => void = log,
): Promise<IslandDB> {
  const db = await initOrResumeRun(opts, log);
  if (db.runCompleted) return db;
  const cfg = db.config;
  const sched = computeStageSchedule(
    cfg.wallBudgetSecs,
    cfg.sprintRatio,
    runner.getTimeoutScale(cfg.defaultAgent),
  );
  const startedAtMs = db.startedAtMs ?? Date.now();
  const deadlineAtMs = db.deadlineAtMs ?? startedAtMs + cfg.wallBudgetSecs * 1000;
  const timing = { startedAtMs, deadlineAtMs, sprintReserveSecs: sched.sprintReserveSecs };
  Object.assign(db, { startedAtMs, deadlineAtMs });
  db.save();
  const remaining = (until: number) => Math.max(0, (until - Date.now()) / 1000);
  const reviewSecs = Math.min(90, cfg.wallBudgetSecs * 0.05);
  const searchDeadline = deadlineAtMs - reviewSecs * 1000;
  const sprintAt = searchDeadline - sched.sprintReserveSecs * 1000;
  const cores = cfg.cores;
  const background = Math.max(0, cores - 1);
  const pool = new SolutionPool({ runDir: db.runDir, problem: db.problem, poolSize: cfg.poolSize });
  const foundry = new SolutionFoundry({
    problem: db.problem,
    pool,
    workDir: path.join(db.runDir, "foundry"),
    startedAtMs,
    deadlineAtMs: searchDeadline,
    maxCores: cores,
    initialTargetCores: background,
    baseEvalLevel: cfg.evalBudgetLevel,
    log,
  });
  // 校准包含主种子、半时长、两类热启；为边界候选的配对复测再留一波。
  const seedCount = cfg.evalSeeds.split(",").length;
  const calibration = (candidates: number) =>
    15 + cfg.evalFullBudget * (Math.ceil((candidates * (seedCount + 2)) / cores) + 2);
  const fusionSecs =
    cfg.includeSynthesisPhase && !db.synthesisCompleted
      ? sched.synthesisReserveSecs + calibration(cfg.numSynthesisVariants ?? 2)
      : 0;
  const generationsEnd = sprintAt - fusionSecs * 1000;
  const needsInline = (a: string) => runner.needsInlineJson(a);
  const context = async (): Promise<SolutionLiveContext> => {
    const best = pool.bestSolution();
    return {
      poolSummary: pool.formatSummary((Date.now() - startedAtMs) / 1000, 5),
      bestSolutionPath: best?.filePath,
      representativeObjectives: best?.objectives,
      bestSolutionDiag: best ? await runCustomDiagnoseTool(db, best.filePath) : "",
      foundryStats: foundry.formatStatsForPrompt(),
      remainingWallSecs: remaining(deadlineAtMs),
      totalWallSecs: cfg.wallBudgetSecs,
      cores,
    };
  };
  const signalUntil = (until: number) => AbortSignal.timeout(Math.max(1, Math.ceil(remaining(until) * 1000)));
  const run = async (batch: PlannedBatch, cap: number, until: number, stream = false) => {
    const seconds = Math.min(cap, remaining(until));
    if (seconds <= 0) return;
    phase(`${batch.phaseLabel}（上限 ${formatDurationSecs(seconds)}）`);
    const onDone = async (idx: number, task: AgentTask) => {
      if (!fs.existsSync(task.candidatePath) || remaining(until) <= 0) return;
      const ind = batch.individuals[idx];
      if (
        checkCandidatePolicy(task.candidatePath, cfg.codeLineHardLimit, {
          allowMultithread: cfg.allowMultithread,
        })
      )
        return;
      await foundry.registerAlgorithm({
        id: ind.id,
        name: ind.islandSlug,
        codePath: task.candidatePath,
        role: mapIslandModeToFoundryRole(db.specs.find((s) => s.idx === ind.islandIdx)?.mode),
      });
      if (!foundry.isRunning && foundry.algorithmCount) await foundry.start();
    };
    await runBatchWithCap(
      db,
      runner,
      batch.tasks,
      batch.phaseLabel,
      signalUntil(until),
      seconds,
      timing,
      stream ? onDone : undefined,
    );
  };
  const evidence = (until: number) => ({
    pool,
    startedAtMs,
    seedConcurrency: cores,
    signal: signalUntil(until),
  });
  const save = () => {
    db.foundrySummary = foundry.getSummary();
    db.syncFoundryStats(db.foundrySummary);
    db.save();
    db.writeMarkdownReport();
  };
  const harvest = async (until: number) => {
    if (!foundry.isRunning || remaining(until) < 1) return;
    foundry.setTargetCores(cores);
    const hardEnd = Math.min(until, Date.now() + sched.harvestMaxSecs * 1000);
    let end = Math.min(hardEnd, Date.now() + sched.harvestBaseSecs * 1000);
    let last = pool.improvements.length;
    while (remaining(end) > 0) {
      await Bun.sleep(Math.min(3000, remaining(end) * 1000));
      if (pool.improvements.length !== last) {
        last = pool.improvements.length;
        end = Math.min(hardEnd, Math.max(end, Date.now() + sched.harvestBaseSecs * 500));
      }
    }
    foundry.setTargetCores(background);
  };
  log(
    `总预算 ${cores} 核 × ${formatDurationSecs(cfg.wallBudgetSecs)}，融合与验证预留 ${formatDurationSecs(fusionSecs)}，冲刺预留 ${formatDurationSecs(sched.sprintReserveSecs)}。`,
  );
  try {
    await registerImportedToFoundry(foundry, db);
    for (const ind of db.selectPortfolioIndividuals(16)) await registerIndToFoundry(foundry, db, ind);
    if (foundry.algorithmCount) await foundry.start();

    // 极短预算优先形成可验算的起点。代际与融合预留在起点建成后生效。
    for (let attempt = 0; !db.scoutCompleted && attempt < 2 && remaining(sprintAt) > 1; attempt++) {
      const cap = Math.min(sched.scoutTimeoutSecs, remaining(sprintAt) * 0.45);
      const batch = planScout(
        db,
        needsInline,
        log,
        cap,
        attempt ? "补齐洞察笔记和至少两个岛的定义" : undefined,
      );
      if (!batch) break;
      await run(batch, cap, sprintAt);
      const scout = readJsonIfExists<{ islands?: unknown[] }>(
        path.join(db.runDir, "scout", "scout_result.json"),
      );
      if (((scout?.islands?.length ?? 0) >= 2 && fs.existsSync(db.insightsPath)) || attempt === 1)
        finishScout(db, log);
    }
    let retry: string | undefined;
    for (let attempt = 0; !db.bootstrapCompleted && attempt < 2 && remaining(sprintAt) > 1; attempt++) {
      const cap = Math.min(sched.bootstrapTimeoutSecs, remaining(sprintAt) * 0.5);
      const batch = planBootstrap(db, needsInline, log, cap, retry);
      if (batch) await run(batch, cap, sprintAt);
      const base = await finishBootstrap(db, log, evidence(sprintAt));
      if (base.valid) {
        await registerIndToFoundry(foundry, db, base);
        if (!foundry.isRunning) await foundry.start();
        break;
      }
      retry = base.error;
      db.bootstrapCompleted = false;
    }

    const generationEval = calibration(cfg.numIslands);
    const minDraft = Math.min(sched.islandTimeoutSecs, Math.max(60, sched.islandTimeoutSecs / 2));
    const capGen = cfg.mode === "fixed" ? cfg.generations : cfg.maxGenerations;
    for (let gen = db.completedGenerations + 1; !db.stoppedEarly && gen <= capGen; gen++) {
      const draftEnd = generationsEnd - generationEval * 1000;
      if (remaining(draftEnd) < minDraft) break;
      const cap = Math.min(sched.islandTimeoutSecs, remaining(draftEnd));
      const batch = planGeneration(db, gen, needsInline, log, await context(), cap);
      await run(batch, cap, draftEnd, true);
      foundry.setTargetCores(0);
      await finishGeneration(db, gen, log, evidence(generationsEnd));
      for (const ind of batch.individuals) {
        const scored = db.individuals[ind.id];
        if (scored?.valid) await registerIndToFoundry(foundry, db, scored);
        else foundry.unregisterAlgorithm(ind.id);
      }
      if (foundry.algorithmCount && !foundry.isRunning) await foundry.start();
      await harvest(generationsEnd);
      foundry.setTargetCores(background);
      save();
      if (gen >= capGen || remaining(generationsEnd) < minDraft + generationEval + 60) break;
      const metaEnd = generationsEnd - (minDraft + generationEval) * 1000;
      const metaCap = Math.min(sched.metaTimeoutSecs, remaining(metaEnd));
      const meta = planMetaDirector(db, gen, needsInline, log, await context(), metaCap);
      await run(meta, metaCap, metaEnd);
      if (finishMetaDirector(db, gen, log).shouldStop) break;
    }

    if (fusionSecs > 0) {
      const until = sprintAt - calibration(cfg.numSynthesisVariants ?? 2) * 1000;
      const cap = Math.min(sched.synthesisTimeoutSecs, remaining(until));
      const batch = cap > 0 ? planSynthesis(db, needsInline, log, await context(), cap) : null;
      if (batch) {
        await run(batch, cap, until);
        foundry.setTargetCores(0);
        await finishSynthesis(db, log, evidence(sprintAt));
        for (const ind of batch.individuals) {
          const scored = db.individuals[ind.id];
          if (scored?.valid) await registerIndToFoundry(foundry, db, scored, "refine");
        }
      } else log("跳过融合：缺少已验证的独立供体或可用生成时间。");
    }
    if (!foundry.algorithmCount)
      throw new Error("本次运行没有可执行的合法求解器，详见各阶段 Agent 日志与验证报告。");
    phase(
      `终局全核求解，剩余 ${formatDurationSecs(remaining(deadlineAtMs))}，前沿点数 ${pool.frontier.length}`,
    );
    foundry.setTargetCores(cores, true);
    if (!foundry.isRunning) await foundry.start();
    const heartbeat = setInterval(save, 60_000);
    try {
      await foundry.waitUntilDeadline();
    } finally {
      clearInterval(heartbeat);
    }
  } finally {
    await foundry.stopAndWait(true);
    save();
  }
  const best = pool.bestSolution();
  if (!best) throw new Error("墙钟截止，解池尚无通过官方验算的解。");
  if (pool.frontier.length > 1) {
    const workDir = path.join(db.runDir, "recommendation");
    ensureDir(workDir);
    const resultFile = path.join(workDir, "decision.json");
    const promptPath = path.join(workDir, "prompt.md");
    const prompt = `根据本次目标方向与软参考值 ${JSON.stringify(db.problem.targets)}，从 ${pool.poolPath} 的 frontier 中选择一个实际解。默认各项目标越小越好。阅读各项实测值，解释推荐此折中的理由。返回 JSON 对象，id 为现存解 ID，reason 为中文理由。可写入 ${resultFile}。`;
    fs.writeFileSync(promptPath, prompt);
    const [out] = await runner.runBatch(
      [
        {
          taskId: "recommendation",
          role: "推荐前沿解",
          agentName: cfg.metaAgent,
          cwd: workDir,
          workDir,
          prompt,
          promptPath,
          resultFile,
          candidatePath: resultFile,
          schema: {
            type: "object",
            properties: { id: { type: "string" }, reason: { type: "string" } },
            required: ["id", "reason"],
            additionalProperties: false,
          },
        },
      ],
      signalUntil(deadlineAtMs),
    );
    if (
      out.ok &&
      typeof out.data.id === "string" &&
      typeof out.data.reason === "string" &&
      out.data.reason.trim() &&
      pool.frontier.some((p) => p.id === out.data.id)
    )
      pool.recommend(out.data.id, out.data.reason);
    else log(`未获得有效推荐，已保留全部实测前沿。 ${out.error}`);
  }
  await pool.recheck();
  db.runCompleted = true;
  db.stopReason = `完成全前沿独立复核，共 ${pool.frontier.length} 个向量。`;
  db.syncChampionFiles();
  save();
  return db;
}

/** 独立多核解池求解命令（`bun src/cli.ts solve`）：给定一个或多个已演化算法与总预算，全核协作求解 */
export async function runStandaloneSolve(opts: {
  problem: ProblemConfig;
  algorithmPaths: string[];
  fromRunDir?: string;
  initFromRunDir?: string;
  initSolutionPaths?: string[];
  wallBudgetSecs: number;
  cores: number;
  poolSize?: number;
  coldRatio?: number;
  outDir?: string;
  log?: (msg: string) => void;
}): Promise<{ outDir: string; pool: SolutionPool; summary: FoundrySummary }> {
  const log = opts.log ?? console.log;
  const outDir = path.resolve(
    opts.outDir ?? path.join(RESULTS_DIR, opts.problem.name, `solve_${runTimestampSlug()}`),
  );
  ensureDir(outDir);

  const algoInputs: Array<{ id: string; name: string; codePath: string; role: FoundryAlgoRole }> = [];
  const seenHashes = new Set<string>();
  const addAlgoFile = (id: string, name: string, filePath: string, role: FoundryAlgoRole) => {
    const p = path.resolve(filePath);
    if (!fs.existsSync(p)) return;
    const h = sha256Hex(fs.readFileSync(p, "utf-8"));
    if (seenHashes.has(h)) return;
    seenHashes.add(h);
    algoInputs.push({ id, name, codePath: p, role });
  };

  for (let i = 0; i < opts.algorithmPaths.length; i++) {
    const p = path.resolve(opts.algorithmPaths[i]);
    const dirLabel = sanitizeSlug(path.basename(path.dirname(p)), `algo_${i}`);
    addAlgoFile(`a${i}_${dirLabel}`, dirLabel, p, "general");
  }

  const sourceRoots = new Map<string, string>();
  const initPaths = [...(opts.initSolutionPaths ?? [])];
  if (opts.fromRunDir) {
    const fromDirs = opts.fromRunDir
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((d) => path.resolve(d));
    for (let rIdx = 0; rIdx < fromDirs.length; rIdx++) {
      const fromDir = fromDirs[rIdx];
      const prefix = fromDirs.length > 1 ? `r${rIdx + 1}_` : "";
      if (fs.existsSync(path.join(fromDir, "state.json"))) {
        const prevDb = IslandDB.load(fromDir, opts.problem);
        const fStats = readJsonIfExists<FoundrySummary>(path.join(fromDir, "foundry", "foundry_stats.json"));
        if (fStats) prevDb.syncFoundryStats(fStats);
        for (const ind of prevDb.selectPortfolioIndividuals(10)) {
          const spec = prevDb.specs.find((s) => s.idx === ind.islandIdx);
          addAlgoFile(
            `${prefix}${ind.id}`,
            ind.algorithmName || ind.islandSlug,
            ind.codePath,
            mapIslandModeToFoundryRole(spec?.mode),
          );
        }
      }
    }
    initPaths.push(...collectSolutionFilesFromSources(fromDirs, sourceRoots));
  }
  if (opts.initFromRunDir) {
    const initDirs = opts.initFromRunDir
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((d) => path.resolve(d));
    initPaths.push(...collectSolutionFilesFromSources(initDirs, sourceRoots));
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
    if (sc.valid) {
      pool.admit({
        solutionPath: sp,
        sourceRoot: sourceRoots.get(sp),
        objectives: sc.objectives,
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
    coldRatio: opts.coldRatio,
    log,
  });

  const coldTag = opts.coldRatio !== undefined ? `，冷启占比=${Math.round(opts.coldRatio * 100)}%` : "";
  log(
    `启动独立多核求解（问题=${opts.problem.name}，${opts.cores} 核 × ${formatDurationSecs(opts.wallBudgetSecs)}${coldTag}，候选算法=${algoInputs.length} 个，初始池=${pool.size} 个）`,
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
      `  [多核求解心跳] 已过 ${formatDurationSecs((Date.now() - startedAtMs) / 1000)} / 剩余 ${formatDurationSecs(foundry.remainingWallSecs())} | 前沿点数=${pool.frontier.length} | 在池=${pool.size} | 累计求解=${s.totalWorkersRuns} 次`,
    );
  }, 60_000);

  let summary: FoundrySummary;
  try {
    summary = await foundry.waitUntilDeadline();
  } finally {
    clearInterval(progressTimer);
  }

  await pool.recheck();
  writeJsonAtomic(path.join(outDir, "solve_summary.json"), {
    problem: opts.problem.name,
    cores: opts.cores,
    wallBudgetSecs: opts.wallBudgetSecs,
    frontier: pool.frontier,
    championArtifactPath: pool.championArtifactPath,
    summary,
  });
  return { outDir, pool, summary };
}

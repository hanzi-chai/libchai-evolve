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
import { checkCandidatePolicy, isObjectiveBetter, orientMetric } from "./problem.ts";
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
import { collectSolutionFilesFromSources, SolutionPool } from "./solution-pool.ts";
import { formatCheckTimeCommand, installCheckTimeTool, writeTaskClock } from "./task-clock.ts";
import type {
  AgentOutput,
  AgentTask,
  EvolutionGoal,
  EvolutionMode,
  FoundrySummary,
  GenerationAudit,
  ImportedAlgorithmRef,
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
  budgetLevelToSecs,
  countFileLines,
  ensureDir,
  formatBudgetLevel,
  formatDurationSecs,
  nowTimestamp,
  RESULTS_DIR,
  ROOT_DIR,
  readJsonIfExists,
  runTimestampSlug,
  Semaphore,
  secsToNearestBudgetLevel,
  sha256Hex,
  writeJsonAtomic,
} from "./utils.ts";
import {
  evaluateBatch,
  runCustomDiagnoseTool,
  runOfficialVerifier,
  scoreSolutionFile,
} from "./verifier.ts";

export interface RunOptions {
  problem: ProblemConfig;
  goal?: EvolutionGoal;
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
  improvementEpsilon?: number;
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
  const pool: Array<[string, string, string, string, string[]]> = [
    ["fast_local_tabu", "极速增量局搜与自适应禁忌", "高吞吐增量评估 + 自适应禁忌与动态加权", "压榨增量吞吐并深入挖掘局部最优。", ["极简增量结构", "自适应禁忌", "动态冲突加权"]],
    ["large_neighborhood", "热点驱动大邻域破坏与重建", "瓶颈变量簇 LNS/ALNS + 受限精确重排", "以大尺度结构重组跨越单步局搜壁垒。", ["定位冲突簇破坏", "精确或束搜索重建", "短程局搜吸收"]],
    ["population_memetic", "种群精英交叉与路径重连", "多起点筛优 + 精英共识交叉与路径重连", "跨盆地传递优秀结构片段并降低方差。", ["多起点盆地筛优", "共识结构保留", "分歧变量重组"]],
    ["smooth_annealing_chain", "平滑势能退火与复合移动", "多温度退火/回火 + 链式复合移动", "借助概率上坡与多步复合移动解除死锁。", ["平滑代理势能", "多温度自适应退火", "多步复合移动"]],
  ];
  return Array.from({ length: Math.max(2, count) }, (_, i) => {
    const [slug, title, paradigm, mission, keyIdeas] = pool[i % pool.length];
    return { idx: i, slug: i < pool.length ? slug : `${slug}_${i}`, title, paradigm, mission, keyIdeas, bornAtGen: 0, mode: "explore" };
  });
}

/** 从任意多个历史运行目录客观导入精英「解法」与经官方验算的「解」（不注入主观文本偏见，保持每次从零知识演化） */
export async function importPriorRuns(
  db: IslandDB,
  runDirs: string[],
  log: (msg: string) => void = console.log,
): Promise<{ importedSolutions: number; importedAlgorithms: number }> {
  const cleanedDirs = Array.from(new Set(runDirs.map((d) => d.trim()).filter(Boolean).map((d) => path.resolve(d))));
  if (cleanedDirs.length === 0) return { importedSolutions: 0, importedAlgorithms: 0 };

  // 1. 客观验算并导入历史「解」（自动受谱系根与单盆地封顶保护，天然融合多 run 正交盆地）
  let importedSolutions = 0;
  if (db.config.goal === "solution") {
    const solFiles = collectSolutionFilesFromSources(cleanedDirs);
    if (solFiles.length > 0) {
      const pool = new SolutionPool({ runDir: db.runDir, problem: db.problem, poolSize: db.config.poolSize });
      for (let i = 0; i < solFiles.length; i++) {
        const sc = await scoreSolutionFile(db.problem, solFiles[i]);
        if (sc.valid && sc.objective !== undefined && Number.isFinite(sc.objective)) {
          const adm = pool.admit({
            solutionPath: solFiles[i],
            objective: sc.objective,
            metrics: sc.metrics ?? {},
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
        `[跨运行导入·解] 扫描 ${cleanedDirs.length} 个目录共 ${solFiles.length} 个候选解 -> 验算入池 ${importedSolutions} 个（当前最优=${pool.bestObjective ?? "-"}，独立谱系=${pool.distinctBasinCount()}）`,
      );
    }
  }

  // 2. 客观采集并按源码哈希去重导入历史精英「解法」（复制至 run_dir/imported/，自包含只读参考）
  ensureDir(db.importedDir);
  const seenHashes = new Set<string>();
  const collected: ImportedAlgorithmRef[] = [];
  const ext = path.extname(db.problem.candidateFilename) || ".rs";
  const dir = db.problem.objective.direction;

  const tryAddSolver = (opts: {
    originRun: string;
    originId: string;
    algorithmName: string;
    srcPath: string;
    originPrimaryMetric: number | null;
    originBestObjective: number | null;
    keyMechanisms: string[];
  }) => {
    if (!fs.existsSync(opts.srcPath)) return;
    if (
      checkCandidatePolicy(db.problem, opts.srcPath, db.config.codeLineHardLimit, {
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
      originPrimaryMetric: opts.originPrimaryMetric,
      originBestObjective: opts.originBestObjective,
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
          const bestObj =
            typeof ind.foundryBestObjective === "number"
              ? ind.foundryBestObjective
              : typeof ind.metrics.best_objective === "number"
                ? ind.metrics.best_objective
                : null;
          tryAddSolver({
            originRun,
            originId: ind.id,
            algorithmName: ind.algorithmName || ind.islandSlug,
            srcPath: ind.codePath,
            originPrimaryMetric: ind.primaryMetric,
            originBestObjective: bestObj,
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
        originPrimaryMetric: null,
        originBestObjective: null,
        keyMechanisms: [],
      });
    }
  }

  // 按历史单点最优、再按历史均值排序，保留最多 12 个不重复历史精英解法
  collected.sort((a, b) => {
    const ba = a.originBestObjective !== null ? orientMetric(dir, a.originBestObjective) : Number.POSITIVE_INFINITY;
    const bb = b.originBestObjective !== null ? orientMetric(dir, b.originBestObjective) : Number.POSITIVE_INFINITY;
    if (ba !== bb) return ba - bb;
    const pa = a.originPrimaryMetric !== null ? orientMetric(dir, a.originPrimaryMetric) : Number.POSITIVE_INFINITY;
    const pb = b.originPrimaryMetric !== null ? orientMetric(dir, b.originPrimaryMetric) : Number.POSITIVE_INFINITY;
    return pa - pb;
  });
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
  const w = Math.max(300, wallBudgetSecs);
  const scale = Math.max(0.5, Math.min(2.5, timeoutScale));
  const minSprint = Math.min(180, Math.round(w * 0.12));
  const sprintReserveSecs = clampInt(w * sprintRatio, minSprint, 14400); // 终局纯收割尾窗封顶 4 小时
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
  const sprintRatio = Math.min(0.5, Math.max(0.05, opts.sprintRatio ?? 0.12));
  const poolSize = Math.max(4, opts.poolSize ?? 24);
  const importRuns = (opts.importRuns ?? []).map((s) => s.trim()).filter(Boolean);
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
    importRuns: importRuns.length > 0 ? importRuns : undefined,
    allowMultithread,
    baselineOverride: opts.baselineOverride,
    zeroBaseline: Boolean(
      opts.zeroBaseline || (!opts.baselineOverride && !problem.baselineFile && importRuns.length === 0),
    ),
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
    agentSelfTestBudget: opts.agentSelfTestBudget ?? (isSolution ? 7.5 : problem.verifier.selfTestBudget),
    evalBudgetLevel:
      opts.evalFullBudget !== undefined
        ? secsToNearestBudgetLevel(opts.evalFullBudget)
        : sched
          ? sched.evalBudgetLevel
          : 0,
    evalFullBudget:
      opts.evalFullBudget !== undefined
        ? budgetLevelToSecs(secsToNearestBudgetLevel(opts.evalFullBudget))
        : sched
          ? sched.evalFullBudgetSecs
          : budgetLevelToSecs(0),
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

  if (importRuns.length > 0) {
    await importPriorRuns(db, importRuns, log);
  }

  const evalLevelLabel = formatBudgetLevel(settings.evalBudgetLevel ?? 0);
  const budgetNote = isSolution
    ? `goal=solution（${cores}核 × ${formatDurationSecs(wallBudgetSecs ?? 3600)}，冲刺占比=${Math.round(sprintRatio * 100)}%）, eval=${evalLevelLabel}`
    : `goal=algorithm, eval=${evalLevelLabel}, seeds=${settings.evalSeeds}`;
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
    primaryMetric: null,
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
  if (db.problem.baselineFile && fs.existsSync(db.problem.baselineFile)) {
    return {
      codePath: db.problem.baselineFile,
      label: `预置基线 (${path.basename(db.problem.baselineFile)})`,
    };
  }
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
    log(`阶段 0B：检测到参考基线 ${extBase.label}（${extBase.codePath}），跳过冷启动编写，直接进入官方验证。`);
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
          : path.resolve(ROOT_DIR, res.candidate_path);
        if (fs.existsSync(rp)) fs.copyFileSync(rp, baseCode);
      }
    }
  }

  const sem0 = new Semaphore(1);
  const artOut = problem.verifier.artifactFilename
    ? path.join(baseDir, problem.verifier.artifactFilename)
    : null;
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
    const ranked = [...specs].sort((a, b) => {
      const ia = db.islandBest(a.idx);
      const ib = db.islandBest(b.idx);
      if (!ia && !ib) return 0;
      if (!ia) return -1;
      if (!ib) return 1;
      return db.compareIndividuals(ib, ia);
    });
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
    const modeDefaults: Record<
      string,
      { mode: IslandSpec["mode"]; suffix?: string; mission?: string }
    > = {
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
        updatedSpecs.push({ ...oldSpec, idx: slot, slug: makeUniqueSlug(oldSpec.slug, usedSlugs), mode: "deepen" });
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
      const latest = db.islandHistory(oldSpec.idx).filter((x) => x.valid).slice(-1)[0];
      return { ...oldSpec, mode: latest && latest.codeLines > cfg.codeLineSoftLimit ? "simplify" : "deepen" };
    });
    if (finalDecision === "refresh" && fallbackSpecs.length >= 2) {
      forceWeakestRefresh(fallbackSpecs);
    } else if (cfg.goal === "solution" && fallbackSpecs.length >= 3) {
      const bestChamp = db.globalBest();
      const nonChamp = fallbackSpecs.filter((s) => !bestChamp || s.idx !== bestChamp.islandIdx);
      if (nonChamp.length >= 1) nonChamp[0].mode = "breaker";
      if (nonChamp.length >= 2) nonChamp[1].mode = "refine";
    }
    db.specs = fallbackSpecs;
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
    role: roleOverride ?? mapIslandModeToFoundryRole(spec?.mode),
    evalPrimaryMetric: ind.primaryMetric,
    evalScalingGain2x: ind.scalingGain2x ?? null,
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
      evalPrimaryMetric: imp.originPrimaryMetric,
    });
    if (ok) registeredSig?.set(imp.id, sig);
  }
}

/** 在单批 Agent 任务上叠加单批上限，防止个别 Agent 陷入长循环拖慢整场总预算 */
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
 * 面向 CLI Agent（Claude / Codex / DSH）的统一 Meta-Evolve 端到端主循环：
 * - 单一流程同时支持 `goal=algorithm`（冷启动单核演化）与 `goal=solution`（双轨多核解池共演化 + 终极全核冲刺）；
 * - 统一执行阶段时间护栏、碎片时间防误派守卫与实时倒计时。
 */
export async function runEvolutionWithCLI(
  opts: RunOptions,
  runner: CLIBatchRunner,
  log: (msg: string) => void = console.log,
  phase: (name: string) => void = (n) => console.log(`\n=== ${n} ===`),
): Promise<IslandDB> {
  const db = await initOrResumeRun(opts, log);
  const needsInline = (a: string) => runner.needsInlineJson(a);
  const isSolution = db.config.goal === "solution";

  const timeoutScale = runner.getTimeoutScale(db.config.defaultAgent);
  const wallBudgetSecs = isSolution ? (db.config.wallBudgetSecs ?? 3600) : db.config.wallBudgetSecs;
  const solSched = isSolution
    ? computeStageSchedule(wallBudgetSecs ?? 3600, db.config.sprintRatio, timeoutScale)
    : null;
  const stageBudgets = solSched ?? computeAlgorithmStageBudgets(timeoutScale, wallBudgetSecs);
  const sprintReserveSecs = solSched?.sprintReserveSecs ?? 0;

  const startedAtMs = db.startedAtMs ?? Date.now();
  const deadlineAtMs = wallBudgetSecs !== undefined ? startedAtMs + wallBudgetSecs * 1000 : undefined;
  const evoCutoffMs = deadlineAtMs !== undefined ? deadlineAtMs - sprintReserveSecs * 1000 : undefined;
  const runTiming = { startedAtMs, deadlineAtMs, sprintReserveSecs };

  db.startedAtMs = startedAtMs;
  if (deadlineAtMs !== undefined) db.deadlineAtMs = deadlineAtMs;
  db.save();

  const remainingWallSecs = () =>
    deadlineAtMs !== undefined ? Math.max(0, (deadlineAtMs - Date.now()) / 1000) : Number.POSITIVE_INFINITY;
  const elapsedWallSecs = () => Math.max(0, (Date.now() - startedAtMs) / 1000);
  const secsBeforeEvoCutoff = () =>
    evoCutoffMs !== undefined ? Math.max(0, (evoCutoffMs - Date.now()) / 1000) : Number.POSITIVE_INFINITY;
  const capStage = (baseSecs: number, fraction = 1.0, margin = 0): number => {
    const rem = secsBeforeEvoCutoff();
    if (!Number.isFinite(rem)) return baseSecs;
    return Math.max(60, Math.min(baseSecs, Math.floor(rem * fraction) - margin));
  };

  const cores = Math.max(1, db.config.cores);
  // 第一性原理核分配：Agent 推理几乎零 CPU，默认仅留 1 核给系统响应与偶发 7.5s 快速自测；验证期由工厂软让核至 0 核、验证用单一 Semaphore(cores) 满载不争抢
  const bgCores = cores >= 4 ? cores - 1 : cores;
  const evalCores = cores;

  const evalLevel = db.config.evalBudgetLevel ?? solSched?.evalBudgetLevel ?? 0;
  log(
    isSolution && solSched
      ? `[动态阶段排期] 总预算=${formatDurationSecs(wallBudgetSecs ?? 3600)}（scale=${timeoutScale}）| 0A=${formatDurationSecs(solSched.scoutTimeoutSecs)}, 0B=${formatDurationSecs(solSched.bootstrapTimeoutSecs)}, 单代=${formatDurationSecs(solSched.islandTimeoutSecs)}, 收割=${formatDurationSecs(solSched.harvestBaseSecs)}..${formatDurationSecs(solSched.harvestMaxSecs)}, Meta=${formatDurationSecs(solSched.metaTimeoutSecs)}, 终局尾窗=${formatDurationSecs(sprintReserveSecs)}, 主评测=${formatBudgetLevel(evalLevel)}（后台=${bgCores}/${cores}核，冷热独立 ×2/÷2 阶梯）`
      : `[算法演化时间护栏] scale=${timeoutScale}${wallBudgetSecs ? ` | 总墙钟=${formatDurationSecs(wallBudgetSecs)}` : ""} | 主评测=${formatBudgetLevel(evalLevel)} | 0A=${formatDurationSecs(stageBudgets.scoutTimeoutSecs)}, 0B=${formatDurationSecs(stageBudgets.bootstrapTimeoutSecs)}, 单代=${formatDurationSecs(stageBudgets.islandTimeoutSecs)}, Meta=${formatDurationSecs(stageBudgets.metaTimeoutSecs)}, 融合=${formatDurationSecs(stageBudgets.synthesisTimeoutSecs)}`,
  );

  const pool = isSolution
    ? new SolutionPool({ runDir: db.runDir, problem: db.problem, poolSize: db.config.poolSize })
    : undefined;
  const foundry =
    isSolution && pool && solSched && deadlineAtMs !== undefined
      ? new SolutionFoundry({
          problem: db.problem,
          pool,
          workDir: path.join(db.runDir, "foundry"),
          startedAtMs,
          deadlineAtMs,
          maxCores: cores,
          initialTargetCores: bgCores,
          baseEvalLevel: evalLevel,
          log,
        })
      : undefined;

  const evoAbort = new AbortController();
  const evoCutoffTimer =
    evoCutoffMs !== undefined
      ? setTimeout(
          () => {
            log(
              isSolution
                ? `\n[总控] 已进入终极全核冲刺窗口（剩余 ${formatDurationSecs(remainingWallSecs())}），收敛前台 Agent 并释放全部 ${cores} 核！`
                : `\n[总控] 已达总墙钟预算上限，收敛当前批次并输出最终报告。`,
            );
            evoAbort.abort();
          },
          Math.max(0, evoCutoffMs - Date.now()),
        )
      : null;

  const buildLiveContext = async (): Promise<SolutionLiveContext | undefined> => {
    if (!isSolution || !pool) return undefined;
    const bestSol = pool.bestSolution();
    const bestDiag = bestSol ? await runCustomDiagnoseTool(db, bestSol.filePath) : "";
    return {
      poolSummary: pool.formatSummary(elapsedWallSecs(), 5),
      bestSolutionPath: bestSol?.filePath,
      bestObjective: bestSol?.objective ?? null,
      bestSolutionDiag: bestDiag,
      foundryStats: foundry?.formatStatsForPrompt() ?? "",
      remainingWallSecs: remainingWallSecs(),
      totalWallSecs: wallBudgetSecs,
      cores,
    };
  };

  // 启动时立即将导入的历史精英解法与已有组合注入多核工厂（t=0 即刻启动 C-1 核协同求解）
  if (foundry) {
    await registerImportedToFoundry(foundry, db);
    for (const ind of db.selectPortfolioIndividuals(16)) {
      await registerIndToFoundry(foundry, db, ind);
    }
    foundry.setChampionAlgorithm(db.globalBest()?.id ?? null);
    if (foundry.algorithmCount > 0) await foundry.start();
  }

  try {
    // 阶段 0A：Scout 自主侦察（带交付物门禁：若漏写 insights.md 或 scout_result.json 且时间充裕，自动短补齐 1 次）
    if (!evoAbort.signal.aborted && secsBeforeEvoCutoff() > 120) {
      let scoutRetryHint: string | undefined;
      let ranScout = false;
      for (let attempt = 1; attempt <= 2; attempt++) {
        if (db.scoutCompleted && db.specs.length >= 2) break;
        if (evoAbort.signal.aborted || secsBeforeEvoCutoff() <= 120) break;
        const baseCap = capStage(stageBudgets.scoutTimeoutSecs, isSolution ? 0.45 : 1.0);
        const scoutCap = attempt === 1 ? baseCap : Math.min(360, Math.max(120, Math.round(baseCap * 0.55)));
        const scoutBatch = planScout(db, needsInline, log, scoutCap, scoutRetryHint);
        if (!scoutBatch) break;
        ranScout = true;
        phase(
          `${scoutBatch.phaseLabel}${attempt > 1 ? "（交付物补齐重试）" : ""}（时间上限 ${formatDurationSecs(scoutCap)}）`,
        );
        await runBatchWithCap(
          db,
          runner,
          scoutBatch.tasks,
          scoutBatch.phaseLabel,
          evoAbort.signal,
          scoutCap,
          runTiming,
        );
        const scoutJson = readJsonIfExists<Record<string, unknown>>(
          path.join(db.runDir, "scout", "scout_result.json"),
        );
        const hasIslands = Boolean(
          scoutJson && Array.isArray(scoutJson.islands) && scoutJson.islands.length >= 2,
        );
        const hasInsights = fs.existsSync(db.insightsPath);
        if (hasIslands && hasInsights) break;
        const missing = [
          !hasInsights ? `活体笔记 ${db.insightsPath}` : "",
          !hasIslands ? "有效 islands 列表（scout_result.json）" : "",
        ].filter(Boolean);
        scoutRetryHint = missing.join("、");
        if (attempt < 2 && !evoAbort.signal.aborted && secsBeforeEvoCutoff() > 240) {
          log(`[Phase 0A 门禁] 第 1 次侦察缺少 ${scoutRetryHint}，自动发起短时补齐重试...`);
        }
      }
      if (ranScout) {
        finishScout(db, log);
      }
    }

    // 阶段 0B：零基线构建 / 外部基线验证（最多 2 次自动重试）
    let bootRetryHint: string | undefined;
    for (let attempt = 1; attempt <= 2; attempt++) {
      if (db.bootstrapCompleted && db.baselineId && db.individuals[db.baselineId]?.valid) break;
      if (evoAbort.signal.aborted || secsBeforeEvoCutoff() <= 90) break;

      const baseBootCap = capStage(stageBudgets.bootstrapTimeoutSecs, isSolution ? 0.5 : 1.0);
      // 第 2 次重试采用短修复配额（封顶 5m），直接基于已落盘 solver.rs 最小修复，不再整轮重写浪费墙钟
      const bootCap = attempt === 1 ? baseBootCap : Math.min(300, Math.max(150, Math.round(baseBootCap * 0.6)));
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
        seedConcurrency: isSolution ? Math.min(2, evalCores) : undefined,
        signal: evoAbort.signal,
      });
      if (baseInd.valid) {
        if (foundry) {
          await registerIndToFoundry(foundry, db, baseInd, "general");
          if (!foundry.isRunning) await foundry.start();
        }
        break;
      }
      bootRetryHint = baseInd.error || "未产出合法基线文件";
      if (attempt < 2 && !evoAbort.signal.aborted && secsBeforeEvoCutoff() > 180) {
        log(`[Phase 0B 门禁] 第 ${attempt} 次基线未通过（${bootRetryHint.slice(0, 120)}），自动发起重试...`);
        db.bootstrapCompleted = false;
        db.save();
      }
    }

    // 阶段 1..G：动态多岛演化 + 每代 Meta-Director 元反思
    const minGenSecs = Math.max(360, Math.round(stageBudgets.islandTimeoutSecs * 0.5));
    const minSynthSecs = Math.max(300, Math.round(stageBudgets.synthesisTimeoutSecs * 0.4));
    const synthReserveSecs = db.config.includeSynthesisPhase
      ? Math.min(stageBudgets.synthesisTimeoutSecs, Math.max(minSynthSecs + 60, Math.round(stageBudgets.synthesisTimeoutSecs * 0.65)))
      : 0;
    if (!db.stoppedEarly && !evoAbort.signal.aborted) {
      const cap = db.config.mode === "fixed" ? db.config.generations : db.config.maxGenerations;
      for (let gen = db.completedGenerations + 1; gen <= cap; gen++) {
        // 至少演化满 3 代才为跨岛融合预留时间窗，避免短预算（如 2h）仅跑 2 代就挤掉第 3 代换血演化
        const minGensBeforeSynthReserve = isSolution ? 3 : 2;
        const needReserveForSynth =
          synthReserveSecs > 0 && !db.synthesisCompleted && db.completedGenerations >= minGensBeforeSynthReserve;
        if (evoAbort.signal.aborted || secsBeforeEvoCutoff() < minGenSecs) {
          log(
            `[总控] 距演化截止/冲刺窗口不足 ${formatDurationSecs(minGenSecs)}（剩余 ${formatDurationSecs(remainingWallSecs())}），跳过新代派发。`,
          );
          break;
        }
        if (needReserveForSynth && secsBeforeEvoCutoff() < minGenSecs + synthReserveSecs) {
          log(
            `[总控] 距演化截止剩余 ${formatDurationSecs(secsBeforeEvoCutoff())}，优先保留时间窗给跨岛终极融合后再进入全核冲刺。`,
          );
          break;
        }

        const islandCap = capStage(stageBudgets.islandTimeoutSecs, 1.0, isSolution ? 45 : 0);
        const liveCtx = await buildLiveContext();
        const batch = planGeneration(db, gen, needsInline, log, liveCtx, islandCap);
        const bestHint = isSolution && pool ? `，当前最优解=${pool.bestObjective ?? "-"}` : "";
        phase(`${batch.phaseLabel}（本代上限 ${formatDurationSecs(islandCap)}${bestHint}）`);

        if (foundry?.isRunning) foundry.setTargetCores(bgCores, false);
        const streamedIds = new Set<string>();
        await runBatchWithCap(
          db,
          runner,
          batch.tasks,
          batch.phaseLabel,
          evoAbort.signal,
          islandCap,
          runTiming,
          foundry
            ? async (idx, task) => {
                if (remainingWallSecs() <= 30 || !fs.existsSync(task.candidatePath)) return;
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
              }
            : undefined,
        );

        if (remainingWallSecs() <= 25) break;

        if (foundry?.isRunning) foundry.setTargetCores(0, false);
        await finishGeneration(db, gen, log, {
          pool,
          startedAtMs,
          seedConcurrency: isSolution ? Math.min(5, Math.max(3, Math.floor(cores / db.specs.length))) : undefined,
          signal: isSolution ? undefined : evoAbort.signal,
        });

        if (foundry) {
          const genInds = Object.values(db.individuals).filter((i) => i.generation === gen);
          for (const ind of genInds) {
            if (!ind.valid) {
              if (streamedIds.has(ind.id)) foundry.unregisterAlgorithm(ind.id);
              continue;
            }
            await registerIndToFoundry(foundry, db, ind);
          }
          foundry.setChampionAlgorithm(db.globalBest()?.id ?? null);
          if (!foundry.isRunning && foundry.algorithmCount > 0) await foundry.start();

          // 波次自适应全核收割窗口：释放全部 cores 核让刚验证通过的新代算法实打实产出冷/热样本与破纪录；
          // 连续破纪录时自动延长（上限 harvestMaxSecs），随后将实测极值回写 db，再交给 Meta-Director 反思！
          const harvestBase = solSched?.harvestBaseSecs ?? 120;
          const harvestMax = solSched?.harvestMaxSecs ?? 300;
          const availForHarvest = Math.floor(secsBeforeEvoCutoff() - 120);
          if (pool && availForHarvest >= 45 && foundry.isRunning) {
            const capSecs = Math.min(harvestMax, availForHarvest);
            const initSecs = Math.min(harvestBase, capSecs);
            foundry.setTargetCores(cores, false);
            const hStartMs = Date.now();
            let hEndMs = hStartMs + initSecs * 1000;
            const hHardEndMs = hStartMs + capSecs * 1000;
            let lastSeenBest = pool.bestObjective;
            log(
              `  [波次收割] 全核（${cores}/${cores}）消化第 ${gen} 代新算法（基础 ${formatDurationSecs(initSecs)}，破纪录自动延至上限 ${formatDurationSecs(capSecs)} | 当前最优=${lastSeenBest ?? "-"}）...`,
            );
            while (Date.now() < hEndMs && !evoAbort.signal.aborted && remainingWallSecs() > 30) {
              await new Promise((r) => setTimeout(r, 3000));
              if (pool.bestObjective !== lastSeenBest) {
                lastSeenBest = pool.bestObjective;
                const extended = Math.min(hHardEndMs, Date.now() + 90_000);
                if (extended > hEndMs) {
                  hEndMs = extended;
                  log(
                    `  [波次收割延展] 捕获新历史最优 ${lastSeenBest}，延长全核收割窗口（剩余 ${formatDurationSecs((hEndMs - Date.now()) / 1000)}）`,
                  );
                }
              }
            }
            db.syncFoundryStats(foundry.getSummary());
            db.save();
            db.writeMarkdownReport();
            foundry.setTargetCores(bgCores, false);
          } else if (foundry.isRunning) {
            foundry.setTargetCores(bgCores, false);
          }
        }

        if (evoAbort.signal.aborted || secsBeforeEvoCutoff() < 150) break;
        // 若剩余时间已不足以在 Meta 之后开启下一代，且跨岛融合尚未执行，直接跳过冗余 Meta-Director 保住融合窗口
        const metaFloorSecs = Math.min(stageBudgets.metaTimeoutSecs, 240);
        const minGensBeforeSynth = isSolution ? 3 : 2;
        const canStillRunNextGen =
          gen < cap && secsBeforeEvoCutoff() >= minGenSecs + synthReserveSecs + metaFloorSecs;
        if (
          synthReserveSecs > 0 &&
          !db.synthesisCompleted &&
          db.completedGenerations >= minGensBeforeSynth &&
          !canStillRunNextGen
        ) {
          log(
            `[总控] 第 ${gen} 代结束后距冲刺窗口剩余 ${formatDurationSecs(secsBeforeEvoCutoff())}，已不足以开启第 ${gen + 1} 代；跳过冗余 Meta-Director，直接将窗口留给跨岛终极融合。`,
          );
          break;
        }
        const metaCap = capStage(stageBudgets.metaTimeoutSecs, 1.0, isSolution ? 30 : 0);
        const metaCtx = await buildLiveContext();
        const metaBatch = planMetaDirector(db, gen, needsInline, log, metaCtx, metaCap);
        phase(`${metaBatch.phaseLabel}（上限 ${formatDurationSecs(metaCap)}）`);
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

    // 终极融合（仅在距冲刺/截止仍有充足时间时启动）
    if (!evoAbort.signal.aborted && secsBeforeEvoCutoff() >= minSynthSecs) {
      const synthCap = capStage(stageBudgets.synthesisTimeoutSecs, 1.0, isSolution ? 45 : 0);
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
          if (foundry?.isRunning) foundry.setTargetCores(0, false);
          await finishSynthesis(db, log, {
            pool,
            startedAtMs,
            seedConcurrency: isSolution ? Math.min(5, Math.max(3, Math.floor(cores / 2))) : undefined,
            signal: isSolution ? undefined : evoAbort.signal,
          });
          if (foundry) {
            for (const ind of Object.values(db.individuals).filter((i) => i.role === "synthesis" && i.valid)) {
              await registerIndToFoundry(foundry, db, ind, "refine");
            }
            foundry.setChampionAlgorithm(db.globalBest()?.id ?? null);
          }
        }
      }
    }

    // solution 模式终极全核冲刺期
    if (evoCutoffTimer) clearTimeout(evoCutoffTimer);
    if (foundry && pool) {
      if (foundry.algorithmCount > 0 && remainingWallSecs() > 10) {
        phase(
          `终极全核冲刺（释放全部 ${cores}/${cores} 核 | 算法组合=${foundry.algorithmCount} 个 | 剩余 ${formatDurationSecs(remainingWallSecs())}）`,
        );
        if (!foundry.isRunning) await foundry.start();
        foundry.setTargetCores(cores, true);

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
    }
  } finally {
    if (evoCutoffTimer) clearTimeout(evoCutoffTimer);
    if (foundry?.isRunning) {
      db.foundrySummary = await foundry.stopAndWait(true);
    }
  }

  if (pool) {
    const bestSol = pool.bestSolution();
    if (bestSol && fs.existsSync(pool.championArtifactPath)) {
      const check = await scoreSolutionFile(db.problem, pool.championArtifactPath);
      log(
        `[最终独立验算] ${pool.championArtifactPath} -> valid=${check.valid}, objective=${check.objective ?? "-"}`,
      );
    }
  }

  db.runCompleted = true;
  if (!db.stopReason) {
    db.stopReason = isSolution
      ? `已完整执行总墙钟预算（${formatDurationSecs(wallBudgetSecs ?? 3600)}）并完成全核冲刺收尾`
      : evoAbort.signal.aborted
        ? `已达总墙钟预算上限（完成至 G${db.completedGenerations}）`
        : `已完成全部演化代数（G${db.completedGenerations}）与终极融合`;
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

  const initPaths = [...(opts.initSolutionPaths ?? [])];
  if (opts.fromRunDir) {
    const fromDirs = opts.fromRunDir.split(",").map((s) => s.trim()).filter(Boolean).map((d) => path.resolve(d));
    for (let rIdx = 0; rIdx < fromDirs.length; rIdx++) {
      const fromDir = fromDirs[rIdx];
      const prefix = fromDirs.length > 1 ? `r${rIdx + 1}_` : "";
      if (fs.existsSync(path.join(fromDir, "state.json"))) {
        const prevDb = IslandDB.load(fromDir, opts.problem);
        const fStats = readJsonIfExists<FoundrySummary>(path.join(fromDir, "foundry", "foundry_stats.json"));
        if (fStats) prevDb.syncFoundryStats(fStats);
        for (const ind of prevDb.selectPortfolioIndividuals(10)) {
          const spec = prevDb.specs.find((s) => s.idx === ind.islandIdx);
          addAlgoFile(`${prefix}${ind.id}`, ind.algorithmName || ind.islandSlug, ind.codePath, mapIslandModeToFoundryRole(spec?.mode));
        }
      }
    }
    initPaths.push(...collectSolutionFilesFromSources(fromDirs));
  }
  if (opts.initFromRunDir) {
    const initDirs = opts.initFromRunDir
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((d) => path.resolve(d));
    initPaths.push(...collectSolutionFilesFromSources(initDirs));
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
  activeWorkers?: number;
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
  if (daemonSt?.summary) {
    db.syncFoundryStats(daemonSt.summary);
  }

  return {
    poolSummary: pool.formatSummary(elapsedWallSecs, 5),
    bestSolutionPath: bestSol?.filePath,
    bestObjective: bestSol?.objective ?? null,
    bestSolutionDiag: bestDiag,
    foundryStats: daemonSt?.statsForPrompt || "",
    remainingWallSecs,
    totalWallSecs: wallBudgetSecs,
    cores: db.config.cores,
  };
}

/**
 * 面向外部编排器（antigravity/workflow.py）的自适应全核波次收割窗口：
 * - 拉满全核消化刚验证通过的新代算法，同步清空 inboxDir，并在持续刷新最优解时动态延展窗口；
 * - 收割结束时将最新多核实测极值回写到 state.json，确保紧接着运行的 Meta-Director 掌握真实跨尺度曲线与最深解解剖。
 */
export async function runStepHarvest(
  db: IslandDB,
  opts: { baseSecs: number; maxSecs: number; bgCores: number },
  log: (msg: string) => void = console.error,
): Promise<{ elapsedSecs: number; bestObjective: number | null; improvements: number }> {
  const { inboxDir, statusPath } = getFoundryDaemonPaths(db.runDir);
  const poolPath = path.join(db.runDir, "solutions", "pool.json");
  const cores = Math.max(1, db.config.cores);
  const baseSecs = Math.max(15, Math.round(opts.baseSecs));
  const maxSecs = Math.max(baseSecs, Math.round(opts.maxSecs));

  // 先确保 daemon 同步最新 db 并全核投入收割（非冲刺探索态，保证新算法获得试用机会与跨尺度上探）
  updateFoundryDaemonCommand(db.runDir, {
    targetCores: cores,
    sprintMode: false,
    bumpSyncDb: true,
  });

  const readBest = (): number | null => {
    const p = readJsonIfExists<SolutionPoolState>(poolPath);
    return typeof p?.bestObjective === "number" ? p.bestObjective : null;
  };
  const inboxPending = (): boolean => {
    try {
      return fs.existsSync(inboxDir) && fs.readdirSync(inboxDir).some((f) => f.startsWith("admit_"));
    } catch {
      return false;
    }
  };

  const t0 = Date.now();
  let endMs = t0 + baseSecs * 1000;
  const hardEndMs = t0 + maxSecs * 1000;
  let lastBest = readBest();
  let improvements = 0;

  log(
    `  [波次收割] 全核（${cores}/${cores}）消化新代算法（基础 ${formatDurationSecs(baseSecs)}，破纪录自动延至上限 ${formatDurationSecs(maxSecs)} | 起始最优=${lastBest ?? "-"}）...`,
  );

  while (Date.now() < endMs || (inboxPending() && Date.now() < hardEndMs + 10_000)) {
    const deadlineAtMs = db.deadlineAtMs;
    if (deadlineAtMs && deadlineAtMs - Date.now() <= 25_000) break;
    await new Promise((r) => setTimeout(r, 3000));
    const curBest = readBest();
    if (curBest !== null && curBest !== lastBest) {
      const better =
        lastBest === null ||
        (db.problem.objective.direction === "minimize" ? curBest < lastBest : curBest > lastBest);
      lastBest = curBest;
      if (better) {
        improvements += 1;
        const extended = Math.min(hardEndMs, Date.now() + 90_000);
        if (extended > endMs) {
          endMs = extended;
          log(
            `  [波次收割延展] 捕获新历史最优 ${curBest}，延长全核收割窗口（剩余 ${formatDurationSecs((endMs - Date.now()) / 1000)}）`,
          );
        }
      }
    }
  }

  // 收割结束后将核数平稳切回 bgCores，并将最新 Foundry 实测战绩回写至 state.json
  updateFoundryDaemonCommand(db.runDir, { targetCores: opts.bgCores, sprintMode: false });
  const daemonSt = readJsonIfExists<FoundryDaemonStatus>(statusPath);
  if (daemonSt?.summary) {
    db.syncFoundryStats(daemonSt.summary);
    db.save();
    db.writeMarkdownReport();
  }
  const elapsedSecs = Math.round((Date.now() - t0) / 100) / 10;
  log(
    `  [波次收割完成] 耗时 ${formatDurationSecs(elapsedSecs)} | 期间破纪录 ${improvements} 次 | 当前最优=${lastBest ?? "-"}`,
  );
  return { elapsedSecs, bestObjective: lastBest, improvements };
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
  const bgCores = cores >= 4 ? cores - 1 : cores;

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
    baseEvalLevel: db.config.evalBudgetLevel ?? sched.evalBudgetLevel,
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
      await registerImportedToFoundry(foundry, freshDb, registeredDbSig);
      for (const ind of freshDb.selectPortfolioIndividuals(16)) {
        const spec = freshDb.specs.find((s) => s.idx === ind.islandIdx);
        const role = mapIslandModeToFoundryRole(spec?.mode);
        const sig = `${ind.codePath}|${role}|${ind.scalingGain2x ?? ""}`;
        if (registeredDbSig.get(ind.id) === sig) continue;
        const ok = await registerIndToFoundry(foundry, freshDb, ind, role);
        if (ok) registeredDbSig.set(ind.id, sig);
      }
      if (!foundry.isRunning && foundry.algorithmCount > 0) {
        await foundry.start();
      }
      foundry.setChampionAlgorithm(freshDb.globalBest()?.id ?? null);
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
      activeWorkers: foundry.activeWorkerCount,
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
          typeof cmd.targetCores === "number" && cmd.targetCores >= 0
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

import type { Objectives, Target } from "./objectives.ts";
/** libchai-evolve v3 核心类型定义（问题定义与求解手段解耦 + 双目标元演化 + 多核解池协同） */

export type EvolutionMode = "fixed" | "adaptive";

export type SolutionScoreResult =
  | { valid: true; objectives: Objectives; metrics?: Record<string, number> }
  | { valid: false; error: string; metrics?: Record<string, number> };

/** 求解器与评分器交换的 JSON 值。 */
export type Solution = null | boolean | number | string | Solution[] | { [key: string]: Solution };

/** 核验问题约束并独立计算最小化目标。 */
export type EvaluateSolution = (solution: Solution) => SolutionScoreResult | Promise<SolutionScoreResult>;

export type IslandMode = "explore" | "deepen" | "simplify" | "refresh" | "refine" | "breaker";

export interface IslandSpec {
  idx: number;
  slug: string;
  title: string;
  paradigm: string;
  mission: string;
  keyIdeas: string[];
  /** 元演化元数据：岛屿生成代数与当前任务模式 */
  bornAtGen?: number;
  mode?: IslandMode;
}

export interface SynthesisSpec {
  slug: string;
  title: string;
  mission: string;
}

/** 框架从问题目录推导的运行信息。 */
export interface ProblemConfig {
  name: string;
  title: string;
  problemDir: string;
  descriptionPath: string;
  scorerPath: string;
  dataDir: string;
  candidateFilename: string;
  targets: Target[];
  evaluate: EvaluateSolution;
}

export interface TelemetryDiagnostic {
  solveElapsedSecs: number;
  iterations: number;
  itersPerSec: number;
  movesEvaluated: number;
  movesPerSec: number;
  movesPerIter: number;
  telemetryWarning?: string;
  lastImprovementSecs: number;
  stagnantFraction: number;
  trajectorySample: Array<[number, number]>;
}

export interface SeedEvaluation {
  telemetry?: TelemetryDiagnostic;
  seed: number;
  level: number;
  mode: "cold" | "warm";
  objectives: Objectives;
  metrics: Record<string, number>;
  wallSecs: number;
  artifact?: string;
  parentSolutionId?: string;
}
export interface EvalReport {
  valid: boolean;
  stage?: string;
  error?: string;
  objectives?: Objectives;
  seed_scores?: Record<string, Objectives>;
  metrics?: Record<string, number>;
  runs?: SeedEvaluation[];
  frontier?: SeedEvaluation[];
  summary?: string;
  [key: string]: unknown;
}

/** 经官方评分器独立验算入池的精英解记录 */
export interface SolutionRecord {
  id: string;
  objectives: Objectives;
  metrics: Record<string, number>;
  filePath: string;
  hash: string;
  sourceAlgorithmId: string;
  sourceAlgorithmName: string;
  sourceMode: "cold" | "warm" | "eval";
  parentSolutionId?: string;
  /** 谱系盆地根 ID（方案无关：冷启/导入自成根，热启默认继承父解根，防单一谱系洗空解池） */
  rootBasinId?: string;
  seed: number;
  elapsedWallSecs: number;
  foundAt: string;
}

/** 从任意历史运行目录导入的可验证精英解法引用（仅含客观源码路径与历史实测摘要，不注入主观先验） */
export interface ImportedAlgorithmRef {
  id: string;
  originRun: string;
  originId: string;
  algorithmName: string;
  codePath: string;
  codeLines: number;
  objectives: Objectives | null;
  keyMechanisms: string[];
}

/** 前沿扩展事件（记录实测向量与发现时刻） */
export interface SolutionImprovementEvent {
  elapsedWallSecs: number;
  objectives: Objectives;
  solutionId: string;
  algorithmId: string;
  algorithmName: string;
  mode: "cold" | "warm" | "eval";
  timestamp: string;
}

/** 持久化多样化精英解池快照 */
export interface SolutionPoolState {
  schemaVersion: number;
  problemName: string;
  poolSize: number;
  totalEvaluated: number;
  totalAdmitted: number;
  bestSolutionId: string | null;
  frontier: SolutionRecord[];
  targets: Target[];
  recommendation?: { id: string; reason: string };
  frontierSize: number;
  lastImprovedWallSecs: number;
  solutions: SolutionRecord[];
  improvements: SolutionImprovementEvent[];
}

/** 多核求解工厂中单个算法的运行统计 */
export interface FoundryAlgorithmStat {
  id: string;
  name: string;
  role: "explore" | "refine" | "breaker" | "general";
  supportsWarmStart: boolean;
  supportsInitMate?: boolean;
  supportsInitDir?: boolean;
  runs: number;
  coldRuns: number;
  warmRuns: number;
  longRuns?: number;
  /** 热启动实际严格改进父解的次数（不包含原样透传 --init 的零收益运行） */
  warmImprovements?: number;
  /** 是否已因长期零入池/零热启改进而被降权休眠 */
  pruned?: boolean;
  /** 当前动态主力时长级别（兼容汇总，取冷/热主力挡位较高者） */
  currentLevel?: number;
  /** 冷启动独立动态对数时长级别（以 1 分钟为零点 R0，60*2^k 秒） */
  coldLevel?: number;
  /** 热启动独立动态对数时长级别（以 1 分钟为零点 R0，60*2^k 秒） */
  warmLevel?: number;
  /** 各对数时间级别的实测表现档案（按冷启动与热启动分桶记录，键如 "R-1"、"R0"、"R1"） */
  levelCurve?: Record<
    string,
    {
      runs: number;
      coldRuns?: number;
      warmRuns?: number;
      warmImps?: number;
    }
  >;
  admitted: number;
  bestImprovements: number;
  frontierSize: number;
  totalCpuSecs: number;
}

/** 多核求解工厂运行汇总 */
export interface FoundrySummary {
  totalWorkersRuns: number;
  totalCpuSecs: number;
  wallElapsedSecs: number;
  frontierSize: number;
  bestSolutionPath: string | null;
  algorithms: FoundryAlgorithmStat[];
}

export interface Individual {
  id: string;
  generation: number;
  islandIdx: number;
  islandSlug: string;
  role: "baseline" | "island" | "synthesis";
  codePath: string;
  agentName: string;
  parentIds: string[];
  preferredParentId?: string;
  migrantIds: string[];
  valid: boolean;
  error: string;
  algorithmName: string;
  hypothesis: string;
  keyMechanisms: string[];
  agentNotes: string;
  objectives: Objectives | null;
  pairedEvidence?: {
    parentId: string;
    hypothesis: string;
    mode: "cold" | "warm";
    parentSolutionId?: string;
    budgetSecs: number;
    pairs: Array<{ seed: number; candidate: Objectives; parent: Objectives }>;
    verdict: "supported" | "uncertain" | "worse";
  };
  unchangedFromParent?: boolean;
  foundryWarmImprovements?: number;
  foundryBestImprovements?: number;
  metrics: Record<string, number>;
  seedScores: Record<string, Objectives>;
  codeLines: number;
  diagnosticsSummary: string;
  /** Agent 自建诊断脚本（run_dir/tools/diagnose.ts）产生的补充解剖文本 */
  customDiagnostics: string;
  evalJsonPath: string;
  artifactPath: string;
  createdAt: string;
}

export interface HypothesisItem {
  id: string;
  title: string;
  rationale: string;
  priority: "high" | "medium" | "low";
  status: "pending" | "active" | "validated" | "falsified";
  notes?: string;
}

export type MetaDecisionKind = "continue" | "refresh" | "stop_to_synthesis";

export interface GenerationAudit {
  generation: number;

  primaryImproved: boolean;
  pairedSeedWins: number;
  pairedSeedTotal: number;
  paretoExpanded: boolean;
  newParetoIds: string[];
  stagnantStreak: number;
  refreshCount: number;
  noveltyAssessment: "high" | "medium" | "low";
  noveltyScore: number;
  metaDecision: MetaDecisionKind;
  finalDecision: MetaDecisionKind;
  reason: string;
  updatedAt: string;
}

export interface RunSettings {
  targets: Target[];
  runName: string;
  problem: string;
  /** 总墙钟与可用 CPU 核数共同限定整次求解预算。 */
  wallBudgetSecs: number;
  cores: number;
  /** 最后全核纯冲刺期占总墙钟预算的比例（默认 0.12） */
  sprintRatio: number;
  /** 多样化精英解池容量（默认 24） */
  poolSize: number;
  /** 可选逗号分隔的历史演化运行目录列表，导入其中的精英解法与解供本轮从零知识演化借鉴学习 */
  importRuns?: string[];
  /** 是否在 放宽候选算法多线程限制（默认 false，推荐进程级多核协作） */
  allowMultithread: boolean;
  baselineOverride?: string;
  zeroBaseline: boolean;
  mode: EvolutionMode;
  numIslands: number;
  /** fixed 模式下的目标代数；adaptive 模式下作为安全上限（maxGenerations） */
  generations: number;
  minGenerations: number;
  maxGenerations: number;
  refreshPatience: number;
  stopPatience: number;
  maxRefreshes: number;
  migrationInterval: number;
  codeLineSoftLimit: number;
  codeLineHardLimit: number;
  defaultAgent: string;
  islandAgents: string[];
  metaAgent: string;
  synthesisAgent: string;
  agentsSummary: string;
  agentSelfTestBudget: number;
  /** 官方主评测对数时间级别（以 1 分钟为零点 R0，默认 0=1m；长周期可自动升至 1=2m / 2=4m） */
  evalBudgetLevel?: number;
  evalFullBudget: number;
  evalSeeds: string;
  maxEvalConcurrency: number;
  includeSynthesisPhase: boolean;
  numSynthesisVariants: number;
  recordToLedger: boolean;
}

export interface PersistedState {
  schemaVersion: number;
  problemName: string;
  problemDir?: string;
  config: RunSettings;
  specs: IslandSpec[];
  retiredSpecs: Array<IslandSpec & { retiredAtGen: number; reason: string }>;
  hypothesesBacklog: HypothesisItem[];
  scoutCompleted: boolean;
  bootstrapCompleted: boolean;
  baselineId: string | null;
  completedGenerations: number;
  stagnantStreak: number;
  refreshCount: number;
  stoppedEarly: boolean;
  stopReason: string;
  synthesisCompleted: boolean;
  /** 本次运行是否已正常结束（含 限时求解跑满墙钟预算完成冲刺收尾） */
  runCompleted?: boolean;
  startedAtMs?: number;
  deadlineAtMs?: number;
  foundrySummary?: FoundrySummary;
  /** 从历史运行目录客观导入的精英解法索引（供多核工厂直接运行与演化岛屿只读借鉴） */
  importedAlgorithms?: ImportedAlgorithmRef[];
  audits: GenerationAudit[];
  individuals: Record<string, Individual>;
}

export interface AgentTask {
  taskId: string;
  role: string;
  agentName: string;
  prompt: string;
  promptPath: string;
  schema: Record<string, unknown>;
  cwd: string;
  workDir: string;
  candidatePath: string;
  resultFile: string;
}

export interface AgentOutput {
  ok: boolean;
  agentName: string;
  data: Record<string, unknown>;
  error: string;
  elapsedSecs: number;
  rawStdoutPath?: string;
  rawStderrPath?: string;
}

export interface AgentPresetConfig {
  type: "claude" | "codex" | "dsh" | "antigravity";
  binary?: string;
  model?: string;
  effort?: string;
  permissionMode?: string;
  dangerouslySkipPermissions?: boolean;
  allowedTools?: string[];
  addDirs?: string[];
  profile?: string;
  sandbox?: string;
  approveForMe?: boolean;
  dangerouslyBypass?: boolean;
  patches?: string[];
  timeoutSecs?: number;
  /** 可选阶段超时倍率（如慢思考重推理模型可设为 1.2~1.5，快模型可设为 0.8，默认 1.0） */
  timeoutScale?: number;
  extraArgs?: string[];
  env?: Record<string, string>;
}

/** 根据总墙钟预算动态推导的各阶段时长与冲刺排期（带上下界封顶，适配 1 小时到 1 周） */
export interface StageSchedule {
  wallBudgetSecs: number;
  sprintReserveSecs: number;
  /** 最终跨岛融合阶段专属保留时间，避免被多开一代挤掉 */
  synthesisReserveSecs: number;
  /** 每代官方验证后的自适应全核收割窗口基础时长（秒） */
  harvestBaseSecs: number;
  /** 自适应收割窗口在连续破纪录时的最大延长上限（秒） */
  harvestMaxSecs: number;
  scoutTimeoutSecs: number;
  bootstrapTimeoutSecs: number;
  islandTimeoutSecs: number;
  metaTimeoutSecs: number;
  synthesisTimeoutSecs: number;
  /** 官方主评测对数时间级别（以 1 分钟为零点 R0，默认 0=1m，长周期可适当增长） */
  evalBudgetLevel: number;
  evalFullBudgetSecs: number;
  maxGenerations: number;
}

export interface AgentsFileConfig {
  defaultAgent: string;
  agents: Record<string, AgentPresetConfig>;
}

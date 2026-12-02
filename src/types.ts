/** libchai-evolve v3 核心类型定义（问题定义与求解手段解耦 + 双目标元演化 + 多核解池协同） */

export type Direction = "minimize" | "maximize";
export type EvolutionMode = "fixed" | "adaptive";
export type EvolutionGoal = "algorithm" | "solution";

export type ImeVariableKind =
  | "element_key_mapping"
  | "split_choice"
  | "root_selection"
  | "coding_rule"
  | "custom";

export interface ImeDecisionVariable {
  kind: ImeVariableKind;
  name: string;
  description: string;
  coupledWith?: string[];
}

export type ImeObjectiveKind =
  | "collisions"
  | "weighted_collisions"
  | "code_length"
  | "ergonomics"
  | "key_balance"
  | "custom";

export interface ImeObjectiveComponent {
  kind: ImeObjectiveKind;
  name: string;
  weight?: number;
  weighted?: boolean;
  description: string;
}

export interface ImeProblemSpec {
  codeLength: {
    min: number;
    max: number;
    disjointByLength?: boolean;
    notes?: string;
  };
  alphabetSize: number;
  corpusSize?: number;
  decisionVariables: ImeDecisionVariable[];
  objectives: ImeObjectiveComponent[];
  constraints?: string[];
}

export interface TieBreaker {
  metric: string;
  direction: Direction;
}

export interface DisplayMetric {
  metric: string;
  label: string;
  /** 格式化方式：".2f" | ".3f" | ",.0f" | "d" | "pct" */
  fmt?: string;
}

export interface ObjectiveConfig {
  metric: string;
  direction: Direction;
  tieBreakers: TieBreaker[];
  displayMetrics: DisplayMetric[];
  lowerBound?: number;
  upperBound?: number;
  throughputMetric?: string;
}

export interface PolicyConfig {
  forbiddenPatterns: string[];
  commentPrefix?: string;
  requiredMarkers: string[];
  /** 问题级覆盖（可选，通常由框架级默认反膨胀上限控制） */
  codeLineSoftLimit?: number;
  codeLineHardLimit?: number;
}

/** 单解客观评分结果（由问题专属 score.ts 返回） */
export interface SolutionScoreResult {
  valid: boolean;
  error?: string;
  /** 单次解的精确主目标标量（用于跨种子统计聚合与自报值核验） */
  objective?: number;
  /** 可选附加统计数据（如分码长选重、唯一编码数等），最优种子的统计将透传进 EvalReport.metrics */
  metrics?: Record<string, number>;
}

/** 问题专属纯评分模块契约：仅负责加载只读数据、核验解约束并计算主目标与统计量 */
export interface ProblemScorerModule<TData = unknown> {
  /** 可选：预加载问题只读数据（一次多种子评测仅调用一次，避免重复读盘） */
  loadData?: (dataDir: string) => TData | Promise<TData>;
  /** 核验单个解文件是否满足硬约束，并从头重算精确主目标与附加统计数据 */
  evaluateSolution: (solutionPath: string, data: TData) => SolutionScoreResult | Promise<SolutionScoreResult>;
}

/** 求解器运行配置（零模板无壳模式：直接编译并按统一 CLI 协议运行单个候选求解器文件） */
export interface SolverRunnerConfig {
  /** 求解器运行器类型（当前内置 rust 单文件直编模式） */
  kind: "rust";
  /** 问题只读数据目录（绝对路径，配置中可写相对 problemDir 的路径，默认 data） */
  dataDir: string;
  /** 编译产物二进制名（默认 <problemName>_solver） */
  binaryName: string;
  /** 可选：若求解器在 meta.json 中自报了目标值（优先 reported_objective，其次此字段），则核验其与官方验算的一致性 */
  reportedObjectiveField?: string;
  /** 自报目标值与官方独立验算值之间允许的绝对误差容差（整数目标默认 0，浮点目标可设如 1e-6） */
  reportedTolerance: number;
  /** 传给求解器二进制的额外命令行参数 */
  extraArgs: string[];
}

/** 问题客观评分器配置 */
export interface ScorerConfig {
  /** 评分模块绝对路径（如 problems/nile/score.ts） */
  modulePath: string;
  /** 评分器读取的数据目录（绝对路径，默认与 solver.dataDir 或 problemDir/data 一致） */
  dataDir: string;
}

export interface VerifierConfig {
  selfTestSeeds: string;
  fullBudget: number;
  fullSeeds: string;
  selfTestBudget: number;
  maxEvalConcurrency: number;
  artifactFilename?: string;
}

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

/**
 * 极简问题契约：只描述「问题是什么」与「如何客观验解」。
 * baselineFile / islands / synthesisVariants 均为可选，
 * 缺省时完全由框架的 Scout + Bootstrap + Meta-Director Agent 从零动态生成并演化。
 */
export interface ProblemConfig {
  name: string;
  title: string;
  description: string;
  problemDir: string;
  candidateFilename: string;
  /** 可选参考基线文件；省略时由 Phase 0 Bootstrap Agent 从零构建 */
  baselineFile?: string;
  /** 可选冠军同步目标路径 */
  syncTargetFile?: string;
  contextFiles: string[];
  immutablePaths: string[];
  extraRules: string[];
  objective: ObjectiveConfig;
  ime?: ImeProblemSpec;
  solver?: SolverRunnerConfig;
  scorer?: ScorerConfig;
  verifier: VerifierConfig;
  policy: PolicyConfig;
  islands: IslandSpec[];
  synthesisVariants: SynthesisSpec[];
}

export interface EvalReport {
  valid: boolean;
  stage?: string;
  error?: string;
  metrics?: Record<string, number>;
  /** 可选按随机种子拆分的主指标值，用于配对统计显著性检验 */
  seed_scores?: Record<string, number>;
  /** 可选热启动评测起点目标值（solution 模式下从当前全局最优出发） */
  warm_base_objective?: number;
  /** 可选热启动评测主指标值（仅当提供 --init 初始解或附加热启动评测时产生） */
  warm_start_objective?: number;
  /** 可选热启动相对起点的增量（warm_start_objective - warm_base_objective，minimize 下负值代表直接突破） */
  warm_delta?: number;
  /** 可选热启动产出解与起点解之间的归一化结构位移（0=原地未动，>0 表示发生了结构重排/等值漂移） */
  warm_distance?: number;
  /** 可选次精英层热启动起点目标值（当全局最优已深度饱和时提供有梯度的深水精修判别信号） */
  warm_mid_base_objective?: number;
  /** 可选次精英层热启动结果目标值 */
  warm_mid_objective?: number;
  /** 可选次精英层热启动相对起点增量 */
  warm_mid_delta?: number;
  /** 可选次精英层热启动结构位移 */
  warm_mid_distance?: number;
  /** 可选是否通过热启动兼容性检验 */
  warm_supported?: boolean;
  /** 可选遥测口径异常告警（如 moves/iter 比值异常） */
  telemetry_warning?: string;
  /** 主评估使用的对数时间级别（以 1 分钟为零点 R0，60*2^k 秒） */
  budget_level?: number;
  /** 多时长阶梯同种子实测得分映射（键如 "R-1"、"R0"） */
  level_scores?: Record<string, number>;
  /** 相邻 2 倍时长阶梯的配对缩放收益（正值代表预算翻倍带来净提升） */
  scaling_gain_2x?: number;
  /** 可选本次验证所有有效种子产出的解文件清单（供解池吸收，避免算力浪费） */
  collected_artifacts?: Array<{
    seed: number;
    objective: number;
    path: string;
    warmStart?: boolean;
    parentSolutionId?: string;
    metrics?: Record<string, number>;
  }>;
  runs?: Array<Record<string, unknown>>;
  summary?: string;
  [key: string]: unknown;
}

/** 经官方评分器独立验算入池的精英解记录 */
export interface SolutionRecord {
  id: string;
  objective: number;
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
  originPrimaryMetric: number | null;
  originBestObjective: number | null;
  keyMechanisms: string[];
}

/** 全局最优解刷新事件（用于绘制墙钟时间收敛轨迹） */
export interface SolutionImprovementEvent {
  elapsedWallSecs: number;
  objective: number;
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
  direction: Direction;
  poolSize: number;
  totalEvaluated: number;
  totalAdmitted: number;
  bestSolutionId: string | null;
  bestObjective: number | null;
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
      best: number | null;
      mean: number | null;
      coldRuns?: number;
      coldBest?: number | null;
      coldMean?: number | null;
      warmRuns?: number;
      warmBest?: number | null;
      warmImps?: number;
    }
  >;
  admitted: number;
  bestImprovements: number;
  bestObjective: number | null;
  totalCpuSecs: number;
}

/** 多核求解工厂运行汇总 */
export interface FoundrySummary {
  totalWorkersRuns: number;
  totalCpuSecs: number;
  wallElapsedSecs: number;
  bestObjective: number | null;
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
  migrantIds: string[];
  valid: boolean;
  error: string;
  algorithmName: string;
  hypothesis: string;
  keyMechanisms: string[];
  agentNotes: string;
  primaryMetric: number | null;
  /** 可选官方热启动评测指标（solution 模式下以当前全局最优为起点同步评估） */
  warmBaseObjective?: number | null;
  warmObjective?: number | null;
  warmDelta?: number | null;
  /** 热启动产出解相对起点解的结构位移（0=原地冻结，>0=发生实际重排/等值漂移） */
  warmDistance?: number | null;
  /** 可选次精英层热启动评测指标（用于后期最优解饱和时区分真实深水精修能力） */
  warmMidBaseObjective?: number | null;
  warmMidObjective?: number | null;
  warmMidDelta?: number | null;
  warmMidDistance?: number | null;
  /** 若与主父代源码 SHA-256 逐字节一致则标记为 true，防止零改动个体靠种子噪声误判进步 */
  unchangedFromParent?: boolean;
  /** 官方多时长阶梯同种子实测得分映射（键如 "R-1"、"R0"） */
  levelScores?: Record<string, number>;
  /** 相邻 2 倍时长阶梯的配对缩放收益（正值代表预算翻倍带来净提升） */
  scalingGain2x?: number | null;
  /** 统一多核执行器中实测取得的真实最优解（冷启或严格热改，与官方验证共用同一实证账本） */
  foundryBestObjective?: number | null;
  /** 统一多核执行器中累计严格热启动改进父解次数 */
  foundryWarmImprovements?: number;
  /** 统一多核执行器中累计刷新历史全局最优解次数 */
  foundryBestImprovements?: number;
  /** 遥测口径异常告警（如 moves/iter 异常） */
  telemetryWarning?: string;
  metrics: Record<string, number>;
  seedScores: Record<string, number>;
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
  prevBestPrimary: number | null;
  newBestPrimary: number | null;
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
  runName: string;
  problem: string;
  /** 演化终极目标：algorithm（冷启动算法探索，默认）或 solution（总预算内从零寻找极致最优解） */
  goal: EvolutionGoal;
  /** 总墙钟时间预算（秒，仅 solution 模式必填，algorithm 模式可选） */
  wallBudgetSecs?: number;
  /** 总可用 CPU 核数预算（默认 4；solution 模式下用于驱动多核解池求解工厂） */
  cores: number;
  /** solution 模式下最后全核纯冲刺期占总墙钟预算的比例（默认 0.2） */
  sprintRatio: number;
  /** 多样化精英解池容量（默认 24） */
  poolSize: number;
  /** 可选逗号分隔的历史演化运行目录列表，导入其中的精英解法与解供本轮从零知识演化借鉴学习 */
  importRuns?: string[];
  /** 是否在 solution 模式下放宽候选算法多线程限制（默认 false，推荐进程级多核协作） */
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
  improvementEpsilon: number;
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
  syncBestToTarget: boolean;
}

export interface PersistedState {
  schemaVersion: number;
  problemName: string;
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
  /** 本次运行是否已正常结束（含 solution 模式跑满墙钟预算完成冲刺收尾） */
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

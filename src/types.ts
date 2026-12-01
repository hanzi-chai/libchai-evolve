/** libchai-evolve v3 核心类型定义（问题定义与求解手段解耦 + 元演化 + 自适应代数） */

export type Direction = "minimize" | "maximize";
export type EvolutionMode = "fixed" | "adaptive";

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

export interface MapElitesAxis {
  metric: string;
  label: string;
  thresholds: number[];
  bucketNames: string[];
}

export interface CoachingRule {
  metric: string;
  op: ">=" | "<=" | ">" | "<" | "==";
  threshold?: number;
  relativeToGlobalMax?: number;
  message: string;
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
  /** 可选自定义验证命令模板（逃生舱；标准模式由框架直接调度 solver + scorer，无需填写） */
  command?: string[];
  /** 可选自定义 Agent 自测命令模板（缺省时由框架自动生成 `bun src/cli.ts verify ...`） */
  selfTestCommand?: string;
  stage1Budget: number;
  stage1Seeds: string;
  stage1PruneRatio: number;
  stage1PruneAbsMargin: number;
  fullBudget: number;
  fullSeeds: string;
  selfTestBudget: number;
  maxEvalConcurrency: number;
  artifactFilename?: string;
  extraVars: Record<string, string>;
}

export type IslandMode = "explore" | "deepen" | "simplify" | "refresh";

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
 * baselineFile / islands / coachingRules / synthesisVariants 均为可选，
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
  mapElitesAxes: MapElitesAxis[];
  coachingRules: CoachingRule[];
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
  runs?: Array<Record<string, unknown>>;
  summary?: string;
  [key: string]: unknown;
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
  stage1Passed: boolean;
  error: string;
  algorithmName: string;
  hypothesis: string;
  keyMechanisms: string[];
  agentNotes: string;
  primaryMetric: number | null;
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
  evalStage1Budget: number;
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
  type: "claude" | "codex" | "dsh" | "custom" | "antigravity";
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
  command?: string[];
  stdinPrompt?: boolean;
  inlineJsonInstructions?: boolean;
  timeoutSecs?: number;
  extraArgs?: string[];
  env?: Record<string, string>;
}

export interface AgentsFileConfig {
  defaultAgent: string;
  agents: Record<string, AgentPresetConfig>;
}

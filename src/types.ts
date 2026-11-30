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

export interface VerifierConfig {
  /** 验证命令模板，支持占位符：{problem_dir}, {root_dir}, {candidate}, {budget}, {seeds}, {json_out}, {artifact_out} */
  command: string[];
  /** 供 Agent 自测运行的命令模板 */
  selfTestCommand: string;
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

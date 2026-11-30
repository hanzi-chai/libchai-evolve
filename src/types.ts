/** Core type definitions for the problem-agnostic multi-island evolution framework. */

export type Direction = "minimize" | "maximize";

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
  /** Names of other decision variables coupled with this one (e.g. split_choice <-> element_key_mapping). */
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
  /** Formats: ".2f" | ".3f" | ",.0f" | "d" | "pct" */
  fmt?: string;
}

export interface ObjectiveConfig {
  metric: string;
  direction: Direction;
  tieBreakers: TieBreaker[];
  displayMetrics: DisplayMetric[];
  lowerBound?: number;
  upperBound?: number;
  /** Optional metric used to pick high-throughput migration/synthesis donors. */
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
  /** 代码行数软上限：超过后教练规则提示精简重构 */
  codeLineSoftLimit?: number;
  /** 代码行数硬上限：超过后直接拒绝，防止缝合怪代码膨胀 */
  codeLineHardLimit?: number;
}

export interface EvaluatorConfig {
  /** Command tokens supporting placeholders: {problem_dir}, {root_dir}, {candidate}, {budget}, {seeds}, {json_out}, {artifact_out}. */
  command: string[];
  /** Human-readable command shown to agents for quick self-testing. */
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

export interface IslandSpec {
  idx: number;
  slug: string;
  title: string;
  paradigm: string;
  mission: string;
  keyIdeas: string[];
}

export interface SynthesisSpec {
  slug: string;
  title: string;
  mission: string;
}

export interface ProblemConfig {
  name: string;
  title: string;
  description: string;
  problemDir: string;
  candidateFilename: string;
  baselineFile: string;
  syncTargetFile: string;
  contextFiles: string[];
  immutablePaths: string[];
  extraRules: string[];
  /** 跨岛迁移间隔代数（默认 2，即每 2 代迁移一次，保留各岛独立演化窗口防止过早趋同） */
  migrationInterval: number;
  objective: ObjectiveConfig;
  ime?: ImeProblemSpec;
  evaluator: EvaluatorConfig;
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
  codeLines: number;
  diagnosticsSummary: string;
  evalJsonPath: string;
  artifactPath: string;
  createdAt: string;
}

export interface RunSettings {
  runName: string;
  problem: string;
  baselineOverride?: string;
  numIslands: number;
  generations: number;
  defaultAgent: string;
  islandAgents: string[];
  synthesisAgent: string;
  agentsSummary: string;
  agentSelfTestBudget: number;
  evalStage1Budget: number;
  evalFullBudget: number;
  evalSeeds: string;
  maxEvalConcurrency: number;
  includeSynthesisPhase: boolean;
  numSynthesisVariants?: number;
  recordToLedger: boolean;
  syncBestToTarget: boolean;
}

export interface PersistedState {
  schemaVersion: number;
  problemName: string;
  config: RunSettings;
  specs: IslandSpec[];
  baselineId: string | null;
  completedGenerations: number;
  synthesisCompleted: boolean;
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

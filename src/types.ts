/**
 * libchai-evolve v4 核心类型协议（All-in-Solution 异构全资源自治求解框架）。
 * 严禁引入特定问题字段、单核假设或与算法竞赛模式耦合的历史字段。
 */

export type ObjectiveDirection = "minimize" | "maximize";

/** 由问题 score.ts 导出的最小主目标规格（替代旧版 problem.json） */
export interface ObjectiveSpec {
  /** 主目标名称（展示与日志用途） */
  name: string;
  /** 优化方向 */
  direction: ObjectiveDirection;
  /**
   * 视为严格改进的最小绝对容差（默认 0）。
   * 浮点目标可声明如 1e-9 以消除舍入噪音；框架所有奖励计算均保持仿射不变。
   */
  epsilon?: number;
  /** 可选已知理论下界（仅用于日志与展示，不影响算法逻辑） */
  lowerBound?: number;
  /** 可选已知理论上界 */
  upperBound?: number;
}

/** 官方 score.ts 对单个解文件的客观评分结果 */
export interface ScoreResult {
  valid: boolean;
  error?: string;
  objective?: number;
  /** 可选附加只读统计（键值对完全由问题自定义，框架不硬编码任何键名） */
  metrics?: Record<string, number>;
}

/** problems/<name>/score.ts 必须实现的最小契约 */
export interface ProblemScorerModule<TData = unknown> {
  objective?: ObjectiveSpec;
  loadData?: (dataDir: string) => TData | Promise<TData>;
  evaluateSolution: (solutionPath: string, data: TData) => ScoreResult | Promise<ScoreResult>;
  /** 可选自定义结构距离函数（返回非负距离；缺省由框架提供格式无关通用结构距离） */
  distance?: (pathA: string, pathB: string, data: TData) => number | Promise<number>;
}

/** 加载后的只读问题实例 */
export interface LoadedProblem<TData = unknown> {
  name: string;
  title: string;
  problemDir: string;
  problemMdPath: string;
  problemMd: string;
  scorerPath: string;
  dataDir: string;
  objective: Required<Pick<ObjectiveSpec, "name" | "direction" | "epsilon">> &
    Pick<ObjectiveSpec, "lowerBound" | "upperBound">;
  scorer: ProblemScorerModule<TData>;
  data: TData;
  /** 实测官方 score.ts 单次验算中位耗时（秒），用于自适应时间标定 */
  measuredEvalSecs: number;
  evaluate: (solutionPath: string) => Promise<ScoreResult & { evalSecs: number }>;
  distance: (pathA: string, pathB: string) => Promise<number>;
}

/** 物理多维资源包络（CPU 核、GPU 槽位、内存 MB） */
export interface ResourceVector {
  cpuCores: number;
  gpuSlots: number;
  memoryMB: number;
}

export interface GpuCapability {
  available: boolean;
  backend: "metal" | "cuda" | "none";
  slots: number;
  provider?: string;
  detail?: string;
}

export interface ToolCapability {
  available: boolean;
  path?: string;
  version?: string;
}

export interface PythonCapability {
  available: boolean;
  executable?: string;
  version?: string;
  isVenv: boolean;
  packages: Record<string, boolean>;
  /** 可选：商业/学术求解器许可实测状态（如 gurobipy: unrestricted / size-limited） */
  licenses?: Record<string, string>;
}

/** t=0 宿主机硬件与外部数学求解工具链的客观探测清单 */
export interface EnvCapabilities {
  probedAt: string;
  platform: string;
  arch: string;
  cpuModel: string;
  cpuCores: number;
  totalMemoryMB: number;
  freeMemoryMB: number;
  gpu: GpuCapability;
  compilers: Record<string, ToolCapability>;
  python: PythonCapability;
  solvers: Record<string, ToolCapability>;
}

/** 异构能力算子角色 */
export type OperatorRole = "generator" | "recombiner" | "refiner" | "analyst";

export type OperatorRuntime = "rust" | "cpp" | "python" | "shell" | "binary";

/** 算子声明的弹性资源需求 */
export interface OperatorResourceReq {
  minCores: number;
  maxCores: number;
  gpuSlots: number;
  memoryMB?: number;
}

/** 算子协议能力声明 */
export interface OperatorSupports {
  init?: boolean;
  initMate?: boolean;
  poolDir?: boolean;
  certificates?: boolean;
}

/** operators/<id>/manifest.json 规范 */
export interface OperatorManifest {
  id: string;
  name: string;
  role: OperatorRole;
  runtime: OperatorRuntime;
  /** 简短中文说明：核心原理与定位 */
  description?: string;
  /** 可选构建命令（仅在注册/变更时执行一次，cwd 为算子目录） */
  buildCmd?: string[];
  /** 执行命令（支持占位符 {python} 表示探测到的托管 Python 解释器） */
  entryCmd: string[];
  resources: OperatorResourceReq;
  supports?: OperatorSupports;
}

export type CertificateKind = "improved" | "proven_infeasible" | "stagnated";

/** 算子可选写出的 meta.json 遥测与证书协议 */
export interface OperatorMeta {
  elapsed_secs?: number;
  reported_objective?: number;
  certificate?: CertificateKind;
  /** 证书作用范围签名（如具体精确子空间或邻域类型，缺省为 "default"） */
  certificate_scope?: string;
  metrics?: Record<string, number>;
  notes?: string;
}

/** 算子单次执行结果（经框架外部墙钟、PGID 管控与 score.ts 独立验算） */
export interface OperatorRunResult {
  ok: boolean;
  operatorId: string;
  role: OperatorRole;
  seed: number;
  allocated: ResourceVector;
  wallSecs: number;
  timedOut: boolean;
  exitCode: number | null;
  outputPath?: string;
  score?: ScoreResult & { evalSecs: number };
  meta?: OperatorMeta;
  stderrTail?: string;
  error?: string;
}

/** 算子在单个时间阶梯挡位上的统计（用于边际收益自标定升降挡） */
export interface LadderLevelStat {
  runs: number;
  discountedReward: number;
  discountedCost: number;
  bestObjective: number | null;
}

/** 已注册进入 ComputeFabric 的运行时算子档案 */
export interface RegisteredOperator {
  manifest: OperatorManifest;
  dir: string;
  sourceHash: string;
  parentOperatorId?: string;
  importedFrom?: string;
  registeredAtMs: number;
  built: boolean;
  retired: boolean;
  retireReason?: string;
  /** 冒烟实测启动/单轮基元耗时（秒），作为自标定时间阶梯基准 t0 */
  baseBudgetSecs: number;
  /** 当前时间阶梯整数档位 k（实际预算 = t0 * 2^k，受总剩余预算封顶） */
  budgetLevel: number;
  levelStats: Record<number, LadderLevelStat>;
  runs: number;
  validRuns: number;
  improvements: number;
  records: number;
  newMacroBasins: number;
  /** 下游流水线联合归因：由本算子源头造出的构型经后续算子抛光后达成的破纪录/新盆/严格改进次数 */
  downstreamRecords: number;
  downstreamMacroBasins: number;
  downstreamImprovements: number;
  certificatesIssued: number;
  totalCpuSecs: number;
  totalGpuSecs: number;
  /** 指数折扣滑动累计奖励与算力成本（成本归一化 Bandit 核心） */
  discountedReward: number;
  discountedCost: number;
  bestObjective: number | null;
  lastDispatchedSeq: number;
  /** 最近一次实测的算子微架构遥测（外层迭代/s、候选吞吐/s、尾段停滞占比） */
  lastOuterRate?: number | null;
  lastCandidateRate?: number | null;
  lastStagnantFraction?: number | null;
}

/** 经 score.ts 官方验算的单个解档案 */
export interface SolutionRecord {
  id: string;
  filePath: string;
  contentHash: string;
  objective: number;
  metrics?: Record<string, number>;
  /** 产出该解所属宏观盆地的源头算子（用于下游流水线联合归因） */
  originOperatorId: string;
  /** 直接生成本解文件的算子 */
  producerOperatorId: string;
  parentIds: string[];
  rootBasinId: string;
  discoveredAtMs: number;
  evalSecs: number;
}

/** 宏观吸引盆：聚集结构相近的微观变体，封顶单盆地席位 */
export interface MacroBasin {
  id: string;
  rootSolutionId: string;
  bestSolutionId: string;
  bestObjective: number;
  originOperatorId: string;
  variants: SolutionRecord[];
  createdAtMs: number;
  lastImprovedAtMs: number;
}

/** Frontier 待抛光缓冲区条目（保护刚产出的粗构型异构新盆地） */
export interface FrontierEntry {
  solution: SolutionRecord;
  originOperatorId: string;
  polishAttempts: number;
  /** 记录已尝试抛光过本条目的 refiner ID 及次数，确保新升级/新注册强 refiner 上线时可自动重抛 */
  polishedBy?: Record<string, number>;
  createdAtMs: number;
}

/** 枯竭/不可行证书账本条目 */
export interface CertificateEntry {
  key: string;
  kind: CertificateKind;
  operatorId: string;
  basinIds: string[];
  scope: string;
  /** 永久枯竭标记（proven_infeasible 时为 true） */
  exhausted: boolean;
  stagnationCount: number;
  updatedAtMs: number;
}

/** 盆地图谱持久化快照 */
export interface BasinGraphState {
  version: number;
  seq: number;
  totalEvaluated: number;
  totalAdmitted: number;
  bestSolutionId: string | null;
  bestObjective: number | null;
  /** 初始冷启参考目标（用于仿射不变进展标准化） */
  referenceObjective: number | null;
  /** 自适应估计的宏观盆地分裂距离阈值（由池内经验距离分布动态推算） */
  adaptiveMacroThreshold: number | null;
  macroBasins: MacroBasin[];
  frontier: FrontierEntry[];
  certificates: Record<string, CertificateEntry>;
  recordHistory: Array<{
    elapsedSecs: number;
    objective: number;
    solutionId: string;
    producerOperatorId: string;
    originOperatorId: string;
  }>;
}

/** 科学家异步研发工单 */
export interface ResearchTicket {
  id: string;
  role: OperatorRole;
  title: string;
  hypothesis: string;
  /** 可选父算子 ID：指定时将父算子源码预复制到新算子目录，支持单假说微创/提速/消融迭代 */
  parentOperatorId?: string;
  targetHardware: "cpu" | "gpu" | "external_solver" | "hybrid";
  priority: "high" | "medium" | "low";
  status: "pending" | "active" | "completed" | "falsified" | "failed";
  createdAtMs: number;
  completedAtMs?: number;
  producedOperatorId?: string;
  summary?: string;
}

export interface AgentBackendConfig {
  kind: "claude" | "codex" | "custom";
  description?: string;
  command: string;
  args?: string[];
  model?: string;
  timeoutSecs?: number;
}

export interface AgentsConfigFile {
  default: string;
  agents: Record<string, AgentBackendConfig>;
}

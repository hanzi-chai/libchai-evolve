/**
 * 异构能力算子管理与安全执行器（operator.ts）：
 * - 支持任意语言与目录工程（Rust/Cargo、C++、Python/.venv、GPU、外部求解器）；
 * - 统一 CLI 与可选 meta.json 证书协议，不设人为行数上限；
 * - 强制进程组（PGID）硬超时回收、线程数环境变量约束与官方 score.ts 独立验算；
 * - 冒烟时长与时间阶梯基元 t0 均按实测 t_eval、启动开销与总预算自适应标定。
 */

import fs from "node:fs";
import path from "node:path";
import type {
  EnvCapabilities,
  LoadedProblem,
  OperatorManifest,
  OperatorMeta,
  OperatorRole,
  OperatorRunResult,
  OperatorRuntime,
  RegisteredOperator,
  ResourceVector,
} from "./types.ts";
import {
  ensureDir,
  hashDirectoryContents,
  readJsonIfExists,
  runProcessGroup,
} from "./utils.ts";

const VALID_ROLES = new Set<OperatorRole>(["generator", "recombiner", "refiner", "analyst"]);
const VALID_RUNTIMES = new Set<OperatorRuntime>(["rust", "cpp", "python", "shell", "binary"]);

/** 加载并严格校验 operators/<id>/manifest.json */
export function loadOperatorManifest(opDir: string): OperatorManifest {
  const manifestPath = path.join(opDir, "manifest.json");
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`算子目录缺少 manifest.json：${opDir}`);
  }
  const raw = JSON.parse(fs.readFileSync(manifestPath, "utf-8")) as Partial<OperatorManifest>;
  if (!raw.id || !/^[a-zA-Z0-9_-]{2,64}$/.test(raw.id)) {
    throw new Error(`manifest.json 中 id 非法：${JSON.stringify(raw.id)}`);
  }
  if (!raw.name || typeof raw.name !== "string") {
    throw new Error(`manifest.json 缺少有效的 name：${manifestPath}`);
  }
  if (!raw.role || !VALID_ROLES.has(raw.role)) {
    throw new Error(`manifest.json 中 role 非法：${JSON.stringify(raw.role)}`);
  }
  if (!raw.runtime || !VALID_RUNTIMES.has(raw.runtime)) {
    throw new Error(`manifest.json 中 runtime 非法：${JSON.stringify(raw.runtime)}`);
  }
  if (!Array.isArray(raw.entryCmd) || raw.entryCmd.length === 0) {
    throw new Error(`manifest.json 缺少非空 entryCmd：${manifestPath}`);
  }
  const res = raw.resources;
  if (!res || typeof res.minCores !== "number" || typeof res.maxCores !== "number") {
    throw new Error(`manifest.json 缺少合法 resources 配置：${manifestPath}`);
  }
  const minCores = Math.max(1, Math.floor(res.minCores));
  const maxCores = Math.max(minCores, Math.floor(res.maxCores));
  const gpuSlots = Math.max(0, Math.floor(res.gpuSlots ?? 0));
  const memoryMB = res.memoryMB !== undefined ? Math.max(64, Math.floor(res.memoryMB)) : undefined;

  return {
    id: raw.id,
    name: raw.name.trim(),
    role: raw.role,
    runtime: raw.runtime,
    description: raw.description?.trim(),
    buildCmd: raw.buildCmd ? [...raw.buildCmd] : undefined,
    entryCmd: [...raw.entryCmd],
    resources: { minCores, maxCores, gpuSlots, memoryMB },
    supports: {
      init: raw.supports?.init ?? (raw.role === "refiner" || raw.role === "recombiner"),
      initMate: raw.supports?.initMate ?? raw.role === "recombiner",
      poolDir: raw.supports?.poolDir ?? (raw.role === "recombiner" || raw.role === "analyst"),
      certificates: raw.supports?.certificates ?? false,
    },
  };
}

/** 替换命令数组中的 {python} 占位符为探测到的托管 Python 解释器路径 */
export function resolveCommand(cmd: string[], env: EnvCapabilities): string[] {
  return cmd.map((token) => {
    if (token === "{python}") {
      if (!env.python.available || !env.python.executable) {
        throw new Error("算子命令引用了 {python}，但当前环境未探测到可用 Python 解释器");
      }
      return env.python.executable;
    }
    return token;
  });
}

export interface BuildOperatorResult {
  ok: boolean;
  buildSecs: number;
  message: string;
}

/** 若算子声明了 buildCmd，则在算子目录内执行一次隔离构建 */
export async function buildOperator(opts: {
  manifest: OperatorManifest;
  opDir: string;
  env: EnvCapabilities;
  timeoutSecs: number;
  buildCores?: number;
  signal?: AbortSignal;
}): Promise<BuildOperatorResult> {
  if (!opts.manifest.buildCmd || opts.manifest.buildCmd.length === 0) {
    return { ok: true, buildSecs: 0, message: "无需构建" };
  }
  let resolved: string[];
  try {
    resolved = resolveCommand(opts.manifest.buildCmd, opts.env);
  } catch (err) {
    return { ok: false, buildSecs: 0, message: err instanceof Error ? err.message : String(err) };
  }
  const proc = await runProcessGroup({
    cmd: resolved,
    cwd: opts.opDir,
    timeoutSecs: opts.timeoutSecs,
    capThreads: opts.buildCores ?? Math.min(4, opts.env.cpuCores),
    signal: opts.signal,
  });
  if (proc.aborted) {
    return { ok: false, buildSecs: proc.wallSecs, message: "构建被外部中止" };
  }
  if (proc.timedOut) {
    return { ok: false, buildSecs: proc.wallSecs, message: `构建超时（>${opts.timeoutSecs.toFixed(0)}s）` };
  }
  if (proc.code !== 0) {
    return {
      ok: false,
      buildSecs: proc.wallSecs,
      message: (proc.stderr || proc.stdout || `构建失败，退出码=${proc.code}`).trim().slice(-1500),
    };
  }
  return { ok: true, buildSecs: proc.wallSecs, message: "构建成功" };
}

export interface RunOperatorParams {
  manifest: OperatorManifest;
  opDir: string;
  problem: LoadedProblem;
  env: EnvCapabilities;
  workDir: string;
  budgetSecs: number;
  allocated: ResourceVector;
  seed: number;
  initPath?: string;
  initMatePath?: string;
  poolDir?: string;
  signal?: AbortSignal;
}

/** 按统一 CLI 协议运行单个异构算子，并用只读 score.ts 独立验算产出 */
export async function runOperator(params: RunOperatorParams): Promise<OperatorRunResult> {
  ensureDir(params.workDir);
  const outPath = path.join(params.workDir, "solution.out");
  const metaPath = path.join(params.workDir, "meta.json");

  let baseCmd: string[];
  try {
    baseCmd = resolveCommand(params.manifest.entryCmd, params.env);
  } catch (err) {
    return {
      ok: false,
      operatorId: params.manifest.id,
      role: params.manifest.role,
      seed: params.seed,
      allocated: params.allocated,
      wallSecs: 0,
      timedOut: false,
      exitCode: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const args = [
    ...baseCmd,
    "--data-dir",
    params.problem.dataDir,
    "--budget",
    params.budgetSecs.toFixed(2),
    "--cores",
    String(params.allocated.cpuCores),
    "--gpu",
    String(params.allocated.gpuSlots),
    "--seed",
    String(params.seed),
    "--output",
    outPath,
    "--meta",
    metaPath,
  ];

  const sup = params.manifest.supports ?? {};
  if (params.initPath && sup.init) {
    args.push("--init", params.initPath);
  }
  if (params.initMatePath && sup.initMate) {
    args.push("--init-mate", params.initMatePath);
  }
  if (params.poolDir && sup.poolDir) {
    args.push("--pool-dir", params.poolDir);
  }

  // 外部硬超时比名义预算略宽，给予算子刷盘收尾缓冲（按预算与实测 eval 耗时自适应，不写死常数）
  const graceSecs = Math.max(4, Math.min(30, params.budgetSecs * 0.25 + params.problem.measuredEvalSecs * 3));
  const hardTimeoutSecs = params.budgetSecs + graceSecs;

  const proc = await runProcessGroup({
    cmd: args,
    cwd: params.opDir,
    timeoutSecs: hardTimeoutSecs,
    capThreads: params.allocated.cpuCores,
    env: {
      LIBCHAI_CORES: String(params.allocated.cpuCores),
      LIBCHAI_GPU_SLOTS: String(params.allocated.gpuSlots),
      LIBCHAI_PROBLEM: params.problem.name,
      LIBCHAI_DATA_DIR: params.problem.dataDir,
    },
    signal: params.signal,
  });

  const meta = readJsonIfExists<OperatorMeta>(metaPath) ?? undefined;
  const stderrTail = proc.stderr.trim().slice(-800) || undefined;

  // analyst 角色仅产出分析报告，无需走 score.ts 验算
  if (params.manifest.role === "analyst") {
    const ok = !proc.aborted && !proc.timedOut && proc.code === 0 && fs.existsSync(outPath);
    return {
      ok,
      operatorId: params.manifest.id,
      role: params.manifest.role,
      seed: params.seed,
      allocated: params.allocated,
      wallSecs: proc.wallSecs,
      timedOut: proc.timedOut,
      exitCode: proc.code,
      outputPath: fs.existsSync(outPath) ? outPath : undefined,
      meta,
      stderrTail,
      error: ok ? undefined : `分析算子未正常完成（exit=${proc.code}, timedOut=${proc.timedOut}）`,
    };
  }

  // 精确 refiner / recombiner 若返回数学不可行证书（proven_infeasible），即使未写出新解文件也视为有效完成！
  if (
    !proc.aborted &&
    !proc.timedOut &&
    proc.code === 0 &&
    meta?.certificate === "proven_infeasible" &&
    !fs.existsSync(outPath)
  ) {
    return {
      ok: true,
      operatorId: params.manifest.id,
      role: params.manifest.role,
      seed: params.seed,
      allocated: params.allocated,
      wallSecs: proc.wallSecs,
      timedOut: false,
      exitCode: 0,
      meta,
      stderrTail,
    };
  }

  // 只要输出文件存在（即便进程刚好压线超时），仍以只读 score.ts 独立验算作为唯一权威裁判
  if (!fs.existsSync(outPath)) {
    return {
      ok: false,
      operatorId: params.manifest.id,
      role: params.manifest.role,
      seed: params.seed,
      allocated: params.allocated,
      wallSecs: proc.wallSecs,
      timedOut: proc.timedOut,
      exitCode: proc.code,
      meta,
      stderrTail,
      error: `未找到解输出文件（exit=${proc.code}, timedOut=${proc.timedOut}）`,
    };
  }

  const score = await params.problem.evaluate(outPath);
  if (!score.valid || score.objective === undefined || !Number.isFinite(score.objective)) {
    return {
      ok: false,
      operatorId: params.manifest.id,
      role: params.manifest.role,
      seed: params.seed,
      allocated: params.allocated,
      wallSecs: proc.wallSecs,
      timedOut: proc.timedOut,
      exitCode: proc.code,
      outputPath: outPath,
      score,
      meta,
      stderrTail,
      error: score.error ?? "解未通过官方 score.ts 校验",
    };
  }

  return {
    ok: true,
    operatorId: params.manifest.id,
    role: params.manifest.role,
    seed: params.seed,
    allocated: params.allocated,
    wallSecs: proc.wallSecs,
    timedOut: proc.timedOut,
    exitCode: proc.code,
    outputPath: outPath,
    score,
    meta,
    stderrTail,
  };
}

export interface SmokeValidationResult {
  ok: boolean;
  operator?: RegisteredOperator;
  smokeRun?: OperatorRunResult;
  buildSecs: number;
  error?: string;
}

/**
 * 新算子热注册前的自适应构建与冒烟验真：
 * - 冒烟时长按实测 t_eval 与剩余总墙钟自标定（不写死 10s）；
 * - 从实测启动/单轮耗时自动标定该算子的时间阶梯基元 t0。
 */
export async function validateAndRegisterOperator(opts: {
  opDir: string;
  problem: LoadedProblem;
  env: EnvCapabilities;
  smokeWorkDir: string;
  totalWallBudgetSecs: number;
  remainingWallSecs: number;
  capacity: ResourceVector;
  parentOperatorId?: string;
  initPath?: string;
  initMatePath?: string;
  poolDir?: string;
  importedFrom?: string;
  signal?: AbortSignal;
}): Promise<SmokeValidationResult> {
  let manifest: OperatorManifest;
  try {
    manifest = loadOperatorManifest(opts.opDir);
  } catch (err) {
    return { ok: false, buildSecs: 0, error: err instanceof Error ? err.message : String(err) };
  }

  // 硬件可行性门控：若算子要求 GPU 或核数超出当前机型的物理包络，直接给出明确拒绝原因
  if (manifest.resources.gpuSlots > opts.capacity.gpuSlots) {
    return {
      ok: false,
      buildSecs: 0,
      error: `算子要求 ${manifest.resources.gpuSlots} 个 GPU 槽位，超出当前可用 ${opts.capacity.gpuSlots}`,
    };
  }
  if (manifest.resources.minCores > opts.capacity.cpuCores) {
    return {
      ok: false,
      buildSecs: 0,
      error: `算子最低要求 ${manifest.resources.minCores} 个 CPU 核，超出当前可用 ${opts.capacity.cpuCores}`,
    };
  }

  const buildTimeout = Math.max(30, Math.min(300, opts.totalWallBudgetSecs * 0.15));
  const buildRes = await buildOperator({
    manifest,
    opDir: opts.opDir,
    env: opts.env,
    timeoutSecs: buildTimeout,
    buildCores: Math.min(4, opts.capacity.cpuCores),
    signal: opts.signal,
  });
  if (!buildRes.ok) {
    return { ok: false, buildSecs: buildRes.buildSecs, error: `构建失败：${buildRes.message}` };
  }

  // 自适应冒烟预算：既覆盖慢评分问题的数据加载，又不侵占过量总墙钟
  const smokeBudget = Math.max(
    3,
    Math.min(
      Math.max(8, opts.totalWallBudgetSecs * 0.04),
      Math.max(4, opts.problem.measuredEvalSecs * 15, Math.min(20, opts.remainingWallSecs * 0.08)),
    ),
  );

  const alloc: ResourceVector = {
    cpuCores: Math.min(manifest.resources.minCores, opts.capacity.cpuCores),
    gpuSlots: manifest.resources.gpuSlots,
    memoryMB: manifest.resources.memoryMB ?? 512,
  };

  // 若 refiner / recombiner 冒烟时尚无父解入池，跳过运行冒烟（仅验收构建与清单合法，待首批冷启解入池后首跑校准）
  const needsParent =
    (manifest.role === "refiner" && !opts.initPath) ||
    (manifest.role === "recombiner" && !opts.initPath && !opts.poolDir);

  let smokeRun: OperatorRunResult | undefined;
  let measuredBase = Math.max(4, Math.min(opts.totalWallBudgetSecs * 0.03, smokeBudget * 1.5));

  if (!needsParent) {
    smokeRun = await runOperator({
      manifest,
      opDir: opts.opDir,
      problem: opts.problem,
      env: opts.env,
      workDir: path.join(opts.smokeWorkDir, `${manifest.id}_${Date.now()}`),
      budgetSecs: smokeBudget,
      allocated: alloc,
      seed: 101,
      initPath: opts.initPath,
      initMatePath: opts.initMatePath,
      poolDir: opts.poolDir,
      signal: opts.signal,
    });
    if (!smokeRun.ok) {
      return {
        ok: false,
        buildSecs: buildRes.buildSecs,
        smokeRun,
        error: `冒烟验真未通过：${smokeRun.error ?? smokeRun.stderrTail ?? "未知错误"}`,
      };
    }
    // 按实测耗时与问题 eval 耗时自标定时间阶梯基元 t0：
    // 若算子很快完赛（如 2s CP-SAT 精确算子），t0 紧贴其自然周期；否则取冒烟预算的合理倍数
    const naturalCycle = Math.max(smokeRun.wallSecs, opts.problem.measuredEvalSecs * 10);
    measuredBase = Math.max(3, Math.min(opts.totalWallBudgetSecs * 0.06, naturalCycle * 1.5));
  }

  const op: RegisteredOperator = {
    manifest,
    dir: path.resolve(opts.opDir),
    sourceHash: hashDirectoryContents(opts.opDir),
    parentOperatorId: opts.parentOperatorId,
    importedFrom: opts.importedFrom,
    registeredAtMs: Date.now(),
    built: true,
    retired: false,
    baseBudgetSecs: Number(measuredBase.toFixed(2)),
    budgetLevel: 0,
    levelStats: {},
    runs: smokeRun ? 1 : 0,
    validRuns: smokeRun?.ok ? 1 : 0,
    improvements: 0,
    records: 0,
    newMacroBasins: 0,
    downstreamRecords: 0,
    downstreamMacroBasins: 0,
    downstreamImprovements: 0,
    certificatesIssued: smokeRun?.meta?.certificate === "proven_infeasible" ? 1 : 0,
    totalCpuSecs: smokeRun ? smokeRun.wallSecs * alloc.cpuCores : 0,
    totalGpuSecs: smokeRun ? smokeRun.wallSecs * alloc.gpuSlots : 0,
    discountedReward: 0,
    discountedCost: 0,
    bestObjective: smokeRun?.score?.objective ?? null,
    lastDispatchedSeq: 0,
  };

  return { ok: true, operator: op, smokeRun, buildSecs: buildRes.buildSecs };
}

/** 极简问题加载器（支持 problem.json / problem.ts）、客观合规策略检查与框架默认 MAP-Elites 轴 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type {
  CoachingRule,
  Direction,
  DisplayMetric,
  ImeProblemSpec,
  IslandSpec,
  MapElitesAxis,
  ProblemConfig,
  ScorerConfig,
  SolverRunnerConfig,
  SynthesisSpec,
  TieBreaker,
} from "./types.ts";
import { PROBLEMS_DIR, ROOT_DIR, renderTemplate } from "./utils.ts";

/** 方案无关的默认 MAP-Elites 行为轴（代码紧凑度 × 相对基线吞吐效率，激励高效紧凑而非臃肿堆砌） */
export const DEFAULT_MAP_ELITES_AXES: MapElitesAxis[] = [
  {
    metric: "code_lines",
    label: "代码紧凑度",
    thresholds: [900, 1600, 2400],
    bucketNames: ["c0_compact(<900)", "c1_clean(900-1600)", "c2_medium(1600-2400)", "c3_heavy(>2400)"],
  },
  {
    metric: "throughput_ratio",
    label: "相对基线效率",
    thresholds: [0.5, 1.5, 4.0],
    bucketNames: ["e0_heavy(<0.5x)", "e1_normal(0.5-1.5x)", "e2_fast(1.5-4x)", "e3_turbo(>=4x)"],
  },
];

/** 方案无关的默认最终融合变体：正交融合 + 精简消融 */
export const DEFAULT_SYNTHESIS_VARIANTS: SynthesisSpec[] = [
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
      "专门对抗代码膨胀与算子堆砌！审视所有供体，只保留经同预算配对 A/B 实测具有显著净收益的核心机制，彻底删除低效或重叠代码，重铸为极致简洁、高缓存命中、低方差的标杆实现。",
  },
];

export function isObjectiveBetter(direction: Direction, a: number, b: number): boolean {
  return direction === "minimize" ? a < b : a > b;
}

export function orientMetric(direction: Direction, val: number): number {
  return direction === "minimize" ? val : -val;
}

export function classifyMapElitesAxis(axis: MapElitesAxis, val: number | undefined): string {
  if (val === undefined || !Number.isFinite(val)) return "unknown";
  for (let i = 0; i < axis.thresholds.length; i++) {
    if (val < axis.thresholds[i]) return axis.bucketNames[i];
  }
  return axis.bucketNames[axis.bucketNames.length - 1];
}

export function checkCandidatePolicy(
  problem: ProblemConfig,
  candidatePath: string,
  frameworkHardLineLimit?: number,
  opts?: { allowMultithread?: boolean },
): string | null {
  if (!fs.existsSync(candidatePath)) {
    return `找不到候选文件：${candidatePath}`;
  }
  const text = fs.readFileSync(candidatePath, "utf-8");
  const hardLimit = problem.policy.codeLineHardLimit ?? frameworkHardLineLimit;
  if (hardLimit && hardLimit > 0) {
    const lineCount = text ? text.split("\n").length : 0;
    if (lineCount > hardLimit) {
      return `候选代码超过行数硬上限（${lineCount} > ${hardLimit} 行），请精简重构并删去低效冗余代码后再提交`;
    }
  }
  for (const marker of problem.policy.requiredMarkers) {
    if (!text.includes(marker)) {
      return `候选代码缺少必需标记：${JSON.stringify(marker)}`;
    }
  }
  if (problem.policy.forbiddenPatterns.length > 0) {
    const threadPatterns = new Set(["std::thread", "thread::spawn", "thread::scope"]);
    const activePatterns = opts?.allowMultithread
      ? problem.policy.forbiddenPatterns.filter((p) => !threadPatterns.has(p))
      : problem.policy.forbiddenPatterns;
    if (activePatterns.length > 0) {
      const prefix = problem.policy.commentPrefix;
      const stripped = prefix
        ? text
            .split("\n")
            .map((line) => {
              const idx = line.indexOf(prefix);
              return idx === -1 ? line : line.slice(0, idx);
            })
            .join("\n")
        : text;
      for (const pat of activePatterns) {
        if (stripped.includes(pat)) {
          return `候选代码违反合规约束（包含禁止模式：${JSON.stringify(pat)}）`;
        }
      }
    }
  }
  return null;
}

export function renderVerifierCommand(
  problem: ProblemConfig,
  opts: {
    candidate: string;
    budget: number;
    seeds: string;
    jsonOut: string;
    artifactOut: string | null;
  },
): string[] | null {
  const raw = problem.verifier.command;
  if (!raw || raw.length === 0) return null;
  const vars: Record<string, string> = {
    problem_dir: problem.problemDir,
    root_dir: ROOT_DIR,
    candidate: opts.candidate,
    budget: opts.budget.toFixed(3),
    seeds: opts.seeds,
    json_out: opts.jsonOut,
    artifact_out: opts.artifactOut ?? "",
    ...problem.verifier.extraVars,
  };
  const cmd: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const tok = raw[i];
    if (opts.artifactOut === null && i + 1 < raw.length && raw[i + 1] === "{artifact_out}") {
      i += 1;
      continue;
    }
    if (opts.artifactOut === null && tok.includes("{artifact_out}")) {
      continue;
    }
    cmd.push(renderTemplate(tok, vars));
  }
  return cmd;
}

export function renderSelfTestCommand(
  problem: ProblemConfig,
  candidatePath: string,
  selfTestBudget: number,
  seedsOverride?: string,
  initSolutionPath?: string,
): string {
  const seeds = seedsOverride ?? problem.verifier.stage1Seeds;
  if (!problem.verifier.selfTestCommand) {
    const cliEntry = path.join(ROOT_DIR, "src", "cli.ts");
    const initPart = initSolutionPath ? ` --init ${initSolutionPath}` : "";
    return `bun ${cliEntry} verify ${problem.name} --algorithm ${candidatePath} --time-budget ${selfTestBudget} --seeds ${seeds} --threads 1${initPart}`;
  }
  const vars: Record<string, string> = {
    problem_dir: problem.problemDir,
    root_dir: ROOT_DIR,
    problem: problem.name,
    candidate: candidatePath,
    self_test_budget: String(selfTestBudget),
    budget: String(selfTestBudget),
    seeds,
    ...problem.verifier.extraVars,
  };
  return renderTemplate(problem.verifier.selfTestCommand, vars);
}

export function evaluateCoachingRules(
  problem: ProblemConfig,
  parentMetrics: Record<string, number>,
  globalMaxMetrics: Record<string, number>,
): string[] {
  const hints: string[] = [];
  for (const rule of problem.coachingRules) {
    const val = parentMetrics[rule.metric];
    if (val === undefined || !Number.isFinite(val)) continue;
    let target: number;
    if (rule.relativeToGlobalMax !== undefined) {
      const gmax = globalMaxMetrics[rule.metric];
      if (gmax === undefined || gmax <= 0) continue;
      target = gmax * rule.relativeToGlobalMax;
    } else if (rule.threshold !== undefined) {
      target = rule.threshold;
    } else {
      continue;
    }
    let matched = false;
    switch (rule.op) {
      case ">=":
        matched = val >= target;
        break;
      case "<=":
        matched = val <= target;
        break;
      case ">":
        matched = val > target;
        break;
      case "<":
        matched = val < target;
        break;
      case "==":
        matched = val === target;
        break;
    }
    if (matched) {
      const vars: Record<string, string> = {
        value: Number.isInteger(val) ? String(val) : val.toFixed(2),
        value_int: Math.round(val).toLocaleString("en-US"),
        value_pct: (val * 100).toFixed(1),
        target: target.toFixed(2),
        global_max: Math.round(globalMaxMetrics[rule.metric] ?? 0).toLocaleString("en-US"),
      };
      hints.push(renderTemplate(rule.message, vars));
    }
  }
  return hints;
}

export function resolveProblemDir(problemRef: string): string {
  const asPath = path.resolve(problemRef);
  if (
    fs.existsSync(asPath) &&
    fs.statSync(asPath).isDirectory() &&
    (fs.existsSync(path.join(asPath, "problem.json")) || fs.existsSync(path.join(asPath, "problem.ts")))
  ) {
    return asPath;
  }
  const underProblems = path.join(PROBLEMS_DIR, problemRef);
  if (
    fs.existsSync(underProblems) &&
    fs.statSync(underProblems).isDirectory() &&
    (fs.existsSync(path.join(underProblems, "problem.json")) ||
      fs.existsSync(path.join(underProblems, "problem.ts")))
  ) {
    return path.resolve(underProblems);
  }
  throw new Error(
    `未找到问题 '${problemRef}'。请在 ${PROBLEMS_DIR} 下提供包含 problem.json 或 problem.ts 的问题目录。`,
  );
}

export function defineProblem<T>(spec: T): T {
  return spec;
}

type RawDict = Record<string, unknown>;

function asDict(val: unknown): RawDict {
  return val && typeof val === "object" && !Array.isArray(val) ? (val as RawDict) : {};
}

function asDictList(val: unknown): RawDict[] {
  return Array.isArray(val) ? val.map(asDict) : [];
}

export async function loadProblem(problemRef: string): Promise<ProblemConfig> {
  const pdir = resolveProblemDir(problemRef);
  const tsPath = path.join(pdir, "problem.ts");
  const jsonPath = path.join(pdir, "problem.json");

  let raw: RawDict;
  if (fs.existsSync(tsPath)) {
    const mod = (await import(pathToFileURL(tsPath).href)) as { default?: unknown };
    raw = asDict(mod.default ?? mod);
  } else {
    raw = asDict(JSON.parse(fs.readFileSync(jsonPath, "utf-8")));
  }

  const pSec = raw.problem ? asDict(raw.problem) : raw;
  const objSec = asDict(raw.objective);
  const evSec = asDict(raw.verifier ?? raw.evaluator);
  const polSec = asDict(raw.policy);
  const meAxesRaw = asDictList(asDict(raw.mapElites).axes);

  const problemName = String(pSec.name);
  const candidateFilename = String(pSec.candidateFilename);

  let solver: SolverRunnerConfig | undefined;
  const defaultBinaryName = `${problemName.replace(/[^a-zA-Z0-9_-]/g, "_")}_solver`;
  if (raw.solver && typeof raw.solver === "object" && !Array.isArray(raw.solver)) {
    const sSec = asDict(raw.solver);
    solver = {
      kind: (sSec.kind ?? "rust") as "rust",
      dataDir: path.resolve(pdir, String(sSec.dataDir ?? "data")),
      binaryName: String(sSec.binaryName ?? defaultBinaryName),
      reportedObjectiveField: sSec.reportedObjectiveField ? String(sSec.reportedObjectiveField) : undefined,
      reportedTolerance: Number(sSec.reportedTolerance ?? 0),
      extraArgs: Array.isArray(sSec.extraArgs) ? sSec.extraArgs.map(String) : [],
    };
  } else if (candidateFilename.endsWith(".rs")) {
    // 缺省无模板配置时，自动采用标准单文件 Rust 求解器运行器
    solver = {
      kind: "rust",
      dataDir: path.join(pdir, "data"),
      binaryName: defaultBinaryName,
      reportedTolerance: 0,
      extraArgs: [],
    };
  }

  let scorer: ScorerConfig | undefined;
  const defaultDataDir = solver?.dataDir ?? path.join(pdir, "data");
  if (typeof raw.scorer === "string" && raw.scorer.trim()) {
    scorer = {
      modulePath: path.resolve(pdir, raw.scorer.trim()),
      dataDir: defaultDataDir,
    };
  } else if (raw.scorer && typeof raw.scorer === "object" && !Array.isArray(raw.scorer)) {
    const scSec = asDict(raw.scorer);
    const modRel = scSec.module ?? scSec.modulePath ?? "score.ts";
    scorer = {
      modulePath: path.resolve(pdir, String(modRel)),
      dataDir: scSec.dataDir ? path.resolve(pdir, String(scSec.dataDir)) : defaultDataDir,
    };
  } else if (fs.existsSync(path.join(pdir, "score.ts"))) {
    scorer = {
      modulePath: path.join(pdir, "score.ts"),
      dataDir: defaultDataDir,
    };
  }

  const verifierCommand =
    Array.isArray(evSec.command) && evSec.command.length > 0 ? evSec.command.map(String) : undefined;

  if (!verifierCommand && (!solver || !scorer)) {
    throw new Error(
      `问题 '${problemName}' 必须提供 solver + scorer（如 score.ts）配置，或提供自定义 verifier.command。`,
    );
  }

  const baselineFile = pSec.baselineFile ? path.resolve(pdir, String(pSec.baselineFile)) : undefined;
  const syncTargetFile = pSec.syncTargetFile ? path.resolve(pdir, String(pSec.syncTargetFile)) : baselineFile;

  const tieBreakers: TieBreaker[] = asDictList(objSec.tieBreakers).map((tb) => ({
    metric: String(tb.metric),
    direction: (tb.direction ?? "minimize") as Direction,
  }));
  const displayMetrics: DisplayMetric[] = asDictList(objSec.displayMetrics).map((dm) => ({
    metric: String(dm.metric),
    label: String(dm.label ?? dm.metric),
    fmt: dm.fmt !== undefined ? String(dm.fmt) : ".2f",
  }));

  const mapElitesAxes: MapElitesAxis[] =
    meAxesRaw.length > 0
      ? meAxesRaw.map((ax) => {
          const thresholds = Array.isArray(ax.thresholds) ? ax.thresholds.map(Number) : [];
          const bucketNames = Array.isArray(ax.bucketNames) ? ax.bucketNames.map(String) : [];
          if (bucketNames.length !== thresholds.length + 1) {
            throw new Error(`MAP-Elites 轴 '${ax.metric}' 的 bucketNames 数量必须等于 thresholds + 1`);
          }
          return {
            metric: String(ax.metric),
            label: String(ax.label ?? ax.metric),
            thresholds,
            bucketNames,
          };
        })
      : DEFAULT_MAP_ELITES_AXES;

  const coachingRules: CoachingRule[] = asDictList(raw.coachingRules).map((cr) => ({
    metric: String(cr.metric),
    op: cr.op as CoachingRule["op"],
    threshold: cr.threshold !== undefined ? Number(cr.threshold) : undefined,
    relativeToGlobalMax: cr.relativeToGlobalMax !== undefined ? Number(cr.relativeToGlobalMax) : undefined,
    message: String(cr.message),
  }));

  const islands: IslandSpec[] = asDictList(raw.islands).map((isl, i) => ({
    idx: i,
    slug: String(isl.slug),
    title: String(isl.title),
    paradigm: String(isl.paradigm),
    mission: String(isl.mission),
    keyIdeas: Array.isArray(isl.keyIdeas) ? isl.keyIdeas.map(String) : [],
    bornAtGen: 0,
    mode: "explore",
  }));

  const rawSynth = asDictList(raw.synthesis);
  const synthesisVariants: SynthesisSpec[] =
    rawSynth.length > 0
      ? rawSynth.map((sv) => ({
          slug: String(sv.slug),
          title: String(sv.title),
          mission: String(sv.mission),
        }))
      : DEFAULT_SYNTHESIS_VARIANTS;

  const imeRaw = raw.ime ? asDict(raw.ime) : null;
  const imeCodeLen = imeRaw ? asDict(imeRaw.codeLength) : {};
  const ime: ImeProblemSpec | undefined = imeRaw
    ? {
        codeLength: {
          min: Number(imeCodeLen.min ?? 1),
          max: Number(imeCodeLen.max ?? 4),
          disjointByLength:
            imeCodeLen.disjointByLength !== undefined ? Boolean(imeCodeLen.disjointByLength) : undefined,
          notes: imeCodeLen.notes ? String(imeCodeLen.notes) : undefined,
        },
        alphabetSize: Number(imeRaw.alphabetSize ?? 26),
        corpusSize: imeRaw.corpusSize !== undefined ? Number(imeRaw.corpusSize) : undefined,
        decisionVariables: asDictList(imeRaw.decisionVariables).map((v) => ({
          kind: (v.kind ?? "custom") as ImeProblemSpec["decisionVariables"][number]["kind"],
          name: String(v.name ?? v.kind ?? "var"),
          description: String(v.description ?? ""),
          coupledWith: Array.isArray(v.coupledWith) ? v.coupledWith.map(String) : [],
        })),
        objectives: asDictList(imeRaw.objectives).map((o) => ({
          kind: (o.kind ?? "custom") as ImeProblemSpec["objectives"][number]["kind"],
          name: String(o.name ?? o.kind ?? "obj"),
          weight: o.weight !== undefined ? Number(o.weight) : undefined,
          weighted: o.weighted !== undefined ? Boolean(o.weighted) : undefined,
          description: String(o.description ?? ""),
        })),
        constraints: Array.isArray(imeRaw.constraints) ? imeRaw.constraints.map(String) : [],
      }
    : undefined;

  return {
    name: problemName,
    title: String(pSec.title ?? problemName),
    description: String(pSec.description ?? ""),
    problemDir: pdir,
    candidateFilename,
    baselineFile,
    syncTargetFile,
    contextFiles: Array.isArray(pSec.contextFiles)
      ? pSec.contextFiles.map((cf) => path.resolve(pdir, String(cf)))
      : [],
    immutablePaths: Array.isArray(pSec.immutablePaths) ? pSec.immutablePaths.map(String) : [],
    extraRules: Array.isArray(pSec.extraRules) ? pSec.extraRules.map(String) : [],
    objective: {
      metric: String(objSec.metric),
      direction: (objSec.direction ?? "minimize") as Direction,
      tieBreakers,
      displayMetrics,
      lowerBound: objSec.lowerBound !== undefined ? Number(objSec.lowerBound) : undefined,
      upperBound: objSec.upperBound !== undefined ? Number(objSec.upperBound) : undefined,
      throughputMetric: objSec.throughputMetric ? String(objSec.throughputMetric) : undefined,
    },
    ime,
    solver,
    scorer,
    verifier: {
      command: verifierCommand,
      selfTestCommand: evSec.selfTestCommand ? String(evSec.selfTestCommand) : undefined,
      stage1Budget: Number(evSec.stage1Budget ?? 10),
      stage1Seeds: String(evSec.stage1Seeds ?? "101,202"),
      stage1PruneRatio: Number(evSec.stage1PruneRatio ?? 1.35),
      stage1PruneAbsMargin: Number(evSec.stage1PruneAbsMargin ?? 30),
      fullBudget: Number(evSec.fullBudget ?? 60),
      fullSeeds: String(evSec.fullSeeds ?? "101,202,303,404"),
      selfTestBudget: Number(evSec.selfTestBudget ?? 10),
      maxEvalConcurrency: Number(evSec.maxEvalConcurrency ?? 5),
      artifactFilename: evSec.artifactFilename ? String(evSec.artifactFilename) : undefined,
      extraVars: Object.fromEntries(
        Object.entries(asDict(evSec.extraVars)).map(([k, v]) => [String(k), String(v)]),
      ),
    },
    policy: {
      forbiddenPatterns: Array.isArray(polSec.forbiddenPatterns) ? polSec.forbiddenPatterns.map(String) : [],
      commentPrefix: polSec.commentPrefix !== undefined ? String(polSec.commentPrefix) : "//",
      requiredMarkers: Array.isArray(polSec.requiredMarkers) ? polSec.requiredMarkers.map(String) : [],
      codeLineSoftLimit:
        polSec.codeLineSoftLimit !== undefined ? Number(polSec.codeLineSoftLimit) : undefined,
      codeLineHardLimit:
        polSec.codeLineHardLimit !== undefined ? Number(polSec.codeLineHardLimit) : undefined,
    },
    mapElitesAxes,
    coachingRules,
    islands,
    synthesisVariants,
  };
}

export async function listProblems(): Promise<ProblemConfig[]> {
  if (!fs.existsSync(PROBLEMS_DIR)) return [];
  const entries = fs
    .readdirSync(PROBLEMS_DIR, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name));
  const out: ProblemConfig[] = [];
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const pdir = path.join(PROBLEMS_DIR, ent.name);
    if (fs.existsSync(path.join(pdir, "problem.json")) || fs.existsSync(path.join(pdir, "problem.ts"))) {
      out.push(await loadProblem(pdir));
    }
  }
  return out;
}

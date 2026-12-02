/** 极简问题加载器（支持 problem.json / problem.ts）与客观合规策略检查 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type {
  Direction,
  DisplayMetric,
  ImeProblemSpec,
  IslandSpec,
  ProblemConfig,
  ScorerConfig,
  SolverRunnerConfig,
  SynthesisSpec,
  TieBreaker,
} from "./types.ts";
import { PROBLEMS_DIR, ROOT_DIR } from "./utils.ts";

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
      "专门对抗代码膨胀与算子堆砌！审视所有供体，只保留经实测具有显著净收益的核心机制，彻底删除低效或重叠代码，重铸为极致简洁、高缓存命中、低方差的标杆实现。",
  },
];

export function isObjectiveBetter(direction: Direction, a: number, b: number): boolean {
  return direction === "minimize" ? a < b : a > b;
}

export function orientMetric(direction: Direction, val: number): number {
  return direction === "minimize" ? val : -val;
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

export function renderSelfTestCommand(
  problem: ProblemConfig,
  candidatePath: string,
  selfTestBudgetLevel: number | string,
  seedsOverride?: string,
  initSolutionPath?: string,
): string {
  const seeds = seedsOverride ?? problem.verifier.selfTestSeeds;
  const cliEntry = path.join(ROOT_DIR, "src", "cli.ts");
  const initPart = initSolutionPath ? ` --init ${initSolutionPath}` : "";
  return `bun ${cliEntry} verify ${problem.name} --algorithm ${candidatePath} --time-budget=${selfTestBudgetLevel} --seeds ${seeds} --threads 1${initPart}`;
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

  if (!solver || !scorer) {
    throw new Error(`问题 '${problemName}' 必须提供 solver 与 scorer（如 score.ts）配置。`);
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
      selfTestSeeds: String(evSec.selfTestSeeds ?? evSec.stage1Seeds ?? "101,202"),
      fullBudget: Number(evSec.fullBudget ?? 60),
      fullSeeds: String(evSec.fullSeeds ?? "101,202,303,404"),
      selfTestBudget: Number(evSec.selfTestBudget ?? 10),
      maxEvalConcurrency: Number(evSec.maxEvalConcurrency ?? 5),
      artifactFilename: evSec.artifactFilename ? String(evSec.artifactFilename) : undefined,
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

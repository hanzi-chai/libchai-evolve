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
  SynthesisSpec,
  TieBreaker,
} from "./types.ts";
import { PROBLEMS_DIR, ROOT_DIR, renderTemplate } from "./utils.ts";

/** 方案无关的默认 MAP-Elites 行为轴（代码紧凑度 × 跨种子稳定性） */
export const DEFAULT_MAP_ELITES_AXES: MapElitesAxis[] = [
  {
    metric: "code_lines",
    label: "代码紧凑度",
    thresholds: [900, 1600, 2400],
    bucketNames: ["c0_compact(<900)", "c1_clean(900-1600)", "c2_medium(1600-2400)", "c3_heavy(>2400)"],
  },
  {
    metric: "seed_spread",
    label: "跨种子稳定性",
    thresholds: [2.5, 5.5],
    bucketNames: ["v0_stable(<=2)", "v1_moderate(3-5)", "v2_noisy(>=6)"],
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
    for (const pat of problem.policy.forbiddenPatterns) {
      if (stripped.includes(pat)) {
        return `候选代码违反合规约束（包含禁止模式：${JSON.stringify(pat)}）`;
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
): string[] {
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
  const raw = problem.verifier.command;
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
): string {
  const vars: Record<string, string> = {
    problem_dir: problem.problemDir,
    root_dir: ROOT_DIR,
    candidate: candidatePath,
    self_test_budget: String(selfTestBudget),
    budget: String(selfTestBudget),
    seeds: seedsOverride ?? problem.verifier.stage1Seeds,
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

export async function loadProblem(problemRef: string): Promise<ProblemConfig> {
  const pdir = resolveProblemDir(problemRef);
  const tsPath = path.join(pdir, "problem.ts");
  const jsonPath = path.join(pdir, "problem.json");

  let raw: Record<string, any>;
  if (fs.existsSync(tsPath)) {
    const mod = await import(pathToFileURL(tsPath).href);
    raw = mod.default ?? mod;
  } else {
    raw = JSON.parse(fs.readFileSync(jsonPath, "utf-8"));
  }

  const pSec = raw.problem ?? raw;
  const objSec = raw.objective;
  const evSec = raw.verifier ?? raw.evaluator;
  const polSec = raw.policy ?? {};
  const meAxesRaw = raw.mapElites?.axes ?? [];

  const baselineFile = pSec.baselineFile ? path.resolve(pdir, String(pSec.baselineFile)) : undefined;
  const syncTargetFile = pSec.syncTargetFile
    ? path.resolve(pdir, String(pSec.syncTargetFile))
    : baselineFile;

  const tieBreakers: TieBreaker[] = (objSec.tieBreakers ?? []).map((tb: any) => ({
    metric: String(tb.metric),
    direction: (tb.direction ?? "minimize") as Direction,
  }));
  const displayMetrics: DisplayMetric[] = (objSec.displayMetrics ?? []).map((dm: any) => ({
    metric: String(dm.metric),
    label: String(dm.label ?? dm.metric),
    fmt: dm.fmt ?? ".2f",
  }));

  const mapElitesAxes: MapElitesAxis[] =
    meAxesRaw.length > 0
      ? meAxesRaw.map((ax: any) => {
          const thresholds = (ax.thresholds as number[]).map(Number);
          const bucketNames = (ax.bucketNames as string[]).map(String);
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

  const coachingRules: CoachingRule[] = (raw.coachingRules ?? []).map((cr: any) => ({
    metric: String(cr.metric),
    op: cr.op,
    threshold: cr.threshold !== undefined ? Number(cr.threshold) : undefined,
    relativeToGlobalMax:
      cr.relativeToGlobalMax !== undefined ? Number(cr.relativeToGlobalMax) : undefined,
    message: String(cr.message),
  }));

  const islands: IslandSpec[] = (raw.islands ?? []).map((isl: any, i: number) => ({
    idx: i,
    slug: String(isl.slug),
    title: String(isl.title),
    paradigm: String(isl.paradigm),
    mission: String(isl.mission),
    keyIdeas: (isl.keyIdeas ?? []).map(String),
    bornAtGen: 0,
    mode: "explore",
  }));

  const synthesisVariants: SynthesisSpec[] =
    Array.isArray(raw.synthesis) && raw.synthesis.length > 0
      ? raw.synthesis.map((sv: any) => ({
          slug: String(sv.slug),
          title: String(sv.title),
          mission: String(sv.mission),
        }))
      : DEFAULT_SYNTHESIS_VARIANTS;

  const ime: ImeProblemSpec | undefined = raw.ime
    ? {
        codeLength: {
          min: Number(raw.ime.codeLength?.min ?? 1),
          max: Number(raw.ime.codeLength?.max ?? 4),
          disjointByLength:
            raw.ime.codeLength?.disjointByLength !== undefined
              ? Boolean(raw.ime.codeLength.disjointByLength)
              : undefined,
          notes: raw.ime.codeLength?.notes ? String(raw.ime.codeLength.notes) : undefined,
        },
        alphabetSize: Number(raw.ime.alphabetSize ?? 26),
        corpusSize: raw.ime.corpusSize !== undefined ? Number(raw.ime.corpusSize) : undefined,
        decisionVariables: (raw.ime.decisionVariables ?? []).map((v: any) => ({
          kind: v.kind ?? "custom",
          name: String(v.name ?? v.kind ?? "var"),
          description: String(v.description ?? ""),
          coupledWith: Array.isArray(v.coupledWith) ? v.coupledWith.map(String) : [],
        })),
        objectives: (raw.ime.objectives ?? []).map((o: any) => ({
          kind: o.kind ?? "custom",
          name: String(o.name ?? o.kind ?? "obj"),
          weight: o.weight !== undefined ? Number(o.weight) : undefined,
          weighted: o.weighted !== undefined ? Boolean(o.weighted) : undefined,
          description: String(o.description ?? ""),
        })),
        constraints: Array.isArray(raw.ime.constraints) ? raw.ime.constraints.map(String) : [],
      }
    : undefined;

  return {
    name: String(pSec.name),
    title: String(pSec.title ?? pSec.name),
    description: String(pSec.description ?? ""),
    problemDir: pdir,
    candidateFilename: String(pSec.candidateFilename),
    baselineFile,
    syncTargetFile,
    contextFiles: (pSec.contextFiles ?? []).map((cf: string) => path.resolve(pdir, cf)),
    immutablePaths: (pSec.immutablePaths ?? []).map(String),
    extraRules: (pSec.extraRules ?? []).map(String),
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
    verifier: {
      command: (evSec.command as string[]).map(String),
      selfTestCommand: String(evSec.selfTestCommand),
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
        Object.entries(evSec.extraVars ?? {}).map(([k, v]) => [String(k), String(v)]),
      ),
    },
    policy: {
      forbiddenPatterns: (polSec.forbiddenPatterns ?? []).map(String),
      commentPrefix: polSec.commentPrefix !== undefined ? String(polSec.commentPrefix) : "//",
      requiredMarkers: (polSec.requiredMarkers ?? []).map(String),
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
  const entries = fs.readdirSync(PROBLEMS_DIR, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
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

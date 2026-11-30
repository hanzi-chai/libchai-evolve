/** Problem loader (`problem.json` or `problem.ts`), policy checks, and declarative coaching engine. */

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

export function isObjectiveBetter(
  direction: Direction,
  a: number,
  b: number,
): boolean {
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

export function getIslandSpecs(problem: ProblemConfig, numIslands?: number): IslandSpec[] {
  const n = numIslands ?? problem.islands.length;
  if (n <= 0) throw new Error("numIslands must be >= 1");
  if (problem.islands.length === 0) {
    throw new Error(`Problem '${problem.name}' defines no islands in its problem config`);
  }
  const out: IslandSpec[] = [];
  for (let i = 0; i < n; i++) {
    const base = problem.islands[i % problem.islands.length];
    if (i < problem.islands.length) {
      out.push({ ...base, idx: i });
    } else {
      const v = Math.floor(i / problem.islands.length) + 1;
      const suffix = base.title.includes(": ") ? base.title.split(": ").slice(1).join(": ") : base.title;
      out.push({
        idx: i,
        slug: `${base.slug}_v${v}`,
        title: `Island ${i}: ${suffix} (Variant ${v})`,
        paradigm: base.paradigm,
        mission: base.mission,
        keyIdeas: [...base.keyIdeas],
      });
    }
  }
  return out;
}

export function checkCandidatePolicy(problem: ProblemConfig, candidatePath: string): string | null {
  if (!fs.existsSync(candidatePath)) {
    return `Candidate file not found: ${candidatePath}`;
  }
  const text = fs.readFileSync(candidatePath, "utf-8");
  if (problem.policy.codeLineHardLimit && problem.policy.codeLineHardLimit > 0) {
    const lineCount = text ? text.split("\n").length : 0;
    if (lineCount > problem.policy.codeLineHardLimit) {
      return `候选代码超过行数硬上限（${lineCount} > ${problem.policy.codeLineHardLimit} 行），请精简并删除冗余算子后再提交`;
    }
  }
  for (const marker of problem.policy.requiredMarkers) {
    if (!text.includes(marker)) {
      return `Candidate missing required marker: ${JSON.stringify(marker)}`;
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
        return `Candidate violates policy (forbidden pattern: ${JSON.stringify(pat)})`;
      }
    }
  }
  return null;
}

export function renderEvalCommand(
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
    ...problem.evaluator.extraVars,
  };
  const raw = problem.evaluator.command;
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
): string {
  const vars: Record<string, string> = {
    problem_dir: problem.problemDir,
    root_dir: ROOT_DIR,
    candidate: candidatePath,
    self_test_budget: String(selfTestBudget),
    budget: String(selfTestBudget),
    seeds: problem.evaluator.stage1Seeds,
    ...problem.evaluator.extraVars,
  };
  return renderTemplate(problem.evaluator.selfTestCommand, vars);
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
    `Problem '${problemRef}' not found. Expected a directory containing problem.json or problem.ts under ${PROBLEMS_DIR}.`,
  );
}

/** Helper for typed TypeScript problem definitions (`export default defineProblem({...})`). */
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
  const evSec = raw.evaluator;
  const polSec = raw.policy ?? {};
  const meAxesRaw = raw.mapElites?.axes ?? [];

  const baselineRel: string = pSec.baselineFile;
  const syncRel: string = pSec.syncTargetFile ?? baselineRel;

  const tieBreakers: TieBreaker[] = (objSec.tieBreakers ?? []).map((tb: any) => ({
    metric: String(tb.metric),
    direction: (tb.direction ?? "minimize") as Direction,
  }));
  const displayMetrics: DisplayMetric[] = (objSec.displayMetrics ?? []).map((dm: any) => ({
    metric: String(dm.metric),
    label: String(dm.label ?? dm.metric),
    fmt: dm.fmt ?? ".2f",
  }));

  const mapElitesAxes: MapElitesAxis[] = meAxesRaw.map((ax: any) => {
    const thresholds = (ax.thresholds as number[]).map(Number);
    const bucketNames = (ax.bucketNames as string[]).map(String);
    if (bucketNames.length !== thresholds.length + 1) {
      throw new Error(
        `MAP-Elites axis '${ax.metric}': bucketNames must have thresholds.length + 1 items`,
      );
    }
    return {
      metric: String(ax.metric),
      label: String(ax.label ?? ax.metric),
      thresholds,
      bucketNames,
    };
  });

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
  }));

  const synthesisVariants: SynthesisSpec[] = (raw.synthesis ?? []).map((sv: any) => ({
    slug: String(sv.slug),
    title: String(sv.title),
    mission: String(sv.mission),
  }));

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
    baselineFile: path.resolve(pdir, baselineRel),
    syncTargetFile: path.resolve(pdir, syncRel),
    contextFiles: (pSec.contextFiles ?? []).map((cf: string) => path.resolve(pdir, cf)),
    immutablePaths: (pSec.immutablePaths ?? []).map(String),
    extraRules: (pSec.extraRules ?? []).map(String),
    migrationInterval: Math.max(1, Number(pSec.migrationInterval ?? raw.migrationInterval ?? 2)),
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
    evaluator: {
      command: (evSec.command as string[]).map(String),
      selfTestCommand: String(evSec.selfTestCommand),
      stage1Budget: Number(evSec.stage1Budget ?? 0),
      stage1Seeds: String(evSec.stage1Seeds ?? "101"),
      stage1PruneRatio: Number(evSec.stage1PruneRatio ?? 1.5),
      stage1PruneAbsMargin: Number(evSec.stage1PruneAbsMargin ?? 0),
      fullBudget: Number(evSec.fullBudget ?? 60),
      fullSeeds: String(evSec.fullSeeds ?? "101,202"),
      selfTestBudget: Number(evSec.selfTestBudget ?? 5),
      maxEvalConcurrency: Number(evSec.maxEvalConcurrency ?? 4),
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

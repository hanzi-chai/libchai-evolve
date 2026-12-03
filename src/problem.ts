/**
 * 极简问题加载器（零 problem.json）：
 * - 问题目录仅含 PROBLEM.md（自然语言定义）、score.ts（唯一机器契约）与 data/（只读数据）；
 * - 内置格式无关的通用结构距离（支持 TSV、JSON、YAML、向量等任意解格式，无对称性假设）；
 * - 实时追踪官方 score.ts 验算中位耗时，供调度与冒烟预算自标定。
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import zlib from "node:zlib";
import type { LoadedProblem, ProblemScorerModule, ScoreResult } from "./types.ts";
import { medianOf, sha256File } from "./utils.ts";

/** 列出全部合法注册的问题名（同时存在 PROBLEM.md 与 score.ts） */
export function listProblems(problemsRoot: string): string[] {
  if (!fs.existsSync(problemsRoot)) return [];
  const names: string[] = [];
  for (const ent of fs.readdirSync(problemsRoot, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const dir = path.join(problemsRoot, ent.name);
    if (fs.existsSync(path.join(dir, "PROBLEM.md")) && fs.existsSync(path.join(dir, "score.ts"))) {
      names.push(ent.name);
    }
  }
  return names.sort();
}

function extractTitle(markdown: string, fallback: string): string {
  for (const line of markdown.split(/\r?\n/)) {
    const m = line.trim().match(/^#\s+(.+)$/);
    if (m?.[1]) return m[1].trim();
  }
  return fallback;
}

/**
 * 归一化压缩距离（NCD）：对任意文本或二进制格式均成立的通用信息论距离 [0, 1]。
 * 作为单行紧凑 JSON / 二进制 / 浮点向量等非多行记录解文件的零假设回退距离。
 */
export function normalizedCompressionDistance(bufA: Buffer, bufB: Buffer): number {
  if (bufA.equals(bufB)) return 0;
  if (bufA.length === 0 && bufB.length === 0) return 0;
  const cA = zlib.deflateRawSync(bufA, { level: 1 }).length;
  const cB = zlib.deflateRawSync(bufB, { level: 1 }).length;
  const cAB = zlib.deflateRawSync(Buffer.concat([bufA, bufB]), { level: 1 }).length;
  const denom = Math.max(cA, cB, 1);
  return Math.max(0, Math.min(1, (cAB - Math.min(cA, cB)) / denom));
}

/**
 * 格式无关的通用结构距离（落于 [0, 1]，不假设 TSV 列数或置换对称群）：
 * - 内容哈希相同 -> 0；
 * - 若双方均为多行记录（如 TSV、多行 JSON、CSV、规则列表），计算多重集合行交并距离（精确且微秒级）；
 * - 若为单行紧凑文件或二进制文件，自动回退至信息论归一化压缩距离 NCD。
 */
export function genericStructuralDistance(pathA: string, pathB: string): number {
  if (pathA === pathB) return 0;
  if (sha256File(pathA) === sha256File(pathB)) return 0;
  const bufA = fs.readFileSync(pathA);
  const bufB = fs.readFileSync(pathB);

  // 粗判是否为二进制文件（含 NUL 字节）
  const isBinary = bufA.includes(0) || bufB.includes(0);
  if (!isBinary) {
    const linesA = bufA
      .toString("utf-8")
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    const linesB = bufB
      .toString("utf-8")
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (linesA.length >= 2 && linesB.length >= 2) {
      const counts = new Map<string, number>();
      for (const l of linesA) counts.set(l, (counts.get(l) ?? 0) + 1);
      let shared = 0;
      for (const l of linesB) {
        const c = counts.get(l) ?? 0;
        if (c > 0) {
          shared += 1;
          counts.set(l, c - 1);
        }
      }
      const denom = Math.max(linesA.length, linesB.length, 1);
      return Math.max(0, Math.min(1, 1 - shared / denom));
    }
  }
  return normalizedCompressionDistance(bufA, bufB);
}

/** 按问题名加载只读问题包（严格零 problem.json） */
export async function loadProblem(name: string, problemsRoot: string): Promise<LoadedProblem> {
  const problemDir = path.resolve(problemsRoot, name);
  const problemMdPath = path.join(problemDir, "PROBLEM.md");
  const scorerPath = path.join(problemDir, "score.ts");
  if (!fs.existsSync(problemMdPath)) {
    throw new Error(`问题 ${name} 缺少自然语言定义：${problemMdPath}`);
  }
  if (!fs.existsSync(scorerPath)) {
    throw new Error(`问题 ${name} 缺少官方评分模块：${scorerPath}`);
  }

  const problemMd = fs.readFileSync(problemMdPath, "utf-8");
  const title = extractTitle(problemMd, name);
  const dataDirCandidate = path.join(problemDir, "data");
  const dataDir = fs.existsSync(dataDirCandidate) ? dataDirCandidate : problemDir;

  const mod = (await import(pathToFileURL(scorerPath).href)) as Partial<ProblemScorerModule>;
  if (typeof mod.evaluateSolution !== "function") {
    throw new Error(`${scorerPath} 必须导出 evaluateSolution(solutionPath, data) 函数`);
  }
  const scorer: ProblemScorerModule = {
    objective: mod.objective,
    loadData: mod.loadData,
    evaluateSolution: mod.evaluateSolution,
    distance: mod.distance,
  };

  const data = scorer.loadData ? await scorer.loadData(dataDir) : undefined;
  const rawObj = scorer.objective;
  const objective = {
    name: rawObj?.name ?? "objective",
    direction: rawObj?.direction ?? ("minimize" as const),
    epsilon: Math.max(0, rawObj?.epsilon ?? 0),
    lowerBound: rawObj?.lowerBound,
    upperBound: rawObj?.upperBound,
  };

  const evalSamples: number[] = [];

  const loaded: LoadedProblem = {
    name,
    title,
    problemDir,
    problemMdPath,
    problemMd,
    scorerPath,
    dataDir,
    objective,
    scorer,
    data,
    measuredEvalSecs: 0.05,
    async evaluate(solutionPath: string): Promise<ScoreResult & { evalSecs: number }> {
      const t0 = performance.now();
      let res: ScoreResult;
      try {
        res = await scorer.evaluateSolution(solutionPath, data);
      } catch (err) {
        res = {
          valid: false,
          error: `官方评分器异常：${err instanceof Error ? err.message : String(err)}`,
        };
      }
      const evalSecs = (performance.now() - t0) / 1000;
      if (res.valid) {
        evalSamples.push(evalSecs);
        if (evalSamples.length > 32) evalSamples.shift();
        loaded.measuredEvalSecs = medianOf(evalSamples);
      }
      return { ...res, evalSecs };
    },
    async distance(pathA: string, pathB: string): Promise<number> {
      if (scorer.distance) {
        const d = await scorer.distance(pathA, pathB, data);
        if (Number.isFinite(d) && d >= 0) return d;
      }
      return genericStructuralDistance(pathA, pathB);
    },
  };

  return loaded;
}

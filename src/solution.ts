/** 统一读入 JSON 解，并将解值交给独立评分器。 */

import fs from "node:fs";
import type { ProblemConfig, Solution, SolutionScoreResult } from "./types.ts";

export const SOLUTION_FILENAME = "solution.json";

export function parseSolution(text: string): Solution {
  return JSON.parse(text, (_key, value: Solution) => {
    if (typeof value === "number" && !Number.isFinite(value)) {
      throw new Error("JSON 解中的数值必须有限");
    }
    return value;
  }) as Solution;
}

export async function scoreSolutionFile(
  problem: ProblemConfig,
  filePath: string,
): Promise<SolutionScoreResult> {
  let solution: Solution;
  try {
    solution = parseSolution(fs.readFileSync(filePath, "utf8"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { valid: false, error: `无法读取 JSON 解 ${filePath}：${message}` };
  }
  const result = await problem.evaluate(solution);
  if (!result.valid) return result;
  const vector = result.objectives;
  if (
    !vector ||
    typeof vector !== "object" ||
    Array.isArray(vector) ||
    !Object.keys(vector).length ||
    Object.entries(vector).some(([k, v]) => !k || !Number.isFinite(v))
  ) {
    return { valid: false, error: "评分器须返回含至少一个有限数值的 objectives 对象" };
  }
  const keys = problem.targets.length ? problem.targets.map((t) => t.metric) : Object.keys(vector).sort();
  if (keys.some((k) => !Object.hasOwn(vector, k)))
    return {
      valid: false,
      error: `评分器缺少指定目标：${keys.filter((k) => !Object.hasOwn(vector, k)).join(", ")}`,
    };
  const previous = dimensions.get(problem);
  if (previous && (previous.length !== keys.length || previous.some((k, i) => k !== keys[i]))) {
    return { valid: false, error: "同一问题的目标维度发生变化" };
  }
  dimensions.set(problem, keys);
  return {
    valid: true,
    objectives: Object.fromEntries(keys.map((k) => [k, vector[k]])),
    metrics: result.metrics,
  };
}

const dimensions = new WeakMap<ProblemConfig, string[]>();

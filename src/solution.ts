/** 统一读入 JSON 解，并将解值交给独立评分器。 */

import fs from "node:fs";
import path from "node:path";
import type { ProblemConfig, Solution, SolutionScoreResult } from "./types.ts";

export const SOLUTION_FILENAME = "solution.json";

/** 旧版 JSON 冠军仍可用于报告与历史解导入。 */
export function existingSolutionPath(dir: string): string {
  const current = path.join(dir, SOLUTION_FILENAME);
  const legacy = path.join(dir, "best_solution.json");
  return !fs.existsSync(current) && fs.existsSync(legacy) ? legacy : current;
}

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
  if (result.valid && !Number.isFinite(result.objective)) {
    return { valid: false, error: "问题评分器未返回有效的数值目标 objective。" };
  }
  return result;
}

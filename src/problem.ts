/** 从说明和独立评分器加载问题。 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { EvaluateSolution, ProblemConfig } from "./types.ts";
import { PACKAGE_DIR, PROBLEMS_DIR } from "./utils.ts";

const THREAD_PATTERNS = ["std::thread", "thread::spawn", "thread::scope"];
export const SELF_TEST_SEEDS = "101,202";

export function checkCandidatePolicy(
  candidatePath: string,
  hardLimit = 3500,
  opts?: { allowMultithread?: boolean },
): string | null {
  if (!fs.existsSync(candidatePath)) return `找不到候选文件：${candidatePath}`;
  const lines = fs.readFileSync(candidatePath, "utf8").split("\n");
  if (hardLimit > 0 && lines.length > hardLimit) {
    return `候选代码超过行数硬上限（${lines.length} > ${hardLimit} 行），请精简重构后再提交`;
  }
  if (!opts?.allowMultithread) {
    const code = lines.map((line) => line.replace(/\/\/.*$/, "")).join("\n");
    const marker = THREAD_PATTERNS.find((pattern) => code.includes(pattern));
    if (marker) return `候选代码违反单核策略（包含 ${marker}）`;
  }
  return null;
}

export function renderSelfTestCommand(
  problem: ProblemConfig,
  candidatePath: string,
  budgetLevel: number | string,
  seeds = SELF_TEST_SEEDS,
  initSolutionPath?: string,
): string {
  const args = [
    "bun",
    path.join(PACKAGE_DIR, "src", "cli.ts"),
    "verify",
    problem.problemDir,
    "--algorithm",
    candidatePath,
    `--time-budget=${budgetLevel}`,
    "--seeds",
    seeds,
    "--threads",
    "1",
  ];
  if (initSolutionPath) args.push("--init", initSolutionPath);
  return args.map((arg) => `'${arg.replaceAll("'", "'\\''")}'`).join(" ");
}

function isProblemDir(dir: string): boolean {
  if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return false;
  return ["PROBLEM.md", "score.ts"].every((file) =>
    fs.statSync(path.join(dir, file), { throwIfNoEntry: false })?.isFile(),
  );
}

export async function loadProblem(problemRef: string): Promise<ProblemConfig> {
  const directories = [path.resolve(problemRef)];
  if (path.basename(problemRef) === problemRef) directories.push(path.join(PROBLEMS_DIR, problemRef));
  const dir = directories.find(isProblemDir);
  if (!dir) throw new Error(`未找到问题 '${problemRef}'。问题目录须包含 PROBLEM.md 和 score.ts。`);

  const descriptionPath = path.join(dir, "PROBLEM.md");
  const scorerPath = path.join(dir, "score.ts");
  const { default: evaluate } = (await import(pathToFileURL(scorerPath).href)) as {
    default?: EvaluateSolution;
  };
  if (typeof evaluate !== "function") {
    throw new Error(`评分模块 ${scorerPath} 必须默认导出 evaluate(solution)。`);
  }

  const name = path.basename(dir);
  const title =
    fs
      .readFileSync(descriptionPath, "utf8")
      .match(/^#\s+([^\r\n]+)/m)?.[1]
      .trim() || name;
  return {
    name,
    title,
    problemDir: dir,
    descriptionPath,
    scorerPath,
    dataDir: path.join(dir, "data"),
    candidateFilename: "solver.rs",
    evaluate,
    objective: {
      metric: "mean_objective",
      tieBreakers: ["worst_objective", "best_objective", "code_lines"],
      displayMetrics: [
        { metric: "mean_objective", label: "平均目标值", fmt: "g" },
        { metric: "best_objective", label: "最优", fmt: "g" },
        { metric: "worst_objective", label: "最差", fmt: "g" },
        { metric: "seed_spread", label: "极差", fmt: "g" },
        { metric: "moves_per_sec", label: "吞吐(步/秒)", fmt: ",.0f" },
      ],
    },
  };
}

export async function listProblems(): Promise<ProblemConfig[]> {
  if (!fs.existsSync(PROBLEMS_DIR)) return [];
  const dirs = fs
    .readdirSync(PROBLEMS_DIR)
    .sort()
    .map((entry) => path.join(PROBLEMS_DIR, entry));
  return Promise.all(dirs.filter(isProblemDir).map(loadProblem));
}

/**
 * 面向演化 Agent 的实时倒计时工具（run_dir/tools/check_time.ts）：
 * - 每次派发 Agent 任务前，框架将本任务起止时间与整场预算原子写入 `run_dir/.clock/<taskId>.json`；
 * - Agent 在编码、自测、调优过程中可随时执行 `bun "<run_dir>/tools/check_time.ts" <taskId>`，
 *   毫秒级获取精确的实时剩余时间、阶段收尾提示以及最新全局解池战况，彻底避免“盲跑超时被强杀”。
 */

import fs from "node:fs";
import path from "node:path";
import { ensureDir, writeJsonAtomic } from "./utils.ts";

export interface TaskClockRecord {
  taskId: string;
  phaseLabel: string;
  taskStartedAtMs: number;
  taskDeadlineAtMs?: number;
  taskBudgetSecs?: number;
  runStartedAtMs?: number;
  runDeadlineAtMs?: number;
  sprintReserveSecs?: number;
  goal: "algorithm" | "solution";
}

const CHECK_TIME_SCRIPT = `#!/usr/bin/env bun
/**
 * 实时任务与全局倒计时查询工具（由 libchai-evolve 自动生成，只读）。
 * 用法: bun check_time.ts [task_id]
 */
import fs from "node:fs";
import path from "node:path";

function fmt(secs: number): string {
  const s = Math.max(0, Math.round(secs));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return \`\${h}h\${String(m).padStart(2, "0")}m\${String(r).padStart(2, "0")}s\`;
  if (m > 0) return \`\${m}m\${String(r).padStart(2, "0")}s\`;
  return \`\${r}s\`;
}

function readJson(p: string): Record<string, unknown> | null {
  try {
    if (!fs.existsSync(p)) return null;
    return JSON.parse(fs.readFileSync(p, "utf-8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

const scriptDir = path.dirname(path.resolve(process.argv[1] || "."));
const runDir = path.dirname(scriptDir);
const clockDir = path.join(runDir, ".clock");
const taskArg = process.argv[2]?.trim();
const clockPath = taskArg
  ? path.join(clockDir, \`\${taskArg.replace(/[^a-zA-Z0-9_.-]/g, "_")}.json\`)
  : path.join(clockDir, "latest.json");

const rec = readJson(clockPath) ?? readJson(path.join(clockDir, "latest.json"));
if (!rec) {
  console.log("[实时倒计时] 尚未找到任务计时文件（可正常继续执行）。");
  process.exit(0);
}

const now = Date.now();
const taskId = String(rec.taskId ?? taskArg ?? "current");
const phaseLabel = String(rec.phaseLabel ?? "");
const taskStart = Number(rec.taskStartedAtMs ?? now);
const taskElapsed = Math.max(0, (now - taskStart) / 1000);
const taskDeadline = typeof rec.taskDeadlineAtMs === "number" ? rec.taskDeadlineAtMs : undefined;
const taskBudget = typeof rec.taskBudgetSecs === "number" ? rec.taskBudgetSecs : undefined;

const lines: string[] = [\`[实时倒计时 | task=\${taskId}\${phaseLabel ? \` (\${phaseLabel})\` : ""}]\`];

if (taskDeadline !== undefined) {
  const rem = (taskDeadline - now) / 1000;
  const total = taskBudget ?? Math.max(1, (taskDeadline - taskStart) / 1000);
  const pct = Math.min(100, Math.max(0, (taskElapsed / total) * 100));
  const emergencySecs = Math.min(120, Math.max(60, Math.round(total * 0.22)));
  const wrapSecs = Math.min(210, Math.max(emergencySecs + 45, Math.round(total * 0.35)));
  lines.push(\`- 本任务剩余: \${fmt(rem)} / 配额 \${fmt(total)}（已用 \${pct.toFixed(1)}%）\`);
  if (rem <= 0) {
    lines.push("- 节奏: 🚨 已到上限 — 立刻停止一切操作并提交最终 JSON！");
  } else if (pct >= 80 || rem <= emergencySecs) {
    lines.push("- 节奏: 🚨 紧急收尾 — 停止新改动与自测，确认当前最佳版本已落盘并立刻提交 JSON！");
  } else if (pct >= 65 || rem <= wrapSecs) {
    lines.push("- 节奏: ⚠️ 收尾验证 — 不再重构，跑完收尾检查后提交 JSON。");
  } else {
    lines.push("- 节奏: 充裕推进期。");
  }
} else {
  lines.push(\`- 本任务已耗时: \${fmt(taskElapsed)}（无硬性单任务截断上限）\`);
}

if (typeof rec.runStartedAtMs === "number" && typeof rec.runDeadlineAtMs === "number") {
  const runTotal = Math.max(1, (rec.runDeadlineAtMs - rec.runStartedAtMs) / 1000);
  const runElapsed = Math.max(0, (now - rec.runStartedAtMs) / 1000);
  const runRem = Math.max(0, (rec.runDeadlineAtMs - now) / 1000);
  const runPct = Math.min(100, (runElapsed / runTotal) * 100);
  const sprintRes = typeof rec.sprintReserveSecs === "number" ? rec.sprintReserveSecs : 0;
  const toSprint = Math.max(0, runRem - sprintRes);
  lines.push(
    \`- 整场运行剩余: \${fmt(runRem)} / 总预算 \${fmt(runTotal)}（已用 \${runPct.toFixed(1)}%\${sprintRes > 0 ? \`，距全核冲刺期还剩 \${fmt(toSprint)}\` : ""}）\`,
  );
}

const pool = readJson(path.join(runDir, "solutions", "pool.json"));
if (pool && typeof pool.bestObjective === "number") {
  const sols = Array.isArray(pool.solutions) ? pool.solutions.length : 0;
  const cap = Number(pool.poolSize ?? sols);
  const evals = Number(pool.totalEvaluated ?? 0);
  lines.push(\`- 实时全局解池: 当前最优=\${pool.bestObjective} | 在池 \${sols}/\${cap} | 累计官方验算 \${evals} 次\`);
}

console.log(lines.join("\\n"));
`;

/** 在 runDir/tools/check_time.ts 落盘实时倒计时查询脚本 */
export function installCheckTimeTool(runDir: string): string {
  const toolsDir = path.join(path.resolve(runDir), "tools");
  ensureDir(toolsDir);
  const toolPath = path.join(toolsDir, "check_time.ts");
  fs.writeFileSync(toolPath, CHECK_TIME_SCRIPT, "utf-8");
  return toolPath;
}

/** 写入单个 Agent 任务的实时计时元数据，供 check_time.ts 随时查询 */
export function writeTaskClock(runDir: string, rec: TaskClockRecord): string {
  const clockDir = path.join(path.resolve(runDir), ".clock");
  ensureDir(clockDir);
  const safeId = rec.taskId.replace(/[^a-zA-Z0-9_.-]/g, "_");
  const filePath = path.join(clockDir, `${safeId}.json`);
  writeJsonAtomic(filePath, rec);
  writeJsonAtomic(path.join(clockDir, "latest.json"), rec);
  return filePath;
}

/** 生成给 Agent 提示词使用的实时查表命令 */
export function formatCheckTimeCommand(runDir: string, taskId: string): string {
  const toolPath = path.join(path.resolve(runDir), "tools", "check_time.ts");
  return `bun "${toolPath}" ${taskId}`;
}

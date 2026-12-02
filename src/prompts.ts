/**
 * 方案无关的精简高信噪比中文提示词构建器（v3.1）：
 * - 原则：只把「硬边界、关键事实、文件入口与自由探索空间」交给高智商 Agent，
 *   避免冗长说教、截断重复内联与机械流程微管理，降低无效 token 消耗与超时风险。
 * 1. Scout（阶段 0A：自主问题侦察、insights.md、tools/diagnose.ts、初始岛屿）
 * 2. Bootstrap（阶段 0B：无基线时从零写出干净初始求解器）
 * 3. Island Worker（岛屿演化：探索 / 深化 / 迁移 / 精简 / 换血 / 破壁 / 精修）
 * 4. Meta-Director（每代元反思：优先更新 insights.md 与下代岛屿决策，工具升级按需可选）
 * 5. Grand Synthesis（最终跨岛融合与精简重铸）
 */

import fs from "node:fs";
import path from "node:path";
import type { GenerationProgressEval, IslandDB } from "./archive.ts";
import { renderSelfTestCommand } from "./problem.ts";
import type { Individual, IslandSpec, SynthesisSpec } from "./types.ts";
import { formatBudgetLevel, formatDurationSecs, secsToNearestBudgetLevel } from "./utils.ts";

/** solution 模式传给提示词的实时全局解池与多核工厂上下文 */
export interface SolutionLiveContext {
  poolSummary: string;
  bestSolutionPath?: string;
  bestObjective?: number | null;
  bestSolutionDiag?: string;
  foundryStats?: string;
  remainingWallSecs?: number;
  totalWallSecs?: number;
  cores?: number;
}

export const SCOUT_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    insights_summary: { type: "string", description: "问题核心结构与瓶颈的精炼中文总结" },
    diagnose_tool_created: { type: "boolean", description: "是否已创建并验证 tools/diagnose.ts" },
    islands: {
      type: "array",
      minItems: 2,
      items: {
        type: "object",
        properties: {
          slug: { type: "string", description: "简短英文标识（字母/数字/下划线）" },
          title: { type: "string", description: "中文岛屿名称" },
          paradigm: { type: "string", description: "核心算法范式简述" },
          mission: { type: "string", description: "核心探索方向（1-2 句中文）" },
          key_ideas: { type: "array", items: { type: "string" }, description: "2-4 条核心要点（中文）" },
        },
        required: ["slug", "title", "paradigm", "mission", "key_ideas"],
        additionalProperties: false,
      },
    },
    hypotheses_backlog: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          title: { type: "string" },
          rationale: { type: "string" },
          priority: { type: "string", enum: ["high", "medium", "low"] },
        },
        required: ["id", "title", "rationale", "priority"],
        additionalProperties: false,
      },
    },
  },
  required: ["insights_summary", "diagnose_tool_created", "islands", "hypotheses_backlog"],
  additionalProperties: false,
};

export const AGENT_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    candidate_path: { type: "string", description: "候选文件路径" },
    algorithm_name: { type: "string", description: "简短中文算法名（4-14 字）" },
    hypothesis: { type: "string", description: "本轮核心假设（1-2 句中文）" },
    key_mechanisms: {
      type: "array",
      items: { type: "string" },
      description: "2-5 条具体机制或消融删减（中文）",
    },
    self_test_metric: { type: "number", description: "自测观测主指标均值" },
    parent_self_test_metric: {
      type: "number",
      description: "可选，同预算父代自测均值（未测填 -1）",
    },
    notes: { type: "string", description: "关键观察或下代建议（中文）" },
  },
  required: ["candidate_path", "algorithm_name", "hypothesis", "key_mechanisms", "self_test_metric"],
  additionalProperties: false,
};

export const META_DIRECTOR_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    insights_updated: { type: "boolean", description: "是否已更新 knowledge/insights.md" },
    diagnose_tool_updated: { type: "boolean", description: "是否更新了 tools/diagnose.ts" },
    shared_kernel_updated: { type: "boolean", description: "是否更新了 shared/ 共享参考" },
    novelty_assessment: { type: "string", enum: ["high", "medium", "low"] },
    novelty_score: { type: "number", description: "0.0 ~ 1.0 新颖度评分" },
    recommended_decision: {
      type: "string",
      enum: ["continue", "refresh", "stop_to_synthesis"],
    },
    decision_rationale: { type: "string", description: "元决策依据（1-3 句中文）" },
    next_islands: {
      type: "array",
      minItems: 2,
      items: {
        type: "object",
        properties: {
          idx: { type: "integer", description: "岛屿槽位编号（0..N-1）" },
          action: {
            type: "string",
            enum: ["keep_deepen", "assign_simplify", "replace_with_new", "assign_refine", "assign_breaker"],
          },
          slug: { type: "string", description: "可选；沿用旧岛可省略" },
          title: { type: "string", description: "可选；沿用旧岛可省略" },
          paradigm: { type: "string", description: "可选；沿用旧岛可省略" },
          mission: { type: "string", description: "可选；建议写明本代聚焦目标（1-2 句）" },
          key_ideas: { type: "array", items: { type: "string" }, description: "可选；省略则沿用旧要点" },
          retire_reason: { type: "string", description: "action=replace_with_new 时填写淘汰原因" },
        },
        required: ["idx", "action"],
        additionalProperties: false,
      },
    },
    hypotheses_backlog: {
      type: "array",
      description: "可选；仅需变更假说队列时填写，省略则保留现有队列",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          title: { type: "string" },
          rationale: { type: "string" },
          priority: { type: "string", enum: ["high", "medium", "low"] },
          status: { type: "string", enum: ["pending", "active", "validated", "falsified"] },
          notes: { type: "string" },
        },
        required: ["id", "title", "rationale", "priority", "status"],
        additionalProperties: false,
      },
    },
  },
  required: [
    "insights_updated",
    "diagnose_tool_updated",
    "shared_kernel_updated",
    "novelty_assessment",
    "novelty_score",
    "recommended_decision",
    "decision_rationale",
    "next_islands",
  ],
  additionalProperties: false,
};

function listSharedFiles(sharedDir: string): string[] {
  if (!fs.existsSync(sharedDir)) return [];
  return fs
    .readdirSync(sharedDir, { withFileTypes: true })
    .filter((d) => d.isFile())
    .map((d) => path.join(sharedDir, d.name))
    .sort();
}

function formatFinishInstruction(
  resultFile: string,
  schema: Record<string, unknown>,
  inlineJsonRequired: boolean,
): string {
  if (!inlineJsonRequired) {
    return `## 交付与防超时检查点
完成后按给定 JSON Schema 返回结果。若接近时间上限或在做额外打磨前，建议先将相同 JSON 写入 \`${resultFile}\` 作为防超时检查点（已落盘的有效 JSON 在超时时会被自动保留）。`;
  }
  return `## 最终输出契约（必填）
完成任务后，将符合下列 Schema 的 JSON 写入 \`${resultFile}\`，并在回复末尾附上单个 \`\`\`json ... \`\`\` 代码块：
\`\`\`json
${JSON.stringify(schema, null, 2)}
\`\`\``;
}

/** 生成简洁的实时倒计时工具指引 */
function formatLiveClockSection(checkTimeCmd?: string, stageBudgetSecs?: number): string {
  if (!checkTimeCmd && !stageBudgetSecs) return "";
  const parts: string[] = [];
  if (stageBudgetSecs) {
    parts.push(`本阶段上限约 **${formatDurationSecs(stageBudgetSecs)}**（请预留收尾时间提交结果）。`);
  }
  if (checkTimeCmd) {
    parts.push(`随时可用 \`${checkTimeCmd}\` 查看实时剩余时间与最新全局最优解。`);
  }
  return `\n## 节奏与倒计时\n- ${parts.join(" ")}\n`;
}

/** 阶段 0A：Scout Agent（自主问题侦察、自建诊断工具、初始化动态岛屿） */
export function buildScoutPrompt(opts: {
  db: IslandDB;
  resultFile: string;
  inlineJsonRequired: boolean;
  stageBudgetSecs?: number;
  checkTimeCmd?: string;
  retryHint?: string;
}): string {
  const { db, resultFile, stageBudgetSecs, checkTimeCmd, retryHint } = opts;
  const problem = db.problem;
  const isSolutionGoal = db.config.goal === "solution";
  const contextMd = problem.contextFiles.map((f) => `- \`${f}\``).join("\n") || "-（无）";
  const immutableMd = problem.immutablePaths.map((p) => `\`${p}\``).join("、") || "（问题定义与验证器）";

  const goalLine = isSolutionGoal
    ? `\n- **终极目标（\`goal=solution\`）**：总资源 **${db.config.cores} 核 × ${db.config.wallBudgetSecs ? formatDurationSecs(db.config.wallBudgetSecs) : "限定墙钟"}**，前台多岛演化求解器、后台多核工厂在精英解池上冷/热启动混跑，追求经官方验算的极致单点最优解。规划的 **${db.config.numIslands} 个岛** 应兼顾冷启动新盆地发现与 \`--init\` 深水精修/跨盆地重组。`
    : "";
  const retrySection = retryHint
    ? `\n## ⚠️ 上轮补齐重试\n- 缺失项：${retryHint}\n- 请直接复用已落盘的产物（若 \`${db.diagnoseToolPath}\` 已存在且可用则无需重写），优先补齐缺失文件并立刻写入最终 JSON \`${resultFile}\`。\n`
    : "";
  const importedMd = db.formatImportedAlgorithmsForPrompt(6);
  const importedPoolHint =
    isSolutionGoal && fs.existsSync(path.join(db.runDir, "solutions", "pool.json"))
      ? `\n- 已验算导入的历史精英解目录：\`${path.join(db.runDir, "solutions", "active_pool")}\`（可直接用新建的 \`tools/diagnose.ts\` 解剖其中最优解的残余瓶颈）。`
      : "";
  const importedSection = importedMd
    ? `\n## 历史运行可借鉴产物（只读参考，本轮仍从零构建独立洞察与诊断）\n- 以下精英解法已通过官方客观验算导入本运行目录（可直接读取分析其结构与瓶颈，或设计超越它们的正交新范式）：${importedPoolHint}\n${importedMd}\n`
    : "";

  return `阶段 0A：问题侦察与研究蓝图 — ${problem.title}

你是组合优化研究员（Scout）。本阶段**只需侦察数据结构并规划研究蓝图，不需要编写完整求解器**（求解器由后续阶段构建）。${goalLine}
${formatLiveClockSection(checkTimeCmd, stageBudgetSecs)}${retrySection}${importedSection}
## 入口文件
${contextMd}
- 数据目录（只读）：\`${problem.problemDir}\`
- 临时分析脚本目录：\`${path.join(db.runDir, "scratch")}\`

## 交付物
1. **活体研究笔记 \`${db.insightsPath}\`**（中文）：记录定量数据结构事实（规模、值域、耦合特征、不可避免下界、评估复杂度与高效内存表示思路）。
2. **只读诊断脚本 \`${db.diagnoseToolPath}\`**（零外部依赖 Bun TypeScript）：执行 \`bun ${db.diagnoseToolPath} <解文件路径>\` 时，向 stdout 输出 **≤ 40 行**的高密度中文结构诊断（残余误差剖析、热点变量/子结构等），确保试跑无错。
3. **${db.config.numIslands} 个正交初始岛屿 + \`hypotheses_backlog\`**：在底层表示、邻域尺度与**逃逸机理**上真正正交——须同时覆盖「随机概率上坡/退火类」「确定性禁忌或大邻域破坏重建类」「多解重组或结构分解类」等不同族，切忌全部岛屿都落入同一种确定性下降范式；每个岛同步兼顾算法上限、单步评估效率与代码简洁性（勿单设脱离策略的“纯性能优化岛”）。

## 硬边界
- 严禁修改问题目录（${immutableMd}）；仅在 \`${db.runDir}\` 内读写；文档与注释优先中文。

${formatFinishInstruction(resultFile, SCOUT_OUTPUT_SCHEMA, opts.inlineJsonRequired)}
`;
}

/** 阶段 0B：Bootstrap Agent（无基线时从零写出干净可验证的初始求解器） */
export function buildBootstrapPrompt(opts: {
  db: IslandDB;
  candidatePath: string;
  resultFile: string;
  inlineJsonRequired: boolean;
  stageBudgetSecs?: number;
  checkTimeCmd?: string;
  retryHint?: string;
}): string {
  const { db, candidatePath, resultFile, stageBudgetSecs, checkTimeCmd, retryHint } = opts;
  const problem = db.problem;
  const isSolutionGoal = db.config.goal === "solution";
  const contextMd = problem.contextFiles.map((f) => `- \`${f}\``).join("\n");
  const extraRulesMd = problem.extraRules.map((r) => `- ${r}`).join("\n");
  const quickLevel = -3; // R-3 = 7.5s
  const firstSeed = problem.verifier.selfTestSeeds.split(",")[0];
  const selfTestCmd = renderSelfTestCommand(problem, candidatePath, quickLevel, firstSeed);

  const warmReq = isSolutionGoal
    ? `\n- **热启动协议（必填）**：支持可选 \`--init <解文件>\` 加载初始解精修（输出不差于初始解）；可选支持 \`--init-mate <文件>\` / \`--init-dir <目录>\`。本基线通过后将立即启动后台 ${db.config.cores} 核解池工厂。`
    : "";
  const retrySection = retryHint
    ? `\n## ⚠️ 上轮失败重试（请直接最小修复，勿整份重写）\n- 失败原因：${retryHint}\n- 若 \`${candidatePath}\` 已存在，请直接定位并修补该缺陷，跑通自测后立刻提交 JSON。\n`
    : "";

  return `阶段 0B：零基线冷启动求解器 — ${problem.title}

基于问题定义和 Scout 洞察，**快速**构建一个**干净紧凑（建议 250~550 行）、零编译警告、100% 通过官方验证**的初始基线求解器（本阶段只需一次稳妥过关以尽快进入多岛演化，勿在此过度雕花耗尽配额）。
${formatLiveClockSection(checkTimeCmd, stageBudgetSecs)}${retrySection}
## 必读文件
${contextMd}
- 侦察笔记：\`${db.insightsPath}\`

## 硬边界与验收
- **唯一可写目标**：\`${candidatePath}\`（严禁改动 \`${problem.problemDir}\`）。
- **诚实遥测（\`--meta\`）**：\`moves_evaluated\` 严格计数候选解/邻域步评估次数（勿累加内层约束循环），同步上报 \`iterations\` 与 \`trajectory\`。${warmReq}
${extraRulesMd}
- **验证命令**（\`verify --time-budget\` 按以 1 分钟为零点的 2 进制对数 \`k\` 指定，\`60*2^k\` 秒：\`-3=7.5s, -2=15s, -1=30s, 0=1m, 1=2m\`，支持逗号分隔多时长如 \`-3,-2,-1\`）：
\`\`\`bash
${selfTestCmd}
\`\`\`

${formatFinishInstruction(resultFile, AGENT_OUTPUT_SCHEMA, opts.inlineJsonRequired)}
`;
}

/** 岛屿演化 Worker 提示词（第 1..G 代，支持 algorithm 与 solution 双目标） */
export function buildIslandPrompt(opts: {
  db: IslandDB;
  spec: IslandSpec;
  generation: number;
  candidatePath: string;
  resultFile: string;
  parent: Individual | null;
  migrant: Individual | null;
  migrationReason: string;
  inlineJsonRequired: boolean;
  solutionContext?: SolutionLiveContext;
  stageBudgetSecs?: number;
  checkTimeCmd?: string;
}): string {
  const {
    db,
    spec,
    generation,
    candidatePath,
    resultFile,
    parent,
    migrant,
    migrationReason,
    solutionContext,
    stageBudgetSecs,
    checkTimeCmd,
  } = opts;
  const problem = db.problem;
  const obj = problem.objective;
  const cfg = db.config;
  const isSolutionGoal = cfg.goal === "solution";

  const contextMd = problem.contextFiles.map((f) => `- \`${f}\``).join("\n") || "-（无）";
  const immutableMd = problem.immutablePaths.map((p) => `\`${p}\``).join("、") || "（问题定义与验证器）";
  const extraRulesMd = problem.extraRules.map((r) => `- ${r}`).join("\n");
  const ideasMd = spec.keyIdeas.map((i) => `  - ${i}`).join("\n");
  const sharedFiles = listSharedFiles(db.sharedDir);
  const sharedLine =
    sharedFiles.length > 0 ? `- 共享内核参考：${sharedFiles.map((f) => `\`${f}\``).join("、")}` : "";
  const hasInsights = fs.existsSync(db.insightsPath);

  const solutionSection =
    isSolutionGoal && solutionContext
      ? `\n## 全局解池与多核工厂实战反馈（\`goal=solution\` | ${solutionContext.cores ?? cfg.cores} 核 | 剩余 \`${solutionContext.remainingWallSecs !== undefined ? formatDurationSecs(solutionContext.remainingWallSecs) : "-"}\`）
${solutionContext.poolSummary}${
  solutionContext.foundryStats ? `\n### 多核工厂实测曲线与冷热诊断（含父代实战表现）\n${solutionContext.foundryStats}` : ""
}${
  solutionContext.bestSolutionDiag
    ? `\n- **当前历史最优解解剖**：\n\`\`\`text\n${solutionContext.bestSolutionDiag.slice(0, 1500)}\n\`\`\``
    : ""
}\n`
      : "";

  const alerts: string[] = [];
  if (parent?.valid) {
    if (parent.codeLines > cfg.codeLineSoftLimit) {
      alerts.push(
        `- **膨胀警示**：父代已达 ${parent.codeLines} 行（软上限 ${cfg.codeLineSoftLimit} 行），请优先删繁就简，勿继续堆叠补丁。`,
      );
    }
    if (!isSolutionGoal && (parent.metrics.seed_spread ?? 0) >= 5) {
      alerts.push(`- **高方差警示**：父代跨种子极差=${parent.metrics.seed_spread}，可增强跨盆地稳定性。`);
    }
  }
  const alertsMd = alerts.length > 0 ? `\n## 关键警示\n${alerts.join("\n")}\n` : "";

  const hist = db
    .islandHistory(spec.idx)
    .slice(-4)
    .map((h) =>
      h.valid
        ? `- G${h.generation} \`${h.id}\` (${h.codeLines}行): ${db.formatBriefMetrics(h)}`
        : `- G${h.generation} \`${h.id}\`: 失败(${h.error.slice(0, 80)})`,
    )
    .join("\n");

  const parentDiagPath = parent ? path.join(path.dirname(parent.codePath), "custom_diagnose.txt") : "";
  const parentSection = parent
    ? `\n## 主父代
- \`${parent.id}\`（${parent.algorithmName || parent.islandSlug}，${parent.codeLines} 行）| 源码：\`${parent.codePath}\`${parentDiagPath && fs.existsSync(parentDiagPath) ? ` | 诊断：\`${parentDiagPath}\`` : ""}
- 官方（${cfg.evalFullBudget}s, seeds=${cfg.evalSeeds}）：${db.formatBriefMetrics(parent)}
\`\`\`text
${parent.diagnosticsSummary}
\`\`\`\n`
    : "";

  const migrantSection = migrant?.valid
    ? `\n## 跨岛参考（${migrationReason}）
- \`${migrant.id}\`（异岛 \`${migrant.islandSlug}\`，${migrant.codeLines} 行）| 源码：\`${migrant.codePath}\` | 官方：${db.formatBriefMetrics(migrant)}
- 机制：${migrant.keyMechanisms.join("；") || migrant.hypothesis || "见源码"}（按需借鉴互补思路，勿照搬骨架）\n`
    : "";

  let modeDirective: string;
  if (spec.mode === "breaker") {
    modeDirective = `**深水破壁（Breaker）**：直击当前最优解（${solutionContext?.bestObjective ?? "-"}）的残余结构瓶颈，重点打造强力 \`--init\` 破壁算子以在短/中程时间内压破当前纪录（同时保持冷启动可用）。`;
  } else if (spec.mode === "refine") {
    modeDirective = `**热启动精修（Refine）**：主攻 \`--init\` / \`--init-mate\` / \`--init-dir\` 精英池深水精修与跨盆地重组，产出更高上限的后台多核刷解主力。`;
  } else if (spec.mode === "simplify") {
    modeDirective = `**精简消融（Simplify）**：大胆删除父代中低效或重叠的算子，目标瘦身至 **${Math.round(cfg.codeLineSoftLimit * 0.75)} 行以内**，同时稳住或提升指标与吞吐。`;
  } else if (spec.mode === "refresh") {
    modeDirective = `**范式换血（Refresh）**：跳出旧模板，围绕下方新方向从干净结构重新出发。`;
  } else if (generation === 1) {
    modeDirective = `**第 1 代发散**：围绕本岛方向干净高效地实现差异化算法，超越基线。`;
  } else if (!migrant) {
    modeDirective = `**第 ${generation} 代深化**：针对主父代瓶颈推进本岛范式，遵循“加一删一”控制复杂度。`;
  } else {
    modeDirective = `**第 ${generation} 代交叉深化**：保持本岛主体简洁，按需吸收跨岛参考的互补机制。`;
  }

  const evalLevel = cfg.evalBudgetLevel ?? secsToNearestBudgetLevel(cfg.evalFullBudget);
  const evalLevelLabel = formatBudgetLevel(evalLevel);
  const quickLevel = -3; // R-3 = 7.5s
  const multiScaleLevels = `${Math.max(-3, evalLevel - 2)},${Math.max(-2, evalLevel - 1)},${evalLevel}`;
  const firstSeed = problem.verifier.selfTestSeeds.split(",")[0];
  const selfTestCmd = renderSelfTestCommand(problem, candidatePath, quickLevel, firstSeed);
  const multiScaleCmd = renderSelfTestCommand(problem, candidatePath, multiScaleLevels, firstSeed);
  const warmSelfTestCmd =
    isSolutionGoal && solutionContext?.bestSolutionPath
      ? renderSelfTestCommand(
          problem,
          candidatePath,
          quickLevel,
          firstSeed,
          solutionContext.bestSolutionPath,
        )
      : "";
  const diagnoseHint = fs.existsSync(db.diagnoseToolPath)
    ? `；结构诊断：\`bun ${db.diagnoseToolPath} <解文件>\``
    : "";

  const baseline = db.baseline();
  const gbest = db.globalBest();
  const importedMd = db.formatImportedAlgorithmsForPrompt(6);
  const importedSection = importedMd
    ? `\n## 历史运行可借鉴解法（只读参考，已热注入多核工厂；可自由借鉴/融合或跳出其框架）\n${importedMd}\n`
    : "";

  return `岛 ${spec.idx}：${spec.title} — 第 ${generation} 代（${spec.mode ?? "explore"}）

目标：**${obj.direction === "minimize" ? "最小化" : "最大化"} \`${obj.metric}\`**${isSolutionGoal ? "（终极追求：预算内压出历史最优解；通过验证后会立即注入后台多核工厂冷/热混跑）" : ""}，兼顾评估吞吐、跨种子稳定与代码简洁。
- 基线（${cfg.evalFullBudget}s）：${baseline?.valid ? db.formatBriefMetrics(baseline) : "暂无"} | 算法冠军：${gbest?.valid ? `\`${gbest.id}\` (${db.formatBriefMetrics(gbest)})` : "暂无"}
${formatLiveClockSection(checkTimeCmd, stageBudgetSecs)}
## 参考文件（按需直接读取完整内容）
${contextMd}
${hasInsights ? `- 活体研究笔记（**建议先读**，含最新规律与教训）：\`${db.insightsPath}\`` : ""}
${sharedLine}
${solutionSection}${importedSection}
## 本岛方向（作为出发点而非死板清单，发现更高杠杆思路可自主推进）
- **任务**：${modeDirective}
- **范式**：${spec.paradigm} — ${spec.mission}
${ideasMd ? `- **参考要点**：\n${ideasMd}` : ""}
${hist ? `- **本岛历史**：\n${hist}` : ""}
${alertsMd}${parentSection}${migrantSection}
## 硬边界
- **唯一可写文件**：\`${candidatePath}\`（严禁触碰 ${immutableMd} 及其他岛目录）。
- **行数上限**：建议 ≤ ${cfg.codeLineSoftLimit} 行，**硬上限 ${cfg.codeLineHardLimit} 行（超出直接拒收）**。
- **跨尺度平滑缩放**：求解器自身 \`--time-budget\` 接收秒数，探索与多核工厂共用 \`R0=1m\` 对数阶梯（官方主评 ${evalLevelLabel} 并行对照 ${formatBudgetLevel(evalLevel - 1)}${isSolutionGoal ? "，多核工厂对冷/热各自按实测动态 ×2/÷2 爬升至 R1=2m / R2=4m / R3=8m / R4=16m" : ""}）；预算放大时应真正加深搜索动力学（如更慢退火/相变节奏、更深种群重组或更大尺度子块重修），切忌只靠机械重复短重启。
- **诚实遥测**：\`--meta\` 的 \`moves_evaluated\` 严格计候选解/邻域步评估次数（勿计内层元素循环），同步上报 \`iterations\`。
${isSolutionGoal ? "- **热启动协议**：必须支持 `--init <file>`（不差于初解），推荐支持 `--init-mate <file>`（异盆地配偶解）与 `--init-dir <dir>`（活跃精英池目录）。" : ""}
${extraRulesMd}

## 快速自测（\`verify --time-budget\` 采用 \`R0=1m\` 对数 \`k\`：\`60*2^k\` 秒，支持逗号分隔多时长直测缩放行为）
- 快速冒烟（\`R-3=7.5s\`）：\`${selfTestCmd}\`
- 多时长缩放对照（按需使用，并行实测不同总时长终值）：\`${multiScaleCmd}\`${warmSelfTestCmd ? `\n- 热启动验通（\`R-3=7.5s\`）：\`${warmSelfTestCmd}\`` : ""}${diagnoseHint}

${formatFinishInstruction(resultFile, AGENT_OUTPUT_SCHEMA, opts.inlineJsonRequired)}
`;
}

/** 每代元反思与自适应决策 Meta-Director 提示词 */
export function buildMetaDirectorPrompt(opts: {
  db: IslandDB;
  generation: number;
  progress: GenerationProgressEval;
  mustRefresh: boolean;
  canStopEarly: boolean;
  resultFile: string;
  inlineJsonRequired: boolean;
  solutionContext?: SolutionLiveContext;
  stageBudgetSecs?: number;
  checkTimeCmd?: string;
}): string {
  const {
    db,
    generation,
    progress,
    mustRefresh,
    canStopEarly,
    resultFile,
    solutionContext,
    stageBudgetSecs,
    checkTimeCmd,
  } = opts;
  const cfg = db.config;
  const obj = db.problem.objective;
  const isSolutionGoal = cfg.goal === "solution";

  const genInds = Object.values(db.individuals)
    .filter((i) => i.generation === generation)
    .sort((a, b) => db.compareIndividuals(a, b));
  const genSummaryMd = genInds
    .map((ind) => {
      const seedsTxt = Object.entries(ind.seedScores)
        .map(([k, v]) => `${k}:${v}`)
        .join(", ");
      const mps = ind.metrics.moves_per_sec ?? 0;
      const ips = ind.metrics.iters_per_sec ?? 0;
      const mpi = ind.metrics.moves_per_iter ?? 0;
      const iterPart = ips > 0 ? ` | iters/s=${Math.round(ips).toLocaleString("en-US")} (m/i=${mpi}x)` : "";
      const diagPath = path.join(path.dirname(ind.codePath), "custom_diagnose.txt");
      const warn = ind.telemetryWarning ? ` | ⚠️遥测:${ind.telemetryWarning}` : "";
      const sameSrcWarn = ind.unchangedFromParent ? " | ⚠️与父代源码逐字节一致(零改动)" : "";
      return `- **\`${ind.id}\`**（岛 ${ind.islandIdx} \`${ind.islandSlug}\` | ${ind.valid ? `${ind.codeLines}行` : "FAIL"} | 吞吐=${mps > 0 ? `${Math.round(mps).toLocaleString("en-US")}/s` : "-"}${iterPart}${warn}${sameSrcWarn}）
  指标：${db.formatBriefMetrics(ind)}${seedsTxt ? ` [${seedsTxt}]` : ""} | 源码：\`${ind.codePath}\`${fs.existsSync(diagPath) ? ` | 诊断：\`${diagPath}\`` : ""}${ind.algorithmName || ind.hypothesis ? `\n  说明：${ind.algorithmName || "-"} — ${(ind.hypothesis || ind.error).slice(0, 140)}` : ind.error ? `\n  错误：${ind.error.slice(0, 140)}` : ""}`;
    })
    .join("\n");

  const homAudit = db.auditIslandHomogeneity();
  const maxPair = homAudit.pairs[0];
  const homogeneityLine =
    homAudit.collapsedPairs.length > 0
      ? `⚠️ **基因塌缩警报**：${homAudit.collapsedPairs.map((p) => `岛${p.idxA}↔岛${p.idxB}=${(p.similarity * 100).toFixed(0)}%`).join("、")}（≥60%，建议对重复岛 replace_with_new）`
      : maxPair
        ? `✅ 跨岛最高代码相似度 ${(maxPair.similarity * 100).toFixed(1)}%（岛${maxPair.idxA}↔岛${maxPair.idxB}），保持良好正交。`
        : "";

  const leaderboardMd = db
    .validIndividuals()
    .slice(0, 8)
    .map(
      (ind, idx) =>
        `${idx + 1}. \`${ind.id}\` (G${ind.generation}, ${ind.codeLines}行): ${db.formatBriefMetrics(ind)}${ind.algorithmName ? ` — ${ind.algorithmName}` : ""}`,
    )
    .join("\n");

  const activeIslandsMd = db.specs
    .map((s) => `- 岛 ${s.idx} \`${s.slug}\` (mode=${s.mode ?? "explore"}, born=G${s.bornAtGen ?? 0}): ${s.title} — ${s.paradigm}`)
    .join("\n");

  const pendingBacklog = db.hypothesesBacklog.filter((h) => h.status === "pending" || h.status === "active");
  const backlogMd =
    pendingBacklog.length > 0
      ? pendingBacklog.map((h) => `- [${h.status}/${h.priority}] \`${h.id}\` ${h.title}`).join("\n")
      : "（无待探索假说）";
  const importedMd = db.formatImportedAlgorithmsForPrompt(6);
  const importedBlock = importedMd ? `\n## 历史运行导入解法（只读参考）\n${importedMd}\n` : "";

  const solutionAuditMd =
    isSolutionGoal && solutionContext
      ? `\n## 多核解池态势（${solutionContext.cores ?? cfg.cores} 核 | 剩余 \`${solutionContext.remainingWallSecs !== undefined ? formatDurationSecs(solutionContext.remainingWallSecs) : "-"}\`）
${solutionContext.poolSummary}
${solutionContext.foundryStats ? `\n${solutionContext.foundryStats}` : ""}${
  solutionContext.bestSolutionDiag
    ? `\n### 当前最优解解剖\n\`\`\`text\n${solutionContext.bestSolutionDiag.slice(0, 1600)}\n\`\`\``
    : ""
}\n`
      : "";

  const stateHint = mustRefresh
    ? `⚠️ **必须换血**：已连续 ${db.stagnantStreak + 1} 代无显著进展，本轮需执行 \`refresh\`（至少 2 个停滞/膨胀岛设为 \`replace_with_new\`${isSolutionGoal ? " 或 `assign_breaker`" : ""}）。`
    : canStopEarly
      ? `ℹ️ **收敛检查**：已完成 ${generation} 代（停滞 ${db.stagnantStreak + 1}，换血 ${db.refreshCount}/${cfg.maxRefreshes}）；若已无高潜力新方向可推荐 \`stop_to_synthesis\`。`
      : `ℹ️ 模式 \`${cfg.mode}\`（第 ${generation}/${cfg.maxGenerations} 代，停滞连计=${db.stagnantStreak}，换血=${db.refreshCount}/${cfg.maxRefreshes}）。`;

  return `Meta-Director 元反思 — 第 ${generation} 代结束

你是研究主管（Meta-Director），不写求解器，负责提炼规律并动态调度下一代 **${db.specs.length} 个正交岛屿**。
${formatLiveClockSection(checkTimeCmd, stageBudgetSecs)}
## 第 ${generation} 代客观审计（${obj.direction} \`${obj.metric}\`）
- 主目标：${progress.prevBestPrimary ?? "-"} → ${progress.newBestPrimary ?? "-"} | 显著进步：${progress.primaryImproved ? "✅" : "❌"}（配对 ${progress.pairedSeedWins}/${progress.pairedSeedTotal}）| 帕累托扩展：${progress.paretoExpanded ? `✅ (${progress.newParetoIds.join(",")})` : "❌"}
- ${stateHint}
${homogeneityLine ? `- ${homogeneityLine}` : ""}
${solutionAuditMd}
## 本代各岛表现（源码与诊断文件按需抽查，不必全读）
${genSummaryMd}

## 全局 Top 8
${leaderboardMd || "（暂无）"}

## 当前活跃岛屿 & 待探索假说
${activeIslandsMd}
${backlogMd}${importedBlock}

## 优先级与权限（仅限 \`${db.runDir}\`，严禁触碰 \`${db.problem.problemDir}\`）
1. **必做 ① — 更新 \`${db.insightsPath}\`**（精炼中文）：提炼本代新规律、已证伪教训、真实效率/膨胀问题与当前最优解破壁点（注意核对 \`iters/s\` 与 \`m/i\` 防遥测失真）。
2. **必做 ② — 规划下代 \`next_islands\`**：
   - 沿用旧岛时只需填 \`idx\`、\`action\` 及简短 \`mission\`（其余字段可省略自动沿用）；超 ${cfg.codeLineSoftLimit} 行的臃肿岛可指派 \`assign_simplify\`；${isSolutionGoal ? "结合当前最优解瓶颈合理分配 `assign_breaker` / `assign_refine`，并保留至少 1 岛冷启动探新盆地；" : ""}勿设脱离策略的“纯性能优化岛”。
   - **防超时建议**：完成 \`insights.md\` 并定好下代决策后，立即先将最终 JSON 写入 \`${resultFile}\`，再决定是否做下面的可选项！
3. **按需可选（仅在确有必要且剩余时间 > 45% 时执行）**：升级 \`${db.diagnoseToolPath}\`（需 \`bun\` 试跑确认无错）或提炼共享参考到 \`${db.sharedDir}\`。

${formatFinishInstruction(resultFile, META_DIRECTOR_SCHEMA, opts.inlineJsonRequired)}
`;
}

/** 最终跨岛融合提示词 */
export function buildSynthesisPrompt(opts: {
  db: IslandDB;
  synth: SynthesisSpec;
  candidatePath: string;
  resultFile: string;
  donors: Individual[];
  inlineJsonRequired: boolean;
  solutionContext?: SolutionLiveContext;
  stageBudgetSecs?: number;
  checkTimeCmd?: string;
}): string {
  const { db, synth, candidatePath, resultFile, donors, solutionContext, stageBudgetSecs, checkTimeCmd } =
    opts;
  const problem = db.problem;
  const obj = problem.objective;
  const cfg = db.config;
  const isSolutionGoal = cfg.goal === "solution";
  const immutableMd = problem.immutablePaths.map((p) => `\`${p}\``).join("、") || "（问题定义与验证器）";
  const extraRulesMd = problem.extraRules.map((r) => `- ${r}`).join("\n");

  const donorsMd = donors
    .map(
      (d, idx) =>
        `${idx + 1}. **\`${d.id}\`**（岛 \`${d.islandSlug}\`，${d.codeLines} 行）| \`${d.codePath}\`\n   官方：${db.formatBriefMetrics(d)} | 机制：${d.keyMechanisms.join("；") || d.hypothesis || "见源码"}`,
    )
    .join("\n");

  const gbest = db.globalBest();
  const evalLevel = cfg.evalBudgetLevel ?? secsToNearestBudgetLevel(cfg.evalFullBudget);
  const evalLevelLabel = formatBudgetLevel(evalLevel);
  const quickLevel = -3; // R-3 = 7.5s
  const multiScaleLevels = `${Math.max(-3, evalLevel - 2)},${Math.max(-2, evalLevel - 1)},${evalLevel}`;
  const firstSeed = problem.verifier.selfTestSeeds.split(",")[0];
  const selfTestCmd = renderSelfTestCommand(problem, candidatePath, quickLevel, firstSeed);
  const multiScaleCmd = renderSelfTestCommand(problem, candidatePath, multiScaleLevels, firstSeed);
  const warmSelfTestCmd =
    isSolutionGoal && solutionContext?.bestSolutionPath
      ? renderSelfTestCommand(
          problem,
          candidatePath,
          quickLevel,
          firstSeed,
          solutionContext.bestSolutionPath,
        )
      : "";
  const targetLines = synth.slug.includes("lean")
    ? Math.round(cfg.codeLineSoftLimit * 0.85)
    : cfg.codeLineSoftLimit;

  return `${synth.title}

最终跨岛融合重铸：超越当前冠军（${gbest?.valid ? db.formatBriefMetrics(gbest) : "基线"}），在 \`${obj.metric}\`、吞吐与代码紧凑度上达到最佳统一。
- **使命**：${synth.mission}
${isSolutionGoal && solutionContext ? `- **冲刺背景**：当前最优解 **\`${solutionContext.bestObjective ?? "-"}\`** | 剩余 \`${solutionContext.remainingWallSecs !== undefined ? formatDurationSecs(solutionContext.remainingWallSecs) : "-"}\`，融合结果将立刻投入 ${solutionContext.cores ?? cfg.cores} 核全核冲刺（务必支持 \`--init\`）。` : ""}
${formatLiveClockSection(checkTimeCmd, stageBudgetSecs)}
## 参考文件与供体
- 活体研究笔记：\`${db.insightsPath}\`
${donorsMd}

## 硬边界
- **唯一可写文件**：\`${candidatePath}\`（严禁改动 ${immutableMd}）。
- **拒绝机械拼接**：目标 ≤ **${targetLines} 行**（**硬上限 ${cfg.codeLineHardLimit} 行**），只保留真正正交且有净收益的机制。
- 所有调度须随 \`--time-budget\` 平滑加深搜索动力学（勿仅机械重复短重启），以充分吃满 R1~R4 高时长挡位；\`--meta\` 的 \`moves_evaluated\` 严格计候选解/邻域步评估次数并同步上报 \`iterations\`。
${extraRulesMd}

## 快速自测（\`verify --time-budget\` 按 \`R0=1m\` 对数 \`k\` 指定，官方主评 ${evalLevelLabel}）
- 快速冒烟（\`R-3=7.5s\`）：\`${selfTestCmd}\`
- 多时长缩放对照：\`${multiScaleCmd}\`${warmSelfTestCmd ? `\n- 热启动验通（\`R-3=7.5s\`）：\`${warmSelfTestCmd}\`` : ""}

${formatFinishInstruction(resultFile, AGENT_OUTPUT_SCHEMA, opts.inlineJsonRequired)}
`;
}

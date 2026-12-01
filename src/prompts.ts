/**
 * 方案无关的中文优先提示词构建器（v3）：
 * 1. Scout（阶段 0A：自主侦察数据结构、沉淀 insights.md、编写自建诊断工具 tools/diagnose.ts、规划初始岛屿）
 * 2. Bootstrap（阶段 0B：无基线时从零写出干净可验证的初始求解器）
 * 3. Island Worker（岛屿演化：探索 / 独立深化 / 跨岛定向迁移 / 精简消融 / 换血重启）
 * 4. Meta-Director（每代元反思：更新 insights、按需升级诊断工具与共享内核、动态增删岛屿、自适应继续/换血/收敛决策）
 * 5. Grand Synthesis（终极融合 A：正交综合；终极融合 B：极简消融冠军）
 */

import fs from "node:fs";
import path from "node:path";
import type { GenerationProgressEval, IslandDB } from "./archive.ts";
import { evaluateCoachingRules, renderSelfTestCommand } from "./problem.ts";
import type { Individual, IslandSpec, SynthesisSpec } from "./types.ts";
import { formatDurationSecs } from "./utils.ts";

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
    insights_summary: { type: "string", description: "对问题数学结构与关键瓶颈的精炼中文总结" },
    diagnose_tool_created: { type: "boolean", description: "是否已成功创建并验证 run_dir/tools/diagnose.ts" },
    islands: {
      type: "array",
      minItems: 2,
      items: {
        type: "object",
        properties: {
          slug: { type: "string", description: "简短英文标识符（仅字母/数字/下划线）" },
          title: { type: "string", description: "中文岛屿名称" },
          paradigm: { type: "string", description: "核心算法范式简述" },
          mission: { type: "string", description: "该岛屿的核心探索任务（中文）" },
          key_ideas: { type: "array", items: { type: "string" }, description: "3-5 条具体设计要点（中文）" },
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
    candidate_path: { type: "string", description: "所编写候选文件的路径" },
    algorithm_name: { type: "string", description: "该候选算法的简短名称（中文为主，4-14 字）" },
    hypothesis: { type: "string", description: "本轮验证的核心算法假设（中文）" },
    key_mechanisms: {
      type: "array",
      items: { type: "string" },
      description: "3-6 条具体实现的机制或消融删减（中文）",
    },
    self_test_metric: { type: "number", description: "自测中观测到的主指标均值" },
    parent_self_test_metric: {
      type: "number",
      description: "同预算配对自测中主父代的主指标均值（无父代时填 -1）",
    },
    notes: { type: "string", description: "经验教训、观察到的残余瓶颈或下代建议（中文）" },
  },
  required: ["candidate_path", "algorithm_name", "hypothesis", "key_mechanisms", "self_test_metric"],
  additionalProperties: false,
};

export const META_DIRECTOR_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    insights_updated: { type: "boolean", description: "是否已更新 run_dir/knowledge/insights.md" },
    diagnose_tool_updated: { type: "boolean", description: "是否已升级 run_dir/tools/diagnose.ts" },
    shared_kernel_updated: { type: "boolean", description: "是否已提炼或更新 run_dir/shared/ 共享内核参考" },
    novelty_assessment: {
      type: "string",
      enum: ["high", "medium", "low"],
      description: "本代相对历史认知是否出现了真正的新范式/新结构发现",
    },
    novelty_score: { type: "number", description: "0.0 ~ 1.0 的新颖度评分" },
    recommended_decision: {
      type: "string",
      enum: ["continue", "refresh", "stop_to_synthesis"],
      description:
        "下一轮元决策：continue（继续演化）/ refresh（淘汰趋同或停滞岛屿并换血新建范式）/ stop_to_synthesis（确认已无高价值新方向，进入终极融合）",
    },
    decision_rationale: { type: "string", description: "做出上述元决策的清晰中文依据" },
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
            description:
              "keep_deepen（延续深化）/ assign_simplify（指派本岛做代码瘦身消融）/ replace_with_new（淘汰旧岛，启用全新假说）/ assign_refine（仅 solution 模式：指派强化 --init 热启动深水精修）/ assign_breaker（仅 solution 模式：针对当前全局最优解的残余结构瓶颈编写定向破壁精修器）",
          },
          slug: { type: "string" },
          title: { type: "string" },
          paradigm: { type: "string" },
          mission: { type: "string" },
          key_ideas: { type: "array", items: { type: "string" } },
          retire_reason: { type: "string", description: "当 action=replace_with_new 时说明淘汰旧岛的原因" },
        },
        required: ["idx", "action", "slug", "title", "paradigm", "mission", "key_ideas"],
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
    "hypotheses_backlog",
  ],
  additionalProperties: false,
};

function readFilePreview(filePath: string, maxChars = 6000): string {
  if (!fs.existsSync(filePath)) return "";
  const txt = fs.readFileSync(filePath, "utf-8").trim();
  if (!txt) return "";
  return txt.length <= maxChars ? txt : `${txt.slice(0, maxChars)}\n...(已截断，完整内容请直接读取该文件)`;
}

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
    return "完成后，请严格按照给定的 JSON Schema 返回结构化结果。";
  }
  return `## 最终输出契约（必填）
完成全部任务后，请同时：
1. 将符合下列 Schema 的 JSON 写入 \`${resultFile}\`；
2. 在最终回复末尾附上单个 \`\`\`json ... \`\`\` 代码块输出该 JSON：
\`\`\`json
${JSON.stringify(schema, null, 2)}
\`\`\``;
}

/** 生成统一的实时倒计时工具调用指引，替代静态估算时间 */
function formatLiveClockSection(checkTimeCmd?: string, stageBudgetSecs?: number): string {
  if (!checkTimeCmd && !stageBudgetSecs) return "";
  const lines: string[] = ["\n## 实时倒计时工具（请随时调用把握节奏）"];
  if (stageBudgetSecs) {
    lines.push(
      `- **本阶段时间上限**：约 **${formatDurationSecs(stageBudgetSecs)}**（到点将触发硬截断；请留出 15%~20% 收尾余量，切勿在反复探索或自测中超时）。`,
    );
  }
  if (checkTimeCmd) {
    lines.push(
      `- 框架为你提供了毫秒级实时倒计时查询工具，**严禁盲目估算耗时**，在每轮实现或自测前可随时运行：`,
      "```bash",
      checkTimeCmd,
      "```",
      `- 该命令会实时打印本任务剩余时间、已用比例、收尾建议以及最新全局最优解状态；当工具提示进入**收尾期/紧急收尾期**时，请立即停止大规模修改，确保当前可编译最佳版本通过验证并落盘结果 JSON。`,
    );
  }
  return `${lines.join("\n")}\n`;
}

/** 阶段 0A：Scout Agent（自主问题侦察、自建诊断工具、初始化动态岛屿） */
export function buildScoutPrompt(opts: {
  db: IslandDB;
  resultFile: string;
  inlineJsonRequired: boolean;
  stageBudgetSecs?: number;
  checkTimeCmd?: string;
}): string {
  const { db, resultFile, stageBudgetSecs, checkTimeCmd } = opts;
  const problem = db.problem;
  const isSolutionGoal = db.config.goal === "solution";
  const contextMd = problem.contextFiles.map((f) => `- \`${f}\``).join("\n") || "-（无）";
  const immutableMd = problem.immutablePaths.map((p) => `\`${p}\``).join("、") || "（问题定义与验证器）";

  const goalSection = isSolutionGoal
    ? `\n## 本次运行终极目标（极限求解模式：\`goal=solution\`）
- 我们拥有总计 **${db.config.cores} 核 CPU × ${db.config.wallBudgetSecs ? formatDurationSecs(db.config.wallBudgetSecs) : "限定墙钟"}** 的完整计算资源，目标是**从零开始找到经官方评分器验算的极致全局最优解**（以历史单点极值为唯一终极裁判）。
- 系统采用**双轨共演化架构**：前台多岛演化不同范式的求解器与深水破壁器；后台多核求解工厂（SolutionFoundry）采用**长短轨混合算力池**，持续在多样化精英解池（SolutionPool）上执行冷启动探盆与 \`--init\` / \`--init-mate\` / \`--init-dir\` 热启动深水精修。
- 因此，你规划的 **${db.config.numIslands} 个正交岛屿** 既应覆盖强力冷启动全局盆地探索，也应覆盖适合 \`--init\` 深水精修、跨盆地交叉与破壁的高上限范式。\n`
    : "";

  const clockSection = formatLiveClockSection(checkTimeCmd, stageBudgetSecs);
  const scopeLine = `\n- **阶段职责边界**：本阶段只负责**数据结构侦察、撰写 \`insights.md\`、构建只读 \`tools/diagnose.ts\` 与产出 \`scout_result.json\`**；**不需要**在本阶段编写或调优优化求解器（求解器构建属于后续 Phase 0B 与各岛屿职责）。\n`;

  return `阶段 0A：自主问题侦察与多岛研究蓝图初始化 — ${problem.title}

你是 **libchai-evolve** 的首席组合优化研究侦察员（Scout Agent）。现在你面对的是一个**全新的优化问题**：问题目录里**只给了问题定义、数据与客观验证器**，没有预先写死任何求解范式、启发式提示或专用诊断工具。
${goalSection}${clockSection}${scopeLine}
## 你的四项核心交付物
1. **定量数学与数据侦察**：
   - 仔细阅读问题上下文文件：
${contextMd}
   - 查看 \`${problem.problemDir}\` 下的数据文件，可在 \`${path.join(db.runDir, "scratch")}\` 编写分析脚本定量测算问题的组合结构（变量规模、值域、度数/频率分布、耦合图结构、硬约束、不可避免下界、状态空间规模、缓存占用与不同策略下的增量评估复杂度）。
2. **活体研究笔记 \`${db.insightsPath}\`**（中文 Markdown）：
   - 将精确统计事实、数学结构特征、潜在求解方向及各自对应的轻量高效数据结构/增量评估思路沉淀为全岛共享的第一版科学知识库。
3. **只读自建诊断工具 \`${db.diagnoseToolPath}\`**（零外部依赖 TypeScript，Bun 可直接 \`bun ${db.diagnoseToolPath} <解文件路径>\` 运行）：
   - 接收命令行第一个参数 \`<artifact_path>\`（官方验证器保存的解文件），读取 \`${problem.problemDir}\` 下只读数据，向 stdout 输出**不超过 40 行**的高密度中文结构诊断（残余误差剖析、热点变量/子结构等），并确保通过试跑或语法检查无错。
4. **${db.config.numIslands} 个正交初始岛屿 + 待探索假说队列（\`hypotheses_backlog\`）**：
   - 基于侦察结果规划 **${db.config.numIslands} 个在底层表示、邻域尺度或全局搜索机理上真正差异化的岛屿**，并将更多备选思路写入 \`hypotheses_backlog\` 供后续 Meta-Director 换血使用；
   - **重要规划原则**：请勿单独设立脱离搜索策略的“纯性能优化岛”——不同算法范式有各自专属的增量计算方式，应在每个岛的设计要点中同步考量**高评估效率（低单步开销）与代码简洁性**。

## 隔离与规范铁律
- **严禁修改**问题目录下的任何只读文件（${immutableMd}）；
- 只允许在 \`${db.runDir}\` 下读写文件（\`knowledge/insights.md\`、\`tools/diagnose.ts\`、\`scratch/\`）；
- 所有注释、文档与输出描述优先使用简洁清晰的**中文**。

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
  const selfTestCmd = renderSelfTestCommand(
    problem,
    candidatePath,
    Math.min(5, db.config.agentSelfTestBudget),
    problem.verifier.stage1Seeds.split(",")[0],
  );
  const warmStartReq = isSolutionGoal
    ? `\n3. **必须支持可选 \`--init <解文件>\` 热启动协议（\`goal=solution\` 必备能力，亦可选支持 \`--init-mate <文件>\` / \`--init-dir <目录>\`）**：
   - 未传 \`--init\` 时正常冷启动求解；
   - 传入 \`--init <file>\` 时加载该初始解（格式与 \`--output\` 一致）并在其基础上精修，且确保最终输出**绝不差于初始解**；
   - 本基线通过验证后将立即点火启动后台 **${db.config.cores} 核多核解池工厂**，因此必须确保代码按时落盘、零警告编译并通过官方验证。`
    : "";
  const clockSection = formatLiveClockSection(checkTimeCmd, stageBudgetSecs);
  const retrySection = retryHint
    ? `\n## ⚠️ 重试提醒（上一轮未产出有效基线）
- 上次失败原因：${retryHint}
- 请优先确保目标文件 \`${candidatePath}\` 完整落盘并通过官方验证命令。\n`
    : "";

  return `阶段 0B：零基线冷启动求解器构建 — ${problem.title}

本问题未提供人类预置 baseline。请你基于问题定义和阶段 0A 的侦察洞察，从零交付一个**干净、紧凑、高缓存命中、零警告、100% 通过官方验证**的初始基线求解器，作为多岛演化的可靠起点。
${clockSection}${retrySection}
## 必读上下文
${contextMd}
- 侦察洞察笔记：\`${db.insightsPath}\`

## 交付目标与验收要求
1. **唯一允许创建/编辑的目标文件**：\`${candidatePath}\`（严禁触碰 \`${problem.problemDir}\` 下任何文件）。
2. **构建完整可独立运行的单文件求解器**：包含完整的命令行参数解析、只读数据加载、高效简洁的核心增量求解、解文件写出与可选遥测输出；结构清晰紧凑（建议 250 ~ 650 行，绝不超过 1,000 行），避免过度复杂化，为后续多岛范式发散提供易读易改的高效起点。
   - **严格遥测口径（\`--meta\` JSON）**：\`moves_evaluated\` **必须严格计数「候选解/邻域步评估次数」**（单变量移动算 1 步、双变量互换算 1 步、一次多变量组合候选算 1 步），**严禁把内层受影响元素/行/约束的循环更新次数累加进 \`moves_evaluated\`**，也不要只计粗粒度外层轮次；同时务必上报外层搜索循环次数 \`iterations\` 与 \`trajectory\`，以便框架和 Meta-Director 准确衡量真实单步效率。${warmStartReq}
4. **硬约束**：
${extraRulesMd}
5. **必须实测通过官方验证器**：
\`\`\`bash
${selfTestCmd}
\`\`\`
确认编译零警告、校验完全通过、时间预算严格守规后再提交。

${formatFinishInstruction(resultFile, AGENT_OUTPUT_SCHEMA, opts.inlineJsonRequired)}
`;
}

/** 岛屿演化 Worker 提示词（第 1..G 代，同时支持 algorithm 冷启动算法演化与 solution 极限求解共演化） */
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
  const ideasMd = spec.keyIdeas.map((i) => `  - ${i}`).join("\n") || "  - 围绕本岛范式探索高杠杆突破。";
  const sharedFiles = listSharedFiles(db.sharedDir);
  const sharedMd =
    sharedFiles.length > 0
      ? `\n## 共享知识与可复用内核参考（\`shared/\`）\n可按需参考下列已验证的紧凑内核/组件（无需盲目照搬整份旧代码）：\n${sharedFiles.map((f) => `- \`${f}\``).join("\n")}\n`
      : "";

  const insightsPreview = readFilePreview(db.insightsPath, 4500);
  const insightsSection = insightsPreview
    ? `\n## 活体研究笔记（\`${db.insightsPath}\`）\n以下是前面轮次共同沉淀的问题结构规律与已证伪教训，务必先消化再动手：\n\`\`\`markdown\n${insightsPreview}\n\`\`\`\n`
    : "";

  const solutionSection =
    isSolutionGoal && solutionContext
      ? `\n## 实时全局解池与多核攻坚态势（\`goal=solution\`）
- **总资源预算**：${solutionContext.cores ?? cfg.cores} 核 CPU × ${solutionContext.totalWallSecs ? formatDurationSecs(solutionContext.totalWallSecs) : "-"} | **剩余墙钟**：\`${solutionContext.remainingWallSecs !== undefined ? formatDurationSecs(solutionContext.remainingWallSecs) : "-"}\`
- **双轨协同机制**：你提交的算法一旦通过官方验证，会**立即热注入后台多核求解工厂（SolutionFoundry）**，在多核上同时执行「冷启动新盆地探索」与「\`--init\` 从精英解池热启动深水精修」，目标是在预算内压出历史极致最优解！
${solutionContext.poolSummary}${
  solutionContext.bestSolutionDiag
    ? `\n- **当前历史最优解的实时结构解剖（\`tools/diagnose.ts\`）**：\n\`\`\`text\n${solutionContext.bestSolutionDiag.slice(0, 2200)}\n\`\`\``
    : ""
}\n`
      : "";

  // 汇总通用反膨胀与问题级教练提示
  const hints: string[] = [];
  if (parent?.valid) {
    hints.push(...evaluateCoachingRules(problem, parent.metrics, db.globalMaxMetrics()).map((m) => `- ${m}`));
    if (parent.codeLines > cfg.codeLineSoftLimit) {
      hints.push(
        `- **代码膨胀警告（父代 ${parent.codeLines} 行 > 软上限 ${cfg.codeLineSoftLimit} 行）**：严禁在臃肿代码上继续打补丁！本轮必须优先重构精简并删去低效或重叠算子。`,
      );
    }
    if (!isSolutionGoal && (parent.metrics.seed_spread ?? 0) >= 5) {
      hints.push(
        `- **跨种子方差偏高（极差 = ${parent.metrics.seed_spread}）**：说明解的质量强烈受初始盆地运气影响，应优先增强跨盆地探索、漏斗筛选或低方差机制。`,
      );
    }
  }
  if (migrant?.valid) {
    hints.push(
      `- **跨岛启发（非模板复制）**：迁入者 \`${migrant.id}\`（${migrant.algorithmName}，${db.formatBriefMetrics(migrant)}）来自异岛 \`${migrant.islandSlug}\`。切勿照搬其整套主循环骨架，只吸收 1–2 个与本岛互补的核心机制！`,
    );
  }
  const coachingMd =
    hints.length > 0 ? hints.join("\n") : "- 请结合官方验证摘要与自建诊断工具输出定位核心瓶颈。";

  const hist = db
    .islandHistory(spec.idx)
    .slice(-5)
    .map((h) =>
      h.valid
        ? `- G${h.generation} \`${h.id}\`（${h.algorithmName}）：${db.formatBriefMetrics(h)} | 假设：${h.hypothesis.slice(0, 100)}`
        : `- G${h.generation} \`${h.id}\`：失败（${h.error.slice(0, 100)}）`,
    )
    .join("\n");

  const parentSection = parent
    ? `
## 主父代参考
- **ID**: \`${parent.id}\` | **算法**: ${parent.algorithmName || parent.islandSlug} | **行数**: ${parent.codeLines}
- **代码文件**: \`${parent.codePath}\`
- **官方验证（${cfg.evalFullBudget}s, seeds=${cfg.evalSeeds}）**: ${db.formatBriefMetrics(parent)}
- **官方验证摘要**:
\`\`\`text
${parent.diagnosticsSummary}
\`\`\`${
        parent.customDiagnostics
          ? `\n- **自建诊断工具解剖（\`tools/diagnose.ts\`）**:\n\`\`\`text\n${parent.customDiagnostics}\n\`\`\``
          : ""
      }
`
    : "";

  const migrantSection = migrant?.valid
    ? `
## 跨岛迁入参考（${migrationReason}）
- **ID**: \`${migrant.id}\` | **来源岛**: \`${migrant.islandSlug}\` | **算法**: ${migrant.algorithmName} | **行数**: ${migrant.codeLines}
- **代码文件**: \`${migrant.codePath}\`
- **官方验证**: ${db.formatBriefMetrics(migrant)}
- **核心机制**: ${migrant.keyMechanisms.join("；") || migrant.hypothesis}
`
    : "";

  let modeDirective: string;
  if (spec.mode === "breaker") {
    modeDirective = `本轮你的专属任务是 **【深水破壁精修器（Deep-Water Bottleneck Breaker）】**：请直面当前历史最优解（目标=\`${solutionContext?.bestObjective ?? "-"}\`）的残余结构解剖！专门设计强力 \`--init\` 热启动破壁算子（如聚焦残余冲突簇的大邻域破坏-重建、受限精确子问题重排/分支定界、多步链式复合移动、定向引导逃逸等），目标是在加载 \`--init\` 当前最优解后，用几秒~几十秒将其继续压低突破！同时保留干净的冷启动能力以通过官方验证。`;
  } else if (spec.mode === "refine") {
    modeDirective = `本轮你的专属任务是 **【精英解池深水精修器（Warm-Start Deep Refiner）】**：重点打磨 \`--init <解文件>\` 热启动模式下的长程精修能力（自适应回火、大尺度结构扰动+极速修复、多温度深度局搜），同时保持高吞吐与冷启动兼容，以便在后台多核工厂中持续从精英解池压出新纪录！`;
  } else if (spec.mode === "simplify") {
    modeDirective = `本轮你的专属任务是 **【精简消融重构（Simplify & Ablate）】**：以父代为起点，通过同预算配对 A/B 测试逐一审视冗余/重叠算子，**目标将代码大幅瘦身至 ${Math.round(cfg.codeLineSoftLimit * 0.75)} 行以内**，同时保持甚至提升多种子表现与单核吞吐！`;
  } else if (spec.mode === "refresh") {
    modeDirective = `本轮是 **【范式换血重启（Fresh Paradigm Refresh）】**：旧思路已陷入停滞，请你基于 \`insights.md\` 彻底跳出旧模板，围绕下方全新的岛屿范式干净重构一套轻量高上限求解器！`;
  } else if (generation === 1) {
    modeDirective = `本轮是 **【第 1 代范式发散】**：基于基线接口与 \`insights.md\`，干净高效地实现本岛专属范式 **${spec.paradigm}**，在多随机种子上显著超越基线。`;
  } else if (!migrant) {
    modeDirective = `本轮是 **【第 ${generation} 代本岛独立深化】**：不引入跨岛迁入，请深挖本岛主父代的残余误差瓶颈，坚持本岛独特范式并执行“加一删一”消融精修。`;
  } else {
    modeDirective = `本轮是 **【第 ${generation} 代跨岛定向交叉】**：保持本岛核心范式主体与代码简洁性，从迁入者中吸收 1–2 个正交互补机制，并用配对 A/B 自测验证净收益。`;
  }

  const selfTestCmd = renderSelfTestCommand(problem, candidatePath, cfg.agentSelfTestBudget);
  const warmSelfTestCmd =
    isSolutionGoal && solutionContext?.bestSolutionPath
      ? renderSelfTestCommand(
          problem,
          candidatePath,
          cfg.agentSelfTestBudget,
          problem.verifier.stage1Seeds.split(",")[0],
          solutionContext.bestSolutionPath,
        )
      : "";
  const parentSelfTestCmd = parent
    ? renderSelfTestCommand(problem, parent.codePath, cfg.agentSelfTestBudget)
    : "";
  const diagnoseHint = fs.existsSync(db.diagnoseToolPath)
    ? `- 你也可以用自建诊断工具剖析你的解：\`bun ${db.diagnoseToolPath} <你保存的解文件>\``
    : "";
  const warmProtocolRule = isSolutionGoal
    ? `\n5. **必须支持可选 \`--init <解文件>\` 热启动（\`goal=solution\` 硬要求），推荐按需支持多解输入**：
   - \`--init <file>\`：加载主父解并在其基础上深水精修，确保最终输出绝不差于初始解；
   - \`--init-mate <file>\`（可选）：后台多核工厂会自动传入与主父解**结构距离最远（不同盆地）**的配偶解，便于实现跨盆地交叉或路径重连（Path Relinking）；
   - \`--init-dir <dir>\`（可选）：后台多核工厂会自动传入当前活跃精英解池只读目录（含多个不同盆地解），便于实现多种群共识冻结或记忆体演化；
   - 官方验证将并行实测你的「冷启动多种子」与「以当前全局最优为起点的热启动增益 \`warm_delta\` 及结构位移 \`warm_distance\`」，后台多核工厂还会以**短轨 + 长轨**多尺度调度你的算法！`
    : "";

  const baseline = db.baseline();
  const gbest = db.globalBest();
  const clockSection = formatLiveClockSection(checkTimeCmd, stageBudgetSecs);

  return `岛 ${spec.idx}：${spec.title} — 第 ${generation} 代（模式：${spec.mode ?? "explore"}）

你是参与 **libchai-evolve** 多岛自主演化的顶级优化算法研究员。

## 问题定义与当前进度
${problem.description}
- **多目标演化导向**：主目标 **${obj.direction === "minimize" ? "最小化" : "最大化"} \`${obj.metric}\`**${isSolutionGoal ? "（终极追求：在总预算内压出历史单点最优解！）" : ""}，框架同时以 **4 维帕累托前沿（主目标 × 代码行数 × 跨种子极差 × 评估吞吐）** 与 **MAP-Elites（代码紧凑度 × 相对基线效率）** 评估和保留精英！
- **算法与效率协同原则**：请结合本岛策略定制**专属的低复杂度增量评估与缓存友好内存布局**（如紧凑计数数组、减少重复重算与无效回滚），在显著提升单核吞吐的同时**严控代码行数与结构简洁性**——切忌为了微优化把代码写成晦涩臃肿的巨石！
- **核心上下文文件（先读）**：
${contextMd}
- **初始基线（${cfg.evalFullBudget}s）**：${baseline?.valid ? db.formatBriefMetrics(baseline) : "暂无"}
- **算法评测冠军**：${gbest?.valid ? `\`${gbest.id}\`（${db.formatBriefMetrics(gbest)}）` : "暂无"}
${clockSection}${solutionSection}${insightsSection}${sharedMd}
## 本岛专属定位
- **岛屿**：${spec.title}（\`${spec.slug}\`）
- **范式**：${spec.paradigm}
- **任务**：${spec.mission}
- **设计要点**：
${ideasMd}

## 第 ${generation} 代具体要求
${modeDirective}

## 诊断教练提示
${coachingMd}

## 本岛近期演化记录
${hist || "（首代）"}
${parentSection}${migrantSection}
## 隔离、反膨胀、遥测口径与工程铁律（严禁违反）
1. **唯一允许创建/编辑的目标文件**：\`${candidatePath}\`（严禁改动 ${immutableMd} 及其他岛目录）。
2. **代码行数预算（框架级硬约束）**：建议控制在 **${cfg.codeLineSoftLimit} 行以内**，**硬上限 ${cfg.codeLineHardLimit} 行（超出直接拒收）**。遵守“加一删一”原则，绝不把无效算子留在代码里！
3. **时间预算平滑缩放**：官方快速验证为 \`${cfg.evalFullBudget}s\`（seeds=\`${cfg.evalSeeds}\`），${isSolutionGoal ? "后台多核工厂还将以 **短轨（~60s）与长轨（300s~900s+）** 多种时间片运行你的算法，" : ""}所有阶段比例与温度/重启调度必须随 \`--time-budget\` 平滑自适应，严禁硬编码固定时长。
4. **严格遥测口径（\`--meta\` JSON 必守规范）**：
   - \`moves_evaluated\` **必须严格按「候选解/邻域步评估次数」计数**（评估 1 次单变量改值 = +1，评估 1 次双变量交换 = +1，评估 1 次多变量组合候选 = +1）；**严禁将内层受影响元素/行/约束的循环次数累加进 \`moves_evaluated\`**，也不要只计粗粒度外层轮次；
   - \`iterations\` 同步记录外层搜索循环次数；框架会自动审计 \`moves_per_sec\` 与 \`iters_per_sec\` 的比值，任何口径失真都会被标红警告。${warmProtocolRule}
${extraRulesMd}

## 强制配对 A/B 自测闭环
提交前必须用官方验证器测试 \`${candidatePath}\`：
\`\`\`bash
${selfTestCmd}
\`\`\`
${
  warmSelfTestCmd
    ? `- **热启动必测（\`--init\`）**：请同时用当前历史最优解测试你的 \`--init\` 热启动通路，验证能否在短时间内稳定保持或突破当前最优解（目标=${solutionContext?.bestObjective ?? "-"}）：\n\`\`\`bash\n${warmSelfTestCmd}\n\`\`\``
    : ""
}
${
  parentSelfTestCmd
    ? `- **同预算配对 A/B 对照**：请用完全相同的预算和种子跑主父代（\`${parentSelfTestCmd}\`），对比目标值、评估吞吐与代码行数，只保留有真实净收益的改动（自测跑 2~4 次即可，并用实时倒计时工具确认剩余时间）。`
    : "- 跑 1~2 轮精修确认编译零警告、校验通过且吞吐与目标表现强劲。"
}
${diagnoseHint}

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
      const nsStr = mps > 0 ? `${Math.round(1e9 / mps)}ns/步` : "-";
      const iterPart =
        ips > 0 ? ` | 外层迭代=${Math.round(ips).toLocaleString("en-US")}/s (moves/iter=${mpi}x)` : "";
      const telWarnLine = ind.telemetryWarning ? `\n- **⚠️ 遥测口径警告**: ${ind.telemetryWarning}` : "";
      return `### \`${ind.id}\`（岛 ${ind.islandIdx} \`${ind.islandSlug}\` | ${ind.valid ? "有效" : "失败"} | ${ind.codeLines} 行 | 吞吐=${mps > 0 ? `${Math.round(mps).toLocaleString("en-US")}/s (${nsStr})` : "-"}${iterPart}）
- **算法**: ${ind.algorithmName || "-"}
- **假设**: ${ind.hypothesis || ind.error}
- **机制**: ${ind.keyMechanisms.join("；") || "-"}
- **正式指标**: ${db.formatBriefMetrics(ind)}${seedsTxt ? ` | 分种子: [${seedsTxt}]` : ""}${telWarnLine}
- **Agent 笔记**: ${ind.agentNotes || "-"}${
        ind.customDiagnostics
          ? `\n- **自建诊断解剖**:\n\`\`\`text\n${ind.customDiagnostics.slice(0, 1200)}\n\`\`\``
          : ""
      }`;
    })
    .join("\n\n");

  // 跨岛代码同质化审计（方案无关：防止多个岛实质退化为同一套代码骨架的微调拷贝）
  const homAudit = db.auditIslandHomogeneity();
  const homLines = homAudit.pairs.map(
    (p) =>
      `- 岛 ${p.idxA}(\`${p.slugA}\`) ↔ 岛 ${p.idxB}(\`${p.slugB}\`)：代码行相似度 = **${(p.similarity * 100).toFixed(1)}%**${p.similarity >= 0.6 ? " ⚠️ 高度同质/疑似基因塌缩" : ""}`,
  );
  const homogeneityMd =
    homLines.length > 0
      ? `\n## 跨岛代码同质化审计（防基因塌缩）\n${homLines.join("\n")}${
          homAudit.collapsedPairs.length > 0
            ? "\n- **⚠️ 基因塌缩警报**：检测到多对活跃岛屿代码重合度 ≥ 60%！这说明名为正交的多岛已退化为同一骨架的变体。请对重复岛采取 `replace_with_new` 从干净基线重构真正异构范式，切勿在同质变体间空转！"
            : "\n- ✅ 当前各岛代码结构保持良好正交性。"
        }\n`
      : "";

  const leaderboardMd = db
    .validIndividuals()
    .slice(0, 10)
    .map(
      (ind, idx) =>
        `${idx + 1}. \`${ind.id}\` (G${ind.generation}, \`${ind.islandSlug}\`, ${ind.codeLines}行): ${db.formatBriefMetrics(ind)} — ${ind.algorithmName}`,
    )
    .join("\n");

  const frontMd = db
    .paretoFrontier(generation)
    .map((f) => `- \`${f.id}\` (G${f.generation}): ${db.formatBriefMetrics(f)}`)
    .join("\n");

  const activeIslandsMd = db.specs
    .map(
      (s) =>
        `- 岛 ${s.idx} \`${s.slug}\`（mode=${s.mode ?? "explore"}, born=G${s.bornAtGen ?? 0}）：${s.title} — ${s.paradigm}`,
    )
    .join("\n");

  const backlogMd =
    db.hypothesesBacklog.length > 0
      ? db.hypothesesBacklog
          .map((h) => `- [${h.status}/${h.priority}] \`${h.id}\` ${h.title}：${h.rationale}`)
          .join("\n")
      : "（当前为空）";

  const solutionAuditMd =
    isSolutionGoal && solutionContext
      ? `\n## 实时多核解池与深水攻坚态势（\`goal=solution\`）
- **总预算与剩余时间**：${solutionContext.cores ?? cfg.cores} 核 × ${solutionContext.totalWallSecs ? formatDurationSecs(solutionContext.totalWallSecs) : "-"} | **剩余**：\`${solutionContext.remainingWallSecs !== undefined ? formatDurationSecs(solutionContext.remainingWallSecs) : "-"}\`
${solutionContext.poolSummary}
${solutionContext.foundryStats ? `\n### 后台多核求解工厂各算法贡献\n${solutionContext.foundryStats}` : ""}${
  solutionContext.bestSolutionDiag
    ? `\n### 当前历史最优解实时解剖（\`tools/diagnose.ts\`）\n\`\`\`text\n${solutionContext.bestSolutionDiag.slice(0, 2200)}\n\`\`\``
    : ""
}
- **你的核心调度策略（极限求解模式）**：
  - 优先审视「当前历史最优解为什么还降不下去」，结合各岛的**冷启动表现、热启动增益 \`warm_delta\`、单核吞吐效率与代码行数**做综合判断；
  - 合理分配岛屿职责：至少保持 1 个岛主攻**冷启动新盆地发现**（防过早塌缩），同时指派 1~2 个岛为 **\`assign_breaker\`（深水破壁精修器）** 或 **\`assign_refine\`（高强度 \`--init\` / \`--init-mate\` / \`--init-dir\` 精英池热启动精修与跨盆地重组）**，直击当前历史最优解暴露出的残余瓶颈！\n`
      : "";

  const stateHint = mustRefresh
    ? `⚠️ **强制换血提醒**：已连续 ${db.stagnantStreak + 1} 代无统计显著的主目标或帕累托推进！本轮必须执行 **\`refresh\`（范式换血）**：至少将 2 个停滞/趋同/膨胀的岛屿设为 \`replace_with_new\`（启用全新正交假说）${isSolutionGoal ? "或 `assign_breaker`（深水破壁）" : ""}，并建议将 1 个岛设为 \`assign_simplify\` 做瘦身消融！`
    : canStopEarly
      ? `ℹ️ **自适应停止检查**：当前模式为 \`adaptive\`，已完成 ${generation} 代（连续停滞 ${db.stagnantStreak + 1} 代，已换血 ${db.refreshCount}/${cfg.maxRefreshes} 次）。如果经过审视你认为**确实已无高预期收益的未验证新范式/新结构方向**，请推荐 \`stop_to_synthesis\`；若仍有明确未验证的高潜力新突破方向，可继续 \`continue\` 或 \`refresh\`。`
      : `ℹ️ 当前模式为 \`${cfg.mode}\`（第 ${generation}/${cfg.maxGenerations} 代，换血已用 ${db.refreshCount}/${cfg.maxRefreshes} 次）。请给出客观的元反思与下一代岛屿规划。`;

  const clockSection = formatLiveClockSection(checkTimeCmd, stageBudgetSecs);

  return `Meta-Director 元反思与自适应演化决策 — 第 ${generation} 代结束

你是 **libchai-evolve** 的研究主管（Meta-Director）。你**不直接写完整求解器**，而是站在全局高度审视本代全部岛屿的官方验证结果${isSolutionGoal ? "、后台多核解池、热启动破壁增益与当前历史最优解的深水解剖" : "、跨种子稳定性、单核吞吐效率、代码膨胀度与残余误差解剖"}，**动态进化整个研究系统本身**（知识库、诊断工具、共享内核、岛屿阵容与是否继续演化）。
${clockSection}
## 第 ${generation} 代客观进展审计
- **优化目标**：${obj.direction} \`${obj.metric}\`${isSolutionGoal ? "（终极交付目标：单点历史最优解）" : ""} | 协同关注：**评估吞吐效率**与**代码简洁度**
- **前代最优 → 本代最优（算法评测）**：${progress.prevBestPrimary ?? "-"} → ${progress.newBestPrimary ?? "-"}
- **主目标统计显著进步**：${progress.primaryImproved ? "✅ 是" : "❌ 否"}（配对种子胜场：${progress.pairedSeedWins}/${progress.pairedSeedTotal}）
- **4 维帕累托前沿扩展（主目标 × 行数 × 极差 × 吞吐）**：${progress.paretoExpanded ? `✅ 是（新入前沿：${progress.newParetoIds.join(", ")}）` : "❌ 否"}
- **当前停滞连计**：${db.stagnantStreak} | **已换血次数**：${db.refreshCount} / ${cfg.maxRefreshes}

${stateHint}
${solutionAuditMd}
## 全局 Top 10 算法排行榜
${leaderboardMd || "（暂无）"}

## 当前 4 维帕累托前沿（主目标 × 行数 × 极差 × 吞吐）
${frontMd || "（暂无）"}
${homogeneityMd}
## 第 ${generation} 代各岛完整表现与诊断
${genSummaryMd}

## 当前活跃岛屿（共 ${db.specs.length} 个）
${activeIslandsMd}

## 当前待探索假说队列（Backlog）
${backlogMd}

## 你的四项元操作权限（仅限 \`${db.runDir}\` 目录内，绝不可触碰 \`${db.problem.problemDir}\`！）
1. **必须更新活体研究笔记 \`${db.insightsPath}\`**（中文）：
   - 总结第 ${generation} 代新证实的规律、被证伪的机制、出现的代码膨胀或跨种子方差成因，以及残余误差的新特征；
   - **真实性能审计纪律（严防被自报吞吐误导）**：评估单核效率时，**绝不能只看自报 \`moves_per_sec\`**！必须同时核对 \`iters_per_sec\`、\`moves/iter\` 比值与框架的「遥测口径警告」，必要时直接抽查候选源码里 \`moves_evaluated\` 的累加位置，识别是否把内层元素循环误计成步数（导致虚高）或只计了外层大轮次（导致虚低），**只基于真实单步开销与源码内循环结构判断底层效率天花板**；
   - 在 \`goal=solution\` 模式下，同时结合热启动的 \`warm_delta\` 与 \`warm_distance\`（结构位移）区分「原地冻结未改动（位移 0%）」与「真实等值漂移/破壁」。
2. **按需升级自建诊断工具 \`${db.diagnoseToolPath}\`**：
   - 如果当前诊断还看不清导致顽固误差的根因，可以直接改进 \`diagnose.ts\`（必须保持只读、不改任何官方验证器，且用 \`bun\` 试跑确认不报错）。
3. **按需蒸馏共享内核参考 \`${db.sharedDir}\`**：
   - 若某岛发现了显著加速的无损底层数据结构且全岛存在重复造轮子或代码膨胀，可把干净紧凑的底层评估结构说明/参考片段整理到 \`${db.sharedDir}/kernel_guide.md\`（或参考代码），帮助各岛轻装上阵。
4. **规划下一代全部 ${db.specs.length} 个岛屿（\`next_islands\`）并更新 \`hypotheses_backlog\`**：
   - 对趋同（尤其是代码相似度 ≥ 60% 的基因塌缩岛）、连续落后、真实吞吐明显倒退或代码膨胀（> ${cfg.codeLineSoftLimit} 行）的岛，果断采取 \`assign_simplify\`（只瘦身本岛自身血统）或 \`replace_with_new\`（从干净基线启动全新正交范式）${isSolutionGoal ? "，并结合当前最优解瓶颈合理指派 `assign_breaker` / `assign_refine`" : ""}；
   - **重要原则**：**不要单独设立脱离具体搜索策略的“纯性能优化岛”**（因为不同搜索范式需要各自专属的增量计算结构），而是要求每个正交范式岛在自身策略内同步打磨高效数据结构、压低真实单步耗时并严控代码复杂度！
   - 确保下一代 ${db.specs.length} 个岛屿在范式与代码骨架上**真正正交**，绝不退化成同一种算法的多份拷贝！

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
  const insightsPreview = readFilePreview(db.insightsPath, 3500);

  const donorsMd = donors
    .map(
      (
        d,
        idx,
      ) => `### 供体 #${idx + 1}：\`${d.id}\`（岛 \`${d.islandSlug}\` — ${d.algorithmName} | ${d.codeLines} 行）
- **代码路径**：\`${d.codePath}\`
- **官方验证（${cfg.evalFullBudget}s, seeds=${cfg.evalSeeds}）**：${db.formatBriefMetrics(d)}
- **核心机制**：${d.keyMechanisms.join("；") || d.hypothesis}
- **官方摘要**：
\`\`\`text
${d.diagnosticsSummary}
\`\`\``,
    )
    .join("\n\n");

  const gbest = db.globalBest();
  const selfTestCmd = renderSelfTestCommand(problem, candidatePath, cfg.agentSelfTestBudget);
  const warmSelfTestCmd =
    isSolutionGoal && solutionContext?.bestSolutionPath
      ? renderSelfTestCommand(
          problem,
          candidatePath,
          cfg.agentSelfTestBudget,
          problem.verifier.stage1Seeds.split(",")[0],
          solutionContext.bestSolutionPath,
        )
      : "";
  const gbestTestCmd = gbest ? renderSelfTestCommand(problem, gbest.codePath, cfg.agentSelfTestBudget) : "";
  const targetLines = synth.slug.includes("lean")
    ? Math.round(cfg.codeLineSoftLimit * 0.85)
    : cfg.codeLineSoftLimit;

  const solutionBanner =
    isSolutionGoal && solutionContext
      ? `\n## 终极冲刺背景（\`goal=solution\`）
- 当前历史最优解目标值：**\`${solutionContext.bestObjective ?? "-"}\`** | 剩余墙钟：**\`${solutionContext.remainingWallSecs !== undefined ? formatDurationSecs(solutionContext.remainingWallSecs) : "-"}\`**
- 你构建的终极融合求解器将立刻投入 **全部 ${solutionContext.cores ?? cfg.cores} 核的长短混合终极冲刺期**，在 **120s ~ 600s+ 长程预算** 下同时承担冷启动深挖与 \`--init\` / \`--init-mate\` / \`--init-dir\` 精英解深水破壁！务必完整支持 \`--init <file>\`！\n`
      : "";

  const clockSection = formatLiveClockSection(checkTimeCmd, stageBudgetSecs);

  return `${synth.title}

你正在执行 **libchai-evolve** 的**最终跨岛融合与精简重铸阶段**。
目标是超越当前全局冠军（${gbest?.valid ? db.formatBriefMetrics(gbest) : "基线"}），在官方多种子验证（${cfg.evalFullBudget}s, seeds=${cfg.evalSeeds}）上取得最优的 \`${obj.metric}\`、更高的评估吞吐与更紧凑简洁的代码结构。
${clockSection}${solutionBanner}
## 融合定位
- **角色**：${synth.title}
- **使命**：${synth.mission}

${insightsPreview ? `## 全部轮次沉淀的研究笔记（\`${db.insightsPath}\`）\n\`\`\`markdown\n${insightsPreview}\n\`\`\`\n` : ""}

## 待融合的顶级异构供体（先全部阅读）
${donorsMd}

## 隔离与反膨胀硬约束
1. **唯一允许创建/编辑的文件**：\`${candidatePath}\`（严禁改动 ${immutableMd}）。
2. **严禁机械拼接缝合**：目标控制在 **${targetLines} 行以内**（**硬上限 ${cfg.codeLineHardLimit} 行，超出直接拒收**）。只保留经实测有效且正交的核心组件，追求极致吞吐与代码简洁性的统一。
3. 所有调度必须平滑适配 \`--time-budget\`（${isSolutionGoal ? "含 15s 快速验证与 120s~900s+ 长程冲刺，且必须支持 `--init <file>` 热启动" : `官方验证 ${cfg.evalFullBudget}s`}）；\`--meta\` 中的 \`moves_evaluated\` 必须严格按候选解/邻域步评估次数计数（禁止累加内层元素循环），并同步上报 \`iterations\`。
${extraRulesMd}

## 强制配对 A/B 自测验证
\`\`\`bash
${selfTestCmd}
\`\`\`
${warmSelfTestCmd ? `- **热启动必测**：\n\`\`\`bash\n${warmSelfTestCmd}\n\`\`\`` : ""}
${gbestTestCmd ? `请与当前全局冠军在相同自测预算下做配对对比（\`${gbestTestCmd}\`），做 1–2 轮精修确认净优势。` : ""}

${formatFinishInstruction(resultFile, AGENT_OUTPUT_SCHEMA, opts.inlineJsonRequired)}
`;
}

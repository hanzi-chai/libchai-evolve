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
            enum: ["keep_deepen", "assign_simplify", "replace_with_new"],
            description:
              "keep_deepen（延续深化）/ assign_simplify（指派本岛做代码瘦身消融）/ replace_with_new（淘汰旧岛，启用全新假说）",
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

/** 阶段 0A：Scout Agent（自主问题侦察、自建诊断工具、初始化动态岛屿） */
export function buildScoutPrompt(opts: {
  db: IslandDB;
  resultFile: string;
  inlineJsonRequired: boolean;
}): string {
  const { db, resultFile } = opts;
  const problem = db.problem;
  const contextMd = problem.contextFiles.map((f) => `- \`${f}\``).join("\n") || "-（无）";
  const immutableMd = problem.immutablePaths.map((p) => `\`${p}\``).join("、") || "（问题定义与验证器）";

  return `阶段 0A：自主问题侦察与多岛研究蓝图初始化 — ${problem.title}

你是 **libchai-evolve** 的首席组合优化研究侦察员（Scout Agent）。现在你面对的是一个**全新的优化问题**：问题目录里**只给了问题定义、数据与客观验证器**，没有预先写死任何求解范式、启发式提示或专用诊断工具。

## 你的四项核心任务
1. **深度数学与数据侦察**：
   - 先仔细阅读问题上下文文件：
${contextMd}
   - 查看 \`${problem.problemDir}\` 下的数据文件，并在 \`${path.join(db.runDir, "scratch")}\` 写简短的 TypeScript（\`bun\` 直接执行）或一次性分析脚本，**从第一性原理出发**定量分析这个问题的组合结构：
     * 决策变量规模、值域、度数/频率分布、耦合图结构、稀疏性/稠密度；
     * 是否存在精确或近似对称性、硬约束、不可避免下界、天然子问题分解；
     * 评估状态空间能否放进 CPU L1/L2 Cache，增量评估复杂度如何。
2. **撰写活体研究笔记 \`${db.insightsPath}\`**（中文 Markdown）：
   - 把你用脚本测出来的**精确统计数字与数学洞察**清晰记录下来，作为全岛共享的第一版科学知识库。
3. **编写可复用自建诊断工具 \`${db.diagnoseToolPath}\`**（零外部依赖 TypeScript，Bun 可直接 \`bun ${db.diagnoseToolPath} <解文件路径>\` 运行）：
   - 该工具接收命令行第一个参数 \`<artifact_path>\`（即官方验证器保存的最优解文件），读取 \`${problem.problemDir}\` 下的只读数据，向 stdout 打印**不超过 40 行**的高密度中文结构诊断（例如残余误差来源剖析、关键变量冲突分布、瓶颈子结构等），帮助后续所有岛屿看清算法真正的短板。
   - 请务必试跑验证（例如对临时构造的虚拟解运行 \`bun ${db.diagnoseToolPath} <虚拟解路径>\` 或使用 \`bun build --no-bundle\` 检查语法），确保无语法与运行错误（且只读外部文件，**绝不修改**任何问题目录文件！）。
4. **规划 ${db.config.numIslands} 个真正正交的初始岛屿范式 + 待探索假说队列（\`hypotheses_backlog\`）**：
   - 基于你刚刚发现的数学结构，设计 **${db.config.numIslands} 个在数据结构/邻域尺度/全局搜索机理上真正差异化的岛屿**，避免所有岛屿都是同一种算法的微调。
   - 同时把暂时放不进前 ${db.config.numIslands} 个岛、但很有潜力的备选思路写入 \`hypotheses_backlog\`，供后续 Meta-Director 换血时启用。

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
}): string {
  const { db, candidatePath, resultFile } = opts;
  const problem = db.problem;
  const contextMd = problem.contextFiles.map((f) => `- \`${f}\``).join("\n");
  const extraRulesMd = problem.extraRules.map((r) => `- ${r}`).join("\n");
  const selfTestCmd = renderSelfTestCommand(
    problem,
    candidatePath,
    Math.min(5, db.config.agentSelfTestBudget),
    problem.verifier.stage1Seeds.split(",")[0],
  );

  return `阶段 0B：零基线冷启动求解器构建 — ${problem.title}

本问题未提供人类预置 baseline。请你基于问题定义和刚刚产出的结构侦察报告，从零写出一个**干净、紧凑、零警告、100% 精确通过官方验证**的初始基线求解器，作为多岛演化的起点。

## 必读上下文
${contextMd}
- 侦察洞察笔记：\`${db.insightsPath}\`

## 目标与要求
1. **唯一允许创建/编辑的目标文件**：\`${candidatePath}\`（严禁触碰 \`${problem.problemDir}\` 下任何文件）。
2. **构建完整可独立运行的单文件求解器**：问题目录不预置 I/O 模板壳，你需要从零编写完整的命令行参数解析、只读数据加载、核心求解、解文件写出与可选遥测输出。建议将 I/O 读写与搜索逻辑结构清晰地分离，总行数控制在 **250 ~ 650 行**（绝不超过 1,000 行），避免过度工程化或堆砌复杂策略，为第 1 代多岛范式发散提供干净易复用的起点。
3. **硬约束**：
${extraRulesMd}
4. **必须实测通过官方验证器**：
\`\`\`bash
${selfTestCmd}
\`\`\`
确认编译零警告、校验完全通过、时间预算严格守规后再提交。

${formatFinishInstruction(resultFile, AGENT_OUTPUT_SCHEMA, opts.inlineJsonRequired)}
`;
}

/** 岛屿演化 Worker 提示词（第 1..G 代） */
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
}): string {
  const { db, spec, generation, candidatePath, resultFile, parent, migrant, migrationReason } = opts;
  const problem = db.problem;
  const obj = problem.objective;
  const cfg = db.config;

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

  // 汇总通用反膨胀与问题级教练提示
  const hints: string[] = [];
  if (parent?.valid) {
    hints.push(...evaluateCoachingRules(problem, parent.metrics, db.globalMaxMetrics()).map((m) => `- ${m}`));
    if (parent.codeLines > cfg.codeLineSoftLimit) {
      hints.push(
        `- **代码膨胀警告（父代 ${parent.codeLines} 行 > 软上限 ${cfg.codeLineSoftLimit} 行）**：严禁在臃肿代码上继续打补丁！本轮必须优先重构精简并删去低效或重叠算子。`,
      );
    }
    if ((parent.metrics.seed_spread ?? 0) >= 5) {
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
  if (spec.mode === "simplify") {
    modeDirective = `本轮你的专属任务是 **【精简消融重构（Simplify & Ablate）】**：以父代为起点，通过同预算配对 A/B 测试逐一审视冗余/重叠算子，**目标将代码大幅瘦身至 ${Math.round(cfg.codeLineSoftLimit * 0.75)} 行以内**，同时保持甚至提升多种子均值与稳定性！`;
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
  const parentSelfTestCmd = parent
    ? renderSelfTestCommand(problem, parent.codePath, cfg.agentSelfTestBudget)
    : "";
  const diagnoseHint = fs.existsSync(db.diagnoseToolPath)
    ? `- 你也可以用自建诊断工具剖析你的解：\`bun ${db.diagnoseToolPath} <你保存的解文件>\``
    : "";

  const baseline = db.baseline();
  const gbest = db.globalBest();

  return `岛 ${spec.idx}：${spec.title} — 第 ${generation} 代（模式：${spec.mode ?? "explore"}）

你是参与 **libchai-evolve** 多岛自主演化的顶级优化算法研究员。

## 问题定义与当前进度
${problem.description}
- **主优化目标**：**${obj.direction === "minimize" ? "最小化" : "最大化"} \`${obj.metric}\`**
- **核心上下文文件（先读）**：
${contextMd}
- **初始基线（${cfg.evalFullBudget}s）**：${baseline?.valid ? db.formatBriefMetrics(baseline) : "暂无"}
- **全局当前冠军**：${gbest?.valid ? `\`${gbest.id}\`（${db.formatBriefMetrics(gbest)}）` : "暂无"}
${insightsSection}${sharedMd}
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
## 隔离、反膨胀与工程铁律（严禁违反）
1. **唯一允许创建/编辑的目标文件**：\`${candidatePath}\`（严禁改动 ${immutableMd} 及其他岛目录）。
2. **代码行数预算（框架级硬约束）**：建议控制在 **${cfg.codeLineSoftLimit} 行以内**，**硬上限 ${cfg.codeLineHardLimit} 行（超出直接拒收）**。遵守“加一删一”原则，绝不把无效算子留在代码里！
3. **官方预算平滑缩放**：正式验证预算为 \`${cfg.evalFullBudget}s\`（seeds=\`${cfg.evalSeeds}\`），所有阶段比例与温度/重启调度必须随 \`time_budget_secs\` 平滑自适应，严禁为短自测过拟合急降温。
${extraRulesMd}

## 强制配对 A/B 自测闭环
提交前必须用官方验证器测试 \`${candidatePath}\`：
\`\`\`bash
${selfTestCmd}
\`\`\`
${
  parentSelfTestCmd
    ? `- **同预算配对 A/B 对照**：请用完全相同的预算和种子跑主父代（\`${parentSelfTestCmd}\`），对比多种子均值与极差，只保留相对主父代有真实净收益的改动（自测最多跑 3~4 次即可，勿自行跑 60s 正式评测）。`
    : "- 跑 1~2 轮精修确认编译零警告、校验通过且表现强劲。"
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
}): string {
  const { db, generation, progress, mustRefresh, canStopEarly, resultFile } = opts;
  const cfg = db.config;
  const obj = db.problem.objective;

  const genInds = Object.values(db.individuals)
    .filter((i) => i.generation === generation)
    .sort((a, b) => db.compareIndividuals(a, b));
  const genSummaryMd = genInds
    .map((ind) => {
      const seedsTxt = Object.entries(ind.seedScores)
        .map(([k, v]) => `${k}:${v}`)
        .join(", ");
      return `### \`${ind.id}\`（岛 ${ind.islandIdx} \`${ind.islandSlug}\` | ${ind.valid ? "有效" : "失败"} | ${ind.codeLines} 行）
- **算法**: ${ind.algorithmName || "-"}
- **假设**: ${ind.hypothesis || ind.error}
- **机制**: ${ind.keyMechanisms.join("；") || "-"}
- **正式指标**: ${db.formatBriefMetrics(ind)}${seedsTxt ? ` | 分种子: [${seedsTxt}]` : ""}
- **Agent 笔记**: ${ind.agentNotes || "-"}${
        ind.customDiagnostics
          ? `\n- **自建诊断解剖**:\n\`\`\`text\n${ind.customDiagnostics.slice(0, 1200)}\n\`\`\``
          : ""
      }`;
    })
    .join("\n\n");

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

  const stateHint = mustRefresh
    ? `⚠️ **强制换血提醒**：已连续 ${db.stagnantStreak + 1} 代无统计显著的主目标或帕累托推进！本轮必须执行 **\`refresh\`（范式换血）**：至少将 2 个停滞/趋同/膨胀的岛屿设为 \`replace_with_new\`（启用全新正交假说），并建议将 1 个岛设为 \`assign_simplify\` 做瘦身消融！`
    : canStopEarly
      ? `ℹ️ **自适应停止检查**：当前模式为 \`adaptive\`，已完成 ${generation} 代（连续停滞 ${db.stagnantStreak + 1} 代，已换血 ${db.refreshCount}/${cfg.maxRefreshes} 次）。如果经过审视你认为**确实已无高预期收益的未验证新范式/新结构方向**，请推荐 \`stop_to_synthesis\`；若仍有明确未验证的高潜力新突破方向，可继续 \`continue\` 或 \`refresh\`。`
      : `ℹ️ 当前模式为 \`${cfg.mode}\`（第 ${generation}/${cfg.maxGenerations} 代，换血已用 ${db.refreshCount}/${cfg.maxRefreshes} 次）。请给出客观的元反思与下一代岛屿规划。`;

  return `Meta-Director 元反思与自适应演化决策 — 第 ${generation} 代结束

你是 **libchai-evolve** 的研究主管（Meta-Director）。你**不直接写完整求解器**，而是站在全局高度审视本代全部岛屿的官方验证结果、跨种子稳定性、代码膨胀度与残余误差解剖，**动态进化整个研究系统本身**（知识库、诊断工具、共享内核、岛屿阵容与是否继续演化）。

## 第 ${generation} 代客观进展审计
- **优化目标**：${obj.direction} \`${obj.metric}\`
- **前代最优 → 本代最优**：${progress.prevBestPrimary ?? "-"} → ${progress.newBestPrimary ?? "-"}
- **主目标统计显著进步**：${progress.primaryImproved ? "✅ 是" : "❌ 否"}（配对种子胜场：${progress.pairedSeedWins}/${progress.pairedSeedTotal}）
- **3 维帕累托前沿扩展**：${progress.paretoExpanded ? `✅ 是（新入前沿：${progress.newParetoIds.join(", ")}）` : "❌ 否"}
- **当前停滞连计**：${db.stagnantStreak} | **已换血次数**：${db.refreshCount} / ${cfg.maxRefreshes}

${stateHint}

## 全局 Top 10 排行榜
${leaderboardMd || "（暂无）"}

## 当前帕累托前沿（主目标 × 行数 × 极差）
${frontMd || "（暂无）"}

## 第 ${generation} 代各岛完整表现与诊断
${genSummaryMd}

## 当前活跃岛屿（共 ${db.specs.length} 个）
${activeIslandsMd}

## 当前待探索假说队列（Backlog）
${backlogMd}

## 你的四项元操作权限（仅限 \`${db.runDir}\` 目录内，绝不可触碰 \`${db.problem.problemDir}\`！）
1. **必须更新活体研究笔记 \`${db.insightsPath}\`**（中文）：
   - 总结第 ${generation} 代新证实的规律、被证伪的机制、出现的代码膨胀或跨种子方差成因，以及残余误差的新特征。
2. **按需升级自建诊断工具 \`${db.diagnoseToolPath}\`**：
   - 如果当前诊断还看不清导致顽固误差的根因，可以直接改进 \`diagnose.ts\`（必须保持只读、不改任何官方验证器，且用 \`bun\` 试跑确认不报错）。
3. **按需蒸馏共享内核参考 \`${db.sharedDir}\`**：
   - 若某岛发现了显著加速的无损底层数据结构且全岛存在重复造轮子或代码膨胀，可把干净紧凑的底层评估结构说明/参考片段整理到 \`${db.sharedDir}/kernel_guide.md\`（或参考代码），帮助各岛轻装上阵。
4. **规划下一代全部 ${db.specs.length} 个岛屿（\`next_islands\`）并更新 \`hypotheses_backlog\`**：
   - 对趋同、连续落后或代码膨胀（> ${cfg.codeLineSoftLimit} 行）的岛，果断采取 \`assign_simplify\`（精简消融）或 \`replace_with_new\`（引入 backlog 中真正正交的新范式）；
   - 确保下一代 ${db.specs.length} 个岛屿在范式上**真正正交**，绝不退化成同一种算法的多份拷贝！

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
}): string {
  const { db, synth, candidatePath, resultFile, donors } = opts;
  const problem = db.problem;
  const obj = problem.objective;
  const cfg = db.config;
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
  const gbestTestCmd = gbest ? renderSelfTestCommand(problem, gbest.codePath, cfg.agentSelfTestBudget) : "";
  const targetLines = synth.slug.includes("lean")
    ? Math.round(cfg.codeLineSoftLimit * 0.85)
    : cfg.codeLineSoftLimit;

  return `${synth.title}

你正在执行 **libchai-evolve** 的**最终跨岛融合与精简重铸阶段**。
目标是超越当前全局冠军（${gbest?.valid ? db.formatBriefMetrics(gbest) : "基线"}），在官方多种子验证（${cfg.evalFullBudget}s, seeds=${cfg.evalSeeds}）上取得最优的 \`${obj.metric}\` 与低跨种子方差。

## 融合定位
- **角色**：${synth.title}
- **使命**：${synth.mission}

${insightsPreview ? `## 全部轮次沉淀的研究笔记（\`${db.insightsPath}\`）\n\`\`\`markdown\n${insightsPreview}\n\`\`\`\n` : ""}

## 待融合的顶级异构供体（先全部阅读）
${donorsMd}

## 隔离与反膨胀硬约束
1. **唯一允许创建/编辑的文件**：\`${candidatePath}\`（严禁改动 ${immutableMd}）。
2. **严禁机械拼接缝合**：目标控制在 **${targetLines} 行以内**（**硬上限 ${cfg.codeLineHardLimit} 行，超出直接拒收**）。只保留经实测有效且正交的核心组件。
3. 所有调度必须平滑适配官方预算 \`${cfg.evalFullBudget}s\`。
${extraRulesMd}

## 强制配对 A/B 自测验证
\`\`\`bash
${selfTestCmd}
\`\`\`
${gbestTestCmd ? `请与当前全局冠军在相同自测预算下做配对对比（\`${gbestTestCmd}\`），做 1–2 轮精修确认净优势。` : ""}

${formatFinishInstruction(resultFile, AGENT_OUTPUT_SCHEMA, opts.inlineJsonRequired)}
`;
}

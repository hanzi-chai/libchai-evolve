/**
 * 问题无关的中文科研提示词构建器（prompts.ts）：
 * - 零领域先验：绝不提及任何特定问题的算法技巧、变量类型或目标细节；
 * - 聚焦三件事：明确只读与可写边界、亮出宿主机全部可用异构资源与外部求解器、给出清晰的算子协议与科学证伪纪律。
 */

import type { FabricTelemetry } from "./compute-fabric.ts";
import { summarizeCapabilities } from "./env-probe.ts";
import type { EnvCapabilities, LoadedProblem, ResearchTicket } from "./types.ts";
import { formatDuration, formatObjective } from "./utils.ts";

export const SCOUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    insights_summary: { type: "string", description: "问题结构、规模、复杂度与关键瓶颈的精炼中文总结" },
    diagnose_tool_path: { type: "string", description: "自建只读诊断脚本的绝对路径（位于 run_dir/tools/）" },
    initial_tickets: {
      type: "array",
      minItems: 2,
      maxItems: 6,
      items: {
        type: "object",
        properties: {
          role: { type: "string", enum: ["generator", "recombiner", "refiner", "analyst"] },
          title: { type: "string", description: "简短中文工单标题（4-18字）" },
          hypothesis: { type: "string", description: "核心数学/算法假说与选型理由（1-3句中文）" },
          target_hardware: { type: "string", enum: ["cpu", "gpu", "external_solver", "hybrid"] },
          priority: { type: "string", enum: ["high", "medium", "low"] },
        },
        required: ["role", "title", "hypothesis", "target_hardware", "priority"],
        additionalProperties: false,
      },
    },
  },
  required: ["insights_summary", "diagnose_tool_path", "initial_tickets"],
  additionalProperties: false,
};

export const SPECIALIST_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    outcome: {
      type: "string",
      enum: ["registered_operator", "falsified", "failed"],
      description: "若已构建并通过自测返回 registered_operator；若快速探测已证伪假说返回 falsified",
    },
    operator_dir: { type: "string", description: "产出算子目录绝对路径（outcome=registered_operator 时必填）" },
    summary: { type: "string", description: "实测证据、核心机制或证伪原因（2-4句中文）" },
    insights_appendix: { type: "string", description: "建议追加到 knowledge/insights.md 的精炼客观事实" },
  },
  required: ["outcome", "summary"],
  additionalProperties: false,
};

export const CHIEF_SCIENTIST_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    diagnosis: { type: "string", description: "对当前盆地枯竭状态、各算子归因与硬件利用率的诊断（2-4句中文）" },
    insights_updated: { type: "boolean", description: "是否已更新 knowledge/insights.md" },
    retire_operators: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          reason: { type: "string" },
        },
        required: ["id", "reason"],
        additionalProperties: false,
      },
    },
    new_tickets: {
      type: "array",
      maxItems: 4,
      items: {
        type: "object",
        properties: {
          role: { type: "string", enum: ["generator", "recombiner", "refiner", "analyst"] },
          title: { type: "string" },
          hypothesis: { type: "string" },
          parent_operator_id: {
            type: "string",
            description: "可选：若基于现有算子目录微创进化/消融/硬件提速，填其 ID；全新范式工单留空",
          },
          target_hardware: { type: "string", enum: ["cpu", "gpu", "external_solver", "hybrid"] },
          priority: { type: "string", enum: ["high", "medium", "low"] },
        },
        required: ["role", "title", "hypothesis", "target_hardware", "priority"],
        additionalProperties: false,
      },
    },
  },
  required: ["diagnosis", "insights_updated", "retire_operators", "new_tickets"],
  additionalProperties: false,
};

const OPERATOR_PROTOCOL_SPEC = `## 异构算子统一协议（manifest.json + CLI）

每个算子是独立目录 \`<run_dir>/operators/<op_id>/\`，**不限语言、不限文件数、无代码行数硬上限**（可自由使用多核 Rust/Cargo、C++、Python \`.venv\`、GPU 加速库、CP-SAT/MIP/MaxSAT/SMT 等任意已探测到的工具；公共底层内核建议沉淀至 \`<run_dir>/shared/\` 跨算子复用）。

目录内必须包含 \`manifest.json\`：
\`\`\`json
{
  "id": "简短英文标识(字母数字下划线连字符)",
  "name": "简短中文算子名",
  "role": "generator | recombiner | refiner | analyst",
  "runtime": "rust | cpp | python | shell | binary",
  "description": "一句话说明核心原理",
  "buildCmd": ["可选构建命令，如 cargo build --release 或 rustc ..."],
  "entryCmd": ["运行命令，Python 算子首项统一写 \"{python}\" 自动解析为探测到的托管解释器"],
  "resources": { "minCores": 1, "maxCores": 4, "gpuSlots": 0, "memoryMB": 512 },
  "supports": { "init": true, "initMate": false, "poolDir": false, "certificates": true }
}
\`\`\`

框架执行算子时统一传入以下 CLI 参数（请务必解析并严格在 \`--budget\` 秒前写出 \`--output\` 正常退出）：
\`--data-dir <dir> --budget <secs> --cores <k> --gpu <0|1> --seed <u64> --output <file> --meta <meta.json> [--init <p1>] [--init-mate <p2>] [--pool-dir <active_pool_dir>]\`

推荐写出 \`--meta <meta.json>\`：
\`\`\`json
{
  "elapsed_secs": 12.3,
  "reported_objective": 0.123,
  "certificate": "improved | proven_infeasible | stagnated",
  "certificate_scope": "可选，精确子问题/邻域签名",
  "metrics": {
    "outer_moves_per_sec": 12345.0,
    "candidate_evals_per_sec": 12000000.0,
    "stagnant_fraction": 0.25
  }
}
\`\`\`
- 强烈建议在 \`metrics\` 中客观上报实际吞吐（外层迭代速 \`outer_moves_per_sec\` / 候选评估速 \`candidate_evals_per_sec\`）与尾段停滞占比（\`stagnant_fraction\`），供首席科学家诊断内核性能瓶颈；
- 当精确求解器（如 CP-SAT/MIP/MaxSAT/分支定界）数学证明在所选子空间/双亲域内严格不存在更优解时，请返回 \`"certificate": "proven_infeasible"\`，框架将立刻剪除该枯竭方向并自动将算力转向探索新盆地。`;

export function buildScoutPrompt(opts: {
  problem: LoadedProblem;
  env: EnvCapabilities;
  runDir: string;
  wallBudgetSecs: number;
  importedSummary: string;
}): string {
  return `你是 **libchai-evolve v4** 异构运筹自治实验室的首席侦察科学家（Scout）。
本次任务的唯一终极目标是：在总墙钟预算 **${formatDuration(opts.wallBudgetSecs)}** 与给定宿主机全部算力内，找到通过官方评分器独立验算的极致最优解（目标：\`${opts.problem.objective.direction} ${opts.problem.objective.name}\`）。

## 只读问题资产（严禁修改）
- 问题定义：\`${opts.problem.problemMdPath}\`
- 官方评分模块：\`${opts.problem.scorerPath}\`
- 问题数据目录：\`${opts.problem.dataDir}\`
- 客观验算命令：\`bun src/cli.ts score ${opts.problem.name} <solution_path>\`

## 宿主机实测硬件与外部工具能力清单
${summarizeCapabilities(opts.env)}
（完整 JSON 位于 \`${opts.runDir}/env_capabilities.json\`）

## 可写工作目录
- 活体科学笔记：\`${opts.runDir}/knowledge/insights.md\`
- 自建只读诊断工具目录：\`${opts.runDir}/tools/\`
- 跨算子共享内核目录：\`${opts.runDir}/shared/\`
${opts.importedSummary ? `\n## 跨运行客观导入摘要\n${opts.importedSummary}\n` : ""}
## 你的任务
1. 仔细阅读 \`PROBLEM.md\`、\`score.ts\` 与数据文件，用脚本定量剖析问题规模、决策变量结构、耦合图/稀疏性、目标值类型（整数/浮点）与内禀评估耗时。
2. 善用宿主机已探测到的工具（Python 科学库、外部数学求解器、GPU 等）做快速只读探测，尽可能估算可行下界或发现结构分解机会。
3. 撰写简洁高密度的中文研究笔记 \`${opts.runDir}/knowledge/insights.md\`，并在 \`${opts.runDir}/tools/\` 下建立一个可复用的只读诊断脚本（绝不修改官方 \`score.ts\`）。
4. 设计首批 **2～5 张正交研发工单（\`initial_tickets\`）**：
   - 至少包含 1 个强力冷启动 \`generator\`，以及互补的 \`refiner\` / \`recombiner\`；
   - 主动规划如何同时利用好探测到的多核 CPU、外部数学求解器与 GPU（若 GPU 可用，规划适配 GPU 特性的正交算子，避免算力闲置）。
   - 严格按输出 JSON Schema 返回结果。`;
}

export function buildSpecialistPrompt(opts: {
  problem: LoadedProblem;
  env: EnvCapabilities;
  runDir: string;
  ticket: ResearchTicket;
  operatorId: string;
  operatorDir: string;
  telemetry: FabricTelemetry;
  bestSolutionPath: string | null;
}): string {
  const bestStr =
    opts.telemetry.bestObjective !== null
      ? `${formatObjective(opts.telemetry.bestObjective)}（文件：\`${opts.bestSolutionPath ?? "-"}\`）`
      : "暂无有效解";
  const parentNote = opts.ticket.parentOperatorId
    ? `- **继承父算子**：\`${opts.ticket.parentOperatorId}\`（父算子源码已预复制到 \`${opts.operatorDir}\`；请在继承其已验证高速内核/数据结构基础上执行单假说微创进化、消融或提速，并确保 \`manifest.json\` 的 \`id\` 为 \`"${opts.operatorId}"\`，切忌从零退化重写）\n`
    : "";
  return `你是 **libchai-evolve v4** 异构运筹自治实验室的专家研发科学家（Specialist）。

## 本次研发工单（\`${opts.ticket.id}\`）
- **目标角色**：\`${opts.ticket.role}\`
- **工单标题**：${opts.ticket.title}
- **核心假说**：${opts.ticket.hypothesis}
- **目标算力形态**：\`${opts.ticket.targetHardware}\`
- **目标算子目录**：\`${opts.operatorDir}\`（\`manifest.json\` 中 \`id\` 必须填 \`"${opts.operatorId}"\`）
${parentNote}

## 当前实况快照
- 优化目标：\`${opts.problem.objective.direction} ${opts.problem.objective.name}\` | 当前全局最优：${bestStr}
- 活跃宏观盆地数：${opts.telemetry.macroBasinCount} | 待抛光前沿：${opts.telemetry.frontierCount} | 盆地未枯竭鲜度 Φ：${opts.telemetry.freshnessPhi.toFixed(2)} | 已证毕枯竭证书：${opts.telemetry.exhaustedCertificates}
- 剩余总墙钟：${formatDuration(opts.telemetry.remainingSecs)}
- 活体科学笔记（请先阅读）：\`${opts.runDir}/knowledge/insights.md\`
- 共享内核目录（可复用或沉淀公共底层）：\`${opts.runDir}/shared/\`
- 活跃盆地代表解目录（只读参考）：\`${opts.runDir}/basins/active_pool/\`
- 只读问题包（严禁修改）：\`${opts.problem.problemDir}\`（验算命令：\`bun src/cli.ts score ${opts.problem.name} <sol>\`）

## 宿主机可用硬件与工具链
${summarizeCapabilities(opts.env)}

${OPERATOR_PROTOCOL_SPEC}

## 科学研发纪律
1. **先快证、后工程化**：鼓励先用 5～15 秒交互式小实验验证核心假说（例如测试外部求解器子问题收敛速度、GPU 松弛或新搜索机制是否真有增益）。若实验清晰证伪该假说，**诚实返回 \`outcome: "falsified"\` 并将客观证据写进 \`insights_appendix\`**，绝不强行凑合提交无效算子！
2. **精确求解与发证类算子的双轨验收标准**：对于使用外部数学求解器或精确算法并声明 \`supports.certificates = true\` 的 \`refiner\` / \`recombiner\`，满足以下**任一条件**即具注册价值：
   - （提分轨）在留出亲本与等算力对照中实现严格改进；或
   - （发证剪枝轨）能在单次合理预算内对一个非平凡、数学边界清晰的子空间/邻域稳定完成求解，经独立核验零误判后准确返回 \`"certificate": "proven_infeasible"\` 与 \`"certificate_scope"\`（这类算子在 ComputeFabric 扫遍活跃盆地发证后会自动停派、零额外算力浪费，并把精确枯竭信号喂给鲜度 Φ）。仅当其在预算内既无法提分、也大多超时未证毕（无法稳定发证）时，才应判为 \`falsified\`。
3. **充分压榨目标硬件**：若 \`targetHardware\` 为 \`cpu\` 或 \`external_solver\`，合理使用多线程并发与精确数学建模；若为 \`gpu\`，充分向量化/批处理发挥 GPU 并发优势并设置合理的 \`resources.gpuSlots = 1\`。
4. **交付前必须端到端自测**：亲自运行构建命令、按统一 CLI 跑一次短时测试并用 \`bun src/cli.ts score ${opts.problem.name} <out>\` 验证产出解 100% 合法（或纯发证算子写出合法 \`--meta\` 证书），确认退出干净、无硬编码临时路径后返回 \`outcome: "registered_operator"\`。`;
}

export function buildChiefScientistPrompt(opts: {
  problem: LoadedProblem;
  env: EnvCapabilities;
  runDir: string;
  triggerReason: string;
  telemetry: FabricTelemetry;
  tickets: ResearchTicket[];
}): string {
  const fmtRate = (n?: number | null) => {
    if (n === undefined || n === null || !Number.isFinite(n) || n <= 0) return "-";
    if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
    if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
    return n.toFixed(0);
  };
  const opRows = opts.telemetry.operators
    .map((o) => {
      const rate = o.discountedCost > 0 ? (o.discountedReward / o.discountedCost).toExponential(2) : "0";
      const owned = opts.telemetry.ownedBasinsByOrigin[o.manifest.id] ?? 0;
      const ds = `${o.downstreamRecords ?? 0}/${o.downstreamMacroBasins ?? 0}/${o.downstreamImprovements ?? 0}`;
      const stag =
        o.lastStagnantFraction !== undefined && o.lastStagnantFraction !== null
          ? `${(o.lastStagnantFraction * 100).toFixed(0)}%`
          : "-";
      const perf = `${fmtRate(o.lastOuterRate)}/${fmtRate(o.lastCandidateRate)}/${stag}`;
      return `| \`${o.manifest.id}\` | ${o.manifest.name} | \`${o.manifest.role}\` | \`${o.parentOperatorId ?? "-"}\` | ${o.manifest.resources.minCores}-${o.manifest.resources.maxCores}c/${o.manifest.resources.gpuSlots}g | ${o.retired ? "已淘汰" : "活跃"} | ${o.runs}(${o.validRuns}) | ${o.records}/${o.newMacroBasins}/${o.improvements}/${o.certificatesIssued} | ${ds} (现占${owned}盆) | ${perf} | ${formatObjective(o.bestObjective)} | ${rate} | ${o.totalCpuSecs.toFixed(0)}s/${o.totalGpuSecs.toFixed(0)}s |`;
    })
    .join("\n");

  const recentTickets = opts.tickets
    .slice(-10)
    .map((t) => `- [${t.status}] \`${t.id}\` (${t.role}/${t.targetHardware}${t.parentOperatorId ? `/继承:${t.parentOperatorId}` : ""}) ${t.title}：${t.summary ?? t.hypothesis}`)
    .join("\n");

  return `你是 **libchai-evolve v4** 异构运筹自治实验室的首席科学家（Chief Scientist）。

## 唤醒事件
- **触发原因**：${opts.triggerReason}
- **墙钟进度**：已用 ${formatDuration(opts.telemetry.elapsedSecs)} / 剩余 ${formatDuration(opts.telemetry.remainingSecs)}
- **当前最优**：\`${opts.problem.objective.direction} ${opts.problem.objective.name}\` = **${formatObjective(opts.telemetry.bestObjective)}**
- **BasinGraph 态势**：宏观盆地=${opts.telemetry.macroBasinCount} | 前沿缓冲=${opts.telemetry.frontierCount} | 未枯竭鲜度 Φ=**${opts.telemetry.freshnessPhi.toFixed(2)}** | 精确不可行证书=${opts.telemetry.exhaustedCertificates}
- **GPU 通道**：可用槽位=${opts.telemetry.capacity.gpuSlots} | GPU 累计工作=${opts.telemetry.totalGpuSecs.toFixed(0)}s | 近期闲置=${opts.telemetry.gpuLaneIdleSecs.toFixed(0)}s

## 宿主机能力清单
${summarizeCapabilities(opts.env)}

## ComputeFabric 算子算力归因表
| ID | 名称 | 角色 | 父算子 | 资源 | 状态 | 运行(有效) | 直接(纪/盆/改/证) | 下游(纪/盆/改)｜现占盆 | 速率(外/候/停滞) | 最优 | 折扣回报率 | CPU/GPU 耗时 |
| --- | --- | --- | --- | --- | --- | ---: | --- | --- | --- | ---: | ---: | ---: |
${opRows || "| (暂无算子) | - | - | - | - | - | - | - | - | - | - | - | - |"}

## 近期研发工单记录
${recentTickets || "（暂无）"}

## 你的职责
1. 阅读并更新 \`${opts.runDir}/knowledge/insights.md\`（只写基于实测数据的客观科学结论与反驳记录，保持精炼）。
2. 审视算力归因表并淘汰真正冗余低效的算子（\`retire_operators\`）：
   - 评估上游 \`generator\` / \`recombiner\` 时，**必须结合「下游(纪/盆/改)｜现占盆」与折扣回报率综合判断**，切勿仅因其直接战果为 \`0/0/0/0\` 就误杀正在源头输送高潜力宏观盆地的上游算子；
   - 评估精确发证算子（\`supports.certificates = true\`）时，应同时计入其「证书」产出——已证毕全部活跃盆地的发证算子会自动停派且不消耗额外算力，仅在出现新盆地或新纪录时自动复检。
3. 针对真实瓶颈签发 **1～3 张高杠杆新工单（\`new_tickets\`）**：
   - **支持谱系微创进化（\`parent_operator_id\`）**：若某活跃冠军算子思路有效但受限于吞吐偏低（参考「速率(外/候/停滞)」列）、单局部策略卡死或缺少某一精确/热力学模块，**请填写 \`parent_operator_id\` 继承其目录**，让研发专家直接在其高效内核基础上做微架构提速、单假说增量升级或消融，避免重复造轮子或从零重写降速；若要开拓全新硬件或全新数学范式，则 \`parent_operator_id\` 留空。
   - 若 **Φ 极低（当前宏观盆地已被精修/重组算子证毕枯竭）**：优先签发**全新范式的 \`generator\`** 或**跨盆地结构重表述**工单，绝不继续在死盆地原地打转；
   - 若 **存在可用且长期闲置的硬件通道（如 GPU 或外部求解器）**：思考该硬件通道在该问题上的独特正交价值并签发工单；
   - 若 **新宏观盆地不断涌现但精修不足**：签发更强或更精确的 \`refiner\` / \`recombiner\` 工单。
   - 严格按输出 JSON Schema 返回结果。`;
}

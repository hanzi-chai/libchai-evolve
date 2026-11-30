/** Diagnostic-driven prompt builders for Divergence, Cross-Island Migration, and Grand Synthesis. */

import path from "node:path";
import type { IslandDB } from "./archive.ts";
import { evaluateCoachingRules, renderSelfTestCommand } from "./problem.ts";
import type { ImeProblemSpec, Individual, IslandSpec, SynthesisSpec } from "./types.ts";

export const AGENT_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    candidate_path: {
      type: "string",
      description: "Path to the written candidate file",
    },
    algorithm_name: {
      type: "string",
      description: "Short descriptive name of this candidate (3-8 words)",
    },
    hypothesis: {
      type: "string",
      description: "Core hypothesis tested in this generation",
    },
    key_mechanisms: {
      type: "array",
      items: { type: "string" },
      description: "3-6 concrete mechanisms implemented",
    },
    self_test_metric: {
      type: "number",
      description: "Primary objective metric observed in your quick self-test",
    },
    notes: {
      type: "string",
      description: "Brief lessons learned, bottlenecks noticed, or next-step ideas",
    },
  },
  required: [
    "candidate_path",
    "algorithm_name",
    "hypothesis",
    "key_mechanisms",
    "self_test_metric",
  ],
  additionalProperties: false,
};

function buildCoachingBlock(
  db: IslandDB,
  parent: Individual | null,
  migrant: Individual | null,
): string {
  const hints: string[] = [];
  if (!parent || !parent.valid) {
    return "- No valid parent yet: prioritize producing a clean, valid candidate that beats the baseline.";
  }

  for (const msg of evaluateCoachingRules(db.problem, parent.metrics, db.globalMaxMetrics())) {
    hints.push(`- ${msg}`);
  }

  const softLimit = db.problem.policy.codeLineSoftLimit;
  if (softLimit && parent.codeLines > softLimit) {
    hints.push(
      `- **代码膨胀警告（父代 ${parent.codeLines} 行 > 建议上限 ${softLimit} 行）**：严禁继续在臃肿代码上机械堆砌新算子！请先重构瘦身、消融并删除低效或重叠的算子，保持代码简洁高效。`,
    );
  }

  if (migrant?.valid) {
    hints.push(
      `- **跨岛启发（非模板复制）**：迁入者 \`${migrant.id}\`（${migrant.algorithmName}，${db.formatBriefMetrics(migrant)}，${migrant.codeLines} 行）来自不同范式（\`${migrant.islandSlug}\`）。` +
        "切勿照搬迁入者的整套主循环骨架或相位常数，只吸收其 1–2 个与本岛互补的核心机制！",
    );
  }

  if (hints.length === 0) {
    hints.push(
      "- Parent is strong and balanced. Inspect the exact diagnostics below to identify remaining bottlenecks or hotspots.",
    );
  }
  return hints.join("\n");
}

function formatIslandHistory(db: IslandDB, islandIdx: number): string {
  const hist = db.islandHistory(islandIdx);
  if (hist.length === 0) return "None (Generation 1).";
  return hist
    .slice(-5)
    .map((h) =>
      h.valid
        ? `- Gen ${h.generation} \`${h.id}\` (${h.algorithmName}): ${db.formatBriefMetrics(h)} | hyp: ${h.hypothesis.slice(0, 120)}`
        : `- Gen ${h.generation} \`${h.id}\`: FAILED (${h.error.slice(0, 120)})`,
    )
    .join("\n");
}

function formatFinishInstruction(resultFile: string, inlineJsonRequired: boolean): string {
  if (!inlineJsonRequired) {
    return (
      "When finished, return your final structured JSON summary conforming to the provided output schema " +
      `(and ensure \`${path.dirname(resultFile)}\` contains your finalized candidate file).`
    );
  }
  return `## Final Output Contract (REQUIRED)
After your final self-test succeeds, do BOTH:
1. Write a JSON summary matching the schema below to \`${resultFile}\`, AND
2. End your final response with a single fenced \`\`\`json ... \`\`\` block containing that exact JSON object:
\`\`\`json
${JSON.stringify(AGENT_OUTPUT_SCHEMA, null, 2)}
\`\`\``;
}

function formatImeProfile(ime?: ImeProblemSpec): string {
  if (!ime) return "";
  const lines: string[] = ["## IME Problem Structure"];
  const { min, max, disjointByLength, notes } = ime.codeLength;
  const maxSlots = ime.alphabetSize ** max;
  lines.push(
    `- **Code Space**: length ${min}..${max} over ${ime.alphabetSize} keys (max-length space = ${maxSlots.toLocaleString("en-US")} slots; ` +
      `${disjointByLength === true ? "disjoint across code lengths" : disjointByLength === false ? "shared/prefix-coupled across lengths" : "see spec"})` +
      (notes ? ` — ${notes}` : ""),
  );
  if (ime.corpusSize !== undefined) {
    lines.push(`- **Corpus Size**: ${ime.corpusSize.toLocaleString("en-US")} entries`);
  }
  if (ime.decisionVariables.length > 0) {
    lines.push("- **Decision Variables & Coupling**:");
    for (const v of ime.decisionVariables) {
      const cpl = v.coupledWith?.length ? ` [coupled with: ${v.coupledWith.join(", ")}]` : "";
      lines.push(`  - \`${v.name}\` (${v.kind})${cpl}: ${v.description}`);
    }
  }
  if (ime.objectives.length > 0) {
    lines.push("- **Objective Components**:");
    for (const o of ime.objectives) {
      const w = o.weight !== undefined ? ` (weight=${o.weight})` : "";
      lines.push(`  - \`${o.name}\` (${o.kind})${w}: ${o.description}`);
    }
  }
  if (ime.constraints?.length) {
    lines.push(`- **Hard Constraints**: ${ime.constraints.join("; ")}`);
  }
  return "\n" + lines.join("\n") + "\n";
}

export function buildIslandPrompt(opts: {
  db: IslandDB;
  spec: IslandSpec;
  generation: number;
  candidatePath: string;
  resultFile: string;
  parent: Individual | null;
  migrant: Individual | null;
  migrationReason: string;
  selfTestBudget: number;
  evalFullBudget: number;
  inlineJsonRequired: boolean;
}): string {
  const { db, spec, generation, candidatePath, resultFile, parent, migrant, migrationReason } = opts;
  const problem = db.problem;
  const obj = problem.objective;
  const ideasMd =
    spec.keyIdeas.length > 0
      ? spec.keyIdeas.map((i) => `  - ${i}`).join("\n")
      : "  - Explore high-leverage improvements for this paradigm.";
  const contextMd =
    problem.contextFiles.length > 0
      ? problem.contextFiles.map((f) => `- \`${f}\``).join("\n")
      : "- (none)";
  const immutableMd =
    problem.immutablePaths.length > 0
      ? problem.immutablePaths.map((p) => `\`${p}\``).join(", ")
      : "(baseline & evaluator files)";
  const extraRulesMd = problem.extraRules.map((r) => `- ${r}`).join("\n");

  const baseline = db.baseline();
  const baselineStr = baseline?.valid ? db.formatBriefMetrics(baseline) : "unknown";
  const gbest = db.globalBest();
  const gbestStr = gbest?.valid ? `\`${gbest.id}\` (${db.formatBriefMetrics(gbest)})` : "none yet";

  let boundNote = "";
  if (obj.lowerBound !== undefined) boundNote = ` (theoretical lower bound = **${obj.lowerBound}**)`;
  else if (obj.upperBound !== undefined) boundNote = ` (theoretical upper bound = **${obj.upperBound}**)`;

  const parentSection = parent
    ? `
## Primary Parent (Your Island's Reference)
- **ID**: \`${parent.id}\` | **Algorithm**: ${parent.algorithmName || parent.islandSlug}
- **Code File to Read**: \`${parent.codePath}\`
- **Official Score (budget=${opts.evalFullBudget}s)**: ${db.formatBriefMetrics(parent)}
- **Official Diagnostics**:
\`\`\`text
${parent.diagnosticsSummary}
\`\`\`
`
    : "";

  const migrantSection =
    migrant?.valid
      ? `
## Cross-Island Migrant Donor (${migrationReason})
- **ID**: \`${migrant.id}\` | **Island**: \`${migrant.islandSlug}\` | **Algorithm**: ${migrant.algorithmName}
- **Code File to Read**: \`${migrant.codePath}\`
- **Official Score**: ${db.formatBriefMetrics(migrant)}
- **Key Mechanisms**: ${migrant.keyMechanisms.length > 0 ? migrant.keyMechanisms.join(", ") : migrant.hypothesis}
- **Migrant Diagnostics**:
\`\`\`text
${migrant.diagnosticsSummary}
\`\`\`
`
      : "";

  let taskDirective: string;
  if (generation === 1) {
    taskDirective = `当前为 **第 1 代（范式发散）**。请基于参考基线 \`${problem.baselineFile}\` 的接口与高效底层数据结构，干净利落地实现本岛专属范式 **${spec.paradigm}**，目标是稳定且显著地超越基线。`;
  } else if (!migrant) {
    taskDirective = `当前为 **第 ${generation} 代（本岛独立深化与消融精修）**。本代不引入跨岛迁移，请深挖本岛主父代的诊断瓶颈，**坚持本岛独特范式**，优先做外科手术式的算法深化与冗余算子裁剪，严禁退化成千篇一律的多阶段缝合怪。`;
  } else {
    taskDirective = `当前为 **第 ${generation} 代（演化 + 跨岛定向交叉）**。请阅读主父代与跨岛迁入者的代码，精准定位主父代瓶颈，在**保持本岛范式主体与代码简洁性**的前提下，只吸收迁入者最有价值的 1–2 个正交机制，并用同预算 A/B 消融验证净收益。`;
  }

  const lineBudgetNote =
    problem.policy.codeLineSoftLimit || problem.policy.codeLineHardLimit
      ? `\n- **代码精简与反膨胀铁律（极其重要）**：建议将总代码行数控制在 **${problem.policy.codeLineSoftLimit ?? 2200} 行以内**${problem.policy.codeLineHardLimit ? `（**硬上限 ${problem.policy.codeLineHardLimit} 行，超出将直接被评测拦截失败**）` : ""}。遵守“加一删一”原则：新增机制前先清理无贡献或重叠的旧算子，切忌复制粘贴数千行代码叠加补丁！`
      : "";
  const parentSelfTestCmd = parent ? renderSelfTestCommand(problem, parent.codePath, opts.selfTestBudget) : "";
  const abGuidance = parentSelfTestCmd
    ? `- **必须做同预算配对 A/B 对照**：用相同预算与多种子对比你的新候选与主父代（\`${parentSelfTestCmd}\`），仅保留相对父代在多随机种子均值上确实有净收益的改动；切勿为单一短预算种子过拟合“急降温”！`
    : `- 检查诊断中的各分项指标，若发现明显瓶颈，做 1–2 轮定向精修并复测确认净提升。`;

  const selfTestCmd = renderSelfTestCommand(problem, candidatePath, opts.selfTestBudget);
  const finishBlock = formatFinishInstruction(resultFile, opts.inlineJsonRequired);

  return `${spec.title} — Generation ${generation}

You are an elite optimization researcher and engineer participating in an automated multi-island evolutionary search for **${problem.title}** (\`${problem.name}\`).

## Problem Overview
${problem.description}

- **Primary Objective**: **${obj.direction.toUpperCase()} \`${obj.metric}\`**${boundNote}
- **Essential Context Files (read first)**:
${contextMd}
- **Baseline Official Score (budget=${opts.evalFullBudget}s)**: ${baselineStr}
- **Current Global Champion across all islands**: ${gbestStr}
${formatImeProfile(problem.ime)}
## Your Island Niche
- **Island**: ${spec.title}
- **Paradigm**: ${spec.paradigm}
- **Mission**: ${spec.mission}
- **Design Ideas**:
${ideasMd}

## Task for Generation ${generation}
${taskDirective}

## Diagnostic Coaching Hints
${buildCoachingBlock(db, parent, migrant)}

## Recent History on This Island
${formatIslandHistory(db, spec.idx)}
${parentSection}${migrantSection}
## Hard Rules & Isolation Contract (CRITICAL — DO NOT VIOLATE)
1. **ONLY create/edit this single candidate file**: \`${candidatePath}\`
   - **DO NOT** modify any immutable/shared project files: ${immutableMd}
2. **Official Evaluation Budget**: The outer orchestrator will evaluate your candidate at \`budget=${opts.evalFullBudget}s\` (while your quick self-test uses \`${opts.selfTestBudget}s\`). Scale any time-dependent schedules cleanly to the runtime budget.${lineBudgetNote}
${extraRulesMd}

## Mandatory Self-Test & Paired A/B Refinement Loop
Before finishing, you MUST validate and benchmark \`${candidatePath}\` using the immutable evaluator:
\`\`\`bash
${selfTestCmd}
\`\`\`
- If compilation/validation fails, fix \`${candidatePath}\` and re-test.
${abGuidance}
- Keep your self-tests to the quick budget (\`${opts.selfTestBudget}s\`, at most 3–4 runs total); the outer orchestrator runs the full multi-seed official evaluation.

${finishBlock}
`;
}

export function buildSynthesisPrompt(opts: {
  db: IslandDB;
  synth: SynthesisSpec;
  candidatePath: string;
  resultFile: string;
  donors: Individual[];
  selfTestBudget: number;
  evalFullBudget: number;
  inlineJsonRequired: boolean;
}): string {
  const { db, synth, candidatePath, resultFile, donors } = opts;
  const problem = db.problem;
  const obj = problem.objective;
  const immutableMd =
    problem.immutablePaths.length > 0
      ? problem.immutablePaths.map((p) => `\`${p}\``).join(", ")
      : "(baseline & evaluator files)";
  const extraRulesMd = problem.extraRules.map((r) => `- ${r}`).join("\n");

  const donorsMd = donors
    .map(
      (d, idx) => `### Donor #${idx + 1}: \`${d.id}\` (${d.islandSlug} — ${d.algorithmName})
- **Code Path**: \`${d.codePath}\`
- **Official Score (budget=${opts.evalFullBudget}s)**: ${db.formatBriefMetrics(d)}
- **Key Mechanisms**: ${d.keyMechanisms.length > 0 ? d.keyMechanisms.join(", ") : d.hypothesis}
- **Diagnostics**:
\`\`\`text
${d.diagnosticsSummary}
\`\`\``,
    )
    .join("\n\n");

  const gbest = db.globalBest();
  const targetStr = gbest?.valid ? db.formatBriefMetrics(gbest) : "baseline";
  const selfTestCmd = renderSelfTestCommand(problem, candidatePath, opts.selfTestBudget);
  const finishBlock = formatFinishInstruction(resultFile, opts.inlineJsonRequired);

  return `${synth.title}

You are running the **Final Grand Synthesis Phase** of multi-island evolution for **${problem.title}** (\`${problem.name}\`).
Your goal is to **beat the current global champion (${targetStr})** by **${obj.direction}ing \`${obj.metric}\`**, combining complementary breakthroughs across independent islands.

## Synthesis Objective
- **Role**: ${synth.title}
- **Mission**: ${synth.mission}

## Top Diverse Island Champions to Synthesize
Read the source code of ALL donors below before designing your hybrid:

${donorsMd}

## Hard Rules & Isolation Contract
1. **ONLY create/edit**: \`${candidatePath}\` (never touch ${immutableMd}).
2. Scale all schedules cleanly to the official budget (\`${opts.evalFullBudget}s\`).${
    problem.policy.codeLineSoftLimit || problem.policy.codeLineHardLimit
      ? `\n3. **反代码膨胀铁律**：融合绝不是把多份代码直接拼接！请提炼最精炼的共享内核并裁剪冗余算子，目标控制在 **${problem.policy.codeLineSoftLimit ?? 2200} 行以内**${problem.policy.codeLineHardLimit ? `（硬上限 **${problem.policy.codeLineHardLimit} 行**，超出将被直接拒收）` : ""}。`
      : ""
  }
${extraRulesMd}

## Mandatory Self-Test & Verification
Test with:
\`\`\`bash
${selfTestCmd}
\`\`\`
Refine 1–2 times if needed to confirm your hybrid is clean, valid, and competitive.

${finishBlock}
`;
}

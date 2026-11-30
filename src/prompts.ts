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

  if (migrant?.valid) {
    hints.push(
      `- **CROSS-ISLAND HYBRIDIZATION**: Migrant \`${migrant.id}\` (${migrant.algorithmName}, ` +
        `${db.formatBriefMetrics(migrant)}) comes from a DIFFERENT paradigm (\`${migrant.islandSlug}\`). ` +
        "Do not copy it blindly — synthesize its strongest structural advantage into your island's paradigm!",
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

  const taskDirective =
    generation === 1
      ? `This is **Generation 1 (Paradigm Divergence)**. Build a genuinely strong, clean, high-performance implementation of **${spec.paradigm}** (using baseline \`${problem.baselineFile}\` as interface reference). Aim to decisively beat the baseline.`
      : `This is **Generation ${generation} (Evolution + Cross-Island Crossover)**. Read both your Primary Parent's file and the Cross-Island Migrant's file (if provided), diagnose the parent's exact bottleneck, and create a stronger successor that preserves your island's paradigm identity while absorbing the strongest ideas from the migrant.`;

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
2. **Official Evaluation Budget**: The outer orchestrator will evaluate your candidate at \`budget=${opts.evalFullBudget}s\` (while your quick self-test uses \`${opts.selfTestBudget}s\`). Scale any time-dependent schedules cleanly to the runtime budget.
${extraRulesMd}

## Mandatory Self-Test & Iterative Refinement Loop
Before finishing, you MUST validate and benchmark \`${candidatePath}\` using the immutable evaluator:
\`\`\`bash
${selfTestCmd}
\`\`\`
- If compilation/validation fails, fix \`${candidatePath}\` and re-test.
- Inspect the diagnostics and do **1 to 2 targeted refinement iterations** on \`${candidatePath}\` if you spot an obvious bottleneck or win, re-running the quick self-test to confirm improvement.
- Keep your self-tests to the quick budget (\`${opts.selfTestBudget}s\`, at most 3–4 runs total); the outer orchestrator runs the full official evaluation.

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
2. Scale all schedules cleanly to the official budget (\`${opts.evalFullBudget}s\`).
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

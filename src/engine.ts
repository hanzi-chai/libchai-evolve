/** Multi-Island Evolution Engine: supports both end-to-end CLI runs and step-by-step orchestration. */

import fs from "node:fs";
import path from "node:path";
import { IslandDB } from "./archive.ts";
import type { CLIBatchRunner } from "./backends.ts";
import { evaluateBatchCascade, loadBaselineStage1Value, runProblemEvaluator } from "./evaluator.ts";
import { getIslandSpecs } from "./problem.ts";
import { AGENT_OUTPUT_SCHEMA, buildIslandPrompt, buildSynthesisPrompt } from "./prompts.ts";
import type {
  AgentTask,
  Individual,
  ProblemConfig,
  RunSettings,
  SynthesisSpec,
} from "./types.ts";
import {
  RESULTS_DIR,
  ROOT_DIR,
  Semaphore,
  ensureDir,
  nowTimestamp,
  readJsonIfExists,
  runTimestampSlug,
  writeJsonAtomic,
} from "./utils.ts";

export interface RunOptions {
  problem: ProblemConfig;
  runName?: string;
  resumeDir?: string;
  baselineOverride?: string;
  numIslands?: number;
  generations?: number;
  defaultAgent: string;
  islandAgents?: string[];
  synthesisAgent?: string;
  agentSelfTestBudget?: number;
  evalStage1Budget?: number;
  evalFullBudget?: number;
  evalSeeds?: string;
  maxEvalConcurrency?: number;
  includeSynthesisPhase?: boolean;
  numSynthesisVariants?: number;
  recordToLedger?: boolean;
  syncBestToTarget?: boolean;
}

export interface PlannedBatch {
  runDir: string;
  phaseLabel: string;
  tasks: AgentTask[];
  individuals: Individual[];
}

function agentForIsland(cfg: RunSettings, idx: number): string {
  if (cfg.islandAgents.length > 0) {
    return cfg.islandAgents[idx % cfg.islandAgents.length];
  }
  return cfg.defaultAgent;
}

/** Initialize or resume a run directory and evaluate Phase 0 Baseline if needed. */
export async function initOrResumeRun(
  opts: RunOptions,
  log: (msg: string) => void = console.log,
): Promise<IslandDB> {
  const { problem } = opts;
  const problemResultsDir = path.join(RESULTS_DIR, problem.name);

  let db: IslandDB;
  if (opts.resumeDir) {
    const runDir = path.resolve(opts.resumeDir);
    if (!fs.existsSync(path.join(runDir, "state.json"))) {
      throw new Error(`Cannot resume: missing ${path.join(runDir, "state.json")}`);
    }
    db = IslandDB.load(runDir, problem);
    if (opts.generations !== undefined) {
      db.config.generations = Math.max(db.config.generations, opts.generations);
    }
    if (opts.defaultAgent) db.config.defaultAgent = opts.defaultAgent;
    if (opts.islandAgents?.length) db.config.islandAgents = opts.islandAgents;
    if (opts.synthesisAgent) db.config.synthesisAgent = opts.synthesisAgent;
    db.save();
    log(`Resumed run from ${runDir} (completed_generations=${db.completedGenerations})`);
  } else {
    const runName = opts.runName || runTimestampSlug();
    const runDir = path.join(problemResultsDir, runName);
    ensureDir(runDir);
    const specs = getIslandSpecs(problem, opts.numIslands);
    const islandAgents = opts.islandAgents ?? [];
    const synthesisAgent = opts.synthesisAgent || opts.defaultAgent;
    const agentsSummary =
      islandAgents.length > 0
        ? specs.map((s) => islandAgents[s.idx % islandAgents.length]).join(",")
        : opts.defaultAgent;

    const settings: RunSettings = {
      runName,
      problem: problem.name,
      baselineOverride: opts.baselineOverride,
      numIslands: specs.length,
      generations: opts.generations ?? 3,
      defaultAgent: opts.defaultAgent,
      islandAgents,
      synthesisAgent,
      agentsSummary,
      agentSelfTestBudget: opts.agentSelfTestBudget ?? problem.evaluator.selfTestBudget,
      evalStage1Budget: opts.evalStage1Budget ?? problem.evaluator.stage1Budget,
      evalFullBudget: opts.evalFullBudget ?? problem.evaluator.fullBudget,
      evalSeeds: opts.evalSeeds ?? problem.evaluator.fullSeeds,
      maxEvalConcurrency: opts.maxEvalConcurrency ?? problem.evaluator.maxEvalConcurrency,
      includeSynthesisPhase: opts.includeSynthesisPhase ?? true,
      numSynthesisVariants: opts.numSynthesisVariants,
      recordToLedger: opts.recordToLedger ?? true,
      syncBestToTarget: opts.syncBestToTarget ?? true,
    };
    db = new IslandDB(runDir, problem, settings, specs);
    db.save();
    log(
      `Started evolution '${runName}' on '${problem.name}' at ${runDir} | ` +
        `islands=${specs.length}, gens=${settings.generations}, agents=${agentsSummary}, ` +
        `budget=${settings.evalFullBudget}s, seeds=${settings.evalSeeds}`,
    );
  }

  // Phase 0: Baseline evaluation
  if (!db.baselineId) {
    const baseDir = path.join(db.runDir, "baseline");
    ensureDir(baseDir);
    const baselineSrc = db.config.baselineOverride
      ? path.resolve(problem.problemDir, db.config.baselineOverride)
      : problem.baselineFile;
    if (!fs.existsSync(baselineSrc)) {
      throw new Error(`Baseline file not found: ${baselineSrc}`);
    }
    const baseCode = path.join(baseDir, problem.candidateFilename);
    fs.copyFileSync(baselineSrc, baseCode);

    const sem0 = new Semaphore(1);
    if (db.config.evalStage1Budget > 0 && db.config.evalStage1Budget < db.config.evalFullBudget) {
      const { report: s1Rep } = await runProblemEvaluator({
        problem,
        candidatePath: baseCode,
        budget: db.config.evalStage1Budget,
        seeds: problem.evaluator.stage1Seeds,
        jsonOut: path.join(baseDir, "eval_stage1.json"),
        artifactOut: null,
        sem: sem0,
      });
      if (s1Rep.valid) {
        const mv = s1Rep.metrics?.[problem.objective.metric] ?? s1Rep[problem.objective.metric];
        log(`Baseline Stage 1 (${db.config.evalStage1Budget}s): ${problem.objective.metric}=${mv}`);
      }
    }

    const artOut = problem.evaluator.artifactFilename
      ? path.join(baseDir, problem.evaluator.artifactFilename)
      : null;
    const fullJson = path.join(baseDir, "eval_full.json");
    const { report: baseRep, summary: baseTxt } = await runProblemEvaluator({
      problem,
      candidatePath: baseCode,
      budget: db.config.evalFullBudget,
      seeds: db.config.evalSeeds,
      jsonOut: fullJson,
      artifactOut: artOut,
      sem: sem0,
    });

    const baseInd: Individual = {
      id: "baseline",
      generation: 0,
      islandIdx: -1,
      islandSlug: "baseline",
      role: "baseline",
      codePath: baseCode,
      agentName: "baseline",
      parentIds: [],
      migrantIds: [],
      valid: false,
      stage1Passed: true,
      error: "",
      algorithmName: `Baseline (${path.basename(baselineSrc)})`,
      hypothesis: "Starting baseline implementation",
      keyMechanisms: [],
      agentNotes: "",
      primaryMetric: null,
      metrics: {},
      codeLines: 0,
      diagnosticsSummary: "",
      evalJsonPath: fullJson,
      artifactPath: "",
      createdAt: nowTimestamp(),
    };
    db.populateFromEvalReport(baseInd, baseRep, baseTxt, fullJson, artOut);
    db.baselineId = baseInd.id;
    db.add(baseInd);
    db.syncChampionFiles(false);
    db.writeMarkdownReport();
    log(`Baseline Official (${db.config.evalFullBudget}s): ${db.formatBriefMetrics(baseInd)}`);
  }

  return db;
}

/** Plan generation `gen`: select parents & cross-island migrants, write prompts, persist plan JSON. */
export function planGeneration(
  db: IslandDB,
  gen: number,
  needsInlineJsonFn: (agentName: string) => boolean,
  log: (msg: string) => void = console.log,
): PlannedBatch {
  const tasks: AgentTask[] = [];
  const individuals: Individual[] = [];
  const genDir = path.join(db.runDir, `gen_${String(gen).padStart(2, "0")}`);
  ensureDir(genDir);

  for (const spec of db.specs) {
    const { parent, migrant, reason } = db.selectParentAndMigrant(spec.idx, gen);
    const agentName = agentForIsland(db.config, spec.idx);
    const indId = `g${String(gen).padStart(2, "0")}_i${spec.idx}_${spec.slug}`;
    const candDir = path.join(genDir, `island_${spec.idx}_${spec.slug}`);
    ensureDir(candDir);
    const candPath = path.join(candDir, db.problem.candidateFilename);
    const promptPath = path.join(candDir, "prompt.md");
    const resultFile = path.join(candDir, "agent_result.json");

    log(
      `  Island ${spec.idx} (${spec.slug}) [${agentName}]: parent=${parent?.id ?? "none"} | migrant=${migrant ? `${migrant.id} (${reason})` : "none"}`,
    );

    const prompt = buildIslandPrompt({
      db,
      spec,
      generation: gen,
      candidatePath: candPath,
      resultFile,
      parent,
      migrant,
      migrationReason: reason,
      selfTestBudget: db.config.agentSelfTestBudget,
      evalFullBudget: db.config.evalFullBudget,
      inlineJsonRequired: needsInlineJsonFn(agentName),
    });
    fs.writeFileSync(promptPath, prompt, "utf-8");

    tasks.push({
      taskId: indId,
      role: `G${gen} ${spec.title}`,
      agentName,
      prompt,
      promptPath,
      schema: AGENT_OUTPUT_SCHEMA,
      cwd: ROOT_DIR,
      workDir: candDir,
      candidatePath: candPath,
      resultFile,
    });

    individuals.push({
      id: indId,
      generation: gen,
      islandIdx: spec.idx,
      islandSlug: spec.slug,
      role: "island",
      codePath: candPath,
      agentName,
      parentIds: parent ? [parent.id] : [],
      migrantIds: migrant ? [migrant.id] : [],
      valid: false,
      stage1Passed: false,
      error: "",
      algorithmName: "",
      hypothesis: "",
      keyMechanisms: [],
      agentNotes: "",
      primaryMetric: null,
      metrics: {},
      codeLines: 0,
      diagnosticsSummary: "",
      evalJsonPath: "",
      artifactPath: "",
      createdAt: nowTimestamp(),
    });
  }

  const batch: PlannedBatch = {
    runDir: db.runDir,
    phaseLabel: `Generation ${gen}/${db.config.generations}: ${gen === 1 ? "Paradigm Divergence" : "Evolution & Cross-Island Migration"}`,
    tasks,
    individuals,
  };
  writeJsonAtomic(path.join(genDir, "plan.json"), {
    generation: gen,
    tasks: tasks.map(({ prompt: _omit, ...rest }) => rest),
    individuals,
  });
  return batch;
}

/** Ingest agent results from disk (`agent_result.json`) and run cascade evaluation for generation `gen`. */
export async function finishGeneration(
  db: IslandDB,
  gen: number,
  log: (msg: string) => void = console.log,
): Promise<Individual | null> {
  const genDir = path.join(db.runDir, `gen_${String(gen).padStart(2, "0")}`);
  const planRaw = readJsonIfExists<{ individuals: Individual[]; tasks: Array<Omit<AgentTask, "prompt">> }>(
    path.join(genDir, "plan.json"),
  );
  if (!planRaw) throw new Error(`Missing plan.json in ${genDir}`);

  const inds = hydrateIndividualsFromDisk(planRaw.individuals, planRaw.tasks);
  const baselineS1 = loadBaselineStage1Value(db);
  await evaluateBatchCascade({ db, candidates: inds, baselineStage1Val: baselineS1, log });

  db.completedGenerations = Math.max(db.completedGenerations, gen);
  db.save();
  db.writeMarkdownReport();

  const champ = db.globalBest();
  if (champ?.valid) {
    log(`=== End of Gen ${gen} | Global Champion: ${champ.id} (${db.formatBriefMetrics(champ)}) ===`);
  }
  return champ;
}

/** Plan final Grand Synthesis phase across top diverse island champions. */
export function planSynthesis(
  db: IslandDB,
  needsInlineJsonFn: (agentName: string) => boolean,
  log: (msg: string) => void = console.log,
): PlannedBatch | null {
  if (!db.config.includeSynthesisPhase || db.synthesisCompleted || db.specs.length < 2) {
    return null;
  }
  const donors = db.topDistinctParadigms(Math.min(3, db.specs.length));
  if (donors.length < 2) return null;

  log(
    "Synthesizing top diverse champions: " +
      donors.map((d) => `${d.id}(${db.formatBriefMetrics(d)})`).join(", "),
  );

  let synthSpecs: SynthesisSpec[] = [...db.problem.synthesisVariants];
  if (synthSpecs.length === 0) {
    synthSpecs = [
      {
        slug: "hybrid_best",
        title: "Grand Synthesis: Best-of-Islands Hybrid",
        mission: "Fuse the strongest speedups and optimization mechanisms from all donors.",
      },
    ];
  }
  if (db.config.numSynthesisVariants !== undefined) {
    synthSpecs = synthSpecs.slice(0, Math.max(1, db.config.numSynthesisVariants));
  }

  const synthAgent = db.config.synthesisAgent || db.config.defaultAgent;
  const synthRoot = path.join(db.runDir, "synthesis");
  ensureDir(synthRoot);

  const tasks: AgentTask[] = [];
  const individuals: Individual[] = [];

  synthSpecs.forEach((sp, vIdx) => {
    const indId = `synth_${vIdx}_${sp.slug}`;
    const candDir = path.join(synthRoot, indId);
    ensureDir(candDir);
    const candPath = path.join(candDir, db.problem.candidateFilename);
    const promptPath = path.join(candDir, "prompt.md");
    const resultFile = path.join(candDir, "agent_result.json");

    const prompt = buildSynthesisPrompt({
      db,
      synth: sp,
      candidatePath: candPath,
      resultFile,
      donors,
      selfTestBudget: db.config.agentSelfTestBudget,
      evalFullBudget: db.config.evalFullBudget,
      inlineJsonRequired: needsInlineJsonFn(synthAgent),
    });
    fs.writeFileSync(promptPath, prompt, "utf-8");

    tasks.push({
      taskId: indId,
      role: `Synthesis ${vIdx + 1}: ${sp.slug}`,
      agentName: synthAgent,
      prompt,
      promptPath,
      schema: AGENT_OUTPUT_SCHEMA,
      cwd: ROOT_DIR,
      workDir: candDir,
      candidatePath: candPath,
      resultFile,
    });

    individuals.push({
      id: indId,
      generation: db.config.generations + 1,
      islandIdx: 100 + vIdx,
      islandSlug: sp.slug,
      role: "synthesis",
      codePath: candPath,
      agentName: synthAgent,
      parentIds: [donors[0].id],
      migrantIds: donors.slice(1).map((d) => d.id),
      valid: false,
      stage1Passed: false,
      error: "",
      algorithmName: "",
      hypothesis: "",
      keyMechanisms: [],
      agentNotes: "",
      primaryMetric: null,
      metrics: {},
      codeLines: 0,
      diagnosticsSummary: "",
      evalJsonPath: "",
      artifactPath: "",
      createdAt: nowTimestamp(),
    });
  });

  const batch: PlannedBatch = {
    runDir: db.runDir,
    phaseLabel: "Final Phase: Grand Synthesis (Cross-Island Hybridization)",
    tasks,
    individuals,
  };
  writeJsonAtomic(path.join(synthRoot, "plan.json"), {
    tasks: tasks.map(({ prompt: _omit, ...rest }) => rest),
    individuals,
  });
  return batch;
}

/** Evaluate Grand Synthesis candidates and finalize the run. */
export async function finishSynthesis(
  db: IslandDB,
  log: (msg: string) => void = console.log,
): Promise<Individual | null> {
  const synthRoot = path.join(db.runDir, "synthesis");
  const planRaw = readJsonIfExists<{ individuals: Individual[]; tasks: Array<Omit<AgentTask, "prompt">> }>(
    path.join(synthRoot, "plan.json"),
  );
  if (!planRaw) return db.globalBest();

  const inds = hydrateIndividualsFromDisk(planRaw.individuals, planRaw.tasks);
  const baselineS1 = loadBaselineStage1Value(db);
  await evaluateBatchCascade({ db, candidates: inds, baselineStage1Val: baselineS1, log });

  db.synthesisCompleted = true;
  db.save();
  db.syncChampionFiles(db.config.syncBestToTarget);
  db.writeMarkdownReport();
  return db.globalBest();
}

function hydrateIndividualsFromDisk(
  individuals: Individual[],
  tasks: Array<Omit<AgentTask, "prompt">>,
): Individual[] {
  return individuals.map((ind, i) => {
    const task = tasks[i];
    const res = readJsonIfExists<Record<string, unknown>>(task.resultFile);
    if (res) {
      if (typeof res._error === "string" && res._error) {
        ind.error = res._error;
      }
      if (typeof res.algorithm_name === "string" && res.algorithm_name) {
        ind.algorithmName = res.algorithm_name;
      }
      if (typeof res.hypothesis === "string") ind.hypothesis = res.hypothesis;
      if (Array.isArray(res.key_mechanisms)) {
        ind.keyMechanisms = res.key_mechanisms.map(String);
      }
      if (typeof res.notes === "string") ind.agentNotes = res.notes;
      if (typeof res.candidate_path === "string" && !fs.existsSync(task.candidatePath)) {
        const rp = path.isAbsolute(res.candidate_path)
          ? res.candidate_path
          : path.resolve(ROOT_DIR, res.candidate_path);
        if (fs.existsSync(rp)) {
          fs.copyFileSync(rp, task.candidatePath);
        }
      }
    }
    return ind;
  });
}

/** End-to-end evolution loop driven by any CLI BatchRunner (Claude / Codex / DSH / Custom). */
export async function runEvolutionWithCLI(
  opts: RunOptions,
  runner: CLIBatchRunner,
  log: (msg: string) => void = console.log,
  phase: (name: string) => void = (n) => console.log(`\n=== ${n} ===`),
): Promise<IslandDB> {
  phase("Phase 0: Baseline Evaluation");
  const db = await initOrResumeRun(opts, log);

  for (let gen = db.completedGenerations + 1; gen <= db.config.generations; gen++) {
    const batch = planGeneration(db, gen, (a) => runner.needsInlineJson(a), log);
    phase(batch.phaseLabel);
    const outs = await runner.runBatch(batch.tasks);
    outs.forEach((out, i) => {
      if (!out.ok) {
        writeJsonAtomic(batch.tasks[i].resultFile, { _error: out.error, ...out.data });
      }
    });
    await finishGeneration(db, gen, log);
  }

  const synthBatch = planSynthesis(db, (a) => runner.needsInlineJson(a), log);
  if (synthBatch) {
    phase(synthBatch.phaseLabel);
    const outs = await runner.runBatch(synthBatch.tasks);
    outs.forEach((out, i) => {
      if (!out.ok) {
        writeJsonAtomic(synthBatch.tasks[i].resultFile, { _error: out.error, ...out.data });
      }
    });
    await finishSynthesis(db, log);
  }

  db.syncChampionFiles(db.config.syncBestToTarget);
  db.writeMarkdownReport();
  return db;
}

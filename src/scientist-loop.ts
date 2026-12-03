/**
 * 异步科学家研发双环与主控编排器（scientist-loop.ts）：
 * - 阶段 0：自动硬件探测（EnvProbe）+ 可选跨运行双产物导入（--import-runs）+ Scout 侦察；
 * - 主循环：ComputeFabric 全时满载运转 + 并发 Specialist 异步工单研发 + 事件驱动 Chief Scientist；
 * - 终局自然收束：按实测工单周期摊薄法则自动停止派生新研发工单，无拍脑袋 sprintRatio；
 * - 独立 solve 模式与实时中文归因报告 REPORT.md。
 */

import fs from "node:fs";
import path from "node:path";
import { invokeAgent, loadAgentsConfig, resolveAgentBackend } from "./backends.ts";
import { BasinGraph } from "./basin-graph.ts";
import { ComputeFabric, type FabricTelemetry } from "./compute-fabric.ts";
import { probeEnvironment, summarizeCapabilities } from "./env-probe.ts";
import { validateAndRegisterOperator } from "./operator.ts";
import { loadProblem } from "./problem.ts";
import {
  buildChiefScientistPrompt,
  buildScoutPrompt,
  buildSpecialistPrompt,
  CHIEF_SCIENTIST_SCHEMA,
  SCOUT_SCHEMA,
  SPECIALIST_SCHEMA,
} from "./prompts.ts";
import type {
  EnvCapabilities,
  LoadedProblem,
  OperatorRole,
  ResearchTicket,
  ResourceVector,
} from "./types.ts";
import {
  ensureDir,
  formatDuration,
  formatObjective,
  hashDirectoryContents,
  medianOf,
  readJsonIfExists,
  runTimestampSlug,
  writeJsonAtomic,
} from "./utils.ts";

export interface RunSessionOptions {
  repoRoot: string;
  problemName: string;
  wallBudgetSecs: number;
  coresOverride?: number;
  gpuOverride?: number;
  memoryOverrideMB?: number;
  agentName?: string;
  chiefAgentName?: string;
  agentConcurrency?: number;
  poolSize?: number;
  pythonPath?: string;
  importRuns?: string[];
  runName?: string;
  resumeDir?: string;
  /** 仅运行计算工厂（solve 模式），不调用 LLM Agent */
  solveOnly?: boolean;
  log?: (msg: string) => void;
}

interface ScientistPersistedState {
  version: number;
  problemName: string;
  startedAtMs: number;
  wallBudgetSecs: number;
  scoutCompleted: boolean;
  ticketSeq: number;
  operatorSeq: number;
  tickets: ResearchTicket[];
  ticketDurationsSecs: number[];
  chiefWakeCount: number;
  lastChiefWakeMs: number;
}

/** 扫描历史运行目录，客观收集经官方 score.ts 验算的解与按内容哈希去重的算子目录 */
async function importFromHistoricalRuns(opts: {
  importDirs: string[];
  problem: LoadedProblem;
  env: EnvCapabilities;
  runDir: string;
  basinGraph: BasinGraph;
  fabric: ComputeFabric;
  capacity: ResourceVector;
  totalWallBudgetSecs: number;
  remainingWallSecs: number;
  log: (msg: string) => void;
}): Promise<{ importedSolutions: number; importedOperators: number; summary: string }> {
  let importedSolutions = 0;
  let importedOperators = 0;
  const seenOpHashes = new Set<string>();
  const opNames: string[] = [];

  for (const rawDir of opts.importDirs) {
    const srcRun = path.resolve(rawDir);
    if (!fs.existsSync(srcRun)) {
      opts.log(`[导入警告] 历史运行目录不存在，已跳过：${srcRun}`);
      continue;
    }

    // 1) 收集历史解文件（同时兼容 v4 basins/solutions/*.sol 与旧版 solutions/*.txt 及 champion/*）
    const solCandidates: string[] = [];
    const scanDirs = [
      path.join(srcRun, "basins", "solutions"),
      path.join(srcRun, "basins", "active_pool"),
      path.join(srcRun, "solutions"),
      path.join(srcRun, "solutions", "active_pool"),
      path.join(srcRun, "champion"),
    ];
    for (const d of scanDirs) {
      if (!fs.existsSync(d)) continue;
      for (const f of fs.readdirSync(d)) {
        if (f.endsWith(".sol") || f.endsWith(".txt")) {
          solCandidates.push(path.join(d, f));
        }
      }
    }

    for (const solPath of solCandidates) {
      const score = await opts.problem.evaluate(solPath);
      if (!score.valid || score.objective === undefined) continue;
      const admit = await opts.basinGraph.admit({
        sourcePath: solPath,
        objective: score.objective,
        metrics: score.metrics,
        evalSecs: score.evalSecs,
        producerOperatorId: "imported",
        originOperatorId: "imported",
        elapsedSecs: 0,
      });
      if (admit.admitted || admit.placedInFrontier) importedSolutions += 1;
    }

    // 2) 收集历史 v4 算子目录（含 manifest.json），按内容哈希去重复制到 run_dir/imported/
    const opsDirs = [path.join(srcRun, "operators"), path.join(srcRun, "imported")];
    for (const opsDir of opsDirs) {
      if (!fs.existsSync(opsDir)) continue;
      for (const ent of fs.readdirSync(opsDir, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const srcOpDir = path.join(opsDir, ent.name);
        if (!fs.existsSync(path.join(srcOpDir, "manifest.json"))) continue;
        const hash = hashDirectoryContents(srcOpDir);
        if (seenOpHashes.has(hash)) continue;
        seenOpHashes.add(hash);

        const dstName = `imp_${String(importedOperators + 1).padStart(2, "0")}_${ent.name}`;
        const dstOpDir = path.join(opts.runDir, "imported", dstName);
        ensureDir(path.dirname(dstOpDir));
        fs.cpSync(srcOpDir, dstOpDir, { recursive: true });

        // 为防止跨运行 ID 冲突，给导入副本赋予唯一前缀 ID
        const manifestPath = path.join(dstOpDir, "manifest.json");
        try {
          const m = JSON.parse(fs.readFileSync(manifestPath, "utf-8")) as { id?: string; name?: string };
          m.id = dstName;
          m.name = `[导入] ${m.name ?? ent.name}`;
          fs.writeFileSync(manifestPath, JSON.stringify(m, null, 2), "utf-8");
        } catch {
          continue;
        }

        const bestSol = opts.basinGraph.getBestSolution();
        const valRes = await validateAndRegisterOperator({
          opDir: dstOpDir,
          problem: opts.problem,
          env: opts.env,
          smokeWorkDir: path.join(opts.runDir, "fabric", "smoke"),
          totalWallBudgetSecs: opts.totalWallBudgetSecs,
          remainingWallSecs: opts.remainingWallSecs,
          capacity: opts.capacity,
          initPath: bestSol?.filePath,
          poolDir: opts.basinGraph.activePoolDir,
          importedFrom: srcRun,
        });
        if (valRes.ok && valRes.operator) {
          opts.fabric.registerOperator(valRes.operator);
          importedOperators += 1;
          opNames.push(`${valRes.operator.manifest.id} (${valRes.operator.manifest.role})`);
          if (valRes.smokeRun?.score?.valid && valRes.smokeRun.score.objective !== undefined && valRes.smokeRun.outputPath) {
            await opts.basinGraph.admit({
              sourcePath: valRes.smokeRun.outputPath,
              objective: valRes.smokeRun.score.objective,
              metrics: valRes.smokeRun.score.metrics,
              evalSecs: valRes.smokeRun.score.evalSecs,
              producerOperatorId: valRes.operator.manifest.id,
              elapsedSecs: 0,
            });
          }
        } else {
          opts.log(`[导入跳过] 算子 ${ent.name} 冒烟未通过：${valRes.error}`);
        }
      }
    }
  }

  const notesPaths = opts.importDirs
    .map((d) => path.join(path.resolve(d), "knowledge", "insights.md"))
    .filter((p) => fs.existsSync(p));
  const summary =
    importedSolutions > 0 || importedOperators > 0
      ? `- 从 ${opts.importDirs.length} 个历史运行客观导入并经官方验算入池解 **${importedSolutions}** 个（当前最优=${formatObjective(opts.basinGraph.getBestObjective())}）\n` +
        `- 导入并通过协议冒烟校验的异构算子 **${importedOperators}** 个：${opNames.join("、") || "无"}\n` +
        `- 历史运行目录（可只读参考其历史最优解、诊断报告与 \`knowledge/insights.md\`）：${opts.importDirs.map((d) => `\`${path.resolve(d)}\``).join("、")}` +
        (notesPaths.length > 0 ? `\n- 历史科学笔记：${notesPaths.map((p) => `\`${p}\``).join("、")}` : "")
      : "";
  return { importedSolutions, importedOperators, summary };
}

/** 渲染并原子写出可读中文实时报告 REPORT.md */
export function writeRunReport(opts: {
  runDir: string;
  problem: LoadedProblem;
  env: EnvCapabilities;
  telemetry: FabricTelemetry;
  basinGraph: BasinGraph;
  tickets: ResearchTicket[];
}): string {
  const bState = opts.basinGraph.getState();
  const bestSol = opts.basinGraph.getBestSolution();
  const championDir = path.join(opts.runDir, "champion");
  if (bestSol && fs.existsSync(bestSol.filePath)) {
    ensureDir(championDir);
    fs.copyFileSync(bestSol.filePath, path.join(championDir, "best.sol"));
  }

  const lines: string[] = [
    `# ${opts.problem.title} — libchai-evolve v4 全资源求解报告`,
    "",
    `- **问题**：\`${opts.problem.name}\`（\`${opts.problem.objective.direction} ${opts.problem.objective.name}\`）`,
    `- **运行目录**：\`${opts.runDir}\``,
    `- **更新时间**：${opts.telemetry.updatedAt}`,
    `- **墙钟进度**：已用 ${formatDuration(opts.telemetry.elapsedSecs)} / 剩余 ${formatDuration(opts.telemetry.remainingSecs)}`,
    `- **算力包络**：${opts.telemetry.capacity.cpuCores} 核 CPU + ${opts.telemetry.capacity.gpuSlots} GPU 槽位 + ${opts.telemetry.capacity.memoryMB} MB RAM`,
    `- **累计消耗算力**：CPU ${opts.telemetry.totalCpuSecs.toFixed(0)} core-s | GPU ${opts.telemetry.totalGpuSecs.toFixed(0)} gpu-s | 调度总任务 ${opts.telemetry.totalDispatches} 次`,
    "",
    "## 全局最优战果（官方 `score.ts` 独立验算）",
    "",
    `- **全局最优目标**：**\`${formatObjective(bState.bestObjective)}\`**（解 ID：\`${bState.bestSolutionId ?? "-"}\`）`,
    `- **冠军解路径**：\`${bestSol ? path.join(championDir, "best.sol") : "-"}\``,
    `- **盆地图谱态势**：宏观盆地 ${bState.macroBasins.length} 个 | 待抛光前沿 ${bState.frontier.length} 个 | 未枯竭鲜度 Φ = ${opts.telemetry.freshnessPhi.toFixed(2)} | 精确不可行证书 ${opts.telemetry.exhaustedCertificates} 条`,
    `- **官方验算统计**：累计验算 ${bState.totalEvaluated} 次，入池 ${bState.totalAdmitted} 次（中位评分耗时 ${(opts.problem.measuredEvalSecs * 1000).toFixed(1)} ms）`,
  ];

  if (bestSol?.metrics && Object.keys(bestSol.metrics).length > 0) {
    const ms = Object.entries(bestSol.metrics)
      .map(([k, v]) => `\`${k}=${formatObjective(v)}\``)
      .join(" | ");
    lines.push(`- **最优解附加指标**：${ms}`);
  }

  if (bState.recordHistory.length > 0) {
    lines.push("", "### 全局最优收敛轨迹", "", "| 墙钟时刻 | 新最优目标 | 解 ID | 直接产出算子 | 源头造盆算子 |", "| ---: | ---: | --- | --- | --- |");
    for (const h of bState.recordHistory) {
      lines.push(
        `| ${formatDuration(h.elapsedSecs)} | **${formatObjective(h.objective)}** | \`${h.solutionId}\` | \`${h.producerOperatorId}\` | \`${h.originOperatorId}\` |`,
      );
    }
  }

  const formatRate = (n?: number | null) => {
    if (n === undefined || n === null || !Number.isFinite(n) || n <= 0) return "-";
    if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
    if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
    return n.toFixed(0);
  };

  lines.push(
    "",
    "## ComputeFabric 异构算子贡献与资源归因榜",
    "",
    "| 算子 ID | 名称 | 角色 | 父算子 | 资源 | 状态 | 阶梯(t0×2^k) | 运行(有效) | 直接(纪/盆/改/证) | 下游(纪/盆/改)｜现占盆 | 速率(外/候/停滞) | 最优 | 折扣回报率 | CPU/GPU 耗时 |",
    "| --- | --- | --- | --- | --- | --- | --- | ---: | --- | --- | --- | ---: | ---: | ---: |",
  );
  const sortedOps = [...opts.telemetry.operators].sort((a, b) => {
    const ra = a.discountedCost > 0 ? a.discountedReward / a.discountedCost : 0;
    const rb = b.discountedCost > 0 ? b.discountedReward / b.discountedCost : 0;
    return rb - ra;
  });
  for (const op of sortedOps) {
    const rate = op.discountedCost > 0 ? (op.discountedReward / op.discountedCost).toExponential(2) : "0";
    const curBudget = op.baseBudgetSecs * 2 ** op.budgetLevel;
    const owned = opts.telemetry.ownedBasinsByOrigin[op.manifest.id] ?? 0;
    const ds = `${op.downstreamRecords ?? 0}/${op.downstreamMacroBasins ?? 0}/${op.downstreamImprovements ?? 0}`;
    const stag =
      op.lastStagnantFraction !== undefined && op.lastStagnantFraction !== null
        ? `${(op.lastStagnantFraction * 100).toFixed(0)}%`
        : "-";
    const perf = `${formatRate(op.lastOuterRate)}/${formatRate(op.lastCandidateRate)}/${stag}`;
    lines.push(
      `| \`${op.manifest.id}\` | ${op.manifest.name} | \`${op.manifest.role}\` | \`${op.parentOperatorId ?? "-"}\` | ${op.manifest.resources.minCores}-${op.manifest.resources.maxCores}c/${op.manifest.resources.gpuSlots}g | ${op.retired ? "淘汰" : "活跃"} | ${op.baseBudgetSecs.toFixed(0)}s×2^${op.budgetLevel} (${curBudget.toFixed(0)}s) | ${op.runs}(${op.validRuns}) | ${op.records}/${op.newMacroBasins}/${op.improvements}/${op.certificatesIssued} | ${ds} (现占${owned}盆) | ${perf} | ${formatObjective(op.bestObjective)} | ${rate} | ${op.totalCpuSecs.toFixed(0)}s/${op.totalGpuSecs.toFixed(0)}s |`,
    );
  }

  if (opts.tickets.length > 0) {
    lines.push("", "## 科学家异步研发工单谱系", "", "| 工单 ID | 角色 | 目标硬件 | 状态 | 标题 | 结果摘要 |", "| --- | --- | --- | --- | --- | --- |");
    for (const t of opts.tickets) {
      lines.push(
        `| \`${t.id}\` | \`${t.role}\` | \`${t.targetHardware}\` | \`${t.status}\` | ${t.title} | ${(t.summary ?? t.hypothesis).replace(/\r?\n/g, " ").slice(0, 120)} |`,
      );
    }
  }

  lines.push("", "## 宿主机能力快照", "", summarizeCapabilities(opts.env), "");

  const reportPath = path.join(opts.runDir, "REPORT.md");
  fs.writeFileSync(reportPath, `${lines.join("\n")}\n`, "utf-8");
  return reportPath;
}

/** 启动一次完整的 All-in-Solution 异构全资源演化（或 solve-only 纯工厂冲刺） */
export async function runSession(opts: RunSessionOptions): Promise<{
  runDir: string;
  reportPath: string;
  bestObjective: number | null;
}> {
  const log = opts.log ?? ((m) => console.log(m));
  const problemsRoot = path.join(opts.repoRoot, "problems");
  const problem = await loadProblem(opts.problemName, problemsRoot);
  const env = await probeEnvironment({ repoRoot: opts.repoRoot, explicitPython: opts.pythonPath });

  const runDir = opts.resumeDir
    ? path.resolve(opts.resumeDir)
    : path.join(
        opts.repoRoot,
        "results",
        problem.name,
        opts.runName ?? `${opts.solveOnly ? "solve" : "run"}_${runTimestampSlug()}`,
      );
  ensureDir(runDir);
  ensureDir(path.join(runDir, "knowledge"));
  ensureDir(path.join(runDir, "tools"));
  ensureDir(path.join(runDir, "shared"));
  ensureDir(path.join(runDir, "operators"));

  writeJsonAtomic(path.join(runDir, "env_capabilities.json"), env);

  const capacity: ResourceVector = {
    cpuCores: Math.max(1, Math.min(opts.coresOverride ?? env.cpuCores, env.cpuCores)),
    gpuSlots: Math.max(0, Math.min(opts.gpuOverride ?? env.gpu.slots, env.gpu.slots)),
    memoryMB: Math.max(512, opts.memoryOverrideMB ?? Math.round(env.totalMemoryMB * 0.75)),
  };

  log(`=== libchai-evolve v4 启动：问题=${problem.name} (${problem.objective.direction} ${problem.objective.name}) ===`);
  log(summarizeCapabilities(env));
  log(`分配算力包络：${capacity.cpuCores} CPU 核 + ${capacity.gpuSlots} GPU 槽位 + ${capacity.memoryMB} MB RAM | 总墙钟=${formatDuration(opts.wallBudgetSecs)}`);
  log(`运行目录：${runDir}`);

  const startedAtMs = Date.now();
  const deadlineAtMs = startedAtMs + opts.wallBudgetSecs * 1000;

  const basinGraph = new BasinGraph({
    problem,
    dir: path.join(runDir, "basins"),
    maxMacroBasins: opts.poolSize ?? 16,
  });

  const fabric = new ComputeFabric({
    problem,
    env,
    basinGraph,
    workDir: path.join(runDir, "fabric"),
    capacity,
    startedAtMs,
    deadlineAtMs,
    log,
  });

  // 断点续跑时重新挂载 run_dir/operators 与 imported 中已有算子
  if (opts.resumeDir) {
    for (const sub of ["operators", "imported"]) {
      const dir = path.join(runDir, sub);
      if (!fs.existsSync(dir)) continue;
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const opDir = path.join(dir, ent.name);
        if (!fs.existsSync(path.join(opDir, "manifest.json"))) continue;
        const rankedReps = basinGraph.getRankedBasinReps();
        const res = await validateAndRegisterOperator({
          opDir,
          problem,
          env,
          smokeWorkDir: path.join(runDir, "fabric", "smoke"),
          totalWallBudgetSecs: opts.wallBudgetSecs,
          remainingWallSecs: Math.max(10, (deadlineAtMs - Date.now()) / 1000),
          capacity,
          initPath: rankedReps[0]?.best.filePath,
          initMatePath: rankedReps[1]?.best.filePath,
          poolDir: basinGraph.activePoolDir,
        });
        if (res.ok && res.operator) {
          fabric.registerOperator(res.operator);
          log(`  [续跑挂载] ${res.operator.manifest.id} (${res.operator.manifest.role}, t0=${res.operator.baseBudgetSecs}s)`);
        } else {
          log(`  [续跑跳过] ${ent.name} 冒烟未通过：${res.error}`);
        }
      }
    }
  }

  // 跨运行双产物导入（客观解 + 哈希去重算子）
  let importedSummary = "";
  if (opts.importRuns && opts.importRuns.length > 0) {
    const imp = await importFromHistoricalRuns({
      importDirs: opts.importRuns,
      problem,
      env,
      runDir,
      basinGraph,
      fabric,
      capacity,
      totalWallBudgetSecs: opts.wallBudgetSecs,
      remainingWallSecs: Math.max(10, (deadlineAtMs - Date.now()) / 1000),
      log,
    });
    importedSummary = imp.summary;
    if (importedSummary) log(importedSummary);
  }

  // 启动全时计算工厂（只要有导入算子，t=0 立刻开跑！）
  fabric.start();

  const statePath = path.join(runDir, "scientist_state.json");
  const sciState: ScientistPersistedState = readJsonIfExists<ScientistPersistedState>(statePath) ?? {
    version: 1,
    problemName: problem.name,
    startedAtMs,
    wallBudgetSecs: opts.wallBudgetSecs,
    scoutCompleted: false,
    ticketSeq: 0,
    operatorSeq: 0,
    tickets: [],
    ticketDurationsSecs: [],
    chiefWakeCount: 0,
    lastChiefWakeMs: startedAtMs,
  };
  const saveSci = () => writeJsonAtomic(statePath, sciState);

  const enqueueTickets = (
    rawList: Array<{
      role: OperatorRole;
      title: string;
      hypothesis: string;
      parent_operator_id?: string | null;
      target_hardware: "cpu" | "gpu" | "external_solver" | "hybrid";
      priority: "high" | "medium" | "low";
    }>,
  ) => {
    for (const item of rawList) {
      sciState.ticketSeq += 1;
      const parentId =
        typeof item.parent_operator_id === "string" && item.parent_operator_id.trim()
          ? item.parent_operator_id.trim()
          : undefined;
      sciState.tickets.push({
        id: `t_${String(sciState.ticketSeq).padStart(3, "0")}`,
        role: item.role,
        title: item.title,
        hypothesis: item.hypothesis,
        parentOperatorId: parentId,
        targetHardware: item.target_hardware,
        priority: item.priority,
        status: "pending",
        createdAtMs: Date.now(),
      });
    }
    saveSci();
  };

  if (opts.solveOnly) {
    log("[Solve-Only 模式] 纯计算工厂全速运转，不调用 Agent...");
    while (Date.now() < deadlineAtMs - 1500) {
      await new Promise((r) => setTimeout(r, 2000));
      writeRunReport({ runDir, problem, env, telemetry: fabric.getTelemetry(), basinGraph, tickets: sciState.tickets });
    }
    await fabric.stop(true);
    const reportPath = writeRunReport({
      runDir,
      problem,
      env,
      telemetry: fabric.getTelemetry(),
      basinGraph,
      tickets: sciState.tickets,
    });
    return { runDir, reportPath, bestObjective: basinGraph.getBestObjective() };
  }

  // 加载外部 Agent 后端配置
  const agentsCfg = loadAgentsConfig(opts.repoRoot);
  const specAgent = resolveAgentBackend(agentsCfg, opts.agentName);
  const chiefAgent = resolveAgentBackend(agentsCfg, opts.chiefAgentName ?? opts.agentName);
  const maxConcurrentAgents = Math.max(1, opts.agentConcurrency ?? 2);

  const loopAbort = new AbortController();
  const hardDeadlineTimer = setTimeout(() => loopAbort.abort(), Math.max(1000, deadlineAtMs - Date.now()));

  // 阶段 0：Scout 侦察与初始正交工单规划（由主 Agent / chiefAgent 负责全局侦察与顶层架构设计）
  if (!sciState.scoutCompleted && Date.now() < deadlineAtMs - 30_000) {
    log(`\n[阶段 0 · Scout] 调用主 Agent ${chiefAgent.name} 侦察问题结构与硬件能力...`);
    const scoutRes = await invokeAgent<{
      insights_summary: string;
      diagnose_tool_path: string;
      initial_tickets: Array<{
        role: OperatorRole;
        title: string;
        hypothesis: string;
        target_hardware: "cpu" | "gpu" | "external_solver" | "hybrid";
        priority: "high" | "medium" | "low";
      }>;
    }>({
      backend: chiefAgent.backend,
      prompt: buildScoutPrompt({
        problem,
        env,
        runDir,
        wallBudgetSecs: opts.wallBudgetSecs,
        importedSummary,
      }),
      schema: SCOUT_SCHEMA,
      cwd: opts.repoRoot,
      workDir: path.join(runDir, "agent_logs", "scout"),
      timeoutSecs: Math.min(900, Math.max(120, opts.wallBudgetSecs * 0.25)),
      signal: loopAbort.signal,
    });

    if (scoutRes.ok && scoutRes.data) {
      sciState.scoutCompleted = true;
      enqueueTickets(scoutRes.data.initial_tickets);
      log(`[Scout 完成] 耗时=${scoutRes.wallSecs.toFixed(1)}s | 生成首批工单 ${scoutRes.data.initial_tickets.length} 张`);
    } else {
      log(`[Scout 警告] 未正常返回（${scoutRes.error}），已写入兜底工单继续推进`);
      sciState.scoutCompleted = true;
      enqueueTickets([
        {
          role: "generator",
          title: "多核高性能冷启动造盆器",
          hypothesis: "先构建经 score.ts 验真的多核高速全局造盆器，建立首批高质量宏观盆地。",
          target_hardware: "cpu",
          priority: "high",
        },
        {
          role: "refiner",
          title: "精确/大邻域局部破壁精修器",
          hypothesis: "利用宿主机可用外部数学求解器或大邻域搜索，对入池精英盆地做定向精确破壁并输出不可行证书。",
          target_hardware: "external_solver",
          priority: "high",
        },
      ]);
    }
    writeRunReport({ runDir, problem, env, telemetry: fabric.getTelemetry(), basinGraph, tickets: sciState.tickets });
  }

  // 主循环：异步 Specialist 工单池 + 事件驱动 Chief Scientist + 自然终局摊薄收束
  const runningWorkers = new Set<Promise<void>>();
  let chiefRunning = false;
  let ticketsCompletedSinceChief = 0;
  let endgameAnnounced = false;

  // 断点续跑时安全收敛上次中断时处于 active 状态的工单：已注册算子的标为 completed，未完成的回退 pending
  if (opts.resumeDir) {
    const mountedIds = new Set(fabric.getOperators().map((o) => o.manifest.id));
    let recovered = 0;
    for (const t of sciState.tickets) {
      if (t.status !== "active") continue;
      const numStr = t.id.replace(/^t_/, "");
      const candidateOpId = `op_${numStr}_${t.role}`;
      if (mountedIds.has(candidateOpId)) {
        t.status = "completed";
        t.producedOperatorId = candidateOpId;
        t.completedAtMs = Date.now();
        recovered += 1;
      } else {
        t.status = "pending";
      }
    }
    if (recovered > 0) {
      ticketsCompletedSinceChief += recovered;
      saveSci();
      log(`[续跑恢复] 已自动接管并挂载 ${recovered} 张已完成工单对应算子`);
    }
  }

  const launchSpecialist = (ticket: ResearchTicket) => {
    ticket.status = "active";
    sciState.operatorSeq += 1;
    const opId = `op_${String(sciState.operatorSeq).padStart(3, "0")}_${ticket.role}`;
    const opDir = path.join(runDir, "operators", opId);
    ensureDir(opDir);
    if (ticket.parentOperatorId) {
      const parentOp = fabric.getOperators().find((o) => o.manifest.id === ticket.parentOperatorId);
      const srcDir = parentOp?.dir ?? path.join(runDir, "operators", ticket.parentOperatorId);
      if (fs.existsSync(srcDir)) {
        fs.cpSync(srcDir, opDir, {
          recursive: true,
          filter: (src) => {
            const base = path.basename(src);
            return base !== "target" && base !== ".venv" && base !== "__pycache__" && base !== ".git" && base !== "node_modules";
          },
        });
        const mPath = path.join(opDir, "manifest.json");
        if (fs.existsSync(mPath)) {
          try {
            const m = JSON.parse(fs.readFileSync(mPath, "utf-8")) as { id?: string; name?: string };
            m.id = opId;
            fs.writeFileSync(mPath, JSON.stringify(m, null, 2), "utf-8");
          } catch {
            // 留给 Specialist 按提示修正 manifest.json
          }
        }
      }
    }
    saveSci();

    log(`[工单派发] ${ticket.id} -> ${opId} (${ticket.role}/${ticket.targetHardware})：${ticket.title}`);

    const task = (async () => {
      const remSecs = Math.max(30, (deadlineAtMs - Date.now()) / 1000);
      const res = await invokeAgent<{
        outcome: "registered_operator" | "falsified" | "failed";
        operator_dir?: string;
        summary: string;
        insights_appendix?: string;
      }>({
        backend: specAgent.backend,
        prompt: buildSpecialistPrompt({
          problem,
          env,
          runDir,
          ticket,
          operatorId: opId,
          operatorDir: opDir,
          telemetry: fabric.getTelemetry(),
          bestSolutionPath: basinGraph.getBestSolution()?.filePath ?? null,
        }),
        schema: SPECIALIST_SCHEMA,
        cwd: opts.repoRoot,
        workDir: path.join(runDir, "agent_logs", ticket.id),
        timeoutSecs: Math.min(900, Math.max(120, remSecs * 0.45)),
        signal: loopAbort.signal,
      });

      sciState.ticketDurationsSecs.push(res.wallSecs);
      ticket.completedAtMs = Date.now();
      ticketsCompletedSinceChief += 1;

      if (res.ok && res.data) {
        ticket.summary = res.data.summary;
        if (typeof res.data.insights_appendix === "string" && res.data.insights_appendix.trim()) {
          const notesPath = path.join(runDir, "knowledge", "insights.md");
          fs.appendFileSync(
            notesPath,
            `\n\n### [${ticket.id}] ${ticket.title}（${res.data.outcome}）\n${res.data.insights_appendix.trim()}\n`,
            "utf-8",
          );
        }

        if (res.data.outcome === "registered_operator") {
          const targetDir =
            typeof res.data.operator_dir === "string" && fs.existsSync(res.data.operator_dir)
              ? res.data.operator_dir
              : opDir;
          const rankedNow = basinGraph.getRankedBasinReps();
          // 在 ComputeFabric 预留最小冒烟资源槽，不强停在途任务，平滑完成新算子热注册
          const smokeRes = await fabric.withReservedResources(
            { cpuCores: Math.min(2, capacity.cpuCores), gpuSlots: 0, memoryMB: 256 },
            () =>
              validateAndRegisterOperator({
                opDir: targetDir,
                problem,
                env,
                smokeWorkDir: path.join(runDir, "fabric", "smoke"),
                totalWallBudgetSecs: opts.wallBudgetSecs,
                remainingWallSecs: Math.max(10, (deadlineAtMs - Date.now()) / 1000),
                capacity,
                parentOperatorId: ticket.parentOperatorId,
                initPath: rankedNow[0]?.best.filePath,
                initMatePath: rankedNow[1]?.best.filePath,
                poolDir: basinGraph.activePoolDir,
                signal: loopAbort.signal,
              }),
          );
          if (smokeRes.ok && smokeRes.operator) {
            fabric.registerOperator(smokeRes.operator);
            ticket.status = "completed";
            ticket.producedOperatorId = smokeRes.operator.manifest.id;
            log(
              `  ✅ [热注册成功] ${smokeRes.operator.manifest.id} (${smokeRes.operator.manifest.role}, t0=${smokeRes.operator.baseBudgetSecs}s) | ${res.data.summary.slice(0, 100)}`,
            );
            if (
              smokeRes.smokeRun?.score?.valid &&
              smokeRes.smokeRun.score.objective !== undefined &&
              smokeRes.smokeRun.outputPath
            ) {
              await basinGraph.admit({
                sourcePath: smokeRes.smokeRun.outputPath,
                objective: smokeRes.smokeRun.score.objective,
                metrics: smokeRes.smokeRun.score.metrics,
                evalSecs: smokeRes.smokeRun.score.evalSecs,
                producerOperatorId: smokeRes.operator.manifest.id,
                elapsedSecs: (Date.now() - startedAtMs) / 1000,
              });
            }
          } else {
            ticket.status = "failed";
            ticket.summary = `冒烟验真未通过：${smokeRes.error}`;
            log(`  ❌ [热注册拒绝] ${ticket.id}：${smokeRes.error}`);
          }
        } else {
          ticket.status = res.data.outcome === "falsified" ? "falsified" : "failed";
          log(`  🧪 [工单结束] ${ticket.id} (${ticket.status})：${res.data.summary.slice(0, 120)}`);
        }
      } else {
        ticket.status = "failed";
        ticket.summary = res.error;
        log(`  ⚠️ [工单异常] ${ticket.id}：${res.error}`);
      }

      saveSci();
      writeRunReport({ runDir, problem, env, telemetry: fabric.getTelemetry(), basinGraph, tickets: sciState.tickets });
    })().finally(() => {
      runningWorkers.delete(task);
    });

    runningWorkers.add(task);
  };

  while (Date.now() < deadlineAtMs - 2000) {
    const remainingSecs = (deadlineAtMs - Date.now()) / 1000;
    const medianTicketSecs =
      sciState.ticketDurationsSecs.length > 0
        ? medianOf(sciState.ticketDurationsSecs)
        : Math.min(240, opts.wallBudgetSecs * 0.12);

    // 自然终局摊薄法则：剩余墙钟不足 2× 实测工单耗时，不再派生新研发工单，自动转入全算力收割冲刺
    const canAmortizeNewResearch = remainingSecs >= Math.max(60, 2.0 * medianTicketSecs);

    if (canAmortizeNewResearch) {
      // 1) 填满并发 Specialist 研发槽位
      const pending = sciState.tickets.filter((t) => t.status === "pending");
      const prioOrder = { high: 0, medium: 1, low: 2 } as const;
      pending.sort((a, b) => prioOrder[a.priority] - prioOrder[b.priority]);
      while (runningWorkers.size < maxConcurrentAgents && pending.length > 0) {
        launchSpecialist(pending.shift()!);
      }

      // 2) 检查三类客观事件是否触发 Chief Scientist 反思与新工单签发
      const tel = fabric.getTelemetry();
      const sinceLastChiefSecs = (Date.now() - sciState.lastChiefWakeMs) / 1000;
      const chiefCooldownSecs = Math.max(45, medianTicketSecs * 0.6);
      const pendingCount = sciState.tickets.filter((t) => t.status === "pending").length;
      const hasActiveGenTicket = sciState.tickets.some(
        (t) => (t.status === "pending" || t.status === "active") && t.role === "generator",
      );

      let triggerReason: string | null = null;
      if (pendingCount === 0 && runningWorkers.size === 0 && ticketsCompletedSinceChief > 0) {
        triggerReason = `上一批工单已全部落地（完成 ${ticketsCompletedSinceChief} 张），需总结归因并签发下一阶段工单`;
      } else if (
        tel.macroBasinCount >= 2 &&
        tel.freshnessPhi < 0.15 &&
        !hasActiveGenTicket &&
        sinceLastChiefSecs >= chiefCooldownSecs
      ) {
        triggerReason = `解池头部宏观盆地已高度枯竭（Φ=${tel.freshnessPhi.toFixed(2)}，不可行证书=${tel.exhaustedCertificates}），需范式级新造盆器破局`;
      } else if (
        capacity.gpuSlots > 0 &&
        tel.gpuLaneIdleSecs > Math.max(90, opts.wallBudgetSecs * 0.08) &&
        !sciState.tickets.some((t) => (t.status === "pending" || t.status === "active") && t.targetHardware === "gpu") &&
        sinceLastChiefSecs >= chiefCooldownSecs
      ) {
        triggerReason = `GPU 硬件通道已闲置 ${tel.gpuLaneIdleSecs.toFixed(0)}s，需评估是否设计适配 GPU 的正交算子`;
      }

      if (triggerReason && !chiefRunning) {
        chiefRunning = true;
        sciState.chiefWakeCount += 1;
        sciState.lastChiefWakeMs = Date.now();
        ticketsCompletedSinceChief = 0;
        saveSci();
        log(`\n[首席科学家唤醒 #${sciState.chiefWakeCount}] ${triggerReason}`);

        const chiefRes = await invokeAgent<{
          diagnosis: string;
          insights_updated: boolean;
          retire_operators: Array<{ id: string; reason: string }>;
          new_tickets: Array<{
            role: OperatorRole;
            title: string;
            hypothesis: string;
            parent_operator_id?: string | null;
            target_hardware: "cpu" | "gpu" | "external_solver" | "hybrid";
            priority: "high" | "medium" | "low";
          }>;
        }>({
          backend: chiefAgent.backend,
          prompt: buildChiefScientistPrompt({
            problem,
            env,
            runDir,
            triggerReason,
            telemetry: tel,
            tickets: sciState.tickets,
          }),
          schema: CHIEF_SCIENTIST_SCHEMA,
          cwd: opts.repoRoot,
          workDir: path.join(runDir, "agent_logs", `chief_${sciState.chiefWakeCount}`),
          timeoutSecs: Math.min(480, Math.max(90, remainingSecs * 0.3)),
          signal: loopAbort.signal,
        });

        if (chiefRes.ok && chiefRes.data) {
          log(`[首席科学家决策] ${chiefRes.data.diagnosis}`);
          for (const ret of chiefRes.data.retire_operators) {
            if (fabric.retireOperator(ret.id, ret.reason)) {
              log(`  🗑️ 淘汰低效算子 \`${ret.id}\`：${ret.reason}`);
            }
          }
          if (chiefRes.data.new_tickets.length > 0) {
            enqueueTickets(chiefRes.data.new_tickets);
            log(`  📋 新签发工单 ${chiefRes.data.new_tickets.length} 张`);
          }
        } else {
          log(`[首席科学家警告] 本次调用失败：${chiefRes.error}`);
        }
        chiefRunning = false;
        writeRunReport({ runDir, problem, env, telemetry: fabric.getTelemetry(), basinGraph, tickets: sciState.tickets });
      }
    } else if (!endgameAnnounced) {
      endgameAnnounced = true;
      fabric.enterEndgameSprint();
      log(`\n[终局全核冲刺] 剩余 ${formatDuration(remainingSecs)}（不足 2×实测工单周期 ${medianTicketSecs.toFixed(0)}s），停止派生新工单并收敛算力深挖头部盆地与未完前沿`);
    }

    writeRunReport({ runDir, problem, env, telemetry: fabric.getTelemetry(), basinGraph, tickets: sciState.tickets });
    await new Promise((r) => setTimeout(r, 3000));
  }

  clearTimeout(hardDeadlineTimer);
  loopAbort.abort();
  await Promise.allSettled([...runningWorkers]);
  await fabric.stop(true);

  const reportPath = writeRunReport({
    runDir,
    problem,
    env,
    telemetry: fabric.getTelemetry(),
    basinGraph,
    tickets: sciState.tickets,
  });
  log(`\n=== 运行完成！最优目标=${formatObjective(basinGraph.getBestObjective())} | 完整报告：${reportPath} ===`);
  return { runDir, reportPath, bestObjective: basinGraph.getBestObjective() };
}

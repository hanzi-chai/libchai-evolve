/**
 * 持久化多岛演化数据库（v3）：
 * - 动态岛屿谱系与淘汰历史（由 Scout / Meta-Director 自主创建与演化）
 * - 帕累托前沿追踪（主目标 × 代码紧凑度 × 跨种子稳定性）
 * - 配对多种子统计显著性检测与自适应停滞/换血状态追踪
 * - MAP-Elites 行为网格真实参与迁移抽样（禁止单点全局广播）
 */

import fs from "node:fs";
import path from "node:path";
import { classifyMapElitesAxis, isObjectiveBetter, orientMetric } from "./problem.ts";
import type {
  EvalReport,
  GenerationAudit,
  HypothesisItem,
  Individual,
  IslandSpec,
  PersistedState,
  ProblemConfig,
  RunSettings,
} from "./types.ts";
import {
  countFileLines,
  ensureDir,
  formatMetricValue,
  nowTimestamp,
  readJsonIfExists,
  writeJsonAtomic,
} from "./utils.ts";

export interface GenerationProgressEval {
  prevBestPrimary: number | null;
  newBestPrimary: number | null;
  primaryImproved: boolean;
  pairedSeedWins: number;
  pairedSeedTotal: number;
  paretoExpanded: boolean;
  newParetoIds: string[];
}

export class IslandDB {
  readonly runDir: string;
  readonly problem: ProblemConfig;
  readonly statePath: string;
  readonly reportPath: string;
  readonly knowledgeDir: string;
  readonly insightsPath: string;
  readonly toolsDir: string;
  readonly diagnoseToolPath: string;
  readonly sharedDir: string;
  readonly islandsPath: string;

  config: RunSettings;
  specs: IslandSpec[];
  retiredSpecs: Array<IslandSpec & { retiredAtGen: number; reason: string }> = [];
  hypothesesBacklog: HypothesisItem[] = [];
  scoutCompleted = false;
  bootstrapCompleted = false;
  baselineId: string | null = null;
  completedGenerations = 0;
  stagnantStreak = 0;
  refreshCount = 0;
  stoppedEarly = false;
  stopReason = "";
  synthesisCompleted = false;
  audits: GenerationAudit[] = [];
  individuals: Record<string, Individual> = {};

  constructor(runDir: string, problem: ProblemConfig, config: RunSettings, specs: IslandSpec[]) {
    this.runDir = path.resolve(runDir);
    this.problem = problem;
    this.statePath = path.join(this.runDir, "state.json");
    this.reportPath = path.join(this.runDir, "EVOLUTION_REPORT.md");
    this.knowledgeDir = path.join(this.runDir, "knowledge");
    this.insightsPath = path.join(this.knowledgeDir, "insights.md");
    this.toolsDir = path.join(this.runDir, "tools");
    this.diagnoseToolPath = path.join(this.toolsDir, "diagnose.ts");
    this.sharedDir = path.join(this.runDir, "shared");
    this.islandsPath = path.join(this.runDir, "islands.json");
    this.config = config;
    this.specs = specs;
  }

  ensureWorkspaceDirs(): void {
    ensureDir(this.runDir);
    ensureDir(this.knowledgeDir);
    ensureDir(this.toolsDir);
    ensureDir(this.sharedDir);
  }

  save(): void {
    this.ensureWorkspaceDirs();
    const payload: PersistedState = {
      schemaVersion: 4,
      problemName: this.problem.name,
      config: this.config,
      specs: this.specs,
      retiredSpecs: this.retiredSpecs,
      hypothesesBacklog: this.hypothesesBacklog,
      scoutCompleted: this.scoutCompleted,
      bootstrapCompleted: this.bootstrapCompleted,
      baselineId: this.baselineId,
      completedGenerations: this.completedGenerations,
      stagnantStreak: this.stagnantStreak,
      refreshCount: this.refreshCount,
      stoppedEarly: this.stoppedEarly,
      stopReason: this.stopReason,
      synthesisCompleted: this.synthesisCompleted,
      audits: this.audits,
      individuals: this.individuals,
    };
    writeJsonAtomic(this.statePath, payload);
    writeJsonAtomic(this.islandsPath, {
      updatedAt: nowTimestamp(),
      completedGenerations: this.completedGenerations,
      activeIslands: this.specs,
      retiredIslands: this.retiredSpecs,
      hypothesesBacklog: this.hypothesesBacklog,
    });
  }

  static load(runDir: string, problem: ProblemConfig): IslandDB {
    const statePath = path.join(path.resolve(runDir), "state.json");
    const raw = JSON.parse(fs.readFileSync(statePath, "utf-8")) as PersistedState;
    const db = new IslandDB(runDir, problem, raw.config, raw.specs ?? []);
    db.retiredSpecs = raw.retiredSpecs ?? [];
    db.hypothesesBacklog = raw.hypothesesBacklog ?? [];
    db.scoutCompleted = Boolean(raw.scoutCompleted);
    db.bootstrapCompleted = Boolean(raw.bootstrapCompleted);
    db.baselineId = raw.baselineId ?? null;
    db.completedGenerations = Number(raw.completedGenerations ?? 0);
    db.stagnantStreak = Number(raw.stagnantStreak ?? 0);
    db.refreshCount = Number(raw.refreshCount ?? 0);
    db.stoppedEarly = Boolean(raw.stoppedEarly);
    db.stopReason = String(raw.stopReason ?? "");
    db.synthesisCompleted = Boolean(raw.synthesisCompleted);
    db.audits = raw.audits ?? [];
    db.individuals = raw.individuals ?? {};
    return db;
  }

  add(ind: Individual): void {
    this.individuals[ind.id] = ind;
    this.save();
  }

  compareIndividuals(a: Individual, b: Individual): number {
    if (a.valid !== b.valid) return a.valid ? -1 : 1;
    if (!a.valid && !b.valid) return a.id.localeCompare(b.id);
    const obj = this.problem.objective;
    const pa = orientMetric(obj.direction, a.primaryMetric ?? Number.POSITIVE_INFINITY);
    const pb = orientMetric(obj.direction, b.primaryMetric ?? Number.POSITIVE_INFINITY);
    if (pa !== pb) return pa - pb;
    for (const tb of obj.tieBreakers) {
      const va = a.metrics[tb.metric];
      const vb = b.metrics[tb.metric];
      const oa = va !== undefined ? orientMetric(tb.direction, va) : Number.POSITIVE_INFINITY;
      const ob = vb !== undefined ? orientMetric(tb.direction, vb) : Number.POSITIVE_INFINITY;
      if (oa !== ob) return oa - ob;
    }
    return a.id.localeCompare(b.id);
  }

  validIndividuals(maxGen?: number): Individual[] {
    return Object.values(this.individuals)
      .filter((i) => i.valid && (maxGen === undefined || i.generation <= maxGen))
      .sort((a, b) => this.compareIndividuals(a, b));
  }

  globalBest(maxGen?: number): Individual | null {
    const valids = this.validIndividuals(maxGen);
    return valids.length > 0 ? valids[0] : null;
  }

  baseline(): Individual | null {
    return this.baselineId ? (this.individuals[this.baselineId] ?? null) : null;
  }

  islandHistory(islandIdx: number): Individual[] {
    return Object.values(this.individuals)
      .filter((i) => i.role === "island" && i.islandIdx === islandIdx)
      .sort((a, b) => a.generation - b.generation || a.createdAt.localeCompare(b.createdAt));
  }

  islandBest(islandIdx: number, minGen?: number): Individual | null {
    const cands = this.islandHistory(islandIdx).filter(
      (i) => i.valid && (minGen === undefined || i.generation >= minGen),
    );
    if (cands.length === 0) return null;
    cands.sort((a, b) => this.compareIndividuals(a, b));
    return cands[0];
  }

  mapElitesCell(ind: Individual): string {
    if (this.problem.mapElitesAxes.length === 0) return `island_${ind.islandSlug}`;
    return this.problem.mapElitesAxes
      .map((ax) => classifyMapElitesAxis(ax, ind.metrics[ax.metric]))
      .join("|");
  }

  mapElitesArchive(maxGen?: number): Record<string, Individual> {
    const archive: Record<string, Individual> = {};
    for (const ind of this.validIndividuals(maxGen)) {
      const cell = this.mapElitesCell(ind);
      if (!archive[cell] || this.compareIndividuals(ind, archive[cell]) < 0) {
        archive[cell] = ind;
      }
    }
    return archive;
  }

  globalMaxMetrics(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const ind of this.validIndividuals()) {
      for (const [k, v] of Object.entries(ind.metrics)) {
        if (out[k] === undefined || v > out[k]) out[k] = v;
      }
    }
    return out;
  }

  /**
   * 计算 3 维帕累托前沿：(主目标[定向越小越好], code_lines[越小越好], seed_spread[越小越好])。
   * 仅纳入主目标与全局最优差距在合理容忍范围内的有效候选，避免“极短但极差的代码”伪占前沿。
   */
  paretoFrontier(maxGen?: number): Individual[] {
    const valids = this.validIndividuals(maxGen).filter(
      (i): i is Individual & { primaryMetric: number } => i.primaryMetric !== null,
    );
    if (valids.length === 0) return [];
    const dir = this.problem.objective.direction;
    const bestOriented = orientMetric(dir, valids[0].primaryMetric);
    const tolerance = Math.max(Math.abs(bestOriented) * 0.05, 4.0);

    const eligible = valids.filter((i) => orientMetric(dir, i.primaryMetric) <= bestOriented + tolerance);

    const vec = (i: Individual & { primaryMetric: number }): [number, number, number] => [
      orientMetric(dir, i.primaryMetric),
      i.codeLines || 999999,
      i.metrics.seed_spread ?? 999999,
    ];
    const dominates = (a: [number, number, number], b: [number, number, number]): boolean =>
      a[0] <= b[0] && a[1] <= b[1] && a[2] <= b[2] && (a[0] < b[0] || a[1] < b[1] || a[2] < b[2]);

    const front: Individual[] = [];
    for (const cand of eligible) {
      const vc = vec(cand);
      const isDom = eligible.some((other) => other.id !== cand.id && dominates(vec(other), vc));
      if (!isDom) front.push(cand);
    }
    front.sort((a, b) => this.compareIndividuals(a, b));
    return front;
  }

  /** 客观评估第 `gen` 代是否取得了统计显著的主目标推进或实质性帕累托前沿扩展。 */
  evaluateGenerationProgress(gen: number): GenerationProgressEval {
    const prevBest = this.globalBest(gen - 1);
    const curBest = this.globalBest(gen);
    const genCands = this.validIndividuals(gen).filter((i) => i.generation === gen);
    const dir = this.problem.objective.direction;
    const eps = this.config.improvementEpsilon;

    let primaryImproved = false;
    let pairedSeedWins = 0;
    let pairedSeedTotal = 0;

    if (curBest?.valid && curBest.primaryMetric !== null) {
      if (!prevBest?.valid || prevBest.primaryMetric === null) {
        primaryImproved = true;
      } else {
        const prevO = orientMetric(dir, prevBest.primaryMetric);
        const curO = orientMetric(dir, curBest.primaryMetric);
        const gain = prevO - curO; // > 0 表示进步

        // 配对种子检验：统计新冠军在共同随机种子上胜过旧冠军的次数
        for (const [seed, curVal] of Object.entries(curBest.seedScores)) {
          const prevVal = prevBest.seedScores[seed];
          if (prevVal === undefined) continue;
          pairedSeedTotal += 1;
          if (isObjectiveBetter(dir, curVal, prevVal)) pairedSeedWins += 1;
        }

        const majorityPairedWin = pairedSeedTotal > 0 && pairedSeedWins > pairedSeedTotal / 2;
        if (gain >= eps || (gain > 0 && majorityPairedWin)) {
          primaryImproved = true;
        }
      }
    }

    const frontBefore = this.paretoFrontier(gen - 1);
    const frontAfter = this.paretoFrontier(gen);
    const approxDominates = (oldInd: Individual, cand: Individual): boolean => {
      const oldP = orientMetric(dir, oldInd.primaryMetric ?? Number.POSITIVE_INFINITY);
      const candP = orientMetric(dir, cand.primaryMetric ?? Number.POSITIVE_INFINITY);
      const oldL = oldInd.codeLines || 999999;
      const candL = cand.codeLines || 999999;
      const oldS = oldInd.metrics.seed_spread ?? 999999;
      const candS = cand.metrics.seed_spread ?? 999999;
      const lineMargin = Math.max(100, oldL * 0.1);
      return oldP <= candP + eps && oldL <= candL + lineMargin && oldS <= candS + 0.99;
    };

    const newParetoIds = frontAfter
      .filter(
        (cand) =>
          cand.generation === gen &&
          genCands.some((c) => c.id === cand.id) &&
          !frontBefore.some((oldInd) => approxDominates(oldInd, cand)),
      )
      .map((i) => i.id);
    const paretoExpanded = newParetoIds.length > 0;

    return {
      prevBestPrimary: prevBest?.primaryMetric ?? null,
      newBestPrimary: curBest?.primaryMetric ?? null,
      primaryImproved,
      pairedSeedWins,
      pairedSeedTotal,
      paretoExpanded,
      newParetoIds,
    };
  }

  /** 为第 `nextGen` 代选择岛 `islandIdx` 的主父代与异岛迁入源（避免过早趋同与单点广播）。 */
  selectParentAndMigrant(
    islandIdx: number,
    nextGen: number,
  ): { parent: Individual | null; migrant: Individual | null; reason: string } {
    const spec = this.specs.find((s) => s.idx === islandIdx);
    // 若该岛是本代刚新建/换血的岛，从干净基线或精简帕累托精英出发，避免背负旧岛巨石包袱
    if (spec && (spec.bornAtGen ?? 0) >= nextGen - 1 && spec.mode === "refresh") {
      const compactElite = this.paretoFrontier().sort((a, b) => a.codeLines - b.codeLines)[0];
      const base = this.baseline();
      const startParent =
        compactElite && compactElite.codeLines <= this.config.codeLineSoftLimit
          ? compactElite
          : (base ?? this.globalBest());
      return { parent: startParent, migrant: null, reason: "fresh_paradigm_refresh" };
    }

    const minGen = spec?.bornAtGen && spec.bornAtGen > 0 ? spec.bornAtGen + 1 : undefined;
    const parent = this.islandBest(islandIdx, minGen) ?? this.globalBest() ?? this.baseline();
    const n = this.specs.length;
    if (nextGen <= 1 || n < 2) {
      return { parent, migrant: null, reason: "initial_divergence" };
    }

    // 精简消融任务不引入新迁入代码，专心减法瘦身
    if (spec?.mode === "simplify") {
      return {
        parent: this.globalBest() ?? parent,
        migrant: null,
        reason: "dedicated_simplification_ablation",
      };
    }

    const interval = Math.max(1, this.config.migrationInterval);
    if (interval > 1 && (nextGen - 1) % interval !== 0) {
      return { parent, migrant: null, reason: "independent_island_deepening" };
    }

    const otherChamps: Individual[] = [];
    for (const s of this.specs) {
      if (s.idx === islandIdx) continue;
      const b = this.islandBest(s.idx);
      if (b) otherChamps.push(b);
    }
    if (otherChamps.length === 0) {
      return { parent, migrant: null, reason: "no_other_island_champion" };
    }

    const migrationRound = Math.max(1, Math.floor((nextGen - 1) / interval));
    if (migrationRound % 2 === 1) {
      const offset = ((migrationRound - 1) % (n - 1)) + 1;
      const neighbor = (islandIdx + offset) % n;
      const ringDonor = this.islandBest(neighbor);
      if (ringDonor) {
        return { parent, migrant: ringDonor, reason: `ring_migration_from_island_${neighbor}` };
      }
    }

    // MAP-Elites 多样性抽样：不同岛拿到不同行为单元格的异岛精英
    const archive = this.mapElitesArchive();
    const distinctElites = Object.entries(archive)
      .filter(([, ind]) => ind.islandIdx !== islandIdx && ind.id !== parent?.id && ind.role !== "baseline")
      .sort((a, b) => this.compareIndividuals(a[1], b[1]));
    if (distinctElites.length > 0) {
      const [cell, donor] = distinctElites[islandIdx % distinctElites.length];
      return {
        parent,
        migrant: donor,
        reason: `map_elites_migration(${cell})_from_island_${donor.islandIdx}`,
      };
    }

    otherChamps.sort((a, b) => this.compareIndividuals(a, b));
    const donor = otherChamps[islandIdx % otherChamps.length];
    return {
      parent,
      migrant: donor,
      reason: `diverse_elite_migration_from_island_${donor.islandIdx}`,
    };
  }

  topDistinctParadigms(k = 3): Individual[] {
    const champs: Individual[] = [];
    for (const s of this.specs) {
      const b = this.islandBest(s.idx);
      if (b) champs.push(b);
    }
    // 也考虑历史淘汰岛的极强解，避免遗漏早期宝贵结构
    const allValids = this.validIndividuals().filter((i) => i.role !== "baseline");
    for (const ind of allValids) {
      if (!champs.some((c) => c.islandSlug === ind.islandSlug)) {
        champs.push(ind);
      }
    }
    champs.sort((a, b) => this.compareIndividuals(a, b));
    const selected = champs.slice(0, k);

    // 优先保证入选一个紧凑帕累托精英（供精简融合参考）
    const compact = this.paretoFrontier().sort((a, b) => a.codeLines - b.codeLines)[0];
    if (compact && !selected.some((c) => c.id === compact.id)) {
      if (selected.length >= k) selected[selected.length - 1] = compact;
      else selected.push(compact);
    }
    return selected;
  }

  populateFromEvalReport(
    ind: Individual,
    report: EvalReport,
    summaryText: string,
    evalJsonPath: string,
    artifactPath: string | null,
    customDiagnostics = "",
  ): Individual {
    ind.evalJsonPath = evalJsonPath;
    if (artifactPath && fs.existsSync(artifactPath)) {
      ind.artifactPath = artifactPath;
    }
    ind.codeLines = countFileLines(ind.codePath);
    ind.diagnosticsSummary = (report.summary ?? summaryText ?? "").trim();
    ind.customDiagnostics = customDiagnostics.trim();

    if (!report.valid) {
      ind.valid = false;
      ind.error = String(report.error ?? "验证失败");
      return ind;
    }

    const metrics: Record<string, number> = {};
    if (report.metrics && typeof report.metrics === "object") {
      for (const [k, v] of Object.entries(report.metrics)) {
        if (typeof v === "number" && Number.isFinite(v)) metrics[k] = v;
      }
    }
    for (const [k, v] of Object.entries(report)) {
      if (metrics[k] === undefined && typeof v === "number" && Number.isFinite(v)) {
        metrics[k] = v;
      }
    }

    // 抽取分种子得分用于配对显著性检验
    const seedScores: Record<string, number> = {};
    if (report.seed_scores && typeof report.seed_scores === "object") {
      for (const [sd, val] of Object.entries(report.seed_scores)) {
        if (typeof val === "number" && Number.isFinite(val)) seedScores[sd] = val;
      }
    } else if (Array.isArray(report.runs)) {
      for (const r of report.runs) {
        if (r && r.seed !== undefined) {
          const val =
            typeof r.primary_metric === "number"
              ? r.primary_metric
              : typeof r.total_collisions === "number"
                ? r.total_collisions
                : typeof r[this.problem.objective.metric] === "number"
                  ? (r[this.problem.objective.metric] as number)
                  : undefined;
          if (val !== undefined && Number.isFinite(val)) {
            seedScores[String(r.seed)] = val;
          }
        }
      }
    }

    const primaryName = this.problem.objective.metric;
    if (metrics[primaryName] === undefined) {
      ind.valid = false;
      ind.error = `验证器报告缺少主指标 '${primaryName}'`;
      return ind;
    }

    metrics.code_lines = ind.codeLines;
    if (metrics.seed_spread === undefined && Object.keys(seedScores).length > 1) {
      const vals = Object.values(seedScores);
      metrics.seed_spread = Math.max(...vals) - Math.min(...vals);
    }

    ind.valid = true;
    ind.metrics = metrics;
    ind.seedScores = seedScores;
    ind.primaryMetric = metrics[primaryName];
    return ind;
  }

  syncChampionFiles(syncToTarget = false): Individual | null {
    const champ = this.globalBest();
    if (!champ) return null;
    const champDir = path.join(this.runDir, "champion");
    ensureDir(champDir);

    if (fs.existsSync(champ.codePath)) {
      fs.copyFileSync(champ.codePath, path.join(champDir, `best_${this.problem.candidateFilename}`));
    }
    if (champ.artifactPath && fs.existsSync(champ.artifactPath)) {
      const artName = this.problem.verifier.artifactFilename ?? path.basename(champ.artifactPath);
      fs.copyFileSync(champ.artifactPath, path.join(champDir, artName));
    }
    if (champ.evalJsonPath && fs.existsSync(champ.evalJsonPath)) {
      fs.copyFileSync(champ.evalJsonPath, path.join(champDir, "best_report.json"));
    }

    const base = this.baseline();
    const beatsBase = !base || this.compareIndividuals(champ, base) < 0;
    if (syncToTarget && beatsBase && this.problem.syncTargetFile && fs.existsSync(champ.codePath)) {
      ensureDir(path.dirname(this.problem.syncTargetFile));
      fs.copyFileSync(champ.codePath, this.problem.syncTargetFile);
    }
    return champ;
  }

  recordToProblemLedger(ind: Individual, problemResultsDir: string): void {
    ensureDir(problemResultsDir);
    const ledger = path.join(problemResultsDir, "experiments.tsv");
    const metricCols = [
      this.problem.objective.metric,
      "code_lines",
      ...this.problem.objective.displayMetrics
        .map((d) => d.metric)
        .filter((m) => m !== this.problem.objective.metric && m !== "code_lines"),
    ];
    const header = [
      "timestamp",
      "run_name",
      "id",
      "gen",
      "island",
      "agent",
      "valid",
      ...metricCols,
      "algorithm",
    ];
    const writeHeader = !fs.existsSync(ledger);
    const esc = (s: unknown) => String(s ?? "").replace(/[\t\r\n]+/g, " ");
    const row = [
      nowTimestamp(),
      this.config.runName || path.basename(this.runDir),
      ind.id,
      ind.generation,
      ind.islandSlug,
      ind.agentName,
      ind.valid ? "true" : "false",
      ...metricCols.map((m) => (ind.valid && ind.metrics[m] !== undefined ? ind.metrics[m] : "")),
      ind.algorithmName || ind.error.slice(0, 120),
    ];
    const lines = writeHeader ? [header.join("\t"), row.map(esc).join("\t")] : [row.map(esc).join("\t")];
    fs.appendFileSync(ledger, `${lines.join("\n")}\n`, "utf-8");

    if (!ind.valid || ind.primaryMetric === null) return;
    const bestMetaPath = path.join(problemResultsDir, "best_summary.json");
    const prev = readJsonIfExists<{ primaryMetric?: number }>(bestMetaPath);
    if (
      prev?.primaryMetric === undefined ||
      isObjectiveBetter(this.problem.objective.direction, ind.primaryMetric, prev.primaryMetric)
    ) {
      writeJsonAtomic(bestMetaPath, {
        id: ind.id,
        runDir: this.runDir,
        agent: ind.agentName,
        algorithmName: ind.algorithmName,
        primaryMetricName: this.problem.objective.metric,
        primaryMetric: ind.primaryMetric,
        metrics: ind.metrics,
        updatedAt: nowTimestamp(),
      });
      if (fs.existsSync(ind.codePath)) {
        fs.copyFileSync(ind.codePath, path.join(problemResultsDir, `best_${this.problem.candidateFilename}`));
      }
      if (ind.artifactPath && fs.existsSync(ind.artifactPath)) {
        const artName = this.problem.verifier.artifactFilename ?? path.basename(ind.artifactPath);
        fs.copyFileSync(ind.artifactPath, path.join(problemResultsDir, artName));
      }
    }
  }

  formatBriefMetrics(ind: Individual): string {
    if (!ind.valid || ind.primaryMetric === null) {
      return `无效（${ind.error.slice(0, 80)}）`;
    }
    const obj = this.problem.objective;
    const primaryDisp = obj.displayMetrics.find((d) => d.metric === obj.metric);
    const parts = [`${obj.metric}=${formatMetricValue(ind.primaryMetric, primaryDisp?.fmt ?? ".2f")}`];
    for (const dm of obj.displayMetrics) {
      if (dm.metric === obj.metric) continue;
      if (ind.metrics[dm.metric] !== undefined) {
        parts.push(`${dm.label}=${formatMetricValue(ind.metrics[dm.metric], dm.fmt)}`);
      }
    }
    parts.push(`行数=${ind.codeLines}`);
    return parts.join(", ");
  }

  writeMarkdownReport(): string {
    const obj = this.problem.objective;
    const disp = [...obj.displayMetrics];
    if (!disp.some((d) => d.metric === obj.metric)) {
      disp.unshift({ metric: obj.metric, label: obj.metric, fmt: ".2f" });
    }

    const lines: string[] = [
      `# ${this.problem.title} — Meta-Evolve 自适应多岛演化报告`,
      "",
      `- **问题**: \`${this.problem.name}\`（${obj.direction} \`${obj.metric}\`）`,
      `- **运行目录**: \`${this.runDir}\``,
      `- **更新时间**: ${nowTimestamp()}`,
      `- **演化模式**: \`${this.config.mode}\` | 已完成代数：${this.completedGenerations} / 上限 ${this.config.maxGenerations} | 范式换血次数：${this.refreshCount}`,
      `- **停止状态**: ${this.stoppedEarly ? `自适应收敛停止（${this.stopReason}）` : this.synthesisCompleted ? "已完成全部阶段与最终融合" : "进行中"}`,
      `- **Agent 后端**: \`${this.config.agentsSummary || this.config.defaultAgent}\`（Meta: \`${this.config.metaAgent}\`）`,
      `- **官方验证预算**: budget=\`${this.config.evalFullBudget}s\`, seeds=\`${this.config.evalSeeds}\`, 行数软/硬上限=\`${this.config.codeLineSoftLimit}/${this.config.codeLineHardLimit}\``,
      `- **自演化资产**: 洞察笔记 \`knowledge/insights.md\` | 自建诊断 \`tools/diagnose.ts\` | 共享内核 \`shared/\` | 动态岛屿 \`islands.json\``,
      "",
    ];

    const baseline = this.baseline();
    const champ = this.globalBest();
    if (baseline?.valid) {
      lines.push(`- **初始基线**: ${this.formatBriefMetrics(baseline)}`);
    }
    if (champ?.valid) {
      let deltaStr = "";
      if (baseline?.valid && baseline.primaryMetric !== null && champ.primaryMetric !== null) {
        const diff = champ.primaryMetric - baseline.primaryMetric;
        const sign = diff >= 0 ? "+" : "";
        deltaStr = `（相对基线 Δ=${sign}${diff.toFixed(3)}）`;
      }
      lines.push(
        `- **全局冠军**: \`${champ.id}\`（\`${champ.agentName || "-"}\`）— **${champ.algorithmName || champ.islandSlug}** | ${this.formatBriefMetrics(champ)}${deltaStr}`,
      );
    }
    lines.push("");

    // 全局排行榜
    const hdr = ["排名", "ID", "代", "岛屿", "行数", "算法名称", ...disp.map((d) => d.label)];
    const sep = ["---:", "---", "---:", "---", "---:", "---", ...disp.map(() => "---:")];
    lines.push("## 全局排行榜（Top 15）", "", `| ${hdr.join(" | ")} |`, `| ${sep.join(" | ")} |`);
    this.validIndividuals()
      .slice(0, 15)
      .forEach((ind, idx) => {
        const mvals = disp.map((d) => {
          const s = formatMetricValue(ind.metrics[d.metric], d.fmt);
          return d.metric === obj.metric ? `**${s}**` : s;
        });
        lines.push(
          `| ${idx + 1} | \`${ind.id}\` | ${ind.generation} | \`${ind.islandSlug}\` | ${ind.codeLines} | ${(ind.algorithmName || "-").slice(0, 36)} | ${mvals.join(" | ")} |`,
        );
      });
    lines.push("");

    // 帕累托前沿
    const front = this.paretoFrontier();
    if (front.length > 0) {
      lines.push(
        "## 帕累托前沿（主目标 × 代码行数 × 跨种子极差）",
        "",
        `| ID | 代 | 岛屿 | ${obj.metric} | 行数 | 极差 | 算法名称 |`,
        "| --- | ---: | --- | ---: | ---: | ---: | --- |",
      );
      for (const f of front) {
        lines.push(
          `| \`${f.id}\` | ${f.generation} | \`${f.islandSlug}\` | ${formatMetricValue(f.primaryMetric, ".2f")} | ${f.codeLines} | ${formatMetricValue(f.metrics.seed_spread, "d")} | ${f.algorithmName} |`,
        );
      }
      lines.push("");
    }

    // 代际元反思与自适应审计
    if (this.audits.length > 0) {
      lines.push(
        "## Meta-Director 元反思与自适应演化审计",
        "",
        "| 代 | 主目标显著进步 | 配对种子胜场 | 帕累托扩展 | 新颖度 | 停滞连计 | 最终决策 | 决策说明 |",
        "| ---: | --- | --- | --- | --- | ---: | --- | --- |",
      );
      for (const a of this.audits) {
        const pairStr = a.pairedSeedTotal > 0 ? `${a.pairedSeedWins}/${a.pairedSeedTotal}` : "-";
        lines.push(
          `| G${a.generation} | ${a.primaryImproved ? "✅" : "—"} | ${pairStr} | ${a.paretoExpanded ? "✅" : "—"} | ${a.noveltyAssessment}(${a.noveltyScore.toFixed(2)}) | ${a.stagnantStreak} | \`${a.finalDecision}\` | ${a.reason.replace(/\s+/g, " ").slice(0, 90)} |`,
        );
      }
      lines.push("");
    }

    // 活跃岛屿谱系
    lines.push("## 活跃岛屿谱系（动态演化）", "");
    for (const spec of this.specs) {
      const hist = this.islandHistory(spec.idx);
      const ib = this.islandBest(spec.idx);
      lines.push(
        `### 岛 ${spec.idx}：${spec.title}（\`${spec.slug}\`，模式：\`${spec.mode ?? "explore"}\`，建于 G${spec.bornAtGen ?? 0}）`,
      );
      lines.push(`- **范式**: ${spec.paradigm}`);
      lines.push(`- **岛内最优**: ${ib ? `\`${ib.id}\`（${this.formatBriefMetrics(ib)}）` : "暂无有效解"}`);
      if (hist.length > 0) {
        lines.push(
          "",
          `| 代 | ID | 有效 | 行数 | ${obj.metric} | 父代/迁入 | 假设 |`,
          "| ---: | --- | --- | ---: | ---: | --- | --- |",
        );
        for (const h of hist) {
          const rel = [...h.parentIds, ...h.migrantIds.map((m) => `M:${m}`)].join(",") || "-";
          const hyp = (h.hypothesis || h.error || "-").replace(/\s+/g, " ").slice(0, 80);
          const pv = h.valid ? formatMetricValue(h.primaryMetric, ".2f") : "FAIL";
          lines.push(
            `| ${h.generation} | \`${h.id}\` | ${h.valid ? "✅" : "❌"} | ${h.codeLines} | ${pv} | \`${rel}\` | ${hyp} |`,
          );
        }
      }
      lines.push("");
    }

    // MAP-Elites 网格
    const archive = this.mapElitesArchive();
    const cells = Object.keys(archive).sort();
    if (cells.length > 0) {
      const axesLabel = this.problem.mapElitesAxes.map((a) => a.label).join(" \\| ") || "岛屿";
      lines.push(
        "## MAP-Elites 行为多样性存档",
        "",
        `| 网格单元（${axesLabel}） | 精英 ID | ${obj.metric} | 摘要 |`,
        "| --- | --- | ---: | --- |",
      );
      for (const cell of cells) {
        const e = archive[cell];
        lines.push(
          `| \`${cell}\` | \`${e.id}\` | ${formatMetricValue(e.primaryMetric, ".2f")} | ${this.formatBriefMetrics(e)} |`,
        );
      }
      lines.push("");
    }

    if (champ?.diagnosticsSummary) {
      lines.push(
        `## 冠军官方验证摘要（\`${champ.id}\`）`,
        "",
        "```text",
        champ.diagnosticsSummary,
        "```",
        "",
      );
    }
    if (champ?.customDiagnostics) {
      lines.push(
        `## 冠军自建诊断工具解剖（\`tools/diagnose.ts\`）`,
        "",
        "```text",
        champ.customDiagnostics,
        "```",
        "",
      );
    }

    fs.writeFileSync(this.reportPath, lines.join("\n"), "utf-8");
    return this.reportPath;
  }
}

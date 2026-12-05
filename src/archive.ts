/**
 * 持久化多岛演化数据库（v3）：
 * - 动态岛屿谱系与淘汰历史（由 Scout / Meta-Director 自主创建与演化）
 * - 4 维帕累托前沿追踪（主目标 × 代码紧凑度 × 跨种子稳定性 × 评估吞吐）
 * - 配对多种子统计显著性检测、跨岛同质化审计与自适应停滞/换血状态追踪
 */

import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import { existingSolutionPath, SOLUTION_FILENAME } from "./solution.ts";
import { readTrials } from "./trials.ts";
import type {
  EvalReport,
  FoundrySummary,
  GenerationAudit,
  HypothesisItem,
  ImportedAlgorithmRef,
  Individual,
  IslandSpec,
  PersistedState,
  ProblemConfig,
  RunSettings,
  SolutionPoolState,
  SolutionRecord,
} from "./types.ts";
import {
  countFileLines,
  ensureDir,
  formatBudgetLevel,
  formatDurationSecs,
  formatMetricValue,
  nowTimestamp,
  RESULTS_DIR,
  readJsonIfExists,
  sha256Hex,
  writeJsonAtomic,
} from "./utils.ts";

function atomicCopy(source: string, target: string): void {
  const tmp = `${target}.${process.pid}.tmp`;
  fs.copyFileSync(source, tmp);
  fs.renameSync(tmp, target);
}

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
  readonly importedDir: string;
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
  runCompleted = false;
  startedAtMs?: number;
  deadlineAtMs?: number;
  foundrySummary?: FoundrySummary;
  importedAlgorithms: ImportedAlgorithmRef[] = [];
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
    this.importedDir = path.join(this.runDir, "imported");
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
      schemaVersion: 5,
      problemName: this.problem.name,
      problemDir: this.problem.problemDir,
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
      runCompleted: this.runCompleted,
      startedAtMs: this.startedAtMs,
      deadlineAtMs: this.deadlineAtMs,
      foundrySummary: this.foundrySummary,
      importedAlgorithms: this.importedAlgorithms.length > 0 ? this.importedAlgorithms : undefined,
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
    const { goal: _legacyGoal, ...settings } = raw.config as RunSettings & { goal?: string };
    const normalizedConfig: RunSettings = {
      ...settings,
      wallBudgetSecs:
        settings.wallBudgetSecs ??
        (raw.deadlineAtMs && raw.startedAtMs && raw.deadlineAtMs > raw.startedAtMs
          ? Math.ceil((raw.deadlineAtMs - raw.startedAtMs) / 1000)
          : 3600),
      cores: raw.config.cores ?? Math.max(1, raw.config.maxEvalConcurrency ?? 4),
      sprintRatio: raw.config.sprintRatio ?? 0.2,
      poolSize: raw.config.poolSize ?? 24,
      allowMultithread: raw.config.allowMultithread ?? false,
    };
    const db = new IslandDB(runDir, problem, normalizedConfig, raw.specs ?? []);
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
    db.runCompleted = Boolean(raw.runCompleted);
    db.startedAtMs = raw.startedAtMs;
    db.deadlineAtMs = raw.deadlineAtMs;
    db.foundrySummary = raw.foundrySummary;
    db.importedAlgorithms = Array.isArray(raw.importedAlgorithms) ? raw.importedAlgorithms : [];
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
    const pa = a.primaryMetric ?? Number.POSITIVE_INFINITY;
    const pb = b.primaryMetric ?? Number.POSITIVE_INFINITY;
    if (pa !== pb) return pa - pb;
    for (const metric of obj.tieBreakers) {
      const va = a.metrics[metric] ?? Number.POSITIVE_INFINITY;
      const vb = b.metrics[metric] ?? Number.POSITIVE_INFINITY;
      if (va !== vb) return va - vb;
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

  /** 将统一多核求解工厂的实测极值与热改战绩回写至档案个体，消除前后台评价割裂 */
  syncFoundryStats(summary?: FoundrySummary | null): boolean {
    if (!summary || !Array.isArray(summary.algorithms)) return false;
    let changed = false;
    for (const st of summary.algorithms) {
      const ind = this.individuals[st.id];
      if (!ind) continue;
      if (st.bestObjective !== null && ind.foundryBestObjective !== st.bestObjective) {
        ind.foundryBestObjective = st.bestObjective;
        changed = true;
      }
      const wi = st.warmImprovements ?? 0;
      if (ind.foundryWarmImprovements !== wi) {
        ind.foundryWarmImprovements = wi;
        changed = true;
      }
      if (ind.foundryBestImprovements !== st.bestImprovements) {
        ind.foundryBestImprovements = st.bestImprovements;
        changed = true;
      }
    }
    this.foundrySummary = summary;
    return changed;
  }

  /**
   * 面向深水精修 / 破壁岛（breaker / refine）的个体比较器：
   * 优先比较真实深水产出（工厂独立最优、官方严格热启破壁值）与热启严格改进幅度，
   * 避免破壁主力仅因 60s 冷启动均值略弱而被短视淘汰。
   */
  compareForDeepRefinement(a: Individual, b: Individual): number {
    if (a.valid !== b.valid) return a.valid ? -1 : 1;
    if (!a.valid && !b.valid) return a.id.localeCompare(b.id);

    const bestDeepOf = (ind: Individual): number => {
      const vals: number[] = [];
      if (typeof ind.foundryBestObjective === "number" && Number.isFinite(ind.foundryBestObjective)) {
        vals.push(ind.foundryBestObjective);
      }
      if (
        typeof ind.warmObjective === "number" &&
        Number.isFinite(ind.warmObjective) &&
        typeof ind.warmDelta === "number" &&
        ind.warmDelta < 0
      ) {
        vals.push(ind.warmObjective);
      }
      if (
        typeof ind.warmMidObjective === "number" &&
        Number.isFinite(ind.warmMidObjective) &&
        typeof ind.warmMidDelta === "number" &&
        ind.warmMidDelta < 0
      ) {
        vals.push(ind.warmMidObjective);
      }
      return vals.length > 0 ? Math.min(...vals) : Number.POSITIVE_INFINITY;
    };

    const da = bestDeepOf(a);
    const db = bestDeepOf(b);
    if (da !== db) return da - db;

    const warmGainOf = (ind: Individual): number => {
      const wd =
        typeof ind.warmDelta === "number" && Number.isFinite(ind.warmDelta) ? Math.max(0, -ind.warmDelta) : 0;
      const wmd =
        typeof ind.warmMidDelta === "number" && Number.isFinite(ind.warmMidDelta)
          ? Math.max(0, -ind.warmMidDelta)
          : 0;
      const fwi = ind.foundryWarmImprovements ?? 0;
      const fbi = ind.foundryBestImprovements ?? 0;
      return fbi * 10 + wd * 3 + wmd * 1.5 + Math.min(10, fwi);
    };
    const ga = warmGainOf(a);
    const gb = warmGainOf(b);
    if (ga !== gb) return gb - ga;

    return this.compareIndividuals(a, b);
  }

  /** 按岛屿角色返回最匹配的主父代（breaker/refine 看深水破壁实效，其余看冷启均值与缩放） */
  islandBestForMode(islandIdx: number, mode?: IslandSpec["mode"], minGen?: number): Individual | null {
    const eligible = this.islandHistory(islandIdx).filter(
      (i) => i.valid && (minGen === undefined || i.generation >= minGen),
    );
    if (!eligible.length) return null;
    const pool = readJsonIfExists<SolutionPoolState>(path.join(this.runDir, "solutions", "pool.json"));
    const producer = pool?.solutions.find((s) => s.id === pool.bestSolutionId)?.sourceAlgorithmId;
    const cands = eligible.filter(
      (i) =>
        !i.pairedEvidence ||
        i.pairedEvidence.verdict === "supported" ||
        i.id === producer ||
        !eligible.some((p) => p.id === i.pairedEvidence!.parentId),
    );
    if (mode === "breaker" || mode === "refine") {
      cands.sort((a, b) => this.compareForDeepRefinement(a, b));
      return cands[0];
    }
    cands.sort((a, b) => this.compareIndividuals(a, b));
    return cands[0];
  }

  /**
   * 面向统一多核求解组合的多视角算法筛选（冷启顶尖 + 深水破壁顶尖 + 近两代新演化），
   * 彻底杜绝高价值破壁/模因算法因短时冷启均值靠后被截断移出组合。
   */
  selectPortfolioIndividuals(limit = 16): Individual[] {
    const allValids = this.validIndividuals();
    if (allValids.length <= limit) return allValids;

    const picked = new Map<string, Individual>();
    const addList = (list: Individual[], cap: number) => {
      let n = 0;
      for (const ind of list) {
        if (picked.size >= limit || n >= cap) break;
        if (!picked.has(ind.id)) {
          picked.set(ind.id, ind);
          n += 1;
        }
      }
    };

    const recentFloor = Math.max(0, this.completedGenerations - 1);
    const recent = allValids.filter((i) => i.generation >= recentFloor && i.role !== "baseline");
    const byDeep = [...allValids].sort((a, b) => this.compareForDeepRefinement(a, b));
    const byScaling = [...allValids]
      .filter((i) => typeof i.scalingGain2x === "number" && i.scalingGain2x > 0)
      .sort((a, b) => (b.scalingGain2x ?? 0) - (a.scalingGain2x ?? 0));

    addList(recent, Math.max(4, Math.ceil(limit * 0.4)));
    addList(byDeep, Math.max(4, Math.ceil(limit * 0.35)));
    addList(allValids, Math.max(4, Math.ceil(limit * 0.35)));
    addList(byScaling, limit);
    addList(allValids, limit);
    return Array.from(picked.values());
  }

  /** 基准吞吐参考（优先取 baseline 吞吐，缺失时取全局中位吞吐，用于方案无关的相对效率计算） */
  referenceMovesPerSec(): number {
    const baseMps = this.baseline()?.metrics.moves_per_sec;
    if (baseMps && Number.isFinite(baseMps) && baseMps > 0) return baseMps;
    const all = Object.values(this.individuals)
      .map((i) => i.metrics.moves_per_sec)
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v > 0)
      .sort((a, b) => a - b);
    return all.length > 0 ? all[Math.floor(all.length / 2)] : 0;
  }

  /** 计算相对基线吞吐倍率（方案无关） */
  computeThroughputRatio(ind: Individual): number {
    const mps = ind.metrics.moves_per_sec;
    if (!mps || !Number.isFinite(mps) || mps <= 0) return 0;
    const ref = this.referenceMovesPerSec();
    return ref > 0 ? Math.round((mps / ref) * 100) / 100 : 1.0;
  }

  /**
   * 计算 4 维帕累托前沿：(主目标[越小越好], code_lines[越小越好], seed_spread[越小越好], 评估吞吐[越大越好])。
   * 仅纳入主目标与全局最优差距在合理容忍范围内的有效候选，既鼓励各范式协同提速与代码精简，又避免「快而差」伪占前沿。
   */
  paretoFrontier(maxGen?: number): Individual[] {
    const valids = this.validIndividuals(maxGen).filter(
      (i): i is Individual & { primaryMetric: number } => i.primaryMetric !== null,
    );
    if (valids.length === 0) return [];
    const bestObjective = valids[0].primaryMetric;
    const tolerance = Math.max(Math.abs(bestObjective) * 0.06, 5.0);

    const eligible = valids.filter((i) => i.primaryMetric <= bestObjective + tolerance);

    const vec = (i: Individual & { primaryMetric: number }): [number, number, number, number] => [
      i.primaryMetric,
      i.codeLines || 999999,
      i.metrics.seed_spread ?? 999999,
      -(i.metrics.moves_per_sec ?? 0),
    ];
    const dominates = (a: [number, number, number, number], b: [number, number, number, number]): boolean =>
      a[0] <= b[0] &&
      a[1] <= b[1] &&
      a[2] <= b[2] &&
      a[3] <= b[3] &&
      (a[0] < b[0] || a[1] < b[1] || a[2] < b[2] || a[3] < b[3]);

    const front: Individual[] = [];
    for (const cand of eligible) {
      const vc = vec(cand);
      const isDom = eligible.some((other) => other.id !== cand.id && dominates(vec(other), vc));
      if (!isDom) front.push(cand);
    }

    // solution 模式下额外保护已实测能直接打破历史最优的热启动破壁者（避免因冷启动略弱而被完全挤出视野）
    const warmBreakers = valids.filter((i) => {
      if (typeof i.warmDelta !== "number" || !Number.isFinite(i.warmDelta)) return false;
      return i.warmDelta < 0;
    });
    warmBreakers.sort((a, b) => (a.warmDelta ?? 0) - (b.warmDelta ?? 0));
    for (const wb of warmBreakers.slice(0, 2)) {
      if (!front.some((f) => f.id === wb.id)) front.push(wb);
    }

    front.sort((a, b) => this.compareIndividuals(a, b));
    return front;
  }

  /** 计算两份候选源码的归一化非注释行 Jaccard 相似度（0~1），用于方案无关的跨岛基因同质化审计 */
  computeCodeSimilarity(pathA: string, pathB: string): number {
    try {
      if (!fs.existsSync(pathA) || !fs.existsSync(pathB)) return 0;
      const toSet = (p: string) =>
        new Set(
          fs
            .readFileSync(p, "utf-8")
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter((l) => l.length > 10 && !l.startsWith("//") && !l.startsWith("#")),
        );
      const sa = toSet(pathA);
      const sb = toSet(pathB);
      if (sa.size === 0 || sb.size === 0) return 0;
      let inter = 0;
      for (const line of sa) {
        if (sb.has(line)) inter += 1;
      }
      const union = sa.size + sb.size - inter;
      return union > 0 ? Math.round((inter / union) * 1000) / 1000 : 0;
    } catch {
      return 0;
    }
  }

  /** 审计当前活跃岛屿最新有效实现之间的代码相似度，检测过早基因塌缩 */
  auditIslandHomogeneity(): {
    pairs: Array<{ idxA: number; slugA: string; idxB: number; slugB: string; similarity: number }>;
    collapsedPairs: Array<{ idxA: number; slugA: string; idxB: number; slugB: string; similarity: number }>;
  } {
    const latest: Array<{ idx: number; slug: string; codePath: string }> = [];
    for (const s of this.specs) {
      const hist = this.islandHistory(s.idx).filter((h) => h.valid && fs.existsSync(h.codePath));
      const pick = hist.length > 0 ? hist[hist.length - 1] : null;
      if (pick) latest.push({ idx: s.idx, slug: s.slug, codePath: pick.codePath });
    }
    const pairs: Array<{ idxA: number; slugA: string; idxB: number; slugB: string; similarity: number }> = [];
    for (let i = 0; i < latest.length; i++) {
      for (let j = i + 1; j < latest.length; j++) {
        const sim = this.computeCodeSimilarity(latest[i].codePath, latest[j].codePath);
        pairs.push({
          idxA: latest[i].idx,
          slugA: latest[i].slug,
          idxB: latest[j].idx,
          slugB: latest[j].slug,
          similarity: sim,
        });
      }
    }
    pairs.sort((a, b) => b.similarity - a.similarity);
    return { pairs, collapsedPairs: pairs.filter((p) => p.similarity >= 0.6) };
  }

  private generationOpeningPath(gen: number): string {
    return path.join(this.runDir, `gen_${String(gen).padStart(2, "0")}`, "opening_record.json");
  }

  captureGenerationStart(gen: number, objective?: number | null): void {
    const file = this.generationOpeningPath(gen);
    if (fs.existsSync(file)) return;
    const best =
      objective ??
      readJsonIfExists<SolutionPoolState>(path.join(this.runDir, "solutions", "pool.json"))?.bestObjective ??
      null;
    writeJsonAtomic(file, { objective: best });
  }

  /** 单解纪录按本代开场快照比较。冷启动校准与代内配对另外展示。 */
  evaluateGenerationProgress(gen: number): GenerationProgressEval {
    const genCands = this.validIndividuals(gen).filter((i) => i.generation === gen && !i.unchangedFromParent);
    const eps = this.config.improvementEpsilon;
    const before = readJsonIfExists<{ objective: number | null }>(this.generationOpeningPath(gen));
    const pool = readJsonIfExists<SolutionPoolState>(path.join(this.runDir, "solutions", "pool.json"));
    const current = pool?.bestObjective ?? null;
    const primaryImproved = Boolean(
      before && current !== null && (before.objective === null || current < before.objective),
    );
    const pairs = genCands.flatMap((ind) => ind.pairedEvidence?.pairs ?? []);
    const pairedSeedWins = pairs.filter((p) => p.candidate < p.parent).length;
    const pairedSeedTotal = pairs.length;

    const frontBefore = this.paretoFrontier(gen - 1);
    const frontAfter = this.paretoFrontier(gen);
    const approxDominates = (oldInd: Individual, cand: Individual): boolean => {
      const oldP = oldInd.primaryMetric ?? Number.POSITIVE_INFINITY;
      const candP = cand.primaryMetric ?? Number.POSITIVE_INFINITY;
      const oldL = oldInd.codeLines || 999999;
      const candL = cand.codeLines || 999999;
      const oldS = oldInd.metrics.seed_spread ?? 999999;
      const candS = cand.metrics.seed_spread ?? 999999;
      const oldM = oldInd.metrics.moves_per_sec ?? 0;
      const candM = cand.metrics.moves_per_sec ?? 0;
      const lineMargin = Math.max(100, oldL * 0.1);
      // 若新候选吞吐较旧前沿显著提速（>=1.35x），不被旧前沿近似支配
      const mpsDom = oldM * 1.35 >= candM;
      return oldP <= candP + eps && oldL <= candL + lineMargin && oldS <= candS + 0.99 && mpsDom;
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
      prevBestPrimary: before?.objective ?? null,
      newBestPrimary: current,
      primaryImproved,
      pairedSeedWins,
      pairedSeedTotal,
      paretoExpanded,
      newParetoIds,
    };
  }

  /** 为第 `nextGen` 代选择岛 `islandIdx` 的主父代与异岛迁入源（严防基因塌缩：换血从干净基线重启，瘦身只瘦本岛血统）。 */
  selectParentAndMigrant(
    islandIdx: number,
    nextGen: number,
  ): { parent: Individual | null; migrant: Individual | null; reason: string } {
    const spec = this.specs.find((s) => s.idx === islandIdx);
    const validBase = this.baseline()?.valid ? this.baseline() : null;

    // 换血重启（refresh）：必须从干净轻量的基线（仅作 CLI/IO 参考）重新出发，绝不把异岛冠军塞作父代导致克隆塌缩！
    if (spec && (spec.bornAtGen ?? 0) >= nextGen - 1 && spec.mode === "refresh") {
      return { parent: validBase, migrant: null, reason: "fresh_paradigm_refresh" };
    }

    const minGen = spec?.bornAtGen && spec.bornAtGen > 0 ? spec.bornAtGen + 1 : undefined;
    // 按岛屿角色沿袭本岛自身血统（breaker/refine 选真实深水破壁最强者，其余选冷启最强者；无有效史退回干净基线）
    const ownBest =
      this.islandBestForMode(islandIdx, spec?.mode, minGen) ?? this.islandBestForMode(islandIdx, spec?.mode);
    const parent = ownBest ?? validBase ?? this.globalBest();
    const n = this.specs.length;
    if (nextGen <= 1 || n < 2) {
      return { parent, migrant: null, reason: "initial_divergence" };
    }

    // 精简消融（simplify）：只瘦身本岛自身血统，绝不把其他岛的全局冠军塞进来覆盖掉本岛范式！
    if (spec?.mode === "simplify") {
      return {
        parent,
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
    if (metrics.moves_per_sec && metrics.moves_per_sec > 0) {
      metrics.ns_per_move = Math.round(1e9 / metrics.moves_per_sec);
      const refMps = this.referenceMovesPerSec();
      metrics.throughput_ratio = refMps > 0 ? Math.round((metrics.moves_per_sec / refMps) * 100) / 100 : 1.0;
    }

    const copyNum = (val: unknown, onInd: (n: number) => void, metricKey?: string) => {
      if (typeof val === "number" && Number.isFinite(val)) {
        onInd(val);
        if (metricKey) metrics[metricKey] = val;
      }
    };
    copyNum(report.warm_base_objective, (n) => (ind.warmBaseObjective = n));
    copyNum(report.warm_start_objective, (n) => (ind.warmObjective = n), "warm_objective");
    copyNum(report.warm_delta, (n) => (ind.warmDelta = n), "warm_delta");
    copyNum(report.warm_distance, (n) => (ind.warmDistance = n), "warm_distance");
    copyNum(report.warm_mid_base_objective, (n) => (ind.warmMidBaseObjective = n));
    copyNum(report.warm_mid_objective, (n) => (ind.warmMidObjective = n), "warm_mid_objective");
    copyNum(report.warm_mid_delta, (n) => (ind.warmMidDelta = n), "warm_mid_delta");
    copyNum(report.warm_mid_distance, (n) => (ind.warmMidDistance = n), "warm_mid_distance");
    copyNum(report.scaling_gain_2x, (n) => (ind.scalingGain2x = n), "scaling_gain_2x");
    if (report.level_scores && typeof report.level_scores === "object") {
      ind.levelScores = { ...report.level_scores };
    }
    ind.telemetryWarning =
      typeof report.telemetry_warning === "string" && report.telemetry_warning.trim()
        ? report.telemetry_warning.trim()
        : undefined;

    // 核对候选源码与主父代是否逐字节一致（防止回退零改动文件靠随机种子噪声被误判为显著进步）
    ind.unchangedFromParent = false;
    const primaryParent = ind.parentIds.length > 0 ? this.individuals[ind.parentIds[0]] : undefined;
    if (primaryParent && fs.existsSync(ind.codePath) && fs.existsSync(primaryParent.codePath)) {
      try {
        const hCur = sha256Hex(fs.readFileSync(ind.codePath, "utf-8"));
        const hPar = sha256Hex(fs.readFileSync(primaryParent.codePath, "utf-8"));
        if (hCur === hPar) ind.unchangedFromParent = true;
      } catch {
        // 忽略读取异常
      }
    }

    ind.valid = true;
    ind.error = "";
    ind.metrics = metrics;
    ind.seedScores = seedScores;
    ind.primaryMetric = metrics[primaryName];
    return ind;
  }

  syncChampionFiles(): Individual | null {
    const state = readJsonIfExists<SolutionPoolState>(path.join(this.runDir, "solutions", "pool.json"));
    const best = state?.solutions.find((s) => s.id === state.bestSolutionId);
    // 旧版无解池运行保留原校准产物，直到获得独立验算的单解。
    if (!best) return this.globalBest();
    const producer = this.individuals[best.sourceAlgorithmId];
    const code =
      producer?.codePath ?? this.importedAlgorithms.find((a) => a.id === best.sourceAlgorithmId)?.codePath;
    const candidateName = `best_${this.problem.candidateFilename}`;
    const championDir = path.join(this.runDir, "champion");
    ensureDir(championDir);
    const publish = (dir: string, originCode = code) => {
      const algorithm = path.join(dir, candidateName);
      if (originCode && fs.existsSync(originCode)) atomicCopy(originCode, algorithm);
      else fs.rmSync(algorithm, { force: true });
    };
    publish(championDir);
    writeJsonAtomic(path.join(championDir, "best_report.json"), {
      valid: true,
      objective: best.objective,
      metrics: best.metrics,
      solutionId: best.id,
      algorithmId: best.sourceAlgorithmId,
      parentSolutionId: best.parentSolutionId,
      seed: best.seed,
    });
    if (this.config.recordToLedger) {
      const dir = path.join(RESULTS_DIR, this.problem.name);
      ensureDir(dir);
      // 不同运行可同时发布同一问题。将比较和发布置于同一写事务，清单最后提交。
      const lock = new Database(path.join(dir, "records.sqlite"), { create: true });
      try {
        lock.exec("PRAGMA busy_timeout = 10000");
        lock
          .transaction(() => {
            const meta = path.join(dir, "best_summary.json");
            const prev = readJsonIfExists<{
              solutionId?: string;
              objective?: number;
              runDir?: string;
              metrics?: { best_objective?: number };
            }>(meta);
            const previous = prev?.objective ?? prev?.metrics?.best_objective;
            let record = best;
            let originRun = this.runDir;
            let originCode: string | undefined = code;
            const immutableFile = path.join(this.runDir, "solutions", path.basename(best.filePath));
            let sourceFile = fs.existsSync(immutableFile) ? immutableFile : existingSolutionPath(championDir);
            if (prev?.runDir && !prev.solutionId) {
              // 旧摘要保存冷启冠军。历史解池的独立验算单解可能优于本次，须先恢复。
              const oldDir = fs.existsSync(prev.runDir)
                ? prev.runDir
                : path.join(dir, path.basename(prev.runDir));
              const oldPool = readJsonIfExists<SolutionPoolState>(
                path.join(oldDir, "solutions", "pool.json"),
              );
              const archived =
                oldPool?.solutions.find((r) => r.id === oldPool.bestSolutionId) ??
                readJsonIfExists<SolutionRecord>(path.join(oldDir, "champion", "best_solution_meta.json"));
              if (archived && best.objective >= archived.objective) {
                const immutableFile = path.join(oldDir, "solutions", path.basename(archived.filePath));
                const oldFile = fs.existsSync(immutableFile)
                  ? immutableFile
                  : existingSolutionPath(path.join(oldDir, "champion"));
                const contents = fs
                  .readFileSync(oldFile, "utf8")
                  .split(/\r?\n/)
                  .map((l) => l.trim())
                  .filter(Boolean)
                  .join("\n");
                if (sha256Hex(contents) !== archived.hash) throw new Error(`历史冠军解校验失败：${oldFile}`);
                const oldState = readJsonIfExists<PersistedState>(path.join(oldDir, "state.json"));
                const historicalCode =
                  oldState?.individuals?.[archived.sourceAlgorithmId]?.codePath ??
                  oldState?.importedAlgorithms?.find((i) => i.id === archived.sourceAlgorithmId)?.codePath;
                record = archived;
                originRun = oldDir;
                sourceFile = oldFile;
                originCode =
                  historicalCode && path.resolve(oldDir, path.relative(prev.runDir, historicalCode));
              }
            }
            if (
              previous !== undefined &&
              !(record.objective < previous || (!prev?.solutionId && record.objective === previous))
            )
              return;
            atomicCopy(sourceFile, path.join(dir, SOLUTION_FILENAME));
            publish(dir, originCode ?? "");
            writeJsonAtomic(meta, {
              solutionId: record.id,
              objective: record.objective,
              id: record.sourceAlgorithmId,
              runDir: originRun,
              algorithmName: record.sourceAlgorithmName,
              parentSolutionId: record.parentSolutionId,
              seed: record.seed,
              metrics: record.metrics,
              updatedAt: nowTimestamp(),
            });
          })
          .immediate();
      } finally {
        lock.close();
      }
    }
    return producer ?? null;
  }

  recordToProblemLedger(ind: Individual, problemResultsDir: string): void {
    ensureDir(problemResultsDir);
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
    const headerLine = header.join("\t");
    const original = path.join(problemResultsDir, "experiments.tsv");
    const previousHeader = fs.existsSync(original) ? fs.readFileSync(original, "utf8").split("\n", 1)[0] : "";
    // 旧版按问题配置输出列。避免把统一列格式追加到旧表下。
    const ledger =
      previousHeader && previousHeader !== headerLine
        ? path.join(problemResultsDir, "experiments-v2.tsv")
        : original;
    const writeHeader = ledger === original ? !previousHeader : !fs.existsSync(ledger);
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
    const lines = writeHeader ? [headerLine, row.map(esc).join("\t")] : [row.map(esc).join("\t")];
    fs.appendFileSync(ledger, `${lines.join("\n")}\n`, "utf-8");
  }

  /** 官方留出配对和岛内自测分开标注，最后一代未能安排元反思时也保留消融。 */
  evidenceSummary(ind: Individual): string {
    const data = readJsonIfExists<{ ablations?: Array<Record<string, unknown>> }>(
      path.join(path.dirname(ind.codePath), "agent_result.json"),
    );
    const evidence = ind.pairedEvidence;
    const details = evidence
      ? [
          `独立留出配对 ${evidence.mode}，${evidence.budgetSecs}s，父代 ${evidence.parentId}${evidence.parentSolutionId ? "，初解 " + evidence.parentSolutionId : ""}，${evidence.pairs.map((p) => `${p.seed}:${p.parent}→${p.candidate}`).join("、") || "预算内未获完整配对"}，${{ supported: "两次同向改善", worse: "两次同向退步", uncertain: "证据待定" }[evidence.verdict]}`,
        ]
      : [];
    for (const a of Array.isArray(data?.ablations) ? data.ablations : []) {
      if (
        a &&
        typeof a.seed === "number" &&
        typeof a.controlObjective === "number" &&
        typeof a.variantObjective === "number"
      ) {
        details.push(
          `岛内消融 ${a.hypothesis}，${a.control} / ${a.variant}，${a.initId ?? "冷启"}，种子 ${a.seed}，${a.budgetSecs}s，${a.controlObjective}→${a.variantObjective}`,
        );
      }
    }
    if (!data?.ablations?.length && ind.agentNotes)
      details.push("岛内自述 " + ind.agentNotes.replace(/\s+/g, " "));
    return details.join("；");
  }

  formatImportedAlgorithmsForPrompt(maxRows = 8): string {
    if (this.importedAlgorithms.length === 0) return "";
    const rows = this.importedAlgorithms.slice(0, maxRows).map((a, idx) => {
      const stats = [
        a.originBestObjective !== null ? `历史单点最优=${a.originBestObjective}` : "",
        a.originPrimaryMetric !== null ? `历史均值=${a.originPrimaryMetric}` : "",
        `${a.codeLines}行`,
      ]
        .filter(Boolean)
        .join("，");
      const mech = a.keyMechanisms.length > 0 ? ` | 机制：${a.keyMechanisms.slice(0, 3).join("；")}` : "";
      return `${idx + 1}. \`${a.id}\`（来源 \`${a.originRun}\`，${a.algorithmName}，${stats}）| 源码：\`${a.codePath}\`${mech}`;
    });
    return rows.join("\n");
  }

  formatBriefMetrics(ind: Individual): string {
    if (!ind.valid || ind.primaryMetric === null) {
      return `无效（${ind.error.slice(0, 80)}）`;
    }
    const obj = this.problem.objective;
    const primaryDisp = obj.displayMetrics.find((d) => d.metric === obj.metric);
    const parts = [`${obj.metric}=${formatMetricValue(ind.primaryMetric, primaryDisp?.fmt ?? ".2f")}`];
    if (typeof ind.warmObjective === "number" && Number.isFinite(ind.warmObjective)) {
      const d = ind.warmDelta;
      const dStr = typeof d === "number" && Number.isFinite(d) ? `${d >= 0 ? "+" : ""}${d}` : "";
      const distStr =
        typeof ind.warmDistance === "number" && Number.isFinite(ind.warmDistance)
          ? `,位移=${(ind.warmDistance * 100).toFixed(1)}%`
          : "";
      const inner = [dStr, distStr.replace(/^,/, "")].filter(Boolean).join(",");
      parts.push(`热启动=${ind.warmObjective}${inner ? `(${inner})` : ""}`);
    }
    if (typeof ind.warmMidObjective === "number" && Number.isFinite(ind.warmMidObjective)) {
      const md = ind.warmMidDelta;
      const mdStr = typeof md === "number" && Number.isFinite(md) ? `${md >= 0 ? "+" : ""}${md}` : "";
      parts.push(`次热启=${ind.warmMidObjective}${mdStr ? `(${mdStr})` : ""}`);
    }
    if (typeof ind.scalingGain2x === "number" && Number.isFinite(ind.scalingGain2x)) {
      const sg = ind.scalingGain2x;
      parts.push(`2x缩放=${sg >= 0 ? "+" : ""}${sg}`);
    }
    if (typeof ind.foundryBestObjective === "number" && Number.isFinite(ind.foundryBestObjective)) {
      const fImp = ind.foundryWarmImprovements ?? 0;
      parts.push(`池最优=${ind.foundryBestObjective}${fImp > 0 ? `(热改${fImp}次)` : ""}`);
    }
    for (const dm of obj.displayMetrics) {
      if (dm.metric === obj.metric) continue;
      if (ind.metrics[dm.metric] !== undefined) {
        parts.push(`${dm.label}=${formatMetricValue(ind.metrics[dm.metric], dm.fmt)}`);
      }
    }
    const ratio = ind.metrics.throughput_ratio ?? this.computeThroughputRatio(ind);
    if (ratio > 0) {
      parts.push(`效率=${ratio.toFixed(2)}x`);
    }
    parts.push(`行数=${ind.codeLines}`);
    if (ind.unchangedFromParent) {
      parts.push("⚠️零改动(与父代同源码)");
    }
    return parts.join(", ");
  }

  writeMarkdownReport(): string {
    const obj = this.problem.objective;
    const disp = [...obj.displayMetrics];
    if (!disp.some((d) => d.metric === obj.metric)) {
      disp.unshift({ metric: obj.metric, label: obj.metric, fmt: ".2f" });
    }

    const goalLabel = `${this.config.cores} 核 × ${this.config.wallBudgetSecs ? formatDurationSecs(this.config.wallBudgetSecs) : "限定墙钟"}内获得经独立验算的最佳单解`;
    const lines: string[] = [
      `# ${this.problem.title} — Meta-Evolve 多核求解与算法演化报告`,
      "",
      `- **问题**: \`${this.problem.name}\`（最小化 \`${obj.metric}\`）`,
      `- **运行目标**: ${goalLabel}`,
      `- **运行目录**: \`${this.runDir}\``,
      `- **更新时间**: ${nowTimestamp()}`,
      `- **演化模式**: \`${this.config.mode}\` | 已完成代数：${this.completedGenerations} / 上限 ${this.config.maxGenerations} | 范式换血次数：${this.refreshCount}`,
      `- **停止状态**: ${this.stoppedEarly ? `提前停止（${this.stopReason}）` : this.runCompleted ? `已完成（${this.stopReason || "已完成全部预算与收尾"}）` : this.synthesisCompleted ? "已完成全部阶段与收尾" : "进行中"}`,
      `- **Agent 后端**: \`${this.config.agentsSummary || this.config.defaultAgent}\`（Meta: \`${this.config.metaAgent}\`）`,
      `- **算法评测基准**: budget=\`${this.config.evalFullBudget}s\`, seeds=\`${this.config.evalSeeds}\`, 行数软/硬上限=\`${this.config.codeLineSoftLimit}/${this.config.codeLineHardLimit}\``,
      `- **自演化资产**: 洞察笔记 \`knowledge/insights.md\` | 自建诊断 \`tools/diagnose.ts\` | 共享内核 \`shared/\` | 动态岛屿 \`islands.json\` | 精英解池 \`solutions/pool.json\``,
      "",
    ];

    // 若存在精英解池（solution 模式），优先高亮展示全局极致最优解战果
    const poolState = readJsonIfExists<SolutionPoolState>(path.join(this.runDir, "solutions", "pool.json"));
    const foundryStats =
      this.foundrySummary ??
      readJsonIfExists<FoundrySummary>(path.join(this.runDir, "foundry", "foundry_stats.json"));
    if (poolState && poolState.bestObjective !== null && poolState.solutions.length > 0) {
      const bestSol = poolState.solutions[0];
      const artName = path.basename(existingSolutionPath(path.join(this.runDir, "champion")));
      lines.push(
        "## 全局极致最优解战果（官方评分器独立验算）",
        "",
        `- **全局最优目标值**: **\`${bestSol.objective}\`**（解 ID: \`${bestSol.id}\`）`,
        `- **发现时刻**: 墙钟 \`${formatDurationSecs(bestSol.elapsedWallSecs)}\`（${bestSol.foundAt}）`,
        `- **产出算法**: \`${bestSol.sourceAlgorithmId}\`（${bestSol.sourceAlgorithmName}，方式=\`${bestSol.sourceMode}\`${bestSol.parentSolutionId ? `，热启动父解=\`${bestSol.parentSolutionId}\`` : ""}，seed=${bestSol.seed}）`,
        `- **冠军解文件**: \`${path.join(this.runDir, "champion", artName)}\``,
        `- **解池规模与吞吐**: 在池 ${poolState.solutions.length}/${poolState.poolSize} 席，覆盖 ${new Set(poolState.solutions.map((s) => s.rootBasinId ?? s.id)).size} 个谱系根 | 累计官方验算 ${poolState.totalEvaluated} 次、入池 ${poolState.totalAdmitted} 次`,
        "",
      );
      if (Object.keys(bestSol.metrics).length > 0) {
        const mPairs = Object.entries(bestSol.metrics)
          .map(([k, v]) => `\`${k}=${v}\``)
          .join(" | ");
        lines.push(`- **最优解附加指标**: ${mPairs}`, "");
      }
      if (poolState.improvements.length > 0) {
        lines.push(
          "### 最优解墙钟收敛轨迹",
          "",
          "| 墙钟时刻 | 新最优目标 | 来源算法 | 方式 | 解 ID |",
          "| ---: | ---: | --- | --- | --- |",
        );
        for (const ev of poolState.improvements) {
          lines.push(
            `| ${formatDurationSecs(ev.elapsedWallSecs)} | **${ev.objective}** | \`${ev.algorithmId}\`（${ev.algorithmName}） | \`${ev.mode}\` | \`${ev.solutionId}\` |`,
          );
        }
        lines.push("");
      }
    }

    const trials = readTrials(this.runDir);
    if (trials.length) {
      lines.push(
        "## 官方评测与工厂的合并贡献",
        "",
        "| 算法 | 用途 | 试次 | 严改父解 | 刷新纪录 | 用核秒 |",
        "| --- | --- | ---: | ---: | ---: | ---: |",
      );
      const rows = new Map<string, { runs: number; improved: number; records: number; cost: number }>();
      for (const t of trials) {
        const key = `${t.algorithmId} | ${t.mode}`;
        const row = rows.get(key) ?? { runs: 0, improved: 0, records: 0, cost: 0 };
        row.runs++;
        row.records += Number(Boolean(t.newBest));
        row.cost += t.wallSecs * (t.threads ?? 1);
        if (t.parentObjective !== undefined && t.objective !== null && t.objective < t.parentObjective)
          row.improved++;
        rows.set(key, row);
      }
      for (const [key, r] of [...rows].sort((a, b) => b[1].records - a[1].records)) {
        lines.push(`| ${key} | ${r.runs} | ${r.improved} | ${r.records} | ${r.cost.toFixed(1)} |`);
      }
      lines.push("");
    }

    if (foundryStats && foundryStats.algorithms.length > 0) {
      lines.push(
        "## 求解工厂与各算法实测",
        "",
        `- 工厂任务：**${foundryStats.totalWorkersRuns}** 次 | 工厂累计用核时长：**${formatDurationSecs(foundryStats.totalCpuSecs)}** | 墙钟：**${formatDurationSecs(foundryStats.wallElapsedSecs)}**`,
        "",
        trials.length
          ? "算法行汇总官方评测与工厂试次；上方工厂累计数只含后台任务。"
          : "本运行保留当时的工厂统计。",
        "",
        "| 算法 ID | 名称 | 角色 | 主挡位 | 运行(冷/热) | 入池 | 热改父解 | 破纪录 | 独立最优 | 多时长实测曲线 | CPU 耗时 |",
        "| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | --- | ---: |",
      );
      for (const a of foundryStats.algorithms) {
        const nameLabel = a.pruned ? `${a.name.slice(0, 22)}(休眠)` : a.name.slice(0, 28);
        const lvLabel =
          a.coldLevel !== undefined && a.warmLevel !== undefined
            ? `C:${formatBudgetLevel(a.coldLevel)}/W:${formatBudgetLevel(a.warmLevel)}`
            : a.currentLevel !== undefined
              ? formatBudgetLevel(a.currentLevel)
              : "-";
        const curveStr = a.levelCurve
          ? Object.entries(a.levelCurve)
              .sort((x, y) => Number(x[0].slice(1)) - Number(y[0].slice(1)))
              .map(([k, v]) => `${k}:${v.best ?? "-"}(${v.runs})`)
              .join("→")
          : "-";
        lines.push(
          `| \`${a.id}\` | ${nameLabel} | \`${a.role}\` | \`${lvLabel}\` | ${a.runs} (${a.coldRuns}/${a.warmRuns}) | ${a.admitted} | ${a.warmImprovements ?? 0} | **${a.bestImprovements}** | ${a.bestObjective ?? "-"} | ${curveStr} | ${formatDurationSecs(a.totalCpuSecs)} |`,
        );
      }
      lines.push("");
    }

    if (this.importedAlgorithms.length > 0) {
      lines.push(
        "## 跨运行导入的历史精英解法（只读参考）",
        "",
        this.formatImportedAlgorithmsForPrompt(12),
        "",
      );
    }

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
        `- **冷启动校准领先者**: \`${champ.id}\`（\`${champ.agentName || "-"}\`）— **${champ.algorithmName || champ.islandSlug}** | ${this.formatBriefMetrics(champ)}${deltaStr}`,
      );
    }
    lines.push("");

    // 全局排行榜
    const hdr = ["排名", "ID", "代", "岛屿", "行数", "算法名称", "热启动(Δ)", ...disp.map((d) => d.label)];
    const sep = ["---:", "---", "---:", "---", "---:", "---", "---:", ...disp.map(() => "---:")];
    lines.push("## 冷启动校准排名（Top 15）", "", `| ${hdr.join(" | ")} |`, `| ${sep.join(" | ")} |`);
    this.validIndividuals()
      .slice(0, 15)
      .forEach((ind, idx) => {
        const mvals = disp.map((d) => {
          const s = formatMetricValue(ind.metrics[d.metric], d.fmt);
          return d.metric === obj.metric ? `**${s}**` : s;
        });
        const warmCell = [
          typeof ind.warmObjective === "number"
            ? `${ind.warmObjective}${typeof ind.warmDelta === "number" ? ` (${ind.warmDelta >= 0 ? "+" : ""}${ind.warmDelta})` : ""}`
            : "-",
        ];
        lines.push(
          `| ${idx + 1} | \`${ind.id}\` | ${ind.generation} | \`${ind.islandSlug}\` | ${ind.codeLines} | ${(ind.algorithmName || "-").slice(0, 36)} | ${[...warmCell, ...mvals].join(" | ")} |`,
        );
      });
    lines.push("");

    // 4 维帕累托前沿
    const front = this.paretoFrontier();
    if (front.length > 0) {
      lines.push(
        "## 4 维帕累托前沿（主目标 × 代码行数 × 跨种子极差 × 评估吞吐）",
        "",
        `| ID | 代 | 岛屿 | ${obj.metric} | 行数 | 极差 | 吞吐(步/秒) | 效率倍速 | 算法名称 |`,
        "| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | --- |",
      );
      for (const f of front) {
        const ratio = f.metrics.throughput_ratio ?? this.computeThroughputRatio(f);
        lines.push(
          `| \`${f.id}\` | ${f.generation} | \`${f.islandSlug}\` | ${formatMetricValue(f.primaryMetric, "g")} | ${f.codeLines} | ${formatMetricValue(f.metrics.seed_spread, "g")} | ${formatMetricValue(f.metrics.moves_per_sec, ",.0f")} | ${ratio > 0 ? `${ratio.toFixed(2)}x` : "-"} | ${f.algorithmName} |`,
        );
      }
      lines.push("");
    }

    // 代际元反思与自适应审计
    if (this.audits.length > 0) {
      lines.push(
        "## Meta-Director 元反思与自适应演化审计",
        "",
        "有开场快照的代次按单解纪录统计；早期运行保留当时采用的冷启判据。",
        "",
        "| 代 | 纪录进展（旧运行见说明） | 配对种子胜场 | 帕累托扩展 | 新颖度 | 停滞连计 | 最终决策 | 决策说明 |",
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

    const evidence = Object.values(this.individuals)
      .filter((i) => i.role !== "baseline")
      .map((ind) => [ind.id, this.evidenceSummary(ind)]);
    if (evidence.some(([, text]) => text)) {
      lines.push("## 机制消融与配对证据", "");
      for (const [id, text] of evidence) if (text) lines.push(`- \`${id}\`　${text}`);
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
          const pv = h.valid ? formatMetricValue(h.primaryMetric, "g") : "FAIL";
          lines.push(
            `| ${h.generation} | \`${h.id}\` | ${h.valid ? "✅" : "❌"} | ${h.codeLines} | ${pv} | \`${rel}\` | ${hyp} |`,
          );
        }
      }
      lines.push("");
    }

    if (champ?.diagnosticsSummary) {
      lines.push(`## 冷启动校准摘要（\`${champ.id}\`）`, "", "```text", champ.diagnosticsSummary, "```", "");
    }
    if (champ?.customDiagnostics) {
      lines.push(
        `## 冷启动校准解的诊断（\`tools/diagnose.ts\`）`,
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

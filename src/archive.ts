/**
 * 持久化多岛演化数据库（v3）：
 * - 动态岛屿谱系与淘汰历史（由 Scout / Meta-Director 自主创建与演化）
 * - 4 维帕累托前沿追踪（主目标 × 代码紧凑度 × 跨种子稳定性 × 评估吞吐）
 * - 配对多种子统计显著性检测、跨岛同质化审计与自适应停滞/换血状态追踪
 */

import fs from "node:fs";
import path from "node:path";
import { isObjectiveBetter, orientMetric } from "./problem.ts";
import type {
  EvalReport,
  FoundrySummary,
  GenerationAudit,
  HypothesisItem,
  Individual,
  IslandSpec,
  PersistedState,
  ProblemConfig,
  RunSettings,
  SolutionPoolState,
} from "./types.ts";
import {
  countFileLines,
  ensureDir,
  formatBudgetLevel,
  formatDurationSecs,
  formatMetricValue,
  nowTimestamp,
  readJsonIfExists,
  sha256Hex,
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
  runCompleted = false;
  startedAtMs?: number;
  deadlineAtMs?: number;
  foundrySummary?: FoundrySummary;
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
      schemaVersion: 5,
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
      runCompleted: this.runCompleted,
      startedAtMs: this.startedAtMs,
      deadlineAtMs: this.deadlineAtMs,
      foundrySummary: this.foundrySummary,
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
    const normalizedConfig: RunSettings = {
      ...raw.config,
      goal: raw.config.goal ?? "algorithm",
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
    const dir = this.problem.objective.direction;
    const bestOriented = orientMetric(dir, valids[0].primaryMetric);
    const tolerance = Math.max(Math.abs(bestOriented) * 0.06, 5.0);

    const eligible = valids.filter((i) => orientMetric(dir, i.primaryMetric) <= bestOriented + tolerance);

    const vec = (i: Individual & { primaryMetric: number }): [number, number, number, number] => [
      orientMetric(dir, i.primaryMetric),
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
    if (this.config.goal === "solution") {
      const warmBreakers = valids.filter((i) => {
        if (typeof i.warmDelta !== "number" || !Number.isFinite(i.warmDelta)) return false;
        return dir === "minimize" ? i.warmDelta < 0 : i.warmDelta > 0;
      });
      warmBreakers.sort((a, b) => {
        const da = dir === "minimize" ? (a.warmDelta ?? 0) : -(a.warmDelta ?? 0);
        const db = dir === "minimize" ? (b.warmDelta ?? 0) : -(b.warmDelta ?? 0);
        return da - db;
      });
      for (const wb of warmBreakers.slice(0, 2)) {
        if (!front.some((f) => f.id === wb.id)) front.push(wb);
      }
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

  /** 客观评估第 `gen` 代是否取得了统计显著的主目标推进或实质性帕累托前沿扩展。 */
  evaluateGenerationProgress(gen: number): GenerationProgressEval {
    const genCands = this.validIndividuals(gen).filter(
      (i) => i.generation === gen && !i.unchangedFromParent,
    );
    const prevBest = this.globalBest(gen - 1);
    const realValidUpToGen = this.validIndividuals(gen).filter((i) => !i.unchangedFromParent);
    const curBest = realValidUpToGen.length > 0 ? realValidUpToGen[0] : this.globalBest(gen);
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
      prevBestPrimary: prevBest?.primaryMetric ?? null,
      newBestPrimary: curBest?.primaryMetric ?? null,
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
    // 优先沿袭本岛自身血统（即便本代刚重置无有效史也优先退回干净基线，而非用全局冠军覆写异构岛屿）
    const ownBest = this.islandBest(islandIdx, minGen) ?? this.islandBest(islandIdx);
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

    // 记录官方同步热启动评测指标与结构位移（solution 模式下由 verifier 并行产出）
    if (typeof report.warm_base_objective === "number" && Number.isFinite(report.warm_base_objective)) {
      ind.warmBaseObjective = report.warm_base_objective;
    }
    if (typeof report.warm_start_objective === "number" && Number.isFinite(report.warm_start_objective)) {
      ind.warmObjective = report.warm_start_objective;
      metrics.warm_objective = report.warm_start_objective;
    }
    if (typeof report.warm_delta === "number" && Number.isFinite(report.warm_delta)) {
      ind.warmDelta = report.warm_delta;
      metrics.warm_delta = report.warm_delta;
    }
    if (typeof report.warm_distance === "number" && Number.isFinite(report.warm_distance)) {
      ind.warmDistance = report.warm_distance;
      metrics.warm_distance = report.warm_distance;
    }
    if (
      typeof report.warm_mid_base_objective === "number" &&
      Number.isFinite(report.warm_mid_base_objective)
    ) {
      ind.warmMidBaseObjective = report.warm_mid_base_objective;
    }
    if (typeof report.warm_mid_objective === "number" && Number.isFinite(report.warm_mid_objective)) {
      ind.warmMidObjective = report.warm_mid_objective;
      metrics.warm_mid_objective = report.warm_mid_objective;
    }
    if (typeof report.warm_mid_delta === "number" && Number.isFinite(report.warm_mid_delta)) {
      ind.warmMidDelta = report.warm_mid_delta;
      metrics.warm_mid_delta = report.warm_mid_delta;
    }
    if (typeof report.warm_mid_distance === "number" && Number.isFinite(report.warm_mid_distance)) {
      ind.warmMidDistance = report.warm_mid_distance;
      metrics.warm_mid_distance = report.warm_mid_distance;
    }
    if (report.level_scores && typeof report.level_scores === "object") {
      ind.levelScores = { ...report.level_scores };
    }
    if (typeof report.scaling_gain_2x === "number" && Number.isFinite(report.scaling_gain_2x)) {
      ind.scalingGain2x = report.scaling_gain_2x;
      metrics.scaling_gain_2x = report.scaling_gain_2x;
    }
    if (typeof report.telemetry_warning === "string" && report.telemetry_warning.trim()) {
      ind.telemetryWarning = report.telemetry_warning.trim();
    } else {
      ind.telemetryWarning = undefined;
    }

    // 核对候选源码与主父代是否逐字节一致（防止回退零改动文件靠随机种子噪声被误判为显著进步）
    ind.unchangedFromParent = false;
    const primaryParent = ind.parentIds.length > 0 ? this.individuals[ind.parentIds[0]] : undefined;
    if (
      primaryParent &&
      fs.existsSync(ind.codePath) &&
      fs.existsSync(primaryParent.codePath)
    ) {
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

  syncChampionFiles(syncToTarget = false): Individual | null {
    const champ = this.globalBest();
    if (!champ) return null;
    const champDir = path.join(this.runDir, "champion");
    ensureDir(champDir);

    if (fs.existsSync(champ.codePath)) {
      fs.copyFileSync(champ.codePath, path.join(champDir, `best_${this.problem.candidateFilename}`));
    }
    // 在 solution 模式下，champion 解文件由 SolutionPool 独占维护，绝不用较弱的单次算法评测产物覆盖全局最优解
    const poolState = readJsonIfExists<SolutionPoolState>(path.join(this.runDir, "solutions", "pool.json"));
    const poolHasBest = Boolean(this.config.goal === "solution" && poolState?.bestSolutionId);
    if (!poolHasBest && champ.artifactPath && fs.existsSync(champ.artifactPath)) {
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

    const goalLabel =
      this.config.goal === "solution"
        ? `\`solution\`（限定总预算 ${this.config.cores} 核 × ${this.config.wallBudgetSecs ? formatDurationSecs(this.config.wallBudgetSecs) : "-"} 从零寻找极致最优解）`
        : `\`algorithm\`（冷启动单核算法公平演化）`;

    const lines: string[] = [
      `# ${this.problem.title} — Meta-Evolve ${this.config.goal === "solution" ? "多核极限求解与共演化报告" : "自适应多岛算法演化报告"}`,
      "",
      `- **问题**: \`${this.problem.name}\`（${obj.direction} \`${obj.metric}\`）`,
      `- **运行目标**: ${goalLabel}`,
      `- **运行目录**: \`${this.runDir}\``,
      `- **更新时间**: ${nowTimestamp()}`,
      `- **演化模式**: \`${this.config.mode}\` | 已完成代数：${this.completedGenerations} / 上限 ${this.config.maxGenerations} | 范式换血次数：${this.refreshCount}`,
      `- **停止状态**: ${this.stoppedEarly ? `提前停止（${this.stopReason}）` : this.runCompleted ? `已完成（${this.stopReason || "已完成全部预算与收尾"}）` : this.synthesisCompleted ? "已完成全部阶段与收尾" : "进行中"}`,
      `- **Agent 后端**: \`${this.config.agentsSummary || this.config.defaultAgent}\`（Meta: \`${this.config.metaAgent}\`）`,
      `- **算法评测基准**: budget=\`${this.config.evalFullBudget}s\`, seeds=\`${this.config.evalSeeds}\`, 行数软/硬上限=\`${this.config.codeLineSoftLimit}/${this.config.codeLineHardLimit}\``,
      `- **自演化资产**: 洞察笔记 \`knowledge/insights.md\` | 自建诊断 \`tools/diagnose.ts\` | 共享内核 \`shared/\` | 动态岛屿 \`islands.json\`${this.config.goal === "solution" ? " | 精英解池 `solutions/pool.json`" : ""}`,
      "",
    ];

    // 若存在精英解池（solution 模式），优先高亮展示全局极致最优解战果
    const poolState = readJsonIfExists<SolutionPoolState>(path.join(this.runDir, "solutions", "pool.json"));
    const foundryStats =
      this.foundrySummary ??
      readJsonIfExists<FoundrySummary>(path.join(this.runDir, "foundry", "foundry_stats.json"));
    if (poolState && poolState.bestObjective !== null && poolState.solutions.length > 0) {
      const bestSol = poolState.solutions[0];
      const artName = this.problem.verifier.artifactFilename ?? "best_solution.txt";
      lines.push(
        "## 全局极致最优解战果（官方评分器独立验算）",
        "",
        `- **全局最优目标值**: **\`${bestSol.objective}\`**（解 ID: \`${bestSol.id}\`）`,
        `- **发现时刻**: 墙钟 \`${formatDurationSecs(bestSol.elapsedWallSecs)}\`（${bestSol.foundAt}）`,
        `- **产出算法**: \`${bestSol.sourceAlgorithmId}\`（${bestSol.sourceAlgorithmName}，方式=\`${bestSol.sourceMode}\`${bestSol.parentSolutionId ? `，热启动父解=\`${bestSol.parentSolutionId}\`` : ""}，seed=${bestSol.seed}）`,
        `- **冠军解文件**: \`${path.join(this.runDir, "champion", artName)}\``,
        `- **解池规模与吞吐**: 在池 ${poolState.solutions.length}/${poolState.poolSize} 个不同盆地解 | 累计官方验算 ${poolState.totalEvaluated} 次、入池 ${poolState.totalAdmitted} 次`,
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

    if (foundryStats && foundryStats.algorithms.length > 0) {
      lines.push(
        "## 多核求解工厂（SolutionFoundry）算法贡献榜",
        "",
        `- 累计求解任务：**${foundryStats.totalWorkersRuns}** 次 | 累计消耗 CPU：**${formatDurationSecs(foundryStats.totalCpuSecs)}** | 墙钟：**${formatDurationSecs(foundryStats.wallElapsedSecs)}**`,
        "",
        "| 算法 ID | 名称 | 角色 | 主挡位 | 运行(冷/热) | 入池 | 热改父解 | 破纪录 | 独立最优 | 多时长实测曲线 | CPU 耗时 |",
        "| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | --- | ---: |",
      );
      for (const a of foundryStats.algorithms) {
        const nameLabel = a.pruned ? `${a.name.slice(0, 22)}(休眠)` : a.name.slice(0, 28);
        const lvLabel = a.currentLevel !== undefined ? formatBudgetLevel(a.currentLevel) : "-";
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
    const showWarmCol = this.config.goal === "solution";
    const hdr = [
      "排名",
      "ID",
      "代",
      "岛屿",
      "行数",
      "算法名称",
      ...(showWarmCol ? ["热启动(Δ)"] : []),
      ...disp.map((d) => d.label),
    ];
    const sep = [
      "---:",
      "---",
      "---:",
      "---",
      "---:",
      "---",
      ...(showWarmCol ? ["---:"] : []),
      ...disp.map(() => "---:"),
    ];
    lines.push("## 全局排行榜（Top 15）", "", `| ${hdr.join(" | ")} |`, `| ${sep.join(" | ")} |`);
    this.validIndividuals()
      .slice(0, 15)
      .forEach((ind, idx) => {
        const mvals = disp.map((d) => {
          const s = formatMetricValue(ind.metrics[d.metric], d.fmt);
          return d.metric === obj.metric ? `**${s}**` : s;
        });
        const warmCell = showWarmCol
          ? [
              typeof ind.warmObjective === "number"
                ? `${ind.warmObjective}${typeof ind.warmDelta === "number" ? ` (${ind.warmDelta >= 0 ? "+" : ""}${ind.warmDelta})` : ""}`
                : "-",
            ]
          : [];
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
          `| \`${f.id}\` | ${f.generation} | \`${f.islandSlug}\` | ${formatMetricValue(f.primaryMetric, ".2f")} | ${f.codeLines} | ${formatMetricValue(f.metrics.seed_spread, "d")} | ${formatMetricValue(f.metrics.moves_per_sec, ",.0f")} | ${ratio > 0 ? `${ratio.toFixed(2)}x` : "-"} | ${f.algorithmName} |`,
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

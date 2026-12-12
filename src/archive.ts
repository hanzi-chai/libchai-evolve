/**
 * 持久化多岛演化数据库（v3）：
 * - 动态岛屿谱系与淘汰历史（由 Scout / Meta-Director 自主创建与演化）
 * - 解与算法的帕累托前沿（算法另计源码行数、跨种子极差与吞吐）
 * - 配对多种子统计显著性检测、跨岛同质化审计与自适应停滞/换血状态追踪
 */

import fs from "node:fs";
import path from "node:path";
import { dominance, equalObjectives, frontier, rankByFront } from "./objectives.ts";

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
} from "./types.ts";
import {
  countFileLines,
  ensureDir,
  formatBudgetLevel,
  formatDurationSecs,
  nowTimestamp,
  readJsonIfExists,
  sha256Hex,
  writeJsonAtomic,
} from "./utils.ts";

type EvaluatedIndividual = Individual & { objectives: NonNullable<Individual["objectives"]> };
function hasObjectives(ind: Individual): ind is EvaluatedIndividual {
  return ind.valid && ind.objectives !== null;
}

function atomicCopy(source: string, target: string): void {
  const tmp = `${target}.${process.pid}.tmp`;
  fs.copyFileSync(source, tmp);
  fs.renameSync(tmp, target);
}

export interface GenerationProgressEval {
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
      schemaVersion: 6,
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
    if (raw.schemaVersion !== 6) throw new Error("运行档案未采用 objectives 协议");
    const db = new IslandDB(runDir, { ...problem, targets: raw.config.targets }, raw.config, raw.specs);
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

  rankIndividuals(items: Individual[]): Individual[] {
    const valid = items
      .filter(hasObjectives)
      .sort(
        (a, b) =>
          (b.foundryBestImprovements ?? 0) - (a.foundryBestImprovements ?? 0) ||
          a.codeLines - b.codeLines ||
          a.id.localeCompare(b.id),
      );
    return [
      ...rankByFront(valid, (i) => i.objectives, this.problem.targets),
      ...items.filter((i) => !i.valid),
    ];
  }

  validIndividuals(maxGen?: number): EvaluatedIndividual[] {
    return this.rankIndividuals(
      Object.values(this.individuals).filter(
        (i) => i.valid && (maxGen === undefined || i.generation <= maxGen),
      ),
    ).filter(hasObjectives);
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
    return this.rankIndividuals(cands)[0];
  }

  /** 将统一多核求解工厂的实测极值与热改战绩回写至档案个体，消除前后台评价割裂 */
  syncFoundryStats(summary?: FoundrySummary | null): boolean {
    if (!summary || !Array.isArray(summary.algorithms)) return false;
    let changed = false;
    for (const st of summary.algorithms) {
      const ind = this.individuals[st.id];
      if (!ind) continue;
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

  compareForDeepRefinement(a: Individual, b: Individual): number {
    return (
      (b.foundryBestImprovements ?? 0) - (a.foundryBestImprovements ?? 0) ||
      (b.foundryWarmImprovements ?? 0) - (a.foundryWarmImprovements ?? 0)
    );
  }

  /** 按岛屿角色返回最匹配的主父代（breaker/refine 看深水破壁实效，其余看冷启均值与缩放） */
  islandBestForMode(islandIdx: number, mode?: IslandSpec["mode"], minGen?: number): Individual | null {
    const eligible = this.islandHistory(islandIdx).filter(
      (i) => i.valid && (minGen === undefined || i.generation >= minGen),
    );
    if (!eligible.length) return null;
    const pool = readJsonIfExists<SolutionPoolState>(path.join(this.runDir, "solutions", "pool.json"));
    const producers = new Set(pool?.frontier.map((s) => s.sourceAlgorithmId));
    const cands = eligible.filter(
      (i) =>
        !i.pairedEvidence ||
        i.pairedEvidence.verdict !== "worse" ||
        producers.has(i.id) ||
        !eligible.some((p) => p.id === i.pairedEvidence?.parentId),
    );
    if (mode === "breaker" || mode === "refine") {
      cands.sort((a, b) => this.compareForDeepRefinement(a, b));
      return cands[0];
    }
    return this.rankIndividuals(cands)[0];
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
    addList(recent, Math.max(4, Math.ceil(limit * 0.4)));
    addList(byDeep, Math.max(4, Math.ceil(limit * 0.35)));
    addList(allValids, Math.max(4, Math.ceil(limit * 0.35)));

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

  /** 算法比较额外考察各目标的跨种子极差、代码行数和吞吐。解的实际前沿仅按问题目标维护。 */
  private calibrationIndicators(ind: EvaluatedIndividual): Record<string, number> {
    const axes: Record<string, number> = {
      code_lines: ind.codeLines,
      negative_throughput: -(ind.metrics.moves_per_sec ?? 0),
    };
    const seeds = Object.values(ind.seedScores);
    for (const [key, mean] of Object.entries(ind.objectives)) {
      axes[`mean/${key}`] = this.problem.targets.some((t) => t.metric === key && t.direction === "max")
        ? -mean
        : mean;
      const values = seeds.map((s) => s[key]);
      axes[`spread/${key}`] = values.length ? Math.max(...values) - Math.min(...values) : 0;
    }
    return axes;
  }

  paretoFrontier(maxGen?: number): EvaluatedIndividual[] {
    const measured = this.validIndividuals(maxGen).map((ind) => ({
      ind,
      axes: this.calibrationIndicators(ind),
    }));
    return frontier(measured, (i) => i.axes, []).map((i) => i.ind);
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

  captureGenerationStart(gen: number): void {
    const file = this.generationOpeningPath(gen);
    if (!fs.existsSync(file)) {
      const pool = readJsonIfExists<SolutionPoolState>(path.join(this.runDir, "solutions", "pool.json"));
      writeJsonAtomic(file, { expansions: pool?.improvements.length ?? 0 });
    }
  }

  evaluateGenerationProgress(gen: number): GenerationProgressEval {
    const before = readJsonIfExists<{ expansions: number }>(this.generationOpeningPath(gen));
    const pool = readJsonIfExists<SolutionPoolState>(path.join(this.runDir, "solutions", "pool.json"));
    const pairs = this.validIndividuals(gen)
      .filter((i) => i.generation === gen)
      .flatMap((i) => i.pairedEvidence?.pairs ?? []);
    const old = this.paretoFrontier(gen - 1);
    const newParetoIds = this.paretoFrontier(gen)
      .filter(
        (i) =>
          i.generation === gen &&
          !i.unchangedFromParent &&
          !old.some((o) => equalObjectives(this.calibrationIndicators(o), this.calibrationIndicators(i))),
      )
      .map((i) => i.id);
    return {
      primaryImproved: !!before && (pool?.improvements.length ?? 0) > before.expansions,
      pairedSeedWins: pairs.filter((p) => dominance(p.candidate, p.parent, this.problem.targets) < 0).length,
      pairedSeedTotal: pairs.length,
      paretoExpanded: !!newParetoIds.length,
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

    const donor = this.rankIndividuals(otherChamps)[islandIdx % otherChamps.length];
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
    const selected = this.rankIndividuals(champs).slice(0, k);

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

    if (!report.objectives) throw new Error("有效评测缺少目标向量");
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
    ind.metrics = { ...report.metrics, code_lines: ind.codeLines };
    ind.seedScores = report.seed_scores ?? {};
    ind.objectives = report.objectives;
    return ind;
  }

  syncChampionFiles(): Individual | null {
    const state = readJsonIfExists<SolutionPoolState>(path.join(this.runDir, "solutions", "pool.json"));
    const best = state?.frontier.find((s) => s.id === state.bestSolutionId);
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
      objectives: best.objectives,
      metrics: best.metrics,
      solutionId: best.id,
      algorithmId: best.sourceAlgorithmId,
      parentSolutionId: best.parentSolutionId,
      seed: best.seed,
    });
    return producer ?? null;
  }

  recordToProblemLedger(ind: Individual, problemResultsDir: string): void {
    ensureDir(problemResultsDir);
    fs.appendFileSync(
      path.join(problemResultsDir, "experiments.jsonl"),
      JSON.stringify({
        timestamp: nowTimestamp(),
        run: this.runDir,
        id: ind.id,
        generation: ind.generation,
        island: ind.islandSlug,
        agent: ind.agentName,
        targets: this.problem.targets,
        objectives: ind.objectives,
        codeLines: ind.codeLines,
        algorithm: ind.algorithmName,
      }) + "\n",
    );
  }

  /** 官方留出配对和岛内自测分开标注，最后一代未能安排元反思时也保留消融。 */
  evidenceSummary(ind: Individual): string {
    const data = readJsonIfExists<{ ablations?: Array<Record<string, unknown>> }>(
      path.join(path.dirname(ind.codePath), "agent_result.json"),
    );
    const evidence = ind.pairedEvidence;
    const details = evidence
      ? [
          `独立留出配对 ${evidence.mode}，${evidence.budgetSecs}s，父代 ${evidence.parentId}${evidence.parentSolutionId ? "，初解 " + evidence.parentSolutionId : ""}，${evidence.pairs.map((p) => `${p.seed}:${JSON.stringify(p.parent)}→${JSON.stringify(p.candidate)}`).join("、") || "预算内未获完整配对"}，${{ supported: "两次同向改善", worse: "两次同向退步", uncertain: "证据待定" }[evidence.verdict]}`,
        ]
      : [];
    for (const a of Array.isArray(data?.ablations) ? data.ablations : []) {
      if (
        a &&
        typeof a.seed === "number" &&
        typeof a.metric === "string" &&
        typeof a.controlValue === "number" &&
        typeof a.variantValue === "number"
      ) {
        details.push(
          `岛内消融 ${a.hypothesis}，${a.control} / ${a.variant}，${a.initId ?? "冷启"}，种子 ${a.seed}，${a.budgetSecs}s，${a.metric} ${a.controlValue}→${a.variantValue}`,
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
      const stats = [a.objectives ? JSON.stringify(a.objectives) : "", `${a.codeLines}行`]
        .filter(Boolean)
        .join("，");
      const mech = a.keyMechanisms.length > 0 ? ` | 机制：${a.keyMechanisms.slice(0, 3).join("；")}` : "";
      return `${idx + 1}. \`${a.id}\`（来源 \`${a.originRun}\`，${a.algorithmName}，${stats}）| 源码：\`${a.codePath}\`${mech}`;
    });
    return rows.join("\n");
  }

  formatBriefMetrics(ind: Individual): string {
    if (!ind.valid || !ind.objectives) return `无效（${ind.error.slice(0, 80)}）`;
    const parts = [JSON.stringify(ind.objectives)];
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
    const goalLabel = this.problem.targets.length
      ? JSON.stringify(this.problem.targets)
      : "最小化评分器返回的全部目标";
    const lines: string[] = [
      `# ${this.problem.title} — Meta-Evolve 多核求解与算法演化报告`,
      "",
      `- **问题**: \`${this.problem.name}\``,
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
    if (poolState?.frontier.length) {
      lines.push(
        "## 实测解前沿",
        "",
        "| 解 | 目标向量 | 求解器 | 种子 | 发现时间 |",
        "| --- | --- | --- | ---: | --- |",
      );
      for (const p of poolState.frontier)
        lines.push(
          `| [${p.id}](solutions/${path.basename(p.filePath)}) | ${JSON.stringify(p.objectives)} | ${p.sourceAlgorithmId} | ${p.seed} | ${formatDurationSecs(p.elapsedWallSecs)} |`,
        );
      if (poolState.recommendation)
        lines.push("", `Agent 推荐 ${poolState.recommendation.id}。${poolState.recommendation.reason}`);
      lines.push("");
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
        if (
          t.parentObjectives &&
          t.objectives &&
          dominance(t.objectives, t.parentObjectives, this.problem.targets) < 0
        )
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
        "| 算法 ID | 名称 | 角色 | 主挡位 | 运行(冷/热) | 入池 | 热改父解 | 破纪录 | 前沿点数 | 各时长试次 | CPU 耗时 |",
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
              .map(([k, v]) => `${k}:${v.runs}`)
              .join("→")
          : "-";
        lines.push(
          `| \`${a.id}\` | ${nameLabel} | \`${a.role}\` | \`${lvLabel}\` | ${a.runs} (${a.coldRuns}/${a.warmRuns}) | ${a.admitted} | ${a.warmImprovements ?? 0} | **${a.bestImprovements}** | ${a.frontierSize} | ${curveStr} | ${formatDurationSecs(a.totalCpuSecs)} |`,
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
    lines.push("", "## 算法校准前沿（目标均值、极差、行数与吞吐）", "");
    for (const ind of this.paretoFrontier()) lines.push(`- ${ind.id}　${this.formatBriefMetrics(ind)}`);
    lines.push("");

    // 代际元反思与自适应审计
    if (this.audits.length > 0) {
      lines.push(
        "## Meta-Director 元反思与自适应演化审计",
        "",
        "以开场至本代结束的实测前沿更新统计进展。",
        "",
        "| 代 | 解前沿进展 | 配对种子胜场 | 帕累托扩展 | 新颖度 | 停滞连计 | 最终决策 | 决策说明 |",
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
          `| 代 | ID | 有效 | 行数 | 校准目标 | 父代/迁入 | 假设 |`,
          "| ---: | --- | --- | ---: | ---: | --- | --- |",
        );
        for (const h of hist) {
          const rel = [...h.parentIds, ...h.migrantIds.map((m) => `M:${m}`)].join(",") || "-";
          const hyp = (h.hypothesis || h.error || "-").replace(/\s+/g, " ").slice(0, 80);
          const pv = h.valid ? JSON.stringify(h.objectives) : "FAIL";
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

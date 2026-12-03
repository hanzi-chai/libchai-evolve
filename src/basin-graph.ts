/**
 * 分层宏观盆地图谱、Frontier 待抛光缓冲与枯竭证书账本（BasinGraph）：
 * - 零领域对称性假设：仅使用 problem.distance（可选钩子或格式无关通用结构距离）；
 * - 宏观盆地分裂阈值由独立冷启解之间的经验距离分布自动标定，无硬编码常数；
 * - 单宏观盆地席位封顶，防止单一盆地及其热启后代洗空解池；
 * - 枯竭证书按解 ID 绑定，精确记录已证毕无解的邻域/双亲对，实时计算未枯竭鲜度 Φ ∈ [0, 1]。
 */

import fs from "node:fs";
import path from "node:path";
import type {
  BasinGraphState,
  CertificateEntry,
  CertificateKind,
  FrontierEntry,
  LoadedProblem,
  MacroBasin,
  RegisteredOperator,
  SolutionRecord,
} from "./types.ts";
import {
  ensureDir,
  isStrictlyBetter,
  orientScore,
  quantileOf,
  readJsonIfExists,
  sha256File,
  writeJsonAtomic,
} from "./utils.ts";

export interface AdmitSolutionInput {
  sourcePath: string;
  objective: number;
  metrics?: Record<string, number>;
  evalSecs: number;
  producerOperatorId: string;
  /** 若由 refiner/recombiner 从已有解或 Frontier 派生，透传其源头造盆算子用于流水线联合归因 */
  originOperatorId?: string;
  parentIds?: string[];
  parentRootBasinId?: string;
  elapsedSecs: number;
}

export interface AdmitOutcome {
  admitted: boolean;
  isNewRecord: boolean;
  isNewMacroBasin: boolean;
  strictlyImprovedBasin: boolean;
  placedInFrontier: boolean;
  previousBestObjective: number | null;
  parentObjective: number | null;
  record?: SolutionRecord;
  basinId?: string;
}

export class BasinGraph {
  readonly problem: LoadedProblem;
  readonly dir: string;
  readonly solutionsDir: string;
  readonly activePoolDir: string;
  readonly statePath: string;
  readonly maxMacroBasins: number;
  readonly maxVariantsPerBasin: number;
  readonly maxFrontier: number;

  private state: BasinGraphState;
  /** 记录独立冷启解之间的成对距离，用于无先验自适应估计宏观盆地阈值 */
  private coldDistances: number[] = [];

  constructor(opts: {
    problem: LoadedProblem;
    dir: string;
    maxMacroBasins?: number;
    maxVariantsPerBasin?: number;
    maxFrontier?: number;
  }) {
    this.problem = opts.problem;
    this.dir = path.resolve(opts.dir);
    this.solutionsDir = path.join(this.dir, "solutions");
    this.activePoolDir = path.join(this.dir, "active_pool");
    this.statePath = path.join(this.dir, "basin_graph.json");
    this.maxMacroBasins = Math.max(4, opts.maxMacroBasins ?? 16);
    this.maxVariantsPerBasin = Math.max(1, opts.maxVariantsPerBasin ?? 3);
    this.maxFrontier = Math.max(3, opts.maxFrontier ?? 8);

    ensureDir(this.solutionsDir);
    ensureDir(this.activePoolDir);

    const loaded = readJsonIfExists<BasinGraphState>(this.statePath);
    this.state = loaded ?? {
      version: 1,
      seq: 0,
      totalEvaluated: 0,
      totalAdmitted: 0,
      bestSolutionId: null,
      bestObjective: null,
      referenceObjective: null,
      adaptiveMacroThreshold: null,
      macroBasins: [],
      frontier: [],
      certificates: {},
      recordHistory: [],
    };
  }

  getState(): BasinGraphState {
    return this.state;
  }

  getBestSolution(): SolutionRecord | null {
    if (!this.state.bestSolutionId) return null;
    for (const b of this.state.macroBasins) {
      for (const v of b.variants) {
        if (v.id === this.state.bestSolutionId) return v;
      }
    }
    return null;
  }

  getBestObjective(): number | null {
    return this.state.bestObjective;
  }

  getReferenceObjective(): number | null {
    return this.state.referenceObjective;
  }

  /** 返回按最优目标排序后的全部宏观盆地代表解 */
  getRankedBasinReps(): Array<{ basin: MacroBasin; best: SolutionRecord }> {
    const out: Array<{ basin: MacroBasin; best: SolutionRecord }> = [];
    for (const basin of this.state.macroBasins) {
      const best = basin.variants.find((v) => v.id === basin.bestSolutionId) ?? basin.variants[0];
      if (best) out.push({ basin, best });
    }
    const dir = this.problem.objective.direction;
    out.sort((a, b) => orientScore(b.basin.bestObjective, dir) - orientScore(a.basin.bestObjective, dir));
    return out;
  }

  getWorstPoolObjective(): number | null {
    const reps = this.getRankedBasinReps();
    if (reps.length === 0) return this.state.referenceObjective;
    return reps[reps.length - 1]!.basin.bestObjective;
  }

  private findSolutionById(id: string): SolutionRecord | null {
    for (const b of this.state.macroBasins) {
      const hit = b.variants.find((v) => v.id === id);
      if (hit) return hit;
    }
    for (const f of this.state.frontier) {
      if (f.solution.id === id) return f.solution;
    }
    return null;
  }

  private hasContentHash(hash: string): boolean {
    for (const b of this.state.macroBasins) {
      if (b.variants.some((v) => v.contentHash === hash)) return true;
    }
    return this.state.frontier.some((f) => f.solution.contentHash === hash);
  }

  private sortVariantsInBasin(basin: MacroBasin): void {
    const dir = this.problem.objective.direction;
    basin.variants.sort((a, b) => orientScore(b.objective, dir) - orientScore(a.objective, dir));
    const top = basin.variants[0];
    if (top) {
      basin.bestSolutionId = top.id;
      basin.bestObjective = top.objective;
    }
  }

  private persistAndSyncActivePool(): void {
    writeJsonAtomic(this.statePath, this.state);
    // 同步干净的 active_pool/ 目录供算子通过 --pool-dir 读取当前多样化宏观盆地代表解
    for (const f of fs.readdirSync(this.activePoolDir)) {
      try {
        fs.unlinkSync(path.join(this.activePoolDir, f));
      } catch {
        // 忽略并发瞬态删除错误
      }
    }
    const reps = this.getRankedBasinReps();
    for (let i = 0; i < reps.length; i++) {
      const { best } = reps[i]!;
      if (!fs.existsSync(best.filePath)) continue;
      const rankStr = String(i + 1).padStart(2, "0");
      const dst = path.join(this.activePoolDir, `rank_${rankStr}_${best.id}.sol`);
      fs.copyFileSync(best.filePath, dst);
    }
  }

  /**
   * 尝试将已通过 score.ts 验算的解纳入 BasinGraph：
   * - 按通用距离与谱系根判别归属既有宏观盆地或新开宏观盆地；
   * - 若冷启新拓扑暂未直接进入满池主榜，放入 Frontier 待抛光缓冲保护起来。
   */
  async admit(input: AdmitSolutionInput): Promise<AdmitOutcome> {
    this.state.totalEvaluated += 1;
    const prevBest = this.state.bestObjective;
    const contentHash = sha256File(input.sourcePath);

    let parentObj: number | null = null;
    if (input.parentIds && input.parentIds.length > 0) {
      const p0 = this.findSolutionById(input.parentIds[0]!);
      if (p0) parentObj = p0.objective;
    }

    // 精确去重：完全相同内容不重复入池
    if (this.hasContentHash(contentHash)) {
      writeJsonAtomic(this.statePath, this.state);
      return {
        admitted: false,
        isNewRecord: false,
        isNewMacroBasin: false,
        strictlyImprovedBasin: false,
        placedInFrontier: false,
        previousBestObjective: prevBest,
        parentObjective: parentObj,
      };
    }

    const objSpec = this.problem.objective;
    const isCold = !input.parentIds || input.parentIds.length === 0;

    // 用首个冷启解初始化仿射参考锚点（若尚无），或在冷启初期取最差值以拉出尺度跨度
    if (this.state.referenceObjective === null) {
      this.state.referenceObjective = input.objective;
    } else if (isCold && this.state.macroBasins.length < 4) {
      if (isStrictlyBetter(this.state.referenceObjective, input.objective, objSpec)) {
        this.state.referenceObjective = input.objective;
      }
    }

    // 计算到所有现有宏观盆地代表解的通用结构距离
    const reps = this.getRankedBasinReps();
    let nearestBasin: MacroBasin | null = null;
    let nearestDist = Number.POSITIVE_INFINITY;
    for (const { basin, best } of reps) {
      const d = await this.problem.distance(input.sourcePath, best.filePath);
      if (d < nearestDist) {
        nearestDist = d;
        nearestBasin = basin;
      }
      if (isCold && d > 0) {
        this.coldDistances.push(d);
        if (this.coldDistances.length > 64) this.coldDistances.shift();
      }
    }
    if (this.coldDistances.length >= 4) {
      // 自适应宏观盆地分裂阈值：独立冷启解经验中位距离的一半（完全尺度无关、格式无关）
      this.state.adaptiveMacroThreshold = 0.5 * quantileOf(this.coldDistances, 0.5);
    }

    const threshold = this.state.adaptiveMacroThreshold;
    const isDistantFromAll =
      reps.length === 0 ||
      (threshold !== null ? nearestDist >= threshold : isCold && nearestDist > 0);

    // 决定归属盆地：
    // 1) 若来自父解（refiner/recombiner）且未大幅跃迁出阈值，则保留在原谱系宏观盆地内；
    // 2) 若与所有现有宏观盆地距离均 >= 自适应阈值，则具备“新宏观盆地”资格。
    let targetBasin: MacroBasin | null = null;
    if (!isCold && input.parentRootBasinId && !isDistantFromAll) {
      targetBasin = this.state.macroBasins.find((b) => b.id === input.parentRootBasinId) ?? nearestBasin;
    } else if (!isDistantFromAll) {
      targetBasin = nearestBasin;
    }

    const nextSeq = this.state.seq + 1;
    const solId = `sol_${String(nextSeq).padStart(4, "0")}`;
    const storedPath = path.join(this.solutionsDir, `${solId}.sol`);
    const originOpId = input.originOperatorId ?? input.producerOperatorId;

    const createRecord = (rootBasinId: string): SolutionRecord => {
      this.state.seq = nextSeq;
      fs.copyFileSync(input.sourcePath, storedPath);
      return {
        id: solId,
        filePath: storedPath,
        contentHash,
        objective: input.objective,
        metrics: input.metrics,
        originOperatorId: originOpId,
        producerOperatorId: input.producerOperatorId,
        parentIds: input.parentIds ?? [],
        rootBasinId,
        discoveredAtMs: Date.now(),
        evalSecs: input.evalSecs,
      };
    };

    let isNewRecord = false;
    let strictlyImprovedBasin = false;
    let record: SolutionRecord | undefined;
    let basinId: string | undefined;

    const checkAndUpdateGlobalRecord = (rec: SolutionRecord) => {
      if (
        this.state.bestObjective === null ||
        isStrictlyBetter(rec.objective, this.state.bestObjective, objSpec)
      ) {
        isNewRecord = true;
        this.state.bestObjective = rec.objective;
        this.state.bestSolutionId = rec.id;
        this.state.recordHistory.push({
          elapsedSecs: Number(input.elapsedSecs.toFixed(2)),
          objective: rec.objective,
          solutionId: rec.id,
          producerOperatorId: rec.producerOperatorId,
          originOperatorId: rec.originOperatorId,
        });
      }
    };

    if (targetBasin) {
      // 归属既有宏观盆地：若优于盆地最差变体或盆地席位未满则入池
      this.sortVariantsInBasin(targetBasin);
      const worstVar = targetBasin.variants[targetBasin.variants.length - 1];
      const beatsBasinBest = isStrictlyBetter(input.objective, targetBasin.bestObjective, objSpec);
      const canEnterBasin =
        targetBasin.variants.length < this.maxVariantsPerBasin ||
        (worstVar !== undefined && isStrictlyBetter(input.objective, worstVar.objective, objSpec));

      if (canEnterBasin) {
        record = createRecord(targetBasin.id);
        targetBasin.variants.push(record);
        this.sortVariantsInBasin(targetBasin);
        if (targetBasin.variants.length > this.maxVariantsPerBasin) {
          targetBasin.variants.length = this.maxVariantsPerBasin;
        }
        if (beatsBasinBest) {
          strictlyImprovedBasin = true;
          targetBasin.lastImprovedAtMs = Date.now();
        }
        basinId = targetBasin.id;
        this.state.totalAdmitted += 1;
        checkAndUpdateGlobalRecord(record);
        this.persistAndSyncActivePool();
        return {
          admitted: true,
          isNewRecord,
          isNewMacroBasin: false,
          strictlyImprovedBasin,
          placedInFrontier: false,
          previousBestObjective: prevBest,
          parentObjective: parentObj,
          record,
          basinId,
        };
      }
    } else {
      // 新宏观盆地候选：若主池未满，或优于主池最弱宏观盆地，则直接开新宏观盆地
      const worstMacro = reps.length >= this.maxMacroBasins ? reps[reps.length - 1]!.basin : null;
      const canOpenDirectly =
        worstMacro === null || isStrictlyBetter(input.objective, worstMacro.bestObjective, objSpec);

      if (canOpenDirectly) {
        const newBasinId = `basin_${String(nextSeq).padStart(4, "0")}`;
        record = createRecord(newBasinId);
        const newBasin: MacroBasin = {
          id: newBasinId,
          rootSolutionId: record.id,
          bestSolutionId: record.id,
          bestObjective: record.objective,
          originOperatorId: originOpId,
          variants: [record],
          createdAtMs: Date.now(),
          lastImprovedAtMs: Date.now(),
        };
        if (worstMacro) {
          const idx = this.state.macroBasins.findIndex((b) => b.id === worstMacro.id);
          if (idx >= 0) this.state.macroBasins.splice(idx, 1);
        }
        this.state.macroBasins.push(newBasin);
        basinId = newBasinId;
        this.state.totalAdmitted += 1;
        checkAndUpdateGlobalRecord(record);
        this.persistAndSyncActivePool();
        return {
          admitted: true,
          isNewRecord,
          isNewMacroBasin: true,
          strictlyImprovedBasin: false,
          placedInFrontier: false,
          previousBestObjective: prevBest,
          parentObjective: parentObj,
          record,
          basinId,
        };
      }

      // 主池已满且暂不如主池最弱盆地，但属于全新宏观拓扑 -> 放进 Frontier 待抛光缓冲保护！
      // 仅对冷启新构型或桥接新构型开放，保留最有潜力的若干个
      if (isCold || (input.parentIds && input.parentIds.length >= 2)) {
        const frontierBasinId = `frontier_${String(nextSeq).padStart(4, "0")}`;
        const worstFront =
          this.state.frontier.length >= this.maxFrontier
            ? this.state.frontier[this.state.frontier.length - 1]
            : null;
        if (
          worstFront === null ||
          isStrictlyBetter(input.objective, worstFront.solution.objective, objSpec)
        ) {
          record = createRecord(frontierBasinId);
          this.state.frontier.push({
            solution: record,
            originOperatorId: originOpId,
            polishAttempts: 0,
            createdAtMs: Date.now(),
          });
          const dir = objSpec.direction;
          this.state.frontier.sort(
            (a, b) => orientScore(b.solution.objective, dir) - orientScore(a.solution.objective, dir),
          );
          if (this.state.frontier.length > this.maxFrontier) {
            this.state.frontier.length = this.maxFrontier;
          }
          this.persistAndSyncActivePool();
          return {
            admitted: false,
            isNewRecord: false,
            isNewMacroBasin: false,
            strictlyImprovedBasin: false,
            placedInFrontier: true,
            previousBestObjective: prevBest,
            parentObjective: parentObj,
            record,
            basinId: frontierBasinId,
          };
        }
      }
    }

    writeJsonAtomic(this.statePath, this.state);
    return {
      admitted: false,
      isNewRecord: false,
      isNewMacroBasin: false,
      strictlyImprovedBasin: false,
      placedInFrontier: false,
      previousBestObjective: prevBest,
      parentObjective: parentObj,
    };
  }

  /** 按解 ID 构造规范证书键（当盆地刷新至更优解 ID 时，旧解证书自动失效，不误剪新解） */
  static makeCertKey(role: "refiner" | "recombiner", solutionIds: string[], operatorId: string, scope = "default"): string {
    const ids = role === "recombiner" ? [...solutionIds].sort().join("|") : solutionIds[0]!;
    return `${role}:${ids}:${operatorId}:${scope}`;
  }

  recordCertificate(opts: {
    role: "refiner" | "recombiner";
    solutionIds: string[];
    basinIds: string[];
    operatorId: string;
    kind: CertificateKind;
    scope?: string;
  }): void {
    const scope = opts.scope?.trim() || "default";
    const key = BasinGraph.makeCertKey(opts.role, opts.solutionIds, opts.operatorId, scope);
    const prev = this.state.certificates[key];
    const exhausted = opts.kind === "proven_infeasible" || (prev?.exhausted ?? false);
    const stagnationCount =
      opts.kind === "improved"
        ? 0
        : (prev?.stagnationCount ?? 0) + (opts.kind === "stagnated" ? 1 : 0);

    const entry: CertificateEntry = {
      key,
      kind: exhausted ? "proven_infeasible" : opts.kind,
      operatorId: opts.operatorId,
      basinIds: opts.basinIds,
      scope,
      exhausted,
      stagnationCount,
      updatedAtMs: Date.now(),
    };
    this.state.certificates[key] = entry;
    writeJsonAtomic(this.statePath, this.state);
  }

  /** 查询单个 (目标解集合, 算子) 的未枯竭采样权重 ∈ [0, 1]（0 表示已精确证毕枯竭） */
  getEligibilityWeight(role: "refiner" | "recombiner", solutionIds: string[], operatorId: string, scope = "default"): number {
    const key = BasinGraph.makeCertKey(role, solutionIds, operatorId, scope);
    const direct = this.state.certificates[key];
    if (direct) {
      return direct.exhausted ? 0.0 : 0.5 ** direct.stagnationCount;
    }
    // 兼容算子写入自定义 certificate_scope（如 exact_k32）：查询默认作用域时聚合该算子对该解集合的全部证书
    if (scope === "default") {
      const idPart = role === "recombiner" ? [...solutionIds].sort().join("|") : solutionIds[0]!;
      const prefix = `${role}:${idPart}:${operatorId}:`;
      let minWeight = 1.0;
      for (const [k, cert] of Object.entries(this.state.certificates)) {
        if (!k.startsWith(prefix)) continue;
        if (cert.exhausted) return 0.0;
        minWeight = Math.min(minWeight, 0.5 ** cert.stagnationCount);
      }
      return minWeight;
    }
    return 1.0;
  }

  /** 弹出一个待抛光的 Frontier 条目（供快速 refiner 抛光检验新拓扑潜力） */
  pickFrontierCandidate(): FrontierEntry | null {
    const pending = this.state.frontier.filter((f) => f.polishAttempts < 2);
    if (pending.length === 0) return null;
    // 优先抛光尚未抛光过且目标相对较好的新构型
    pending.sort((a, b) => a.polishAttempts - b.polishAttempts);
    const pick = pending[0]!;
    pick.polishAttempts += 1;
    writeJsonAtomic(this.statePath, this.state);
    return pick;
  }

  removeFrontierBySolutionId(solutionId: string): void {
    const idx = this.state.frontier.findIndex((f) => f.solution.id === solutionId);
    if (idx >= 0) {
      this.state.frontier.splice(idx, 1);
      writeJsonAtomic(this.statePath, this.state);
    }
  }

  /**
   * 计算当前解池的未枯竭鲜度 Φ ∈ [0, 1]：
   * - 头部宏观盆地与活跃 refiner/recombiner 组合的平均未枯竭权重；
   * - 有待抛光 Frontier 新拓扑时平滑提升鲜度；
   * - 若无任何活跃利用算子或尚无解入池，返回 0（完全转向探索）。
   */
  computeFreshness(activeOperators: RegisteredOperator[]): number {
    const reps = this.getRankedBasinReps();
    if (reps.length === 0) return 0;

    const refiners = activeOperators.filter((o) => !o.retired && o.manifest.role === "refiner");
    const recombiners = activeOperators.filter((o) => !o.retired && o.manifest.role === "recombiner");
    if (refiners.length === 0 && recombiners.length === 0) return 0;

    const topReps = reps.slice(0, Math.min(8, reps.length));
    let sumWeight = 0;
    let totalPairs = 0;

    for (const { best } of topReps) {
      for (const op of refiners) {
        sumWeight += this.getEligibilityWeight("refiner", [best.id], op.manifest.id);
        totalPairs += 1;
      }
    }

    if (topReps.length >= 2 && recombiners.length > 0) {
      // 抽检最远与最顶尖的跨盆地对的未枯竭状态
      const pairCap = Math.min(6, topReps.length - 1);
      for (let i = 1; i <= pairCap; i++) {
        const pairIds = [topReps[0]!.best.id, topReps[i]!.best.id];
        for (const op of recombiners) {
          sumWeight += this.getEligibilityWeight("recombiner", pairIds, op.manifest.id);
          totalPairs += 1;
        }
      }
    }

    const basePhi = totalPairs > 0 ? sumWeight / totalPairs : 0;
    const unpolishedFrontier = this.state.frontier.filter((f) => f.polishAttempts < 2).length;
    const frontierBoost = unpolishedFrontier > 0 && refiners.length > 0 ? 0.25 : 0;
    return Math.max(0, Math.min(1, basePhi + frontierBoost));
  }

  /** 为某 refiner 按未枯竭权重与排名挑选最值得深挖的宏观盆地代表解 */
  pickRefinerTarget(operatorId: string): { basin: MacroBasin; best: SolutionRecord; weight: number } | null {
    const reps = this.getRankedBasinReps();
    const cands: Array<{ basin: MacroBasin; best: SolutionRecord; weight: number; score: number }> = [];
    for (let i = 0; i < reps.length; i++) {
      const { basin, best } = reps[i]!;
      const w = this.getEligibilityWeight("refiner", [best.id], operatorId);
      if (w <= 0) continue;
      // 排名越靠前（1/(i+1)）且越未枯竭（w），越优先被精修
      const rankWeight = 1 / Math.sqrt(i + 1);
      cands.push({ basin, best, weight: w, score: w * rankWeight });
    }
    if (cands.length === 0) return null;
    // 按分数做概率轮盘抽样（避免全部并发槽死盯同一盆地）
    const total = cands.reduce((s, c) => s + c.score, 0);
    let r = Math.random() * total;
    for (const c of cands) {
      r -= c.score;
      if (r <= 0) return { basin: c.basin, best: c.best, weight: c.weight };
    }
    const last = cands[cands.length - 1]!;
    return { basin: last.basin, best: last.best, weight: last.weight };
  }

  /** 为某 recombiner 挑选一对未枯竭、距离尽可能远的不同宏观盆地亲本 */
  async pickRecombinerPair(
    operatorId: string,
  ): Promise<{ a: SolutionRecord; b: SolutionRecord; basinIds: [string, string] } | null> {
    const reps = this.getRankedBasinReps();
    if (reps.length < 2) return null;

    const topN = Math.min(8, reps.length);
    const cands: Array<{ a: SolutionRecord; b: SolutionRecord; basinIds: [string, string]; score: number }> = [];
    for (let i = 0; i < topN; i++) {
      for (let j = i + 1; j < topN; j++) {
        const ra = reps[i]!;
        const rb = reps[j]!;
        const w = this.getEligibilityWeight("recombiner", [ra.best.id, rb.best.id], operatorId);
        if (w <= 0) continue;
        const dist = await this.problem.distance(ra.best.filePath, rb.best.filePath);
        const rankBonus = 1 / Math.sqrt((i + 1) * (j + 1));
        cands.push({
          a: ra.best,
          b: rb.best,
          basinIds: [ra.basin.id, rb.basin.id],
          score: w * rankBonus * (0.2 + dist),
        });
      }
    }
    if (cands.length === 0) return null;
    const total = cands.reduce((s, c) => s + c.score, 0);
    let r = Math.random() * total;
    for (const c of cands) {
      r -= c.score;
      if (r <= 0) return { a: c.a, b: c.b, basinIds: c.basinIds };
    }
    const last = cands[cands.length - 1]!;
    return { a: last.a, b: last.b, basinIds: last.basinIds };
  }
}

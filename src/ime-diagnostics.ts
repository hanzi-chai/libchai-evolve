/**
 * Reusable Chinese IME evaluation & diagnostic primitives.
 *
 * Supports arbitrary code lengths (1..5+), unweighted or frequency-weighted entries,
 * multi-variable coupling diagnostics, code-length stats, key-load balance,
 * bigram ergonomics (equivalence, same-finger, hand alternation), and solver telemetry.
 */

import type { SolverMeta } from "./rust-runner.ts";

export interface EncodedEntry {
  /** Character or word text (e.g. "的", "中国"). */
  text: string;
  /** Encoded key string (e.g. "abc", "abcd", "abcde"). */
  code: string;
  /** Optional raw element sequence key (for computing unavoidable collisions & element hotspots). */
  rawSeqKey?: string;
  /** Optional list of mutable decision elements participating in this entry (for hotspot attribution). */
  mutableElements?: string[];
  /** Optional frequency weight (default 1.0). Higher weight wins preferred first slot on collision. */
  weight?: number;
}

export interface LengthBreakdown {
  totalEntries: number;
  uniqueCodes: number;
  collisions: number;
  avoidableCollisions: number;
  weightedCollisions: number;
}

export interface CollisionBucketDiagnostic {
  code: string;
  count: number;
  avoidable: number;
  weightedCollisions: number;
  examples: string[];
}

export interface ElementHotspotDiagnostic {
  element: string;
  key?: string;
  degree: number;
  avoidableHits: number;
  weightedHits: number;
}

export interface CollisionAnalysis {
  totalEntries: number;
  uniqueCodes: number;
  totalCollisions: number;
  avoidableCollisions: number;
  unavoidableLowerBound: number;
  weightedCollisions: number;
  meanCodeLength: number;
  weightedMeanCodeLength: number;
  byLength: Record<number, LengthBreakdown>;
  bucketHistogram: Record<string, number>;
  /** 可避免重码对按原始元素序列汉明距离统计（1-diff 表示仅 1 位不同，同键必然重码的静态图着色边） */
  hammingDiffDist: {
    diff1: number;
    diff2: number;
    diff3Plus: number;
  };
  topAvoidableBuckets: CollisionBucketDiagnostic[];
  topCollidingElements: ElementHotspotDiagnostic[];
}

export interface KeyLoadDiagnostic {
  minPerKey: number;
  maxPerKey: number;
  emptyKeys: number;
  stdPerKey: number;
}

export interface ErgonomicsDiagnostic {
  totalBigrams: number;
  weightedBigrams: number;
  meanEquivalence: number;
  sameFingerRate: number;
  handAlternationRate: number;
  worstBigrams: Array<{ pair: string; weightedCount: number; equivalence: number }>;
}

export interface TelemetryDiagnostic {
  solveElapsedSecs: number;
  iterations: number;
  itersPerSec: number;
  movesEvaluated: number;
  movesPerSec: number;
  movesPerIter: number;
  /** 遥测口径异常自检告警（防止内层元素循环误计入 moves_evaluated 或仅计外层轮次误导 Meta-Director） */
  telemetryWarning?: string;
  lastImprovementSecs: number;
  stagnantFraction: number;
  trajectorySample: Array<[number, number]>;
}

function roundTo(val: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(val * f) / f;
}

/** Standard QWERTY finger (0..7) and hand ("L" | "R") layout for ergonomic diagnostics. */
export const QWERTY_KEY_LAYOUT: Record<string, { hand: "L" | "R"; finger: number }> = {
  q: { hand: "L", finger: 0 },
  a: { hand: "L", finger: 0 },
  z: { hand: "L", finger: 0 },
  w: { hand: "L", finger: 1 },
  s: { hand: "L", finger: 1 },
  x: { hand: "L", finger: 1 },
  e: { hand: "L", finger: 2 },
  d: { hand: "L", finger: 2 },
  c: { hand: "L", finger: 2 },
  r: { hand: "L", finger: 3 },
  f: { hand: "L", finger: 3 },
  v: { hand: "L", finger: 3 },
  t: { hand: "L", finger: 3 },
  g: { hand: "L", finger: 3 },
  b: { hand: "L", finger: 3 },
  y: { hand: "R", finger: 4 },
  h: { hand: "R", finger: 4 },
  n: { hand: "R", finger: 4 },
  u: { hand: "R", finger: 4 },
  j: { hand: "R", finger: 4 },
  m: { hand: "R", finger: 4 },
  i: { hand: "R", finger: 5 },
  k: { hand: "R", finger: 5 },
  o: { hand: "R", finger: 6 },
  l: { hand: "R", finger: 6 },
  p: { hand: "R", finger: 7 },
};

/**
 * Analyze collisions, per-length breakdowns, code lengths, and element hotspots
 * for any encoded IME entry table (arbitrary code lengths 1..N, unweighted or weighted).
 */
export function analyzeCollisions(opts: {
  entries: EncodedEntry[];
  elementKeyMap?: Map<string, string>;
  elementDegree?: Map<string, number>;
  topBucketsLimit?: number;
  topElementsLimit?: number;
}): CollisionAnalysis {
  const { entries, elementKeyMap, elementDegree } = opts;
  const buckets = new Map<string, EncodedEntry[]>();
  const rawSeqCountsByLen = new Map<number, Map<string, number>>();
  const entriesByLen = new Map<number, number>();
  const uniqueByLen = new Map<number, number>();

  let totalWeight = 0;
  let sumLen = 0;
  let sumWeightedLen = 0;

  for (const e of entries) {
    const w = e.weight ?? 1;
    const len = e.code.length;
    totalWeight += w;
    sumLen += len;
    sumWeightedLen += len * w;
    entriesByLen.set(len, (entriesByLen.get(len) ?? 0) + 1);

    let list = buckets.get(e.code);
    if (!list) {
      list = [];
      buckets.set(e.code, list);
      uniqueByLen.set(len, (uniqueByLen.get(len) ?? 0) + 1);
    }
    list.push(e);

    if (e.rawSeqKey !== undefined) {
      let m = rawSeqCountsByLen.get(len);
      if (!m) {
        m = new Map<string, number>();
        rawSeqCountsByLen.set(len, m);
      }
      m.set(e.rawSeqKey, (m.get(e.rawSeqKey) ?? 0) + 1);
    }
  }

  const unavoidableByLen = new Map<number, number>();
  let unavoidableTotal = 0;
  for (const [len, m] of rawSeqCountsByLen.entries()) {
    let u = 0;
    for (const c of m.values()) {
      if (c > 1) u += c - 1;
    }
    unavoidableByLen.set(len, u);
    unavoidableTotal += u;
  }

  const collisionsByLen = new Map<number, number>();
  const weightedCollByLen = new Map<number, number>();
  const bucketHistogram: Record<string, number> = {};
  const hammingDiffDist = { diff1: 0, diff2: 0, diff3Plus: 0 };
  const avoidableBuckets: CollisionBucketDiagnostic[] = [];
  const elemAvoidHits = new Map<string, number>();
  const elemWeightedHits = new Map<string, number>();
  let totalWeightedCollisions = 0;

  for (const [code, items] of buckets.entries()) {
    const n = items.length;
    if (n <= 1) continue;
    const len = code.length;
    collisionsByLen.set(len, (collisionsByLen.get(len) ?? 0) + (n - 1));

    if (n === 2) bucketHistogram["2-way"] = (bucketHistogram["2-way"] ?? 0) + 1;
    else if (n === 3) bucketHistogram["3-way"] = (bucketHistogram["3-way"] ?? 0) + 1;
    else bucketHistogram["4+-way"] = (bucketHistogram["4+-way"] ?? 0) + 1;

    // Sort by weight descending: highest-frequency item takes the preferred (first) candidate slot
    const sorted = [...items].sort((a, b) => (b.weight ?? 1) - (a.weight ?? 1));
    let bucketWeightedColl = 0;
    for (let i = 1; i < sorted.length; i++) {
      bucketWeightedColl += sorted[i].weight ?? 1;
    }
    totalWeightedCollisions += bucketWeightedColl;
    weightedCollByLen.set(len, (weightedCollByLen.get(len) ?? 0) + bucketWeightedColl);

    const distinctRaw = Array.from(new Set(items.map((x, idx) => x.rawSeqKey ?? `__idx_${idx}`)));
    const avoidableInBucket = distinctRaw.length - 1;
    if (avoidableInBucket <= 0) continue;

    // 统计桶内两两不同原始序列之间的元素汉明距离（1-diff / 2-diff / 3+-diff）
    for (let i = 0; i < distinctRaw.length; i++) {
      if (distinctRaw[i].startsWith("__idx_")) continue;
      const a = Array.from(distinctRaw[i]);
      for (let j = i + 1; j < distinctRaw.length; j++) {
        if (distinctRaw[j].startsWith("__idx_")) continue;
        const b = Array.from(distinctRaw[j]);
        if (a.length !== b.length) continue;
        let diff = 0;
        for (let p = 0; p < a.length; p++) {
          if (a[p] !== b[p]) diff++;
        }
        if (diff === 1) hammingDiffDist.diff1 += 1;
        else if (diff === 2) hammingDiffDist.diff2 += 1;
        else if (diff >= 3) hammingDiffDist.diff3Plus += 1;
      }
    }

    avoidableBuckets.push({
      code,
      count: n,
      avoidable: avoidableInBucket,
      weightedCollisions: roundTo(bucketWeightedColl, 4),
      examples: sorted.slice(0, 6).map((x) => (x.rawSeqKey ? `${x.text}(${x.rawSeqKey})` : x.text)),
    });

    // Credit distinct mutable elements participating in each distinct raw sequence in this colliding bucket
    const creditedBySeq = new Set<string>();
    for (const item of items) {
      const seqId = item.rawSeqKey ?? item.text;
      if (creditedBySeq.has(seqId)) continue;
      creditedBySeq.add(seqId);
      for (const el of new Set(item.mutableElements ?? [])) {
        elemAvoidHits.set(el, (elemAvoidHits.get(el) ?? 0) + avoidableInBucket);
        elemWeightedHits.set(el, (elemWeightedHits.get(el) ?? 0) + bucketWeightedColl);
      }
    }
  }

  avoidableBuckets.sort(
    (a, b) =>
      b.avoidable - a.avoidable ||
      b.weightedCollisions - a.weightedCollisions ||
      b.count - a.count ||
      a.code.localeCompare(b.code),
  );

  const topCollidingElements: ElementHotspotDiagnostic[] = Array.from(elemAvoidHits.entries())
    .sort(
      (a, b) =>
        b[1] - a[1] ||
        (elemWeightedHits.get(b[0]) ?? 0) - (elemWeightedHits.get(a[0]) ?? 0) ||
        a[0].localeCompare(b[0]),
    )
    .slice(0, opts.topElementsLimit ?? 12)
    .map(([el, hits]) => ({
      element: el,
      key: elementKeyMap?.get(el),
      degree: elementDegree?.get(el) ?? 0,
      avoidableHits: hits,
      weightedHits: roundTo(elemWeightedHits.get(el) ?? 0, 4),
    }));

  const byLength: Record<number, LengthBreakdown> = {};
  for (const len of Array.from(entriesByLen.keys()).sort((a, b) => a - b)) {
    const coll = collisionsByLen.get(len) ?? 0;
    const unav = unavoidableByLen.get(len) ?? 0;
    byLength[len] = {
      totalEntries: entriesByLen.get(len) ?? 0,
      uniqueCodes: uniqueByLen.get(len) ?? 0,
      collisions: coll,
      avoidableCollisions: coll - unav,
      weightedCollisions: roundTo(weightedCollByLen.get(len) ?? 0, 4),
    };
  }

  const totalEntries = entries.length;
  const uniqueCodes = buckets.size;
  const totalCollisions = totalEntries - uniqueCodes;

  return {
    totalEntries,
    uniqueCodes,
    totalCollisions,
    avoidableCollisions: totalCollisions - unavoidableTotal,
    unavoidableLowerBound: unavoidableTotal,
    weightedCollisions: roundTo(totalWeightedCollisions, 4),
    meanCodeLength: totalEntries > 0 ? roundTo(sumLen / totalEntries, 4) : 0,
    weightedMeanCodeLength: totalWeight > 0 ? roundTo(sumWeightedLen / totalWeight, 4) : 0,
    byLength,
    bucketHistogram,
    hammingDiffDist,
    topAvoidableBuckets: avoidableBuckets.slice(0, opts.topBucketsLimit ?? 10),
    topCollidingElements,
  };
}

/** Compute element distribution balance across keys (default a..z). */
export function analyzeKeyLoad(
  elementToKey: Map<string, string>,
  alphabet = "abcdefghijklmnopqrstuvwxyz".split(""),
): KeyLoadDiagnostic {
  const counts = new Map<string, number>();
  for (const k of elementToKey.values()) counts.set(k, (counts.get(k) ?? 0) + 1);
  const arr = alphabet.map((k) => counts.get(k) ?? 0);
  const mean = arr.reduce((a, b) => a + b, 0) / arr.length;
  const variance = arr.reduce((acc, c) => acc + (c - mean) ** 2, 0) / arr.length;
  return {
    minPerKey: Math.min(...arr),
    maxPerKey: Math.max(...arr),
    emptyKeys: arr.filter((c) => c === 0).length,
    stdPerKey: roundTo(Math.sqrt(variance), 2),
  };
}

/**
 * Analyze bigram typing ergonomics (equivalence, same-finger rate, hand alternation rate)
 * across an encoded entry table using an optional bigram equivalence table and keyboard layout.
 */
export function analyzeErgonomics(opts: {
  entries: EncodedEntry[];
  pairEquivalence?: Record<string, number>;
  layout?: Record<string, { hand: "L" | "R"; finger: number }>;
  topWorstLimit?: number;
}): ErgonomicsDiagnostic {
  const layout = opts.layout ?? QWERTY_KEY_LAYOUT;
  const eqTable = opts.pairEquivalence ?? {};
  let totalBigrams = 0;
  let weightedBigrams = 0;
  let weightedEqSum = 0;
  let weightedSameFinger = 0;
  let weightedAlt = 0;
  const pairWeighted = new Map<string, number>();

  for (const e of opts.entries) {
    const w = e.weight ?? 1;
    const code = e.code;
    for (let i = 0; i + 1 < code.length; i++) {
      const k1 = code[i];
      const k2 = code[i + 1];
      const pair = k1 + k2;
      totalBigrams += 1;
      weightedBigrams += w;
      pairWeighted.set(pair, (pairWeighted.get(pair) ?? 0) + w);

      const l1 = layout[k1];
      const l2 = layout[k2];
      let eq = eqTable[pair];
      if (eq === undefined) {
        if (k1 === k2) eq = 1.6;
        else if (l1 && l2 && l1.finger === l2.finger) eq = 2.0;
        else if (l1 && l2 && l1.hand !== l2.hand) eq = 1.0;
        else eq = 1.3;
      }
      weightedEqSum += eq * w;
      if (l1 && l2) {
        if (l1.finger === l2.finger) weightedSameFinger += w;
        if (l1.hand !== l2.hand) weightedAlt += w;
      }
    }
  }

  const worstBigrams = Array.from(pairWeighted.entries())
    .map(([pair, wc]) => {
      const l1 = layout[pair[0]];
      const l2 = layout[pair[1]];
      const eq =
        eqTable[pair] ??
        (pair[0] === pair[1]
          ? 1.6
          : l1 && l2 && l1.finger === l2.finger
            ? 2.0
            : l1 && l2 && l1.hand !== l2.hand
              ? 1.0
              : 1.3);
      return { pair, weightedCount: roundTo(wc, 2), equivalence: roundTo(eq, 3), penalty: wc * eq };
    })
    .sort((a, b) => b.penalty - a.penalty)
    .slice(0, opts.topWorstLimit ?? 8)
    .map(({ pair, weightedCount, equivalence }) => ({ pair, weightedCount, equivalence }));

  return {
    totalBigrams,
    weightedBigrams: roundTo(weightedBigrams, 2),
    meanEquivalence: weightedBigrams > 0 ? roundTo(weightedEqSum / weightedBigrams, 4) : 0,
    sameFingerRate: weightedBigrams > 0 ? roundTo(weightedSameFinger / weightedBigrams, 4) : 0,
    handAlternationRate: weightedBigrams > 0 ? roundTo(weightedAlt / weightedBigrams, 4) : 0,
    worstBigrams,
  };
}

/** 从 SolverMeta 提取标准化的吞吐、外层迭代速率、停滞率及遥测口径异常自检。 */
export function summarizeTelemetry(meta?: SolverMeta): TelemetryDiagnostic | undefined {
  if (!meta) return undefined;
  const elapsed = Number(meta.elapsed_secs ?? 0);
  const iterations = Number(meta.iterations ?? 0);
  const moves = Number(meta.moves_evaluated ?? 0);
  const traj = meta.trajectory ?? [];
  let lastImproveSec = 0;
  if (traj.length > 0) {
    let bestSeen = traj[0][1];
    lastImproveSec = traj[0][0];
    for (let i = 1; i < traj.length; i++) {
      if (traj[i][1] < bestSeen) {
        bestSeen = traj[i][1];
        lastImproveSec = traj[i][0];
      }
    }
  }
  const stride = Math.max(1, Math.floor(traj.length / 10));
  const sampled = traj.filter((_, idx) => idx % stride === 0);
  if (traj.length > 0) sampled.push(traj[traj.length - 1]);

  const movesPerSec = elapsed > 0 ? roundTo(moves / elapsed, 1) : 0;
  const itersPerSec = elapsed > 0 ? roundTo(iterations / elapsed, 1) : 0;
  const movesPerIter = iterations > 0 ? roundTo(moves / iterations, 2) : 0;

  // 方案无关的遥测口径自检：提醒 Meta-Director 识别「误计内部元素循环」或「仅计外层大轮次」
  let telemetryWarning: string | undefined;
  if (movesPerSec > 20_000_000 && itersPerSec > 0 && movesPerIter >= 20) {
    telemetryWarning = `口径疑似虚高（moves/iter=${movesPerIter}x）：可能将内部元素/行更新循环计入了 moves_evaluated，真实外层仅 ${Math.round(itersPerSec).toLocaleString("en-US")} iters/s，请核查源码勿误判已达物理极限`;
  } else if (movesPerSec > 0 && itersPerSec > 0 && movesPerIter < 0.5) {
    telemetryWarning = `口径疑似偏窄（moves/iter=${movesPerIter}x）：moves_evaluated 可能仅计了外层大轮次而非候选步数（外层 ${Math.round(itersPerSec).toLocaleString("en-US")} iters/s），跨岛对比时勿误判其慢数个数量级`;
  } else if (movesPerSec > 80_000_000 && iterations <= 0) {
    telemetryWarning = `吞吐极高（${Math.round(movesPerSec).toLocaleString("en-US")}/s）且未上报 iterations，请核查源码确认 moves_evaluated 严格按候选解/邻域步计数而非内部元素访问次数`;
  }

  return {
    solveElapsedSecs: roundTo(elapsed, 4),
    iterations,
    itersPerSec,
    movesEvaluated: moves,
    movesPerSec,
    movesPerIter,
    telemetryWarning,
    lastImprovementSecs: roundTo(lastImproveSec, 3),
    stagnantFraction: elapsed > 0 ? roundTo(Math.max(0, elapsed - lastImproveSec) / elapsed, 3) : 0,
    trajectorySample: sampled,
  };
}

export interface Target {
  metric: string;
  direction: "min" | "max";
  reference: number;
}

export function parseTargets(raw: string): Target[] {
  const seen = new Set<string>();
  const targets = raw.split(",").map((part): Target => {
    const match = /^([^=,:\s]+)(?::(min|max))?=([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)$/.exec(
      part.trim(),
    );
    if (!match || !Number.isFinite(Number(match[3]))) {
      throw new Error(`无效参考目标「${part}」，应为 指标[:min|max]=有限数值`);
    }
    const [, metric, direction, value] = match;
    if (seen.has(metric)) throw new Error(`重复的目标指标：${metric}`);
    seen.add(metric);
    return { metric, direction: direction === "max" ? "max" : "min", reference: Number(value) };
  });
  return targets;
}

export type Objectives = Record<string, number>;

/** -1 表示 a 支配 b，1 表示 b 支配 a，0 表示相等或不可比。 */
export function dominance(a: Objectives, b: Objectives, targets: Target[]): number {
  let better = false,
    worse = false;
  if (Object.keys(a).length !== Object.keys(b).length) throw new Error("解的目标维度不一致");
  for (const key of Object.keys(a)) {
    if (!Object.hasOwn(b, key)) throw new Error(`解的目标维度不一致：${key}`);
    const max = targets.find((t) => t.metric === key)?.direction === "max";
    if (a[key] !== b[key]) {
      if (max ? a[key] > b[key] : a[key] < b[key]) better = true;
      else worse = true;
    }
  }
  return better === worse ? 0 : better ? -1 : 1;
}
export function equalObjectives(a: Objectives, b: Objectives): boolean {
  return Object.keys(a).length === Object.keys(b).length && Object.keys(a).every((k) => a[k] === b[k]);
}

export function frontier<T>(items: T[], values: (item: T) => Objectives, targets: Target[]): T[] {
  return items.filter((p) => !items.some((q) => q !== p && dominance(values(q), values(p), targets) < 0));
}

/** 偏序不能直接作为 sort 的比较器。逐层剥离前沿，保留同层输入次序。 */
export function rankByFront<T>(items: T[], values: (item: T) => Objectives, targets: Target[]): T[] {
  const result: T[] = [];
  let remaining = items;
  while (remaining.length) {
    const layer = frontier(remaining, values, targets);
    result.push(...layer);
    const chosen = new Set(layer);
    remaining = remaining.filter((p) => !chosen.has(p));
  }
  return result;
}

export function meanObjectives(vectors: Objectives[]): Objectives {
  return Object.fromEntries(
    Object.keys(vectors[0]).map((key) => [key, vectors.reduce((s, v) => s + v[key] / vectors.length, 0)]),
  );
}

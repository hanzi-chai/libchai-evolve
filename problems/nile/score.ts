/**
 * 你乐三码（nile）纯净客观评分模块：
 * 仅负责加载只读问题数据、核验解文件硬约束，并从头重算精确选重数及附加统计数据；
 * 算法编译、单核墙钟执行、多种子调度与报告聚合均由框架统一负责。
 */

import fs from "node:fs";
import path from "node:path";
import type { Solution, SolutionScoreResult } from "../../src/types.ts";

const VALID_KEYS = new Set("abcdefghijklmnopqrstuvwxyz".split(""));

interface NileData {
  fixed: Map<string, string>;
  dynList: string[];
  rows: Array<[string, string]>;
}

/** 加载固定字根、动态字根与汉字拆分表（一次多种子评测仅调用一次） */
function loadData(): NileData {
  const dataDir = path.join(import.meta.dir, "data");
  const fixed = new Map<string, string>();
  for (const raw of fs.readFileSync(path.join(dataDir, "固定字根.txt"), "utf-8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const [r, k] = line.split("\t");
    if (!k || !VALID_KEYS.has(k)) throw new Error(`固定字根键位非法：${r} -> ${k}`);
    fixed.set(r, k);
  }

  const dynList: string[] = [];
  const dynSet = new Set<string>();
  for (const raw of fs.readFileSync(path.join(dataDir, "动态字根.txt"), "utf-8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (dynSet.has(line)) throw new Error(`动态字根重复：${line}`);
    dynList.push(line);
    dynSet.add(line);
  }

  const rows: Array<[string, string]> = [];
  for (const raw of fs.readFileSync(path.join(dataDir, "拆分表.txt"), "utf-8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const [ch, seq] = line.split("\t");
    rows.push([ch, seq]);
  }

  return { fixed, dynList, rows };
}

let data: NileData | undefined;

/** 按动态字根的输入顺序核验键位，独立重算精确总选重数。 */
export default function evaluate(solution: Solution): SolutionScoreResult {
  data ??= loadData();
  const { fixed, dynList, rows } = data;
  if (!Array.isArray(solution) || solution.length !== dynList.length) {
    return { valid: false, error: `解须为包含 ${dynList.length} 个键位的 JSON 数组` };
  }

  const fullMap = new Map(fixed);
  for (const [i, key] of solution.entries()) {
    if (typeof key !== "string" || !VALID_KEYS.has(key)) {
      return { valid: false, error: `字根 ${dynList[i]} 的键位非法：${JSON.stringify(key)}` };
    }
    fullMap.set(dynList[i], key);
  }

  const codeCounts = new Map<string, number>();
  let totalCollisions = 0;
  let len2Collisions = 0;
  let len3Collisions = 0;

  for (const [, seq] of rows) {
    const roots = Array.from(seq);
    const code = roots
      .map((r) => {
        const key = fullMap.get(r);
        if (!key) throw new Error(`拆分表包含未映射字根：${r}`);
        return key;
      })
      .join("");
    const prev = codeCounts.get(code) ?? 0;
    if (prev > 0) {
      totalCollisions += 1;
      if (roots.length === 2) len2Collisions += 1;
      else if (roots.length === 3) len3Collisions += 1;
    }
    codeCounts.set(code, prev + 1);
  }

  return {
    valid: true,
    objective: totalCollisions,
    metrics: {
      total_collisions: totalCollisions,
      len2_collisions: len2Collisions,
      len3_collisions: len3Collisions,
      unique_codes: codeCounts.size,
      total_chars: rows.length,
    },
  };
}

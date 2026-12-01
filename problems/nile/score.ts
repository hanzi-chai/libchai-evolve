/**
 * 你乐三码（nile）纯净客观评分模块：
 * 仅负责加载只读问题数据、核验解文件硬约束，并从头重算精确选重数及附加统计数据；
 * 算法编译、单核墙钟执行、多种子调度与报告聚合均由框架统一负责。
 */

import fs from "node:fs";
import path from "node:path";
import type { SolutionScoreResult } from "../../src/types.ts";

const VALID_KEYS = new Set("abcdefghijklmnopqrstuvwxyz".split(""));

export interface NileData {
  fixed: Map<string, string>;
  dynList: string[];
  dynSet: Set<string>;
  rows: Array<[string, string]>;
}

/** 加载固定字根、动态字根与汉字拆分表（一次多种子评测仅调用一次） */
export function loadData(dataDir: string): NileData {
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

  return { fixed, dynList, dynSet, rows };
}

/** 核验单个映射解文件的格式与硬约束，并独立计算精确总选重数与按码长拆分统计 */
export function evaluateSolution(solutionPath: string, data: NileData): SolutionScoreResult {
  if (!fs.existsSync(solutionPath)) {
    return { valid: false, error: `未找到输出映射文件：${solutionPath}` };
  }

  const dynMap = new Map<string, string>();
  const lines = fs.readFileSync(solutionPath, "utf-8").split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    const parts = line.split("\t");
    if (parts.length !== 2) {
      return { valid: false, error: `第 ${i + 1} 行格式错误：期望 '<字根>\\t<a-z>'` };
    }
    const [root, key] = parts;
    if (!data.dynSet.has(root)) {
      return { valid: false, error: `第 ${i + 1} 行包含未知或固定字根：${JSON.stringify(root)}` };
    }
    if (dynMap.has(root)) {
      return { valid: false, error: `第 ${i + 1} 行动态字根重复：${JSON.stringify(root)}` };
    }
    if (!VALID_KEYS.has(key)) {
      return { valid: false, error: `第 ${i + 1} 行键位非法：${JSON.stringify(key)}` };
    }
    dynMap.set(root, key);
  }

  const missing = data.dynList.filter((r) => !dynMap.has(r));
  if (missing.length > 0) {
    return {
      valid: false,
      error: `缺少 ${missing.length} 个动态字根（如：${missing.slice(0, 5).join(", ")}）`,
    };
  }

  const fullMap = new Map<string, string>(data.fixed);
  for (const [r, k] of dynMap.entries()) fullMap.set(r, k);

  const codeCounts = new Map<string, number>();
  let totalCollisions = 0;
  let len2Collisions = 0;
  let len3Collisions = 0;

  for (const [, seq] of data.rows) {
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
      total_chars: data.rows.length,
    },
  };
}

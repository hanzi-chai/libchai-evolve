/**
 * 你乐三码（nile）纯净客观评分模块：
 * 导出目标定义、只读数据加载与独立约束/选重重算，不含任何求解先验。
 */

import fs from "node:fs";
import path from "node:path";
import type { ObjectiveSpec, ScoreResult } from "../../src/types.ts";

const VALID_KEYS = new Set("abcdefghijklmnopqrstuvwxyz".split(""));

/** 主目标声明（框架从本模块直接读取，无需 problem.json） */
export const objective: ObjectiveSpec = {
  name: "total_collisions",
  direction: "minimize",
  epsilon: 0,
};

export interface NileData {
  fixed: Map<string, string>;
  dynList: string[];
  dynSet: Set<string>;
  rows: Array<[string, string]>;
}

/** 加载固定字根、动态字根与汉字拆分表 */
export function loadData(dataDir: string): NileData {
  const fixed = new Map<string, string>();
  for (const raw of fs.readFileSync(path.join(dataDir, "固定字根.txt"), "utf-8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const [root, key] = line.split("\t");
    if (!root || !key || !VALID_KEYS.has(key)) {
      throw new Error(`固定字根键位非法：${raw}`);
    }
    fixed.set(root, key);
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
    const parts = line.split("\t");
    if (parts.length < 2 || !parts[0] || !parts[1]) {
      throw new Error(`拆分表格式非法：${raw}`);
    }
    rows.push([parts[0], parts[1]]);
  }

  return { fixed, dynList, dynSet, rows };
}

/** 核验解文件硬约束，并从原始拆分表独立重算精确总选重数 */
export function evaluateSolution(solutionPath: string, data: NileData): ScoreResult {
  if (!fs.existsSync(solutionPath)) {
    return { valid: false, error: `未找到解文件：${solutionPath}` };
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

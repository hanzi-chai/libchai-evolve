/** 正式评测与工厂在运行目录中共享逐次求解记录和核许可。 */
import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import type { Objectives } from "./objectives.ts";

export type TrialMode = "cold" | "warm";
export type TrialSource = "official" | "foundry";

export interface TrialRecord {
  algorithmId: string;
  source: TrialSource;
  mode: TrialMode;
  seed: number;
  budgetSecs: number;
  wallSecs: number;
  objectives: Objectives | null;
  parentId?: string;
  mateId?: string;
  donorIds?: string[];
  parentObjectives?: Objectives;
  admitted?: boolean;
  newBest?: boolean;
  threads?: number;
  status?: "valid" | "invalid" | "failed" | "cancelled";
  error?: string;
  kind?: string;
  /** 同种子时长对照的参照预算，以及该次对照确定的后续主挡。 */
  comparisonBudgetSecs?: number;
  nextBudgetLevel?: number;
  finishedAtMs?: number;
}

const databases = new Map<string, Database>();

function database(runDir: string): Database {
  const file = path.resolve(runDir, "trials.sqlite");
  const existing = databases.get(file);
  if (existing) return existing;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file, { create: true });
  db.exec(`PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS trials (seq INTEGER PRIMARY KEY, record TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS permits (
      id INTEGER PRIMARY KEY, pid INTEGER NOT NULL, priority INTEGER NOT NULL,
      threads INTEGER NOT NULL, running INTEGER NOT NULL DEFAULT 0
    );`);
  databases.set(file, db);
  return db;
}

export function appendTrial(runDir: string, trial: TrialRecord): void {
  const record = { ...trial, finishedAtMs: trial.finishedAtMs ?? Date.now() };
  database(runDir).query("INSERT INTO trials(record) VALUES (?)").run(JSON.stringify(record));
}

/** 允许长跑工厂只读取上次调度以来的新增结果。读旧运行不会创建数据库。 */
export class TrialCursor {
  private seq = 0;

  constructor(private readonly runDir: string) {}

  drain(): TrialRecord[] {
    if (!fs.existsSync(path.resolve(this.runDir, "trials.sqlite"))) return [];
    const rows = database(this.runDir)
      .query<{ seq: number; record: string }, [number]>(
        "SELECT seq, record FROM trials WHERE seq > ? ORDER BY seq",
      )
      .all(this.seq);
    if (rows.length) this.seq = rows[rows.length - 1].seq;
    return rows.map((row) => JSON.parse(row.record) as TrialRecord);
  }
}

export function readTrials(runDir: string): TrialRecord[] {
  return new TrialCursor(runDir).drain();
}

/** 在 SQLite 写事务内派核，官方等待者优先且同优先级先到先得。释放由 finally 保证。 */
export async function withSolverCores<T>(
  runDir: string,
  cores: number,
  priority: TrialSource,
  work: () => Promise<T>,
  opts: { threads?: number; signal?: AbortSignal } = {},
): Promise<T> {
  const threads = opts.threads ?? 1;
  if (!Number.isInteger(cores) || !Number.isInteger(threads) || threads < 1 || threads > cores) {
    throw new Error(`求解器需要 ${threads} 核，运行并发上限为 ${cores} 核`);
  }
  opts.signal?.throwIfAborted();
  const db = database(runDir);
  const id = Number(
    db
      .query("INSERT INTO permits(pid, priority, threads) VALUES (?, ?, ?)")
      .run(process.pid, priority === "official" ? 0 : 1, threads).lastInsertRowid,
  );
  const claim = db.transaction(() => {
    const owners = db
      .query<{ pid: number }, [number]>("SELECT DISTINCT pid FROM permits WHERE pid != ?")
      .all(process.pid);
    for (const { pid } of owners) {
      try {
        process.kill(pid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH")
          db.query("DELETE FROM permits WHERE pid = ?").run(pid);
      }
    }
    const first = db
      .query<{ id: number }, []>("SELECT id FROM permits WHERE running = 0 ORDER BY priority, id LIMIT 1")
      .get();
    if (first?.id !== id) return false;
    const held = db
      .query<{ n: number }, []>("SELECT COALESCE(SUM(threads),0) AS n FROM permits WHERE running = 1")
      .get()!.n;
    if (held + threads > cores) return false;
    db.query("UPDATE permits SET running = 1 WHERE id = ?").run(id);
    return true;
  });
  try {
    while (!claim.immediate()) await delay(35, undefined, { signal: opts.signal });
    opts.signal?.throwIfAborted();
    return await work();
  } finally {
    db.query("DELETE FROM permits WHERE id = ?").run(id);
  }
}

/** Persistent IslandDB, MAP-Elites diversity archive, migration policy, ledger, and Markdown report. */

import fs from "node:fs";
import path from "node:path";
import type {
  EvalReport,
  Individual,
  IslandSpec,
  PersistedState,
  ProblemConfig,
  RunSettings,
} from "./types.ts";
import {
  classifyMapElitesAxis,
  isObjectiveBetter,
  orientMetric,
} from "./problem.ts";
import {
  countFileLines,
  ensureDir,
  formatMetricValue,
  nowTimestamp,
  readJsonIfExists,
  writeJsonAtomic,
} from "./utils.ts";

export class IslandDB {
  readonly runDir: string;
  readonly problem: ProblemConfig;
  readonly statePath: string;
  readonly reportPath: string;
  config: RunSettings;
  specs: IslandSpec[];
  individuals: Record<string, Individual> = {};
  baselineId: string | null = null;
  completedGenerations = 0;
  synthesisCompleted = false;

  constructor(
    runDir: string,
    problem: ProblemConfig,
    config: RunSettings,
    specs: IslandSpec[],
  ) {
    this.runDir = path.resolve(runDir);
    this.problem = problem;
    this.statePath = path.join(this.runDir, "state.json");
    this.reportPath = path.join(this.runDir, "EVOLUTION_REPORT.md");
    this.config = config;
    this.specs = specs;
  }

  save(): void {
    const payload: PersistedState = {
      schemaVersion: 3,
      problemName: this.problem.name,
      config: this.config,
      specs: this.specs,
      baselineId: this.baselineId,
      completedGenerations: this.completedGenerations,
      synthesisCompleted: this.synthesisCompleted,
      individuals: this.individuals,
    };
    writeJsonAtomic(this.statePath, payload);
  }

  static load(runDir: string, problem: ProblemConfig): IslandDB {
    const statePath = path.join(path.resolve(runDir), "state.json");
    const raw = JSON.parse(fs.readFileSync(statePath, "utf-8")) as PersistedState;
    const db = new IslandDB(runDir, problem, raw.config, raw.specs);
    db.baselineId = raw.baselineId ?? null;
    db.completedGenerations = Number(raw.completedGenerations ?? 0);
    db.synthesisCompleted = Boolean(raw.synthesisCompleted ?? false);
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

  validIndividuals(): Individual[] {
    return Object.values(this.individuals)
      .filter((i) => i.valid)
      .sort((a, b) => this.compareIndividuals(a, b));
  }

  globalBest(): Individual | null {
    const valids = this.validIndividuals();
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

  islandBest(islandIdx: number): Individual | null {
    const cands = this.islandHistory(islandIdx).filter((i) => i.valid);
    if (cands.length === 0) return null;
    cands.sort((a, b) => this.compareIndividuals(a, b));
    return cands[0];
  }

  mapElitesCell(ind: Individual): string {
    if (this.problem.mapElitesAxes.length === 0) return `island_${ind.islandSlug}`;
    return this.problem.mapElitesAxes
      .map((ax) => classifyMapElitesAxis(ax, ind.metrics[ax.metric]))
      .join("|");
  }

  mapElitesArchive(): Record<string, Individual> {
    const archive: Record<string, Individual> = {};
    for (const ind of this.validIndividuals()) {
      const cell = this.mapElitesCell(ind);
      if (!archive[cell] || this.compareIndividuals(ind, archive[cell]) < 0) {
        archive[cell] = ind;
      }
    }
    return archive;
  }

  globalMaxMetrics(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const ind of this.validIndividuals()) {
      for (const [k, v] of Object.entries(ind.metrics)) {
        if (out[k] === undefined || v > out[k]) out[k] = v;
      }
    }
    return out;
  }

  selectParentAndMigrant(
    islandIdx: number,
    nextGen: number,
  ): { parent: Individual | null; migrant: Individual | null; reason: string } {
    const parent = this.islandBest(islandIdx) ?? this.globalBest() ?? this.baseline();
    const n = this.specs.length;
    if (nextGen <= 1 || n < 2) {
      return { parent, migrant: null, reason: "initial_divergence" };
    }

    // 控制跨岛迁移间隔，避免每代强行迁移导致全岛过早趋同
    const interval = Math.max(1, this.problem.migrationInterval);
    if (interval > 1 && (nextGen - 1) % interval !== 0) {
      return { parent, migrant: null, reason: "independent_island_deepening" };
    }

    const otherChamps: Individual[] = [];
    for (let j = 0; j < n; j++) {
      if (j === islandIdx) continue;
      const b = this.islandBest(j);
      if (b) otherChamps.push(b);
    }
    if (otherChamps.length === 0) {
      return { parent, migrant: null, reason: "no_other_island_champion" };
    }

    // 轮次计算：禁止把唯一全局第一广播给所有岛，交替采用环形邻岛与 MAP-Elites 多样性精英抽样
    const migrationRound = Math.max(1, Math.floor((nextGen - 1) / interval));
    if (migrationRound % 2 === 1) {
      const offset = ((migrationRound - 1) % (n - 1)) + 1;
      const neighbor = (islandIdx + offset) % n;
      const ringDonor = this.islandBest(neighbor);
      if (ringDonor) {
        return { parent, migrant: ringDonor, reason: `ring_migration_from_island_${neighbor}` };
      }
    }

    // 从 MAP-Elites 行为网格中为不同岛抽取差异化的异岛精英（防止所有岛拿同一个模板）
    const archive = this.mapElitesArchive();
    const distinctElites = Object.entries(archive)
      .filter(([, ind]) => ind.islandIdx !== islandIdx && ind.id !== parent?.id && ind.role !== "baseline")
      .sort((a, b) => this.compareIndividuals(a[1], b[1]));
    if (distinctElites.length > 0) {
      const [cell, donor] = distinctElites[islandIdx % distinctElites.length];
      return {
        parent,
        migrant: donor,
        reason: `map_elites_migration(${cell})_from_island_${donor.islandIdx}`,
      };
    }

    // 兜底：按岛号错位抽取异岛冠军，避免单点广播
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
    champs.sort((a, b) => this.compareIndividuals(a, b));
    const selected = champs.slice(0, k);
    const tm = this.problem.objective.throughputMetric;
    if (tm && champs.length > 0) {
      const fastest = champs.reduce((acc, cur) =>
        (cur.metrics[tm] ?? 0) > (acc.metrics[tm] ?? 0) ? cur : acc,
      );
      if (!selected.some((c) => c.id === fastest.id) && (fastest.metrics[tm] ?? 0) > 0) {
        if (selected.length >= k) selected[selected.length - 1] = fastest;
        else selected.push(fastest);
      }
    }
    return selected;
  }

  populateFromEvalReport(
    ind: Individual,
    report: EvalReport,
    summaryText: string,
    evalJsonPath: string,
    artifactPath: string | null,
  ): Individual {
    ind.evalJsonPath = evalJsonPath;
    if (artifactPath && fs.existsSync(artifactPath)) {
      ind.artifactPath = artifactPath;
    }
    ind.codeLines = countFileLines(ind.codePath);
    ind.diagnosticsSummary = (report.summary ?? summaryText ?? "").trim();

    if (!report.valid) {
      ind.valid = false;
      ind.error = String(report.error ?? "Evaluation failed");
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

    const primaryName = this.problem.objective.metric;
    if (metrics[primaryName] === undefined) {
      ind.valid = false;
      ind.error = `Evaluator report missing primary objective metric '${primaryName}'`;
      return ind;
    }

    // 注入代码行数指标，供 MAP-Elites 紧凑度分桶与反膨胀教练规则使用
    metrics.code_lines = ind.codeLines;

    ind.valid = true;
    ind.metrics = metrics;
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
    if (champ.artifactPath && fs.existsSync(champ.artifactPath)) {
      const artName = this.problem.evaluator.artifactFilename ?? path.basename(champ.artifactPath);
      fs.copyFileSync(champ.artifactPath, path.join(champDir, artName));
    }
    if (champ.evalJsonPath && fs.existsSync(champ.evalJsonPath)) {
      fs.copyFileSync(champ.evalJsonPath, path.join(champDir, "best_report.json"));
    }

    const base = this.baseline();
    const beatsBase = !base || this.compareIndividuals(champ, base) < 0;
    if (syncToTarget && beatsBase && fs.existsSync(champ.codePath)) {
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
      ...this.problem.objective.displayMetrics
        .map((d) => d.metric)
        .filter((m) => m !== this.problem.objective.metric),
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
    fs.appendFileSync(ledger, lines.join("\n") + "\n", "utf-8");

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
        fs.copyFileSync(
          ind.codePath,
          path.join(problemResultsDir, `best_${this.problem.candidateFilename}`),
        );
      }
      if (ind.artifactPath && fs.existsSync(ind.artifactPath)) {
        const artName = this.problem.evaluator.artifactFilename ?? path.basename(ind.artifactPath);
        fs.copyFileSync(ind.artifactPath, path.join(problemResultsDir, artName));
      }
    }
  }

  formatBriefMetrics(ind: Individual): string {
    if (!ind.valid || ind.primaryMetric === null) {
      return `INVALID (${ind.error.slice(0, 80)})`;
    }
    const obj = this.problem.objective;
    const primaryDisp = obj.displayMetrics.find((d) => d.metric === obj.metric);
    const parts = [
      `${obj.metric}=${formatMetricValue(ind.primaryMetric, primaryDisp?.fmt ?? ".2f")}`,
    ];
    for (const dm of obj.displayMetrics) {
      if (dm.metric === obj.metric) continue;
      if (ind.metrics[dm.metric] !== undefined) {
        parts.push(`${dm.label}=${formatMetricValue(ind.metrics[dm.metric], dm.fmt)}`);
      }
    }
    return parts.join(", ");
  }

  writeMarkdownReport(): string {
    const obj = this.problem.objective;
    const disp = [...obj.displayMetrics];
    if (!disp.some((d) => d.metric === obj.metric)) {
      disp.unshift({ metric: obj.metric, label: obj.metric, fmt: ".2f" });
    }

    const lines: string[] = [
      `# ${this.problem.title} — Multi-Island Evolution Report`,
      "",
      `- **Problem**: \`${this.problem.name}\` (${obj.direction} \`${obj.metric}\`)`,
      `- **Run Directory**: \`${this.runDir}\``,
      `- **Updated**: ${nowTimestamp()}`,
      `- **Completed Generations**: ${this.completedGenerations} / ${this.config.generations}`,
      `- **Synthesis Completed**: ${this.synthesisCompleted}`,
      `- **Agents**: \`${this.config.agentsSummary || this.config.defaultAgent}\``,
      `- **Eval Config**: budget=\`${this.config.evalFullBudget}s\`, seeds=\`${this.config.evalSeeds}\`, islands=\`${this.specs.length}\``,
      "",
    ];

    const baseline = this.baseline();
    const champ = this.globalBest();
    if (baseline?.valid) {
      lines.push(`- **Starting Baseline**: ${this.formatBriefMetrics(baseline)}`);
    }
    if (champ?.valid) {
      let deltaStr = "";
      if (baseline?.valid && baseline.primaryMetric !== null && champ.primaryMetric !== null) {
        const diff = champ.primaryMetric - baseline.primaryMetric;
        const sign = diff >= 0 ? "+" : "";
        deltaStr = ` (Δ ${obj.metric} = \`${sign}${diff.toFixed(3)}\` vs baseline)`;
      }
      lines.push(
        `- **Global Champion**: \`${champ.id}\` (\`${champ.agentName || "-"}\`) — ` +
          `**${champ.algorithmName || champ.islandSlug}** | ${this.formatBriefMetrics(champ)}${deltaStr}`,
      );
    }
    lines.push("");

    // Global Leaderboard
    const hdr = ["Rank", "ID", "Gen", "Island", "Agent", "Lines", "Algorithm", ...disp.map((d) => d.label)];
    const sep = ["---:", "---", "---:", "---", "---", "---:", "---", ...disp.map(() => "---:")];
    lines.push("## Global Leaderboard (Top 15 Valid Candidates)", "", `| ${hdr.join(" | ")} |`, `| ${sep.join(" | ")} |`);

    this.validIndividuals()
      .slice(0, 15)
      .forEach((ind, idx) => {
        const mvals = disp.map((d) => {
          const s = formatMetricValue(ind.metrics[d.metric], d.fmt);
          return d.metric === obj.metric ? `**${s}**` : s;
        });
        const row = [
          String(idx + 1),
          `\`${ind.id}\``,
          String(ind.generation),
          `\`${ind.islandSlug}\``,
          `\`${ind.agentName || "-"}\``,
          String(ind.codeLines || "-"),
          (ind.algorithmName || "-").slice(0, 38),
          ...mvals,
        ];
        lines.push(`| ${row.join(" | ")} |`);
      });
    lines.push("");

    // Per-island lineage
    lines.push("## Island Champions & Lineage", "");
    for (const spec of this.specs) {
      const hist = this.islandHistory(spec.idx);
      const ib = this.islandBest(spec.idx);
      lines.push(`### ${spec.title}`);
      lines.push(`- **Paradigm**: ${spec.paradigm}`);
      lines.push(
        `- **Island Champion**: ${ib ? `best=\`${ib.id}\` (${this.formatBriefMetrics(ib)})` : "no valid candidate yet"}`,
      );
      if (hist.length > 0) {
        lines.push("");
        lines.push(`| Gen | ID | Agent | Valid | ${obj.metric} | Parents / Migrants | Hypothesis |`);
        lines.push("| ---: | --- | --- | --- | ---: | --- | --- |");
        for (const h of hist) {
          const rel = [...h.parentIds, ...h.migrantIds.map((m) => `M:${m}`)].join(",") || "-";
          const hyp = (h.hypothesis || h.error || "-").replace(/\s+/g, " ").slice(0, 90);
          const pv = h.valid ? formatMetricValue(h.primaryMetric, ".2f") : "FAIL";
          lines.push(
            `| ${h.generation} | \`${h.id}\` | \`${h.agentName || "-"}\` | ${h.valid ? "✅" : "❌"} | ${pv} | \`${rel}\` | ${hyp} |`,
          );
        }
      }
      lines.push("");
    }

    // MAP-Elites grid
    const archive = this.mapElitesArchive();
    const cells = Object.keys(archive).sort();
    if (cells.length > 0) {
      const axesLabel = this.problem.mapElitesAxes.map((a) => a.label).join(" \\| ") || "Island";
      lines.push(
        "## MAP-Elites Behavioral Diversity Archive",
        "",
        `| Cell (${axesLabel}) | Elite ID | Agent | ${obj.metric} | Summary |`,
        "| --- | --- | --- | ---: | --- |",
      );
      for (const cell of cells) {
        const e = archive[cell];
        lines.push(
          `| \`${cell}\` | \`${e.id}\` | \`${e.agentName || "-"}\` | ${formatMetricValue(e.primaryMetric, ".2f")} | ${this.formatBriefMetrics(e)} |`,
        );
      }
      lines.push("");
    }

    if (champ?.diagnosticsSummary) {
      lines.push(
        `## Champion Diagnostics (\`${champ.id}\`)`,
        "",
        "```text",
        champ.diagnosticsSummary,
        "```",
        "",
      );
    }

    fs.writeFileSync(this.reportPath, lines.join("\n"), "utf-8");
    return this.reportPath;
  }
}

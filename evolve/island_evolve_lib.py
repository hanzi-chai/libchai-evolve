#!/usr/bin/env python3
"""
Core library for Antigravity Native Multi-Island Evolution on Nile-Evolve.

Provides:
  - Island paradigm niche definitions (5 distinct algorithmic families)
  - Persistent IslandDB + MAP-Elites behavioral archive (JSON state, resumable)
  - Cross-island migration selection (ring + best-donor + throughput-elite)
  - Diagnostic-driven prompt builders for Divergence, Evolution/Migration, and Synthesis
  - Markdown evolution report generator & CLI inspection helper
"""

from __future__ import annotations

import argparse
import json
import math
import shutil
import time
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any


ROOT_DIR = Path(__file__).resolve().parent.parent


@dataclass(frozen=True)
class IslandSpec:
    idx: int
    slug: str
    title: str
    paradigm: str
    mission: str
    key_ideas: tuple[str, ...]


ISLAND_SPECS: tuple[IslandSpec, ...] = (
    IslandSpec(
        idx=0,
        slug="tabu_all26",
        title="Island 0: All-26-Key CSR + Tabu/GLS",
        paradigm="All-26-Key Single-Scan Evaluation + Reactive Tabu Search + Guided Local Search (GLS)",
        mission=(
            "Maximize inner-loop evaluation efficiency by scanning each dynamic root's compact "
            "CSR entry list ONCE to compute exact collision deltas across ALL 26 candidate keys simultaneously, "
            "then drive search with Reactive Tabu Search and dynamic conflict-slot weighting (GLS)."
        ),
        key_ideas=(
            "Pre-build flat CSR arrays separated by root position (len2, len3 pos0/pos1/pos2, and repeated-root entries) to eliminate Vec<Vec<usize>> pointer chasing.",
            "For a chosen root r, remove its current contributions once, scan its affected entries to accumulate delta[0..26] for all 26 keys simultaneously, pick best non-tabu (or aspiration) key.",
            "Maintain slot_counts[18252] in L1 cache; pair with Guided Local Search (GLS) slot penalties that gently upweight persistent colliding slots on stagnation and decay periodically.",
            "Keep the entire inner loop strictly single-threaded, branch-light, and cache-resident (no heap allocations inside the search loop).",
        ),
    ),
    IslandSpec(
        idx=1,
        slug="alns_hotspot",
        title="Island 1: Hotspot ALNS (Ruin & Recreate)",
        paradigm="Adaptive Large Neighborhood Search (Hotspot Ruin & MRV/Beam Recreate) + Fast Polish",
        mission=(
            "Break deep multi-root collision knots that single-root moves cannot untangle by "
            "destroying subsets of 4..18 strongly coupled colliding roots and rebuilding them "
            "via dynamic-degree/MRV ordering with greedy + small backtracking/beam search, followed by fast local descent."
        ),
        key_ideas=(
            "Track active colliding entries/buckets to sample ruin seeds directly from current avoidable collisions (hotspot-targeted ruin) mixed with co-occurrence cluster ruin and random ruin.",
            "Use adaptive operator weights (ALNS roulette wheel) over multiple destroy sizes (k=4, 8, 12, 18) and recreate strategies (MRV greedy, randomized regret-2, small beam search).",
            "After each recreate, run a rapid steepest-descent / all-26-key polish phase before Metropolis / Late-Acceptance / Record-to-Record decision.",
            "Strictly single-threaded: reuse preallocated scratch buffers for ruin/recreate so ALNS iterations stay ultra-fast.",
        ),
    ),
    IslandSpec(
        idx=2,
        slug="ejection_kempe",
        title="Island 2: Ejection Chains & 2-Root Exact",
        paradigm="Conflict-Resolving Ejection/Kempe Chains + Exact 26x26 Pair Optimization",
        mission=(
            "Perform compound multi-root moves that resolve collisions in a single step: "
            "when moving root r creates a conflict with entry e', eject a conflicting root r' in e' to its best key "
            "(depth 2..6 chains), combined with exact 26x26 joint optimization on strongly coupled root pairs."
        ),
        key_ideas=(
            "Precompute root-to-root co-occurrence graph (top coupled pairs sharing entries or frequent collision slots).",
            "Implement depth 2..5 Ejection Chains: move a colliding root r to its best key k; identify newly colliding entries; pick a non-locked partner root r' to eject; commit best prefix of the chain.",
            "Periodically run exact 26x26 (676 combinations) or top-K x top-K joint optimization on high-degree / high-conflict root pairs.",
            "Combine with a smooth plateau-breaking surrogate (collisions + eps * sum(c*(c-1)/2)) while strictly tracking exact collisions in a clean single-threaded engine.",
        ),
    ),
    IslandSpec(
        idx=3,
        slug="memetic_relink",
        title="Island 3: Memetic + Path Relinking",
        paradigm="Diverse Elite Population + Conflict-Aware Crossover + Guided Path Relinking",
        mission=(
            "Explore multiple distinct high-quality basins simultaneously using a Memetic Algorithm: "
            "maintain a diverse elite archive, generate offspring via conflict-aware root crossover and "
            "Path Relinking (NEVER permuting global key labels since fixed roots anchor a..z), and intensify each offspring with fast local search."
        ),
        key_ideas=(
            "IMPORTANT: Fixed roots lock keys a..z, so never apply global key permutations; perform root-wise conflict-aware crossover instead.",
            "Maintain 12..24 elite solutions with minimum Hamming distance filtering on high-degree roots to preserve basin diversity.",
            "Path Relinking: smoothly transform elite A into elite B by greedily picking the root move reducing Hamming distance with lowest collision delta, recording best intermediate states and polishing valleys.",
            "Use fast incremental all-26-key Tabu/LAHC local search as the single-threaded memetic intensifier.",
        ),
    ),
    IslandSpec(
        idx=4,
        slug="tempering_surrogate",
        title="Island 4: Simulated Tempering & Smooth Surrogate",
        paradigm="Single-Core Interleaved Tempering / Late Acceptance + Dynamic Smooth Surrogate Objective",
        mission=(
            "Conquer the flat collision plateau (Delta=0 moves) by optimizing a carefully engineered "
            "smooth potential function (exact collisions + quadratic bucket energy + 2-code/prefix dispersion) "
            "across time-sliced temperature/surrogate replicas with replica exchange and breakout perturbations on a single core."
        ),
        key_ideas=(
            "Design a zero-overhead integer smooth surrogate: e.g. W1 * collisions + W2 * sum(c*(c-1)/2) + W3 * len2_collisions (all updatable in O(1) per slot change using integer arithmetic!).",
            "Run 4..8 virtual replicas in single-threaded round-robin time slices across a geometric temperature + surrogate-weight ladder with Metropolis replica exchanges.",
            "Mix fast single-root moves, targeted colliding-root moves, 2-root swaps, and Kempe-like 2-key subset swaps.",
            "Periodically polish the coldest replica under exact collision objective + Breakout Local Search kicks when stagnant.",
        ),
    ),
)


def get_island_specs(num_islands: int) -> list[IslandSpec]:
    if num_islands <= 0:
        raise ValueError("num_islands must be >= 1")
    specs: list[IslandSpec] = []
    for i in range(num_islands):
        base = ISLAND_SPECS[i % len(ISLAND_SPECS)]
        if i < len(ISLAND_SPECS):
            specs.append(base)
        else:
            specs.append(
                IslandSpec(
                    idx=i,
                    slug=f"{base.slug}_v{i // len(ISLAND_SPECS) + 1}",
                    title=f"Island {i}: {base.title.split(': ', 1)[-1]} (Variant {i // len(ISLAND_SPECS) + 1})",
                    paradigm=base.paradigm,
                    mission=base.mission,
                    key_ideas=base.key_ideas,
                )
            )
    return specs


ISLAND_AGENT_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "candidate_path": {
            "type": "string",
            "description": "Absolute or repo-relative path to the written candidate algorithm.rs",
        },
        "algorithm_name": {
            "type": "string",
            "description": "Short descriptive name of this candidate solver (3-8 words)",
        },
        "hypothesis": {
            "type": "string",
            "description": "Core algorithmic hypothesis tested in this generation",
        },
        "key_mechanisms": {
            "type": "array",
            "items": {"type": "string"},
            "description": "3-6 concrete algorithmic and engineering mechanisms implemented",
        },
        "self_test_collisions": {
            "type": "number",
            "description": "Best or mean collisions observed in your own quick self-test (-1 if failed)",
        },
        "self_test_moves_per_sec": {
            "type": "number",
            "description": "Throughput in moves/s observed in self-test (0 if unknown)",
        },
        "notes": {
            "type": "string",
            "description": "Brief lessons learned, bottlenecks noticed, or next-step ideas",
        },
    },
    "required": [
        "candidate_path",
        "algorithm_name",
        "hypothesis",
        "key_mechanisms",
        "self_test_collisions",
    ],
}


def compute_combined_score(mean_avoidable: float) -> float:
    """Monotone score in (0, 1], higher is better, matching openevolve_evaluator.py."""
    return round(50.0 / (50.0 + max(0.0, mean_avoidable)), 6)


def throughput_bucket(moves_per_sec: float) -> str:
    if moves_per_sec <= 0:
        return "t0_unknown"
    if moves_per_sec < 1_000_000:
        return "t1_<1M"
    if moves_per_sec < 5_000_000:
        return "t2_1M-5M"
    if moves_per_sec < 15_000_000:
        return "t3_5M-15M"
    return "t4_>15M"


def stagnation_bucket(stagnant_fraction: float) -> str:
    if stagnant_fraction < 0.15:
        return "s0_active"
    if stagnant_fraction < 0.40:
        return "s1_moderate"
    return "s2_stagnant"


@dataclass
class Individual:
    id: str
    generation: int
    island_idx: int
    island_slug: str
    role: str  # "baseline" | "island" | "synthesis"
    code_path: str
    parent_ids: list[str] = field(default_factory=list)
    migrant_ids: list[str] = field(default_factory=list)
    valid: bool = False
    stage1_passed: bool = False
    error: str = ""
    algorithm_name: str = ""
    hypothesis: str = ""
    key_mechanisms: list[str] = field(default_factory=list)
    agent_notes: str = ""
    mean_collisions: float = 1e9
    best_collisions: int = 999999
    worst_collisions: int = 999999
    mean_avoidable: float = 1e9
    best_avoidable: int = 999999
    len2_avoidable: int = 999
    moves_per_sec: float = 0.0
    stagnant_fraction: float = 1.0
    combined_score: float = 0.0
    code_lines: int = 0
    diagnostics_summary: str = ""
    eval_json_path: str = ""
    mapping_path: str = ""
    created_at: str = field(default_factory=lambda: time.strftime("%Y-%m-%d %H:%M:%S"))

    def rank_key(self) -> tuple[int, float, int, int, float]:
        """Lower is better."""
        return (
            0 if self.valid else 1,
            self.mean_collisions,
            self.best_collisions,
            self.worst_collisions,
            -self.moves_per_sec,
        )

    def map_elites_cell(self) -> str:
        return f"{throughput_bucket(self.moves_per_sec)}|{stagnation_bucket(self.stagnant_fraction)}"


class IslandDB:
    """Persistent multi-island & MAP-Elites evolutionary archive."""

    def __init__(self, run_dir: Path, config: dict[str, Any], specs: list[IslandSpec]):
        self.run_dir = run_dir
        self.state_path = run_dir / "state.json"
        self.report_path = run_dir / "EVOLUTION_REPORT.md"
        self.config = config
        self.specs = specs
        self.individuals: dict[str, Individual] = {}
        self.baseline_id: str | None = None
        self.completed_generations: int = 0
        self.synthesis_completed: bool = False

    def save(self) -> None:
        self.run_dir.mkdir(parents=True, exist_ok=True)
        payload = {
            "config": self.config,
            "specs": [asdict(s) for s in self.specs],
            "baseline_id": self.baseline_id,
            "completed_generations": self.completed_generations,
            "synthesis_completed": self.synthesis_completed,
            "individuals": {k: asdict(v) for k, v in self.individuals.items()},
        }
        tmp = self.state_path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp.replace(self.state_path)

    @classmethod
    def load(cls, run_dir: Path) -> "IslandDB":
        state_path = run_dir / "state.json"
        raw = json.loads(state_path.read_text(encoding="utf-8"))
        specs = [
            IslandSpec(
                idx=s["idx"],
                slug=s["slug"],
                title=s["title"],
                paradigm=s["paradigm"],
                mission=s["mission"],
                key_ideas=tuple(s["key_ideas"]),
            )
            for s in raw["specs"]
        ]
        db = cls(run_dir=run_dir, config=raw["config"], specs=specs)
        db.baseline_id = raw.get("baseline_id")
        db.completed_generations = int(raw.get("completed_generations", 0))
        db.synthesis_completed = bool(raw.get("synthesis_completed", False))
        for ind_id, ind_dict in raw.get("individuals", {}).items():
            db.individuals[ind_id] = Individual(**ind_dict)
        return db

    def add(self, ind: Individual) -> None:
        self.individuals[ind.id] = ind
        self.save()

    def valid_individuals(self) -> list[Individual]:
        return sorted((i for i in self.individuals.values() if i.valid), key=lambda x: x.rank_key())

    def global_best(self) -> Individual | None:
        valids = self.valid_individuals()
        return valids[0] if valids else None

    def baseline(self) -> Individual | None:
        if self.baseline_id and self.baseline_id in self.individuals:
            return self.individuals[self.baseline_id]
        return None

    def island_history(self, island_idx: int) -> list[Individual]:
        items = [
            i for i in self.individuals.values()
            if i.role == "island" and i.island_idx == island_idx
        ]
        items.sort(key=lambda x: (x.generation, x.created_at))
        return items

    def island_best(self, island_idx: int) -> Individual | None:
        cands = [i for i in self.island_history(island_idx) if i.valid]
        if not cands:
            return None
        cands.sort(key=lambda x: x.rank_key())
        return cands[0]

    def map_elites_archive(self) -> dict[str, Individual]:
        archive: dict[str, Individual] = {}
        for ind in self.valid_individuals():
            cell = ind.map_elites_cell()
            if cell not in archive or ind.rank_key() < archive[cell].rank_key():
                archive[cell] = ind
        return archive

    def max_throughput(self) -> float:
        valids = self.valid_individuals()
        return max((i.moves_per_sec for i in valids), default=0.0)

    def select_parent_and_migrant(
        self, island_idx: int, next_gen: int
    ) -> tuple[Individual | None, Individual | None, str]:
        """
        Select primary parent for `island_idx` and a cross-island migrant donor.
        Returns (parent, migrant, migration_reason).
        """
        parent = self.island_best(island_idx) or self.global_best() or self.baseline()
        n = len(self.specs)
        if next_gen <= 1 or n < 2:
            return parent, None, "initial_divergence"

        # Gather valid champions from OTHER islands
        other_champs: list[Individual] = []
        for j in range(n):
            if j == island_idx:
                continue
            b = self.island_best(j)
            if b is not None:
                other_champs.append(b)

        if not other_champs:
            return parent, None, "no_other_island_champion"

        # Alternating migration topology:
        # Even generations (2, 4, ...): Ring neighbor (i + gen//2) % n for broad paradigm mixing
        # Odd generations (3, 5, ...): Global best non-self champion, or fastest throughput donor
        if next_gen % 2 == 0:
            offset = max(1, (next_gen // 2) % n)
            neighbor_idx = (island_idx + offset) % n
            if neighbor_idx == island_idx:
                neighbor_idx = (island_idx + 1) % n
            ring_donor = self.island_best(neighbor_idx)
            if ring_donor is not None:
                return parent, ring_donor, f"ring_migration_from_island_{neighbor_idx}"

        # Pick best non-self champion, unless parent already is top-score and lags in throughput
        other_champs.sort(key=lambda x: x.rank_key())
        best_other = other_champs[0]
        fastest_other = max(other_champs, key=lambda x: x.moves_per_sec)

        if (
            parent is not None
            and parent.rank_key() <= best_other.rank_key()
            and fastest_other.moves_per_sec > parent.moves_per_sec * 1.4
            and fastest_other.id != parent.id
        ):
            return parent, fastest_other, f"throughput_elite_migration_from_island_{fastest_other.island_idx}"

        return parent, best_other, f"elite_migration_from_island_{best_other.island_idx}"

    def top_distinct_paradigms(self, k: int = 3) -> list[Individual]:
        """Pick top-k distinct island champions (plus fastest elite if distinct) for Grand Synthesis."""
        champs: list[Individual] = []
        for s in self.specs:
            b = self.island_best(s.idx)
            if b is not None:
                champs.append(b)
        champs.sort(key=lambda x: x.rank_key())
        selected = champs[:k]
        if champs:
            fastest = max(champs, key=lambda x: x.moves_per_sec)
            if all(c.id != fastest.id for c in selected) and fastest.moves_per_sec > 0:
                if len(selected) >= k:
                    selected[-1] = fastest
                else:
                    selected.append(fastest)
        return selected

    def populate_from_eval_report(
        self,
        ind: Individual,
        report: dict[str, Any],
        summary_text: str,
        eval_json_path: Path,
        mapping_path: Path | None,
    ) -> Individual:
        ind.eval_json_path = str(eval_json_path)
        if mapping_path and mapping_path.exists():
            ind.mapping_path = str(mapping_path)
        code_p = Path(ind.code_path)
        if code_p.exists():
            ind.code_lines = sum(1 for _ in code_p.open("r", encoding="utf-8", errors="ignore"))

        ind.diagnostics_summary = summary_text.strip()
        if not report.get("valid"):
            ind.valid = False
            ind.error = str(report.get("error", "Evaluation failed"))
            return ind

        best_diag = report.get("best_run_diagnostics", {})
        tel = best_diag.get("telemetry", {})
        ind.valid = True
        ind.mean_collisions = float(report["mean_collisions"])
        ind.best_collisions = int(report["best_collisions"])
        ind.worst_collisions = int(report["worst_collisions"])
        ind.mean_avoidable = float(report["mean_avoidable"])
        ind.best_avoidable = int(report["best_avoidable"])
        ind.len2_avoidable = int(best_diag.get("len2_avoidable", 0))
        ind.moves_per_sec = float(report.get("mean_moves_per_sec", tel.get("moves_per_sec", 0.0)))
        ind.stagnant_fraction = float(tel.get("stagnant_fraction", 0.0))
        ind.combined_score = compute_combined_score(ind.mean_avoidable)
        return ind

    def sync_champion_files(self, sync_to_solver: bool = False) -> Individual | None:
        champ = self.global_best()
        if champ is None:
            return None
        champ_dir = self.run_dir / "champion"
        champ_dir.mkdir(parents=True, exist_ok=True)
        src_code = Path(champ.code_path)
        if src_code.exists():
            shutil.copy2(src_code, champ_dir / "best_algorithm.rs")
        if champ.mapping_path and Path(champ.mapping_path).exists():
            shutil.copy2(champ.mapping_path, champ_dir / "best_mapping.txt")
        if champ.eval_json_path and Path(champ.eval_json_path).exists():
            shutil.copy2(champ.eval_json_path, champ_dir / "best_report.json")

        baseline = self.baseline()
        beat_baseline = (baseline is None) or (champ.rank_key() < baseline.rank_key())
        if sync_to_solver and beat_baseline and src_code.exists():
            target = ROOT_DIR / "solver" / "src" / "algorithm.rs"
            shutil.copy2(src_code, target)
        return champ

    def write_markdown_report(self) -> Path:
        lines: list[str] = [
            f"# Nile-Evolve Native Multi-Island Evolution Report",
            "",
            f"- **Run Directory**: `{self.run_dir}`",
            f"- **Updated**: {time.strftime('%Y-%m-%d %H:%M:%S')}",
            f"- **Completed Generations**: {self.completed_generations} / {self.config.get('generations', '?')}",
            f"- **Synthesis Completed**: {self.synthesis_completed}",
            f"- **Eval Config**: budget=`{self.config.get('eval_full_budget')}s`, "
            f"seeds=`{self.config.get('eval_seeds')}`, threads=`{self.config.get('solver_threads')}`, "
            f"islands=`{len(self.specs)}`, model=`{self.config.get('model')}`",
            "",
        ]

        baseline = self.baseline()
        champ = self.global_best()
        if baseline and baseline.valid:
            lines.append(
                f"- **Starting Baseline**: mean=`{baseline.mean_collisions:.2f}`, "
                f"best=`{baseline.best_collisions}` (avoidable=`{baseline.best_avoidable}`), "
                f"throughput=`{baseline.moves_per_sec:,.0f}` moves/s"
            )
        if champ and champ.valid:
            delta_str = ""
            if baseline and baseline.valid:
                diff = baseline.mean_collisions - champ.mean_collisions
                delta_str = f" (Δ mean = `-{diff:.2f}` vs baseline)"
            lines.append(
                f"- **Current Global Champion**: `{champ.id}` — **{champ.algorithm_name or champ.island_slug}** | "
                f"mean=`{champ.mean_collisions:.2f}`, best=`{champ.best_collisions}` "
                f"(avoidable=`{champ.best_avoidable}`, len2_avoidable=`{champ.len2_avoidable}`), "
                f"throughput=`{champ.moves_per_sec:,.0f}` moves/s{delta_str}"
            )
        lines.append("")

        # Global Leaderboard
        lines.extend(
            [
                "## Global Leaderboard (Top 15 Valid Candidates)",
                "",
                "| Rank | ID | Gen | Island / Role | Algorithm | Mean Coll | Best Coll | Avoidable | Len2 Avoid | Moves/s | Stagnant |",
                "| ---: | --- | ---: | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |",
            ]
        )
        for rank, ind in enumerate(self.valid_individuals()[:15], start=1):
            lines.append(
                f"| {rank} | `{ind.id}` | {ind.generation} | `{ind.island_slug}` | "
                f"{(ind.algorithm_name or '-')[:38]} | **{ind.mean_collisions:.2f}** | "
                f"{ind.best_collisions} | {ind.best_avoidable} | {ind.len2_avoidable} | "
                f"{ind.moves_per_sec:,.0f} | {ind.stagnant_fraction*100:.1f}% |"
            )
        lines.append("")

        # Per-Island Progress
        lines.extend(["## Island Champions & Lineage", ""])
        for spec in self.specs:
            hist = self.island_history(spec.idx)
            ib = self.island_best(spec.idx)
            best_txt = (
                f"best=`{ib.id}` (mean={ib.mean_collisions:.2f}, best={ib.best_collisions}, {ib.moves_per_sec:,.0f} moves/s)"
                if ib
                else "no valid candidate yet"
            )
            lines.append(f"### {spec.title}")
            lines.append(f"- **Paradigm**: {spec.paradigm}")
            lines.append(f"- **Island Champion**: {best_txt}")
            if hist:
                lines.append("")
                lines.append("| Gen | ID | Valid | Mean Coll | Best Coll | Moves/s | Parents / Migrants | Hypothesis |")
                lines.append("| ---: | --- | --- | ---: | ---: | ---: | --- | --- |")
                for h in hist:
                    rel = ",".join(h.parent_ids + [f"M:{m}" for m in h.migrant_ids]) or "-"
                    hyp = (h.hypothesis or h.error or "-").replace("\n", " ")[:90]
                    mc = f"{h.mean_collisions:.2f}" if h.valid else "FAIL"
                    bc = str(h.best_collisions) if h.valid else "-"
                    mps = f"{h.moves_per_sec:,.0f}" if h.valid else "-"
                    lines.append(
                        f"| {h.generation} | `{h.id}` | {'✅' if h.valid else '❌'} | {mc} | {bc} | {mps} | `{rel}` | {hyp} |"
                    )
            lines.append("")

        # MAP-Elites Behavioral Grid
        archive = self.map_elites_archive()
        if archive:
            lines.extend(
                [
                    "## MAP-Elites Behavioral Diversity Archive",
                    "",
                    "| Cell (Throughput \\| Stagnation) | Elite ID | Mean Coll | Best Coll | Moves/s |",
                    "| --- | --- | ---: | ---: | ---: |",
                ]
            )
            for cell in sorted(archive.keys()):
                e = archive[cell]
                lines.append(
                    f"| `{cell}` | `{e.id}` | {e.mean_collisions:.2f} | {e.best_collisions} | {e.moves_per_sec:,.0f} |"
                )
            lines.append("")

        # Champion Diagnostics
        if champ and champ.diagnostics_summary:
            lines.extend(
                [
                    f"## Champion Diagnostics (`{champ.id}`)",
                    "",
                    "```text",
                    champ.diagnostics_summary,
                    "```",
                    "",
                ]
            )

        self.report_path.write_text("\n".join(lines), encoding="utf-8")
        return self.report_path


def _build_coaching_hints(
    parent: Individual | None,
    migrant: Individual | None,
    max_throughput: float,
) -> str:
    hints: list[str] = []
    if parent is None or not parent.valid:
        hints.append("- No valid parent yet: prioritize compiling cleanly, passing verification, and beating the baseline.")
        return "\n".join(hints)

    if parent.stagnant_fraction >= 0.35:
        hints.append(
            f"- **HIGH STAGNATION ({parent.stagnant_fraction*100:.1f}%)**: The parent got trapped in a local optimum early. "
            "Add stronger diversification/escape mechanisms (e.g., GLS dynamic slot weights, larger hotspot ruin-recreate, "
            "ejection chains, or periodic breakout perturbations)."
        )
    elif parent.stagnant_fraction <= 0.05:
        hints.append(
            f"- **STILL IMPROVING AT DEADLINE (stagnant={parent.stagnant_fraction*100:.1f}%)**: "
            "Throughput or convergence speed is the bottleneck — optimizing the inner loop / all-26-key evaluation "
            "or warming up faster will directly lower final collisions!"
        )

    if max_throughput > 0 and parent.moves_per_sec < max_throughput * 0.65:
        hints.append(
            f"- **THROUGHPUT GAP**: Parent runs at {parent.moves_per_sec:,.0f} moves/s while another island reaches "
            f"{max_throughput:,.0f} moves/s. Inspect the migrant's data layout / incremental delta calculation and adopt faster cache-friendly structures."
        )

    if parent.len2_avoidable > 0:
        hints.append(
            f"- **LEN-2 AVOIDABLE COLLISIONS = {parent.len2_avoidable}**: The 2-code subproblem is a sparse 26-coloring "
            "(max clique <= 17) and can reach 0 avoidable collisions. Consider slightly higher weight on len-2 collisions during search."
        )

    if migrant and migrant.valid:
        hints.append(
            f"- **CROSS-ISLAND HYBRIDIZATION OPPORTUNITY**: Migrant `{migrant.id}` ({migrant.algorithm_name}, "
            f"mean={migrant.mean_collisions:.2f}, {migrant.moves_per_sec:,.0f} moves/s) comes from a DIFFERENT paradigm. "
            "Don't copy it blindly — synthesize its strongest structural advantage into your island's paradigm!"
        )

    if not hints:
        hints.append(
            "- Parent is already strong and balanced. Inspect the exact `Top avoidable collision buckets` and "
            "`Top colliding dynamic roots` below to design sharper domain-specific operators or faster micro-architecture."
        )
    return "\n".join(hints)


def _format_island_history_brief(db: IslandDB, island_idx: int) -> str:
    hist = db.island_history(island_idx)
    if not hist:
        return "None (Generation 1)."
    lines = []
    for h in hist[-5:]:
        if h.valid:
            lines.append(
                f"- Gen {h.generation} `{h.id}` ({h.algorithm_name}): "
                f"mean={h.mean_collisions:.2f}, best={h.best_collisions}, "
                f"{h.moves_per_sec:,.0f} moves/s, stagnant={h.stagnant_fraction*100:.1f}% | hyp: {h.hypothesis[:120]}"
            )
        else:
            lines.append(
                f"- Gen {h.generation} `{h.id}`: FAILED ({h.error[:120]})"
            )
    return "\n".join(lines)


def build_island_prompt(
    db: IslandDB,
    spec: IslandSpec,
    generation: int,
    candidate_path: Path,
    parent: Individual | None,
    migrant: Individual | None,
    migration_reason: str,
    self_test_budget: float,
    eval_full_budget: float,
    solver_threads: int,
) -> str:
    """Build a self-contained, diagnostic-driven prompt for an island agent."""
    ideas_md = "\n".join(f"  - {idea}" for idea in spec.key_ideas)
    coaching = _build_coaching_hints(parent, migrant, db.max_throughput())
    history_md = _format_island_history_brief(db, spec.idx)
    baseline = db.baseline()
    baseline_str = (
        f"mean={baseline.mean_collisions:.2f}, best={baseline.best_collisions}, "
        f"{baseline.moves_per_sec:,.0f} moves/s"
        if baseline and baseline.valid
        else "unknown"
    )
    gbest = db.global_best()
    gbest_str = (
        f"`{gbest.id}` (mean={gbest.mean_collisions:.2f}, best={gbest.best_collisions}, "
        f"{gbest.moves_per_sec:,.0f} moves/s)"
        if gbest and gbest.valid
        else "none yet"
    )

    parent_section = ""
    if parent is not None:
        parent_section = f"""
## Primary Parent (Your Island's Reference)
- **ID**: `{parent.id}` | **Algorithm**: {parent.algorithm_name or parent.island_slug}
- **Code File to Read**: `{parent.code_path}`
- **Official Score ({eval_full_budget}s, threads={solver_threads})**: mean=`{parent.mean_collisions:.2f}`, best=`{parent.best_collisions}`, avoidable=`{parent.best_avoidable}`, moves/s=`{parent.moves_per_sec:,.0f}`, stagnant=`{parent.stagnant_fraction*100:.1f}%`
- **Official Diagnostics**:
```text
{parent.diagnostics_summary}
```
"""

    migrant_section = ""
    if migrant is not None and migrant.valid:
        migrant_section = f"""
## Cross-Island Migrant Donor ({migration_reason})
- **ID**: `{migrant.id}` | **Island**: `{migrant.island_slug}` | **Algorithm**: {migrant.algorithm_name}
- **Code File to Read**: `{migrant.code_path}`
- **Official Score**: mean=`{migrant.mean_collisions:.2f}`, best=`{migrant.best_collisions}`, moves/s=`{migrant.moves_per_sec:,.0f}`, stagnant=`{migrant.stagnant_fraction*100:.1f}%`
- **Key Mechanisms**: {", ".join(migrant.key_mechanisms) if migrant.key_mechanisms else migrant.hypothesis}
- **Migrant Diagnostics**:
```text
{migrant.diagnostics_summary}
```
"""

    if generation == 1:
        task_directive = (
            "This is **Generation 1 (Paradigm Divergence)**. Build a genuinely strong, clean, high-performance "
            f"Rust implementation of **{spec.paradigm}** from scratch (using the baseline `{ROOT_DIR / 'solver/src/algorithm.rs'}` "
            "only as an interface reference). Aim to decisively beat the baseline SA in both solution quality and algorithmic sophistication."
        )
    else:
        task_directive = (
            f"This is **Generation {generation} (Evolution + Cross-Island Crossover)**. "
            "Read both your Primary Parent's code and the Cross-Island Migrant's code (if provided), "
            "diagnose the parent's exact bottleneck, and create an improved successor that preserves your island's "
            "paradigm identity while absorbing the strongest ideas/speedups from the migrant and attacking the remaining collision hotspots."
        )

    multithread_note = (
        "STRICT SINGLE-THREADED REQUIREMENT: Both exploration and final acceptance are strictly single-core (`--threads 1`). "
        "Do NOT use `std::thread`, thread pools, or spawn any background threads — candidates referencing `std::thread` "
        "will be rejected. Focus 100% of your engineering effort on serial algorithm design, L1-cache memory layout, and search quality."
    )

    return f"""{spec.title} — Generation {generation}

You are an elite combinatorial optimization researcher and high-performance Rust engineer participating in an automated multi-island evolutionary search for **Nile-Evolve**.

## Problem Overview
- Read `{ROOT_DIR / 'solver/src/io.rs'}` first to see the exact `Problem`, `Entry`, `SolveConfig`, `SolveResult`, `FastRng`, `NUM_KEYS` (26), and `NUM_SLOTS` (18,252) definitions.
- Assign 184 dynamic roots (`0..problem.num_dyn`) freely to 26 keys (`0..26`), while 26 fixed roots (`problem.num_dyn..`) remain fixed.
- Minimize exact collisions across 4,102 Chinese characters (130 len-2 `(dyn, fixed)` + 3,972 len-3 `(dyn, dyn, dyn/fixed)`). Len-2 and len-3 spaces are disjoint. Theoretical unavoidable lower bound = **39**.
- Global Baseline ({eval_full_budget}s): {baseline_str}
- Current Global Champion across all islands: {gbest_str}

## Your Island Niche
- **Island**: {spec.title}
- **Paradigm**: {spec.paradigm}
- **Mission**: {spec.mission}
- **Suggested Design Ideas**:
{ideas_md}

## Task for Generation {generation}
{task_directive}

## Diagnostic Coaching Hints
{coaching}

## Recent History on This Island
{history_md}
{parent_section}{migrant_section}
## Hard Rules & Isolation Contract (CRITICAL — DO NOT VIOLATE)
1. **ONLY create/edit this single file**: `{candidate_path}`
   - **DO NOT** modify `solver/src/algorithm.rs`, `solver/src/io.rs`, `solver/src/main.rs`, `solver/Cargo.toml`, `harness/evaluate.py`, or any `.txt` data files!
2. **Pure Rust `std` ONLY** (zero external crates). Use `crate::io::{{FastRng, Problem, SolveConfig, SolveResult, NUM_KEYS, NUM_LEN2_SLOTS, NUM_SLOTS}}` and `std::*`.
3. **Keep `// EVOLVE-BLOCK-START` and `// EVOLVE-BLOCK-END` markers** wrapping your implementation, exporting `pub fn solve(problem: &Problem, config: &SolveConfig) -> SolveResult`.
4. **Strict Time Budget Compliance**: Stop searching by `(config.time_budget_secs - 0.15).max(0.05)` seconds (check elapsed time periodically). The official evaluator runs for `{eval_full_budget}s` (and quick tests run for `{self_test_budget}s`), so **scale all schedules/phases smoothly with `config.time_budget_secs`** — never hardcode iteration counts assuming a single fixed duration!
5. **Exact Correctness**: Remember 173 entries contain repeated dynamic roots within the same sequence (e.g., `了二了`, `还给给`). Your incremental slot accounting MUST handle repeated roots in the same entry with 100% accuracy (the evaluator independently verifies exact collisions and rejects any discrepancy!).
6. **Honest Telemetry**: Track `iterations`, `moves_evaluated`, and push `(elapsed_secs, best_collisions)` to `trajectory` periodically so diagnostics are accurate.
7. **Threads**: {multithread_note}
8. **No Compiler Warnings**: Ensure clean compilation without warnings.

## Mandatory Self-Test & Iterative Refinement Loop
Before calling `finish`, you MUST compile and test `{candidate_path}` using the immutable evaluator:
```bash
python3 {ROOT_DIR / 'harness/evaluate.py'} --algorithm {candidate_path} --time-budget {self_test_budget} --seeds 101 --threads {solver_threads}
```
- If compilation fails or validation fails, fix `{candidate_path}` and re-test.
- Inspect the resulting diagnostics (`mean_collisions`, `moves/s`, `stagnant`, `len2_avoidable`, `Top avoidable collision buckets`).
- Do **1 to 2 targeted refinement iterations** on `{candidate_path}` if you spot an obvious speed bottleneck, bug, or easy collision win, re-running the quick self-test to confirm improvement!
- Do NOT run a 60s evaluation yourself (the outer workflow runs the official multi-seed evaluation after all islands finish). Keep your self-tests to `--time-budget {self_test_budget}` (at most 3–4 runs total).

When `{candidate_path}` compiles cleanly, passes verification, and achieves your strongest self-test result, call `finish` with the required structured JSON fields.
"""


def build_synthesis_prompt(
    db: IslandDB,
    variant_idx: int,
    candidate_path: Path,
    donors: list[Individual],
    self_test_budget: float,
    eval_full_budget: float,
    solver_threads: int,
) -> str:
    """Build a prompt for the final Grand Synthesis / Cross-Island Hybridization phase."""
    if variant_idx == 0:
        focus_title = "Grand Synthesis A: Ultimate Speed + Escape Hybrid Engine"
        focus_mission = (
            "Fuse the FASTEST L1-cache incremental evaluation architecture among the donors with the "
            "STRONGEST escape/diversification operators (Tabu/GLS/ALNS/Ejection/Surrogate) into a clean, "
            "cohesive, zero-overhead Rust solver that maximizes solution quality over the full time budget."
        )
    else:
        focus_title = "Grand Synthesis B: Adaptive Multi-Phase Portfolio & Endgame Polisher"
        focus_mission = (
            "Design a staged hybrid pipeline combining the donors' best ideas: "
            "(1) rapid basin discovery / memetic or multi-replica exploration, "
            "(2) mid-budget heavy intensification (all-26-key Tabu/GLS + hotspot ALNS/ejection chains), and "
            "(3) endgame surgical polishing (exact 2-root 26x26 sweeps + targeted hotspot chain repair on the global best)."
        )

    donor_blocks: list[str] = []
    for rank, d in enumerate(donors, start=1):
        donor_blocks.append(
            f"""### Donor #{rank}: `{d.id}` ({d.island_slug} — {d.algorithm_name})
- **Code Path**: `{d.code_path}`
- **Official Score ({eval_full_budget}s, threads={solver_threads})**: mean=`{d.mean_collisions:.2f}`, best=`{d.best_collisions}`, avoidable=`{d.best_avoidable}`, moves/s=`{d.moves_per_sec:,.0f}`, stagnant=`{d.stagnant_fraction*100:.1f}%`
- **Key Mechanisms**: {", ".join(d.key_mechanisms) if d.key_mechanisms else d.hypothesis}
- **Diagnostics**:
```text
{d.diagnostics_summary}
```"""
        )
    donors_md = "\n\n".join(donor_blocks)
    gbest = db.global_best()
    target_str = (
        f"mean={gbest.mean_collisions:.2f}, best={gbest.best_collisions}"
        if gbest and gbest.valid
        else "baseline"
    )

    return f"""{focus_title}

You are running the **Final Grand Synthesis Phase** of Nile-Evolve multi-island evolution.
Your goal is to **beat the current global champion ({target_str})** by combining the complementary breakthroughs discovered across all independent islands.

## Synthesis Objective
- **Role**: {focus_title}
- **Mission**: {focus_mission}

## Top Diverse Island Champions to Synthesize
Read the source code of ALL donors below before designing your hybrid:

{donors_md}

## Hard Rules & Isolation Contract
1. **ONLY write/edit**: `{candidate_path}` (never touch `solver/src/*`, `harness/evaluate.py`, or `.txt` files).
2. **Pure `std` single-threaded Rust only**, zero compiler warnings, keep `// EVOLVE-BLOCK-START` .. `// EVOLVE-BLOCK-END`.
3. **Strict Time Budget**: Finish by `(config.time_budget_secs - 0.15).max(0.05)` and scale schedules cleanly to `config.time_budget_secs` (official budget = `{eval_full_budget}s`).
4. **Strict Single-Core Execution**: `--threads 1` ONLY — do NOT use `std::thread` or spawn threads (candidates using `std::thread` are rejected). Focus entirely on serial algorithmic & cache-efficiency mastery.
5. **Exact Correctness**: Handle repeated roots in the same entry (173 chars) accurately.

## Mandatory Self-Test & Verification
Test with:
```bash
python3 {ROOT_DIR / 'harness/evaluate.py'} --algorithm {candidate_path} --time-budget {self_test_budget} --seeds 101 --threads {solver_threads}
```
Compare directly against the best donor at the same quick budget if helpful, refine 1–2 times if needed, and call `finish` with the structured JSON summary.
"""


def main() -> int:
    parser = argparse.ArgumentParser(description="Inspect or manage Nile-Evolve native multi-island runs")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_rep = sub.add_parser("report", help="Regenerate and print EVOLUTION_REPORT.md for a run")
    p_rep.add_argument("run_dir", type=Path)

    p_pro = sub.add_parser("promote", help="Copy a run's champion algorithm.rs to solver/src/algorithm.rs")
    p_pro.add_argument("run_dir", type=Path)

    args = parser.parse_args()
    db = IslandDB.load(args.run_dir.resolve())
    if args.cmd == "report":
        rp = db.write_markdown_report()
        print(rp.read_text(encoding="utf-8"))
        return 0
    if args.cmd == "promote":
        champ = db.sync_champion_files(sync_to_solver=True)
        if champ is None:
            print("No valid champion found in run.")
            return 1
        print(
            f"Promoted {champ.id} ({champ.algorithm_name}, mean={champ.mean_collisions:.2f}, "
            f"best={champ.best_collisions}) -> solver/src/algorithm.rs"
        )
        return 0
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

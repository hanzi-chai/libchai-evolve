#!/usr/bin/env python3
"""
Antigravity Native Multi-Island Evolution Workflow (`run_workflow` script) for Nile-Evolve.

Orchestrates multiple parallel Antigravity Coding Agents across distinct algorithmic islands:
  - Phase 0: Official Baseline Evaluation (apples-to-apples reference)
  - Phase 1..G: Multi-Island Parallel Evolution
      * Gen 1: Paradigm Divergence (each island builds a distinct solver family)
      * Gen 2..G: Diagnostic-Driven Evolution + Cross-Island Migration & Crossover
      * After each generation: Cascade Evaluation (Stage 1 quick filter -> Full official eval),
        MAP-Elites archive update, champion sync, and Markdown report generation.
  - Final Phase (optional): Grand Synthesis / Cross-Island Hybridization
      * Combines top diverse island champions (fastest engine + strongest escape operators)

Invoke via Antigravity `run_workflow`:
  run_workflow(
      ScriptPath="/Users/tansongchen/Public/nile-evolve/evolve/native_island_workflow.py",
      Description="Nile-Evolve multi-island Rust solver evolution",
      Args={
          "num_islands": 5,
          "generations": 3,
          "agent_self_test_budget": 5.0,
          "eval_stage1_budget": 3.0,
          "eval_full_budget": 60.0,
          "eval_seeds": [101, 202],
          "solver_threads": 1,
          "max_eval_concurrency": 4,
          "model": "inherit",
          "include_synthesis_phase": True,
          "record_to_ledger": True,
          "sync_best_to_solver": True,
      },
  )
"""

from __future__ import annotations

import asyncio
import json
import os
import shutil
import sys
import time
from pathlib import Path
from typing import Any

# Resolve workspace root and make evolve/ + harness/ importable inside run_workflow
ROOT = Path(WORKSPACES[0]).resolve() if "WORKSPACES" in globals() and WORKSPACES else Path.cwd().resolve()
for _subdir in (ROOT / "evolve", ROOT / "harness"):
    if str(_subdir) not in sys.path:
        sys.path.insert(0, str(_subdir))

import evaluate as eval_harness  # noqa: E402
import island_evolve_lib as evo  # noqa: E402


# ---------------------------------------------------------------------------
# Configuration parsing (from `args` passed to run_workflow)
# ---------------------------------------------------------------------------
_raw_args: dict[str, Any] = dict(args) if "args" in globals() and args else {}

NUM_ISLANDS: int = int(_raw_args.get("num_islands", 4))
GENERATIONS: int = int(_raw_args.get("generations", 3))
AGENT_SELF_TEST_BUDGET: float = float(_raw_args.get("agent_self_test_budget", 5.0))
EVAL_STAGE1_BUDGET: float = float(_raw_args.get("eval_stage1_budget", 3.0))
EVAL_FULL_BUDGET: float = float(_raw_args.get("eval_full_budget", 60.0))
EVAL_SEEDS: list[int] = [int(s) for s in _raw_args.get("eval_seeds", [101, 202])]
# Strictly single-threaded across both exploration and final acceptance
SOLVER_THREADS: int = 1
MAX_EVAL_CONCURRENCY: int = int(_raw_args.get("max_eval_concurrency", 5))
MODEL: str = str(_raw_args.get("model", "inherit"))
INCLUDE_SYNTHESIS: bool = bool(_raw_args.get("include_synthesis_phase", True))
NUM_SYNTHESIS_VARIANTS: int = int(_raw_args.get("num_synthesis_variants", 2))
RECORD_TO_LEDGER: bool = bool(_raw_args.get("record_to_ledger", True))
SYNC_BEST_TO_SOLVER: bool = bool(_raw_args.get("sync_best_to_solver", True))
RUN_NAME: str = str(_raw_args.get("run_name") or time.strftime("run_%Y%m%d_%H%M%S"))
RESUME_DIR_STR: str | None = _raw_args.get("resume_dir")

PHYSICAL_CORES = os.cpu_count() or 4
EFFECTIVE_EVAL_CONCURRENCY = max(
    1, min(MAX_EVAL_CONCURRENCY, max(1, PHYSICAL_CORES // max(1, SOLVER_THREADS)))
)

if RESUME_DIR_STR:
    RUN_DIR = Path(RESUME_DIR_STR).expanduser().resolve()
    if not (RUN_DIR / "state.json").exists():
        raise FileNotFoundError(f"resume_dir state.json not found: {RUN_DIR / 'state.json'}")
    db = evo.IslandDB.load(RUN_DIR)
    # Allow extending generations or updating eval settings when resuming
    db.config["generations"] = max(int(db.config.get("generations", GENERATIONS)), GENERATIONS)
    specs = db.specs
    log(f"Resumed multi-island run from {RUN_DIR} (completed_generations={db.completed_generations})")
else:
    RUN_DIR = ROOT / "results" / "native_evolve" / RUN_NAME
    RUN_DIR.mkdir(parents=True, exist_ok=True)
    specs = evo.get_island_specs(NUM_ISLANDS)
    db = evo.IslandDB(
        run_dir=RUN_DIR,
        config={
            "run_name": RUN_NAME,
            "num_islands": NUM_ISLANDS,
            "generations": GENERATIONS,
            "agent_self_test_budget": AGENT_SELF_TEST_BUDGET,
            "eval_stage1_budget": EVAL_STAGE1_BUDGET,
            "eval_full_budget": EVAL_FULL_BUDGET,
            "eval_seeds": EVAL_SEEDS,
            "solver_threads": SOLVER_THREADS,
            "max_eval_concurrency": EFFECTIVE_EVAL_CONCURRENCY,
            "model": MODEL,
            "include_synthesis_phase": INCLUDE_SYNTHESIS,
            "record_to_ledger": RECORD_TO_LEDGER,
            "sync_best_to_solver": SYNC_BEST_TO_SOLVER,
        },
        specs=specs,
    )
    db.save()
    log(
        f"Started new multi-island run '{RUN_NAME}' at {RUN_DIR} | "
        f"islands={NUM_ISLANDS}, gens={GENERATIONS}, full_budget={EVAL_FULL_BUDGET}s, "
        f"seeds={EVAL_SEEDS}, threads={SOLVER_THREADS}, eval_concurrency={EFFECTIVE_EVAL_CONCURRENCY}"
    )


# ---------------------------------------------------------------------------
# Async subprocess evaluator (strictly calls immutable harness/evaluate.py)
# ---------------------------------------------------------------------------
async def run_evaluate_subprocess(
    algorithm_rs: Path,
    time_budget: float,
    seeds: list[int],
    threads: int,
    json_out: Path,
    mapping_out: Path | None,
    sem: asyncio.Semaphore,
) -> tuple[dict[str, Any], str]:
    """Run harness/evaluate.py in a bounded subprocess and return (report_dict, stdout_summary)."""
    if not algorithm_rs.exists():
        err_report = {
            "valid": False,
            "stage": "missing_file",
            "error": f"Candidate file not found: {algorithm_rs}",
        }
        json_out.parent.mkdir(parents=True, exist_ok=True)
        json_out.write_text(json.dumps(err_report, ensure_ascii=False, indent=2), encoding="utf-8")
        return err_report, f"[INVALID - missing_file]\nError: {err_report['error']}"

    # Enforce strict single-core policy: reject candidates spawning OS threads
    src_text = algorithm_rs.read_text(encoding="utf-8", errors="ignore")
    code_lines_no_comments = "\n".join(
        line.split("//", 1)[0] for line in src_text.splitlines()
    )
    if "std::thread" in code_lines_no_comments or "thread::spawn" in code_lines_no_comments or "thread::scope" in code_lines_no_comments:
        err_report = {
            "valid": False,
            "stage": "single_thread_policy",
            "error": "Candidate violates strict single-core policy (references std::thread / thread::spawn / thread::scope).",
        }
        json_out.parent.mkdir(parents=True, exist_ok=True)
        json_out.write_text(json.dumps(err_report, ensure_ascii=False, indent=2), encoding="utf-8")
        return err_report, f"[INVALID - single_thread_policy]\nError: {err_report['error']}"

    cmd = [
        sys.executable,
        str(ROOT / "harness" / "evaluate.py"),
        "--algorithm",
        str(algorithm_rs),
        "--time-budget",
        f"{time_budget:.3f}",
        "--seeds",
        ",".join(str(s) for s in seeds),
        "--threads",
        str(threads),
        "--json-out",
        str(json_out),
    ]
    if mapping_out is not None:
        cmd.extend(["--save-mapping", str(mapping_out)])

    async with sem:
        proc = await asyncio.create_subprocess_exec(
            *cmd,
            cwd=str(ROOT),
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        stdout_b, stderr_b = await proc.communicate()

    stdout_txt = stdout_b.decode("utf-8", errors="replace").strip()
    stderr_txt = stderr_b.decode("utf-8", errors="replace").strip()

    if json_out.exists():
        try:
            report = json.loads(json_out.read_text(encoding="utf-8"))
        except Exception as exc:
            report = {
                "valid": False,
                "stage": "json_parse",
                "error": f"Failed to parse evaluator JSON ({exc}). stderr={stderr_txt[:300]}",
            }
    else:
        report = {
            "valid": False,
            "stage": "subprocess",
            "error": f"Evaluator exited {proc.returncode} without JSON output. stderr={stderr_txt[:400]}",
        }

    summary = stdout_txt if stdout_txt else eval_harness.format_human_summary(report)
    return report, summary


async def evaluate_candidates_cascade(
    candidates: list[evo.Individual],
    baseline_stage1_mean: float | None,
) -> list[evo.Individual]:
    """
    Evaluate a batch of candidates using optional Stage 1 quick filter -> Full official eval.
    Updates `db`, records serially to ledger if enabled, and syncs champion files.
    """
    use_stage1 = EVAL_STAGE1_BUDGET > 0 and EVAL_STAGE1_BUDGET < EVAL_FULL_BUDGET
    sem = asyncio.Semaphore(EFFECTIVE_EVAL_CONCURRENCY)

    survivors: list[evo.Individual] = []

    if use_stage1:
        log(
            f"Cascade Stage 1 ({EVAL_STAGE1_BUDGET}s, seed={EVAL_SEEDS[0]}) "
            f"screening {len(candidates)} candidate(s)..."
        )

        async def _eval_s1(ind: evo.Individual) -> tuple[evo.Individual, dict[str, Any], str]:
            cand_dir = Path(ind.code_path).parent
            s1_json = cand_dir / "eval_stage1.json"
            rep, txt = await run_evaluate_subprocess(
                algorithm_rs=Path(ind.code_path),
                time_budget=EVAL_STAGE1_BUDGET,
                seeds=[EVAL_SEEDS[0]],
                threads=SOLVER_THREADS,
                json_out=s1_json,
                mapping_out=None,
                sem=sem,
            )
            return ind, rep, txt

        s1_results = await asyncio.gather(*[_eval_s1(c) for c in candidates])
        for ind, rep, txt in s1_results:
            if not rep.get("valid"):
                ind.stage1_passed = False
                db.populate_from_eval_report(ind, rep, txt, Path(ind.code_path).parent / "eval_stage1.json", None)
                db.add(ind)
                log(f"  [Stage1 FAIL] {ind.id}: {ind.error[:140]}")
                continue

            s1_mean = float(rep["mean_collisions"])
            # Generous cutoff so slow-warming strong algorithms aren't falsely killed
            cutoff = (
                max(baseline_stage1_mean * 1.5, baseline_stage1_mean + 80.0)
                if baseline_stage1_mean is not None
                else 999999.0
            )
            if s1_mean > cutoff:
                ind.stage1_passed = False
                rep_pruned = dict(rep)
                rep_pruned["valid"] = False
                rep_pruned["error"] = (
                    f"Pruned at Stage 1: mean_collisions={s1_mean:.1f} > cutoff={cutoff:.1f}"
                )
                db.populate_from_eval_report(
                    ind, rep_pruned, txt, Path(ind.code_path).parent / "eval_stage1.json", None
                )
                db.add(ind)
                log(f"  [Stage1 PRUNED] {ind.id}: {s1_mean:.1f} > {cutoff:.1f}")
            else:
                ind.stage1_passed = True
                survivors.append(ind)
                log(f"  [Stage1 PASS] {ind.id}: mean={s1_mean:.1f} ({rep.get('mean_moves_per_sec', 0):,.0f} moves/s)")
    else:
        for c in candidates:
            c.stage1_passed = True
        survivors = list(candidates)

    if not survivors:
        log("No candidates survived Stage 1.")
        return candidates

    log(
        f"Official Full Eval ({EVAL_FULL_BUDGET}s, seeds={EVAL_SEEDS}, threads={SOLVER_THREADS}, "
        f"concurrency={EFFECTIVE_EVAL_CONCURRENCY}) on {len(survivors)} candidate(s)..."
    )

    async def _eval_full(ind: evo.Individual) -> tuple[evo.Individual, dict[str, Any], str, Path, Path]:
        cand_dir = Path(ind.code_path).parent
        full_json = cand_dir / "eval_full.json"
        map_out = cand_dir / "best_mapping.txt"
        rep, txt = await run_evaluate_subprocess(
            algorithm_rs=Path(ind.code_path),
            time_budget=EVAL_FULL_BUDGET,
            seeds=EVAL_SEEDS,
            threads=SOLVER_THREADS,
            json_out=full_json,
            mapping_out=map_out,
            sem=sem,
        )
        return ind, rep, txt, full_json, map_out

    full_results = await asyncio.gather(*[_eval_full(c) for c in survivors])

    # Serially update IslandDB, ledger (no race conditions), champion files, and report
    for ind, rep, txt, full_json, map_out in full_results:
        db.populate_from_eval_report(ind, rep, txt, full_json, map_out)
        db.add(ind)
        if ind.valid:
            log(
                f"  [OFFICIAL] {ind.id} ({ind.algorithm_name or ind.island_slug}): "
                f"mean={ind.mean_collisions:.2f}, best={ind.best_collisions} "
                f"(avoidable={ind.best_avoidable}, len2={ind.len2_avoidable}), "
                f"{ind.moves_per_sec:,.0f} moves/s, stagnant={ind.stagnant_fraction*100:.1f}%"
            )
            if RECORD_TO_LEDGER:
                note = f"native_evolve/{db.config.get('run_name')} | {ind.id} | {ind.algorithm_name}"
                eval_harness.record_experiment(
                    rep,
                    Path(ind.code_path),
                    note,
                    map_out if map_out.exists() else None,
                )
        else:
            log(f"  [OFFICIAL FAIL] {ind.id}: {ind.error[:160]}")

    db.sync_champion_files(sync_to_solver=SYNC_BEST_TO_SOLVER)
    db.write_markdown_report()
    return candidates


# ---------------------------------------------------------------------------
# Phase 0: Official Baseline Evaluation
# ---------------------------------------------------------------------------
baseline_stage1_mean: float | None = None

if db.baseline_id is None:
    phase("Phase 0: Baseline Evaluation")
    base_dir = RUN_DIR / "baseline"
    base_dir.mkdir(parents=True, exist_ok=True)
    base_code = base_dir / "algorithm.rs"
    shutil.copy2(ROOT / "solver" / "src" / "algorithm.rs", base_code)

    sem0 = asyncio.Semaphore(1)
    if EVAL_STAGE1_BUDGET > 0 and EVAL_STAGE1_BUDGET < EVAL_FULL_BUDGET:
        s1_rep, _ = await run_evaluate_subprocess(
            algorithm_rs=base_code,
            time_budget=EVAL_STAGE1_BUDGET,
            seeds=[EVAL_SEEDS[0]],
            threads=SOLVER_THREADS,
            json_out=base_dir / "eval_stage1.json",
            mapping_out=None,
            sem=sem0,
        )
        if s1_rep.get("valid"):
            baseline_stage1_mean = float(s1_rep["mean_collisions"])
            log(f"Baseline Stage 1 ({EVAL_STAGE1_BUDGET}s): mean={baseline_stage1_mean:.2f}")

    base_rep, base_txt = await run_evaluate_subprocess(
        algorithm_rs=base_code,
        time_budget=EVAL_FULL_BUDGET,
        seeds=EVAL_SEEDS,
        threads=SOLVER_THREADS,
        json_out=base_dir / "eval_full.json",
        mapping_out=base_dir / "best_mapping.txt",
        sem=sem0,
    )
    base_ind = evo.Individual(
        id="baseline",
        generation=0,
        island_idx=-1,
        island_slug="baseline",
        role="baseline",
        code_path=str(base_code),
        algorithm_name="Baseline SA (single-move + 2-swap)",
        hypothesis="Starting solver/src/algorithm.rs baseline",
        stage1_passed=True,
    )
    db.populate_from_eval_report(
        base_ind, base_rep, base_txt, base_dir / "eval_full.json", base_dir / "best_mapping.txt"
    )
    db.baseline_id = base_ind.id
    db.add(base_ind)
    db.sync_champion_files(sync_to_solver=False)
    db.write_markdown_report()
    log(
        f"Baseline Official ({EVAL_FULL_BUDGET}s, seeds={EVAL_SEEDS}): "
        f"mean={base_ind.mean_collisions:.2f}, best={base_ind.best_collisions}, "
        f"{base_ind.moves_per_sec:,.0f} moves/s"
    )
else:
    base_s1_path = RUN_DIR / "baseline" / "eval_stage1.json"
    if base_s1_path.exists():
        try:
            _s1 = json.loads(base_s1_path.read_text(encoding="utf-8"))
            if _s1.get("valid"):
                baseline_stage1_mean = float(_s1["mean_collisions"])
        except Exception:
            baseline_stage1_mean = None


# ---------------------------------------------------------------------------
# Helper: Fault-tolerant Island Agent runner
# ---------------------------------------------------------------------------
async def run_island_agent_safe(
    gen: int,
    spec: evo.IslandSpec,
    parent: evo.Individual | None,
    migrant: evo.Individual | None,
    migration_reason: str,
) -> evo.Individual:
    ind_id = f"g{gen:02d}_i{spec.idx}_{spec.slug}"
    cand_dir = RUN_DIR / f"gen_{gen:02d}" / f"island_{spec.idx}_{spec.slug}"
    cand_dir.mkdir(parents=True, exist_ok=True)
    cand_path = cand_dir / "algorithm.rs"

    prompt = evo.build_island_prompt(
        db=db,
        spec=spec,
        generation=gen,
        candidate_path=cand_path,
        parent=parent,
        migrant=migrant,
        migration_reason=migration_reason,
        self_test_budget=AGENT_SELF_TEST_BUDGET,
        eval_full_budget=EVAL_FULL_BUDGET,
        solver_threads=SOLVER_THREADS,
    )

    ind = evo.Individual(
        id=ind_id,
        generation=gen,
        island_idx=spec.idx,
        island_slug=spec.slug,
        role="island",
        code_path=str(cand_path),
        parent_ids=[parent.id] if parent else [],
        migrant_ids=[migrant.id] if migrant else [],
    )

    try:
        res = await agent(
            prompt=prompt,
            schema=evo.ISLAND_AGENT_SCHEMA,
            role=f"G{gen} {spec.title}",
            type_name="self",
            workspace="inherit",
            model=MODEL,
        )
        (cand_dir / "agent_result.json").write_text(
            json.dumps(res, ensure_ascii=False, indent=2), encoding="utf-8"
        )
        ind.algorithm_name = str(res.get("algorithm_name", spec.slug))
        ind.hypothesis = str(res.get("hypothesis", ""))
        ind.key_mechanisms = [str(m) for m in res.get("key_mechanisms", [])]
        ind.agent_notes = str(res.get("notes", ""))
        # If agent saved to a slightly different path reported in candidate_path, copy it into cand_path
        reported_path = res.get("candidate_path")
        if reported_path and not cand_path.exists():
            rp = Path(reported_path)
            if not rp.is_absolute():
                rp = ROOT / rp
            if rp.exists():
                shutil.copy2(rp, cand_path)
    except Exception as exc:
        ind.valid = False
        ind.error = f"Agent execution error: {exc}"
        log(f"  [AGENT ERROR] {ind_id}: {exc}")

    return ind


# ---------------------------------------------------------------------------
# Phases 1..G: Multi-Island Parallel Evolution
# ---------------------------------------------------------------------------
start_gen = db.completed_generations + 1
for gen in range(start_gen, GENERATIONS + 1):
    stage_label = "Paradigm Divergence" if gen == 1 else "Evolution & Cross-Island Migration"
    phase(f"Generation {gen}/{GENERATIONS}: {stage_label}")

    # Plan parent + migrant assignments up front so logs clearly show migration topology
    plan: list[tuple[evo.IslandSpec, evo.Individual | None, evo.Individual | None, str]] = []
    for spec in specs:
        parent, migrant, reason = db.select_parent_and_migrant(spec.idx, gen)
        p_txt = parent.id if parent else "none"
        m_txt = f"{migrant.id} ({reason})" if migrant else "none"
        log(f"  Island {spec.idx} ({spec.slug}): parent={p_txt} | migrant={m_txt}")
        plan.append((spec, parent, migrant, reason))

    # Launch all islands concurrently via run_workflow `parallel`
    gen_individuals: list[evo.Individual] = await parallel(
        plan,
        lambda item: run_island_agent_safe(gen, item[0], item[1], item[2], item[3]),
    )

    # Cascade + Official evaluation of all generated candidates
    await evaluate_candidates_cascade(gen_individuals, baseline_stage1_mean)

    db.completed_generations = gen
    db.save()
    db.write_markdown_report()

    champ = db.global_best()
    if champ and champ.valid:
        log(
            f"=== End of Gen {gen} | Global Champion: {champ.id} "
            f"(mean={champ.mean_collisions:.2f}, best={champ.best_collisions}, "
            f"avoidable={champ.best_avoidable}, {champ.moves_per_sec:,.0f} moves/s) ==="
        )


# ---------------------------------------------------------------------------
# Final Phase (optional): Grand Synthesis / Cross-Island Hybridization
# ---------------------------------------------------------------------------
if INCLUDE_SYNTHESIS and not db.synthesis_completed and len(specs) >= 2:
    donors = db.top_distinct_paradigms(k=min(3, len(specs)))
    if len(donors) >= 2:
        phase("Final Phase: Grand Synthesis (Cross-Island Hybridization)")
        log(
            "Synthesizing top diverse champions: "
            + ", ".join(f"{d.id}(mean={d.mean_collisions:.2f}, {d.moves_per_sec:,.0f}/s)" for d in donors)
        )

        async def run_synthesis_agent_safe(v_idx: int) -> evo.Individual:
            tag = "hybrid_speed_escape" if v_idx == 0 else "hybrid_multiphase_polish"
            ind_id = f"synth_{v_idx}_{tag}"
            cand_dir = RUN_DIR / "synthesis" / ind_id
            cand_dir.mkdir(parents=True, exist_ok=True)
            cand_path = cand_dir / "algorithm.rs"

            prompt = evo.build_synthesis_prompt(
                db=db,
                variant_idx=v_idx,
                candidate_path=cand_path,
                donors=donors,
                self_test_budget=AGENT_SELF_TEST_BUDGET,
                eval_full_budget=EVAL_FULL_BUDGET,
                solver_threads=SOLVER_THREADS,
            )
            ind = evo.Individual(
                id=ind_id,
                generation=GENERATIONS + 1,
                island_idx=100 + v_idx,
                island_slug=tag,
                role="synthesis",
                code_path=str(cand_path),
                parent_ids=[donors[0].id],
                migrant_ids=[d.id for d in donors[1:]],
            )
            try:
                res = await agent(
                    prompt=prompt,
                    schema=evo.ISLAND_AGENT_SCHEMA,
                    role=f"Synthesis {v_idx + 1}: {tag}",
                    type_name="self",
                    workspace="inherit",
                    model=MODEL,
                )
                (cand_dir / "agent_result.json").write_text(
                    json.dumps(res, ensure_ascii=False, indent=2), encoding="utf-8"
                )
                ind.algorithm_name = str(res.get("algorithm_name", tag))
                ind.hypothesis = str(res.get("hypothesis", ""))
                ind.key_mechanisms = [str(m) for m in res.get("key_mechanisms", [])]
                ind.agent_notes = str(res.get("notes", ""))
                reported_path = res.get("candidate_path")
                if reported_path and not cand_path.exists():
                    rp = Path(reported_path)
                    if not rp.is_absolute():
                        rp = ROOT / rp
                    if rp.exists():
                        shutil.copy2(rp, cand_path)
            except Exception as exc:
                ind.valid = False
                ind.error = f"Synthesis agent error: {exc}"
                log(f"  [SYNTH ERROR] {ind_id}: {exc}")
            return ind

        synth_inds: list[evo.Individual] = await parallel(
            list(range(max(1, NUM_SYNTHESIS_VARIANTS))),
            lambda v_idx: run_synthesis_agent_safe(v_idx),
        )
        await evaluate_candidates_cascade(synth_inds, baseline_stage1_mean)
        db.synthesis_completed = True
        db.save()
        db.write_markdown_report()


# ---------------------------------------------------------------------------
# Final Summary Output
# ---------------------------------------------------------------------------
champ = db.sync_champion_files(sync_to_solver=SYNC_BEST_TO_SOLVER)
report_path = db.write_markdown_report()

summary_lines = [
    "",
    "================================================================",
    "Nile-Evolve Native Multi-Island Evolution Complete",
    f"Run Dir:   {RUN_DIR}",
    f"Report:    {report_path}",
    f"State:     {db.state_path}",
]
if db.baseline() and db.baseline().valid:
    b = db.baseline()
    summary_lines.append(
        f"Baseline:  mean={b.mean_collisions:.2f}, best={b.best_collisions} "
        f"(avoidable={b.best_avoidable}), {b.moves_per_sec:,.0f} moves/s"
    )
if champ and champ.valid:
    summary_lines.append(
        f"Champion:  {champ.id} | {champ.algorithm_name} | "
        f"mean={champ.mean_collisions:.2f}, best={champ.best_collisions} "
        f"(avoidable={champ.best_avoidable}, len2_avoid={champ.len2_avoidable}), "
        f"{champ.moves_per_sec:,.0f} moves/s"
    )
    summary_lines.append(f"Best Code: {RUN_DIR / 'champion' / 'best_algorithm.rs'}")
    summary_lines.append(f"Best Map:  {RUN_DIR / 'champion' / 'best_mapping.txt'}")
summary_lines.append("================================================================")
print("\n".join(summary_lines))

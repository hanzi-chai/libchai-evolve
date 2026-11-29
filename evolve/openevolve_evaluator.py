#!/usr/bin/env python3
"""
OpenEvolve cascade evaluator for Nile-Evolve (Rust solver evolution).

Supports OpenEvolve's cascade evaluation protocol:
  - evaluate_stage1(program_path): Compile + 2s quick filter (1 seed)
  - evaluate_stage2(program_path): 12s mid-budget filter (2 seeds)
  - evaluate(program_path):        60s full evaluation (configurable seeds/threads)

Environment overrides (optional):
  NILE_STAGE1_BUDGET  (default: 2.0)
  NILE_STAGE2_BUDGET  (default: 12.0)
  NILE_FULL_BUDGET    (default: 60.0)
  NILE_FULL_SEEDS     (default: "101,202")
  NILE_THREADS        (default: "1")
"""

from __future__ import annotations

import json
import math
import os
import shutil
import sys
import tempfile
from pathlib import Path
from typing import Any

ROOT_DIR = Path(__file__).resolve().parent.parent
if str(ROOT_DIR / "harness") not in sys.path:
    sys.path.insert(0, str(ROOT_DIR / "harness"))

from evaluate import evaluate_algorithm, format_human_summary  # noqa: E402

try:
    from openevolve.evaluation_result import EvaluationResult  # type: ignore
except ImportError:
    EvaluationResult = None


def _wrap_result(metrics: dict[str, float], artifacts: dict[str, Any]) -> Any:
    if EvaluationResult is not None:
        return EvaluationResult(metrics=metrics, artifacts=artifacts)
    return {"metrics": metrics, "artifacts": artifacts}


def _env_float(name: str, default: float) -> float:
    val = os.environ.get(name)
    return float(val) if val else default


def _env_int(name: str, default: int) -> int:
    val = os.environ.get(name)
    return int(val) if val else default


def _env_seeds(name: str, default: list[int]) -> list[int]:
    val = os.environ.get(name)
    if not val:
        return default
    return [int(s.strip()) for s in val.split(",") if s.strip()]


def _collisions_to_score(mean_avoidable: float) -> float:
    """
    Smooth strictly decreasing mapping from avoidable collisions -> (0, 1].
    High resolution in the 0..100 avoidable regime:
      900 -> 0.053, 150 -> 0.250, 76 -> 0.397, 40 -> 0.556, 20 -> 0.714, 0 -> 1.000
    """
    return 50.0 / (50.0 + max(0.0, mean_avoidable))


def _throughput_feature(moves_per_sec: float) -> float:
    """Normalized log-throughput in [0, 1] for MAP-Elites diversity."""
    if moves_per_sec <= 1.0:
        return 0.0
    # Maps 1e3..1e8 moves/sec onto [0, 1]
    return max(0.0, min(1.0, (math.log10(moves_per_sec) - 3.0) / 5.0))


def _maybe_archive_best(report: dict[str, Any], program_path: Path, best_map_tmp: Path) -> None:
    """Atomically archive any new best full-budget solution under results/evolve_best/."""
    archive_dir = ROOT_DIR / "results" / "evolve_best"
    archive_dir.mkdir(parents=True, exist_ok=True)
    meta_file = archive_dir / "best_report.json"

    prev_best = None
    if meta_file.exists():
        try:
            prev_best = json.loads(meta_file.read_text(encoding="utf-8")).get("best_collisions")
        except Exception:
            prev_best = None

    if prev_best is None or report["best_collisions"] < prev_best:
        meta_file.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        shutil.copy2(program_path, archive_dir / "best_algorithm.rs")
        if best_map_tmp.exists():
            shutil.copy2(best_map_tmp, archive_dir / "best_mapping.txt")


def _run_stage(
    program_path: str,
    time_budget: float,
    seeds: list[int],
    threads: int,
    archive_if_best: bool = False,
) -> Any:
    prog = Path(program_path).resolve()
    with tempfile.TemporaryDirectory(prefix="nile_oe_") as tmp_dir:
        best_map_tmp = Path(tmp_dir) / "best_mapping.txt"
        report = evaluate_algorithm(
            algorithm_rs=prog,
            time_budget=time_budget,
            seeds=seeds,
            threads=threads,
            data_dir=ROOT_DIR,
            save_best_mapping_to=best_map_tmp if archive_if_best else None,
        )

        if not report.get("valid"):
            stage = report.get("stage", "unknown")
            err = str(report.get("error", "Unknown error"))
            return _wrap_result(
                metrics={
                    "combined_score": 0.0,
                    "throughput_score": 0.0,
                    "valid": 0.0,
                },
                artifacts={
                    "status": f"FAILED ({stage})",
                    "error": err[:3000],
                    "suggestion": (
                        "Fix Rust compilation error (remember: pure std Rust 2021, zero external crates)."
                        if stage == "compile"
                        else "Ensure solver respects config.time_budget_secs with >=0.15s safety margin and outputs valid keys 0..26."
                    ),
                },
            )

        if archive_if_best:
            _maybe_archive_best(report, prog, best_map_tmp)

        mean_avoidable = float(report["mean_avoidable"])
        score = _collisions_to_score(mean_avoidable)
        moves_ps = float(report.get("mean_moves_per_sec", 0.0))
        best_diag = report["best_run_diagnostics"]
        stagnant = float(best_diag.get("telemetry", {}).get("stagnant_fraction", 0.0))

        metrics = {
            "combined_score": round(score, 6),
            "valid": 1.0,
            "mean_collisions": float(report["mean_collisions"]),
            "best_collisions": float(report["best_collisions"]),
            "mean_avoidable": mean_avoidable,
            "len2_avoidable": float(best_diag["len2_avoidable"]),
            "throughput_score": round(_throughput_feature(moves_ps), 4),
            "moves_per_sec": moves_ps,
            "stagnant_fraction": stagnant,
        }
        artifacts = {
            "diagnostics": format_human_summary(report),
            "compile_warnings": (report.get("compile_warnings") or "")[:800],
        }
        return _wrap_result(metrics=metrics, artifacts=artifacts)


def evaluate_stage1(program_path: str) -> Any:
    """Fast 2s compile + smoke/speed filter."""
    return _run_stage(
        program_path=program_path,
        time_budget=_env_float("NILE_STAGE1_BUDGET", 2.0),
        seeds=[42],
        threads=_env_int("NILE_THREADS", 1),
        archive_if_best=False,
    )


def evaluate_stage2(program_path: str) -> Any:
    """Mid-budget 12s multi-seed filter."""
    return _run_stage(
        program_path=program_path,
        time_budget=_env_float("NILE_STAGE2_BUDGET", 12.0),
        seeds=[101, 202],
        threads=_env_int("NILE_THREADS", 1),
        archive_if_best=False,
    )


def evaluate(program_path: str) -> Any:
    """Full 60s evaluation."""
    return _run_stage(
        program_path=program_path,
        time_budget=_env_float("NILE_FULL_BUDGET", 60.0),
        seeds=_env_seeds("NILE_FULL_SEEDS", [101, 202]),
        threads=_env_int("NILE_THREADS", 1),
        archive_if_best=True,
    )


if __name__ == "__main__":
    # Quick standalone smoke test: python3 evolve/openevolve_evaluator.py solver/src/algorithm.rs
    target = sys.argv[1] if len(sys.argv) > 1 else str(ROOT_DIR / "solver" / "src" / "algorithm.rs")
    res = evaluate_stage1(target)
    print(res)

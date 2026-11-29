#!/usr/bin/env python3
"""
Immutable reference evaluator, compiler wrapper, and diagnostic engine for Nile-Evolve.

DO NOT MODIFY THIS FILE DURING ALGORITHM EXPLORATION.
This script is the single source of truth for:
  1. Compiling candidate Rust `algorithm.rs` against immutable `main.rs` and `io.rs`.
  2. Running the solver under strict wall-clock budget and thread limits.
  3. Independently verifying mapping validity and recomputing exact collision counts.
  4. Producing structured diagnostics (throughput, convergence, collision hotspots)
     to guide LLM-based evolutionary search and autonomous research agents.
"""

from __future__ import annotations

import argparse
import csv
import json
import os
import shutil
import statistics
import subprocess
import sys
import tempfile
import time
from collections import Counter, defaultdict
from dataclasses import dataclass
from pathlib import Path
from typing import Any


ROOT_DIR = Path(__file__).resolve().parent.parent
SOLVER_SRC_DIR = ROOT_DIR / "solver" / "src"
RESULTS_DIR = ROOT_DIR / "results"
VALID_KEYS = set("abcdefghijklmnopqrstuvwxyz")


@dataclass(frozen=True)
class ProblemData:
    fixed: dict[str, str]
    dyn_list: list[str]
    dyn_set: frozenset[str]
    rows: list[tuple[str, str]]  # (char, root_seq)
    unavoidable_total: int
    unavoidable_len2: int
    unavoidable_len3: int
    dyn_degree: dict[str, int]


def load_problem_data(data_dir: Path = ROOT_DIR) -> ProblemData:
    fixed: dict[str, str] = {}
    with (data_dir / "固定字根.txt").open("r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            r, k = line.split("\t")
            if k not in VALID_KEYS:
                raise ValueError(f"Invalid fixed key {k!r} for {r!r}")
            fixed[r] = k

    dyn_list: list[str] = []
    with (data_dir / "动态字根.txt").open("r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            dyn_list.append(line)
    dyn_set = frozenset(dyn_list)
    if len(dyn_set) != len(dyn_list):
        raise ValueError("Duplicate entries in 动态字根.txt")

    rows: list[tuple[str, str]] = []
    raw_seq_counts: Counter[str] = Counter()
    dyn_degree: Counter[str] = Counter()
    with (data_dir / "拆分表.txt").open("r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            parts = line.split("\t")
            ch, seq = parts[0], parts[1]
            rows.append((ch, seq))
            raw_seq_counts[seq] += 1
            for r in set(seq):
                if r in dyn_set:
                    dyn_degree[r] += 1

    unavoidable_len2 = sum(c - 1 for s, c in raw_seq_counts.items() if len(s) == 2 and c > 1)
    unavoidable_len3 = sum(c - 1 for s, c in raw_seq_counts.items() if len(s) == 3 and c > 1)
    return ProblemData(
        fixed=fixed,
        dyn_list=dyn_list,
        dyn_set=dyn_set,
        rows=rows,
        unavoidable_total=unavoidable_len2 + unavoidable_len3,
        unavoidable_len2=unavoidable_len2,
        unavoidable_len3=unavoidable_len3,
        dyn_degree=dict(dyn_degree),
    )


def find_rustc() -> str:
    candidates = [
        shutil.which("rustc"),
        "/opt/homebrew/opt/rustup/bin/rustc",
        str(Path.home() / ".rustup" / "toolchains" / "stable-aarch64-apple-darwin" / "bin" / "rustc"),
        str(Path.home() / ".rustup" / "toolchains" / "stable-x86_64-apple-darwin" / "bin" / "rustc"),
        str(Path.home() / ".cargo" / "bin" / "rustc"),
    ]
    for cand in candidates:
        if cand and Path(cand).exists():
            try:
                res = subprocess.run(
                    [cand, "--version"],
                    capture_output=True,
                    text=True,
                    timeout=5,
                )
                if res.returncode == 0:
                    return cand
            except OSError:
                continue
    raise RuntimeError(
        "Could not find a working `rustc`. Ensure Rust toolchain is installed "
        "(e.g. /opt/homebrew/opt/rustup/bin/rustc)."
    )


def compile_candidate(
    algorithm_rs: Path,
    work_dir: Path,
    rustc_bin: str | None = None,
) -> tuple[bool, Path | None, float, str]:
    """
    Compiles candidate `algorithm.rs` paired with immutable `main.rs` and `io.rs`
    into a standalone optimized native binary inside `work_dir`.
    """
    rustc = rustc_bin or find_rustc()
    src_dir = work_dir / "src"
    src_dir.mkdir(parents=True, exist_ok=True)
    shutil.copy2(SOLVER_SRC_DIR / "main.rs", src_dir / "main.rs")
    shutil.copy2(SOLVER_SRC_DIR / "io.rs", src_dir / "io.rs")
    shutil.copy2(algorithm_rs, src_dir / "algorithm.rs")

    bin_path = work_dir / "nile_solver"
    cmd = [
        rustc,
        "--edition=2021",
        "-C",
        "opt-level=3",
        "-C",
        "target-cpu=native",
        "-C",
        "codegen-units=1",
        "-C",
        "panic=abort",
        str(src_dir / "main.rs"),
        "-o",
        str(bin_path),
    ]
    t0 = time.perf_counter()
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
    except subprocess.TimeoutExpired:
        return False, None, time.perf_counter() - t0, "Compilation timed out (>60s)."
    compile_secs = time.perf_counter() - t0

    if proc.returncode != 0:
        err_msg = (proc.stderr or proc.stdout).strip()
        return False, None, compile_secs, err_msg

    return True, bin_path, compile_secs, proc.stderr.strip()


def parse_and_validate_mapping(mapping_path: Path, data: ProblemData) -> tuple[bool, dict[str, str], str]:
    if not mapping_path.exists():
        return False, {}, f"Mapping file not found: {mapping_path}"

    dyn_map: dict[str, str] = {}
    with mapping_path.open("r", encoding="utf-8") as f:
        for lineno, raw_line in enumerate(f, start=1):
            line = raw_line.strip()
            if not line:
                continue
            parts = line.split("\t")
            if len(parts) != 2:
                return False, {}, f"Line {lineno}: expected '<root>\\t<key>', got {raw_line!r}"
            root, key = parts
            if root not in data.dyn_set:
                return False, {}, f"Line {lineno}: unknown or fixed root {root!r}"
            if root in dyn_map:
                return False, {}, f"Line {lineno}: duplicate dynamic root {root!r}"
            if key not in VALID_KEYS:
                return False, {}, f"Line {lineno}: invalid key {key!r} for root {root!r}"
            dyn_map[root] = key

    missing = data.dyn_set - set(dyn_map.keys())
    if missing:
        sample = sorted(missing)[:5]
        return False, {}, f"Missing {len(missing)} dynamic roots (e.g. {sample})"

    return True, dyn_map, ""


def score_and_diagnose(
    dyn_map: dict[str, str],
    data: ProblemData,
    meta: dict[str, Any] | None = None,
) -> dict[str, Any]:
    full_map = dict(data.fixed)
    full_map.update(dyn_map)

    buckets: dict[str, list[tuple[str, str]]] = defaultdict(list)
    for ch, seq in data.rows:
        code = "".join(full_map[r] for r in seq)
        buckets[code].append((ch, seq))

    total_chars = len(data.rows)
    unique_codes = len(buckets)
    total_collisions = total_chars - unique_codes
    len2_collisions = sum(len(v) - 1 for k, v in buckets.items() if len(k) == 2 and len(v) > 1)
    len3_collisions = sum(len(v) - 1 for k, v in buckets.items() if len(k) == 3 and len(v) > 1)
    avoidable_collisions = total_collisions - data.unavoidable_total

    # Bucket size histogram for colliding buckets
    bucket_hist: Counter[str] = Counter()
    for v in buckets.values():
        n = len(v)
        if n == 2:
            bucket_hist["2-way"] += 1
        elif n == 3:
            bucket_hist["3-way"] += 1
        elif n >= 4:
            bucket_hist["4+-way"] += 1

    # Analyze avoidable collisions per bucket & per dynamic root
    avoidable_buckets: list[dict[str, Any]] = []
    root_collision_hits: Counter[str] = Counter()

    for code, items in buckets.items():
        if len(items) <= 1:
            continue
        distinct_seqs = len({seq for _, seq in items})
        avoidable_in_bucket = distinct_seqs - 1
        if avoidable_in_bucket <= 0:
            continue
        avoidable_buckets.append(
            {
                "code": code,
                "count": len(items),
                "avoidable": avoidable_in_bucket,
                "examples": [f"{ch}({seq})" for ch, seq in items[:6]],
            }
        )
        # Credit dynamic roots that participate in distinct colliding sequences
        seq_groups: dict[str, list[str]] = defaultdict(list)
        for ch, seq in items:
            seq_groups[seq].append(ch)
        for seq in seq_groups:
            for r in set(seq):
                if r in data.dyn_set:
                    root_collision_hits[r] += avoidable_in_bucket

    avoidable_buckets.sort(key=lambda x: (-x["avoidable"], -x["count"], x["code"]))

    top_roots = [
        {
            "root": r,
            "key": dyn_map[r],
            "degree": data.dyn_degree[r],
            "avoidable_hits": hits,
        }
        for r, hits in root_collision_hits.most_common(12)
    ]

    # Key load stats
    key_dyn_counts = Counter(dyn_map.values())
    counts_all_26 = [key_dyn_counts.get(k, 0) for k in sorted(VALID_KEYS)]
    key_load = {
        "min_dyn_per_key": min(counts_all_26),
        "max_dyn_per_key": max(counts_all_26),
        "empty_keys": sum(1 for c in counts_all_26 if c == 0),
        "std_dyn_per_key": round(statistics.pstdev(counts_all_26), 2),
    }

    # Telemetry & convergence analysis
    telemetry: dict[str, Any] = {}
    if meta:
        elapsed = float(meta.get("elapsed_secs", 0.0))
        iters = int(meta.get("iterations", 0))
        moves = int(meta.get("moves_evaluated", 0))
        traj = meta.get("trajectory", [])
        last_improve_sec = 0.0
        if traj:
            best_seen = traj[0][1]
            last_improve_sec = traj[0][0]
            for t_sec, val in traj[1:]:
                if val < best_seen:
                    best_seen = val
                    last_improve_sec = t_sec
        telemetry = {
            "solve_elapsed_secs": round(elapsed, 4),
            "iterations": iters,
            "moves_evaluated": moves,
            "moves_per_sec": round(moves / elapsed, 1) if elapsed > 0 else 0.0,
            "last_improvement_secs": round(last_improve_sec, 3),
            "stagnant_fraction": round(max(0.0, elapsed - last_improve_sec) / elapsed, 3)
            if elapsed > 0
            else 0.0,
            "trajectory_sample": traj[:: max(1, len(traj) // 10)] + ([traj[-1]] if traj else []),
        }

    return {
        "total_collisions": total_collisions,
        "avoidable_collisions": avoidable_collisions,
        "unavoidable_lower_bound": data.unavoidable_total,
        "len2_collisions": len2_collisions,
        "len2_avoidable": len2_collisions - data.unavoidable_len2,
        "len3_collisions": len3_collisions,
        "len3_avoidable": len3_collisions - data.unavoidable_len3,
        "unique_codes": unique_codes,
        "total_chars": total_chars,
        "bucket_histogram": dict(bucket_hist),
        "key_load": key_load,
        "top_avoidable_buckets": avoidable_buckets[:10],
        "top_colliding_roots": top_roots,
        "telemetry": telemetry,
    }


def run_single_seed(
    bin_path: Path,
    data: ProblemData,
    data_dir: Path,
    time_budget: float,
    seed: int,
    threads: int,
    work_dir: Path,
) -> dict[str, Any]:
    out_mapping = work_dir / f"mapping_seed_{seed}.txt"
    out_meta = work_dir / f"meta_seed_{seed}.json"

    cmd = [
        str(bin_path),
        "--data-dir",
        str(data_dir),
        "--time-budget",
        f"{time_budget:.3f}",
        "--seed",
        str(seed),
        "--threads",
        str(threads),
        "--output",
        str(out_mapping),
        "--meta",
        str(out_meta),
    ]

    hard_timeout = time_budget + 3.0
    t0 = time.perf_counter()
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=hard_timeout)
    except subprocess.TimeoutExpired:
        return {
            "valid": False,
            "seed": seed,
            "error": f"Hard timeout exceeded ({hard_timeout:.1f}s for budget {time_budget:.1f}s).",
        }
    wall_secs = time.perf_counter() - t0

    if proc.returncode != 0:
        return {
            "valid": False,
            "seed": seed,
            "wall_secs": round(wall_secs, 4),
            "error": f"Solver exited with code {proc.returncode}: {(proc.stderr or proc.stdout).strip()}",
        }

    meta: dict[str, Any] = {}
    if out_meta.exists():
        try:
            meta = json.loads(out_meta.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            meta = {}

    # Strict budget enforcement
    solve_elapsed = float(meta.get("elapsed_secs", wall_secs))
    if solve_elapsed > time_budget + 0.5 or wall_secs > time_budget + 2.5:
        return {
            "valid": False,
            "seed": seed,
            "wall_secs": round(wall_secs, 4),
            "error": (
                f"Time budget violated: solve_elapsed={solve_elapsed:.3f}s, "
                f"wall={wall_secs:.3f}s > budget={time_budget:.3f}s."
            ),
        }

    ok, dyn_map, err = parse_and_validate_mapping(out_mapping, data)
    if not ok:
        return {"valid": False, "seed": seed, "wall_secs": round(wall_secs, 4), "error": err}

    diag = score_and_diagnose(dyn_map, data, meta)
    reported = meta.get("reported_collisions")
    if reported is not None and int(reported) != diag["total_collisions"]:
        return {
            "valid": False,
            "seed": seed,
            "error": (
                f"Internal discrepancy: solver reported {reported} collisions, "
                f"independent verifier computed {diag['total_collisions']}."
            ),
        }

    diag["valid"] = True
    diag["seed"] = seed
    diag["wall_secs"] = round(wall_secs, 4)
    diag["mapping_path"] = str(out_mapping)
    return diag


def evaluate_algorithm(
    algorithm_rs: Path,
    time_budget: float = 60.0,
    seeds: list[int] | None = None,
    threads: int = 1,
    data_dir: Path = ROOT_DIR,
    save_best_mapping_to: Path | None = None,
) -> dict[str, Any]:
    seeds = seeds or [42]
    data = load_problem_data(data_dir)

    with tempfile.TemporaryDirectory(prefix="nile_eval_") as tmp:
        work_dir = Path(tmp)
        ok, bin_path, compile_secs, compile_msg = compile_candidate(algorithm_rs, work_dir)
        if not ok or bin_path is None:
            return {
                "valid": False,
                "stage": "compile",
                "compile_secs": round(compile_secs, 3),
                "error": compile_msg,
            }

        runs: list[dict[str, Any]] = []
        for seed in seeds:
            run_res = run_single_seed(
                bin_path=bin_path,
                data=data,
                data_dir=data_dir,
                time_budget=time_budget,
                seed=seed,
                threads=threads,
                work_dir=work_dir,
            )
            runs.append(run_res)
            if not run_res.get("valid"):
                return {
                    "valid": False,
                    "stage": "run",
                    "compile_secs": round(compile_secs, 3),
                    "compile_warnings": compile_msg,
                    "error": run_res.get("error", "Unknown runtime failure"),
                    "runs": runs,
                }

        best_run = min(runs, key=lambda r: r["total_collisions"])
        if save_best_mapping_to is not None:
            save_best_mapping_to.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(best_run["mapping_path"], save_best_mapping_to)

        totals = [r["total_collisions"] for r in runs]
        avoidables = [r["avoidable_collisions"] for r in runs]
        moves_ps = [r["telemetry"].get("moves_per_sec", 0.0) for r in runs]

        # Strip ephemeral temp paths before returning
        for r in runs:
            r.pop("mapping_path", None)

        return {
            "valid": True,
            "algorithm_rs": str(algorithm_rs),
            "time_budget_secs": time_budget,
            "threads": threads,
            "seeds": seeds,
            "compile_secs": round(compile_secs, 3),
            "compile_warnings": compile_msg,
            "mean_collisions": round(statistics.mean(totals), 3),
            "best_collisions": min(totals),
            "worst_collisions": max(totals),
            "mean_avoidable": round(statistics.mean(avoidables), 3),
            "best_avoidable": min(avoidables),
            "unavoidable_lower_bound": data.unavoidable_total,
            "mean_moves_per_sec": round(statistics.mean(moves_ps), 1),
            "best_run_diagnostics": best_run,
            "runs": runs,
        }


def format_human_summary(report: dict[str, Any]) -> str:
    if not report.get("valid"):
        return (
            f"[INVALID - {report.get('stage', 'unknown')}]\n"
            f"Error: {report.get('error', 'Unknown error')}\n"
        )

    best = report["best_run_diagnostics"]
    tel = best.get("telemetry", {})
    lines = [
        f"=== Nile-Evolve Evaluation Summary ===",
        f"Budget: {report['time_budget_secs']}s | Threads: {report['threads']} | Seeds: {report['seeds']} | Compile: {report['compile_secs']}s",
        f"Collisions: mean={report['mean_collisions']} | best={report['best_collisions']} | worst={report['worst_collisions']} "
        f"(avoidable best={report['best_avoidable']}, lower_bound={report['unavoidable_lower_bound']})",
        f"Breakdown (best run): len2={best['len2_collisions']} (avoidable={best['len2_avoidable']}) | "
        f"len3={best['len3_collisions']} (avoidable={best['len3_avoidable']}) | buckets={best['bucket_histogram']}",
        f"Throughput: {tel.get('moves_per_sec', 0):,.0f} moves/s ({tel.get('moves_evaluated', 0):,} moves in {tel.get('solve_elapsed_secs', 0)}s) | "
        f"last_improve={tel.get('last_improvement_secs', 0)}s (stagnant={tel.get('stagnant_fraction', 0)*100:.1f}%)",
        f"Key load (a-z): min={best['key_load']['min_dyn_per_key']}, max={best['key_load']['max_dyn_per_key']}, "
        f"empty={best['key_load']['empty_keys']}, std={best['key_load']['std_dyn_per_key']}",
        f"Top avoidable collision buckets:",
    ]
    for b in best.get("top_avoidable_buckets", [])[:6]:
        lines.append(f"  code={b['code']} (n={b['count']}, avoidable={b['avoidable']}): {', '.join(b['examples'])}")
    lines.append("Top colliding dynamic roots:")
    root_str = ", ".join(
        f"{r['root']}@{r['key']}(deg={r['degree']},hits={r['avoidable_hits']})"
        for r in best.get("top_colliding_roots", [])[:8]
    )
    lines.append(f"  {root_str}")
    return "\n".join(lines)


def record_experiment(report: dict[str, Any], algorithm_rs: Path, note: str, best_mapping_tmp: Path | None) -> None:
    RESULTS_DIR.mkdir(parents=True, exist_ok=True)
    ledger_path = RESULTS_DIR / "experiments.tsv"
    header = [
        "timestamp",
        "valid",
        "budget_s",
        "threads",
        "seeds",
        "mean_collisions",
        "best_collisions",
        "best_avoidable",
        "moves_per_sec",
        "stagnant_frac",
        "note",
    ]
    write_header = not ledger_path.exists()
    with ledger_path.open("a", encoding="utf-8", newline="") as f:
        w = csv.writer(f, delimiter="\t")
        if write_header:
            w.writerow(header)
        if report.get("valid"):
            tel = report["best_run_diagnostics"].get("telemetry", {})
            w.writerow(
                [
                    time.strftime("%Y-%m-%d %H:%M:%S"),
                    "true",
                    report["time_budget_secs"],
                    report["threads"],
                    ",".join(str(s) for s in report["seeds"]),
                    report["mean_collisions"],
                    report["best_collisions"],
                    report["best_avoidable"],
                    report["mean_moves_per_sec"],
                    tel.get("stagnant_fraction", ""),
                    note,
                ]
            )
        else:
            w.writerow(
                [
                    time.strftime("%Y-%m-%d %H:%M:%S"),
                    "false",
                    "",
                    "",
                    "",
                    "",
                    "",
                    "",
                    "",
                    "",
                    f"{note} | ERR: {str(report.get('error', ''))[:120]}",
                ]
            )

    if not report.get("valid"):
        return

    best_report_path = RESULTS_DIR / "best_report.json"
    prev_best = None
    if best_report_path.exists():
        try:
            prev_best = json.loads(best_report_path.read_text(encoding="utf-8")).get("best_collisions")
        except Exception:
            prev_best = None

    if prev_best is None or report["best_collisions"] < prev_best:
        best_report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        shutil.copy2(algorithm_rs, RESULTS_DIR / "best_algorithm.rs")
        if best_mapping_tmp is not None and best_mapping_tmp.exists():
            shutil.copy2(best_mapping_tmp, RESULTS_DIR / "best_mapping.txt")


def main() -> int:
    parser = argparse.ArgumentParser(description="Nile-Evolve immutable evaluator & diagnostics harness")
    parser.add_argument(
        "--algorithm",
        type=Path,
        default=SOLVER_SRC_DIR / "algorithm.rs",
        help="Path to candidate algorithm.rs",
    )
    parser.add_argument("--time-budget", type=float, default=60.0, help="Time budget per run in seconds")
    parser.add_argument("--seeds", type=str, default="42", help="Comma-separated RNG seeds, e.g. 101,202,303")
    parser.add_argument("--threads", type=int, default=1, help="Threads passed to solver")
    parser.add_argument("--json-out", type=Path, default=None, help="Optional path to write full JSON report")
    parser.add_argument("--save-mapping", type=Path, default=None, help="Optional path to save best mapping")
    parser.add_argument("--record", type=str, default=None, help="Record run in results/experiments.tsv with note")
    parser.add_argument("--verify-only", type=Path, default=None, help="Verify an existing mapping file directly")
    args = parser.parse_args()

    if args.verify_only is not None:
        data = load_problem_data(ROOT_DIR)
        ok, dyn_map, err = parse_and_validate_mapping(args.verify_only, data)
        if not ok:
            print(f"INVALID MAPPING: {err}", file=sys.stderr)
            return 1
        diag = score_and_diagnose(dyn_map, data)
        print(json.dumps(diag, ensure_ascii=False, indent=2))
        return 0

    seeds = [int(s.strip()) for s in args.seeds.split(",") if s.strip()]
    with tempfile.TemporaryDirectory(prefix="nile_best_") as tmp_best:
        best_map_tmp = Path(tmp_best) / "best_mapping.txt"
        report = evaluate_algorithm(
            algorithm_rs=args.algorithm.resolve(),
            time_budget=args.time_budget,
            seeds=seeds,
            threads=args.threads,
            data_dir=ROOT_DIR,
            save_best_mapping_to=best_map_tmp,
        )

        if args.save_mapping is not None and report.get("valid") and best_map_tmp.exists():
            args.save_mapping.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(best_map_tmp, args.save_mapping)

        if args.record is not None:
            record_experiment(report, args.algorithm.resolve(), args.record, best_map_tmp)

        if args.json_out is not None:
            args.json_out.parent.mkdir(parents=True, exist_ok=True)
            args.json_out.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")

        print(format_human_summary(report))
        return 0 if report.get("valid") else 1


if __name__ == "__main__":
    raise SystemExit(main())

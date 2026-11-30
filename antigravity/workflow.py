#!/usr/bin/env python3
"""
libchai-evolve 的 Antigravity 原生 `run_workflow` 极薄桥接脚本。

本文件不包含任何重复的演化逻辑：问题加载、IslandDB、MAP-Elites、跨岛迁移、
提示词构造、级联评估与报告生成全部由 TypeScript 核心引擎 `src/cli.ts step` 完成。
这也是全仓库唯一保留的 Python 文件（仅因 Antigravity `run_workflow` 运行 Python 编排脚本）。

通过 `run_workflow` 启动示例：
  run_workflow(
      ScriptPath="/abs/path/to/antigravity/workflow.py",
      Description="libchai-evolve 多岛演化：你乐三码",
      Args={
          "problem": "nile-3code",
          "num_islands": 5,
          "generations": 4,
          "eval_full_budget": 60.0,
          "eval_seeds": "101,202",
          "model": "inherit",
          "run_name": "ag_run_01",
      },
  )
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

ROOT = Path(WORKSPACES[0]).resolve() if "WORKSPACES" in globals() and WORKSPACES else Path.cwd().resolve()
CLI_TS = ROOT / "src" / "cli.ts"
RAW_ARGS: dict[str, Any] = dict(args) if "args" in globals() and args else {}
MODEL: str = str(RAW_ARGS.get("model", "inherit"))


async def run_ts_step(*step_args: str) -> dict[str, Any]:
    """Invoke `node src/cli.ts step ...`, forward stderr logs to workflow log, parse JSON stdout."""
    proc = await asyncio.create_subprocess_exec(
        "node",
        str(CLI_TS),
        "step",
        *step_args,
        cwd=str(ROOT),
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    out_b, err_b = await proc.communicate()
    stderr_txt = err_b.decode("utf-8", errors="replace").strip()
    if stderr_txt:
        for line in stderr_txt.splitlines():
            log(line)
    stdout_txt = out_b.decode("utf-8", errors="replace").strip()
    if proc.returncode != 0:
        raise RuntimeError(f"TS step {step_args[0]!r} failed (rc={proc.returncode}): {stderr_txt or stdout_txt}")
    return json.loads(stdout_txt)


async def execute_planned_tasks(tasks: list[dict[str, Any]]) -> None:
    """Run all planned agent tasks concurrently using Antigravity `parallel` + `agent`, fault-tolerantly."""

    async def _run_one(t: dict[str, Any]) -> None:
        prompt_text = Path(t["promptPath"]).read_text(encoding="utf-8")
        result_file = Path(t["resultFile"])
        try:
            res = await agent(
                prompt=prompt_text,
                schema=t["schema"],
                role=t["role"],
                type_name="self",
                workspace="inherit",
                model=MODEL,
            )
            data = res if isinstance(res, dict) else {"raw": res}
            result_file.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        except Exception as exc:
            log(f"  [AGENT ERROR] {t['taskId']}: {exc}")
            result_file.write_text(json.dumps({"_error": str(exc)}, ensure_ascii=False, indent=2), encoding="utf-8")

    await parallel(tasks, _run_one)


# ---------------------------------------------------------------------------
# Phase 0: Initialize / Resume + Baseline Evaluation (via TypeScript engine)
# ---------------------------------------------------------------------------
phase("Phase 0: Baseline & Run Initialization")
init_args: list[str] = [
    "init",
    "--problem",
    str(RAW_ARGS.get("problem", "nile-3code")),
    "--agent",
    f"antigravity:{MODEL}",
]
if RAW_ARGS.get("run_name"):
    init_args.extend(["--run-name", str(RAW_ARGS["run_name"])])
if RAW_ARGS.get("resume_dir"):
    init_args.extend(["--resume", str(RAW_ARGS["resume_dir"])])
if RAW_ARGS.get("baseline"):
    init_args.extend(["--baseline", str(RAW_ARGS["baseline"])])
if RAW_ARGS.get("num_islands") is not None:
    init_args.extend(["--islands", str(RAW_ARGS["num_islands"])])
if RAW_ARGS.get("generations") is not None:
    init_args.extend(["--generations", str(RAW_ARGS["generations"])])
if RAW_ARGS.get("agent_self_test_budget") is not None:
    init_args.extend(["--self-test-budget", str(RAW_ARGS["agent_self_test_budget"])])
if RAW_ARGS.get("eval_stage1_budget") is not None:
    init_args.extend(["--stage1-budget", str(RAW_ARGS["eval_stage1_budget"])])
if RAW_ARGS.get("eval_full_budget") is not None:
    init_args.extend(["--full-budget", str(RAW_ARGS["eval_full_budget"])])
if RAW_ARGS.get("eval_seeds") is not None:
    seeds_val = RAW_ARGS["eval_seeds"]
    seeds_str = ",".join(str(s) for s in seeds_val) if isinstance(seeds_val, list) else str(seeds_val)
    init_args.extend(["--seeds", seeds_str])
if RAW_ARGS.get("max_eval_concurrency") is not None:
    init_args.extend(["--eval-concurrency", str(RAW_ARGS["max_eval_concurrency"])])
if RAW_ARGS.get("num_synthesis_variants") is not None:
    init_args.extend(["--synthesis-variants", str(RAW_ARGS["num_synthesis_variants"])])
if RAW_ARGS.get("include_synthesis_phase") is False:
    init_args.append("--no-synthesis")
if RAW_ARGS.get("record_to_ledger") is False:
    init_args.append("--no-ledger")
if RAW_ARGS.get("sync_best_to_target") is False:
    init_args.append("--no-sync")

init_info = await run_ts_step(*init_args)
RUN_DIR = init_info["runDir"]

# ---------------------------------------------------------------------------
# Phases 1..G: Multi-Island Parallel Evolution
# ---------------------------------------------------------------------------
last_summary: dict[str, Any] = {}
for gen in range(int(init_info["completedGenerations"]) + 1, int(init_info["totalGenerations"]) + 1):
    plan = await run_ts_step("plan-gen", "--run-dir", RUN_DIR, "--gen", str(gen))
    phase(plan["phaseLabel"])
    await execute_planned_tasks(plan["tasks"])
    last_summary = await run_ts_step("finish-gen", "--run-dir", RUN_DIR, "--gen", str(gen))

# ---------------------------------------------------------------------------
# Final Phase: Grand Synthesis (optional)
# ---------------------------------------------------------------------------
if init_info.get("includeSynthesisPhase") and not init_info.get("synthesisCompleted"):
    synth_plan = await run_ts_step("plan-synthesis", "--run-dir", RUN_DIR)
    if synth_plan.get("tasks"):
        phase(synth_plan["phaseLabel"])
        await execute_planned_tasks(synth_plan["tasks"])
        last_summary = await run_ts_step("finish-synthesis", "--run-dir", RUN_DIR)

print("\n================================================================")
print(f"Multi-Island Evolution Complete — Problem: {init_info['problemName']}")
print(f"Run Dir:   {RUN_DIR}")
print(f"Report:    {init_info['reportPath']}")
print(f"Baseline:  {init_info.get('baselineSummary', '')}")
if last_summary.get("championId"):
    print(f"Champion:  {last_summary['championId']} | {last_summary.get('championSummary', '')}")
if last_summary.get("bestCodePath"):
    print(f"Best Code: {last_summary['bestCodePath']}")
print("================================================================")

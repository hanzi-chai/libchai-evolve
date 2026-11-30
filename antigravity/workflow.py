#!/usr/bin/env python3
"""
libchai-evolve v3 的 Antigravity 原生 `run_workflow` 极薄桥接脚本。

本文件不包含任何演化策略逻辑：Scout 侦察、Bootstrap 冷启动、动态岛屿、MAP-Elites、
Meta-Director 元反思与自适应停滞/换血/收敛状态机、级联官方验证与报告生成
全部由 TypeScript 核心引擎 `src/cli.ts step` 驱动。

注意：优先使用 `Path.cwd().resolve()` 作为仓库根目录，以完整支持在独立 git worktree 中运行！
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

_CWD_ROOT = Path.cwd().resolve()
if (_CWD_ROOT / "src" / "cli.ts").exists():
    ROOT = _CWD_ROOT
elif "WORKSPACES" in globals() and WORKSPACES:
    ROOT = Path(WORKSPACES[0]).resolve()
else:
    ROOT = _CWD_ROOT

CLI_TS = ROOT / "src" / "cli.ts"
RAW_ARGS: dict[str, Any] = dict(args) if "args" in globals() and args else {}
MODEL: str = str(RAW_ARGS.get("model", "inherit"))
META_MODEL: str = str(RAW_ARGS.get("meta_model", MODEL))


async def run_ts_step(*step_args: str) -> dict[str, Any]:
    """调用 `node src/cli.ts step ...`，转发 stderr 日志并解析 stdout JSON。"""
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
        raise RuntimeError(
            f"TS step {step_args[0]!r} 失败 (rc={proc.returncode}): {stderr_txt or stdout_txt}"
        )
    return json.loads(stdout_txt)


async def execute_planned_tasks(tasks: list[dict[str, Any]], use_model: str = MODEL) -> None:
    """并发执行计划中的 Agent 任务，并将结构化输出写入各任务的 resultFile。"""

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
                model=use_model,
            )
            data = res if isinstance(res, dict) else {"raw": res}
            result_file.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        except Exception as exc:
            log(f"  [AGENT 错误] {t['taskId']}: {exc}")
            result_file.write_text(
                json.dumps({"_error": str(exc)}, ensure_ascii=False, indent=2),
                encoding="utf-8",
            )

    if len(tasks) == 1:
        await _run_one(tasks[0])
    elif len(tasks) > 1:
        await parallel(tasks, _run_one)


# ---------------------------------------------------------------------------
# 初始化 / 断点恢复
# ---------------------------------------------------------------------------
phase("初始化 Meta-Evolve 运行上下文")
init_args: list[str] = [
    "init",
    "--problem",
    str(RAW_ARGS.get("problem", "nile-3code")),
    "--agent",
    f"antigravity:{MODEL}",
    "--meta-agent",
    f"antigravity:{META_MODEL}",
]
if RAW_ARGS.get("mode"):
    init_args.extend(["--mode", str(RAW_ARGS["mode"])])
if RAW_ARGS.get("run_name"):
    init_args.extend(["--run-name", str(RAW_ARGS["run_name"])])
if RAW_ARGS.get("resume_dir"):
    init_args.extend(["--resume", str(RAW_ARGS["resume_dir"])])
if RAW_ARGS.get("baseline"):
    init_args.extend(["--baseline", str(RAW_ARGS["baseline"])])
if RAW_ARGS.get("zero_baseline") is True:
    init_args.append("--zero-baseline")
if RAW_ARGS.get("num_islands") is not None:
    init_args.extend(["--islands", str(RAW_ARGS["num_islands"])])
if RAW_ARGS.get("generations") is not None:
    init_args.extend(["--generations", str(RAW_ARGS["generations"])])
if RAW_ARGS.get("min_generations") is not None:
    init_args.extend(["--min-generations", str(RAW_ARGS["min_generations"])])
if RAW_ARGS.get("max_generations") is not None:
    init_args.extend(["--max-generations", str(RAW_ARGS["max_generations"])])
if RAW_ARGS.get("refresh_patience") is not None:
    init_args.extend(["--refresh-patience", str(RAW_ARGS["refresh_patience"])])
if RAW_ARGS.get("stop_patience") is not None:
    init_args.extend(["--stop-patience", str(RAW_ARGS["stop_patience"])])
if RAW_ARGS.get("max_refreshes") is not None:
    init_args.extend(["--max-refreshes", str(RAW_ARGS["max_refreshes"])])
if RAW_ARGS.get("improvement_epsilon") is not None:
    init_args.extend(["--epsilon", str(RAW_ARGS["improvement_epsilon"])])
if RAW_ARGS.get("migration_interval") is not None:
    init_args.extend(["--migration-interval", str(RAW_ARGS["migration_interval"])])
if RAW_ARGS.get("code_line_soft_limit") is not None:
    init_args.extend(["--line-soft-limit", str(RAW_ARGS["code_line_soft_limit"])])
if RAW_ARGS.get("code_line_hard_limit") is not None:
    init_args.extend(["--line-hard-limit", str(RAW_ARGS["code_line_hard_limit"])])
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
if RAW_ARGS.get("sync_best_to_target") is True:
    init_args.append("--sync-best")

init_info = await run_ts_step(*init_args)
RUN_DIR = init_info["runDir"]
log(f"工作目录 ROOT={ROOT} | 运行目录 RUN_DIR={RUN_DIR}")

# ---------------------------------------------------------------------------
# Phase 0A: Scout 自主问题侦察（若未完成）
# ---------------------------------------------------------------------------
if not init_info.get("scoutCompleted"):
    scout_plan = await run_ts_step("plan-scout", "--run-dir", RUN_DIR)
    if scout_plan.get("tasks"):
        phase(scout_plan["phaseLabel"])
        await execute_planned_tasks(scout_plan["tasks"], use_model=META_MODEL)
        await run_ts_step("finish-scout", "--run-dir", RUN_DIR)

# ---------------------------------------------------------------------------
# Phase 0B: Bootstrap 零基线冷启动 / 外部基线官方验证
# ---------------------------------------------------------------------------
baseline_summary = ""
if not init_info.get("bootstrapCompleted"):
    boot_plan = await run_ts_step("plan-bootstrap", "--run-dir", RUN_DIR)
    if boot_plan.get("tasks"):
        phase(boot_plan["phaseLabel"])
        await execute_planned_tasks(boot_plan["tasks"], use_model=MODEL)
    else:
        phase("Phase 0B: 外部参考基线官方验证")
    boot_res = await run_ts_step("finish-bootstrap", "--run-dir", RUN_DIR)
    baseline_summary = boot_res.get("baselineSummary", "")

# ---------------------------------------------------------------------------
# Phases 1..M: 动态多岛演化 + 每代 Meta-Director 元反思与自适应收敛
# ---------------------------------------------------------------------------
last_summary: dict[str, Any] = {}
stop_info: dict[str, Any] = {}
if not init_info.get("stoppedEarly"):
    cap = (
        int(init_info["generations"])
        if init_info.get("mode") == "fixed"
        else int(init_info["maxGenerations"])
    )
    for gen in range(int(init_info["completedGenerations"]) + 1, cap + 1):
        plan = await run_ts_step("plan-gen", "--run-dir", RUN_DIR, "--gen", str(gen))
        phase(plan["phaseLabel"])
        await execute_planned_tasks(plan["tasks"], use_model=MODEL)
        last_summary = await run_ts_step("finish-gen", "--run-dir", RUN_DIR, "--gen", str(gen))

        meta_plan = await run_ts_step("plan-meta", "--run-dir", RUN_DIR, "--gen", str(gen))
        phase(meta_plan["phaseLabel"])
        await execute_planned_tasks(meta_plan["tasks"], use_model=META_MODEL)
        stop_info = await run_ts_step("finish-meta", "--run-dir", RUN_DIR, "--gen", str(gen))
        if stop_info.get("shouldStop"):
            log(f"Meta-Director 决定结束多岛迭代：{stop_info.get('reason', '')}")
            break

# ---------------------------------------------------------------------------
# 最终阶段：跨岛正交融合与极简消融重铸
# ---------------------------------------------------------------------------
if init_info.get("includeSynthesisPhase") and not init_info.get("synthesisCompleted"):
    synth_plan = await run_ts_step("plan-synthesis", "--run-dir", RUN_DIR)
    if synth_plan.get("tasks"):
        phase(synth_plan["phaseLabel"])
        await execute_planned_tasks(synth_plan["tasks"], use_model=MODEL)
        last_summary = await run_ts_step("finish-synthesis", "--run-dir", RUN_DIR)

print("\n================================================================")
print(f"Meta-Evolve 自适应演化完成 — 问题: {init_info['problemName']}（mode={init_info.get('mode')}）")
print(f"运行目录:  {RUN_DIR}")
print(f"演化报告:  {init_info['reportPath']}")
if baseline_summary:
    print(f"初始基线:  {baseline_summary}")
if stop_info.get("reason"):
    print(f"停止依据:  {stop_info['reason']}")
if last_summary.get("championId"):
    print(f"全局冠军:  {last_summary['championId']} | {last_summary.get('championSummary', '')}")
if last_summary.get("bestCodePath"):
    print(f"冠军代码:  {last_summary['bestCodePath']}")
print("================================================================")

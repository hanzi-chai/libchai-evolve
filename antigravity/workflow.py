#!/usr/bin/env python3
"""
libchai-evolve v3 的 Antigravity 原生 `run_workflow` 极薄桥接脚本。

本文件不包含任何演化策略逻辑：Scout 侦察、Bootstrap 冷启动、动态岛屿、MAP-Elites、
Meta-Director 元反思与自适应停滞/换血/收敛状态机、实时倒计时（.clock/check_time.ts）、
双目标（algorithm / solution）后台多核解池守护与全核冲刺、级联官方验证与报告生成
全部由 TypeScript 核心引擎 `src/cli.ts step` 驱动。

注意：优先使用 `Path.cwd().resolve()` 作为仓库根目录，以完整支持在独立 git worktree 中运行！
"""

from __future__ import annotations

import asyncio
import json
import time
from collections.abc import Awaitable, Callable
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
TIMEOUT_SCALE: float = float(RAW_ARGS.get("timeout_scale", 1.0))


def _now_ms() -> float:
    return time.time() * 1000.0


def _fmt_secs(secs: float) -> str:
    s = max(0, round(secs))
    h, rem = divmod(s, 3600)
    m, r = divmod(rem, 60)
    if h > 0:
        return f"{h}h{m:02d}m{r:02d}s"
    if m > 0:
        return f"{m}m{r:02d}s"
    return f"{r}s"


async def run_ts_step(*step_args: str) -> dict[str, Any]:
    """调用 `bun src/cli.ts step ...`，转发 stderr 日志并解析 stdout JSON。"""
    proc = await asyncio.create_subprocess_exec(
        "bun",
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


def _has_valid_result_json(result_file: Path) -> bool:
    """检查 result_file 是否已包含有效业务 JSON（非纯 _error/_warning）。"""
    if not result_file.exists():
        return False
    try:
        raw = json.loads(result_file.read_text(encoding="utf-8"))
        return isinstance(raw, dict) and any(not k.startswith("_") for k in raw)
    except Exception:
        return False


def _save_error_preserving_valid(result_file: Path, err_msg: str) -> None:
    """超时或异常时保留 Agent 已落盘的有效业务 JSON，绝不覆盖损毁。"""
    existing: dict[str, Any] | None = None
    if result_file.exists():
        try:
            raw = json.loads(result_file.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                existing = raw
        except Exception:
            existing = None
    if existing and any(not k.startswith("_") for k in existing):
        existing["_warning"] = err_msg
        result_file.write_text(json.dumps(existing, ensure_ascii=False, indent=2), encoding="utf-8")
    else:
        result_file.write_text(
            json.dumps({"_error": err_msg}, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )


async def execute_planned_tasks(
    tasks: list[dict[str, Any]],
    use_model: str = MODEL,
    timeout_secs: float | None = None,
    on_task_done: Callable[[dict[str, Any]], Awaitable[None]] | None = None,
) -> None:
    """并发执行计划中的 Agent 任务，采用“软超时 + 收尾宽限轮次 + 检查点 JSON 兜底”保护。"""

    async def _run_one(t: dict[str, Any]) -> None:
        prompt_text = Path(t["promptPath"]).read_text(encoding="utf-8")
        result_file = Path(t["resultFile"])
        worker = agent(
            role=t["role"],
            type_name="self",
            workspace="inherit",
            model=use_model,
        )
        has_cap = timeout_secs is not None and timeout_secs > 0
        grace_secs = min(75.0, max(45.0, (timeout_secs or 0.0) * 0.12)) if has_cap and (timeout_secs or 0.0) >= 120 else 0.0
        work_secs = max(60.0, (timeout_secs or 0.0) - grace_secs) if has_cap else None

        try:
            if work_secs is not None:
                res = await asyncio.wait_for(worker(prompt_text, schema=t["schema"]), timeout=work_secs)
            else:
                res = await worker(prompt_text, schema=t["schema"])
            data = res if isinstance(res, dict) else {"raw": res}
            result_file.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        except TimeoutError:
            if _has_valid_result_json(result_file):
                log(f"  [软超时回收] {t['taskId']} 已提前落盘检查点 JSON，直接复用并结束")
            elif grace_secs > 0:
                log(
                    f"  [软超时收尾] {t['taskId']} 达到软上限（{_fmt_secs(work_secs or 0)}），发送宽限收尾指令（{_fmt_secs(grace_secs)}）..."
                )
                try:
                    wrap_res = await asyncio.wait_for(
                        worker(
                            "本阶段时间配额已到。请立即停止一切文件编辑、编译与测试命令，直接基于当前已落盘的成果调用 finish 提交最终结构化 JSON。",
                            schema=t["schema"],
                        ),
                        timeout=grace_secs,
                    )
                    data = wrap_res if isinstance(wrap_res, dict) else {"raw": wrap_res}
                    result_file.write_text(
                        json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8"
                    )
                except Exception as wrap_exc:
                    msg = (
                        f"Antigravity 任务 {t['taskId']} 达到阶段上限（{_fmt_secs(timeout_secs or 0)}）已截断收尾"
                        f"（宽限收尾未完成: {wrap_exc}）"
                    )
                    log(f"  [阶段超时] {msg}")
                    _save_error_preserving_valid(result_file, msg)
            else:
                msg = f"Antigravity 任务 {t['taskId']} 达到阶段上限（{_fmt_secs(timeout_secs or 0)}）已截断收尾"
                log(f"  [阶段超时] {msg}")
                _save_error_preserving_valid(result_file, msg)
        except Exception as exc:
            log(f"  [AGENT 错误] {t['taskId']}: {exc}")
            _save_error_preserving_valid(result_file, str(exc))
        finally:
            del worker

        if on_task_done is not None:
            try:
                await on_task_done(t)
            except Exception as cb_exc:
                log(f"  [回调警告] {t['taskId']}: {cb_exc}")

    if len(tasks) == 1:
        await _run_one(tasks[0])
    elif len(tasks) > 1:
        await parallel(tasks, _run_one)


def _map_island_mode_to_foundry_role(mode: str) -> str:
    if mode in ("breaker", "refine"):
        return mode
    if mode in ("explore", "refresh"):
        return "explore"
    return "general"


# ---------------------------------------------------------------------------
# 初始化 / 断点恢复
# ---------------------------------------------------------------------------
phase("初始化 Meta-Evolve 运行上下文")
init_args: list[str] = [
    "init",
    "--problem",
    str(RAW_ARGS.get("problem", "nile")),
    "--agent",
    f"antigravity:{MODEL}",
    "--meta-agent",
    f"antigravity:{META_MODEL}",
    "--timeout-scale",
    str(TIMEOUT_SCALE),
]
if RAW_ARGS.get("goal"):
    init_args.extend(["--goal", str(RAW_ARGS["goal"])])
if RAW_ARGS.get("wall_budget") is not None:
    init_args.extend(["--wall-budget", str(RAW_ARGS["wall_budget"])])
if RAW_ARGS.get("cores") is not None:
    init_args.extend(["--cores", str(RAW_ARGS["cores"])])
if RAW_ARGS.get("sprint_ratio") is not None:
    init_args.extend(["--sprint-ratio", str(RAW_ARGS["sprint_ratio"])])
if RAW_ARGS.get("pool_size") is not None:
    init_args.extend(["--pool-size", str(RAW_ARGS["pool_size"])])
if RAW_ARGS.get("import_runs"):
    imp_val = RAW_ARGS["import_runs"]
    imp_str = ",".join(str(x) for x in imp_val) if isinstance(imp_val, list) else str(imp_val)
    if imp_str.strip():
        init_args.extend(["--import-runs", imp_str])
if RAW_ARGS.get("allow_multithread") is True:
    init_args.append("--allow-multithread")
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
RUN_DIR: str = init_info["runDir"]
GOAL: str = str(init_info.get("goal", "algorithm"))
IS_SOLUTION: bool = GOAL == "solution"
CORES: int = int(init_info.get("cores", 4))
BG_CORES: int = int(init_info.get("bgCores", max(1, CORES - 1)))
EVAL_CORES: int = int(init_info.get("evalCores", 1))
DEADLINE_MS: float | None = (
    float(init_info["deadlineAtMs"]) if init_info.get("deadlineAtMs") is not None else None
)
SPRINT_RESERVE_SECS: int = int(init_info.get("sprintReserveSecs", 0)) if IS_SOLUTION else 0
EVO_CUTOFF_MS: float | None = (
    (DEADLINE_MS - SPRINT_RESERVE_SECS * 1000.0) if DEADLINE_MS is not None else None
)
SCHED: dict[str, int] = dict(init_info.get("schedule") or {})

log(
    f"工作目录 ROOT={ROOT} | 运行目录 RUN_DIR={RUN_DIR} | goal={GOAL} | "
    f"阶段上限: 0A={_fmt_secs(SCHED.get('scoutTimeoutSecs', 780))}, "
    f"0B={_fmt_secs(SCHED.get('bootstrapTimeoutSecs', 720))}, "
    f"单代={_fmt_secs(SCHED.get('islandTimeoutSecs', 900))}, "
    f"Meta={_fmt_secs(SCHED.get('metaTimeoutSecs', 480))}"
)


def remaining_wall_secs() -> float:
    if DEADLINE_MS is None:
        return float("inf")
    return max(0.0, (DEADLINE_MS - _now_ms()) / 1000.0)


def secs_before_evo_cutoff() -> float:
    if EVO_CUTOFF_MS is None:
        return float("inf")
    return max(0.0, (EVO_CUTOFF_MS - _now_ms()) / 1000.0)


def cap_stage_budget(default_secs: int, fraction_of_remaining: float = 1.0, reserve_margin: int = 0) -> int:
    rem = secs_before_evo_cutoff()
    if rem == float("inf"):
        return max(60, int(default_secs))
    avail = max(60, int(rem * fraction_of_remaining) - reserve_margin)
    return max(60, min(int(default_secs), avail))


# ---------------------------------------------------------------------------
# solution 模式：启动后台多核解池求解工厂守护进程（TS 单写者）
# ---------------------------------------------------------------------------
daemon_proc: asyncio.subprocess.Process | None = None
daemon_log_task: asyncio.Task[None] | None = None


async def _pump_daemon_stderr(proc: asyncio.subprocess.Process) -> None:
    assert proc.stderr is not None
    while True:
        raw = await proc.stderr.readline()
        if not raw:
            break
        line = raw.decode("utf-8", errors="replace").rstrip()
        if line:
            log(line)


if IS_SOLUTION:
    daemon_proc = await asyncio.create_subprocess_exec(
        "bun",
        str(CLI_TS),
        "step",
        "foundry-daemon",
        "--run-dir",
        RUN_DIR,
        "--timeout-scale",
        str(TIMEOUT_SCALE),
        cwd=str(ROOT),
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    daemon_log_task = asyncio.create_task(_pump_daemon_stderr(daemon_proc))
    await asyncio.sleep(1.0)


baseline_summary = ""
last_summary: dict[str, Any] = {}
stop_info: dict[str, Any] = {}
final_info: dict[str, Any] = {}

try:
    # -----------------------------------------------------------------------
    # Phase 0A: Scout 自主问题侦察（若未完成；带交付物门禁短重试）
    # -----------------------------------------------------------------------
    if not init_info.get("scoutCompleted") and secs_before_evo_cutoff() > 90:
        scout_retry_hint = ""
        ran_scout = False
        for attempt in range(1, 3):
            if secs_before_evo_cutoff() <= 90:
                break
            base_scout_cap = cap_stage_budget(
                SCHED.get("scoutTimeoutSecs", 720),
                fraction_of_remaining=0.45 if IS_SOLUTION else 1.0,
            )
            scout_cap = (
                base_scout_cap
                if attempt == 1
                else min(360, max(120, round(base_scout_cap * 0.55)))
            )
            scout_args = [
                "plan-scout",
                "--run-dir",
                RUN_DIR,
                "--stage-budget",
                str(scout_cap),
                "--timeout-scale",
                str(TIMEOUT_SCALE),
            ]
            if scout_retry_hint:
                scout_args.extend(["--retry-hint", scout_retry_hint])
            scout_plan = await run_ts_step(*scout_args)
            if not scout_plan.get("tasks"):
                break
            ran_scout = True
            suffix = "（交付物补齐重试）" if attempt > 1 else ""
            phase(f"{scout_plan['phaseLabel']}{suffix}（时间上限 {_fmt_secs(scout_cap)}）")
            await execute_planned_tasks(
                scout_plan["tasks"],
                use_model=META_MODEL,
                timeout_secs=float(scout_cap),
            )
            insights_ok = (Path(RUN_DIR) / "knowledge" / "insights.md").exists()
            scout_json_path = Path(RUN_DIR) / "scout" / "scout_result.json"
            islands_ok = False
            if scout_json_path.exists():
                try:
                    raw_sc = json.loads(scout_json_path.read_text(encoding="utf-8"))
                    islands_ok = isinstance(raw_sc.get("islands"), list) and len(raw_sc["islands"]) >= 2
                except Exception:
                    islands_ok = False
            if insights_ok and islands_ok:
                break
            missing = []
            if not insights_ok:
                missing.append(f"活体笔记 {Path(RUN_DIR) / 'knowledge' / 'insights.md'}")
            if not islands_ok:
                missing.append("有效 islands 列表（scout_result.json）")
            scout_retry_hint = "、".join(missing)
            if attempt < 2 and secs_before_evo_cutoff() > 240:
                log(f"[Phase 0A 门禁] 第 1 次侦察缺少 {scout_retry_hint}，自动发起短时补齐重试...")
        if ran_scout:
            await run_ts_step("finish-scout", "--run-dir", RUN_DIR)

    # -----------------------------------------------------------------------
    # Phase 0B: Bootstrap 零基线冷启动 / 外部基线官方验证（含最多 2 次自动重试）
    # -----------------------------------------------------------------------
    if not init_info.get("bootstrapCompleted"):
        retry_hint = ""
        for attempt in range(1, 3):
            if secs_before_evo_cutoff() <= 90:
                break
            boot_cap = cap_stage_budget(
                SCHED.get("bootstrapTimeoutSecs", 720),
                fraction_of_remaining=0.5 if IS_SOLUTION else 1.0,
            )
            boot_args = [
                "plan-bootstrap",
                "--run-dir",
                RUN_DIR,
                "--stage-budget",
                str(boot_cap),
                "--timeout-scale",
                str(TIMEOUT_SCALE),
            ]
            if attempt > 1:
                boot_args.append("--reset-bootstrap")
                if retry_hint:
                    boot_args.extend(["--retry-hint", retry_hint])
            boot_plan = await run_ts_step(*boot_args)
            if boot_plan.get("tasks"):
                suffix = f"（第 {attempt} 次重试）" if attempt > 1 else ""
                phase(f"{boot_plan['phaseLabel']}{suffix}（时间上限 {_fmt_secs(boot_cap)}）")
                await execute_planned_tasks(
                    boot_plan["tasks"],
                    use_model=MODEL,
                    timeout_secs=float(boot_cap),
                )
            else:
                phase("Phase 0B: 外部参考基线官方验证")
            fin_boot_args = ["finish-bootstrap", "--run-dir", RUN_DIR]
            if IS_SOLUTION:
                fin_boot_args.extend(["--seed-concurrency", str(min(2, EVAL_CORES))])
            boot_res = await run_ts_step(*fin_boot_args)
            baseline_summary = boot_res.get("baselineSummary", "")
            if boot_res.get("valid"):
                break
            retry_hint = str(boot_res.get("error") or "未产出合法基线文件")
            if attempt < 2 and secs_before_evo_cutoff() > 180:
                log(f"[Phase 0B 门禁] 第 {attempt} 次基线未通过（{retry_hint[:120]}），自动发起重试...")

    # -----------------------------------------------------------------------
    # Phases 1..M: 动态多岛演化 + 官方零过载验证 + 波次自适应全核收割 + Meta-Director
    # -----------------------------------------------------------------------
    min_synth_secs = max(300, int(SCHED.get("synthesisTimeoutSecs", 900) * 0.4))
    synth_reserve_secs = (
        int(SCHED.get("synthesisReserveSecs", max(min_synth_secs + 60, int(SCHED.get("synthesisTimeoutSecs", 900) * 0.65))))
        if init_info.get("includeSynthesisPhase")
        else 0
    )
    harvest_base_secs = int(SCHED.get("harvestBaseSecs", 120))
    harvest_max_secs = int(SCHED.get("harvestMaxSecs", 300))

    if not init_info.get("stoppedEarly"):
        cap = (
            int(init_info["generations"])
            if init_info.get("mode") == "fixed"
            else int(init_info["maxGenerations"])
        )
        min_gen_secs = max(360, int(SCHED.get("islandTimeoutSecs", 900) * 0.5))
        completed_gens = int(init_info["completedGenerations"])
        min_gens_before_synth_reserve = 3 if IS_SOLUTION else 2
        for gen in range(completed_gens + 1, cap + 1):
            if secs_before_evo_cutoff() < min_gen_secs:
                log(
                    f"[总控] 距演化截止/尾窗不足 {_fmt_secs(min_gen_secs)}（剩余 {_fmt_secs(remaining_wall_secs())}），跳过新代派发以避免碎片时间浪费。"
                )
                break
            if (
                synth_reserve_secs > 0
                and not init_info.get("synthesisCompleted")
                and completed_gens >= min_gens_before_synth_reserve
                and secs_before_evo_cutoff() < min_gen_secs + synth_reserve_secs
            ):
                log(
                    f"[总控] 距演化截止剩余 {_fmt_secs(secs_before_evo_cutoff())}，优先保留时间窗给跨岛终极融合后再进入全核终局收割。"
                )
                break

            island_cap = cap_stage_budget(
                SCHED.get("islandTimeoutSecs", 900),
                reserve_margin=45 if IS_SOLUTION else 0,
            )
            plan = await run_ts_step(
                "plan-gen",
                "--run-dir",
                RUN_DIR,
                "--gen",
                str(gen),
                "--stage-budget",
                str(island_cap),
                "--timeout-scale",
                str(TIMEOUT_SCALE),
            )
            best_hint = (
                f"，当前最优解={plan['bestObjective']}"
                if IS_SOLUTION and plan.get("bestObjective") is not None
                else ""
            )
            phase(f"{plan['phaseLabel']}（本代上限 {_fmt_secs(island_cap)}{best_hint}）")

            if IS_SOLUTION:
                await run_ts_step("foundry-control", "--run-dir", RUN_DIR, "--cores", str(BG_CORES))

            async def _on_island_done(task: dict[str, Any]) -> None:
                if not IS_SOLUTION or remaining_wall_secs() <= 30:
                    return
                cand_path = Path(task["candidatePath"])
                if not cand_path.exists():
                    return
                await run_ts_step(
                    "foundry-control",
                    "--run-dir",
                    RUN_DIR,
                    "--stream-id",
                    str(task.get("individualId") or task["taskId"]),
                    "--stream-name",
                    str(task.get("islandSlug") or task["taskId"]),
                    "--stream-code",
                    str(cand_path),
                    "--stream-role",
                    _map_island_mode_to_foundry_role(str(task.get("islandMode") or "explore")),
                )

            await execute_planned_tasks(
                plan["tasks"],
                use_model=MODEL,
                timeout_secs=float(island_cap),
                on_task_done=_on_island_done if IS_SOLUTION else None,
            )

            if remaining_wall_secs() <= 25:
                break

            # 验证期工厂软让核至 0（不强杀在途任务），由官方验证单一 Semaphore(CORES) 独占满载，杜绝 CPU 争抢失真
            if IS_SOLUTION:
                await run_ts_step("foundry-control", "--run-dir", RUN_DIR, "--cores", "0")
            fin_gen_args = ["finish-gen", "--run-dir", RUN_DIR, "--gen", str(gen)]
            last_summary = await run_ts_step(*fin_gen_args)
            completed_gens = max(completed_gens, gen)

            # 波次自适应全核收割：释放全部 CORES 核消化新代算法并同步清空 inbox，再交给 Meta-Director 反思
            if IS_SOLUTION:
                avail_harvest = int(secs_before_evo_cutoff() - 120)
                if avail_harvest >= 45:
                    h_cap = min(harvest_max_secs, avail_harvest)
                    h_base = min(harvest_base_secs, h_cap)
                    phase(f"第 {gen} 代波次全核收割（{CORES}/{CORES} 核 | {_fmt_secs(h_base)}..{_fmt_secs(h_cap)}）")
                    await run_ts_step(
                        "harvest",
                        "--run-dir",
                        RUN_DIR,
                        "--base-secs",
                        str(h_base),
                        "--max-secs",
                        str(h_cap),
                        "--bg-cores",
                        str(BG_CORES),
                    )
                else:
                    await run_ts_step("foundry-control", "--run-dir", RUN_DIR, "--cores", str(BG_CORES))

            if secs_before_evo_cutoff() < 150:
                break

            meta_floor_secs = min(SCHED.get("metaTimeoutSecs", 480), 240)
            can_still_run_next_gen = gen < cap and secs_before_evo_cutoff() >= min_gen_secs + synth_reserve_secs + meta_floor_secs
            if (
                synth_reserve_secs > 0
                and not init_info.get("synthesisCompleted")
                and completed_gens >= min_gens_before_synth_reserve
                and not can_still_run_next_gen
            ):
                log(
                    f"[总控] 第 {gen} 代结束后距尾窗剩余 {_fmt_secs(secs_before_evo_cutoff())}，已不足以开启第 {gen + 1} 代；跳过冗余 Meta-Director，优先把窗口留给跨岛终极融合。"
                )
                break

            meta_cap = cap_stage_budget(
                SCHED.get("metaTimeoutSecs", 480),
                reserve_margin=30 if IS_SOLUTION else 0,
            )
            meta_plan = await run_ts_step(
                "plan-meta",
                "--run-dir",
                RUN_DIR,
                "--gen",
                str(gen),
                "--stage-budget",
                str(meta_cap),
                "--timeout-scale",
                str(TIMEOUT_SCALE),
            )
            phase(f"{meta_plan['phaseLabel']}（上限 {_fmt_secs(meta_cap)}）")
            await execute_planned_tasks(
                meta_plan["tasks"],
                use_model=META_MODEL,
                timeout_secs=float(meta_cap),
            )
            stop_info = await run_ts_step("finish-meta", "--run-dir", RUN_DIR, "--gen", str(gen))
            if stop_info.get("shouldStop"):
                log(f"Meta-Director 决定结束多岛迭代：{stop_info.get('reason', '')}")
                break

    # -----------------------------------------------------------------------
    # 最终阶段：跨岛正交融合与极简消融重铸
    # -----------------------------------------------------------------------
    if (
        init_info.get("includeSynthesisPhase")
        and not init_info.get("synthesisCompleted")
        and secs_before_evo_cutoff() >= min_synth_secs
    ):
        synth_cap = cap_stage_budget(
            SCHED.get("synthesisTimeoutSecs", 900),
            reserve_margin=45 if IS_SOLUTION else 0,
        )
        synth_plan = await run_ts_step(
            "plan-synthesis",
            "--run-dir",
            RUN_DIR,
            "--stage-budget",
            str(synth_cap),
            "--timeout-scale",
            str(TIMEOUT_SCALE),
        )
        if synth_plan.get("tasks"):
            phase(f"{synth_plan['phaseLabel']}（上限 {_fmt_secs(synth_cap)}）")
            await execute_planned_tasks(
                synth_plan["tasks"],
                use_model=MODEL,
                timeout_secs=float(synth_cap),
            )
            if remaining_wall_secs() > 25:
                if IS_SOLUTION:
                    await run_ts_step("foundry-control", "--run-dir", RUN_DIR, "--cores", "0")
                fin_synth_args = ["finish-synthesis", "--run-dir", RUN_DIR]
                last_summary = await run_ts_step(*fin_synth_args)

    # -----------------------------------------------------------------------
    # solution 模式终极全核冲刺期 / algorithm 模式最终收尾
    # -----------------------------------------------------------------------
    if IS_SOLUTION and daemon_proc is not None:
        if remaining_wall_secs() > 10:
            phase(
                f"终极全核冲刺（释放全部 {CORES}/{CORES} 核 | 剩余 {_fmt_secs(remaining_wall_secs())}）"
            )
            await run_ts_step(
                "foundry-control",
                "--run-dir",
                RUN_DIR,
                "--cores",
                str(CORES),
                "--sprint",
                "--sync-db",
            )
        else:
            await run_ts_step("foundry-control", "--run-dir", RUN_DIR, "--stop")

        await daemon_proc.wait()
        if daemon_log_task is not None:
            await daemon_log_task
        daemon_proc = None
        daemon_log_task = None

    final_info = await run_ts_step("finalize", "--run-dir", RUN_DIR)
finally:
    if daemon_proc is not None:
        try:
            await run_ts_step("foundry-control", "--run-dir", RUN_DIR, "--stop")
            await asyncio.wait_for(daemon_proc.wait(), timeout=20.0)
        except Exception:
            try:
                daemon_proc.terminate()
                await asyncio.wait_for(daemon_proc.wait(), timeout=5.0)
            except Exception:
                daemon_proc.kill()
        if daemon_log_task is not None:
            daemon_log_task.cancel()

print("\n================================================================")
print(
    f"Meta-Evolve 自适应演化完成 — 问题: {init_info['problemName']}（goal={GOAL}, mode={init_info.get('mode')}）"
)
print(f"运行目录:  {RUN_DIR}")
print(f"演化报告:  {init_info['reportPath']}")
if baseline_summary:
    print(f"初始基线:  {baseline_summary}")
if stop_info.get("reason"):
    print(f"停止依据:  {stop_info['reason']}")
if final_info.get("bestPoolObjective") is not None:
    print(f"全局最优解: {final_info['bestPoolObjective']}")
    if final_info.get("championArtifactPath"):
        print(f"冠军解文件: {final_info['championArtifactPath']}")
champ_id = final_info.get("championId") or last_summary.get("championId")
champ_sum = final_info.get("championSummary") or last_summary.get("championSummary", "")
best_code = final_info.get("bestCodePath") or last_summary.get("bestCodePath")
if champ_id:
    print(f"算法冠军:  {champ_id} | {champ_sum}")
if best_code:
    print(f"冠军代码:  {best_code}")
print("================================================================")

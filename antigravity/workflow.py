"""Antigravity run_workflow 桥。TypeScript 管理整次运行，宿主只执行 Agent 调用。"""

import asyncio
import json
from pathlib import Path

root = Path.cwd().resolve()
for candidate in [root, *(Path(p).resolve() for p in globals().get("WORKSPACES", []))]:
    installed = candidate / "node_modules" / "libchai-evolve" / "src" / "cli.ts"
    source = candidate / "src" / "cli.ts"
    if installed.is_file() or source.is_file():
        root, entry = candidate, installed if installed.is_file() else source
        break
else:
    raise FileNotFoundError("工作区中找不到 libchai-evolve CLI")
options = dict(globals().get("args") or {})
default_model = options.pop("model", "inherit")
meta_model = options.pop("meta_model", default_model)
argv = ["bun", str(entry), "step", "run", "--agent", f"antigravity:{default_model}",
        "--meta-agent", f"antigravity:{meta_model}", "--problem", str(options.pop("problem", "nile"))]
names = {"num_islands": "islands", "resume_dir": "resume", "eval_seeds": "seeds",
         "improvement_epsilon": "epsilon", "code_line_soft_limit": "line-soft-limit",
         "code_line_hard_limit": "line-hard-limit", "agent_self_test_budget": "self-test-budget",
         "eval_full_budget": "full-budget", "max_eval_concurrency": "eval-concurrency",
         "num_synthesis_variants": "synthesis-variants"}
for key, value in options.items():
    if key in ("record_to_ledger", "include_synthesis_phase"):
        if value is False:
            argv.append("--no-ledger" if key == "record_to_ledger" else "--no-synthesis")
    elif value is not None and value is not False:
        argv.append("--" + names.get(key, key.replace("_", "-")))
        if value is not True:
            argv.append(",".join(map(str, value)) if isinstance(value, list) else str(value))

proc = await asyncio.create_subprocess_exec(*argv, cwd=root, stdin=asyncio.subprocess.PIPE,
                                           stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
                                           limit=1024 * 1024)
pending = {}


async def execute(event):
    try:
        model = event["agentName"].partition(":")[2] or default_model
        worker = agent(role=event["role"], type_name="self", workspace="inherit", model=model)
        prompt = Path(event["promptPath"]).read_text(encoding="utf-8")
        data = await worker(prompt, schema=event["schema"])
        if not isinstance(data, dict):
            raise ValueError("Agent 应返回符合 schema 的 JSON 对象")
        response = {"taskId": event["taskId"], "ok": True, "data": data}
    except Exception as exc:
        response = {"taskId": event["taskId"], "ok": False, "error": str(exc)}
    if proc.returncode is None and pending.get(event["taskId"]) is asyncio.current_task():
        proc.stdin.write((json.dumps(response, ensure_ascii=False) + "\n").encode())
        await proc.stdin.drain()
        if pending.get(event["taskId"]) is asyncio.current_task():
            pending.pop(event["taskId"])


async def forward_log():
    async for line in proc.stderr:
        log(line.decode(errors="replace").rstrip())


logs = asyncio.create_task(forward_log())
done = None
phase("限时演化求解")
try:
    async for line in proc.stdout:
        event = json.loads(line)
        if event["type"] == "task":
            task = asyncio.create_task(execute(event))
            pending[event["taskId"]] = task
        elif event["type"] == "cancel":
            task = pending.pop(event["taskId"], None)
            if task is not None:
                task.cancel()
        elif event["type"] == "done":
            done = event
        else:
            raise RuntimeError(f"未知引擎事件 {event['type']}")
    if await proc.wait() or done is None:
        raise RuntimeError("求解引擎提前退出，请检查运行日志")
    print(f"最优解 {done.get('bestObjective')}，报告 {done['reportPath']}")
finally:
    for task in pending.values():
        task.cancel()
    await asyncio.gather(*pending.values(), return_exceptions=True)
    if proc.returncode is None:
        proc.terminate()
        await proc.wait()
    await logs

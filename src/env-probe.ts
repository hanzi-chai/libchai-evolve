/**
 * 宿主机硬件与外部数学求解工具链自探测模块（EnvProbe）：
 * - 实测探测 CPU、RAM、GPU（实跑微型张量算子验真，不轻信驱动声明）、编译器、Python 虚拟环境及外部求解器；
 * - 零副作用、严格超时、缺项自动降级，绝不因缺少某外部工具而阻塞框架运行。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { EnvCapabilities, GpuCapability, PythonCapability, ToolCapability } from "./types.ts";
import { runProcessGroup } from "./utils.ts";

const SOLVER_BINARIES = ["highs", "scip", "z3", "clingo", "cadical", "kissat", "glpsol", "cbc", "gurobi_cl"];
const PYTHON_PACKAGES = [
  "gurobipy",
  "ortools",
  "pysat",
  "highspy",
  "pyscipopt",
  "cvxpy",
  "clarabel",
  "scs",
  "z3",
  "clingo",
  "mlx",
  "torch",
  "rustworkx",
  "igraph",
  "scipy",
  "numpy",
];

function findExecutable(name: string, extraCandidates: string[] = []): string | null {
  const fromPath = Bun.which(name);
  if (fromPath) return fromPath;
  for (const cand of extraCandidates) {
    if (cand && fs.existsSync(cand)) return cand;
  }
  return null;
}

async function probeCliTool(name: string, versionFlag = "--version", extra: string[] = []): Promise<ToolCapability> {
  const bin = findExecutable(name, extra);
  if (!bin) return { available: false };
  const res = await runProcessGroup({
    cmd: [bin, versionFlag],
    cwd: process.cwd(),
    timeoutSecs: 5,
    maxCaptureBytes: 4096,
  });
  if (res.timedOut) return { available: false };
  const firstLine = (res.stdout || res.stderr).trim().split(/\r?\n/)[0]?.slice(0, 120);
  // 某些求解器用 --version 返回非 0 退出码但正常打印版本，只要能启动且有输出即视为可用
  if (res.code === 0 || (firstLine && firstLine.length > 0 && res.code !== null)) {
    return { available: true, path: bin, version: firstLine };
  }
  return { available: false };
}

function resolvePythonExecutable(repoRoot: string, explicitPython?: string): { path: string; isVenv: boolean } | null {
  const candidates: Array<{ p: string; isVenv: boolean }> = [];
  if (explicitPython) candidates.push({ p: explicitPython, isVenv: true });
  if (process.env.LIBCHAI_PYTHON) candidates.push({ p: process.env.LIBCHAI_PYTHON, isVenv: true });

  const venvRel =
    process.platform === "win32"
      ? [".venv/Scripts/python.exe", "venv/Scripts/python.exe"]
      : [".venv/bin/python", "venv/bin/python"];
  for (const rel of venvRel) {
    candidates.push({ p: path.join(repoRoot, rel), isVenv: true });
    candidates.push({ p: path.join(process.cwd(), rel), isVenv: true });
  }

  for (const c of candidates) {
    if (fs.existsSync(c.p)) return { path: path.resolve(c.p), isVenv: c.isVenv };
  }

  const sysPy = findExecutable("python3") ?? findExecutable("python");
  if (sysPy) return { path: sysPy, isVenv: false };
  return null;
}

async function probePythonAndGpu(
  repoRoot: string,
  explicitPython?: string,
): Promise<{ python: PythonCapability; gpu: GpuCapability }> {
  const emptyPkgs: Record<string, boolean> = Object.fromEntries(PYTHON_PACKAGES.map((p) => [p, false]));
  const pyInfo = resolvePythonExecutable(repoRoot, explicitPython);
  if (!pyInfo) {
    return {
      python: { available: false, isVenv: false, packages: emptyPkgs },
      gpu: { available: false, backend: "none", slots: 0, detail: "未找到 Python 运行时" },
    };
  }

  // 在单次受控子进程中同时探测版本、各科学计算/求解器包、商业许可无限制验真及微型 GPU 算子验真
  const probeScript = `
import importlib.util, json, sys
pkgs = ${JSON.stringify(PYTHON_PACKAGES)}
found = {p: (importlib.util.find_spec(p) is not None) for p in pkgs}
licenses = {}
if found.get("gurobipy"):
    try:
        import gurobipy as gp
        with gp.Env(empty=True) as env:
            env.setParam("OutputFlag", 0)
            env.start()
            with gp.Model(env=env) as m:
                # 用 2500 个变量验真（超过免费受限许可 2000 变量上限）以区分无限制学术/商业许可与受限版
                xs = m.addVars(2500, lb=0.0, ub=1.0)
                m.setObjective(gp.quicksum(xs[i] for i in range(2500)), gp.GRB.MINIMIZE)
                m.optimize()
                ver = ".".join(str(v) for v in gp.gurobi.version())
                if m.Status == gp.GRB.OPTIMAL:
                    licenses["gurobipy"] = f"unrestricted (v{ver})"
                else:
                    licenses["gurobipy"] = f"status={m.Status} (v{ver})"
    except Exception as e:
        msg = str(e)
        if "size-limited" in msg.lower() or "too large" in msg.lower():
            licenses["gurobipy"] = "size-limited (<=2000 vars)"
        else:
            licenses["gurobipy"] = f"unavailable ({type(e).__name__}: {msg[:100]})"
            found["gurobipy"] = False
gpu = {"available": False, "backend": "none", "slots": 0, "detail": "无可用 GPU 后端"}
if found.get("mlx"):
    try:
        import mlx.core as mx
        dev = str(mx.default_device())
        val = float((mx.ones((2, 2)) @ mx.ones((2, 2))).sum().item())
        if "gpu" in dev.lower() and abs(val - 8.0) < 1e-4:
            gpu = {"available": True, "backend": "metal", "slots": 1, "provider": "mlx", "detail": dev}
    except Exception as e:
        gpu["detail"] = f"mlx不可用: {type(e).__name__}: {e}"
if not gpu["available"] and found.get("torch"):
    try:
        import torch
        if torch.cuda.is_available():
            cnt = int(torch.cuda.device_count())
            t = (torch.ones((2, 2), device="cuda") @ torch.ones((2, 2), device="cuda")).sum().item()
            if abs(t - 8.0) < 1e-4 and cnt > 0:
                gpu = {"available": True, "backend": "cuda", "slots": cnt, "provider": "torch", "detail": torch.cuda.get_device_name(0)}
        elif hasattr(torch.backends, "mps") and torch.backends.mps.is_available():
            t = (torch.ones((2, 2), device="mps") @ torch.ones((2, 2), device="mps")).sum().item()
            if abs(t - 8.0) < 1e-4:
                gpu = {"available": True, "backend": "metal", "slots": 1, "provider": "torch-mps", "detail": "Apple MPS"}
    except Exception as e:
        gpu["detail"] = f"torch GPU 不可用: {type(e).__name__}: {e}"
print(json.dumps({"version": sys.version.split()[0], "packages": found, "licenses": licenses, "gpu": gpu}))
`;

  const res = await runProcessGroup({
    cmd: [pyInfo.path, "-c", probeScript],
    cwd: repoRoot,
    timeoutSecs: 20,
    capThreads: 1,
  });

  if (res.code === 0 && !res.timedOut) {
    const lines = res.stdout.trim().split(/\r?\n/);
    const last = lines[lines.length - 1] ?? "";
    try {
      const parsed = JSON.parse(last) as {
        version: string;
        packages: Record<string, boolean>;
        licenses?: Record<string, string>;
        gpu: GpuCapability;
      };
      return {
        python: {
          available: true,
          executable: pyInfo.path,
          version: parsed.version,
          isVenv: pyInfo.isVenv,
          packages: parsed.packages,
          licenses: parsed.licenses,
        },
        gpu: parsed.gpu,
      };
    } catch {
      // 解析失败时安全降级
    }
  }

  return {
    python: { available: true, executable: pyInfo.path, isVenv: pyInfo.isVenv, packages: emptyPkgs },
    gpu: { available: false, backend: "none", slots: 0, detail: "GPU 探测未通过" },
  };
}

/** 自动探测当前宿主机硬件与全部可用外部编译/求解工具链 */
export async function probeEnvironment(opts: {
  repoRoot: string;
  explicitPython?: string;
}): Promise<EnvCapabilities> {
  const home = os.homedir();
  const rustExtra = [
    path.join(home, ".cargo/bin/rustc"),
    "/opt/homebrew/opt/rustup/bin/rustc",
  ];
  const cargoExtra = [
    path.join(home, ".cargo/bin/cargo"),
    "/opt/homebrew/opt/rustup/bin/cargo",
  ];

  const [rustc, cargo, clangpp, gpp, pyAndGpu, ...solverResults] = await Promise.all([
    probeCliTool("rustc", "--version", rustExtra),
    probeCliTool("cargo", "--version", cargoExtra),
    probeCliTool("clang++", "--version"),
    probeCliTool("g++", "--version"),
    probePythonAndGpu(opts.repoRoot, opts.explicitPython),
    ...SOLVER_BINARIES.map((s) => probeCliTool(s, "--version")),
  ]);

  const solvers: Record<string, ToolCapability> = {};
  for (let i = 0; i < SOLVER_BINARIES.length; i++) {
    solvers[SOLVER_BINARIES[i]!] = solverResults[i]!;
  }

  const cpus = os.cpus();
  return {
    probedAt: new Date().toISOString(),
    platform: `${os.platform()} ${os.release()}`,
    arch: os.arch(),
    cpuModel: cpus[0]?.model?.trim() || "unknown",
    cpuCores: Math.max(1, cpus.length),
    totalMemoryMB: Math.round(os.totalmem() / (1024 * 1024)),
    freeMemoryMB: Math.round(os.freemem() / (1024 * 1024)),
    gpu: pyAndGpu.gpu,
    compilers: {
      rustc,
      cargo,
      "clang++": clangpp,
      "g++": gpp,
    },
    python: pyAndGpu.python,
    solvers,
  };
}

/** 格式化为人类与 Agent 均可快速阅读的简明中文摘要 */
export function summarizeCapabilities(env: EnvCapabilities): string {
  const compilers = Object.entries(env.compilers)
    .filter(([, v]) => v.available)
    .map(([k]) => k);
  const pyPkgs = Object.entries(env.python.packages)
    .filter(([, ok]) => ok)
    .map(([k]) => k);
  const extSolvers = Object.entries(env.solvers)
    .filter(([, v]) => v.available)
    .map(([k]) => k);

  const licSummary = Object.entries(env.python.licenses ?? {})
    .map(([k, v]) => `${k}: ${v}`)
    .join(" | ");

  const lines = [
    `- CPU：${env.cpuModel}（${env.cpuCores} 核，${env.arch}）| 内存：${env.totalMemoryMB} MB`,
    `- GPU：${env.gpu.available ? `可用（${env.gpu.backend} / ${env.gpu.provider}，${env.gpu.slots} 槽位，${env.gpu.detail ?? ""}）` : `不可用（${env.gpu.detail ?? "无"}）`}`,
    `- 本地编译器：${compilers.length > 0 ? compilers.join(", ") : "无"}`,
    `- Python：${env.python.available ? `${env.python.executable}（v${env.python.version ?? "?"}，${env.python.isVenv ? "venv" : "系统"}）` : "无"}`,
    `- 已安装 Python 求解/张量库：${pyPkgs.length > 0 ? pyPkgs.join(", ") : "无"}`,
    ...(licSummary ? [`- 商业/学术求解器许可实测：${licSummary}`] : []),
    `- 独立外部求解器二进制：${extSolvers.length > 0 ? extSolvers.join(", ") : "无"}`,
  ];
  return lines.join("\n");
}

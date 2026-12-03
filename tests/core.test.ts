/**
 * libchai-evolve v4 核心不变式单元测试：
 * 1. 目标仿射不变性（整数极小化 vs 极小浮点平移缩放 vs 负值极大化镜像严格一致）
 * 2. 格式无关通用结构距离（TSV / 多行 JSON / 单行紧凑 JSON NCD 回退）
 * 3. 多维资源向量装箱零过载与弹性核数分配
 * 4. BasinGraph 自适应宏观阈值、Frontier 待抛光、证书剪枝与未枯竭鲜度 Φ 闭环
 * 5. PGID 进程组硬超时强杀零孤儿进程验证
 * 6. ComputeFabric 端到端异构算子调度与流水线联合归因（基于合成浮点最大化问题）
 */

import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BasinGraph } from "../src/basin-graph.ts";
import { allocateResourcesForOperator, ComputeFabric, scoreOperatorBandit } from "../src/compute-fabric.ts";
import { validateAndRegisterOperator } from "../src/operator.ts";
import { genericStructuralDistance, loadProblem } from "../src/problem.ts";
import type { EnvCapabilities, LoadedProblem, RegisteredOperator } from "../src/types.ts";
import {
  affineInvariantGain,
  affineInvariantQuality,
  isStrictlyBetter,
  runProcessGroup,
} from "../src/utils.ts";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `libchai-v4-${prefix}-`));
}

/** 构造合成浮点最大化问题（彻底与 nile 整数选重无关，验证框架零个案偏置） */
function makeSyntheticFloatMaxProblem(baseDir: string): LoadedProblem {
  const dataDir = path.join(baseDir, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  return {
    name: "synth_float_max",
    title: "合成浮点最大化测试问题",
    problemDir: baseDir,
    problemMdPath: path.join(baseDir, "PROBLEM.md"),
    problemMd: "# 合成浮点最大化测试问题\n",
    scorerPath: path.join(baseDir, "score.ts"),
    dataDir,
    objective: { name: "weighted_utility", direction: "maximize", epsilon: 1e-9 },
    scorer: {
      evaluateSolution: (solPath) => {
        const parsed = JSON.parse(fs.readFileSync(solPath, "utf-8")) as { val: number };
        return { valid: Number.isFinite(parsed.val), objective: parsed.val };
      },
    },
    data: undefined,
    measuredEvalSecs: 0.01,
    async evaluate(solPath: string) {
      const parsed = JSON.parse(fs.readFileSync(solPath, "utf-8")) as { val: number };
      return { valid: true, objective: parsed.val, evalSecs: 0.005 };
    },
    async distance(a: string, b: string) {
      return genericStructuralDistance(a, b);
    },
  };
}

describe("1. 目标仿射不变性与方向无关性", () => {
  test("J -> a*J + b (a>0) 与 minimize/maximize 镜像下进展与质量分完全一致", () => {
    const minSpec = { direction: "minimize" as const, epsilon: 0 };
    const maxSpec = { direction: "maximize" as const, epsilon: 0 };

    // 原始整数极小化：100 -> 75 -> 72
    const g1 = affineInvariantGain(72, 75, 100, minSpec);
    const q1 = affineInvariantQuality(75, 72, 100, "minimize");

    // 极小浮点仿射变换：J' = 1e-5 * J + 999.0
    const f = (x: number) => 1e-5 * x + 999.0;
    const g2 = affineInvariantGain(f(72), f(75), f(100), minSpec);
    const q2 = affineInvariantQuality(f(75), f(72), f(100), "minimize");

    // 负值极大化镜像变换：J'' = -2.5 * J + 10.0
    const m = (x: number) => -2.5 * x + 10.0;
    const g3 = affineInvariantGain(m(72), m(75), m(100), maxSpec);
    const q3 = affineInvariantQuality(m(75), m(72), m(100), "maximize");

    expect(g1).toBeGreaterThan(0);
    // 999 + 7.2e-4 在 IEEE-754 float64 下存在 ~1e-10 舍入误差，1e-9 内严格等价
    expect(Math.abs(g1 - g2)).toBeLessThan(1e-9);
    expect(Math.abs(g1 - g3)).toBeLessThan(1e-9);
    expect(Math.abs(q1 - q2)).toBeLessThan(1e-9);
    expect(Math.abs(q1 - q3)).toBeLessThan(1e-9);
  });

  test("浮点 epsilon 容差防止舍入噪音被误判为严格改进", () => {
    const spec = { direction: "minimize" as const, epsilon: 1e-6 };
    expect(isStrictlyBetter(0.004123, 0.0041234, spec)).toBe(false);
    expect(isStrictlyBetter(0.004121, 0.0041234, spec)).toBe(true);
  });
});

describe("2. 格式无关通用结构距离", () => {
  test("兼容多行 TSV、多行 JSON 与单行紧凑 JSON（NCD 回退）", () => {
    const tmp = makeTempDir("dist");
    const tsv1 = path.join(tmp, "a.tsv");
    const tsv2 = path.join(tmp, "b.tsv");
    fs.writeFileSync(tsv1, "r1\ta\nr2\tb\nr3\tc\nr4\td\n");
    fs.writeFileSync(tsv2, "r1\ta\nr2\tb\nr3\tx\nr4\ty\n");
    expect(genericStructuralDistance(tsv1, tsv1)).toBe(0);
    expect(genericStructuralDistance(tsv1, tsv2)).toBeCloseTo(0.5, 5);

    // 单行紧凑 JSON（无法按行拆分 -> 自动走 NCD 压缩距离）
    const j1 = path.join(tmp, "j1.json");
    const j2 = path.join(tmp, "j2.json");
    const j3 = path.join(tmp, "j3.json");
    fs.writeFileSync(j1, JSON.stringify({ weights: [1, 2, 3, 4, 5, 6, 7, 8], rule: "alpha-beta-gamma" }));
    fs.writeFileSync(j2, JSON.stringify({ weights: [1, 2, 3, 4, 5, 6, 7, 9], rule: "alpha-beta-gamma" }));
    fs.writeFileSync(j3, JSON.stringify({ weights: [99, 88, 77, 66, 55, 44, 33, 22], rule: "zzz-yyy-xxx" }));
    expect(genericStructuralDistance(j1, j1)).toBe(0);
    const dClose = genericStructuralDistance(j1, j2);
    const dFar = genericStructuralDistance(j1, j3);
    expect(dClose).toBeGreaterThan(0);
    expect(dFar).toBeGreaterThan(dClose);
  });
});

describe("3. 多维资源向量装箱零过载", () => {
  const makeOp = (id: string, minCores: number, maxCores: number, gpuSlots: number, memoryMB = 512): RegisteredOperator => ({
    manifest: {
      id,
      name: id,
      role: "generator",
      runtime: "binary",
      entryCmd: ["./run"],
      resources: { minCores, maxCores, gpuSlots, memoryMB },
    },
    dir: "/tmp",
    sourceHash: "h",
    registeredAtMs: 0,
    built: true,
    retired: false,
    baseBudgetSecs: 5,
    budgetLevel: 0,
    levelStats: {},
    runs: 0,
    validRuns: 0,
    improvements: 0,
    records: 0,
    newMacroBasins: 0,
    downstreamRecords: 0,
    downstreamMacroBasins: 0,
    downstreamImprovements: 0,
    certificatesIssued: 0,
    totalCpuSecs: 0,
    totalGpuSecs: 0,
    discountedReward: 0,
    discountedCost: 0,
    bestObjective: null,
    lastDispatchedSeq: 0,
  });

  test("GPU 任务紧凑占伴随 CPU，CPU 多核任务在无同伴时弹性吃满且永不越界", () => {
    const avail = { cpuCores: 12, gpuSlots: 1, memoryMB: 16000 };
    const gpuOp = makeOp("gpu_gen", 1, 4, 1, 2048);
    const allocGpu = allocateResourcesForOperator(gpuOp, avail, 1);
    expect(allocGpu).not.toBeNull();
    expect(allocGpu!.gpuSlots).toBe(1);
    expect(allocGpu!.cpuCores).toBeLessThanOrEqual(2);

    const remAfterGpu = {
      cpuCores: avail.cpuCores - allocGpu!.cpuCores,
      gpuSlots: avail.gpuSlots - allocGpu!.gpuSlots,
      memoryMB: avail.memoryMB - allocGpu!.memoryMB,
    };
    // 第二个 GPU 任务被严格拦截（零 GPU 过载）
    expect(allocateResourcesForOperator(gpuOp, remAfterGpu, 1)).toBeNull();

    // CPU 多核任务：2 个同伴时平分剩余 10 核 -> 5 核；1 个同伴时弹性吃到 maxCores=8
    const cpuOp = makeOp("cpu_pa", 2, 8, 0, 1024);
    const allocTwoPeers = allocateResourcesForOperator(cpuOp, remAfterGpu, 2);
    expect(allocTwoPeers!.cpuCores).toBe(5);
    const allocSolo = allocateResourcesForOperator(cpuOp, remAfterGpu, 1);
    expect(allocSolo!.cpuCores).toBe(8);

    // UCB 打分随回报率排序正确
    cpuOp.runs = 5;
    cpuOp.discountedReward = 2.0;
    cpuOp.discountedCost = 100;
    gpuOp.runs = 5;
    gpuOp.discountedReward = 0.2;
    gpuOp.discountedCost = 100;
    expect(scoreOperatorBandit(cpuOp, 0.01, 10)).toBeGreaterThan(scoreOperatorBandit(gpuOp, 0.01, 10));
  });
});

describe("4. BasinGraph 证书枯竭与未枯竭鲜度 Φ 闭环", () => {
  test("proven_infeasible 证书将 Φ 压至 0；盆地刷新至新解 ID 后自动解锁", async () => {
    const tmp = makeTempDir("basin");
    const prob = makeSyntheticFloatMaxProblem(tmp);
    const graph = new BasinGraph({ problem: prob, dir: path.join(tmp, "basins"), maxMacroBasins: 4 });

    const writeSol = (name: string, payload: Record<string, unknown>) => {
      const p = path.join(tmp, name);
      fs.writeFileSync(p, JSON.stringify(payload, null, 2));
      return p;
    };

    const s1 = writeSol("s1.json", { val: 0.75, a: 1, b: 2, c: 3 });
    const s2 = writeSol("s2.json", { val: 0.80, a: 9, b: 8, c: 7 });
    const a1 = await graph.admit({ sourcePath: s1, objective: 0.75, evalSecs: 0.01, producerOperatorId: "gen1", elapsedSecs: 1 });
    const a2 = await graph.admit({ sourcePath: s2, objective: 0.80, evalSecs: 0.01, producerOperatorId: "gen1", elapsedSecs: 2 });
    expect(a1.isNewMacroBasin).toBe(true);
    expect(a2.isNewMacroBasin).toBe(true);
    expect(graph.getBestObjective()).toBe(0.80);

    const refOp: RegisteredOperator = {
      manifest: {
        id: "ref_exact",
        name: "精确精修",
        role: "refiner",
        runtime: "python",
        entryCmd: ["python3"],
        resources: { minCores: 1, maxCores: 2, gpuSlots: 0 },
      },
      dir: tmp,
      sourceHash: "x",
      registeredAtMs: 0,
      built: true,
      retired: false,
      baseBudgetSecs: 5,
      budgetLevel: 0,
      levelStats: {},
      runs: 0,
      validRuns: 0,
      improvements: 0,
      records: 0,
      newMacroBasins: 0,
      downstreamRecords: 0,
      downstreamMacroBasins: 0,
      downstreamImprovements: 0,
      certificatesIssued: 0,
      totalCpuSecs: 0,
      totalGpuSecs: 0,
      discountedReward: 0,
      discountedCost: 0,
      bestObjective: null,
      lastDispatchedSeq: 0,
    };

    // 初始鲜度应为 1.0
    expect(graph.computeFreshness([refOp])).toBeCloseTo(1.0, 5);

    // 两个宏观盆地全部收到 proven_infeasible 证书后，Φ 必须精确归 0 且 pickRefinerTarget 返回 null！
    graph.recordCertificate({
      role: "refiner",
      solutionIds: [a1.record!.id],
      basinIds: [a1.basinId!],
      operatorId: "ref_exact",
      kind: "proven_infeasible",
    });
    graph.recordCertificate({
      role: "refiner",
      solutionIds: [a2.record!.id],
      basinIds: [a2.basinId!],
      operatorId: "ref_exact",
      kind: "proven_infeasible",
    });
    expect(graph.computeFreshness([refOp])).toBe(0);
    expect(graph.pickRefinerTarget("ref_exact")).toBeNull();

    // 当盆地 2 产生严格更优解（新 solId）时，旧解证书不误剪新解 -> Φ 立刻回升！
    const s2Better = writeSol("s2_better.json", { val: 0.85, a: 9, b: 8, c: 6 });
    const a2b = await graph.admit({
      sourcePath: s2Better,
      objective: 0.85,
      evalSecs: 0.01,
      producerOperatorId: "other_ref",
      parentIds: [a2.record!.id],
      parentRootBasinId: a2.basinId!,
      elapsedSecs: 3,
    });
    expect(a2b.isNewRecord).toBe(true);
    expect(graph.computeFreshness([refOp])).toBeGreaterThan(0.4);
  });
});

describe("5. PGID 进程组硬超时强杀验证", () => {
  test("超时强杀整组进程，派生子进程不留僵尸", async () => {
    const tmp = makeTempDir("pgid");
    const pidFile = path.join(tmp, "child.pid");
    // 外层 sh 启动一个 sleep 30 子进程并写出其 PID，然后等待
    const res = await runProcessGroup({
      cmd: ["sh", "-c", `sleep 30 & echo $! > "${pidFile}"; wait`],
      cwd: tmp,
      timeoutSecs: 0.5,
    });
    expect(res.timedOut).toBe(true);
    await new Promise((r) => setTimeout(r, 400));
    if (fs.existsSync(pidFile)) {
      const childPid = Number(fs.readFileSync(pidFile, "utf-8").trim());
      let alive = false;
      try {
        process.kill(childPid, 0);
        alive = true;
      } catch {
        alive = false;
      }
      expect(alive).toBe(false);
    }
  });
});

describe("6. ComputeFabric 端到端全链路与 nile 零 problem.json 加载", () => {
  test("能无 problem.json 加载 problems/nile 并完整运行 ComputeFabric 异构算子闭环", async () => {
    const repoRoot = path.resolve(import.meta.dir, "..");
    const nile = await loadProblem("nile", path.join(repoRoot, "problems"));
    expect(nile.name).toBe("nile");
    expect(nile.objective.direction).toBe("minimize");
    expect(nile.objective.name).toBe("total_collisions");

    // 端到端在合成浮点最大化问题上跑 1 个 generator + 1 个 refiner（返回 proven_infeasible）
    const tmp = makeTempDir("e2e");
    const prob = makeSyntheticFloatMaxProblem(tmp);
    const fakeEnv: EnvCapabilities = {
      probedAt: new Date().toISOString(),
      platform: process.platform,
      arch: process.arch,
      cpuModel: "test",
      cpuCores: 4,
      totalMemoryMB: 8192,
      freeMemoryMB: 4096,
      gpu: { available: false, backend: "none", slots: 0 },
      compilers: {},
      python: { available: false, isVenv: false, packages: {} },
      solvers: {},
    };

    const genDir = path.join(tmp, "op_gen");
    fs.mkdirSync(genDir, { recursive: true });
    fs.writeFileSync(
      path.join(genDir, "manifest.json"),
      JSON.stringify({
        id: "mock_gen",
        name: "测试造盆器",
        role: "generator",
        runtime: "shell",
        entryCmd: ["sh", "./run.sh"],
        resources: { minCores: 1, maxCores: 2, gpuSlots: 0 },
      }),
    );
    fs.writeFileSync(
      path.join(genDir, "run.sh"),
      `#!/bin/sh
OUT=""; SEED="1"
while [ $# -gt 0 ]; do
  case "$1" in
    --output) OUT="$2"; shift 2;;
    --seed) SEED="$2"; shift 2;;
    *) shift;;
  esac
done
VAL="0.$(( (SEED % 50) + 40 ))"
printf '{\\n  "val": %s,\\n  "seed": %s,\\n  "k1": %s\\n}\\n' "$VAL" "$SEED" "$SEED" > "$OUT"
`,
      { mode: 0o755 },
    );

    const refDir = path.join(tmp, "op_ref");
    fs.mkdirSync(refDir, { recursive: true });
    fs.writeFileSync(
      path.join(refDir, "manifest.json"),
      JSON.stringify({
        id: "mock_ref",
        name: "测试证书精修器",
        role: "refiner",
        runtime: "shell",
        entryCmd: ["sh", "./run.sh"],
        resources: { minCores: 1, maxCores: 1, gpuSlots: 0 },
        supports: { init: true, certificates: true },
      }),
    );
    fs.writeFileSync(
      path.join(refDir, "run.sh"),
      `#!/bin/sh
META=""
while [ $# -gt 0 ]; do
  case "$1" in
    --meta) META="$2"; shift 2;;
    *) shift;;
  esac
done
printf '{"certificate":"proven_infeasible","certificate_scope":"exact_sub"}\\n' > "$META"
`,
      { mode: 0o755 },
    );

    const graph = new BasinGraph({ problem: prob, dir: path.join(tmp, "basins") });
    const now = Date.now();
    const fabric = new ComputeFabric({
      problem: prob,
      env: fakeEnv,
      basinGraph: graph,
      workDir: path.join(tmp, "fabric"),
      capacity: { cpuCores: 2, gpuSlots: 0, memoryMB: 4096 },
      startedAtMs: now,
      deadlineAtMs: now + 8_000,
      log: () => {},
    });

    const vGen = await validateAndRegisterOperator({
      opDir: genDir,
      problem: prob,
      env: fakeEnv,
      smokeWorkDir: path.join(tmp, "smoke"),
      totalWallBudgetSecs: 60,
      remainingWallSecs: 60,
      capacity: { cpuCores: 2, gpuSlots: 0, memoryMB: 4096 },
    });
    expect(vGen.ok).toBe(true);
    fabric.registerOperator(vGen.operator!);

    const vRef = await validateAndRegisterOperator({
      opDir: refDir,
      problem: prob,
      env: fakeEnv,
      smokeWorkDir: path.join(tmp, "smoke"),
      totalWallBudgetSecs: 60,
      remainingWallSecs: 60,
      capacity: { cpuCores: 2, gpuSlots: 0, memoryMB: 4096 },
    });
    expect(vRef.ok).toBe(true);
    fabric.registerOperator(vRef.operator!);

    fabric.start();
    await new Promise((r) => setTimeout(r, 2500));
    await fabric.stop(true);

    const tel = fabric.getTelemetry();
    expect(tel.bestObjective).not.toBeNull();
    expect(tel.macroBasinCount).toBeGreaterThanOrEqual(1);
    expect(tel.exhaustedCertificates).toBeGreaterThanOrEqual(1);
    expect(tel.ownedBasinsByOrigin["mock_gen"]).toBeGreaterThanOrEqual(1);
  });

  test("上游造盆器获得显式下游归因计数与占盆统计，精确发证器跳过 Frontier 直达已收敛盆地", async () => {
    const tmp = makeTempDir("downstream");
    const prob = makeSyntheticFloatMaxProblem(tmp);
    const fakeEnv: EnvCapabilities = {
      probedAt: new Date().toISOString(),
      platform: process.platform,
      arch: process.arch,
      cpuModel: "test",
      cpuCores: 4,
      totalMemoryMB: 8192,
      freeMemoryMB: 4096,
      gpu: { available: false, backend: "none", slots: 0 },
      compilers: {},
      python: { available: false, isVenv: false, packages: {} },
      solvers: {},
    };

    const graph = new BasinGraph({ problem: prob, dir: path.join(tmp, "basins"), maxMacroBasins: 4 });
    const writeSol = (name: string, payload: Record<string, unknown>) => {
      const p = path.join(tmp, name);
      fs.writeFileSync(p, JSON.stringify(payload, null, 2));
      return p;
    };

    // 先填满 4 个高分宏观盆地（0.80..0.84）校准自适应阈值，再让新上游 gen_new 产出 1 个低分远距离解（0.40）进入 Frontier
    await graph.admit({ sourcePath: writeSol("b1.json", { val: 0.80, a: 1, b: 1, c: 1, d: 1 }), objective: 0.80, evalSecs: 0.01, producerOperatorId: "gen_old", originOperatorId: "gen_old", elapsedSecs: 1 });
    await graph.admit({ sourcePath: writeSol("b2.json", { val: 0.82, a: 2, b: 2, c: 2, d: 2 }), objective: 0.82, evalSecs: 0.01, producerOperatorId: "gen_old", originOperatorId: "gen_old", elapsedSecs: 2 });
    await graph.admit({ sourcePath: writeSol("b3.json", { val: 0.83, a: 3, b: 3, c: 3, d: 3 }), objective: 0.83, evalSecs: 0.01, producerOperatorId: "gen_old", originOperatorId: "gen_old", elapsedSecs: 3 });
    await graph.admit({ sourcePath: writeSol("b4.json", { val: 0.84, a: 4, b: 4, c: 4, d: 4 }), objective: 0.84, evalSecs: 0.01, producerOperatorId: "gen_old", originOperatorId: "gen_old", elapsedSecs: 3.5 });
    const frontAdmit = await graph.admit({ sourcePath: writeSol("f1.json", { val: 0.40, a: 99, b: 99, c: 99, d: 99 }), objective: 0.40, evalSecs: 0.01, producerOperatorId: "gen_new", originOperatorId: "gen_new", elapsedSecs: 4 });
    expect(frontAdmit.placedInFrontier).toBe(true);

    // 构造 1 个上游造盆器（仅注册占位）、1 个普通抛光 refiner（把传入解提分到 0.95 破纪录）、1 个发证精确 refiner
    const mkDir = (name: string) => {
      const d = path.join(tmp, name);
      fs.mkdirSync(d, { recursive: true });
      return d;
    };
    const genDir = mkDir("gen_new");
    fs.writeFileSync(path.join(genDir, "manifest.json"), JSON.stringify({
      id: "gen_new", name: "新造盆器", role: "generator", runtime: "shell",
      entryCmd: ["sh", "./run.sh"], resources: { minCores: 1, maxCores: 1, gpuSlots: 0 },
    }));
    fs.writeFileSync(path.join(genDir, "run.sh"), `#!/bin/sh
OUT=""; while [ $# -gt 0 ]; do case "$1" in --output) OUT="$2"; shift 2;; *) shift;; esac; done
printf '{\\n  "val": 0.35,\\n  "a": 88,\\n  "b": 88,\\n  "c": 88,\\n  "d": 88\\n}\\n' > "$OUT"
`, { mode: 0o755 });

    const heurDir = mkDir("heur_ref");
    fs.writeFileSync(path.join(heurDir, "manifest.json"), JSON.stringify({
      id: "heur_ref", name: "快速抛光器", role: "refiner", runtime: "shell",
      entryCmd: ["sh", "./run.sh"], resources: { minCores: 1, maxCores: 1, gpuSlots: 0 },
      supports: { init: true },
    }));
    fs.writeFileSync(path.join(heurDir, "run.sh"), `#!/bin/sh
OUT=""; INIT=""; SEED="1"
while [ $# -gt 0 ]; do case "$1" in --output) OUT="$2"; shift 2;; --init) INIT="$2"; shift 2;; --seed) SEED="$2"; shift 2;; *) shift;; esac; done
printf '{\\n  "val": 0.95,\\n  "a": 99,\\n  "b": 99,\\n  "c": 99,\\n  "d": %s\\n}\\n' "$SEED" > "$OUT"
`, { mode: 0o755 });

    const certDir = mkDir("cert_ref");
    fs.writeFileSync(path.join(certDir, "manifest.json"), JSON.stringify({
      id: "cert_ref", name: "精确发证器", role: "refiner", runtime: "shell",
      entryCmd: ["sh", "./run.sh"], resources: { minCores: 1, maxCores: 1, gpuSlots: 0 },
      supports: { init: true, certificates: true },
    }));
    fs.writeFileSync(path.join(certDir, "run.sh"), `#!/bin/sh
META=""; while [ $# -gt 0 ]; do case "$1" in --meta) META="$2"; shift 2;; *) shift;; esac; done
printf '{"certificate":"proven_infeasible","certificate_scope":"exact_block"}\\n' > "$META"
`, { mode: 0o755 });

    const now = Date.now();
    const fabric = new ComputeFabric({
      problem: prob,
      env: fakeEnv,
      basinGraph: graph,
      workDir: path.join(tmp, "fabric"),
      capacity: { cpuCores: 3, gpuSlots: 0, memoryMB: 4096 },
      startedAtMs: now,
      deadlineAtMs: now + 6_000,
      log: () => {},
    });

    for (const [d, init] of [[genDir, undefined], [heurDir, graph.getBestSolution()?.filePath], [certDir, graph.getBestSolution()?.filePath]] as const) {
      const reg = await validateAndRegisterOperator({
        opDir: d, problem: prob, env: fakeEnv, smokeWorkDir: path.join(tmp, "smoke"),
        totalWallBudgetSecs: 60, remainingWallSecs: 60, capacity: { cpuCores: 3, gpuSlots: 0, memoryMB: 4096 },
        initPath: init,
      });
      expect(reg.ok).toBe(true);
      fabric.registerOperator(reg.operator!);
    }

    fabric.start();
    await new Promise((r) => setTimeout(r, 2500));
    await fabric.stop(true);

    const tel = fabric.getTelemetry();
    const genOp = tel.operators.find((o) => o.manifest.id === "gen_new")!;
    const certOp = tel.operators.find((o) => o.manifest.id === "cert_ref")!;
    // gen_new 经 heur_ref 抛光 Frontier 破纪录/建盆后，必须获得显式下游归因计数与实际现占盆席位
    expect(genOp.downstreamRecords + genOp.downstreamMacroBasins + genOp.downstreamImprovements).toBeGreaterThanOrEqual(1);
    expect(tel.ownedBasinsByOrigin["gen_new"] ?? 0).toBeGreaterThanOrEqual(1);
    // 精确发证器跳过 Frontier 直接对已收敛宏观盆地签发证书
    expect(certOp.certificatesIssued).toBeGreaterThanOrEqual(1);
    expect(tel.exhaustedCertificates).toBeGreaterThanOrEqual(1);
  });
});

describe("7. 子指标帕累托锚点保护、Frontier 新算子重抛与微架构遥测", () => {
  test("BasinGraph 淘汰时自动保护 metrics 子维度极值锚点，并对新 refiner 刷新 Frontier 重抛资格", async () => {
    const tmp = makeTempDir("pareto");
    const prob = makeSyntheticFloatMaxProblem(tmp);
    const graph = new BasinGraph({ problem: prob, dir: path.join(tmp, "basins"), maxMacroBasins: 4 });

    const w = (name: string, payload: Record<string, unknown>) => {
      const p = path.join(tmp, name);
      fs.writeFileSync(p, JSON.stringify(payload, null, 2));
      return p;
    };

    // 4 个互异冷启盆地填满主池，其中 b4 主目标略低(0.82)但在 metrics.aux 上占据唯一极小极值(2)
    await graph.admit({ sourcePath: w("b1.json", { val: 0.90, k: 1, x: 1, y: 1, z: 1 }), objective: 0.90, metrics: { aux: 10 }, evalSecs: 0.01, producerOperatorId: "g1", elapsedSecs: 1 });
    await graph.admit({ sourcePath: w("b2.json", { val: 0.88, k: 2, x: 2, y: 2, z: 2 }), objective: 0.88, metrics: { aux: 10 }, evalSecs: 0.01, producerOperatorId: "g1", elapsedSecs: 2 });
    await graph.admit({ sourcePath: w("b3.json", { val: 0.85, k: 3, x: 3, y: 3, z: 3 }), objective: 0.85, metrics: { aux: 10 }, evalSecs: 0.01, producerOperatorId: "g1", elapsedSecs: 3 });
    await graph.admit({ sourcePath: w("b4.json", { val: 0.82, k: 4, x: 4, y: 4, z: 4 }), objective: 0.82, metrics: { aux: 2 }, evalSecs: 0.01, producerOperatorId: "g2", elapsedSecs: 4 });

    // 新冷启 0.86 (aux=10) 入池，按规则应淘汰非锚点的 b3 (0.85)，而不是保护中的 b4 (0.82, aux=2)
    const a5 = await graph.admit({ sourcePath: w("b5.json", { val: 0.86, k: 5, x: 5, y: 5, z: 5 }), objective: 0.86, metrics: { aux: 10 }, evalSecs: 0.01, producerOperatorId: "g1", elapsedSecs: 5 });
    expect(a5.isNewMacroBasin).toBe(true);
    const objs = graph.getRankedBasinReps().map((r) => r.best.objective);
    expect(objs).toContain(0.82);
    expect(objs).not.toContain(0.85);

    // 投递 1 个进 Frontier 的候选：ref_v1 抛光 1 次后不再重复派发给 ref_v1，但新上线 ref_v2 立刻可对其重抛！
    const f = await graph.admit({ sourcePath: w("f1.json", { val: 0.40, k: 99, x: 99, y: 99, z: 99 }), objective: 0.40, metrics: { aux: 1 }, evalSecs: 0.01, producerOperatorId: "g2", elapsedSecs: 6 });
    expect(f.placedInFrontier).toBe(true);
    expect(graph.pickFrontierCandidate("ref_v1")?.solution.id).toBe(f.record!.id);
    expect(graph.pickFrontierCandidate("ref_v1")).toBeNull();
    expect(graph.pickFrontierCandidate("ref_v2")?.solution.id).toBe(f.record!.id);
  });
});

# libchai-evolve v4 — 异构全资源运筹自治求解框架（All-in-Solution）

面向**离散与混合组合优化问题**（以汉字输入方案优化为首类场景，并天然推广至任意可独立验算的优化问题）的**方案无关、全资源自适应演化求解框架**。

框架彻底放弃单一的「单核单文件算法竞赛」范式，**All-in 终极求解目标（Solution-Only）**：给定任意全新的问题定义与宿主机算力包络（多核 CPU、GPU、内存、外部数学求解器与总墙钟预算），自主探测硬件与工具链，引导多智能体持续发明、组合、调度并淘汰异构求解算子，在零问题先验前提下向官方客观评分器的全局最优解逼近。

---

## 为什么需要从零重铸 v4

传统代码演化框架往往陷入「单语言、单核、单文件、短时冷启基准」的隐性枷锁：

1. **范式塌缩**：强制所有候选解为单文件零依赖、单核串行、受短时冷启均值筛选的求解器，导致演化系统被迫在同一种局域元启发式（如退火/禁忌）上微调，无法自然引入工业级精确求解器（CP-SAT / MaxSAT / MIP / SMT）、GPU 批量并行张量计算或共享内存多线程协作。
2. **评测失真**：一个擅长秒级精确局部破壁的算子、一个擅长精确多亲本重组的算子、一个擅长 GPU 连续同伦的算子，以及一个需要较长构建时间但后劲极强的全局造盆器，若被强行塞进同一套「60 秒冷启动均值」标尺，必然被系统性误杀。
3. **无记忆盲打**：传统解池只存文件、不记录「哪些盆地在哪些精确邻域下已被数学证毕枯竭」，导致大量算力反复轰击已经锁死的局部谷底。
4. **个案硬编码陷阱**：写死整数步长阈值、固定 60 秒基准、单文件行数上限、TSV 键位距离公式等，会在面对**浮点加权目标（如加权选重率/综合当量）**、**高内禀评估复杂度**或**复杂结构化解文件（如多决策变量 JSON 方案）**时全面失灵。

**v4 只保留两条绝对刚性的外部约束**：
1. **`problems/<name>/` 严格只读且零求解先验**，官方评分模块 `score.ts` 是解合法性与目标值的唯一权威裁判；
2. **严格遵守宿主机物理算力包络 `(CPU, GPU, RAM)` 与总墙钟预算 $T_{\text{wall}}$**。

除此之外的一切——编程语言、第三方库与外部求解器、单/多线程、CPU/GPU 形态、代码组织、流水线编排与求解策略——全部作为自由度交给智能体自主探索与共演化。

---

## 五条第一性原理

框架层（`src/`）的每一个机制都由以下五条**问题无关**的第一性原理推出，杜绝拍脑袋的多项经验魔术权重：

### 1. 职责解耦的异构能力算子（Role-Typed Heterogeneous Operators）
演化的基本单元不再是动辄数千行的单体全能求解器，而是按求解职责划分的**目录级异构算子（`run_dir/operators/<op_id>/`）**：

| 角色（`role`） | 职责与输入输出 | 典型实现形态（自由演化，不限于此） |
| --- | --- | --- |
| **`generator`** | 无父解 → 产出全新宏观盆地 | 多核非均衡退火 / Population Annealing、GPU 连续松弛与结晶、分层核心构造、精确/混合冷构造 |
| **`recombiner`** | $2 \sim K$ 个异盆地父解 → 桥接新盆地 | 精确求解器全域多亲本合并、GPU 流形连续同伦、列池集合划分拼装 |
| **`refiner`** | 单个父解 → 严格改进 **或** 不可行证书 | CP-SAT/MIP/MaxSAT 精确大邻域、外围子空间精确补全、定向禁忌/弹射破壁 |
| **`analyst`** | 只读剖析问题与当前解池 → 结构化洞察 | 下界与不可满足核分析、宏观盆地聚类、高频骨干/反骨干共现挖掘、自建诊断工具 |

- 算子可以是单文件脚本，也可以是多文件 Cargo/C++/Python 工程，通过共享目录 `run_dir/shared/` 复用高性能底层内核，无需反复复制粘贴；
- 所有算子仅需实现一套语言无关的极简 CLI 与 `manifest.json` 协议，产出解一律由 `score.ts` 独立验算。

### 2. 多维资源零过载装箱与全时运转（Multi-Resource ComputeFabric）
框架启动时自动运行 `EnvProbe`，生成宿主机客观能力清单 `run_dir/env_capabilities.json`（CPU 核数/架构、可用 GPU 后端与槽位数、内存、编译器、`python` 虚拟环境与实测可用的外部求解器库）。

- **多维向量装箱**：调度器维护真实资源向量 $R = (\text{CPU}, \text{GPU}, \text{RAM})$，时刻保证 $\sum_{j \in \text{active}} r_j \le R$。例如 CPU 多线程精确求解、CPU 多线程元启发式与 GPU 批量计算可无缝并发、零争抢；
- **弹性核数与进程组隔离**：算子声明弹性区间 `[minCores, maxCores]`，按当前空闲容量动态伸缩；框架注入线程上限环境变量并在超时后按进程组（PGID）彻底回收，杜绝外部求解器子线程偷核或泄漏；
- **零停机连续运转**：取消阻塞全厂的「集中评测阶段」。新算子上线仅在 `ComputeFabric` 中申请一个自适应短时冒烟槽（校验构建、协议与 `score.ts` 合法性），通过即热注册进工厂，CPU 与 GPU 全程满载。

### 3. 仿射不变性与时间/规模自标定（Scale-Invariant & Self-Calibrating）
框架不预设目标值是整数还是浮点数、数量级是 $10^{-4}$ 还是 $10^{6}$、优化方向是极小化还是极大化，也不预设问题的单步计算耗时：

- **目标仿射不变性**：任意单调线性变换 $J \mapsto a J + b$（$a > 0$）下，所有比较、奖励计算与调度决策严格不变。内部统一采用规范化方向与**基于当前解池经验分布的秩空间/相对进展度量**，绝不写死诸如 `delta >= 1` 或固定绝对容差；
- **时间尺度自标定**：抛弃写死的 `10s / 60s` 固定档位。系统实测官方 `score.ts` 单解验算耗时 $t_{\text{eval}}$ 与每个算子自身的启动/有效迭代基元耗时 $t_0(\text{op})$，在总墙钟 $T_{\text{wall}}$ 约束下为每个算子维护独立的自适应对数时间阶梯 $t_k = t_0 \cdot 2^k$；仅当高一档的实测**单位算力边际回报**高于低一档时才升档，否则自动降档；
- **解距离格式无关性**：若问题 `score.ts` 提供可选 `distance` / `fingerprint` 钩子则优先采用；否则自动回退至格式无关的结构距离（规范化结构差分 / 归一化压缩距离 NCD），既兼容 TSV，也兼容嵌套 JSON、浮点向量、规则树等任意解格式，且绝不假设特定对称群。

### 4. 证书驱动的分层盆地图谱与探索/利用闭环（Certificate-Driven BasinGraph）
将传统扁平解池升级为**分层盆地与证书图谱（`BasinGraph`）**：

- **宏观盆地 × 微观变体 + 待抛光前沿（Frontier Buffer）**：基于谱系根追踪（`rootBasinId`）与解池经验距离分布的自适应分位阈值自动区分宏观大盆地与同盆地变体，严格限制单盆地席位；新 `generator` 产出的异构冷启动先进入 Frontier 缓冲区，经快速 `refiner` 抛光后再与主池竞争，避免「粗构造、高潜力」范式被过早淘汰；
- **枯竭证书账本（Certificate Ledger）**：算子可在 `meta.json` 回传 `proven_infeasible`（某盆地或双亲对在特定精确子空间下严格无更优解）或 `stagnated`；已证毕枯竭的 `(basin, op)` / `(basinA, basinB, op)` 对将被永久剪除，永不重复空耗算力；
- **自动闭合的探索/利用控制**：
  - **角色级**：由当前头部宏观盆地的**未枯竭鲜度 $\Phi \in [0, 1]$** 自然驱动——新盆地刚入池时 $\Phi$ 高，算力自动向 `refiner`/`recombiner` 倾斜以榨干深挖；当现有宏观盆地陆续被精确算子证毕枯竭时 $\Phi \to 0$，算力**自动回流至 `generator`** 去开拓新宏观盆地，无需人工设定停滞阈值或终局冲刺比例（当剩余时间不足以完成并摊薄新一轮研发或新盆地发现周期时，研发自然收束为全算力收割）；
  - **算子级**：采用**算力成本归一化**（单位 `core-sec` / `gpu-sec`）的指数折扣 Bandit 调度（适应寻优前沿的非平稳漂移），并对 `generator → refiner` 级联产出的突破执行**下游流水线联合归因**，让真正促成破纪录的上游造盆器与下游精修器共同获得奖励。

### 5. 零先验下的异步科学家双环与跨运行学习（Async Scientist Loop）
彻底打破同步代数栅栏（不再全员空等最慢的岛屿），研发层与计算工厂全异步协同：

- **阶段 0（自动探测 + Scout 侦察）**：`EnvProbe` 产硬件工具清单 → Scout 只读分析问题数据结构，可在沙箱内直接调用 Python / 外部求解器 / GPU 做快速科学探测（估算下界、复杂度、变量耦合结构），建立活体科学笔记 `knowledge/insights.md`、自建诊断工具 `tools/diagnose.*` 与初始正交算子组合规划；
- **异步工单研发（Specialist Agents）**：2～N 个专家智能体围绕具体瓶颈工单（Ticket）异步工作；研发期允许交互式运行短时探测实验以快速证伪猜想，避免盲目编写数千行无效代码；成熟算子经冒烟验真后即刻热注册进 `ComputeFabric`；
- **事件驱动首席科学家（Chief Scientist）**：不按固定拍脑袋代数唤醒，而是由客观信息事件触发——**解池枯竭（$\Phi$ 跌破下限）**、**研发工单批次落地**、**某硬件通道（如 GPU）闲置或全厂边际回报进入显著平缓期**。它读取真实的 `BasinGraph` 证书与 `ComputeFabric` 算力归因表，淘汰低效算子并签发下一批破局工单；
- **零知识跨运行双产物导入（`--import-runs`）**：每次运行始终从零建立独立认知与笔记（不继承主观先验偏见），同时支持从任意多个历史运行客观导入经 `score.ts` 验算的精英解与经协议校验的异构算子，开局即刻激活多核与 GPU 算力。

---

## 系统架构总览

```text
                    ┌────────────────────────────────────────────────┐
                    │       EnvProbe（t=0 宿主机硬件/工具链自探测）      │
                    │  CPU · GPU(Metal/CUDA) · RAM · Compilers · OR  │
                    └───────────────────────┬────────────────────────┘
                                            ▼
               ┌──────────────────────────────────────────────────────────┐
               │       Async Scientist Loop（与计算工厂完全解耦的研发层）      │
               │  Scout 侦察 ──▶ Specialist 异步工单(交互快证) ◀── Chief Scientist │
               │                      │  热注册新算子 / 写 insights.md      │
               └──────────────────────┼───────────────────────────────────┘
                                      ▼ （自适应冒烟 + score.ts 验真）
  ┌────────────────────────────────────────────────────────────────────────────┐
  │                 ComputeFabric（多维资源向量全时调度引擎）                      │
  │   资源守恒: Σ(cpu, gpu, ram) ≤ (C, G, M) · 独立 GPU 通道 · PGID 硬超时       │
  │   调度机制: 鲜度 Φ 角色均衡 · 成本归一化折扣 Bandit · 流水线归因 · 自标定时间阶梯 │
  └───────────────┬─────────────────────────────────────────┬──────────────────┘
                  │ 执行 generator / recombiner / refiner    │ 回写解与不可行证书
                  ▼                                         ▼
        ┌───────────────────┐                     ┌───────────────────────┐
        │   只读 score.ts    │ ──客观验算后入池──▶  │      BasinGraph       │
        │  唯一权威评分裁判   │                     │ 宏观盆地 · 前沿缓冲 · 证书│
        └───────────────────┘                     └───────────────────────┘
```

---

## 目录结构

```text
libchai-evolve-v4/
├── README.md                      # 本项目架构总览与使用指南
├── AGENTS.md                      # 面向维护 Agent 的工程宪法、不变式与通用性自检清单
├── package.json                   # Bun 原生 TypeScript 工程（框架层零外部 npm 依赖）
├── agents.json                    # 外部 Coding Agent 后端配置（claude / codex / custom 等）
├── src/                           # 问题无关的极简核心框架（8 个职责单一模块）
│   ├── types.ts                   # 核心协议类型（Problem、EnvCapabilities、Operator、Basin、Certificate）
│   ├── env-probe.ts               # 宿主机 CPU/GPU/RAM/编译器/Python 求解器环境自探测
│   ├── problem.ts                 # 只读问题加载器、官方 score.ts 适配、尺度不变目标比较与通用距离
│   ├── operator.ts                # 异构算子加载、按需构建、PGID 隔离执行与自适应冒烟准入
│   ├── basin-graph.ts             # 分层宏观盆地图谱、Frontier 待抛光缓冲与枯竭证书账本
│   ├── compute-fabric.ts          # 多维资源向量调度器、鲜度 Φ 均衡、成本归一化 Bandit 与流水线归因
│   ├── scientist-loop.ts          # Scout / 异步 Specialist 工单 / 事件驱动 Chief Scientist 主编排
│   ├── prompts.ts                 # 问题无关的高信噪比中文研发提示词
│   ├── backends.ts                # 多 Agent CLI 后端统一适配
│   └── cli.ts                     # 极简命令行入口（probe / run / solve / score / report）
├── problems/
│   └── <problem_name>/            # 严格只读、零模板零先验的问题包（无 problem.json）
│       ├── PROBLEM.md             # 唯一自然语言问题定义（数学定义、输入数据与解格式）
│       ├── score.ts               # 唯一机器契约（objective 元数据 + loadData + evaluateSolution）
│       └── data/                  # 只读问题数据
└── results/
    └── <problem_name>/<run_id>/   # 单次运行自演化资产（全部在此隔离沉淀）
        ├── env_capabilities.json  # t=0 实测宿主机硬件与外部工具清单
        ├── knowledge/insights.md  # 活体科学笔记（Scout 初始化，Chief Scientist 与专家更新）
        ├── tools/                 # Agent 自建诊断与显微镜脚本（与官方 score.ts 严格隔离）
        ├── shared/                # 跨算子复用的共享内核库（如 Rust/C++/Python 公共模块）
        ├── operators/             # 共演化的异构算子目录（各自含 manifest.json 与源码/构建产物）
        ├── imported/              # --import-runs 导入的只读历史精英算子副本
        ├── basins/                # BasinGraph 持久化状态、精英解文件与枯竭证书账本
        └── REPORT.md              # 实时更新的全资源归因与收敛报告
```

---

## 问题定义与算子协议摘要

### 1. 极简问题定义契约（`problems/<name>/`，零 `problem.json`）

问题目录仅需三个元素，整个目录对演化智能体严格只读：
- **`PROBLEM.md`**：纯自然语言描述（数学定义、输入数据格式、输出解格式，第一行 `# 标题` 自动作为问题展示标题），严禁夹带求解策略、语言限制或硬件限制；
- **`data/`**：只读问题数据目录；
- **`score.ts`**：唯一机器契约，仅导出最小客观接口：
  - `export const objective`（可选，缺省为 `{ name: "objective", direction: "minimize", epsilon: 0 }`）：声明主目标名、优化方向（`"minimize" | "maximize"`）、浮点有效改进精度 `epsilon` 及可选理论下界/上界；
  - `export function loadData?(dataDir: string)`：只读加载问题数据；
  - `export function evaluateSolution(solutionPath: string, data)`：独立核验全部硬约束，从原始数据重算精确主目标 `objective: number`（支持任意整数或浮点）与附加只读指标 `metrics?: Record<string, number>`；
  - `export function distance?(solutionPathA: string, solutionPathB: string, data)`（可选）：若不提供，框架自动采用格式无关的通用结构距离。

### 2. 异构算子清单（`operators/<op_id>/manifest.json`）

```json
{
  "id": "op_01_pa_generator",
  "name": "多核群体退火造盆器",
  "role": "generator",
  "runtime": "rust",
  "buildCmd": ["cargo", "build", "--release"],
  "entryCmd": ["./target/release/pa_gen"],
  "resources": {
    "minCores": 2,
    "maxCores": 8,
    "gpuSlots": 0
  },
  "supports": {
    "init": false,
    "initMate": false,
    "poolDir": false,
    "certificates": false
  }
}
```

---

## 预期命令行入口

```bash
# 探测当前机器的 CPU / GPU / RAM / 编译器 / 外部求解器能力
bun src/cli.ts probe

# 对任意解文件运行官方客观评分器
bun src/cli.ts score <problem> <solution_path>

# 启动全资源异构共演化求解（自动利用探测到的全部 CPU、GPU 与外部工具）
bun src/cli.ts run -p <problem> --wall-budget 2h --agent codex

# 显式覆盖资源上限或从历史运行导入精英解与异构算子
bun src/cli.ts run -p <problem> --wall-budget 4h --cores 12 --gpu 1 \
  --import-runs results/<problem>/<run_a>,results/<problem>/<run_b>

# 仅运行计算工厂（不消耗 Agent token，聚合并驱动已有异构算子与盆地图谱全速冲刺）
bun src/cli.ts solve -p <problem> --from-run results/<problem>/<run_a> --wall-budget 30m

# 重新生成运行归因与收敛报告
bun src/cli.ts report results/<problem>/<run_a>
```

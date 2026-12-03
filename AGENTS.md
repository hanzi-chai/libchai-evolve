# AGENTS.md — libchai-evolve v4 工程宪法与开发指南

本文档面向所有参与从零构建与维护 **libchai-evolve v4**（All-in-Solution 异构全资源运筹自治框架）的 Coding Agent。

---

## 1. 铁律总纲：禁止偷懒、禁止过拟合、禁止拍脑袋

1. **严格从零实现**：
   - 严禁从旧仓库（如 v3 的 `engine.ts`、`solution-foundry.ts`、`archive.ts` 等）整段复制粘贴代码或搬运历史包袱字段（如 `goal=algorithm`、`fixed/adaptive` 双模式、`ImeProblemSpec`、`stage1Budget=10`、`R0=60`、`codeLineSoftLimit=2200`、单核禁令等）。
   - 每一行新写代码都必须经过思考：**它在 All-in-Solution 异构框架下是否绝对必要？它是否隐含了具体测试问题的假设？**
2. **语言与依赖规范**：
   - 所有注释、文档、日志、提示词、错误信息与 Git 提交信息**优先使用清晰简洁的中文**；仅在代码标识符、JSON 协议键名、CLI 参数名与行业通用专有名词（`TypeScript`、`Rust`、`CP-SAT`、`MaxSAT`、`MIP`、`GPU`、`MLX`、`CUDA`、`PGID`、`NCD`、`Bandit` 等）处保留英文。
   - **框架核心层（`src/`）保持零第三方 npm 依赖**：使用 Bun 原生 TypeScript 与 Node/Bun 标准库实现，不引入外部 JS/TS 包。
   - **算子与工具层彻底解绑**：允许并鼓励演化期算子自由使用多文件 Cargo/Rust、C++、Python（支持项目或宿主机托管的 `.venv`）、GPU（Metal/MLX、CUDA/PyTorch）及任何已探测到的外部数学求解器（OR-Tools、PySAT、HiGHS、SCIP、Z3、Gurobi 等）。

---

## 2. 问题与求解手段的绝对边界

1. **`problems/<name>/` 严格只读、零先验、零 `problem.json`**：
   - 仅包含 `PROBLEM.md`（纯自然语言问题定义）、`score.ts`（导出可选 `objective` 元数据、`loadData`、`evaluateSolution` 与可选 `distance`）及 `data/`（只读数据），整个问题目录对演化 Agent 严格只读。
   - 严禁在 `problems/` 或框架 `src/`（含 `prompts.ts`）中硬编码任何特定问题的求解思路、特定算法名称、特定数据结构、特定领域距离假设（如 $S_{26}$ 置换对称性）或特定问题指标名（如 `len2_collisions`、`moves_per_sec`）。
2. **`score.ts` 为唯一权威裁判**：
   - 无论解由何种语言、外部求解器还是 GPU 产出，入池前必须由框架调用只读 `score.ts` 独立核验全部硬约束并重算主目标；绝不信任算子在 `meta.json` 中自报的目标值（自报值仅作可选一致性告警）。
3. **所有演化资产严格隔离在 `run_dir/` 下**：
   - `env_capabilities.json`、`knowledge/insights.md`、`tools/`、`shared/`、`operators/`、`imported/`、`basins/`、`REPORT.md` 均沉淀在单次运行目录下；跨运行只允许通过 `--import-runs` 客观导入经 `score.ts` 验算的解与经协议校验的算子，不继承主观历史笔记。

---

## 3. 逐行通用性自检清单（Every-Line Generality Audit）

每实现一个模块或函数，必须逐条通过以下 **5 项反「个案过拟合」审查**；只要触发任意一项反例，立刻重设计：

| 审查维度 | 反例压力测试（试想全新未知问题） | 框架必须满足的第一性设计 |
| --- | --- | --- |
| **1. 目标尺度与方向不变性** | 若新问题目标是浮点加权选重率 `0.004123`、负值能量 `-1520.8`，或要求 `maximize` 而非 `minimize`？ | 所有比较经统一方向封装 `isBetter(a, b, objCfg)`；所有奖励与进展度量必须**仿射不变**（基于当前解池的秩空间或相对区间标准化），严禁写死 `delta >= 1`、`margin = 30` 或假设目标非负/为整数。 |
| **2. 内禀复杂度与时间尺度不变性** | 若新问题读数据 + 单次 `score.ts` 验算耗时 `3 秒`，或单次求解需 `10 分钟`，总预算为 `24 小时`？ | 严禁硬编码 `10s 冒烟`、`60s 基准`、`240s 停滞`。时间基元由实测 `t_eval`、算子实测启动开销 `t_overhead` 与总预算 $T_{\text{wall}}$ 自动标定；对数时间阶梯按各算子自身基准 $t_0(\text{op}) \cdot 2^k$ 独立伸缩。 |
| **3. 代码规模与多语言形态不变性** | 若新问题有 5 类强耦合决策变量，求解器需多文件 Cargo 工程、C++ 扩展或 Python+CP-SAT+GPU 编排？ | 算子是**目录**而非单文件；**不设人为代码行数硬上限**。通过单职责角色拆分（`generator/recombiner/refiner/analyst`）、`shared/` 内核复用与成本归一化淘汰自然防止膨胀。 |
| **4. 解文件格式与拓扑不变性** | 若解文件不是 TSV，而是嵌套 JSON、规则树、浮点权重矩阵或带注释配置文件？ | 优先使用 `score.ts` 可选提供的 `distance` / `fingerprint`；缺省采用格式无关的结构距离（如规范化 token 集合距离 / NCD 压缩距离）；宏观盆地聚类阈值由池内实测距离分布的分位统计自适应确定，不写死固定阈值。 |
| **5. 零拍脑袋参数纪律** | 代码中出现 `0.45 * a + 0.25 * b + 0.15 * c` 或任意魔术常数？ | 每个参数必须有明确第一性来源：物理硬件探测值、用户 CLI 预算、概率/信息论标准公式（如 UCB/Thompson 采样、折扣因子、边际收益单调检验）或防除零数值护栏；否则删除。 |

---

## 4. 核心子系统精确契约与必须坚守的不变式（Invariants）

### 4.1 `src/env-probe.ts`（宿主机能力自探测）
- **职责**：只读探测 CPU（逻辑核数、架构）、物理内存、GPU 可用性（实测调用检测 Apple Metal/MLX 或 NVIDIA CUDA/PyTorch 是否真正可执行，避免把不可用设备误报给 Agent）、本地编译器（`rustc`/`cargo`/`clang++`）、Python 运行时（优先检测显式配置或本地 `.venv`，其次系统 `python3`）及已安装的通用数学求解器/库（`ortools`、`pysat`、`scipy`、`numpy`、`mlx`、`torch`、`highs`、`scip`、`z3`、`clingo` 等）。
- **不变式**：探测过程必须有严格超时、零副作用、失败静默降级为 `available: false`，绝不因缺少某外部工具而阻塞框架启动。

### 4.2 `src/operator.ts`（异构算子协议与安全执行器）
- **目录与清单**：每个算子位于 `operators/<id>/`，包含 `manifest.json`（声明 `id`、`name`、`role`、`runtime`、`buildCmd?`、`entryCmd`、`resources: { minCores, maxCores, gpuSlots, memoryMB? }`、`supports: { init, initMate, poolDir, certificates }`）。
- **统一运行协议**：
  - 命令行传入：`--data-dir`、`--budget`、`--cores`、`--gpu`、`--seed`、`--output`、`--meta` 及按 `supports` 条件传入 `--init`、`--init-mate`、`--pool-dir`；
  - 可选 `meta.json` 协议字段：`elapsed_secs`、`reported_objective`、`certificate`（`"improved" | "proven_infeasible" | "stagnated"`）、`certificate_scope`（邻域/子问题签名，用于精确去重）、`metrics`；
- **强制不变式**：
  1. **进程组（PGID）隔离强杀**：启动子进程必须独立成组（`detached: true`），到达外部墙钟硬截止时向整个 `-pid` 进程组发 `SIGTERM`，宽限期后发 `SIGKILL`，确保 Python/C++/CP-SAT 子进程零残留；
  2. **线程数硬注入**：向子进程环境强制注入 `OMP_NUM_THREADS`、`OPENBLAS_NUM_THREADS`、`MKL_NUM_THREADS`、`RAYON_NUM_THREADS`、`NUMEXPR_NUM_THREADS` 等于本次分配的 `cores`，严禁算子静默偷跑超额核数；
  3. **自适应冒烟准入**：新注册算子先执行一次构建（若有 `buildCmd`）+ 短时冒烟运行（预算由 `t_eval` 与 $T_{\text{wall}}$ 自标定），验证至少能正常退出或产出经 `score.ts` 验算的合法解（`analyst` 验证产出有效报告），并借此实测其启动开销 `t_overhead` 作为其时间阶梯初值 $t_0$。

### 4.3 `src/basin-graph.ts`（分层盆地图谱与枯竭证书账本）
- **数据结构**：
  - `MacroBasin`：代表解空间中彼此显著分离的独立吸引盆（按 `rootBasinId` 追踪谱系，并在无父解冷启动入池时按通用距离的自适应分布判别是否新开宏观盆地）；每个宏观盆地内保留有限个顶尖微观变体（上限由总池容量与宏观盆地数自然推导，防单一盆地洗池）；
  - `FrontierBuffer`：暂存 `generator` 刚产出的新宏观盆地候选，等待快速 `refiner` 完成首次抛光后再评判主池去留，同时记录 `originOperatorId` 以支持下游流水线归因；
  - `CertificateLedger`：记录 `(basinId, opId, scope)` 或 `(basinA, basinB, opId, scope)` 的 `proven_infeasible`（永久标记枯竭，权重归零）与 `stagnated` 计数（采样权重随失败次数单调衰减）。
- **核心输出指标**：实时计算头部活跃宏观盆地的**未枯竭鲜度 $\Phi \in [0, 1]$**，作为探索/利用闭环的唯一高层状态信号。

### 4.4 `src/compute-fabric.ts`（多维异构资源全时调度器）
- **不变式 1（多维资源守恒）**：任意时刻运行中任务满足 $\sum \text{cpuCores} \le C_{\max}$、$\sum \text{gpuSlots} \le G_{\max}$、$\sum \text{memoryMB} \le M_{\max}$。
- **不变式 2（零停机连续运转）**：不设置阻塞全局的集中评测停顿；新算子冒烟通过高优先级资源槽平滑插入。
- **不变式 3（成本归一化与非平稳适应）**：
  - 每个任务消耗按其实际占用的 `coreSecs`（CPU 通道）或 `gpuSecs`（GPU 通道）入账；
  - 算子奖励全部通过**仿射不变的尺度无关公式**映射至 $[0, 1]$，除以成本得到单位算力回报率，经指数折扣窗口更新；
  - 当 `refiner` 在某 `Frontier` 新盆地或 `generator` 产出的盆地上取得入池/破纪录突破时，将信用按固定对称分解同时归因给 `originGenerator` 与 `refiner`；
- **不变式 4（枯竭驱动探索/利用闭环）**：
  - 每个 `refiner`/`recombiner` 仅在存在**未枯竭目标盆地/盆地对**时具备可派发资格；当 $\Phi \to 0$ 时，利用类可执行队列自然收缩，空出的 CPU/GPU 算力自动流向 `generator`（同时对 `generator` 维持非零探索下限，直至剩余墙钟不足以支撑新盆地生成+抛光周期）；
  - 单算子时间阶梯 $t_k = t_0 \cdot 2^k$ 严格按「高一档单位算力边际产出是否优于当前档」自适应升降，并受剩余墙钟封顶。

### 4.5 `src/scientist-loop.ts`（异步科学家研发双环）
- **阶段 0（Scout）**：读取 `PROBLEM.md`、`score.ts`、`env_capabilities.json`，进行快速交互式探测后，建立 `knowledge/insights.md`、自建诊断工具与首批覆盖不同角色与可用硬件通道（如 CPU + GPU / 外部求解器）的研发工单。
- **异步 Specialist 研发**：并发派发若干独立工单，每个 Agent 在独立工作目录研发单个专精算子（允许研发期调用本地工具做短时验证），完成后即刻由 `operator.ts` 冒烟验真并热插拔入 `ComputeFabric`，互不阻塞。
- **事件驱动 Chief Scientist**：监听三类客观事件唤醒（① `BasinGraph` 鲜度 $\Phi$ 跌至低位，表示当前盆地族已被现有算子榨干；② 一批工单落地产生新证据；③ 某可用硬件通道长期空转或全厂在翻倍算力窗口内无显著进展）。唤醒后仅基于客观归因表、枯竭证书与 `insights.md` 淘汰劣势算子、签发新工单；当剩余墙钟小于实测单轮研发耗时与摊薄窗口之和时，自然停止新工单，进入全算力收尾冲刺。

---

## 5. 代码实现与验证纪律

1. **模块极简原则**：每个 `src/*.ts` 职责单一、结构清晰，避免巨石文件；新增任何配置项前先自问「能否从实测数据自动推导而不暴露为手工开关」。
2. **原子持久化与可断点续跑**：所有状态文件（`fabric_state.json`、`basin_graph.json`、`scientist_state.json`）一律采用临时文件 + `rename` 原子写盘，支持中断后 `--resume` 无损续跑。
3. **验证基准**：
   - 静态类型零错误：`bunx tsc --noEmit`；
   - 单元测试必须显式覆盖：**目标仿射不变性**（对同一测试集做 $J \mapsto 10^{-5} J + 999$ 及 `maximize` 翻转，验证调度选择与归一化回报完全一致）、**多维资源装箱零过载**、**枯竭证书剪枝与 $\Phi$ 鲜度反馈**、**PGID 超时强杀不漏进程**；
   - 端到端冒烟测试：使用 `bun src/cli.ts probe` 与真实问题目录跑通全链路。

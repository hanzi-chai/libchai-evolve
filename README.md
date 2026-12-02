# libchai-evolve — 汉字输入方案自适应多岛元演化与多核极限求解框架（Meta-Evolve v3）

面向**汉字输入方案离散优化**的方案无关自适应多岛元演化框架（零外部依赖原生 TypeScript，Bun 直接运行）。

---

## 核心理念：问题与求解手段彻底解耦 + 五条第一性原理

传统代码演化框架往往在问题配置里硬编码 baseline、岛屿范式、启发式提示与领域诊断，或依赖层层补丁拼接前后台。**libchai-evolve v3** 从「限定 CPU 核数 $C$ 与总墙钟 $T$，求取经官方验算的最优解」出发，坚持以下**五条方案无关的第一性原理**：

1. **统一 $C$ 核资源池与零过载调度（Zero Oversubscription）**：
   - Agent 推理阶段几乎不消耗本地 CPU，求解工厂常驻释放 `C - 1` 核并行求解（仅留 1 核保障系统响应与偶发 7.5s 自测）；
   - 官方评测阶段由工厂软让核至 `0` 核（不强杀在途任务），评测池通过单一全局 `Semaphore(C)` 严格把并发 Rust 进程数锁在 `≤ C`，彻底消除 CPU 争抢导致的性能读数失真。
2. **连续共演化节律（演化 → 校准 → 自适应波次收割 → 反思）**：
   - 每代算法验证结束后，立刻全核（`C / C`）开启**自适应波次收割窗口**（连续刷新全局最优时自动延展），将新算法在长程冷/热启动上的真实极值与破壁战绩回写至档案，再交由 Meta-Director 反思决策；
   - 探索与利用无缝贯通，保障跨岛终极融合窗口与精简终局全核冲刺尾窗（默认 `12%`）。
3. **冷/热解耦的跨时间尺度对数阶梯（$R_k = 60 \cdot 2^k$ 秒）**：
   - 以 1 分钟为零点 `R0`（`R-3=7.5s, R-2=15s, R-1=30s, R0=1m, R1=2m, R2=4m, R3=8m...`），为每个算法的**冷启动**与**热启动**维护各自独立的挡位（`coldLevel` / `warmLevel`）、回报窗口与冷却期；
   - 仅当更高挡位实测持续带来净收益时才 `×2` 升挡，停滞时自动 `÷2` 降挡并冷却；全局停滞时自动扩大高挡位占比并向长程冷启与跨盆地重组倾斜；多臂调度器仅保留 4 项核心回报项（近期窗口回报 + 近期热启严改率 + 质量逼近分 + UCB 探索）。
4. **零领域对称性假设的解池多样性守恒（谱系根 + 单盆地席位封顶）**：
   - 不预设商空间或 $S_n$ 置换对称性，仅基于通用原始结构距离（TSV 归一化汉明距离 / 行集合 Jaccard 距离），结合**谱系根追踪（`rootBasinId`）+ 单盆地席位封顶（`maxPerBasin`）**；
   - 任何热启动后代天然继承父解谱系根，同一盆地及其全部后代最多占用有限席位、超额仅允许盆地内原地升级，从根源杜绝单一盆地洗空多样化精英解池；跨盆地重组优先抽取不同谱系根且原始距离最远的配偶解。
5. **零知识前提下的跨运行双产物学习（`--import-runs`）**：
   - 每次运行始终从零独立构建认知（全新的 `knowledge/insights.md`、`tools/diagnose.ts` 与正交初始岛屿），不继承主观历史笔记与先验偏见；
   - 支持通过 `--import-runs <dir1,dir2,...>` 从任意多个历史运行目录客观导入**经官方 `score.ts` 验算的「解」**（自动受谱系封顶融合多 run 异构盆地）与**按源码哈希去重且过策略检查的精英「解法」**（复制到只读目录 `run_dir/imported/`，`t = 0` 即刻注入多核工厂开跑并供 Agent 只读借鉴）。

---

## 问题边界与双终极目标

- **`problems/<方案名>/` 零模板无壳**：仅包含 `PROBLEM.md`、`data/`、`problem.json` 与只读纯评分模块 `score.ts`，不预置求解器模板、启发式提示或领域诊断；全部求解期资产沉淀于 `run_dir/`（`knowledge/insights.md`、`tools/diagnose.ts`、`shared/`、`islands.json`、`imported/`、`solutions/`）。
- **`--goal algorithm`（冷启动单核算法探索，默认）**：在统一单核与对数预算下公平演化算法，支持 `fixed` 与 `adaptive`（4 维帕累托前沿 + 配对多种子检验 + 停滞自动范式换血/瘦身消融）。
- **`--goal solution`（限定总资源求极致最优解）**：给定 `--cores` 与 `--wall-budget`（如 `1h` / `2h` / `24h`），启动上述五条第一性原理驱动的统一多核共演化引擎。
- **`solve` 子命令**：独立多核解池协同求解，支持 `--from-run <dir1,dir2,...>` 直接聚合多个历史运行的算法与解池全核冲刺（不消耗 Agent token）。
- **跨 Agent 即插即用**：通过 [agents.json](./agents.json) 统一调度 `claude` / `codex` / `dsh` / `antigravity`（`run_workflow`），支持异构混跑与断点续跑。

---

## 目录结构

```text
libchai-evolve/
├── AGENTS.md                         # 面向维护 Agent 的规范、第一性原理与铁律
├── package.json                      # 零外部依赖 ESM 工程（Bun 原生执行 .ts）
├── agents.json                       # 统一 Agent 后端配置（claude / codex / dsh / antigravity）
├── src/                              # 方案无关元演化核心框架（纯 TypeScript）
│   ├── types.ts                      # 核心类型（ProblemConfig、ImportedAlgorithmRef、GenerationAudit 等）
│   ├── utils.ts                      # 对数时间预算 R_k、原子 JSON、Semaphore 与子进程工具
│   ├── problem.ts                    # 问题加载器、代码行数软/硬上限与单核合规策略
│   ├── rust-runner.ts                # 单文件 Rust 隔离直编、异步执行、--init/--init-mate/--init-dir 与硬超时
│   ├── verifier.ts                   # 官方验证引擎（全局单 Semaphore(C) 零过载 + 多时长缩放 + 同步热启评测）
│   ├── solution-pool.ts              # 零假设多样化精英解池（原始距离 + 谱系根 + 单盆地封顶 + 跨目录收解）
│   ├── solution-foundry.ts           # 第一性原理多核解池工厂（4 项多臂调度 + 冷/热解耦对数阶梯 + 0 核软让核）
│   ├── archive.ts                    # 持久化 IslandDB（state.json/islands.json）、4 维帕累托与双目标报告
│   ├── prompts.ts                    # 方案无关精简中文提示词（Scout / Bootstrap / Island / Meta / Synthesis）
│   ├── task-clock.ts                 # 阶段实时倒计时与进度感知工具（.clock/check_time.ts）
│   ├── backends.ts                   # Claude Code / Codex / DSH / Custom CLI 后端适配
│   ├── engine.ts                     # Meta-Evolve 主循环（跨运行双产物导入、波次收割、多核守护与独立 solve）
│   └── cli.ts                        # 命令行入口（verify / score / run / solve / report / promote / step）
├── antigravity/
│   └── workflow.py                   # 极薄 Antigravity `run_workflow` 桥接脚本（全仓库唯一 Python 文件）
├── problems/
│   └── nile/                         # 零先验零模板基准问题：你乐三码（PROBLEM.md、problem.json、data/、score.ts）
└── results/<problem>/<run_name>/     # 运行目录（knowledge/、tools/、shared/、imported/、solutions/、EVOLUTION_REPORT.md）
```

---

## 快速使用

```bash
# 查看已注册问题与 Agent 状态
bun src/cli.ts list-problems
bun src/cli.ts list-agents

# 验证单个候选求解器（--time-budget 为以 1 分钟为零点的对数级别 R_k，支持多时长如 -2,-1,0）或单独打分
bun src/cli.ts verify nile --algorithm <path/to/solver.rs> --time-budget -2,-1,0 --seeds 101,202
bun src/cli.ts score nile <path/to/mapping.txt>

# 目标 1：冷启动单核算法公平演化（默认 --goal algorithm）
bun src/cli.ts run -p nile --goal algorithm --mode adaptive --islands 4 --agent claude

# 目标 2：限定总算力从零共演化寻找极致最优解
bun src/cli.ts run -p nile --goal solution --cores 12 --wall-budget 2h --islands 4 --agent claude

# 目标 2（跨运行双产物学习）：零知识重开，同时客观导入任意多个历史运行中的精英解法与解
bun src/cli.ts run -p nile --goal solution --cores 12 --wall-budget 2h --islands 4 \
  --import-runs results/nile/<run_1>,results/nile/<run_2> --agent claude

# 独立多核解池协同求解（支持逗号分隔聚合多个历史运行目录，不消耗 Agent token）
bun src/cli.ts solve nile --from-run results/nile/<run_1>,results/nile/<run_2> --cores 12 --wall-budget 30m

# 跨 Agent 断点续跑 / 重新生成报告
bun src/cli.ts run -p nile --agent dsh --resume results/nile/<run_name>
bun src/cli.ts report results/nile/<run_name>
```

在 Antigravity 中通过 `run_workflow` 运行 [antigravity/workflow.py](./antigravity/workflow.py)（支持 `import_runs` 数组或逗号字符串）：

```json
{
  "problem": "nile",
  "goal": "solution",
  "wall_budget": "2h",
  "cores": 6,
  "mode": "adaptive",
  "num_islands": 4,
  "import_runs": ["results/nile/run_20261201_190956", "results/nile/run_20261201_204859"],
  "model": "inherit"
}
```

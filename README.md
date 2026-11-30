# libchai-evolve — 汉字输入方案离散优化算法演化框架

面向**汉字输入方案设计**的多岛 Agent 算法演化框架（零依赖原生 TypeScript，Node.js 24 直接运行）。

---

## 为什么做输入方案专属框架，而不是通用优化 Agent？

汉字输入方案的离散优化横跨多种高度耦合的组合结构——不同码长（3 / 4 / 5+ 码）、不同决策变量（字根键位映射、多拆分方案择优、动态拆分中的字根集选取、简码/顶功规则及其相互耦合）、不同优化目标（无权/字频加权选重、平均码长、按键手感当量/同指/互击率）。

相比通用优化 Agent 或固定单一算法（如手写通用 SA），本框架的核心价值在于：

1. **为每类输入方案自动演化“专属高速串行求解器”**：不同码长与变量耦合决定了截然不同的最优数据结构与邻域算子（例如 3 码空间仅 $18{,}252$ 槽可做 32 字节对齐 L1 常驻 Transposed-SIMD 扫描，而 4/5 码空间需紧凑哈希/分层索引；多拆分耦合问题需要“字根移动 + 同步切拆分”联合评估）。本框架让多岛 Agent 在严格单核与预算约束下自动发明贴合具体方案结构的 Rust 求解算法。
2. **输入法领域专属的诊断反馈闭环**：内建可复用的 [ime-diagnostics.ts](./src/ime-diagnostics.ts) 与 [rust-runner.ts](./src/rust-runner.ts)，自动向 Agent 反馈分码长选重、无权/加权选重、理论不可避免下界、重码桶分布、Top 可避免重码槽位、高冲突字根/元素、键位负载、按键手感（二连当量/同指率/左右手交替率）及求解器吞吐/停滞率。
3. **跨范式多岛协同 + 跨 Agent 即插即用**：通过 [agents.json](./agents.json) 统一调度 **Claude Code (`claude`)**、**OpenAI Codex (`codex`)**、**DeepSeek Harness (`dsh`)**、**Antigravity (`run_workflow`)** 或自定义 CLI Agent，支持不同岛屿混用不同 Agent 与跨 Agent 断点续跑。

---

## 目录结构

```text
libchai-evolve/
├── AGENTS.md                         # 面向维护 Agent 的项目架构与中文写作规范
├── package.json                      # 零外部依赖 ESM 工程（Node 24 原生执行 TypeScript）
├── tsconfig.json                     # 严格 TypeScript 配置
├── agents.json                       # 统一 Agent 后端配置（claude / codex / dsh / antigravity / custom）
├── src/                              # 输入方案演化核心框架（纯 TypeScript）
│   ├── types.ts                      # 含一等公民 `ImeProblemSpec`（码长/耦合变量/复合目标/约束）
│   ├── problem.ts                    # 问题插件加载器（支持 problem.json / problem.ts）与教练规则引擎
│   ├── ime-diagnostics.ts            # 通用输入法诊断库（任意码长重码/加权选重/码长/手感当量/同指/互击/遥测）
│   ├── rust-runner.ts                # 通用 Rust 求解器隔离编译、单核执行与严格墙钟超时控制
│   ├── archive.ts                    # 持久化 IslandDB（state.json）、MAP-Elites、跨岛迁移与报告生成
│   ├── prompts.ts                    # 输入方案结构感知的诊断驱动提示词生成器
│   ├── evaluator.ts                  # 级联评估调度器（Stage 1 快筛 -> 正式评测）
│   ├── backends.ts                   # Claude Code / Codex / DSH / Custom CLI 后端适配
│   ├── engine.ts                     # 多岛演化引擎 + 外部编排 step 协议
│   └── cli.ts                        # 命令行入口
├── antigravity/
│   └── workflow.py                   # 极薄 Antigravity `run_workflow` 桥接脚本（全仓库唯一 Python 文件）
├── problems/                         # 输入方案优化问题实例集合
│   └── nile-3code/                   # 基准实例：你乐三码（2/3 码、184 动态字根、单核 60s 最小化选重）
│       ├── problem.json              # 含 `ime` 结构定义、5 岛范式、2 路融合、单核策略与教练规则
│       ├── PROBLEM.md                # 正式数学定义与数据统计
│       ├── data/                     # [只读] 固定字根.txt / 动态字根.txt / 拆分表.txt
│       ├── solver/                   # 纯 std Rust 求解器（含当前 91.50 冠军 algorithm.rs 与原始 baseline_sa.rs）
│       └── evaluate.ts               # [只读] 复用 src/rust-runner.ts 与 src/ime-diagnostics.ts 的评测器
└── results/<problem>/<run_name>/     # 按问题归档的运行状态、诊断、排行榜与冠军产物
```

---

## 快速使用

### 1. 查看已注册问题与 Agent 状态
```bash
node src/cli.ts list-problems
node src/cli.ts list-agents
node src/cli.ts check-agent claude
node src/cli.ts check-agent codex
node src/cli.ts check-agent dsh
```

### 2. 使用任意 Agent 运行多岛演化
```bash
# Claude Code（无头 -p + --json-schema）
node src/cli.ts run -p nile-3code --agent claude --islands 5 --generations 4

# OpenAI Codex（codex exec --output-schema）
node src/cli.ts run -p nile-3code --agent codex --islands 5 --generations 4

# DeepSeek Harness（dsh --profile headless）
node src/cli.ts run -p nile-3code --agent dsh --islands 5 --generations 4

# 异构混合多岛（5 个岛分别由不同 Agent 驱动）
node src/cli.ts run -p nile-3code \
  --island-agents claude,codex,dsh,claude_sonnet,codex \
  --synthesis-agent claude --generations 4

# 跨 Agent 断点续跑（例如把 Antigravity 跑完第 4 代的目录交给 Codex 续跑第 5~6 代）
node src/cli.ts run -p nile-3code --agent codex \
  --resume results/nile-3code/official_5i_4g_60s --generations 6

# 查看报告 / 将冠军提升到目标源码文件
node src/cli.ts report results/nile-3code/<run_name>
node src/cli.ts promote results/nile-3code/<run_name>
```

### 3. 在 Antigravity 内通过 `run_workflow` 运行
直接以 `antigravity/workflow.py` 为入口运行（底层完全调用 `node src/cli.ts step ...`，与 CLI 共享同一套状态与评测逻辑）：
```json
{
  "problem": "nile-3code",
  "num_islands": 5,
  "generations": 4,
  "eval_full_budget": 60.0,
  "eval_seeds": "101,202",
  "model": "inherit"
}
```

### 4. 单次评测与映射校验（你乐三码）
```bash
# 评测当前冠军（60s 严格单核）
node problems/nile-3code/evaluate.ts --time-budget 60 --seeds 101,202 --threads 1

# 评测原始简单 SA 基线
node problems/nile-3code/evaluate.ts --algorithm problems/nile-3code/solver/src/baseline_sa.rs --time-budget 5 --seeds 101 --threads 1

# 独立校验映射文件
node problems/nile-3code/evaluate.ts --verify-only results/nile-3code/best_mapping.txt
```

---

## 扩展新的输入方案优化问题（`problems/<scheme>/`）

设计一个新问题（例如：**四码/五码字词方案**、**字根键位 + 多拆分择优耦合**、**动态拆字选根**、**选重 + 码长 + 当量手感复合目标**）只需三步：

1. **编写 `problem.json`**：填写 `ime` 块声明码长范围（`codeLength`）、决策变量及相互耦合关系（`decisionVariables`：`element_key_mapping` / `split_choice` / `root_selection` / `coding_rule`）、目标构成（`objectives`：`collisions` / `weighted_collisions` / `code_length` / `ergonomics`）与约束，并配置 `objective`（主指标与平局决胜）、`mapElites`、`coachingRules` 与 `islands`。
2. **编写问题专属 `evaluate.ts`**：直接复用 [src/rust-runner.ts](./src/rust-runner.ts) 的 `compileRustSolver` / `runRustSolverSeed` 与 [src/ime-diagnostics.ts](./src/ime-diagnostics.ts) 的 `analyzeCollisions` / `analyzeErgonomics` / `analyzeKeyLoad` / `summarizeTelemetry`，只需实现该方案特有的解格式校验与编码/拆分计算，输出标准 `{ valid, metrics, summary }` JSON。
3. **放入求解器骨架与基线**（如 `solver/src/{main.rs, io.rs, algorithm.rs}`），即可立即用任意 Agent 启动多岛演化。

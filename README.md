# libchai-evolve — 汉字输入方案自适应多岛元演化框架（Meta-Evolve v3）

面向**汉字输入方案离散优化**的方案无关自适应多岛元演化框架（零外部依赖原生 TypeScript，Bun 直接运行）。

---

## 核心理念：问题与求解手段彻底解耦 + 自适应元演化

传统代码演化框架往往需要在问题配置里硬编码初始 baseline、岛屿范式、启发式提示和领域诊断脚本。在 **libchai-evolve v3（Meta-Evolve）** 中：

1. **`problems/<方案名>/` 只定义「问题是什么」与「给定一个解如何客观打分」**：
   - **零代码模板**：仅包含数学问题说明（`PROBLEM.md`）、原始数据（`data/`）、极简 `problem.json` 与不可变纯评分模块（`score.ts`），无需为新问题编写任何 Rust/I/O 壳代码；
   - 算法编译、严格单核墙钟运行、多种子聚合与摘要生成全部由框架层统一承担（`src/verifier.ts` / `bun src/cli.ts verify`）；
   - **不要求预置 baseline、不写死岛屿范式、不内置启发式教练或领域诊断**，彻底杜绝将某个具体方案的历史技巧泄露到问题定义中。
2. **所有求解资产均由 Agent 框架从零自主构建并共演化（存放在 `run_dir/`）**：
   - **阶段 0A（Scout Agent）**：面对全新输入方案，自动编写分析脚本侦察组合数学结构、沉淀活体研究笔记 `knowledge/insights.md`、编写只读自建诊断工具 `tools/diagnose.ts`（与官方 `score.ts` 严格物理隔离），并规划正交初始岛屿与待探索假说队列（`hypotheses_backlog`）；
   - **阶段 0B（Bootstrap Agent）**：无预置基线时，从零写出干净可验证的初始单核 Rust 求解器；
   - **每代 Meta-Director 元反思**：站在全局视角审计配对多种子进步、3 维帕累托前沿（主目标 × 代码紧凑度 × 跨种子极差）与新颖度，动态更新 `insights.md`、`tools/diagnose.ts`、`shared/` 共享内核参考以及 `islands.json`（深化 / 指派瘦身消融 / 淘汰换血）。
3. **双终极目标统一复用（`--goal algorithm` & `--goal solution`）**：
   - **`--goal algorithm`（冷启动算法探索，默认）**：在固定单次时间与单核资源下公平评测冷启动求解算法，支持固定代数（`--mode fixed -g N`）与自适应模式（`--mode adaptive`，停滞时自动触发强制范式换血 + 瘦身消融，穷尽后转入最终双路融合）。
   - **`--goal solution`（限定总资源寻找极致最优解）**：给定总 CPU 核数（`--cores`）与总墙钟时间预算（`--wall-budget`，如 `1h` / `24h`），启用**双轨共演化引擎**——前台多岛持续演化新算法与针对当前最优解残余瓶颈的深水破壁精修器（支持 `--init` 热启动）；后台进程级多核求解工厂（`SolutionFoundry`）在多样化精英解池（`SolutionPool`）上全程无缝刷解、零 CPU 空转，并在最后冲刺窗口拉满全部核心直到预算耗尽。
   - **独立多核求解（`solve` 子命令）**：可直接导入已有演化运行目录或任意候选算法集合，不调用 Agent，纯多核解池协同求解。
4. **跨 Agent 即插即用**：通过 [agents.json](./agents.json) 统一调度 **Claude Code (`claude`)**、**OpenAI Codex (`codex`)**、**DeepSeek Harness (`dsh`)**、**Antigravity (`run_workflow`)** 或自定义 CLI Agent，支持异构混跑与跨 Agent 断点续跑。

---

## 目录结构

```text
libchai-evolve/
├── AGENTS.md                         # 面向维护 Agent 的规范与铁律
├── package.json                      # 零外部依赖 ESM 工程（Bun 原生执行 .ts）
├── agents.json                       # 统一 Agent 后端配置（claude / codex / dsh / antigravity / custom）
├── src/                              # 方案无关元演化核心框架（纯 TypeScript）
│   ├── types.ts                      # 核心类型（极简 ProblemConfig、GenerationAudit、HypothesisItem 等）
│   ├── problem.ts                    # 极简问题加载器、行数硬上限与合规策略、默认 MAP-Elites 轴
│   ├── ime-diagnostics.ts            # 可复用输入法基础诊断原语（任意码长选重、手感、遥测）
│   ├── rust-runner.ts                # 通用单文件 Rust 求解器隔离直编、异步执行、可选 --init 热启动与超时强杀
│   ├── verifier.ts                   # 框架级算法验证引擎（编译运行 -> 调用问题 score.ts -> 多种子并行聚合）
│   ├── solution-pool.ts              # 方案无关的多样化精英解池（确定性拥挤替换 + 官方验算 + 墙钟收敛轨迹）
│   ├── solution-foundry.ts           # 进程级多核协同解池求解工厂（UCB 组合调度 + 冷/热混合 + 全核冲刺）
│   ├── archive.ts                    # 持久化 IslandDB（state.json/islands.json）、3D 帕累托与双目标报告
│   ├── prompts.ts                    # 方案无关双目标提示词（Scout / Bootstrap / Island / Breaker / Meta / Synthesis）
│   ├── evaluator.ts                  # 官方级联验证器 + 解池自动吸收 + 自建 tools/diagnose.ts 隔离执行器
│   ├── backends.ts                   # Claude Code / Codex / DSH / Custom CLI 后端（含 Windows/DSH 稳健适配）
│   ├── engine.ts                     # Meta-Evolve 双目标主循环（算法演化 / 双轨极限求解 / 独立多核 solve）
│   └── cli.ts                        # 命令行入口（含 verify / score / run / solve / report / step 等子命令）
├── antigravity/
│   └── workflow.py                   # 极薄 Antigravity `run_workflow` 桥接脚本（全仓库唯一 Python 文件）
├── problems/
│   └── nile/                         # 零先验零模板基准问题：你乐三码（仅含 PROBLEM.md、problem.json、data/、score.ts）
└── results/<problem>/<run_name>/     # 运行目录（含 knowledge/、tools/、shared/、islands.json、EVOLUTION_REPORT.md）
```

---

## 快速使用

```bash
# 查看已注册问题与 Agent 状态
bun src/cli.ts list-problems
bun src/cli.ts list-agents

# 验证单个候选求解器或单独对解文件打分
bun src/cli.ts verify nile --algorithm <path/to/solver.rs> --time-budget 10 --seeds 101,202
bun src/cli.ts score nile <path/to/mapping.txt>

# 目标 1：冷启动单核算法公平演化（默认 --goal algorithm）
bun src/cli.ts run -p nile --goal algorithm --mode adaptive --islands 4 --min-generations 3 --max-generations 7 --agent claude

# 目标 2：限定总算力（如 16 核 × 1 小时）从零双轨共演化寻找极致最优解
bun src/cli.ts run -p nile --goal solution --cores 16 --wall-budget 1h --islands 4 --agent dsh

# 独立多核解池协同求解（复用已有演化运行的精英算法组合，不消耗 Agent token）
bun src/cli.ts solve nile --from-run results/nile/<run_name> --cores 16 --wall-budget 1h

# 固定代数算法演化
bun src/cli.ts run -p nile --goal algorithm --mode fixed --islands 4 --generations 4 --agent codex

# 跨 Agent 断点续跑 / 查看演化报告
bun src/cli.ts run -p nile --agent dsh --resume results/nile/<run_name>
bun src/cli.ts report results/nile/<run_name>
```

在 Antigravity 中通过 `run_workflow` 运行 `antigravity/workflow.py`（完整支持 `.clock/` 实时倒计时、阶段限时保护、双目标 `--goal algorithm / solution` 与独立 git worktree）：

```json
{
  "problem": "nile",
  "goal": "solution",
  "wall_budget": "1h",
  "cores": 16,
  "mode": "adaptive",
  "num_islands": 4,
  "model": "inherit"
}
```

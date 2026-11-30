# libchai-evolve — 汉字输入方案自适应多岛元演化框架（Meta-Evolve v3）

面向**汉字输入方案离散优化**的方案无关自适应多岛元演化框架（零外部依赖原生 TypeScript，Node.js 24 直接运行）。

---

## 核心理念：问题与求解手段彻底解耦 + 自适应元演化

传统代码演化框架往往需要在问题配置里硬编码初始 baseline、岛屿范式、启发式提示和领域诊断脚本。在 **libchai-evolve v3（Meta-Evolve）** 中：

1. **`problems/<方案名>/` 只定义「问题是什么」与「客观如何验解」**：
   - 仅包含数学问题说明（`PROBLEM.md`）、原始数据（`data/`）、极简 `problem.json`、不可变客观验证器（`verify.ts`）与求解器只读 I/O 壳（`main.rs`、`io.rs`）；
   - **不要求预置 baseline、不写死岛屿范式、不内置启发式教练或领域诊断**，彻底杜绝将某个具体方案的历史技巧泄露到问题定义中。
2. **所有求解资产均由 Agent 框架从零自主构建并共演化（存放在 `run_dir/`）**：
   - **阶段 0A（Scout Agent）**：面对全新输入方案，自动编写分析脚本侦察组合数学结构、沉淀活体研究笔记 `knowledge/insights.md`、编写只读自建诊断工具 `tools/diagnose.ts`（与官方 `verify.ts` 严格物理隔离），并规划正交初始岛屿与待探索假说队列（`hypotheses_backlog`）；
   - **阶段 0B（Bootstrap Agent）**：无预置基线时，从零写出干净可验证的初始单核 Rust 求解器；
   - **每代 Meta-Director 元反思**：站在全局视角审计配对多种子进步、3 维帕累托前沿（主目标 × 代码紧凑度 × 跨种子极差）与新颖度，动态更新 `insights.md`、`tools/diagnose.ts`、`shared/` 共享内核参考以及 `islands.json`（深化 / 指派瘦身消融 / 淘汰换血）。
3. **自适应代数与固定代数双模式**：
   - 支持用户显式指定固定代数（`--mode fixed -g N`）；
   - 支持自适应模式（`--mode adaptive`，默认）：当连续停滞时先触发**强制范式换血 + 瘦身消融**，若换血后依然无统计显著进展且新颖度耗尽，则自动收敛转入最终双路融合（正交综合 + 极简消融重铸）。
4. **跨 Agent 即插即用**：通过 [agents.json](./agents.json) 统一调度 **Claude Code (`claude`)**、**OpenAI Codex (`codex`)**、**DeepSeek Harness (`dsh`)**、**Antigravity (`run_workflow`)** 或自定义 CLI Agent，支持异构混跑与跨 Agent 断点续跑。

---

## 目录结构

```text
libchai-evolve/
├── AGENTS.md                         # 面向维护 Agent 的规范与铁律
├── package.json                      # 零外部依赖 ESM 工程（Node 24 原生执行 .ts）
├── agents.json                       # 统一 Agent 后端配置（claude / codex / dsh / antigravity / custom）
├── src/                              # 方案无关元演化核心框架（纯 TypeScript）
│   ├── types.ts                      # 核心类型（极简 ProblemConfig、GenerationAudit、HypothesisItem 等）
│   ├── problem.ts                    # 极简问题加载器、行数硬上限与合规策略、默认 MAP-Elites 轴
│   ├── ime-diagnostics.ts            # 可复用输入法基础诊断原语（任意码长选重、手感、遥测）
│   ├── rust-runner.ts                # 通用 Rust 求解器临时目录隔离直编、严格单核执行与墙钟超时
│   ├── archive.ts                    # 持久化 IslandDB（state.json/islands.json）、3D 帕累托与配对显著性检验
│   ├── prompts.ts                    # 5 类方案无关提示词（Scout / Bootstrap / Island / Meta-Director / Synthesis）
│   ├── evaluator.ts                  # 官方级联验证器 + 自建 tools/diagnose.ts 隔离执行器
│   ├── backends.ts                   # Claude Code / Codex / DSH / Custom CLI 后端
│   ├── engine.ts                     # Meta-Evolve 状态机主循环与步进 step 协议
│   └── cli.ts                        # 命令行入口
├── antigravity/
│   └── workflow.py                   # 极薄 Antigravity `run_workflow` 桥接脚本（全仓库唯一 Python 文件）
├── problems/
│   └── nile-3code/                   # 零先验基准问题：你乐三码（仅含数学定义、数据、I/O 壳与客观 verify.ts）
└── results/<problem>/<run_name>/     # 运行目录（含 knowledge/、tools/、shared/、islands.json、EVOLUTION_REPORT.md）
```

---

## 快速使用

```bash
# 查看已注册问题与 Agent 状态
node src/cli.ts list-problems
node src/cli.ts list-agents

# 自适应零基线演化（由 Scout 自主侦察、Bootstrap 冷启动、Meta-Director 动态换血与自适应收敛）
node src/cli.ts run -p nile-3code --mode adaptive --islands 4 --min-generations 3 --max-generations 7 --agent claude

# 固定代数演化
node src/cli.ts run -p nile-3code --mode fixed --islands 4 --generations 4 --agent codex

# 跨 Agent 断点续跑 / 查看演化报告
node src/cli.ts run -p nile-3code --agent dsh --resume results/nile-3code/<run_name>
node src/cli.ts report results/nile-3code/<run_name>
```

在 Antigravity 中通过 `run_workflow` 运行 `antigravity/workflow.py`（完整支持在独立 git worktree 中以 `Cwd` 运行）：
```json
{
  "problem": "nile-3code",
  "mode": "adaptive",
  "num_islands": 4,
  "min_generations": 3,
  "max_generations": 7,
  "refresh_patience": 2,
  "stop_patience": 2,
  "max_refreshes": 1,
  "eval_full_budget": 60.0,
  "eval_seeds": "101,202,303,404",
  "max_eval_concurrency": 4,
  "model": "inherit"
}
```

# AGENTS.md — libchai-evolve 维护指南

本文档面向参与维护和扩展 **libchai-evolve**（`hanzi-chai/libchai-evolve`）的 Coding Agent。

## 1. 语言与编写规范（重要）

- **注释、文档与描述尽量使用中文，少使用英文**：
  - 所有代码注释（TypeScript / Rust / Python）、文档（`README.md`、`PROBLEM.md`）、问题配置文件中的 `title` / `description` / `mission` / `keyIdeas` / `coachingRules.message`、CLI 帮助文案、运行日志说明以及 Git 提交信息，均优先使用清晰简洁的**中文**。
  - 仅在必要处保留英文：代码标识符（函数/类型/字段/文件名）、命令行参数名、JSON 协议键名，以及行业通行专有名词（如 `Rust`、`TypeScript`、`SIMD`、`CSR`、`ALNS`、`Tabu`、`GLS`、`MAP-Elites`、`L1 Cache` 等）。
- 遵循零外部依赖优先原则：框架层（`src/`）与评测层（`problems/*/evaluate.ts`）使用 **Node.js 24 原生 TypeScript** 与标准库实现，不引入不必要的 npm 依赖；求解器层使用纯 `std` Rust，不引入外部 crate。

## 2. 项目定位与抽象边界

**libchai-evolve** 是面向**汉字输入方案离散优化**的多岛 Agent 算法演化框架（不是与输入方案无关的通用代码优化器）：

- **覆盖的问题定义空间**：
  - 不同码长（3 / 4 / 5+ 码，支持分码长独立判重或跨码长简码/前缀耦合）；
  - 不同优化变量及其耦合（字根/元素键位映射、多拆分方案择优、动态拆分中的字根集选取、取码/简码规则参数等）；
  - 不同优化目标及复合加权目标（无权/字频加权选重、平均码长、按键手感当量/同指率/左右手交替率、键位均衡等）。
- **核心价值**：针对具体输入方案的组合数学结构，自动演化出**专属的高速严格单核 Rust 求解器**，并通过输入法领域专属的诊断反馈闭环（分码长选重、重码桶、高冲突元素、手感热对、吞吐与停滞率）驱动跨岛算法发现与融合。
- **技术栈约束**：
  - 所有性能无关的编排、诊断与评测代码一律使用 **TypeScript**（Node.js 22.18+ / 24+ 直接运行 `.ts`，遵守 `erasableSyntaxOnly` 与 `verbatimModuleSyntax`，相对导入带 `.ts` 后缀，类型导入用 `import type`）。
  - 仅在绝对必要处保留 Python：目前全仓库唯一 Python 文件为 [antigravity/workflow.py](./antigravity/workflow.py)（因 Antigravity `run_workflow` 协议要求运行 Python 编排脚本，且其内部只做薄桥接，严禁在其中重复演化逻辑）。

## 3. 代码结构速览

- `src/`：核心多岛演化框架（纯 TypeScript）
  - `types.ts`：所有核心类型，含输入方案一等公民结构 `ImeProblemSpec`
  - `problem.ts`：加载 `problems/<name>/problem.json`（或 `problem.ts`）、静态合规检查与诊断教练规则
  - `ime-diagnostics.ts`：可复用输入法诊断库（任意码长无权/加权选重、分码长拆分、键位负荷、手感当量/同指/互击、遥测停滞分析）
  - `rust-runner.ts`：可复用 Rust 求解器临时目录隔离直编、严格单核执行与墙钟超时强杀
  - `archive.ts`：持久化 `IslandDB`（`state.json`）、MAP-Elites 多样性存档、跨岛迁移选择、台账与 `EVOLUTION_REPORT.md` 生成
  - `prompts.ts`：结合 `ImeProblemSpec` 与官方诊断自动构造发散/迁移/融合提示词
  - `evaluator.ts`：级联评估调度器（Stage 1 快筛 → 正式多种子评测）
  - `backends.ts`：可插拔 Agent 后端（`claude`、`codex`、`dsh`、`custom`、`antigravity`），从 `agents.json` / `agents.ts` 加载
  - `engine.ts`：演化主循环与面向外部编排器的 `step` 步进协议
  - `cli.ts`：命令行入口（`list-problems` / `list-agents` / `check-agent` / `run` / `report` / `promote` / `step`）
- `antigravity/workflow.py`：Antigravity `run_workflow` 桥接脚本，调用 `node src/cli.ts step ...`
- `agents.json`：统一的多 Agent 后端预设配置
- `problems/<问题名>/`：输入方案优化问题实例目录（当前基准实例为 `problems/nile-3code/` 你乐三码）
- `results/<问题名>/<运行名>/`：运行产出（已被 `.gitignore` 忽略，包含 `state.json`、`EVOLUTION_REPORT.md`、各代候选与冠军存档）

## 4. 关键铁律（修改代码时务必遵守）

1. **求解器严格单核串行**：无论是探索阶段还是最终验收，所有 Rust 求解器均限定 `--threads 1`，禁止使用 `std::thread` / `thread::spawn` / `thread::scope`（由 `problem.json` 的 `policy.forbiddenPatterns` 静态拦截）。
2. **评测底座不可篡改**：在算法演化运行中，各问题的 `data/`、`evaluate.ts` 与求解器 I/O 壳（`main.rs`、`io.rs`）对演化 Agent 视为只读；新增问题时必须保证独立评测器能从求解器输出文件独立校验全部硬约束并重算精确目标值。
3. **跨 Agent 兼容性**：任何修改 `state.json` 或 `step` 协议的改动，必须同时保持 CLI 模式（`claude` / `codex` / `dsh` / `custom`）与 `antigravity/workflow.py` 兼容，确保同一 `run_dir` 可以跨 Agent 断点续跑。
4. **复用输入法公共原语**：新增 `problems/<新方案>/evaluate.ts` 时，优先直接复用 `src/rust-runner.ts` 与 `src/ime-diagnostics.ts`，避免在各问题目录重复实现编译、超时、重码或手感分析逻辑。

## 5. 常用验证命令

修改框架或问题配置后，提交前请至少执行以下检查：

```bash
# 检查问题列表与 Agent 后端配置
node src/cli.ts list-problems
node src/cli.ts list-agents

# 验证你乐三码 TypeScript 评测器（短预算冒烟 + 映射校验）
node problems/nile-3code/evaluate.ts \
  --algorithm problems/nile-3code/solver/src/baseline_sa.rs \
  --time-budget 1 --seeds 101 --threads 1
```

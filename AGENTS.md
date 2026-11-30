# AGENTS.md — libchai-evolve 维护指南（Meta-Evolve v3）

本文档面向参与维护和扩展 **libchai-evolve**（`hanzi-chai/libchai-evolve`）的 Coding Agent。

## 1. 语言与编写规范（重要）

- **注释、文档与描述尽量使用中文，少使用英文**：
  - 所有代码注释（TypeScript / Rust / Python）、文档（`README.md`、`PROBLEM.md`）、问题配置文件中的 `title` / `description`、提示词、CLI 帮助文案、运行日志说明以及 Git 提交信息，均优先使用清晰简洁的**中文**。
  - 仅在必要处保留英文：代码标识符（函数/类型/字段/文件名）、命令行参数名、JSON 协议键名，以及行业通行专有名词（如 `Rust`、`TypeScript`、`SIMD`、`CSR`、`ALNS`、`Tabu`、`GLS`、`MAP-Elites`、`L1 Cache` 等）。
- 遵循零外部依赖优先原则：框架层（`src/`）与验证层（`problems/*/verify.ts`）使用 **Node.js 24 原生 TypeScript** 与标准库实现，不引入不必要的 npm 依赖；求解器层使用纯 `std` Rust，不引入外部 crate。

## 2. 问题与求解手段的严格边界（核心铁律）

**libchai-evolve v3** 的目标是：给定任意全新的汉字输入方案优化问题，具备足够智力的 Agent 能从零开始自主侦察、冷启动、构建诊断工具、动态更新岛屿与知识库，直到演化自然收敛。

- **`problems/<方案名>/` 只定义「问题是什么」和「如何客观验解」**：
  - 仅包含 `PROBLEM.md`、`problem.json`、`data/`、只读客观验证器 `verify.ts` 以及求解器只读 I/O 壳（如 `solver/src/{main.rs, io.rs}`）；
  - **严禁**把具体方案的历史求解技巧、启发式提示、手工岛屿阵容或领域特化诊断写死在 `problems/` 或框架 `src/` 提示词里；
  - `baselineFile`、`islands`、`coachingRules` 均非必需；如果某次实验效果不理想，**只能改进方案无关的演化框架机制**（如探索/消融/迁移/元反思/自适应停止机制），不得向框架或问题定义注入个案先验！
- **所有求解期资产全部沉淀在 `run_dir/` 下并可共演化**：
  - `run_dir/knowledge/insights.md`：Scout 初始化、Meta-Director 每代更新的活体科学笔记；
  - `run_dir/tools/diagnose.ts`：Agent 自建并迭代的只读诊断脚本（与官方 `verify.ts` 严格物理隔离，绝不影响官方评分）；
  - `run_dir/shared/`：Meta-Director 提炼的共享轻量内核参考；
  - `run_dir/islands.json`：动态演化的活跃岛屿、淘汰谱系与 `hypotheses_backlog`。

## 3. 技术栈与关键铁律

1. **求解器严格单核串行**：所有 Rust 求解器均限定 `--threads 1`，禁止使用 `std::thread` / `thread::spawn` / `thread::scope`（静态拦截）。
2. **官方验证底座不可篡改**：各问题的 `data/`、`verify.ts`、`PROBLEM.md`、`problem.json` 与求解器 I/O 壳（`main.rs`、`io.rs`）对演化 Agent 严格只读；官方验证器必须从求解器输出文件独立核验全部硬约束并重算精确目标值。
3. **仅保留唯一 Python 文件**：全仓库仅 `antigravity/workflow.py` 使用 Python（Antigravity `run_workflow` 协议要求），且仅做薄桥接调用 `node src/cli.ts step ...`，并优先以 `Path.cwd().resolve()` 解析仓库根目录以支持 git worktree。
4. **反膨胀与防过拟合**：框架级默认代码行数软/硬上限（`2200 / 3500`）、多种子配对显著性检验、3 维帕累托前沿追踪（主目标 × 代码行数 × 跨种子极差）与 MAP-Elites 真实抽样迁移均在框架层统一实现。

## 4. 常用验证命令

```bash
node src/cli.ts list-problems
node src/cli.ts list-agents
node src/cli.ts --help
```

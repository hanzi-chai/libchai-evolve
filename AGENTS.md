# AGENTS.md — libchai-evolve 维护指南（Meta-Evolve v3）

本文档面向参与维护和扩展 **libchai-evolve**（`hanzi-chai/libchai-evolve`）的 Coding Agent。

## 1. 语言与编写规范（重要）

- **注释、文档与描述尽量使用中文，少使用英文**：
  - 所有代码注释（TypeScript / Rust / Python）、文档（`README.md`、`PROBLEM.md`）、问题配置文件中的 `title` / `description`、提示词、CLI 帮助文案、运行日志说明以及 Git 提交信息，均优先使用清晰简洁的**中文**。
  - 仅在必要处保留英文：代码标识符（函数/类型/字段/文件名）、命令行参数名、JSON 协议键名，以及行业通行专有名词（如 `Rust`、`TypeScript`、`SIMD`、`CSR`、`ALNS`、`Tabu`、`GLS`、`MAP-Elites`、`L1 Cache` 等）。
- 遵循零外部依赖优先原则：框架层（`src/`）与问题评分层（`problems/*/score.ts`）使用 **Bun 原生 TypeScript** 与标准库实现，不引入不必要的外部依赖；Rust 求解器使用标准库，并可直接使用框架提供的 `serde_json` 与 `serde` 派生宏读写 JSON。

## 2. 问题与求解手段的严格边界（核心铁律）

**libchai-evolve v3** 的目标是：给定任意全新的汉字输入方案优化问题，具备足够智力的 Agent 能从零开始自主侦察、冷启动、构建诊断工具、动态更新岛屿与知识库，直到演化自然收敛。

- **`problems/<方案名>/` 只定义「问题是什么」和「给定一个解如何客观打分」**：
  - **零模板无壳**：必需文件为 `PROBLEM.md` 与只读纯评分模块 `score.ts`（仅实现约束校验与目标/统计量计算，有效解统一返回 `objectives: Record<string, number>`），不预置求解器 `main.rs` / `io.rs` 模板代码；
  - 框架仅通过 `--problem-dir` 告知求解器问题目录。方案在 `PROBLEM.md` 中说明如何读取所需数据，评分器自行加载数据。
  - 完整单文件求解器（CLI 参数解析、数据加载、求解与解文件写出）由演化阶段自主编写并共演化；算法编译、单核外部墙钟执行、多种子调度与报告聚合统一由框架层 `src/verifier.ts` 承担；
  - **严禁**把具体方案的历史求解技巧、启发式提示、手工岛屿阵容或领域特化诊断写死在 `problems/` 或框架 `src/` 提示词里；
  - 问题目录不提供演化参数；如果某次实验效果不理想，**只能改进方案无关的演化框架机制**（如探索/消融/迁移/元反思/自适应停止机制），不得向框架或问题定义注入个案先验！
- **所有求解期资产全部沉淀在 `run_dir/` 下并可共演化**：
  - `run_dir/knowledge/insights.md`：Scout 初始化、Meta-Director 每代更新的活体科学笔记；
  - `run_dir/tools/diagnose.ts`：Agent 自建并迭代的只读诊断脚本（与官方 `score.ts` 严格物理隔离，绝不影响官方评分）；
  - `run_dir/shared/`：Meta-Director 提炼的共享轻量内核参考；
  - `run_dir/imported/`：通过 `--import-runs` 从历史运行客观导入的只读精英解法副本（哈希去重、经策略检查）；
  - `run_dir/islands.json`：动态演化的活跃岛屿、淘汰谱系与 `hypotheses_backlog`。

## 3. 框架设计第一性原理（反膨胀铁律）

任何对 `src/` 的改动都必须能由以下五条方案无关的第一性原理推出，或经真实对照实验验证；**严禁堆砌拍脑袋的多项经验权重补丁或特定问题先验**：

1. **统一 $C$ 核零过载调度**：思考期工厂用 `C - 1` 核，官方验证期工厂软让核至 `0` 核、验证用单一全局 `Semaphore(C)` 锁死并发 Rust 进程数 `≤ C`。
2. **连续共演化节律**：每代执行「演化 → 官方校准 → 自适应全核波次收割（破纪录自动延展，实测战绩回写档案）→ Meta-Director 反思」，保障终极融合与精简冲刺尾窗。
3. **冷/热解耦的对数时间阶梯（$R_k = 60 \cdot 2^k$ 秒）**：每个算法独立维护 `coldLevel` / `warmLevel` 与冷却期，多臂调度只保留核心 4 项（近期回报 + 近期热启严改率 + 质量逼近分 + UCB），停滞时自动升档并转向长程探索与跨盆地重组。
4. **零领域对称性假设的多样性守恒**：解池仅用通用原始结构距离 + **谱系根追踪（`rootBasinId`）+ 单盆地席位封顶（`maxPerBasin`）**，严禁假设 $S_n$ 置换对称性或特定商空间结构。
5. **零知识前提下的跨运行双产物学习（`--import-runs`）**：每次运行均从零建立独立知识与诊断，同时支持从任意多个历史运行客观导入经官方验算的「解」与哈希去重的精英「解法」。

## 4. 技术栈与关键铁律

1. **求解器严格单核串行**：所有 Rust 求解器均限定 `--threads 1`，禁止使用 `std::thread` / `thread::spawn` / `thread::scope`（静态拦截，除非显式启用 `--allow-multithread`）。
2. **官方验证底座不可篡改**：各问题的冻结输入、`score.ts`、`PROBLEM.md` 对演化 Agent 严格只读；官方评分模块必须从求解器输出文件独立核验全部硬约束并重算精确目标值，时间预算以框架外部墙钟与硬超时强杀为唯一权威裁判。
3. **仅保留唯一 Python 文件**：全仓库仅 `antigravity/workflow.py` 使用 Python（Antigravity `run_workflow` 协议要求），且仅做薄桥接调用 `bun src/cli.ts step ...`，并优先以 `Path.cwd().resolve()` 解析仓库根目录以支持 git worktree。
4. **反膨胀与防过拟合**：框架级默认代码行数软/硬上限（`2200 / 3500`）、多种子配对显著性检验、算法帕累托前沿追踪（各目标均值、跨种子极差、代码行数与评估吞吐）与跨岛同质化审计均在框架层统一实现。

## 5. 常用验证命令

```bash
bun src/cli.ts list-problems
bun src/cli.ts list-agents
bun src/cli.ts --help
```

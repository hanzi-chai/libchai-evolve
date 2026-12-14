# libchai-evolve

给定问题、CPU 核数和墙钟时限，框架持续生成、验证和改进单核 Rust 求解器，保存截止前通过官方评分的非支配解。Bun 负责调度，问题目录提供数据、约束和客观评分。算法、诊断工具和笔记由 Agent 在每次运行中建立。

## 安装

在调用项目中从 npm 安装。运行框架需要 Bun，编译候选求解器需要 Cargo 和 `rustc`。首次编译时 Cargo 按锁文件准备并缓存 `serde_json` 和支持派生宏的 `serde`，演化还需要所选 Agent 后端。

```bash
npm install -D libchai-evolve
npx libchai-evolve --help
```

开发时也可安装本地源码目录或 `npm pack` 生成的 `.tgz`。包提供 CLI 和默认 Agent 预设。框架优先读取当前项目的 `agents.ts` 或 `agents.json`，也接受 `--agents-config`。结果写入当前项目的 `results/`。

## 启动与恢复

下面以调用项目的 `./problems/my-problem` 为例。按「接入问题」准备该目录，或把命令中的路径换成你的问题目录。源码仓库里的 [你乐三码](./problems/nile/PROBLEM.md) 可用 `bun src/cli.ts list-problems` 查看。

```bash
npx libchai-evolve list-problems
npx libchai-evolve list-agents

# 从零求解
npx libchai-evolve run -p ./problems/my-problem --run-name first-run --cores 12 --wall-budget 2h --agent codex

# 在已有运行的基础上启动新运行，仍从头建立诊断与笔记
npx libchai-evolve run -p ./problems/my-problem --run-name next-run --cores 12 --wall-budget 2h --agent codex \
  --import-runs ./results/my-problem/first-run

# 续跑或重新生成报告
npx libchai-evolve run -p ./problems/my-problem --resume ./results/my-problem/first-run --agent codex
npx libchai-evolve report ./results/my-problem/first-run
```

`--island-agents` 接收逗号分隔的 Agent 名单，`--meta-agent` 指定侦察与反思使用的 Agent。可用后端见 [agents.json](./agents.json)。使用 `npx libchai-evolve --help` 查看完整参数。

## 目标向量和软参考值

评分器用 `objectives: Record<string, number>` 返回具名目标。一个和多个目标使用同一套演化、验证、解池和报告流程。默认最小化全部目标。`--targets` 可选取本轮关心的维度、声明最大化方向，并给 Agent 提供期望量级。

```bash
npx libchai-evolve run -p ./problems/my-problem --targets cost=100,quality:max=80 --agent codex
npx libchai-evolve score ./problems/my-problem ./solution.json --targets cost=100,quality:max=80
```

官方评分器先核验硬约束，再按原始单位计算各目标。每个种子的实际解独立进入比较。如果另一个解在所有目标上都不差且至少一项更好，前者就被支配。相同向量保留一个代表。参考值只影响 Agent 对取舍的判断。

完整的实测前沿保存在运行目录的 `solutions/pool.json` 的 `frontier` 中。热启动池有容量上限，完整前沿逐次更新。验证报告列出逐种子向量、实测前沿和主预算种子的逐维均值。各岛可以围绕不同折中演化。收尾时有多个可选点，Meta Agent 从最终前沿推荐一个解，成功推荐时 `recommendation` 保存解 ID 和理由。`champion/solution.json` 是当前代表解。

## 运行过程

1. Scout 读取问题说明与数据，提出初始岛屿并建立只读诊断。Bootstrap 生成能接受统一命令行参数的求解器。有历史运行时，框架重新评分所导入的解，按源码哈希去重并检查历史求解器。
2. 岛屿并行修改求解器。工厂在 Agent 工作期间使用最多 `C − 1` 核，在官方验证期让核。框架以单核外部墙钟校准冷启和热启结果；记录冷、热起点及不同预算下的收益。时间阶梯为 `Rk = 60 × 2^k` 秒。
3. 工厂按实际表现选用求解器；各岛接受其他岛的产物、历史成绩与诊断结果。解池按原始决策的结构距离及父子谱系管理席位。独立冷解与热启父子解的实测距离用于校准邻域，同一谱系有席位上限。
4. 在剩余墙钟内进行反思、收割、融合或全核冲刺。最终前沿的每个解均由评分器重新验算。比较改动时，使用相同总墙钟、核数、输入与起点，记录已验算前沿随墙钟变化的轨迹。

## 结果与工具

运行目录默认位于 `results/<问题>/<运行名>/`。各轮校准向量、目标配置和来源写入问题目录下的 `experiments.jsonl` 台账。

| 位置                                           | 内容                                                                                     |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `EVOLUTION_REPORT.md`                          | 实测解前沿、发现时间与算法贡献                                                           |
| `champion/`                                    | 前沿代表解与来源记录，解统一保存为 `solution.json`                                       |
| `solutions/`                                   | 验算后的解快照、谱系与活跃精英池                                                         |
| `trials.sqlite`                                | 正式验证和工厂共用的逐次试验记录，包含求解器、种子、起点、预算、实耗、得分及是否刷新纪录 |
| `gen_*/`                                       | 各代候选源码、Agent 结论与官方验证记录                                                   |
| `foundry/`                                     | 工厂的运行统计与求解器产物                                                               |
| `knowledge/`、`tools/`、`shared/`、`imported/` | 运行内笔记、诊断、共享参考和导入的源码                                                   |

```bash
# 独立复算任意解
npx libchai-evolve score ./problems/my-problem ./results/my-problem/first-run/champion/solution.json

# 单核验证一个候选；--time-budget 取对数阶梯编号，0 表示 60 秒
npx libchai-evolve verify ./problems/my-problem --algorithm ./solver.rs --time-budget 0 --seeds 101,202

# 复用历史运行的求解器和解池，全部算力用于求解
npx libchai-evolve solve ./problems/my-problem --from-run ./results/my-problem/first-run --cores 12 --wall-budget 30m
```

## Antigravity

在项目根目录用 `run_workflow` 运行 [workflow.py](./antigravity/workflow.py)。安装后脚本位于 `node_modules/libchai-evolve/antigravity/workflow.py`。Python 将宿主的 `agent` 调用接入 CLI 的 `step run`，阶段顺序、并发、超时、检查点与收尾共用 TypeScript 主循环。

```json
{
  "problem": "./problems/my-problem",
  "cores": 12,
  "wall_budget": "2h",
  "num_islands": 4,
  "model": "inherit"
}
```

## 接入问题

问题可以位于任意目录，用 `-p ./路径` 传入。放在当前项目的 `problems/<名称>/` 下时，也可用目录名运行或通过 `list-problems` 发现。

- `PROBLEM.md` 描述决策变量、约束、目标、数据和解格式。第一条一级标题用作 CLI 显示名称。
- `score.ts` 必须默认导出 `evaluate(solution: Solution)`，也可以提供命名导出供其他调用方使用。框架只调用默认导出。用 `import type { Solution } from "libchai-evolve"` 引入类型。框架读取 UTF-8 JSON 并传入解析后的解。评分器自行读取冻结数据，可在模块内缓存。
- 框架用 `--problem-dir` 将问题目录的绝对路径传给求解器。需要外部输入时，在 `PROBLEM.md` 中写明相对于问题目录的路径和格式，求解器和评分器各自读取相同的输入。
- 评分器独立核验约束，返回 `{ valid: true, objectives, metrics? }` 或 `{ valid: false, error }`。目标对象至少包含一个有限数值，同一问题的解使用相同的目标名。仅用于观察的数值放在 `metrics` 中。

Scout 根据问题内容自主规划岛屿。Agent 在运行目录中编写单文件 `solver.rs`，并自行建立诊断和研究笔记。求解器接受 `--problem-dir`、`--time-budget`（秒）、`--seed`、`--threads 1`、`--output`、`--meta`，热启动接受 `--init`。输出和热启动解均使用 JSON。在源码仓库中也可用 `bun src/cli.ts` 运行相同的 CLI。

### 可直接交给 Agent 的接入提示词

```text
安装 libchai-evolve 到当前项目。运行 npm install -D libchai-evolve，然后用 npx --no-install libchai-evolve --help 确认命令可用。

请把当前项目中的【问题名、相关文件或问题说明】接入 libchai-evolve。

1. 先阅读项目里的问题说明、数据和现有验算逻辑，确认决策变量、解格式、硬约束和目标公式。如果项目资料无法确定会影响评分的规则，列出具体缺口并向我确认。
2. 在当前项目准备 problems/<问题名>/。PROBLEM.md 写清数据、UTF-8 JSON 解格式、硬约束与目标。如果需要外部数据，写明相对于 --problem-dir 的路径和读取方式。求解器、搜索策略和岛屿方案由演化阶段自行探索。问题目录无需 problem.json。
3. 在 score.ts 中从 libchai-evolve 导入 Solution 类型，默认导出 evaluate(solution: Solution)。框架会把解析好的 JSON 解交给它。评分器自行读取所需数据，独立核验全部硬约束并重算目标。有效解返回 { valid: true, objectives, metrics? }。objectives 为以目标名为键、有限数值为值的对象。非法解返回 { valid: false, error }。
4. 用 npx --no-install libchai-evolve list-problems 确认发现问题，再用 npx --no-install libchai-evolve score <问题目录> <解文件> 验一个已知合法解和一个违反硬约束的解。按需要加上 --targets 指定原始指标、方向与参考值。没有现成样例时，在临时目录用可手算的小样例核对。若原项目已有独立验算器，再对照同一份解的得分。
5. 交付问题目录路径、实际验证结果，以及一条带 -p、--cores、--wall-budget 和 --agent 的可运行演化命令。此提示词的交付范围是接入和验算。
```

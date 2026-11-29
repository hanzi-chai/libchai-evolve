# Nile-Evolve Harness

汉字输入方案三码选重最小化离散优化实验框架（Rust 求解器 + 不可变 Python 评估与诊断底座）。

详细问题定义与数据统计见 [PROBLEM.md](./PROBLEM.md)。

## 目录结构

```text
nile-evolve/
├── 固定字根.txt                 # [只读] 26 个固定字根 -> a..z
├── 动态字根.txt                 # [只读] 184 个动态字根
├── 拆分表.txt                   # [只读] 4,102 个汉字的 2/3 码字根序列
├── PROBLEM.md                   # 正式问题定义、数据结构分析与框架选型说明
├── solver/                      # Rust 求解器工程（纯 std，零外部依赖）
│   ├── Cargo.toml
│   └── src/
│       ├── main.rs              # [只读] CLI、严格计时与输出契约
│       ├── io.rs                # [只读] 数据加载、FastRng 与精确参考计分
│       └── algorithm.rs         # [演化目标] 包含 EVOLVE-BLOCK 的核心求解算法
├── harness/
│   └── evaluate.py              # [只读] 编译、限时执行、独立验分、诊断报告与台账记录
├── evolve/
│   ├── island_evolve_lib.py     # Antigravity 原生多岛演化数据库、MAP-Elites、迁移与报告引擎
│   ├── native_island_workflow.py # Antigravity `run_workflow` 原生多岛演化工作流脚本
│   ├── openevolve_evaluator.py  # OpenEvolve 三阶段级联评估适配器
│   └── openevolve_config.yaml   # OpenEvolve 5 岛屿 MAP-Elites + 级联评估配置
├── autoresearch/
│   └── program.md               # Coding Agent 自主实验（Git 棘轮）操作协议
└── results/                     # 自动生成的实验台账与历史最优解存档
```

## 快速使用

### 1. 运行单次评测（含完整诊断报告）
```bash
# 快速 5 秒测试
python3 harness/evaluate.py --time-budget 5 --seeds 42 --threads 1

# 正式 60 秒多随机种子评测并记录到 results/experiments.tsv
python3 harness/evaluate.py --time-budget 60 --seeds 101,202,303 --threads 1 --record "baseline"
```

### 2. 独立校验任意映射文件
```bash
python3 harness/evaluate.py --verify-only results/best_mapping.txt
```

### 3. 启动方式 A（推荐）：Antigravity 原生多岛演化（无需外部 API Key）
通过 Antigravity 内置的 `run_workflow` 直接编排多个并行 Coding Agent 跨岛演化（5 大算法范式 + 跨岛迁移交叉 + 级联评估 + MAP-Elites 存档 + 最终跨岛融合阶段 + 断点续跑）：

在 Antigravity 对话中直接指示运行 `evolve/native_island_workflow.py`，常用参数如下：
- `num_islands`: 并行岛屿数（默认 `4`，最多内置 5 个差异化范式：`tabu_all26`、`alns_hotspot`、`ejection_kempe`、`memetic_relink`、`tempering_surrogate`）
- `generations`: 演化代数（默认 `3`；第 1 代范式发散，第 2..G 代诊断驱动变异与跨岛迁移）
- `eval_full_budget`: 正式评估时间预算（默认 `60.0` 秒）
- `eval_stage1_budget`: 级联快筛预算（默认 `3.0` 秒，设为 `0` 关闭）
- `eval_seeds`: 正式评测随机种子列表（默认 `[101, 202]`）
- `solver_threads`: 固定为 `1`（探索与最终验收均严格限定单核串行，禁止使用 `std::thread`）
- `include_synthesis_phase`: 是否在末代后执行跨岛大融合（默认 `True`）
- `resume_dir`: 传入已有运行目录（如 `results/native_evolve/run_xxx`）即可断点续跑或追加更多代数

运行结束后可用 CLI 查看演化报告或将冠军代码提升至 `solver/src/algorithm.rs`：
```bash
python3 evolve/island_evolve_lib.py report results/native_evolve/<run_name>
python3 evolve/island_evolve_lib.py promote results/native_evolve/<run_name>
```

### 4. 启动方式 B：OpenEvolve 岛屿程序进化（外部 API 挂机模式）
安装 OpenEvolve 并配置好模型 API Key 后运行：
```bash
# 例如使用 uv 创建独立环境安装 openevolve
uv venv .venv-evolve && source .venv-evolve/bin/activate
uv pip install openevolve

# 配置 API Key（按 openevolve_config.yaml 中选用的模型提供商设置）
export OPENAI_API_KEY="your-api-key"

# 可选：自定义阶段预算与评测种子（求解器严格单核 NILE_THREADS=1）
export NILE_THREADS=1
export NILE_STAGE1_BUDGET=2.0
export NILE_STAGE2_BUDGET=12.0
export NILE_FULL_BUDGET=60.0
export NILE_FULL_SEEDS="101,202"

openevolve-run solver/src/algorithm.rs evolve/openevolve_evaluator.py \
  --config evolve/openevolve_config.yaml \
  --output results/openevolve_run
```

### 5. 启动方式 C：Autoresearch 深度精修
将阶段一最优的 `results/evolve_best/best_algorithm.rs` 复制回 `solver/src/algorithm.rs`，让 Coding Agent 按 `autoresearch/program.md` 进行单核 60 秒预算下的多轮假设驱动深度优化。

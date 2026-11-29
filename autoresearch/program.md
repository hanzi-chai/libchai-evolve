# Nile-Evolve Autoresearch Protocol

本文件是面向自主 Coding Agent（如 Claude Code / Codex / Antigravity / OpenHands 等）的实验手册，用于开展**假设驱动、可复现、高上限**的算法自主探索。

## 1. 铁律与边界（不可违反）

1. **唯一允许修改的文件**：`solver/src/algorithm.rs`（以及你自己的实验笔记）。
2. **严格只读文件**（严禁修改）：
   - `固定字根.txt`、`动态字根.txt`、`拆分表.txt`
   - `harness/evaluate.py`
   - `solver/src/main.rs`、`solver/src/io.rs`、`solver/Cargo.toml`
3. **纯 `std` 单核 Rust**：禁止在 `Cargo.toml` 引入外部 crate；随机数使用 `crate::io::FastRng`；**严格限定单核串行（`--threads 1`），禁止使用 `std::thread` 创建线程**。
4. **严格遵守预算**：在 `config.time_budget_secs - 0.15` 秒前结束搜索并返回，绝不超时。
5. **诚实汇报遥测**：维护 `iterations`、`moves_evaluated` 与 `trajectory`（按时间间隔记录 `(elapsed_secs, best_collisions)`），因为诊断报告会帮你分析瓶颈。

## 2. 评测命令

### 快速假设验证（5 秒或 10 秒）
用于快速筛选新数据结构、新算子、新代理目标：
```bash
python3 harness/evaluate.py --time-budget 10 --seeds 101,202 --threads 1
```

### 正式 60 秒单核评测并记入实验台账
每次有明显突破时，跑完整的 60 秒单核多随机种子评测，并用 `--record` 写入 `results/experiments.tsv`（若刷新全局最优会自动存档到 `results/best_mapping.txt` 和 `results/best_algorithm.rs`）：
```bash
python3 harness/evaluate.py --time-budget 60 --seeds 101,202,303 --threads 1 --record "简述本次改动与假设"
```

## 3. 实验循环（Git 棘轮协议）

每一轮实验严格按以下步骤执行：

1. **读诊断（Diagnose）**：检查上一轮的 `moves_per_sec`、`stagnant_fraction`、`len2_avoidable`、`bucket_histogram`、`top_avoidable_buckets` 和 `top_colliding_roots`。
2. **立假设（Hypothesize）**：明确写出本轮要解决的单一核心瓶颈（例如：“当前 `stagnant_fraction=72%`，说明在后半段陷入局部最优，引入针对重码热点桶的破坏-重建 ALNS 算子”）。
3. **改代码（Implement）**：修改 `solver/src/algorithm.rs`。
4. **跑评测（Benchmark）**：先跑 10s 快测；若无明显退化且方向正确，跑 60s 正式评测并 `--record`。
5. **留或回滚（Keep / Revert）**：
   - 若 `mean_collisions`（正式 60s 多核/单核同配置对比）严格改善，执行 `git add solver/src/algorithm.rs && git commit -m "..."` 固化进度；
   - 若未改善或更差，记录失败原因到实验笔记并 `git checkout -- solver/src/algorithm.rs` 干净回滚，**绝不把无效复杂度堆叠进代码里**。

## 4. 高潜力探索方向清单（供灵感参考）

建议按从底层工程到高层范式的层次系统探索，甚至跨分支对比不同算法家族：

- **方向 A：全 26 键单步精确评估（All-26-Key Evaluation）**
  - 传统 SA 每次只随机试 1 个目标键；但对动态字根 $r$ 遍历其受影响字列表时，可以在一次扫描内同时算出移动 $r$ 到全部 26 个键的精确 $\Delta$（利用预建的按位置分类的紧凑 CSR 数组，甚至只在受影响字中查固定/其余两码）——这意味着 **Tabu Search / Steepest Descent / Gibbs Sampling** 的单步效率可以提升一个数量级！
- **方向 B：内存布局与微架构极致优化**
  - 把 `Problem` 转为紧凑平铺的 CSR 结构（`u16`/`u32`）、按字根在条目中的出现位置（pos0/pos1/pos2/重复出现）特化分支，消除 `Vec<Vec<usize>>` 指针追逐，让计数数组 `u16[18252]` 常驻 L1 Cache。
- **方向 C：突破“选重高原”的代理目标函数**
  - 真实目标 `sum(max(0, c-1))` 在很多邻域移动上 $\Delta=0$。探索：
    - 平方惩罚 $\sum \binom{c}{2}$ 或可调指数 $\alpha \cdot \text{collisions} + \beta \cdot \sum \binom{c}{2}$；
    - **Guided Local Search (GLS) / Breakout Local Search**：动态给顽固重码槽位加权，迫使搜索拆散僵局，同时定期衰减权重；
    - 前缀拥挤度 tie-breaking（二码前缀冲突轻微惩罚）。
- **方向 D：面向重码热点的强力邻域与大邻域搜索（ALNS）**
  - **定向热点破坏-重建**：抽取当前参与重码最多的 $k$ 个字根（或某几个重码桶关联的全部字根），清空后按动态度数/MRV 顺序重新贪心或小规模回溯/分支定界分配；
  - **Kempe 链 / 弹射链（Ejection Chain）**：当移动字根 $r$ 到键 $k$ 引发新冲突时，把被撞的字根顺势弹射到其最优键，形成深度 2～5 的复合移动；
  - **高耦合字根对的联合最优枚举**：同时优化两个强耦合动态字根的 $(k_1, k_2) \in 26 \times 26$ 组合（仅 676 种状态）。
- **方向 E：群体演化 + 路径重连（Memetic Algorithm + Path Relinking）**
  - 维护精英解池（如 16～32 个不同盆地的高质量解），用**对称性对齐（键位重标号 / 最小权二分图匹配）**后再做交叉或 Path Relinking（注意：固定字根锁定了 `a-z` 的绝对标签，因此**不能**随意置换整个键位，直接按字根逐个继承或冲突感知交叉即可！），然后对子代施加强力局部搜索（Tabu / GLS / SA）。
- **方向 F：单核多阶段调度与模拟回火（Simulated Tempering / Portfolio Scheduling）**
  - 在单个线程内按时间片交替运行多温度/多代理目标副本（Interleaved Replica Exchange / Simulated Tempering），结合前中后三阶段预算分配（快速探索 → 重度强化 → 末段残余重码精确修补），把 60 秒单核算力压榨到极致。

# 你乐三码（nile）— 汉字输入方案选重最小化问题

## 1. 数学问题定义

给定一套汉字拆分方案，每个汉字对应一个长度为 2 或 3 的字根序列。全部字根划分为互斥的两部分：

- **固定字根集合 $F$**（[固定字根.txt](./data/固定字根.txt)）：每行 `<字根>\t<键位>`，键位锁定为给定的小写英文字母 $f_0(r) \in \Sigma = \{\text{a}, \text{b}, \dots, \text{z}\}$。
- **动态字根集合 $D$**（[动态字根.txt](./data/动态字根.txt)）：每行一个字根，所有动态字根均可自由映射到 $\Sigma$ 中的任意字母，**无单键字根数上下限约束、无非空键位约束**。

完整键位映射为 $\phi: F \cup D \to \Sigma$，满足 $\phi(r) = f_0(r)\;(\forall r \in F)$ 且 $\phi(r) \in \Sigma\;(\forall r \in D)$。

对于 [拆分表.txt](./data/拆分表.txt) 中的每个汉字 $c_i$（每行 `<汉字>\t<字根序列>`），其字根序列为 $s_i = (r_{i,1}, \dots, r_{i,L_i})$（$L_i \in \{2, 3\}$），编码串为：

$$\text{code}_\phi(c_i) = \phi(r_{i,1}) \cdots \phi(r_{i,L_i}) \in \Sigma^2 \cup \Sigma^3$$

### 优化目标

最小化无权**总选重数（Total Collisions）**。二码字与三码字按完整编码字符串完全相等判重（二码与三码之间互不冲突）：

$$\min_{\phi|_D \in \Sigma^D} \; J(\phi) = \sum_{w \in \Sigma^2 \cup \Sigma^3} \max\big(0,\, n_\phi(w) - 1\big) = N - \big|\{\text{code}_\phi(c_i) : i = 1, \dots, N\}\big|$$

其中 $n_\phi(w)$ 为编码串 $w$ 对应的汉字个数。

---

## 2. 输入数据与输出解格式

### 输入数据（UTF-8）

从 `--problem-dir` 指定的问题目录下的 `data/` 子目录读取以下文件。

- `固定字根.txt`：TSV，每行 `<字根>\t<a-z>`。
- `动态字根.txt`：每行一个动态字根。
- `拆分表.txt`：TSV，每行 `<汉字>\t<2~3 字根拼成的字符串>`。

### 输出解文件（写入 `--output` 指定路径，UTF-8）

顶层为 JSON 数组。按 `动态字根.txt` 的行顺序输出键位，每个动态字根对应一个 `a..z` 的小写字母字符串。数组长度必须与动态字根数相同。

---

## 3. 求解器契约与官方客观评分

- **求解语言与执行限制**：候选文件为完整的单文件 Rust 程序（`solver.rs`，含 `fn main()`），可使用标准库、`serde_json` 和 `serde`，**严格单核串行（`--threads 1`，禁止 `std::thread` 等多线程 API）**。
- **统一命令行协议**：框架编译 `solver.rs` 后，按以下参数调用生成的可执行文件：

  ```bash
  <solver> --problem-dir <dir> --time-budget <secs> --seed <u64> --threads 1 --output <solution.json> [--meta <meta.json>] [--init <init_solution.json>]
  ```

  - `--output`（必填）：写出最终动态字根映射文件。
  - `--init`（可选）：热启动初始解文件路径（格式与 `--output` 一致）；在冷启动算法评测中不会传入，在极限求解模式下框架可传入精英解用于深水精修。
  - `--meta`（可选但推荐）：写出 JSON 遥测文件用于收敛诊断，例如：

    ```json
    {
      "elapsed_secs": 59.82,
      "reported_objectives": {"total_collisions": 123},
      "iterations": 1000000,
      "moves_evaluated": 25000000,
      "trajectory": [[0.1, 450], [1.2, 210], [58.4, 123]]
    }
    ```

    其中 `trajectory` 为 `[经过秒数, 当前最优总选重]` 数组；若提供了 `reported_objectives`，框架会自动核验其与官方独立验算值完全一致。

- **时间预算**：单次运行时间预算由 `--time-budget` 给定（正式验收为 **60 秒**，多随机种子取均值），以框架外部墙钟计时与硬超时强杀为唯一权威裁判。
- **独立客观评分与验证**：框架（`bun src/cli.ts verify nile --algorithm <solver.rs>`）负责临时目录隔离编译、按指定种子与单核预算运行；随后调用本问题只读评分模块 [score.ts](./score.ts) 核验解文件约束并从原始 `拆分表.txt` 独立重算精确选重数 $J(\phi)$。也可使用 `bun src/cli.ts score nile <solution.json>` 单独验算任意映射文件。

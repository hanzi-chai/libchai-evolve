# 你乐三码（nile-3code）— 汉字输入方案选重最小化问题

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

## 2. 数据文件格式

- `data/固定字根.txt`：TSV，每行 `<字根>\t<a-z>`。
- `data/动态字根.txt`：每行一个动态字根。
- `data/拆分表.txt`：TSV，每行 `<汉字>\t<2~3 字根拼成的字符串>`。

---

## 3. 求解器接口与官方验证契约

- **求解语言与执行限制**：纯 `std` Rust，零外部 crate，**严格单核串行（`--threads 1`，禁止 `std::thread` 等多线程 API）**。
- **候选文件契约**：实现 `algorithm.rs`，保留 `// EVOLVE-BLOCK-START` 与 `// EVOLVE-BLOCK-END` 标记，导出函数：
  ```rust
  pub fn solve(problem: &Problem, config: &SolveConfig) -> SolveResult
  ```
  数据结构与 I/O 壳定义见只读文件 [solver/src/io.rs](./solver/src/io.rs) 与 [solver/src/main.rs](./solver/src/main.rs)。
- **时间预算**：单次运行时间预算由 `config.time_budget_secs` 给定（正式验收为 **60 秒**，多随机种子取均值），需在预算内结束并返回完整映射。
- **独立客观验证**：[verify.ts](./verify.ts) 将候选 `algorithm.rs` 与只读 `main.rs` / `io.rs` 在临时目录隔离编译，按指定种子与单核预算运行，读取求解器输出的 `<动态字根>\t<a-z>` 映射文件，独立核验全部动态字根完整无误且固定字根未被改动，并从原始 `拆分表.txt` 重算精确选重数 $J(\phi)$。

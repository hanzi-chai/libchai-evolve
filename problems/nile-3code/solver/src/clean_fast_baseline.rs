use crate::io::{FastRng, Problem, SolveConfig, SolveResult, NUM_KEYS, NUM_LEN2_SLOTS, NUM_SLOTS};
use std::collections::HashMap;

// EVOLVE-BLOCK-START

/// 简洁高速的 L1 常驻 CSR 全 26 键基线求解器（纯 std 严格单核，零 unsafe）。
///
/// 核心设计：
/// 1. 预处理去重完全相同的原始字根序列（39 个不可避免重码），仅对 4,063 条唯一序列建表；
/// 2. 按动态字根在序列中的位置（len2 / pos0 / pos1 / pos2 / 同字重复）构建紧凑平铺 CSR；
/// 3. 单次扫描同时计算目标字根移动到全部 26 键的对称冲突计数，驱动极速全 26 键模拟退火。
///
/// 该基线刻意保持简洁（~260 行），为各岛屿提供干净的高吞吐底层起点，避免代码膨胀。

#[derive(Clone, Copy)]
struct UniqueEntry {
    len: u8,
    r0: u16,
    r1: u16,
    r2: u16,
}

#[derive(Clone, Copy)]
struct PosRef {
    a: u16,
    b: u16,
}

#[derive(Clone, Copy)]
struct MultiRef {
    entry_idx: u16,
    mask: u8, // bit0/bit1/bit2 标记该动态字根出现的位置
}

struct CompactCsr {
    n_dyn: usize,
    unavoidable: i64,
    entries: Vec<UniqueEntry>,
    /// 每个动态字根在 4 类单次出现位置中的平铺 CSR
    len2_off: Vec<usize>,
    len2_refs: Vec<u16>, // 固定尾码 r1
    p0_off: Vec<usize>,
    p0_refs: Vec<PosRef>, // (r1, r2)
    p1_off: Vec<usize>,
    p1_refs: Vec<PosRef>, // (r0, r2)
    p2_off: Vec<usize>,
    p2_refs: Vec<PosRef>, // (r0, r1)
    /// 同字内出现 2~3 次的少数条目
    multi_off: Vec<usize>,
    multi_refs: Vec<MultiRef>,
    /// 每个动态字根影响的全部唯一条目下标（用于精确提交移动）
    affected_off: Vec<usize>,
    affected_entries: Vec<u16>,
}

impl CompactCsr {
    fn build(problem: &Problem) -> Self {
        let n_dyn = problem.num_dyn;
        let mut seen: HashMap<(u8, u16, u16, u16), u16> = HashMap::with_capacity(problem.entries.len());
        let mut entries: Vec<UniqueEntry> = Vec::with_capacity(problem.entries.len());
        let mut unavoidable: i64 = 0;

        for &e in &problem.entries {
            let key = (e.len, e.r0, e.r1, e.r2);
            if seen.contains_key(&key) {
                unavoidable += 1;
            } else {
                let idx = entries.len() as u16;
                seen.insert(key, idx);
                entries.push(UniqueEntry {
                    len: e.len,
                    r0: e.r0,
                    r1: e.r1,
                    r2: e.r2,
                });
            }
        }

        let mut len2_v = vec![Vec::<u16>::new(); n_dyn];
        let mut p0_v = vec![Vec::<PosRef>::new(); n_dyn];
        let mut p1_v = vec![Vec::<PosRef>::new(); n_dyn];
        let mut p2_v = vec![Vec::<PosRef>::new(); n_dyn];
        let mut multi_v = vec![Vec::<MultiRef>::new(); n_dyn];
        let mut aff_v = vec![Vec::<u16>::new(); n_dyn];

        for (idx, &e) in entries.iter().enumerate() {
            let eidx = idx as u16;
            if e.len == 2 {
                let r0 = e.r0 as usize;
                if r0 < n_dyn {
                    len2_v[r0].push(e.r1);
                    aff_v[r0].push(eidx);
                }
            } else {
                let roots = [e.r0 as usize, e.r1 as usize, e.r2 as usize];
                for pos in 0..3 {
                    let r = roots[pos];
                    if r >= n_dyn {
                        continue;
                    }
                    // 若已在更早位置处理过该动态字根，跳过避免重复
                    if (0..pos).any(|prev| roots[prev] == r) {
                        continue;
                    }
                    aff_v[r].push(eidx);
                    let mut mask = 0u8;
                    if roots[0] == r {
                        mask |= 1;
                    }
                    if roots[1] == r {
                        mask |= 2;
                    }
                    if roots[2] == r {
                        mask |= 4;
                    }
                    if mask.count_ones() > 1 {
                        multi_v[r].push(MultiRef { entry_idx: eidx, mask });
                    } else if mask == 1 {
                        p0_v[r].push(PosRef { a: e.r1, b: e.r2 });
                    } else if mask == 2 {
                        p1_v[r].push(PosRef { a: e.r0, b: e.r2 });
                    } else {
                        p2_v[r].push(PosRef { a: e.r0, b: e.r1 });
                    }
                }
            }
        }

        fn flatten<T>(lists: Vec<Vec<T>>) -> (Vec<usize>, Vec<T>) {
            let mut off = Vec::with_capacity(lists.len() + 1);
            let total: usize = lists.iter().map(|v| v.len()).sum();
            let mut data = Vec::with_capacity(total);
            off.push(0);
            for v in lists {
                data.extend(v);
                off.push(data.len());
            }
            (off, data)
        }

        let (len2_off, len2_refs) = flatten(len2_v);
        let (p0_off, p0_refs) = flatten(p0_v);
        let (p1_off, p1_refs) = flatten(p1_v);
        let (p2_off, p2_refs) = flatten(p2_v);
        let (multi_off, multi_refs) = flatten(multi_v);
        let (affected_off, affected_entries) = flatten(aff_v);

        Self {
            n_dyn,
            unavoidable,
            entries,
            len2_off,
            len2_refs,
            p0_off,
            p0_refs,
            p1_off,
            p1_refs,
            p2_off,
            p2_refs,
            multi_off,
            multi_refs,
            affected_off,
            affected_entries,
        }
    }

    #[inline(always)]
    fn entry_slot(e: UniqueEntry, keys: &[u8]) -> usize {
        let k0 = keys[e.r0 as usize] as usize;
        let k1 = keys[e.r1 as usize] as usize;
        if e.len == 2 {
            k0 * NUM_KEYS + k1
        } else {
            let k2 = keys[e.r2 as usize] as usize;
            NUM_LEN2_SLOTS + (k0 * NUM_KEYS + k1) * NUM_KEYS + k2
        }
    }
}

struct FastState {
    keys: Vec<u8>,
    slot_counts: [u16; NUM_SLOTS],
    entry_slots: Vec<u16>,
    unique_collisions: i64,
}

impl FastState {
    fn from_keys(csr: &CompactCsr, keys: Vec<u8>) -> Self {
        let mut slot_counts = [0u16; NUM_SLOTS];
        let mut entry_slots = vec![0u16; csr.entries.len()];
        let mut unique_collisions: i64 = 0;
        for (i, &e) in csr.entries.iter().enumerate() {
            let s = CompactCsr::entry_slot(e, &keys);
            entry_slots[i] = s as u16;
            if slot_counts[s] > 0 {
                unique_collisions += 1;
            }
            slot_counts[s] += 1;
        }
        Self {
            keys,
            slot_counts,
            entry_slots,
            unique_collisions,
        }
    }

    /// 精确提交单字根移动，返回真实选重增量。
    #[inline]
    fn apply_move(&mut self, csr: &CompactCsr, r: usize, new_key: u8) -> i64 {
        if self.keys[r] == new_key {
            return 0;
        }
        self.keys[r] = new_key;
        let mut delta: i64 = 0;
        let start = csr.affected_off[r];
        let end = csr.affected_off[r + 1];
        for &eidx in &csr.affected_entries[start..end] {
            let idx = eidx as usize;
            let old_s = self.entry_slots[idx] as usize;
            let new_s = CompactCsr::entry_slot(csr.entries[idx], &self.keys);
            if old_s == new_s {
                continue;
            }
            self.slot_counts[old_s] -= 1;
            if self.slot_counts[old_s] > 0 {
                delta -= 1;
            }
            if self.slot_counts[new_s] > 0 {
                delta += 1;
            }
            self.slot_counts[new_s] += 1;
            self.entry_slots[idx] = new_s as u16;
        }
        self.unique_collisions += delta;
        delta
    }

    /// 一次扫描计算动态字根 `r` 放到全部 26 键的对称外部冲突计数（已先移除 `r` 自身贡献，消除 old_key 偏差）。
    #[inline]
    fn eval_all_26(&mut self, csr: &CompactCsr, r: usize) -> [i32; NUM_KEYS] {
        // 1. 临时移除 r 当前贡献，保证 old_key 与其余 25 键完全对称
        let a_start = csr.affected_off[r];
        let a_end = csr.affected_off[r + 1];
        for &eidx in &csr.affected_entries[a_start..a_end] {
            let s = self.entry_slots[eidx as usize] as usize;
            self.slot_counts[s] -= 1;
        }

        let mut hits = [0i32; NUM_KEYS];
        let sc = &self.slot_counts;
        let keys = &self.keys;

        // len2: slot = k * 26 + k1
        for &r1 in &csr.len2_refs[csr.len2_off[r]..csr.len2_off[r + 1]] {
            let base = keys[r1 as usize] as usize;
            for k in 0..NUM_KEYS {
                hits[k] += (sc[k * NUM_KEYS + base] > 0) as i32;
            }
        }
        // len3 pos0: slot = 676 + k * 676 + k1 * 26 + k2
        for &pr in &csr.p0_refs[csr.p0_off[r]..csr.p0_off[r + 1]] {
            let tail = NUM_LEN2_SLOTS + (keys[pr.a as usize] as usize) * NUM_KEYS + (keys[pr.b as usize] as usize);
            for k in 0..NUM_KEYS {
                hits[k] += (sc[tail + k * NUM_LEN2_SLOTS] > 0) as i32;
            }
        }
        // len3 pos1: slot = 676 + k0 * 676 + k * 26 + k2
        for &pr in &csr.p1_refs[csr.p1_off[r]..csr.p1_off[r + 1]] {
            let base = NUM_LEN2_SLOTS + (keys[pr.a as usize] as usize) * NUM_LEN2_SLOTS + (keys[pr.b as usize] as usize);
            for k in 0..NUM_KEYS {
                hits[k] += (sc[base + k * NUM_KEYS] > 0) as i32;
            }
        }
        // len3 pos2: 连续 26 槽，L1 缓存极度友好
        for &pr in &csr.p2_refs[csr.p2_off[r]..csr.p2_off[r + 1]] {
            let base = NUM_LEN2_SLOTS + ((keys[pr.a as usize] as usize) * NUM_KEYS + (keys[pr.b as usize] as usize)) * NUM_KEYS;
            let slice = &sc[base..base + NUM_KEYS];
            for k in 0..NUM_KEYS {
                hits[k] += (slice[k] > 0) as i32;
            }
        }
        // 同字重复出现该字根的条目
        for &mr in &csr.multi_refs[csr.multi_off[r]..csr.multi_off[r + 1]] {
            let e = csr.entries[mr.entry_idx as usize];
            let k0_fix = keys[e.r0 as usize] as usize;
            let k1_fix = keys[e.r1 as usize] as usize;
            let k2_fix = keys[e.r2 as usize] as usize;
            for k in 0..NUM_KEYS {
                let c0 = if (mr.mask & 1) != 0 { k } else { k0_fix };
                let c1 = if (mr.mask & 2) != 0 { k } else { k1_fix };
                let c2 = if (mr.mask & 4) != 0 { k } else { k2_fix };
                let s = NUM_LEN2_SLOTS + (c0 * NUM_KEYS + c1) * NUM_KEYS + c2;
                hits[k] += (sc[s] > 0) as i32;
            }
        }

        // 2. 恢复 r 的贡献
        for &eidx in &csr.affected_entries[a_start..a_end] {
            let s = self.entry_slots[eidx as usize] as usize;
            self.slot_counts[s] += 1;
        }
        hits
    }
}

pub fn solve(problem: &Problem, config: &SolveConfig) -> SolveResult {
    let csr = CompactCsr::build(problem);
    let n_dyn = csr.n_dyn;
    let mut rng = FastRng::new(config.seed);
    let deadline_secs = (config.time_budget_secs - 0.15).max(0.05);

    let mut init_keys = vec![0u8; n_dyn + problem.num_fixed];
    for k in init_keys.iter_mut().take(n_dyn) {
        *k = rng.gen_range(NUM_KEYS) as u8;
    }
    init_keys[n_dyn..].copy_from_slice(&problem.fixed_keys);

    let mut state = FastState::from_keys(&csr, init_keys);
    let mut best_total = state.unique_collisions + csr.unavoidable;
    let mut best_dyn_keys = state.keys[..n_dyn].to_vec();

    let mut iterations: u64 = 0;
    let mut moves_evaluated: u64 = 0;
    let mut trajectory: Vec<(f64, usize)> = Vec::with_capacity(64);
    trajectory.push((config.elapsed_secs(), best_total as usize));

    // 多轮重启的洁净全 26 键 Gibbs/Metropolis 退火基线
    let num_restarts: usize = if deadline_secs >= 20.0 { 4 } else { 2 };
    let slice_secs = deadline_secs / (num_restarts as f64);
    let t_start: f64 = 2.8;
    let t_end: f64 = 0.08;
    let log_ratio = (t_end / t_start).ln();
    let mut next_log_secs = (deadline_secs / 20.0).max(0.25);

    for restart in 0..num_restarts {
        if restart > 0 {
            let mut keys = vec![0u8; n_dyn + problem.num_fixed];
            for k in keys.iter_mut().take(n_dyn) {
                *k = rng.gen_range(NUM_KEYS) as u8;
            }
            keys[n_dyn..].copy_from_slice(&problem.fixed_keys);
            state = FastState::from_keys(&csr, keys);
        }
        let slice_start = config.elapsed_secs();
        let slice_end = ((restart + 1) as f64 * slice_secs).min(deadline_secs);
        let mut temp = t_start;
        let mut local_step: u64 = 0;

        loop {
            if (local_step & 255) == 0 {
                let elapsed = config.elapsed_secs();
                if elapsed >= slice_end || elapsed >= deadline_secs {
                    break;
                }
                let prog = ((elapsed - slice_start) / (slice_end - slice_start).max(1e-4)).clamp(0.0, 1.0);
                temp = t_start * (log_ratio * prog).exp();
                if elapsed >= next_log_secs {
                    trajectory.push((elapsed, best_total as usize));
                    next_log_secs = (elapsed + (deadline_secs / 20.0).max(0.25)).min(deadline_secs);
                }
            }
            local_step += 1;
            iterations += 1;

            let r = rng.gen_range(n_dyn);
            let old_key = state.keys[r] as usize;
            let hits = state.eval_all_26(&csr, r);
            moves_evaluated += NUM_KEYS as u64;

            // Metropolized Gibbs 采样：在全部 26 键中按 Boltzmann 权重选择目标键
            let min_h = *hits.iter().min().unwrap();
            let inv_t = 1.0 / temp;
            let mut weights = [0.0f64; NUM_KEYS];
            let mut sum_w = 0.0f64;
            for k in 0..NUM_KEYS {
                let diff = (hits[k] - min_h) as f64;
                let w = if diff * inv_t > 20.0 { 0.0 } else { (-diff * inv_t).exp() };
                weights[k] = w;
                sum_w += w;
            }
            let mut pick = rng.next_f64() * sum_w;
            let mut chosen = old_key;
            for k in 0..NUM_KEYS {
                pick -= weights[k];
                if pick <= 0.0 {
                    chosen = k;
                    break;
                }
            }

            if chosen != old_key {
                state.apply_move(&csr, r, chosen as u8);
                let total = state.unique_collisions + csr.unavoidable;
                if total < best_total {
                    best_total = total;
                    best_dyn_keys.copy_from_slice(&state.keys[..n_dyn]);
                }
            }
        }
    }

    trajectory.push((config.elapsed_secs(), best_total as usize));
    SolveResult {
        dyn_keys: best_dyn_keys,
        iterations,
        moves_evaluated,
        trajectory,
    }
}

// EVOLVE-BLOCK-END

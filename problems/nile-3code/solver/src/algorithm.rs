use crate::io::{
    FastRng, Problem, SolveConfig, SolveResult, NUM_KEYS, NUM_LEN2_SLOTS, NUM_SLOTS,
};
use std::collections::HashMap;

// EVOLVE-BLOCK-START

const NUM_PAIRS: usize = NUM_KEYS * NUM_KEYS; // 676
const NONE16: u16 = u16::MAX;
const UNASSIGNED_KEY: u8 = 0xFF;

/// Smooth plateau-breaking objective weights:
///   W3 = 32, W2 = 45 (ratio 1.40625 strictly in (1, 2)), WQ = 1.
/// Strictly prefers 0 avoidable len-2 collisions without ever trading 2 len-3 collisions
/// for 1 len-2 collision, while WQ = 1 flattens 3-way+ collision knots smoothly.
const W3: i32 = 32;
const W2: i32 = 45;
const WQ: i32 = 1;
const W3_U16: u16 = 32;
const W2_U16: u16 = 45;

const MAX_SLOT_PEN: u8 = 16;
const EXP_LUT_LEN: usize = 512;
const LAHC_LEN: usize = 64;
const MAX_WAVE_K: usize = 24;

const NUM_OPS: usize = 6;
const NUM_SIZES: usize = 5;
const WAVE_SIZES: [usize; NUM_SIZES] = [4, 7, 10, 15, 20];
const NUM_CLOSURES: usize = 4;

#[derive(Clone, Copy)]
struct UniqueEntry {
    r0: u16,
    r1: u16,
    r2: u16,
    len: u8,
}

/// 4-byte occurrence descriptor exploiting exact delta-stride linearity:
///   slot(new_k) = slot(old_k) + (new_k - old_k) * stride
/// Exact for all len-2, len-3, and repeated-root entries.
#[derive(Clone, Copy)]
struct FastOcc {
    eidx: u16,
    stride: u16,
}

/// Affine incidence descriptor for Exact 26x26 pair partitioning, wave ejection, and blocker lookup.
#[derive(Clone, Copy)]
struct RootInc {
    eidx: u16,
    stride: u16,
    a: u16,
    b: u16,
    mult_a: u16,
    mult_b: u16,
    base_const: u16,
}

struct CompactProblem {
    n_dyn: usize,
    n_total: usize,
    dummy_root: usize,
    unavoidable: usize,
    max_deg: usize,
    entries: Vec<UniqueEntry>,

    // Stride-specialized flat CSR for ultra-fast single-scan All-26 evaluation & fast moves
    l2_off: Vec<usize>,
    l2_fast: Vec<FastOcc>,
    l3_s1_off: Vec<usize>,
    l3_s1: Vec<u16>,
    l3_s26_off: Vec<usize>,
    l3_s26: Vec<u16>,
    l3_s676_off: Vec<usize>,
    l3_s676: Vec<u16>,
    l3_sother_off: Vec<usize>,
    l3_sother: Vec<FastOcc>,

    // Affine incidence lists for Exact 26x26, wave eviction/placement, and unassigned All-26 eval
    root_inc: Vec<Vec<RootInc>>,
    root_len2_count: Vec<usize>,

    // Degree stats & static structural graphs
    roots_by_deg: Vec<usize>,
    root_deg: Vec<usize>,
    direct_adj: Vec<Vec<(u16, u16)>>,
    cooccur_adj: Vec<Vec<(u16, u16)>>,
    top_coupled_pairs: Vec<(u16, u16)>,
}

impl CompactProblem {
    fn build(problem: &Problem) -> Self {
        let n_dyn = problem.num_dyn;
        let n_total = n_dyn + problem.num_fixed;
        let dummy_root = n_total;

        // 1. Deduplicate identical root sequences so slot_counts[s] > 1 iff avoidable collision
        let mut seen: HashMap<(u8, u16, u16, u16), usize> =
            HashMap::with_capacity(problem.entries.len());
        let mut entries = Vec::with_capacity(problem.entries.len());
        for &e in &problem.entries {
            let key = (e.len, e.r0, e.r1, e.r2);
            if seen.insert(key, entries.len()).is_none() {
                entries.push(UniqueEntry {
                    r0: e.r0,
                    r1: e.r1,
                    r2: e.r2,
                    len: e.len,
                });
            }
        }
        let unavoidable = problem.entries.len() - entries.len();

        let mut root_inc = vec![Vec::new(); n_dyn];
        let mut tmp_l2 = vec![Vec::new(); n_dyn];
        let mut tmp_s1 = vec![Vec::new(); n_dyn];
        let mut tmp_s26 = vec![Vec::new(); n_dyn];
        let mut tmp_s676 = vec![Vec::new(); n_dyn];
        let mut tmp_sother = vec![Vec::new(); n_dyn];

        for (eidx_usize, &e) in entries.iter().enumerate() {
            let eidx = eidx_usize as u16;
            if e.len == 2 {
                let mut distinct = [NONE16; 2];
                let mut nd = 0usize;
                for &r in &[e.r0, e.r1] {
                    if (r as usize) < n_dyn && (nd == 0 || distinct[0] != r) {
                        distinct[nd] = r;
                        nd += 1;
                    }
                }
                for &r in &distinct[..nd] {
                    let m0 = e.r0 == r;
                    let m1 = e.r1 == r;
                    let (stride, a, mult_a) = match (m0, m1) {
                        (true, false) => (NUM_KEYS as u16, e.r1, 1u16),
                        (false, true) => (1u16, e.r0, NUM_KEYS as u16),
                        (true, true) => ((NUM_KEYS + 1) as u16, dummy_root as u16, 0u16),
                        (false, false) => unreachable!(),
                    };
                    root_inc[r as usize].push(RootInc {
                        eidx,
                        stride,
                        a,
                        b: dummy_root as u16,
                        mult_a,
                        mult_b: 0,
                        base_const: 0,
                    });
                    tmp_l2[r as usize].push(FastOcc { eidx, stride });
                }
            } else {
                let mut distinct = [NONE16; 3];
                let mut nd = 0usize;
                for &r in &[e.r0, e.r1, e.r2] {
                    if (r as usize) < n_dyn && !distinct[..nd].contains(&r) {
                        distinct[nd] = r;
                        nd += 1;
                    }
                }
                for &r in &distinct[..nd] {
                    let m0 = e.r0 == r;
                    let m1 = e.r1 == r;
                    let m2 = e.r2 == r;
                    let mut stride = 0u16;
                    let mut others = [(dummy_root as u16, 0u16); 2];
                    let mut no = 0usize;
                    if m0 {
                        stride += NUM_PAIRS as u16;
                    } else {
                        others[no] = (e.r0, NUM_PAIRS as u16);
                        no += 1;
                    }
                    if m1 {
                        stride += NUM_KEYS as u16;
                    } else {
                        others[no] = (e.r1, NUM_KEYS as u16);
                        no += 1;
                    }
                    if m2 {
                        stride += 1;
                    } else {
                        others[no] = (e.r2, 1);
                    }
                    root_inc[r as usize].push(RootInc {
                        eidx,
                        stride,
                        a: others[0].0,
                        b: others[1].0,
                        mult_a: others[0].1,
                        mult_b: others[1].1,
                        base_const: NUM_LEN2_SLOTS as u16,
                    });
                    match stride {
                        1 => tmp_s1[r as usize].push(eidx),
                        26 => tmp_s26[r as usize].push(eidx),
                        676 => tmp_s676[r as usize].push(eidx),
                        _ => tmp_sother[r as usize].push(FastOcc { eidx, stride }),
                    }
                }
            }
        }

        let mut root_len2_count = vec![0usize; n_dyn];
        let mut l2_off = Vec::with_capacity(n_dyn + 1);
        let mut l2_fast = Vec::new();
        let mut l3_s1_off = Vec::with_capacity(n_dyn + 1);
        let mut l3_s1 = Vec::new();
        let mut l3_s26_off = Vec::with_capacity(n_dyn + 1);
        let mut l3_s26 = Vec::new();
        let mut l3_s676_off = Vec::with_capacity(n_dyn + 1);
        let mut l3_s676 = Vec::new();
        let mut l3_sother_off = Vec::with_capacity(n_dyn + 1);
        let mut l3_sother = Vec::new();
        let mut max_deg = 0usize;
        let mut root_deg = vec![0usize; n_dyn];

        for r in 0..n_dyn {
            root_inc[r].sort_unstable_by_key(|inc| (inc.base_const != 0, inc.stride, inc.eidx));
            root_len2_count[r] = root_inc[r]
                .iter()
                .take_while(|inc| inc.base_const == 0)
                .count();
            root_deg[r] = root_inc[r].len();
            if root_deg[r] > max_deg {
                max_deg = root_deg[r];
            }

            tmp_l2[r].sort_unstable_by_key(|o| (o.stride, o.eidx));
            l2_off.push(l2_fast.len());
            l2_fast.extend_from_slice(&tmp_l2[r]);

            l3_s1_off.push(l3_s1.len());
            l3_s1.extend_from_slice(&tmp_s1[r]);

            l3_s26_off.push(l3_s26.len());
            l3_s26.extend_from_slice(&tmp_s26[r]);

            l3_s676_off.push(l3_s676.len());
            l3_s676.extend_from_slice(&tmp_s676[r]);

            tmp_sother[r].sort_unstable_by_key(|o| (o.stride, o.eidx));
            l3_sother_off.push(l3_sother.len());
            l3_sother.extend_from_slice(&tmp_sother[r]);
        }
        l2_off.push(l2_fast.len());
        l3_s1_off.push(l3_s1.len());
        l3_s26_off.push(l3_s26.len());
        l3_s676_off.push(l3_s676.len());
        l3_sother_off.push(l3_sother.len());

        let mut roots_by_deg: Vec<usize> = (0..n_dyn).collect();
        roots_by_deg.sort_unstable_by(|&a, &b| root_deg[b].cmp(&root_deg[a]));

        // 2. Build direct-conflict graph, co-occurrence graph, and top coupled pairs
        let mut ctx_buckets: HashMap<(u8, u8, u16, u16), Vec<u16>> = HashMap::new();
        let mut cooccur_map: HashMap<(u16, u16), u16> = HashMap::new();

        for &e in &entries {
            if e.len == 2 {
                if (e.r0 as usize) < n_dyn {
                    ctx_buckets
                        .entry((2, 0, e.r1, NONE16))
                        .or_default()
                        .push(e.r0);
                }
                if (e.r1 as usize) < n_dyn {
                    ctx_buckets
                        .entry((2, 1, e.r0, NONE16))
                        .or_default()
                        .push(e.r1);
                }
            } else {
                if (e.r0 as usize) < n_dyn {
                    ctx_buckets
                        .entry((3, 0, e.r1, e.r2))
                        .or_default()
                        .push(e.r0);
                }
                if (e.r1 as usize) < n_dyn {
                    ctx_buckets
                        .entry((3, 1, e.r0, e.r2))
                        .or_default()
                        .push(e.r1);
                }
                if (e.r2 as usize) < n_dyn {
                    ctx_buckets
                        .entry((3, 2, e.r0, e.r1))
                        .or_default()
                        .push(e.r2);
                }

                let mut dr = [NONE16; 3];
                let mut nd = 0usize;
                for &r in &[e.r0, e.r1, e.r2] {
                    if (r as usize) < n_dyn && !dr[..nd].contains(&r) {
                        dr[nd] = r;
                        nd += 1;
                    }
                }
                for i in 0..nd {
                    for j in (i + 1)..nd {
                        let (u, v) = if dr[i] < dr[j] {
                            (dr[i], dr[j])
                        } else {
                            (dr[j], dr[i])
                        };
                        let c = cooccur_map.entry((u, v)).or_insert(0);
                        *c = c.saturating_add(1);
                    }
                }
            }
        }

        let mut direct_map: HashMap<(u16, u16), u16> = HashMap::new();
        for ((len, _, _, _), grp) in ctx_buckets {
            if grp.len() < 2 {
                continue;
            }
            let w: u16 = if len == 2 { 4 } else { 1 };
            for i in 0..grp.len() {
                for j in (i + 1)..grp.len() {
                    let a = grp[i];
                    let b = grp[j];
                    if a == b {
                        continue;
                    }
                    let (u, v) = if a < b { (a, b) } else { (b, a) };
                    let c = direct_map.entry((u, v)).or_insert(0);
                    *c = c.saturating_add(w);
                }
            }
        }

        let mut direct_adj = vec![Vec::new(); n_dyn];
        for (&(u, v), &w) in &direct_map {
            direct_adj[u as usize].push((v, w));
            direct_adj[v as usize].push((u, w));
        }
        for adj in &mut direct_adj {
            adj.sort_unstable_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        }

        let mut cooccur_adj = vec![Vec::new(); n_dyn];
        for (&(u, v), &w) in &cooccur_map {
            cooccur_adj[u as usize].push((v, w));
            cooccur_adj[v as usize].push((u, w));
        }
        for adj in &mut cooccur_adj {
            adj.sort_unstable_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        }

        let mut pair_scores: Vec<(u32, u16, u16)> = Vec::new();
        for a in 0..n_dyn {
            for b in (a + 1)..n_dyn {
                let key = (a as u16, b as u16);
                let co = cooccur_map.get(&key).copied().unwrap_or(0) as u32;
                let dir = direct_map.get(&key).copied().unwrap_or(0) as u32;
                let deg_bonus = ((root_deg[a] * root_deg[b]) / 2048) as u32;
                let s = dir * 24 + co * 16 + deg_bonus;
                if s > 0 {
                    pair_scores.push((s, a as u16, b as u16));
                }
            }
        }
        pair_scores.sort_unstable_by(|x, y| y.0.cmp(&x.0));
        let top_coupled_pairs: Vec<(u16, u16)> = pair_scores
            .into_iter()
            .take(1536)
            .map(|(_, a, b)| (a, b))
            .collect();

        Self {
            n_dyn,
            n_total,
            dummy_root,
            unavoidable,
            max_deg,
            entries,
            l2_off,
            l2_fast,
            l3_s1_off,
            l3_s1,
            l3_s26_off,
            l3_s26,
            l3_s676_off,
            l3_s676,
            l3_sother_off,
            l3_sother,
            root_inc,
            root_len2_count,
            roots_by_deg,
            root_deg,
            direct_adj,
            cooccur_adj,
            top_coupled_pairs,
        }
    }

    #[inline(always)]
    fn fast_l2(&self, r: usize) -> &[FastOcc] {
        &self.l2_fast[self.l2_off[r]..self.l2_off[r + 1]]
    }

    #[inline(always)]
    fn fast_s1(&self, r: usize) -> &[u16] {
        &self.l3_s1[self.l3_s1_off[r]..self.l3_s1_off[r + 1]]
    }

    #[inline(always)]
    fn fast_s26(&self, r: usize) -> &[u16] {
        &self.l3_s26[self.l3_s26_off[r]..self.l3_s26_off[r + 1]]
    }

    #[inline(always)]
    fn fast_s676(&self, r: usize) -> &[u16] {
        &self.l3_s676[self.l3_s676_off[r]..self.l3_s676_off[r + 1]]
    }

    #[inline(always)]
    fn fast_sother(&self, r: usize) -> &[FastOcc] {
        &self.l3_sother[self.l3_sother_off[r]..self.l3_sother_off[r + 1]]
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

#[inline(always)]
fn cost_l2_u8(cnt: u16) -> u8 {
    if cnt == 0 {
        0
    } else {
        (W2_U16 + cnt - 1).min(255) as u8
    }
}

#[inline(always)]
fn cost_l3_u8(cnt: u16) -> u8 {
    if cnt == 0 {
        0
    } else {
        (W3_U16 + cnt - 1).min(255) as u8
    }
}

#[inline(always)]
fn l3_slot_to_keys(slot: usize) -> (usize, usize, usize) {
    let q = slot - NUM_LEN2_SLOTS;
    let i2 = q / NUM_KEYS;
    let k2 = q - i2 * NUM_KEYS;
    let k0 = i2 / NUM_KEYS;
    let k1 = i2 - k0 * NUM_KEYS;
    (k0, k1, k2)
}

#[inline(always)]
fn pack_k012(k0: usize, k1: usize, k2: usize) -> u32 {
    (k0 as u32) | ((k1 as u32) << 8) | ((k2 as u32) << 16)
}

/// 64 KB L1-resident 32-Byte Aligned Transposed SIMD Cost Grid!
/// Stores the exact u8 `slot_cost` bijection (`0`->0, len2 `k>=1`->`45+k-1`, len3 `k>=1`->`32+k-1`)
/// in all 3 contiguous 32-byte orientations (`p0`, `p1`, `p2`) so ALL THREE len-3 positions
/// accumulate all 26 candidate keys simultaneously via 32-byte contiguous NEON SIMD!
#[repr(align(64))]
#[derive(Clone)]
struct SimdCostGrid {
    l2: [u8; NUM_LEN2_SLOTS],
    p0: [[u8; 32]; NUM_PAIRS], // p0[k1 * 26 + k2][k0]
    p1: [[u8; 32]; NUM_PAIRS], // p1[k0 * 26 + k2][k1]
    p2: [[u8; 32]; NUM_PAIRS], // p2[k0 * 26 + k1][k2]
}

impl SimdCostGrid {
    fn new() -> Self {
        Self {
            l2: [0u8; NUM_LEN2_SLOTS],
            p0: [[0u8; 32]; NUM_PAIRS],
            p1: [[0u8; 32]; NUM_PAIRS],
            p2: [[0u8; 32]; NUM_PAIRS],
        }
    }

    fn clear(&mut self) {
        self.l2.fill(0);
        for row in &mut self.p0 {
            row.fill(0);
        }
        for row in &mut self.p1 {
            row.fill(0);
        }
        for row in &mut self.p2 {
            row.fill(0);
        }
    }

    fn copy_from(&mut self, other: &Self) {
        self.l2.copy_from_slice(&other.l2);
        self.p0.copy_from_slice(&other.p0);
        self.p1.copy_from_slice(&other.p1);
        self.p2.copy_from_slice(&other.p2);
    }

    #[inline(always)]
    unsafe fn get_l3(&self, k0: usize, k1: usize, k2: usize) -> u8 {
        *self.p2.get_unchecked(k0 * NUM_KEYS + k1).get_unchecked(k2)
    }

    #[inline(always)]
    unsafe fn set_l3(&mut self, k0: usize, k1: usize, k2: usize, val: u8) {
        *self
            .p0
            .get_unchecked_mut(k1 * NUM_KEYS + k2)
            .get_unchecked_mut(k0) = val;
        *self
            .p1
            .get_unchecked_mut(k0 * NUM_KEYS + k2)
            .get_unchecked_mut(k1) = val;
        *self
            .p2
            .get_unchecked_mut(k0 * NUM_KEYS + k1)
            .get_unchecked_mut(k2) = val;
    }

    #[inline(always)]
    unsafe fn set_l3_slot(&mut self, slot: usize, val: u8) {
        let (k0, k1, k2) = l3_slot_to_keys(slot);
        self.set_l3(k0, k1, k2, val);
    }
}

#[inline]
fn rebuild_exp_lut(lut: &mut [f64; EXP_LUT_LEN], temp: f64, scale: f64) {
    let inv_t = 1.0 / (temp * scale);
    for d in 0..EXP_LUT_LEN {
        let x = (d as f64) * inv_t;
        lut[d] = if x < 24.0 { (-x).exp() } else { 0.0 };
    }
}

// =============================================================================
// SHARED ZERO-ALLOCATION SCRATCHPAD
// =============================================================================

struct EvalScratch {
    old_slots_buf: Vec<u16>,
    old_cost_buf: Vec<u8>,
    l3_i0: Vec<u16>,
    l3_i1: Vec<u16>,
    l3_i2: Vec<u16>,
    l3_k012: Vec<u32>,
    l3_old_c: Vec<u8>,
}

impl EvalScratch {
    fn new(deg_cap: usize) -> Self {
        Self {
            old_slots_buf: vec![0u16; deg_cap],
            old_cost_buf: vec![0u8; deg_cap],
            l3_i0: vec![0u16; deg_cap],
            l3_i1: vec![0u16; deg_cap],
            l3_i2: vec![0u16; deg_cap],
            l3_k012: vec![0u32; deg_cap],
            l3_old_c: vec![0u8; deg_cap],
        }
    }
}

struct Scratch {
    eval: EvalScratch,
    seen_gen: Vec<u16>,
    seen_cnt: Vec<u8>,
    gen: u16,
    mask1: Vec<u32>,
    mask2: Vec<u32>,
    touched1: Vec<u16>,
    touched2: Vec<u16>,
    only1: Vec<(u16, u16, bool)>,
    only2: Vec<(u16, u16, bool)>,
    both: Vec<(u16, u16, u16, bool)>,
    removed_slots: Vec<u16>,
    gibbs_cands: Vec<(u8, u8, f64)>,

    locked: Vec<u32>,
    lock_stamp: u32,
    chain_moves: Vec<(usize, u8, u8)>,
    pending_slots: Vec<u16>,

    pair_list: Vec<(u16, u16)>,
    pair_seen: Vec<u32>,
    pair_stamp: u32,

    wave_buf: Vec<usize>,
    in_wave: Vec<u32>,
    wave_stamp: u32,
    last_touched_step: Vec<u64>,

    polish_buf: Vec<usize>,
    coll_roots: Vec<usize>,
    diff_buf: Vec<usize>,
    all_buf: Vec<usize>,
    blockers_buf: Vec<usize>,
}

impl Scratch {
    fn new(n_dyn: usize, max_deg: usize) -> Self {
        let deg_cap = max_deg.max(640);
        Self {
            eval: EvalScratch::new(deg_cap),
            seen_gen: vec![0u16; NUM_SLOTS],
            seen_cnt: vec![0u8; NUM_SLOTS],
            gen: 0,
            mask1: vec![0u32; NUM_SLOTS],
            mask2: vec![0u32; NUM_SLOTS],
            touched1: Vec::with_capacity(2048),
            touched2: Vec::with_capacity(2048),
            only1: Vec::with_capacity(640),
            only2: Vec::with_capacity(640),
            both: Vec::with_capacity(64),
            removed_slots: Vec::with_capacity(1280),
            gibbs_cands: Vec::with_capacity(676),
            locked: vec![0u32; n_dyn],
            lock_stamp: 0,
            chain_moves: Vec::with_capacity(32),
            pending_slots: Vec::with_capacity(128),
            pair_list: Vec::with_capacity(2048),
            pair_seen: vec![0u32; n_dyn * n_dyn],
            pair_stamp: 0,
            wave_buf: Vec::with_capacity(MAX_WAVE_K),
            in_wave: vec![0u32; n_dyn],
            wave_stamp: 0,
            last_touched_step: vec![0u64; n_dyn],
            polish_buf: Vec::with_capacity(n_dyn),
            coll_roots: Vec::with_capacity(n_dyn),
            diff_buf: Vec::with_capacity(16),
            all_buf: Vec::with_capacity(16),
            blockers_buf: Vec::with_capacity(32),
        }
    }

    #[inline(always)]
    fn next_gen(&mut self) -> u16 {
        self.gen = self.gen.wrapping_add(1);
        if self.gen == 0 {
            self.seen_gen.fill(0);
            self.gen = 1;
        }
        self.gen
    }

    #[inline(always)]
    fn next_lock_stamp(&mut self) -> u32 {
        self.lock_stamp = self.lock_stamp.wrapping_add(1);
        if self.lock_stamp == 0 {
            self.locked.fill(0);
            self.lock_stamp = 1;
        }
        self.lock_stamp
    }

    #[inline(always)]
    fn next_pair_stamp(&mut self) -> u32 {
        self.pair_stamp = self.pair_stamp.wrapping_add(1);
        if self.pair_stamp == 0 {
            self.pair_seen.fill(0);
            self.pair_stamp = 1;
        }
        self.pair_stamp
    }

    #[inline(always)]
    fn next_wave_stamp(&mut self) -> u32 {
        self.wave_stamp = self.wave_stamp.wrapping_add(1);
        if self.wave_stamp == 0 {
            self.in_wave.fill(0);
            self.wave_stamp = 1;
        }
        self.wave_stamp
    }
}

// =============================================================================
// 32-BYTE CONTIGUOUS NEON SIMD + SPARSE-BITMASK GLS ALL-26 EVALUATOR
// =============================================================================

/// Evaluates ALL 26 keys for assigned root `r` in a single pass over the 64 KB L1-resident
/// 32-byte transposed `SimdCostGrid` (`p0`, `p1`, `p2`).
/// ALL THREE non-repeated len-3 orientations (`s676`, `s26`, `s1`) execute exact 32-byte
/// contiguous NEON SIMD loops (`for c in 0..32 { costs[c] += row[c] as u16; }`).
/// Optional `WITH_PEN` uses 8 KB sparse GLS bitmasks (`pen3_p0/p1/p2`) so 97%+ of entries
/// skip penalty lookups in 1 cycle while remaining 100% exact!
#[inline]
fn eval_simd_all_26<const WITH_PEN: bool>(
    cp: &CompactProblem,
    keys: &[u8],
    grid: &mut SimdCostGrid,
    entry_slots: &[u16],
    entry_k: &[u32],
    slot_pen: &[u8],
    pen3_p0: &[u32; NUM_PAIRS],
    pen3_p1: &[u32; NUM_PAIRS],
    pen3_p2: &[u32; NUM_PAIRS],
    ev: &mut EvalScratch,
    r: usize,
    moves_evaluated: &mut u64,
) -> ([u16; NUM_KEYS], [u16; NUM_KEYS]) {
    const W2B: u8 = W2_U16 as u8;
    const W3B: u8 = W3_U16 as u8;
    let old_k = keys[r] as usize;
    let l2 = cp.fast_l2(r);
    let s676 = cp.fast_s676(r);
    let s26 = cp.fast_s26(r);
    let s1 = cp.fast_s1(r);
    let sother = cp.fast_sother(r);

    // 1. Lift r's entries once from SimdCostGrid, saving pre-lift values for branchless restore
    let mut n2 = 0usize;
    for &occ in l2 {
        let s = unsafe { *entry_slots.get_unchecked(occ.eidx as usize) };
        let su = s as usize;
        unsafe {
            *ev.old_slots_buf.get_unchecked_mut(n2) = s;
            let c = *grid.l2.get_unchecked(su);
            *ev.old_cost_buf.get_unchecked_mut(n2) = c;
            *grid.l2.get_unchecked_mut(su) = if c == W2B { 0 } else { c - 1 };
        }
        n2 += 1;
    }

    let mut n3 = 0usize;
    macro_rules! lift_l3 {
        ($eidx:expr) => {{
            let pk = unsafe { *entry_k.get_unchecked($eidx) };
            let k0 = (pk & 0xFF) as usize;
            let k1 = ((pk >> 8) & 0xFF) as usize;
            let k2 = ((pk >> 16) & 0xFF) as usize;
            let i0 = k1 * NUM_KEYS + k2;
            let i1 = k0 * NUM_KEYS + k2;
            let i2 = k0 * NUM_KEYS + k1;
            unsafe {
                let c = *grid.p2.get_unchecked(i2).get_unchecked(k2);
                let nc = if c == W3B { 0 } else { c - 1 };
                *ev.l3_i0.get_unchecked_mut(n3) = i0 as u16;
                *ev.l3_i1.get_unchecked_mut(n3) = i1 as u16;
                *ev.l3_i2.get_unchecked_mut(n3) = i2 as u16;
                *ev.l3_k012.get_unchecked_mut(n3) = pk;
                *ev.l3_old_c.get_unchecked_mut(n3) = c;
                *grid.p0.get_unchecked_mut(i0).get_unchecked_mut(k0) = nc;
                *grid.p1.get_unchecked_mut(i1).get_unchecked_mut(k1) = nc;
                *grid.p2.get_unchecked_mut(i2).get_unchecked_mut(k2) = nc;
            }
            n3 += 1;
        }};
    }

    for &eidx in s676 {
        lift_l3!(eidx as usize);
    }
    let off_s26 = n3;
    for &eidx in s26 {
        lift_l3!(eidx as usize);
    }
    let off_s1 = n3;
    for &eidx in s1 {
        lift_l3!(eidx as usize);
    }
    let off_sother = n3;
    for (j, &occ) in sother.iter().enumerate() {
        let eidx = occ.eidx as usize;
        unsafe {
            *ev.old_slots_buf.get_unchecked_mut(n2 + j) = *entry_slots.get_unchecked(eidx);
        }
        lift_l3!(eidx);
    }
    let total_l3 = n3;

    // 2. 32-Byte Contiguous NEON SIMD Accumulation across ALL 26 keys!
    let mut costs32 = [0u16; 32];
    let mut pens = [0u16; NUM_KEYS];

    // Len-2 (tiny: avg ~0.7 entries/root)
    let l2_ptr = grid.l2.as_ptr();
    for (i, &occ) in l2.iter().enumerate() {
        let old_s = unsafe { *ev.old_slots_buf.get_unchecked(i) as usize };
        let stride = occ.stride as usize;
        let base = old_s - old_k * stride;
        let b_ptr = unsafe { l2_ptr.add(base) };
        for c in 0..NUM_KEYS {
            let v = unsafe { *b_ptr.add(c * stride) };
            costs32[c] += v as u16;
            if WITH_PEN && v != 0 {
                pens[c] += unsafe { *slot_pen.get_unchecked(base + c * stride) } as u16;
            }
        }
    }

    // Len-3 Pos 0 (s676): 32-byte contiguous SIMD over p0[i0][0..32]
    for idx in 0..off_s26 {
        let i0 = unsafe { *ev.l3_i0.get_unchecked(idx) as usize };
        let row = unsafe { grid.p0.get_unchecked(i0) };
        for c in 0..32 {
            costs32[c] += row[c] as u16;
        }
        if WITH_PEN {
            let mut pm = unsafe { *pen3_p0.get_unchecked(i0) };
            while pm != 0 {
                let k = pm.trailing_zeros() as usize;
                pm &= pm - 1;
                if row[k] != 0 {
                    let s = NUM_LEN2_SLOTS + k * NUM_PAIRS + i0;
                    pens[k] += unsafe { *slot_pen.get_unchecked(s) } as u16;
                }
            }
        }
    }

    // Len-3 Pos 1 (s26): 32-byte contiguous SIMD over p1[i1][0..32]
    for idx in off_s26..off_s1 {
        let i1 = unsafe { *ev.l3_i1.get_unchecked(idx) as usize };
        let row = unsafe { grid.p1.get_unchecked(i1) };
        for c in 0..32 {
            costs32[c] += row[c] as u16;
        }
        if WITH_PEN {
            let mut pm = unsafe { *pen3_p1.get_unchecked(i1) };
            if pm != 0 {
                let pk = unsafe { *ev.l3_k012.get_unchecked(idx) };
                let base = NUM_LEN2_SLOTS
                    + ((pk & 0xFF) as usize) * NUM_PAIRS
                    + (((pk >> 16) & 0xFF) as usize);
                while pm != 0 {
                    let k = pm.trailing_zeros() as usize;
                    pm &= pm - 1;
                    if row[k] != 0 {
                        pens[k] += unsafe { *slot_pen.get_unchecked(base + k * NUM_KEYS) } as u16;
                    }
                }
            }
        }
    }

    // Len-3 Pos 2 (s1): 32-byte contiguous SIMD over p2[i2][0..32]
    for idx in off_s1..off_sother {
        let i2 = unsafe { *ev.l3_i2.get_unchecked(idx) as usize };
        let row = unsafe { grid.p2.get_unchecked(i2) };
        for c in 0..32 {
            costs32[c] += row[c] as u16;
        }
        if WITH_PEN {
            let mut pm = unsafe { *pen3_p2.get_unchecked(i2) };
            if pm != 0 {
                let base = NUM_LEN2_SLOTS + i2 * NUM_KEYS;
                while pm != 0 {
                    let k = pm.trailing_zeros() as usize;
                    pm &= pm - 1;
                    if row[k] != 0 {
                        pens[k] += unsafe { *slot_pen.get_unchecked(base + k) } as u16;
                    }
                }
            }
        }
    }

    // Len-3 Repeated-Root (sother: avg ~0.9 entries/root, exact for all 173 repeated-root entries)
    for (j, &occ) in sother.iter().enumerate() {
        let old_s = unsafe { *ev.old_slots_buf.get_unchecked(n2 + j) as usize };
        let stride = occ.stride as usize;
        let base = old_s - old_k * stride;
        for c in 0..NUM_KEYS {
            let s = base + c * stride;
            let q = s - NUM_LEN2_SLOTS;
            let i2 = q / NUM_KEYS;
            let k2 = q - i2 * NUM_KEYS;
            let v = unsafe { *grid.p2.get_unchecked(i2).get_unchecked(k2) };
            costs32[c] += v as u16;
            if WITH_PEN && v != 0 {
                pens[c] += unsafe { *slot_pen.get_unchecked(s) } as u16;
            }
        }
    }

    // 3. Exact zero-branch reverse restore
    for i in (0..n2).rev() {
        unsafe {
            let su = *ev.old_slots_buf.get_unchecked(i) as usize;
            *grid.l2.get_unchecked_mut(su) = *ev.old_cost_buf.get_unchecked(i);
        }
    }
    for i in (0..total_l3).rev() {
        unsafe {
            let i0 = *ev.l3_i0.get_unchecked(i) as usize;
            let i1 = *ev.l3_i1.get_unchecked(i) as usize;
            let i2 = *ev.l3_i2.get_unchecked(i) as usize;
            let pk = *ev.l3_k012.get_unchecked(i);
            let k0 = (pk & 0xFF) as usize;
            let k1 = ((pk >> 8) & 0xFF) as usize;
            let k2 = ((pk >> 16) & 0xFF) as usize;
            let oc = *ev.l3_old_c.get_unchecked(i);
            *grid.p0.get_unchecked_mut(i0).get_unchecked_mut(k0) = oc;
            *grid.p1.get_unchecked_mut(i1).get_unchecked_mut(k1) = oc;
            *grid.p2.get_unchecked_mut(i2).get_unchecked_mut(k2) = oc;
        }
    }

    let mut costs = [0u16; NUM_KEYS];
    costs.copy_from_slice(&costs32[..NUM_KEYS]);
    *moves_evaluated += (NUM_KEYS - 1) as u64;
    (costs, pens)
}

// =============================================================================
// EXACT 26x26 JOINT PAIR TABLE (O(deg) BITMASK CROSS-INTERACTION)
// =============================================================================

fn compute_exact_26x26_table(
    cp: &CompactProblem,
    keys: &[u8],
    slot_counts: &mut [u16],
    entry_slots: &[u16],
    scratch: &mut Scratch,
    r1: usize,
    r2: usize,
    moves_evaluated: &mut u64,
) -> [[i32; NUM_KEYS]; NUM_KEYS] {
    let r1_u16 = r1 as u16;
    let r2_u16 = r2 as u16;
    let old_k1 = keys[r1] as usize;
    let old_k2 = keys[r2] as usize;

    scratch.only1.clear();
    scratch.only2.clear();
    scratch.both.clear();
    scratch.removed_slots.clear();

    let l2_end1 = cp.root_len2_count[r1];
    for (idx, inc) in cp.root_inc[r1].iter().enumerate() {
        let is_len2 = idx < l2_end1;
        let s = entry_slots[inc.eidx as usize];
        slot_counts[s as usize] -= 1;
        scratch.removed_slots.push(s);

        if inc.a == r2_u16 || inc.b == r2_u16 {
            let s1 = inc.stride;
            let mut s2 = 0u16;
            let mut base = inc.base_const as usize;
            if inc.a == r2_u16 {
                s2 += inc.mult_a;
            } else {
                base += (inc.mult_a as usize) * (keys[inc.a as usize] as usize);
            }
            if inc.b == r2_u16 {
                s2 += inc.mult_b;
            } else {
                base += (inc.mult_b as usize) * (keys[inc.b as usize] as usize);
            }
            scratch.both.push((base as u16, s1, s2, is_len2));
        } else {
            let base = (s as usize) - old_k1 * (inc.stride as usize);
            scratch.only1.push((base as u16, inc.stride, is_len2));
        }
    }

    let l2_end2 = cp.root_len2_count[r2];
    for (idx, inc) in cp.root_inc[r2].iter().enumerate() {
        if inc.a == r1_u16 || inc.b == r1_u16 {
            continue;
        }
        let is_len2 = idx < l2_end2;
        let s = entry_slots[inc.eidx as usize];
        slot_counts[s as usize] -= 1;
        scratch.removed_slots.push(s);
        let base = (s as usize) - old_k2 * (inc.stride as usize);
        scratch.only2.push((base as u16, inc.stride, is_len2));
    }

    let mut cost1 = [0i32; NUM_KEYS];
    let mut cost2 = [0i32; NUM_KEYS];
    let mut table = [[0i32; NUM_KEYS]; NUM_KEYS];

    scratch.touched1.clear();
    scratch.touched2.clear();

    for k1 in 0..NUM_KEYS {
        let gen = scratch.next_gen();
        let mut c1 = 0i32;
        let bit1 = 1u32 << k1;
        for &(base, stride, is_len2) in &scratch.only1 {
            let s = base as usize + k1 * (stride as usize);
            let w = if is_len2 { W2 } else { W3 };
            if scratch.seen_gen[s] == gen {
                let cnt = scratch.seen_cnt[s];
                let c_eff = slot_counts[s] as i32 + cnt as i32;
                c1 += w + (c_eff - 1) * WQ;
                scratch.seen_cnt[s] = cnt + 1;
            } else {
                scratch.seen_gen[s] = gen;
                scratch.seen_cnt[s] = 1;
                let bg = slot_counts[s] as i32;
                if bg > 0 {
                    c1 += w;
                    if bg >= 2 {
                        c1 += (bg - 1) * WQ;
                    }
                } else {
                    let prev = scratch.mask1[s];
                    if prev == 0 {
                        scratch.touched1.push(s as u16);
                    }
                    scratch.mask1[s] = prev | bit1;
                }
            }
        }
        cost1[k1] = c1;
    }

    let need_mask2 = !scratch.both.is_empty();
    for k2 in 0..NUM_KEYS {
        let gen = scratch.next_gen();
        let mut c2 = 0i32;
        let bit2 = 1u32 << k2;
        for &(base, stride, is_len2) in &scratch.only2 {
            let s = base as usize + k2 * (stride as usize);
            let w = if is_len2 { W2 } else { W3 };
            if scratch.seen_gen[s] == gen {
                let cnt = scratch.seen_cnt[s];
                let c_eff = slot_counts[s] as i32 + cnt as i32;
                c2 += w + (c_eff - 1) * WQ;
                scratch.seen_cnt[s] = cnt + 1;
            } else {
                scratch.seen_gen[s] = gen;
                scratch.seen_cnt[s] = 1;
                let bg = slot_counts[s] as i32;
                if bg > 0 {
                    c2 += w;
                    if bg >= 2 {
                        c2 += (bg - 1) * WQ;
                    }
                } else {
                    if need_mask2 {
                        let prev = scratch.mask2[s];
                        if prev == 0 {
                            scratch.touched2.push(s as u16);
                        }
                        scratch.mask2[s] = prev | bit2;
                    }
                    let mut m = scratch.mask1[s];
                    while m != 0 {
                        let k1 = m.trailing_zeros() as usize;
                        table[k1][k2] += w;
                        m &= m - 1;
                    }
                }
            }
        }
        cost2[k2] = c2;
    }

    let both_len = scratch.both.len();
    if both_len == 0 {
        for k1 in 0..NUM_KEYS {
            let c1 = cost1[k1];
            let row = &mut table[k1];
            for k2 in 0..NUM_KEYS {
                row[k2] += c1 + cost2[k2];
            }
        }
    } else if both_len == 1 {
        let (base, s1, s2, is_len2) = scratch.both[0];
        let w = if is_len2 { W2 } else { W3 };
        for k1 in 0..NUM_KEYS {
            let c1 = cost1[k1];
            let base_k1 = base as usize + k1 * (s1 as usize);
            let row = &mut table[k1];
            for k2 in 0..NUM_KEYS {
                let mut val = row[k2] + c1 + cost2[k2];
                let s = base_k1 + k2 * (s2 as usize);
                let c_pre = slot_counts[s] as i32
                    + (((scratch.mask1[s] >> k1) & 1) as i32)
                    + (((scratch.mask2[s] >> k2) & 1) as i32);
                if c_pre > 0 {
                    val += w;
                    if c_pre >= 2 {
                        val += (c_pre - 1) * WQ;
                    }
                }
                row[k2] = val;
            }
        }
    } else if both_len <= 8 {
        let mut b_slots = [0usize; 8];
        for k1 in 0..NUM_KEYS {
            let c1 = cost1[k1];
            let row = &mut table[k1];
            for k2 in 0..NUM_KEYS {
                let mut val = row[k2] + c1 + cost2[k2];
                for i in 0..both_len {
                    let (base, s1, s2, is_len2) = scratch.both[i];
                    let s = base as usize + k1 * (s1 as usize) + k2 * (s2 as usize);
                    b_slots[i] = s;
                    let w = if is_len2 { W2 } else { W3 };
                    let mut dup_cnt = 0i32;
                    for j in 0..i {
                        if b_slots[j] == s {
                            dup_cnt += 1;
                        }
                    }
                    let c_pre = slot_counts[s] as i32
                        + (((scratch.mask1[s] >> k1) & 1) as i32)
                        + (((scratch.mask2[s] >> k2) & 1) as i32)
                        + dup_cnt;
                    if c_pre > 0 {
                        val += w;
                        if c_pre >= 2 {
                            val += (c_pre - 1) * WQ;
                        }
                    }
                }
                row[k2] = val;
            }
        }
    } else {
        for k1 in 0..NUM_KEYS {
            let c1 = cost1[k1];
            let row = &mut table[k1];
            for k2 in 0..NUM_KEYS {
                let mut val = row[k2] + c1 + cost2[k2];
                let gen = scratch.next_gen();
                for &(base, s1, s2, is_len2) in &scratch.both {
                    let s = base as usize + k1 * (s1 as usize) + k2 * (s2 as usize);
                    let w = if is_len2 { W2 } else { W3 };
                    let c_pre = slot_counts[s] as i32
                        + (((scratch.mask1[s] >> k1) & 1) as i32)
                        + (((scratch.mask2[s] >> k2) & 1) as i32);
                    if scratch.seen_gen[s] == gen {
                        let cnt = scratch.seen_cnt[s];
                        let c_eff = c_pre + cnt as i32;
                        val += w + (c_eff - 1) * WQ;
                        scratch.seen_cnt[s] = cnt + 1;
                    } else {
                        scratch.seen_gen[s] = gen;
                        scratch.seen_cnt[s] = 1;
                        if c_pre > 0 {
                            val += w;
                            if c_pre >= 2 {
                                val += (c_pre - 1) * WQ;
                            }
                        }
                    }
                }
                row[k2] = val;
            }
        }
    }

    for &s in &scratch.touched1 {
        scratch.mask1[s as usize] = 0;
    }
    for &s in &scratch.touched2 {
        scratch.mask2[s as usize] = 0;
    }
    for &s in &scratch.removed_slots {
        slot_counts[s as usize] += 1;
    }

    *moves_evaluated += (NUM_KEYS * NUM_KEYS - 1) as u64;
    table
}

// =============================================================================
// LINKED-LIST-FREE 64 KB L1 TRANSPOSED-SIMD COOLING & GLS+TABU ENGINE
// =============================================================================

struct FastCoolingState {
    keys: Vec<u8>,
    grid: SimdCostGrid,
    entry_slots: Vec<u16>,
    entry_k: Vec<u32>,
    avoidable_len2: i32,
    avoidable_len3: i32,
    quad_excess: i32,
    state_hash: u64,
}

impl FastCoolingState {
    fn new(cp: &CompactProblem, problem: &Problem) -> Self {
        let mut keys = vec![0u8; cp.n_total + 1];
        keys[cp.n_dyn..cp.n_total].copy_from_slice(&problem.fixed_keys);
        keys[cp.dummy_root] = 0;
        let m = cp.entries.len();
        Self {
            keys,
            grid: SimdCostGrid::new(),
            entry_slots: vec![0u16; m],
            entry_k: vec![0u32; m],
            avoidable_len2: 0,
            avoidable_len3: 0,
            quad_excess: 0,
            state_hash: 0,
        }
    }

    #[inline(always)]
    fn avoidable_total(&self) -> i32 {
        self.avoidable_len2 + self.avoidable_len3
    }

    #[inline(always)]
    fn smooth_score(&self) -> i32 {
        self.avoidable_len3 * W3 + self.avoidable_len2 * W2 + self.quad_excess * WQ
    }

    fn sync_from_tabu_state(&mut self, n_dyn: usize, state: &TabuGlsState) {
        self.keys[..n_dyn].copy_from_slice(&state.keys[..n_dyn]);
        self.entry_slots.copy_from_slice(&state.entry_slots);
        self.entry_k.copy_from_slice(&state.entry_k);
        self.grid.copy_from(&state.grid);
        self.avoidable_len2 = state.avoidable_len2;
        self.avoidable_len3 = state.avoidable_len3;
        self.quad_excess = state.quad_excess;
        self.state_hash = state.state_hash;
    }

    fn rebuild(&mut self, cp: &CompactProblem, dyn_keys: &[u8]) {
        self.keys[..cp.n_dyn].copy_from_slice(dyn_keys);
        self.grid.clear();
        self.avoidable_len2 = 0;
        self.avoidable_len3 = 0;
        self.quad_excess = 0;

        for (idx, &e) in cp.entries.iter().enumerate() {
            let k0 = self.keys[e.r0 as usize] as usize;
            let k1 = self.keys[e.r1 as usize] as usize;
            if e.len == 2 {
                let s = k0 * NUM_KEYS + k1;
                self.entry_slots[idx] = s as u16;
                self.entry_k[idx] = (k0 as u32) | ((k1 as u32) << 8);
                let old = self.grid.l2[s];
                if old == 0 {
                    self.grid.l2[s] = W2_U16 as u8;
                } else {
                    self.avoidable_len2 += 1;
                    self.quad_excess += (old - W2_U16 as u8) as i32;
                    self.grid.l2[s] = old + 1;
                }
            } else {
                let k2 = self.keys[e.r2 as usize] as usize;
                let s = NUM_LEN2_SLOTS + (k0 * NUM_KEYS + k1) * NUM_KEYS + k2;
                self.entry_slots[idx] = s as u16;
                self.entry_k[idx] = pack_k012(k0, k1, k2);
                let old = unsafe { self.grid.get_l3(k0, k1, k2) };
                if old == 0 {
                    unsafe {
                        self.grid.set_l3(k0, k1, k2, W3_U16 as u8);
                    }
                } else {
                    self.avoidable_len3 += 1;
                    self.quad_excess += (old - W3_U16 as u8) as i32;
                    unsafe {
                        self.grid.set_l3(k0, k1, k2, old + 1);
                    }
                }
            }
        }
    }

    #[inline]
    fn move_root_fast(&mut self, cp: &CompactProblem, r: usize, new_key: u8) {
        let old_key = self.keys[r];
        if old_key == new_key {
            return;
        }
        self.keys[r] = new_key;
        let ok = old_key as usize;
        let nk = new_key as usize;
        let dk = (nk as isize) - (ok as isize);
        let mut dl2 = 0i32;
        let mut dl3 = 0i32;
        let mut dq = 0i32;
        const W2B: u8 = W2_U16 as u8;
        const W3B: u8 = W3_U16 as u8;

        for &occ in cp.fast_l2(r) {
            let eidx = occ.eidx as usize;
            let old_s = unsafe { *self.entry_slots.get_unchecked(eidx) as usize };
            let new_s = (old_s as isize + dk * (occ.stride as isize)) as usize;
            let prev_old = unsafe { *self.grid.l2.get_unchecked(old_s) };
            let next_old = if prev_old == W2B { 0 } else { prev_old - 1 };
            unsafe {
                *self.grid.l2.get_unchecked_mut(old_s) = next_old;
            }
            dl2 -= (next_old != 0) as i32;
            dq -= next_old.saturating_sub(W2B) as i32;

            let prev_new = unsafe { *self.grid.l2.get_unchecked(new_s) };
            dl2 += (prev_new != 0) as i32;
            dq += prev_new.saturating_sub(W2B) as i32;
            let next_new = if prev_new == 0 { W2B } else { prev_new + 1 };
            unsafe {
                *self.grid.l2.get_unchecked_mut(new_s) = next_new;
                *self.entry_slots.get_unchecked_mut(eidx) = new_s as u16;
            }
        }

        let dk676 = dk * (NUM_PAIRS as isize);
        for &eidx_u16 in cp.fast_s676(r) {
            let eidx = eidx_u16 as usize;
            let pk = unsafe { *self.entry_k.get_unchecked(eidx) };
            let k1 = ((pk >> 8) & 0xFF) as usize;
            let k2 = ((pk >> 16) & 0xFF) as usize;
            unsafe {
                let prev_old = self.grid.get_l3(ok, k1, k2);
                let next_old = if prev_old == W3B { 0 } else { prev_old - 1 };
                self.grid.set_l3(ok, k1, k2, next_old);
                dl3 -= (next_old != 0) as i32;
                dq -= next_old.saturating_sub(W3B) as i32;

                let prev_new = self.grid.get_l3(nk, k1, k2);
                dl3 += (prev_new != 0) as i32;
                dq += prev_new.saturating_sub(W3B) as i32;
                let next_new = if prev_new == 0 { W3B } else { prev_new + 1 };
                self.grid.set_l3(nk, k1, k2, next_new);

                *self.entry_k.get_unchecked_mut(eidx) = (pk & !0xFF) | (nk as u32);
                let old_s = *self.entry_slots.get_unchecked(eidx) as isize;
                *self.entry_slots.get_unchecked_mut(eidx) = (old_s + dk676) as u16;
            }
        }

        let dk26 = dk * (NUM_KEYS as isize);
        for &eidx_u16 in cp.fast_s26(r) {
            let eidx = eidx_u16 as usize;
            let pk = unsafe { *self.entry_k.get_unchecked(eidx) };
            let k0 = (pk & 0xFF) as usize;
            let k2 = ((pk >> 16) & 0xFF) as usize;
            unsafe {
                let prev_old = self.grid.get_l3(k0, ok, k2);
                let next_old = if prev_old == W3B { 0 } else { prev_old - 1 };
                self.grid.set_l3(k0, ok, k2, next_old);
                dl3 -= (next_old != 0) as i32;
                dq -= next_old.saturating_sub(W3B) as i32;

                let prev_new = self.grid.get_l3(k0, nk, k2);
                dl3 += (prev_new != 0) as i32;
                dq += prev_new.saturating_sub(W3B) as i32;
                let next_new = if prev_new == 0 { W3B } else { prev_new + 1 };
                self.grid.set_l3(k0, nk, k2, next_new);

                *self.entry_k.get_unchecked_mut(eidx) = (pk & !0xFF00) | ((nk as u32) << 8);
                let old_s = *self.entry_slots.get_unchecked(eidx) as isize;
                *self.entry_slots.get_unchecked_mut(eidx) = (old_s + dk26) as u16;
            }
        }

        let dk1 = dk;
        for &eidx_u16 in cp.fast_s1(r) {
            let eidx = eidx_u16 as usize;
            let pk = unsafe { *self.entry_k.get_unchecked(eidx) };
            let k0 = (pk & 0xFF) as usize;
            let k1 = ((pk >> 8) & 0xFF) as usize;
            unsafe {
                let prev_old = self.grid.get_l3(k0, k1, ok);
                let next_old = if prev_old == W3B { 0 } else { prev_old - 1 };
                self.grid.set_l3(k0, k1, ok, next_old);
                dl3 -= (next_old != 0) as i32;
                dq -= next_old.saturating_sub(W3B) as i32;

                let prev_new = self.grid.get_l3(k0, k1, nk);
                dl3 += (prev_new != 0) as i32;
                dq += prev_new.saturating_sub(W3B) as i32;
                let next_new = if prev_new == 0 { W3B } else { prev_new + 1 };
                self.grid.set_l3(k0, k1, nk, next_new);

                *self.entry_k.get_unchecked_mut(eidx) = (pk & !0xFF_0000) | ((nk as u32) << 16);
                let old_s = *self.entry_slots.get_unchecked(eidx) as isize;
                *self.entry_slots.get_unchecked_mut(eidx) = (old_s + dk1) as u16;
            }
        }

        for &occ in cp.fast_sother(r) {
            let eidx = occ.eidx as usize;
            let pk = unsafe { *self.entry_k.get_unchecked(eidx) };
            let ok0 = (pk & 0xFF) as usize;
            let ok1 = ((pk >> 8) & 0xFF) as usize;
            let ok2 = ((pk >> 16) & 0xFF) as usize;
            let e = unsafe { *cp.entries.get_unchecked(eidx) };
            let nk0 = unsafe { *self.keys.get_unchecked(e.r0 as usize) as usize };
            let nk1 = unsafe { *self.keys.get_unchecked(e.r1 as usize) as usize };
            let nk2 = unsafe { *self.keys.get_unchecked(e.r2 as usize) as usize };
            unsafe {
                let prev_old = self.grid.get_l3(ok0, ok1, ok2);
                let next_old = if prev_old == W3B { 0 } else { prev_old - 1 };
                self.grid.set_l3(ok0, ok1, ok2, next_old);
                dl3 -= (next_old != 0) as i32;
                dq -= next_old.saturating_sub(W3B) as i32;

                let prev_new = self.grid.get_l3(nk0, nk1, nk2);
                dl3 += (prev_new != 0) as i32;
                dq += prev_new.saturating_sub(W3B) as i32;
                let next_new = if prev_new == 0 { W3B } else { prev_new + 1 };
                self.grid.set_l3(nk0, nk1, nk2, next_new);

                *self.entry_k.get_unchecked_mut(eidx) = pack_k012(nk0, nk1, nk2);
                let new_s = NUM_LEN2_SLOTS + (nk0 * NUM_KEYS + nk1) * NUM_KEYS + nk2;
                *self.entry_slots.get_unchecked_mut(eidx) = new_s as u16;
            }
        }

        self.avoidable_len2 += dl2;
        self.avoidable_len3 += dl3;
        self.quad_excess += dq;
    }

    /// Blazing-fast zero-linked-list Island-0 Reactive Tabu + Max-Utility GLS
    /// Escape-and-Collapse Burst running directly on the 64 KB Transposed SIMD Grid!
    /// Uses exact `(costs, pens)` from `eval_simd_all_26::<true>` for exact aspiration & exact RRT cap!
    fn gls_tabu_escape_and_collapse(
        &mut self,
        cp: &CompactProblem,
        scratch: &mut Scratch,
        zobrist: &[[u64; NUM_KEYS]],
        slot_pen: &[u8],
        pen3_p0: &[u32; NUM_PAIRS],
        pen3_p1: &[u32; NUM_PAIRS],
        pen3_p2: &[u32; NUM_PAIRS],
        rng: &mut FastRng,
        escape_sweeps: usize,
        collapse_sweeps: usize,
        w_gls: i32,
        has_pen: bool,
        temp: f64,
        rrt_cap_cols: i32,
        all_order: &mut [usize],
        tabu_until: &mut [u64],
        rts_hashes: &mut [u64],
        rts_iters: &mut [u64],
        sweep_idx: &mut u64,
        base_tenure: &mut f64,
        last_revisit_sw: &mut u64,
        best: &mut BestTracker,
        config: &SolveConfig,
        iterations: &mut u64,
        moves_evaluated: &mut u64,
    ) -> bool {
        const RTS_MASK: usize = 16383;
        let mut exp_lut = [0.0_f64; EXP_LUT_LEN];
        rebuild_exp_lut(&mut exp_lut, temp, W3 as f64);

        let mut improved_global = false;
        let rrt_cap_sm = rrt_cap_cols * W3;

        // 1. Escape Phase: Exact Reactive Tabu + Sparse-Bitmask Max-Utility GLS
        for _sw in 0..escape_sweeps {
            *sweep_idx += 1;
            let cur_sw = *sweep_idx;
            for i in (1..all_order.len()).rev() {
                let j = rng.gen_range(i + 1);
                all_order.swap(i, j);
            }

            for idx in 0..all_order.len() {
                let r = all_order[idx];
                let ok = self.keys[r] as usize;
                let r_base = r * NUM_KEYS;
                let cur_sm = self.smooth_score();
                let best_sm = best.best_smooth_ref();

                let (costs, pens) = if has_pen {
                    eval_simd_all_26::<true>(
                        cp,
                        &self.keys,
                        &mut self.grid,
                        &self.entry_slots,
                        &self.entry_k,
                        slot_pen,
                        pen3_p0,
                        pen3_p1,
                        pen3_p2,
                        &mut scratch.eval,
                        r,
                        moves_evaluated,
                    )
                } else {
                    eval_simd_all_26::<false>(
                        cp,
                        &self.keys,
                        &mut self.grid,
                        &self.entry_slots,
                        &self.entry_k,
                        slot_pen,
                        pen3_p0,
                        pen3_p1,
                        pen3_p2,
                        &mut scratch.eval,
                        r,
                        moves_evaluated,
                    )
                };

                let rem_sm = costs[ok] as i32;
                if rem_sm == 0 && (cur_sw & 3) != 0 {
                    continue;
                }
                let ok_aug = if has_pen {
                    rem_sm + (pens[ok] as i32) * w_gls
                } else {
                    rem_sm
                };

                let mut asp_k = usize::MAX;
                let mut asp_sm = i32::MAX;
                let mut best_k = usize::MAX;
                let mut best_d_aug = i32::MAX;
                let mut best_d_sm = i32::MAX;
                let mut ties = 0usize;

                for k in 0..NUM_KEYS {
                    if k == ok {
                        continue;
                    }
                    let k_sm = costs[k] as i32;
                    let d_sm = k_sm - rem_sm;
                    let cand_sm = cur_sm + d_sm;

                    // Exact global aspiration (true smooth score strictly beats best!)
                    if cand_sm < best_sm && k_sm < asp_sm {
                        asp_sm = k_sm;
                        asp_k = k;
                    }

                    if cur_sw >= tabu_until[r_base + k] {
                        let k_aug = if has_pen {
                            k_sm + (pens[k] as i32) * w_gls
                        } else {
                            k_sm
                        };
                        let d_aug = k_aug - ok_aug;
                        if d_aug < best_d_aug || (d_aug == best_d_aug && d_sm < best_d_sm) {
                            best_d_aug = d_aug;
                            best_d_sm = d_sm;
                            best_k = k;
                            ties = 1;
                        } else if d_aug == best_d_aug && d_sm == best_d_sm {
                            ties += 1;
                            if rng.gen_range(ties) == 0 {
                                best_k = k;
                            }
                        }
                    }
                }

                let chosen = if asp_k != usize::MAX {
                    Some(asp_k)
                } else if best_k != usize::MAX {
                    let cand_sm = cur_sm + best_d_sm;
                    if best_d_aug < 0 && cand_sm <= best_sm + rrt_cap_sm + W3 * 4 {
                        Some(best_k)
                    } else if cand_sm <= best_sm + rrt_cap_sm {
                        if best_d_aug <= 0 {
                            Some(best_k)
                        } else {
                            let diff = best_d_aug as usize;
                            if diff < EXP_LUT_LEN && rng.next_f64() < exp_lut[diff] {
                                Some(best_k)
                            } else {
                                None
                            }
                        }
                    } else if best_d_sm < 0 {
                        Some(best_k)
                    } else {
                        None
                    }
                } else {
                    None
                };

                if let Some(nk) = chosen {
                    self.state_hash ^= zobrist[r][ok] ^ zobrist[r][nk];
                    self.move_root_fast(cp, r, nk as u8);
                    *iterations += 1;
                    let ten = (*base_tenure as u64) + (rng.gen_range(4) as u64);
                    tabu_until[r_base + ok] = cur_sw + ten;

                    if self.avoidable_total() <= best.best_avoidable() {
                        if best.consider(
                            self.avoidable_total(),
                            self.avoidable_len2,
                            self.quad_excess,
                            &self.keys[..cp.n_dyn],
                            config.elapsed_secs(),
                        ) {
                            improved_global = true;
                        }
                    }
                }
            }

            // Reactive Tabu Zobrist cycle detection
            let h = self.state_hash;
            let h_slot = (h as usize) & RTS_MASK;
            if rts_hashes[h_slot] == h && cur_sw.saturating_sub(rts_iters[h_slot]) < 320 {
                *base_tenure = (*base_tenure * 1.18).min(14.0);
                *last_revisit_sw = cur_sw;
            } else if cur_sw.saturating_sub(*last_revisit_sw) > 180 {
                *base_tenure = (*base_tenure * 0.92).max(2.0);
                *last_revisit_sw = cur_sw;
            }
            rts_hashes[h_slot] = h;
            rts_iters[h_slot] = cur_sw;
        }

        // 2. Collapse Phase: Pure-Objective Low-T Settling Sweeps
        let mut settle_lut = [0.0_f64; EXP_LUT_LEN];
        rebuild_exp_lut(&mut settle_lut, 0.08, W3 as f64);
        for _sw in 0..collapse_sweeps {
            for i in (1..all_order.len()).rev() {
                let j = rng.gen_range(i + 1);
                all_order.swap(i, j);
            }
            for idx in 0..all_order.len() {
                let r = all_order[idx];
                let ok = self.keys[r] as usize;
                let (costs, _) = eval_simd_all_26::<false>(
                    cp,
                    &self.keys,
                    &mut self.grid,
                    &self.entry_slots,
                    &self.entry_k,
                    slot_pen,
                    pen3_p0,
                    pen3_p1,
                    pen3_p2,
                    &mut scratch.eval,
                    r,
                    moves_evaluated,
                );
                let rem_c = costs[ok] as i32;
                if rem_c == 0 {
                    continue;
                }
                let mut best_k = ok;
                let mut best_d = i32::MAX;
                let mut ties = 0usize;
                for k in 0..NUM_KEYS {
                    if k == ok {
                        continue;
                    }
                    let d = (costs[k] as i32) - rem_c;
                    if d < best_d {
                        best_d = d;
                        best_k = k;
                        ties = 1;
                    } else if d == best_d {
                        ties += 1;
                        if rng.gen_range(ties) == 0 {
                            best_k = k;
                        }
                    }
                }
                let do_move = best_d <= 0
                    || ((best_d as usize) < EXP_LUT_LEN
                        && rng.next_f64() < settle_lut[best_d as usize]);
                if do_move && best_k != ok {
                    self.move_root_fast(cp, r, best_k as u8);
                    *iterations += 1;
                    if self.avoidable_total() <= best.best_avoidable() {
                        if best.consider(
                            self.avoidable_total(),
                            self.avoidable_len2,
                            self.quad_excess,
                            &self.keys[..cp.n_dyn],
                            config.elapsed_secs(),
                        ) {
                            improved_global = true;
                        }
                    }
                }
            }
        }

        // 3. Fast Pure 1-Opt Fixed-Point Polish directly on Transposed SIMD Grid
        for _pass in 0..8 {
            let mut imp = false;
            for idx in 0..all_order.len() {
                let r = all_order[idx];
                let ok = self.keys[r] as usize;
                let (costs, _) = eval_simd_all_26::<false>(
                    cp,
                    &self.keys,
                    &mut self.grid,
                    &self.entry_slots,
                    &self.entry_k,
                    slot_pen,
                    pen3_p0,
                    pen3_p1,
                    pen3_p2,
                    &mut scratch.eval,
                    r,
                    moves_evaluated,
                );
                let rem_c = costs[ok];
                if rem_c == 0 {
                    continue;
                }
                let mut min_c = rem_c;
                let mut best_k = ok;
                let mut ties = 0usize;
                for k in 0..NUM_KEYS {
                    if k == ok {
                        continue;
                    }
                    let c = costs[k];
                    if c < min_c {
                        min_c = c;
                        best_k = k;
                        ties = 1;
                    } else if c == min_c && min_c < rem_c {
                        ties += 1;
                        if rng.gen_range(ties) == 0 {
                            best_k = k;
                        }
                    }
                }
                if best_k != ok {
                    let before = self.smooth_score();
                    self.move_root_fast(cp, r, best_k as u8);
                    if self.smooth_score() < before {
                        imp = true;
                        *iterations += 1;
                        if self.avoidable_total() <= best.best_avoidable() {
                            if best.consider(
                                self.avoidable_total(),
                                self.avoidable_len2,
                                self.quad_excess,
                                &self.keys[..cp.n_dyn],
                                config.elapsed_secs(),
                            ) {
                                improved_global = true;
                            }
                        }
                    } else {
                        self.move_root_fast(cp, r, ok as u8);
                    }
                }
            }
            if !imp {
                break;
            }
        }

        improved_global
    }

    fn gibbs_sweep_with_lut(
        &mut self,
        cp: &CompactProblem,
        ev: &mut EvalScratch,
        rng: &mut FastRng,
        lut: &[f64; EXP_LUT_LEN],
        order: &mut [usize],
        moves_evaluated: &mut u64,
    ) {
        const EMPTY_PEN: [u8; 1] = [0];
        const EMPTY_MASK: [u32; NUM_PAIRS] = [0; NUM_PAIRS];
        for i in (1..order.len()).rev() {
            let j = rng.gen_range(i + 1);
            order.swap(i, j);
        }

        let mut probs = [0.0_f64; NUM_KEYS];

        for &r in order.iter() {
            let (costs, _) = eval_simd_all_26::<false>(
                cp,
                &self.keys,
                &mut self.grid,
                &self.entry_slots,
                &self.entry_k,
                &EMPTY_PEN,
                &EMPTY_MASK,
                &EMPTY_MASK,
                &EMPTY_MASK,
                ev,
                r,
                moves_evaluated,
            );
            let mut min_c = u16::MAX;
            for &c in &costs {
                if c < min_c {
                    min_c = c;
                }
            }
            let mut sum = 0.0_f64;
            for k in 0..NUM_KEYS {
                let diff = (costs[k] - min_c) as usize;
                let p = if diff < EXP_LUT_LEN { lut[diff] } else { 0.0 };
                sum += p;
                probs[k] = sum;
            }
            let u = rng.next_f64() * sum;
            let mut chosen = NUM_KEYS - 1;
            for k in 0..(NUM_KEYS - 1) {
                if u <= probs[k] {
                    chosen = k;
                    break;
                }
            }
            if chosen as u8 != self.keys[r] {
                self.move_root_fast(cp, r, chosen as u8);
            }
        }
    }

    fn gibbs_26x26_pair_move(
        &mut self,
        cp: &CompactProblem,
        scratch: &mut Scratch,
        tmp_counts: &mut [u16; NUM_SLOTS],
        r1: usize,
        r2: usize,
        inv_temp_scaled: f64,
        rng: &mut FastRng,
        moves_evaluated: &mut u64,
    ) {
        if r1 == r2 {
            return;
        }
        for s in 0..NUM_LEN2_SLOTS {
            let c = self.grid.l2[s];
            tmp_counts[s] = if c == 0 {
                0
            } else {
                (c - (W2_U16 as u8 - 1)) as u16
            };
        }
        let mut s = NUM_LEN2_SLOTS;
        for i2 in 0..NUM_PAIRS {
            let row = &self.grid.p2[i2];
            for k2 in 0..NUM_KEYS {
                let c = row[k2];
                tmp_counts[s] = if c == 0 {
                    0
                } else {
                    (c - (W3_U16 as u8 - 1)) as u16
                };
                s += 1;
            }
        }
        let table = compute_exact_26x26_table(
            cp,
            &self.keys,
            tmp_counts,
            &self.entry_slots,
            scratch,
            r1,
            r2,
            moves_evaluated,
        );

        let mut min_v = i32::MAX;
        for row in &table {
            for &v in row {
                if v < min_v {
                    min_v = v;
                }
            }
        }

        let cutoff = (16.0 / inv_temp_scaled) as i64;
        scratch.gibbs_cands.clear();
        let mut sum = 0.0_f64;
        for k1 in 0..NUM_KEYS {
            let row = &table[k1];
            for k2 in 0..NUM_KEYS {
                let diff = (row[k2] as i64) - (min_v as i64);
                if diff <= cutoff {
                    let w = (-(diff as f64) * inv_temp_scaled).exp();
                    scratch.gibbs_cands.push((k1 as u8, k2 as u8, w));
                    sum += w;
                }
            }
        }

        let mut u = rng.next_f64() * sum;
        let mut chosen = (scratch.gibbs_cands[0].0, scratch.gibbs_cands[0].1);
        for &(k1, k2, w) in &scratch.gibbs_cands {
            u -= w;
            if u <= 0.0 {
                chosen = (k1, k2);
                break;
            }
        }

        self.move_root_fast(cp, r1, chosen.0);
        self.move_root_fast(cp, r2, chosen.1);
    }
}

// =============================================================================
// FULL ISLAND-0 TABU+GLS STATE (CONFLICT-INDEXED + 64 KB SIMD GRID + BITMASK GLS)
// =============================================================================

struct TabuGlsState {
    keys: Vec<u8>,
    entry_slots: Vec<u16>,
    entry_k: Vec<u32>,
    slot_counts: [u16; NUM_SLOTS],
    grid: SimdCostGrid,
    slot_pen: [u8; NUM_SLOTS],
    pen3_p0: [u32; NUM_PAIRS],
    pen3_p1: [u32; NUM_PAIRS],
    pen3_p2: [u32; NUM_PAIRS],

    // Intrusive doubly-linked lists per slot for O(1) conflict & blocker lookup
    slot_head: [u16; NUM_SLOTS],
    entry_prev: Vec<u16>,
    entry_next: Vec<u16>,

    // Dense colliding & penalized slot sets
    colliding_slots: Vec<u16>,
    colliding_pos: [u16; NUM_SLOTS],
    colliding_len2_slots: Vec<u16>,
    colliding_len2_pos: [u16; NUM_LEN2_SLOTS],
    colliding_heavy_slots: Vec<u16>,
    colliding_heavy_pos: [u16; NUM_SLOTS],
    penalized_slots: Vec<u16>,

    // Exact avoidable counters
    avoidable_len2: i32,
    avoidable_len3: i32,
    quad_excess: i32,

    // Incremental Zobrist hash for Reactive Tabu cycle detection
    zobrist: Vec<[u64; NUM_KEYS]>,
    state_hash: u64,

    // Epoch stamps
    stamp: Vec<u32>,
    cur_stamp: u32,
    moves_evaluated: u64,
}

impl TabuGlsState {
    fn new(cp: &CompactProblem, problem: &Problem, rng: &mut FastRng) -> Self {
        let mut keys = vec![0u8; cp.n_total + 1];
        keys[cp.n_dyn..cp.n_total].copy_from_slice(&problem.fixed_keys);
        keys[cp.dummy_root] = 0;

        let mut zobrist = vec![[0u64; NUM_KEYS]; cp.n_dyn];
        for row in &mut zobrist {
            for v in row.iter_mut() {
                *v = rng.next_u64();
            }
        }

        let m = cp.entries.len();
        Self {
            keys,
            entry_slots: vec![NONE16; m],
            entry_k: vec![0u32; m],
            slot_counts: [0u16; NUM_SLOTS],
            grid: SimdCostGrid::new(),
            slot_pen: [0u8; NUM_SLOTS],
            pen3_p0: [0u32; NUM_PAIRS],
            pen3_p1: [0u32; NUM_PAIRS],
            pen3_p2: [0u32; NUM_PAIRS],
            slot_head: [NONE16; NUM_SLOTS],
            entry_prev: vec![NONE16; m],
            entry_next: vec![NONE16; m],
            colliding_slots: Vec::with_capacity(256),
            colliding_pos: [NONE16; NUM_SLOTS],
            colliding_len2_slots: Vec::with_capacity(64),
            colliding_len2_pos: [NONE16; NUM_LEN2_SLOTS],
            colliding_heavy_slots: Vec::with_capacity(64),
            colliding_heavy_pos: [NONE16; NUM_SLOTS],
            penalized_slots: Vec::with_capacity(256),
            avoidable_len2: 0,
            avoidable_len3: 0,
            quad_excess: 0,
            zobrist,
            state_hash: 0,
            stamp: vec![0u32; cp.n_dyn],
            cur_stamp: 1,
            moves_evaluated: 0,
        }
    }

    #[inline(always)]
    fn avoidable_total(&self) -> i32 {
        self.avoidable_len2 + self.avoidable_len3
    }

    #[inline(always)]
    fn smooth_score(&self) -> i32 {
        self.avoidable_len3 * W3 + self.avoidable_len2 * W2 + self.quad_excess * WQ
    }

    #[inline(always)]
    fn next_stamp(&mut self) -> u32 {
        self.cur_stamp = self.cur_stamp.wrapping_add(1);
        if self.cur_stamp == 0 {
            self.stamp.fill(0);
            self.cur_stamp = 1;
        }
        self.cur_stamp
    }

    #[inline(always)]
    fn set_pen3_bit(&mut self, slot: usize, on: bool) {
        if slot >= NUM_LEN2_SLOTS {
            let (k0, k1, k2) = l3_slot_to_keys(slot);
            if on {
                self.pen3_p0[k1 * NUM_KEYS + k2] |= 1u32 << k0;
                self.pen3_p1[k0 * NUM_KEYS + k2] |= 1u32 << k1;
                self.pen3_p2[k0 * NUM_KEYS + k1] |= 1u32 << k2;
            } else {
                self.pen3_p0[k1 * NUM_KEYS + k2] &= !(1u32 << k0);
                self.pen3_p1[k0 * NUM_KEYS + k2] &= !(1u32 << k1);
                self.pen3_p2[k0 * NUM_KEYS + k1] &= !(1u32 << k2);
            }
        }
    }

    fn clear_penalties(&mut self) {
        while let Some(s_u16) = self.penalized_slots.pop() {
            let s = s_u16 as usize;
            self.slot_pen[s] = 0;
            self.set_pen3_bit(s, false);
        }
    }

    fn decay_penalties(&mut self) {
        let mut i = 0;
        while i < self.penalized_slots.len() {
            let s = self.penalized_slots[i] as usize;
            let p = self.slot_pen[s];
            let new_p = p.saturating_sub(1).min(((p as u16 * 3) >> 2) as u8);
            self.slot_pen[s] = new_p;
            if new_p == 0 {
                self.set_pen3_bit(s, false);
                self.penalized_slots.swap_remove(i);
            } else {
                i += 1;
            }
        }
    }

    /// Multiplicity- & Len-2-weighted Max-Utility GLS update.
    fn bump_gls_penalties(&mut self, delta: u8) {
        if self.colliding_slots.is_empty() {
            return;
        }
        let mut max_util: u32 = 0;
        for &s_u16 in &self.colliding_slots {
            let s = s_u16 as usize;
            let c = self.slot_counts[s] as u32;
            let excess = c.saturating_sub(1);
            let heavy_mult = if c >= 3 { 2 } else { 1 };
            let l2_mult = if s < NUM_LEN2_SLOTS { 2 } else { 1 };
            let util = (excess * heavy_mult * l2_mult * 64) / (1 + self.slot_pen[s] as u32);
            if util > max_util {
                max_util = util;
            }
        }
        let thresh = (max_util * 82) / 100;
        let n_coll = self.colliding_slots.len();
        for idx in 0..n_coll {
            let s = self.colliding_slots[idx] as usize;
            let old_p = self.slot_pen[s];
            if old_p >= MAX_SLOT_PEN {
                continue;
            }
            let c = self.slot_counts[s] as u32;
            let excess = c.saturating_sub(1);
            let heavy_mult = if c >= 3 { 2 } else { 1 };
            let l2_mult = if s < NUM_LEN2_SLOTS { 2 } else { 1 };
            let util = (excess * heavy_mult * l2_mult * 64) / (1 + old_p as u32);
            if util >= thresh {
                let new_p = old_p.saturating_add(delta).min(MAX_SLOT_PEN);
                self.slot_pen[s] = new_p;
                if old_p == 0 {
                    self.set_pen3_bit(s, true);
                    self.penalized_slots.push(s as u16);
                }
            }
        }
    }

    #[inline(always)]
    fn insert_entry(&mut self, eidx: usize, slot: usize) {
        let old_cnt = self.slot_counts[slot];
        let new_cnt = old_cnt + 1;
        self.slot_counts[slot] = new_cnt;
        if slot < NUM_LEN2_SLOTS {
            self.grid.l2[slot] = cost_l2_u8(new_cnt);
        } else {
            let (k0, k1, k2) = l3_slot_to_keys(slot);
            unsafe {
                self.grid.set_l3(k0, k1, k2, cost_l3_u8(new_cnt));
            }
            self.entry_k[eidx] = pack_k012(k0, k1, k2);
        }
        if old_cnt > 0 {
            if slot < NUM_LEN2_SLOTS {
                self.avoidable_len2 += 1;
            } else {
                self.avoidable_len3 += 1;
            }
            if old_cnt == 1 {
                self.colliding_pos[slot] = self.colliding_slots.len() as u16;
                self.colliding_slots.push(slot as u16);
                if slot < NUM_LEN2_SLOTS {
                    self.colliding_len2_pos[slot] = self.colliding_len2_slots.len() as u16;
                    self.colliding_len2_slots.push(slot as u16);
                }
            } else {
                self.quad_excess += (old_cnt - 1) as i32;
                if old_cnt == 2 {
                    self.colliding_heavy_pos[slot] = self.colliding_heavy_slots.len() as u16;
                    self.colliding_heavy_slots.push(slot as u16);
                }
            }
        }

        let head = self.slot_head[slot];
        self.entry_prev[eidx] = NONE16;
        self.entry_next[eidx] = head;
        if head != NONE16 {
            self.entry_prev[head as usize] = eidx as u16;
        }
        self.slot_head[slot] = eidx as u16;
        self.entry_slots[eidx] = slot as u16;
    }

    #[inline(always)]
    fn remove_entry(&mut self, eidx: usize, slot: usize) {
        let new_cnt = self.slot_counts[slot] - 1;
        self.slot_counts[slot] = new_cnt;
        if slot < NUM_LEN2_SLOTS {
            self.grid.l2[slot] = cost_l2_u8(new_cnt);
        } else {
            let pk = self.entry_k[eidx];
            let k0 = (pk & 0xFF) as usize;
            let k1 = ((pk >> 8) & 0xFF) as usize;
            let k2 = ((pk >> 16) & 0xFF) as usize;
            unsafe {
                self.grid.set_l3(k0, k1, k2, cost_l3_u8(new_cnt));
            }
        }
        if new_cnt > 0 {
            if slot < NUM_LEN2_SLOTS {
                self.avoidable_len2 -= 1;
            } else {
                self.avoidable_len3 -= 1;
            }
            if new_cnt == 1 {
                let pos = self.colliding_pos[slot] as usize;
                let last = self.colliding_slots.pop().unwrap();
                if pos < self.colliding_slots.len() {
                    self.colliding_slots[pos] = last;
                    self.colliding_pos[last as usize] = pos as u16;
                }
                self.colliding_pos[slot] = NONE16;

                if slot < NUM_LEN2_SLOTS {
                    let pos2 = self.colliding_len2_pos[slot] as usize;
                    let last2 = self.colliding_len2_slots.pop().unwrap();
                    if pos2 < self.colliding_len2_slots.len() {
                        self.colliding_len2_slots[pos2] = last2;
                        self.colliding_len2_pos[last2 as usize] = pos2 as u16;
                    }
                    self.colliding_len2_pos[slot] = NONE16;
                }
            } else {
                self.quad_excess -= (new_cnt - 1) as i32;
                if new_cnt == 2 {
                    let posh = self.colliding_heavy_pos[slot] as usize;
                    let lasth = self.colliding_heavy_slots.pop().unwrap();
                    if posh < self.colliding_heavy_slots.len() {
                        self.colliding_heavy_slots[posh] = lasth;
                        self.colliding_heavy_pos[lasth as usize] = posh as u16;
                    }
                    self.colliding_heavy_pos[slot] = NONE16;
                }
            }
        }

        let prev = self.entry_prev[eidx];
        let next = self.entry_next[eidx];
        if prev != NONE16 {
            self.entry_next[prev as usize] = next;
        } else {
            self.slot_head[slot] = next;
        }
        if next != NONE16 {
            self.entry_prev[next as usize] = prev;
        }
        self.entry_slots[eidx] = NONE16;
    }

    fn load_assignment(&mut self, cp: &CompactProblem, dyn_keys: &[u8]) {
        self.keys[..cp.n_dyn].copy_from_slice(dyn_keys);
        self.slot_counts.fill(0);
        self.grid.clear();
        self.slot_head.fill(NONE16);

        for &s in &self.colliding_slots {
            self.colliding_pos[s as usize] = NONE16;
        }
        self.colliding_slots.clear();
        for &s in &self.colliding_len2_slots {
            self.colliding_len2_pos[s as usize] = NONE16;
        }
        self.colliding_len2_slots.clear();
        for &s in &self.colliding_heavy_slots {
            self.colliding_heavy_pos[s as usize] = NONE16;
        }
        self.colliding_heavy_slots.clear();

        self.avoidable_len2 = 0;
        self.avoidable_len3 = 0;
        self.quad_excess = 0;
        self.state_hash = 0;

        for r in 0..cp.n_dyn {
            self.state_hash ^= self.zobrist[r][self.keys[r] as usize];
        }

        for (eidx, &e) in cp.entries.iter().enumerate() {
            let s = CompactProblem::entry_slot(e, &self.keys);
            self.insert_entry(eidx, s);
        }
    }

    #[inline]
    fn restore_keys(&mut self, cp: &CompactProblem, saved_keys: &[u8]) {
        for r in 0..cp.n_dyn {
            let target = saved_keys[r];
            if self.keys[r] != target {
                self.apply_move(cp, r, target);
            }
        }
    }

    #[inline]
    fn apply_move(&mut self, cp: &CompactProblem, r: usize, new_key: u8) {
        let _ = self.move_root_track(cp, r, new_key, None);
    }

    #[inline]
    fn move_root_track(
        &mut self,
        cp: &CompactProblem,
        r: usize,
        new_key: u8,
        mut created_slots: Option<&mut Vec<u16>>,
    ) -> i32 {
        let old_key = self.keys[r];
        if old_key == new_key {
            return 0;
        }
        let before = self.smooth_score();
        self.state_hash ^= self.zobrist[r][old_key as usize] ^ self.zobrist[r][new_key as usize];
        self.keys[r] = new_key;
        let dk = (new_key as isize) - (old_key as isize);

        for &occ in cp.fast_l2(r) {
            let eidx = occ.eidx as usize;
            let old_s = self.entry_slots[eidx] as usize;
            let new_s = (old_s as isize + dk * (occ.stride as isize)) as usize;
            self.remove_entry(eidx, old_s);
            let pre_cnt = self.slot_counts[new_s];
            self.insert_entry(eidx, new_s);
            if pre_cnt >= 1 {
                if let Some(ref mut cs) = created_slots {
                    cs.push(new_s as u16);
                }
            }
        }

        let dk1 = dk;
        for &eidx_u16 in cp.fast_s1(r) {
            let eidx = eidx_u16 as usize;
            let old_s = self.entry_slots[eidx] as usize;
            let new_s = (old_s as isize + dk1) as usize;
            self.remove_entry(eidx, old_s);
            let pre_cnt = self.slot_counts[new_s];
            self.insert_entry(eidx, new_s);
            if pre_cnt >= 1 {
                if let Some(ref mut cs) = created_slots {
                    cs.push(new_s as u16);
                }
            }
        }

        let dk26 = dk * (NUM_KEYS as isize);
        for &eidx_u16 in cp.fast_s26(r) {
            let eidx = eidx_u16 as usize;
            let old_s = self.entry_slots[eidx] as usize;
            let new_s = (old_s as isize + dk26) as usize;
            self.remove_entry(eidx, old_s);
            let pre_cnt = self.slot_counts[new_s];
            self.insert_entry(eidx, new_s);
            if pre_cnt >= 1 {
                if let Some(ref mut cs) = created_slots {
                    cs.push(new_s as u16);
                }
            }
        }

        let dk676 = dk * (NUM_PAIRS as isize);
        for &eidx_u16 in cp.fast_s676(r) {
            let eidx = eidx_u16 as usize;
            let old_s = self.entry_slots[eidx] as usize;
            let new_s = (old_s as isize + dk676) as usize;
            self.remove_entry(eidx, old_s);
            let pre_cnt = self.slot_counts[new_s];
            self.insert_entry(eidx, new_s);
            if pre_cnt >= 1 {
                if let Some(ref mut cs) = created_slots {
                    cs.push(new_s as u16);
                }
            }
        }

        for &occ in cp.fast_sother(r) {
            let eidx = occ.eidx as usize;
            let old_s = self.entry_slots[eidx] as usize;
            let new_s = (old_s as isize + dk * (occ.stride as isize)) as usize;
            self.remove_entry(eidx, old_s);
            let pre_cnt = self.slot_counts[new_s];
            self.insert_entry(eidx, new_s);
            if pre_cnt >= 1 {
                if let Some(ref mut cs) = created_slots {
                    cs.push(new_s as u16);
                }
            }
        }

        self.smooth_score() - before
    }

    #[inline]
    fn unassign_root(&mut self, cp: &CompactProblem, r: usize) {
        let old_k = self.keys[r];
        debug_assert!(old_k < NUM_KEYS as u8);
        self.state_hash ^= self.zobrist[r][old_k as usize];
        self.keys[r] = UNASSIGNED_KEY;
        for &inc in &cp.root_inc[r] {
            let eidx = inc.eidx as usize;
            let old_s = self.entry_slots[eidx];
            if old_s != NONE16 {
                self.remove_entry(eidx, old_s as usize);
            }
        }
    }

    #[inline]
    fn assign_root(&mut self, cp: &CompactProblem, r: usize, new_key: u8) {
        debug_assert!(self.keys[r] == UNASSIGNED_KEY && (new_key as usize) < NUM_KEYS);
        self.keys[r] = new_key;
        self.state_hash ^= self.zobrist[r][new_key as usize];
        let k = new_key as usize;
        for &inc in &cp.root_inc[r] {
            let ka = self.keys[inc.a as usize];
            let kb = self.keys[inc.b as usize];
            if ((ka | kb) & 0x80) != 0 {
                continue;
            }
            let slot = inc.base_const as usize
                + (ka as usize) * (inc.mult_a as usize)
                + (kb as usize) * (inc.mult_b as usize)
                + (inc.stride as usize) * k;
            self.insert_entry(inc.eidx as usize, slot);
        }
    }

    /// Lightweight temporary apply for Beam Search & B&B (updates ONLY slot_counts & grid).
    #[inline]
    fn temp_apply_root(&mut self, cp: &CompactProblem, r: usize, key: u8) -> u32 {
        self.keys[r] = key;
        let k = key as usize;
        let incs = &cp.root_inc[r];
        let l2_end = cp.root_len2_count[r];
        let mut delta = 0u32;

        for (idx, &inc) in incs.iter().enumerate() {
            let ka = self.keys[inc.a as usize];
            let kb = self.keys[inc.b as usize];
            if ((ka | kb) & 0x80) != 0 {
                continue;
            }
            let s = inc.base_const as usize
                + (ka as usize) * (inc.mult_a as usize)
                + (kb as usize) * (inc.mult_b as usize)
                + (inc.stride as usize) * k;
            let old_c = unsafe { *self.slot_counts.get_unchecked(s) };
            let nc = old_c + 1;
            unsafe {
                *self.slot_counts.get_unchecked_mut(s) = nc;
            }
            if idx < l2_end {
                unsafe {
                    *self.grid.l2.get_unchecked_mut(s) = cost_l2_u8(nc);
                }
                if old_c > 0 {
                    delta += W2 as u32 + (old_c - 1) as u32;
                }
            } else {
                unsafe {
                    self.grid.set_l3_slot(s, cost_l3_u8(nc));
                }
                if old_c > 0 {
                    delta += W3 as u32 + (old_c - 1) as u32;
                }
            }
        }
        delta
    }

    #[inline]
    fn temp_unapply_root(&mut self, cp: &CompactProblem, r: usize) {
        let k = self.keys[r] as usize;
        let incs = &cp.root_inc[r];
        let l2_end = cp.root_len2_count[r];
        for (idx, &inc) in incs.iter().enumerate() {
            let ka = self.keys[inc.a as usize];
            let kb = self.keys[inc.b as usize];
            if ((ka | kb) & 0x80) != 0 {
                continue;
            }
            let s = inc.base_const as usize
                + (ka as usize) * (inc.mult_a as usize)
                + (kb as usize) * (inc.mult_b as usize)
                + (inc.stride as usize) * k;
            let nc = unsafe { *self.slot_counts.get_unchecked(s) } - 1;
            unsafe {
                *self.slot_counts.get_unchecked_mut(s) = nc;
                if idx < l2_end {
                    *self.grid.l2.get_unchecked_mut(s) = cost_l2_u8(nc);
                } else {
                    self.grid.set_l3_slot(s, cost_l3_u8(nc));
                }
            }
        }
        self.keys[r] = UNASSIGNED_KEY;
    }

    #[inline]
    fn eval_all_keys_pure(
        &mut self,
        cp: &CompactProblem,
        ev: &mut EvalScratch,
        r: usize,
    ) -> [u16; NUM_KEYS] {
        let (costs, _) = eval_simd_all_26::<false>(
            cp,
            &self.keys,
            &mut self.grid,
            &self.entry_slots,
            &self.entry_k,
            &self.slot_pen,
            &self.pen3_p0,
            &self.pen3_p1,
            &self.pen3_p2,
            ev,
            r,
            &mut self.moves_evaluated,
        );
        costs
    }

    #[inline]
    fn eval_all_keys_gls(
        &mut self,
        cp: &CompactProblem,
        ev: &mut EvalScratch,
        r: usize,
    ) -> ([u16; NUM_KEYS], [u16; NUM_KEYS]) {
        eval_simd_all_26::<true>(
            cp,
            &self.keys,
            &mut self.grid,
            &self.entry_slots,
            &self.entry_k,
            &self.slot_pen,
            &self.pen3_p0,
            &self.pen3_p1,
            &self.pen3_p2,
            ev,
            r,
            &mut self.moves_evaluated,
        )
    }

    /// Ultra-fast 32-Byte Contiguous NEON SIMD All-26 evaluation for an UNASSIGNED root `r`
    /// across ALL THREE orientations (`stride == 676`, `26`, `1`) + sparse-bitmask GLS!
    #[inline]
    fn eval_unassigned_all_26(
        &mut self,
        cp: &CompactProblem,
        r: usize,
        w_pen: i32,
    ) -> ([i32; NUM_KEYS], usize) {
        let incs = &cp.root_inc[r];
        let l2_end = cp.root_len2_count[r];
        let keys = &self.keys;
        let use_pen = w_pen > 0 && !self.penalized_slots.is_empty();

        let mut costs32 = [0u16; 32];
        let mut pens = [0u16; NUM_KEYS];
        let mut active = 0usize;

        let l2_ptr = self.grid.l2.as_ptr();
        for &inc in &incs[..l2_end] {
            let ka = keys[inc.a as usize];
            let kb = keys[inc.b as usize];
            if ((ka | kb) & 0x80) != 0 {
                continue;
            }
            active += 1;
            let base =
                (ka as usize) * (inc.mult_a as usize) + (kb as usize) * (inc.mult_b as usize);
            let stride = inc.stride as usize;
            let b_ptr = unsafe { l2_ptr.add(base) };
            for c in 0..NUM_KEYS {
                let v = unsafe { *b_ptr.add(c * stride) };
                costs32[c] += v as u16;
                if use_pen && v != 0 {
                    pens[c] += unsafe { *self.slot_pen.get_unchecked(base + c * stride) } as u16;
                }
            }
        }

        for &inc in &incs[l2_end..] {
            let ka = keys[inc.a as usize];
            let kb = keys[inc.b as usize];
            if ((ka | kb) & 0x80) != 0 {
                continue;
            }
            active += 1;
            let stride = inc.stride as usize;
            if stride == 1 {
                let i2 = (ka as usize) * NUM_KEYS + (kb as usize);
                let row = unsafe { self.grid.p2.get_unchecked(i2) };
                for c in 0..32 {
                    costs32[c] += row[c] as u16;
                }
                if use_pen {
                    let mut pm = unsafe { *self.pen3_p2.get_unchecked(i2) };
                    if pm != 0 {
                        let base = NUM_LEN2_SLOTS + i2 * NUM_KEYS;
                        while pm != 0 {
                            let k = pm.trailing_zeros() as usize;
                            pm &= pm - 1;
                            if row[k] != 0 {
                                pens[k] += unsafe { *self.slot_pen.get_unchecked(base + k) } as u16;
                            }
                        }
                    }
                }
            } else if stride == NUM_KEYS {
                let i1 = (ka as usize) * NUM_KEYS + (kb as usize);
                let row = unsafe { self.grid.p1.get_unchecked(i1) };
                for c in 0..32 {
                    costs32[c] += row[c] as u16;
                }
                if use_pen {
                    let mut pm = unsafe { *self.pen3_p1.get_unchecked(i1) };
                    if pm != 0 {
                        let base = NUM_LEN2_SLOTS + (ka as usize) * NUM_PAIRS + (kb as usize);
                        while pm != 0 {
                            let k = pm.trailing_zeros() as usize;
                            pm &= pm - 1;
                            if row[k] != 0 {
                                pens[k] +=
                                    unsafe { *self.slot_pen.get_unchecked(base + k * NUM_KEYS) }
                                        as u16;
                            }
                        }
                    }
                }
            } else if stride == NUM_PAIRS {
                let i0 = (ka as usize) * NUM_KEYS + (kb as usize);
                let row = unsafe { self.grid.p0.get_unchecked(i0) };
                for c in 0..32 {
                    costs32[c] += row[c] as u16;
                }
                if use_pen {
                    let mut pm = unsafe { *self.pen3_p0.get_unchecked(i0) };
                    while pm != 0 {
                        let k = pm.trailing_zeros() as usize;
                        pm &= pm - 1;
                        if row[k] != 0 {
                            let s = NUM_LEN2_SLOTS + k * NUM_PAIRS + i0;
                            pens[k] += unsafe { *self.slot_pen.get_unchecked(s) } as u16;
                        }
                    }
                }
            } else {
                let base = NUM_LEN2_SLOTS
                    + (ka as usize) * (inc.mult_a as usize)
                    + (kb as usize) * (inc.mult_b as usize);
                for c in 0..NUM_KEYS {
                    let s = base + c * stride;
                    let q = s - NUM_LEN2_SLOTS;
                    let i2 = q / NUM_KEYS;
                    let k2 = q - i2 * NUM_KEYS;
                    let v = unsafe { *self.grid.p2.get_unchecked(i2).get_unchecked(k2) };
                    costs32[c] += v as u16;
                    if use_pen && v != 0 {
                        pens[c] += unsafe { *self.slot_pen.get_unchecked(s) } as u16;
                    }
                }
            }
        }

        let mut out = [0i32; NUM_KEYS];
        if use_pen {
            for c in 0..NUM_KEYS {
                out[c] = costs32[c] as i32 + (pens[c] as i32) * w_pen;
            }
        } else {
            for c in 0..NUM_KEYS {
                out[c] = costs32[c] as i32;
            }
        }
        self.moves_evaluated += NUM_KEYS as u64;
        (out, active)
    }

    #[inline]
    fn collect_all_conflict_roots(&mut self, cp: &CompactProblem, out: &mut Vec<usize>) {
        out.clear();
        let st = self.next_stamp();
        for &s_u16 in &self.colliding_slots {
            let mut cur = self.slot_head[s_u16 as usize];
            while cur != NONE16 {
                let e = cp.entries[cur as usize];
                let r0 = e.r0 as usize;
                if r0 < cp.n_dyn && self.stamp[r0] != st {
                    self.stamp[r0] = st;
                    out.push(r0);
                }
                let r1 = e.r1 as usize;
                if r1 < cp.n_dyn && self.stamp[r1] != st {
                    self.stamp[r1] = st;
                    out.push(r1);
                }
                if e.len == 3 {
                    let r2 = e.r2 as usize;
                    if r2 < cp.n_dyn && self.stamp[r2] != st {
                        self.stamp[r2] = st;
                        out.push(r2);
                    }
                }
                cur = self.entry_next[cur as usize];
            }
        }
    }

    fn collect_colliding_roots_ranked(&self, cp: &CompactProblem, out: &mut Vec<usize>) {
        out.clear();
        let mut hits = [0u32; 256];
        for &s_u16 in &self.colliding_slots {
            let s = s_u16 as usize;
            let w = (self.slot_counts[s] as u32 - 1) * (if s < NUM_LEN2_SLOTS { 3 } else { 1 })
                + (self.slot_pen[s] as u32);
            let mut cur = self.slot_head[s];
            while cur != NONE16 {
                let e = cp.entries[cur as usize];
                let rs = [e.r0, e.r1, e.r2];
                for &ru16 in &rs[..e.len as usize] {
                    let r = ru16 as usize;
                    if r < cp.n_dyn {
                        if hits[r] == 0 {
                            out.push(r);
                        }
                        hits[r] += w;
                    }
                }
                cur = self.entry_next[cur as usize];
            }
        }
        out.sort_unstable_by(|&a, &b| {
            hits[b]
                .cmp(&hits[a])
                .then_with(|| cp.root_deg[b].cmp(&cp.root_deg[a]))
        });
    }

    #[inline]
    fn sample_gls_hotspot_slot(&self, rng: &mut FastRng, prefer_len2_pct: usize) -> Option<usize> {
        if !self.colliding_len2_slots.is_empty() && rng.gen_range(100) < prefer_len2_pct {
            return Some(
                self.colliding_len2_slots[rng.gen_range(self.colliding_len2_slots.len())] as usize,
            );
        }
        if !self.colliding_heavy_slots.is_empty() && rng.gen_range(100) < 30 {
            return Some(
                self.colliding_heavy_slots[rng.gen_range(self.colliding_heavy_slots.len())]
                    as usize,
            );
        }
        if self.colliding_slots.is_empty() {
            return None;
        }
        let s1 = self.colliding_slots[rng.gen_range(self.colliding_slots.len())] as usize;
        let s2 = self.colliding_slots[rng.gen_range(self.colliding_slots.len())] as usize;
        let sc1 = (self.slot_counts[s1] as u32) * 8 + (self.slot_pen[s1] as u32) * 3;
        let sc2 = (self.slot_counts[s2] as u32) * 8 + (self.slot_pen[s2] as u32) * 3;
        Some(if sc1 >= sc2 { s1 } else { s2 })
    }

    fn collect_slot_culprits(
        &self,
        cp: &CompactProblem,
        slot: usize,
        out_diff: &mut Vec<usize>,
        out_all: &mut Vec<usize>,
    ) {
        out_diff.clear();
        out_all.clear();
        let mut head = self.slot_head[slot];
        let mut bucket = [0u16; 8];
        let mut nb = 0usize;
        while head != NONE16 && nb < 8 {
            bucket[nb] = head;
            nb += 1;
            head = self.entry_next[head as usize];
        }
        if nb < 2 {
            return;
        }
        for &eidx in &bucket[..nb] {
            let e = cp.entries[eidx as usize];
            let rs = [e.r0, e.r1, e.r2];
            for &r in &rs[..e.len as usize] {
                let ru = r as usize;
                if ru < cp.n_dyn && !out_all.contains(&ru) {
                    out_all.push(ru);
                }
            }
        }
        let e0 = cp.entries[bucket[0] as usize];
        for &eidx in &bucket[1..nb] {
            let e1 = cp.entries[eidx as usize];
            if e0.r0 != e1.r0 {
                if (e0.r0 as usize) < cp.n_dyn && !out_diff.contains(&(e0.r0 as usize)) {
                    out_diff.push(e0.r0 as usize);
                }
                if (e1.r0 as usize) < cp.n_dyn && !out_diff.contains(&(e1.r0 as usize)) {
                    out_diff.push(e1.r0 as usize);
                }
            }
            if e0.r1 != e1.r1 {
                if (e0.r1 as usize) < cp.n_dyn && !out_diff.contains(&(e0.r1 as usize)) {
                    out_diff.push(e0.r1 as usize);
                }
                if (e1.r1 as usize) < cp.n_dyn && !out_diff.contains(&(e1.r1 as usize)) {
                    out_diff.push(e1.r1 as usize);
                }
            }
            if e0.len == 3 && e0.r2 != e1.r2 {
                if (e0.r2 as usize) < cp.n_dyn && !out_diff.contains(&(e0.r2 as usize)) {
                    out_diff.push(e0.r2 as usize);
                }
                if (e1.r2 as usize) < cp.n_dyn && !out_diff.contains(&(e1.r2 as usize)) {
                    out_diff.push(e1.r2 as usize);
                }
            }
        }
        if out_diff.len() > 1 {
            out_diff.sort_unstable_by_key(|&r| cp.root_deg[r]);
        }
    }

    fn collect_blockers_at_key(
        &self,
        cp: &CompactProblem,
        r: usize,
        target_key: u8,
        out_blockers: &mut Vec<usize>,
    ) {
        out_blockers.clear();
        let old_k = self.keys[r] as isize;
        let dk = (target_key as isize) - old_k;

        for pass in 0..2 {
            for &inc in &cp.root_inc[r] {
                let old_s = self.entry_slots[inc.eidx as usize] as usize;
                let s = (old_s as isize + dk * (inc.stride as isize)) as usize;
                let mut head = self.slot_head[s];
                while head != NONE16 {
                    let e = cp.entries[head as usize];
                    let rs = [e.r0, e.r1, e.r2];
                    for &br in &rs[..e.len as usize] {
                        let bru = br as usize;
                        if bru < cp.n_dyn
                            && bru != r
                            && (pass == 1 || self.keys[bru] == target_key)
                            && !out_blockers.contains(&bru)
                        {
                            out_blockers.push(bru);
                            if out_blockers.len() >= 16 {
                                return;
                            }
                        }
                    }
                    head = self.entry_next[head as usize];
                }
            }
            if !out_blockers.is_empty() {
                return;
            }
        }
    }
}

// =============================================================================
// BEST TRACKER & ADAPTIVE WHEEL
// =============================================================================

struct AdaptiveWheel<const N: usize> {
    weights: [f64; N],
    scores: [f64; N],
    uses: [u32; N],
}

impl<const N: usize> AdaptiveWheel<N> {
    fn new(init_weights: [f64; N]) -> Self {
        Self {
            weights: init_weights,
            scores: [0.0; N],
            uses: [0; N],
        }
    }

    #[inline]
    fn select(&self, rng: &mut FastRng) -> usize {
        let mut sum = 0.0;
        for &w in &self.weights {
            sum += w;
        }
        let mut pick = rng.next_f64() * sum;
        for i in 0..(N - 1) {
            pick -= self.weights[i];
            if pick <= 0.0 {
                return i;
            }
        }
        N - 1
    }

    #[inline]
    fn reward(&mut self, idx: usize, score: f64) {
        self.scores[idx] += score;
        self.uses[idx] += 1;
    }

    fn update_segment(&mut self) {
        const DECAY: f64 = 0.78;
        for i in 0..N {
            if self.uses[i] > 0 {
                let avg = self.scores[i] / (self.uses[i] as f64);
                self.weights[i] =
                    (DECAY * self.weights[i] + (1.0 - DECAY) * avg.max(0.1)).clamp(0.15, 8.0);
            }
            self.scores[i] = 0.0;
            self.uses[i] = 0;
        }
    }
}

struct BestTracker {
    total_collisions: usize,
    avoidable_len2: i32,
    quad_excess: i32,
    dyn_keys: Vec<u8>,
    unavoidable: usize,
    trajectory: Vec<(f64, usize)>,
    elite_archive: Vec<(usize, Vec<u8>)>,
    last_improve_secs: f64,
}

impl BestTracker {
    fn new(
        unavoidable: usize,
        init_keys: Vec<u8>,
        avoidable: i32,
        len2: i32,
        quad: i32,
        elapsed: f64,
    ) -> Self {
        let total = unavoidable + avoidable as usize;
        let mut trajectory = Vec::with_capacity(128);
        trajectory.push((elapsed, total));
        Self {
            total_collisions: total,
            avoidable_len2: len2,
            quad_excess: quad,
            dyn_keys: init_keys,
            unavoidable,
            trajectory,
            elite_archive: Vec::with_capacity(10),
            last_improve_secs: elapsed,
        }
    }

    fn update_elite(&mut self, total: usize, keys: &[u8]) {
        if total > self.total_collisions + 8 {
            return;
        }
        for (ec, ekeys) in self.elite_archive.iter_mut() {
            let mut d = 0usize;
            for i in 0..keys.len() {
                if ekeys[i] != keys[i] {
                    d += 1;
                }
            }
            if d < 16 {
                if total < *ec {
                    *ec = total;
                    ekeys.copy_from_slice(keys);
                }
                return;
            }
        }
        if self.elite_archive.len() < 8 {
            self.elite_archive.push((total, keys.to_vec()));
        } else if let Some((worst_idx, _)) = self
            .elite_archive
            .iter()
            .enumerate()
            .max_by_key(|&(_, (c, _))| *c)
        {
            if total < self.elite_archive[worst_idx].0 {
                self.elite_archive[worst_idx] = (total, keys.to_vec());
            }
        }
    }

    #[inline]
    fn consider(
        &mut self,
        avoidable: i32,
        len2: i32,
        quad: i32,
        keys: &[u8],
        elapsed: f64,
    ) -> bool {
        let total = self.unavoidable + avoidable as usize;
        let better = total < self.total_collisions
            || (total == self.total_collisions
                && (len2 < self.avoidable_len2
                    || (len2 == self.avoidable_len2 && quad < self.quad_excess)));
        if better {
            let strict_col = total < self.total_collisions;
            self.total_collisions = total;
            self.avoidable_len2 = len2;
            self.quad_excess = quad;
            self.dyn_keys.copy_from_slice(keys);
            if strict_col {
                self.last_improve_secs = elapsed;
                self.trajectory.push((elapsed, total));
                let cap = total + 10;
                self.elite_archive.retain(|(c, _)| *c <= cap);
            }
            self.update_elite(total, keys);
            strict_col
        } else {
            false
        }
    }

    #[inline(always)]
    fn best_avoidable(&self) -> i32 {
        (self.total_collisions - self.unavoidable) as i32
    }

    #[inline(always)]
    fn best_smooth_ref(&self) -> i32 {
        let av = self.best_avoidable();
        let av3 = av - self.avoidable_len2;
        av3 * W3 + self.avoidable_len2 * W2 + self.quad_excess * WQ
    }
}

// =============================================================================
// ISLAND 0 CONFLICT-FOCUSED CANDIDATE TABUCOL BURST
// =============================================================================

fn candidate_tabucol_burst(
    cp: &CompactProblem,
    state: &mut TabuGlsState,
    ev: &mut EvalScratch,
    rng: &mut FastRng,
    steps: usize,
    w_gls: i32,
    tabu_until: &mut [u64],
    tabu_iter: &mut u64,
    conflict_roots: &mut Vec<usize>,
    best: &mut BestTracker,
    config: &SolveConfig,
    iterations: &mut u64,
) -> bool {
    let mut improved_global = false;

    for _ in 0..steps {
        if state.colliding_slots.is_empty() {
            break;
        }
        state.collect_all_conflict_roots(cp, conflict_roots);
        if conflict_roots.is_empty() {
            break;
        }

        let cur_sm = state.smooth_score();
        let best_sm = best.best_smooth_ref();
        let use_pen = w_gls > 0 && !state.penalized_slots.is_empty();
        let n_conf = conflict_roots.len();
        let sample_m = n_conf.min(6);

        for i in 0..sample_m {
            let j = i + rng.gen_range(n_conf - i);
            conflict_roots.swap(i, j);
        }

        let mut asp_r = usize::MAX;
        let mut asp_k = 0u8;
        let mut asp_sm = i32::MAX;

        let mut best_r = usize::MAX;
        let mut best_k = 0u8;
        let mut best_aug = i32::MAX;
        let mut best_d_sm = i32::MAX;
        let mut ties = 0usize;

        for i in 0..sample_m {
            let r = conflict_roots[i];
            let ok = state.keys[r] as usize;
            let r_base = r * NUM_KEYS;
            let (costs, pens) = if use_pen {
                state.eval_all_keys_gls(cp, ev, r)
            } else {
                (state.eval_all_keys_pure(cp, ev, r), [0u16; NUM_KEYS])
            };
            let rem_sm = costs[ok] as i32;
            let ok_aug = if use_pen {
                rem_sm + (pens[ok] as i32) * w_gls
            } else {
                rem_sm
            };

            for k in 0..NUM_KEYS {
                if k == ok {
                    continue;
                }
                let k_sm = costs[k] as i32;
                let d_sm = k_sm - rem_sm;
                let cand_sm = cur_sm + d_sm;

                if cand_sm < best_sm && k_sm < asp_sm {
                    asp_sm = k_sm;
                    asp_r = r;
                    asp_k = k as u8;
                }

                if *tabu_iter >= tabu_until[r_base + k] {
                    let k_aug = if use_pen {
                        k_sm + (pens[k] as i32) * w_gls
                    } else {
                        k_sm
                    };
                    let d_aug = k_aug - ok_aug;
                    if d_aug < best_aug || (d_aug == best_aug && d_sm < best_d_sm) {
                        best_aug = d_aug;
                        best_d_sm = d_sm;
                        best_r = r;
                        best_k = k as u8;
                        ties = 1;
                    } else if d_aug == best_aug && d_sm == best_d_sm {
                        ties += 1;
                        if rng.gen_range(ties) == 0 {
                            best_r = r;
                            best_k = k as u8;
                        }
                    }
                }
            }
        }

        let (chosen_r, chosen_k) = if asp_r != usize::MAX {
            (asp_r, asp_k)
        } else if best_r != usize::MAX && (best_d_sm <= W3 * 2 || cur_sm <= best_sm + W3 * 4) {
            (best_r, best_k)
        } else {
            continue;
        };

        let old_k = state.keys[chosen_r] as usize;
        state.apply_move(cp, chosen_r, chosen_k);
        *tabu_iter += 1;
        *iterations += 1;
        let tenure = 8 + (rng.gen_range(10) as u64);
        tabu_until[chosen_r * NUM_KEYS + old_k] = *tabu_iter + tenure;

        if state.avoidable_total() <= best.best_avoidable() {
            if best.consider(
                state.avoidable_total(),
                state.avoidable_len2,
                state.quad_excess,
                &state.keys[..cp.n_dyn],
                config.elapsed_secs(),
            ) {
                improved_global = true;
            }
        }
    }
    improved_global
}

// =============================================================================
// COMPOUND EXACT OPERATORS (26x26, 3-ROOT STAR, PERSISTENT EJECTION, BFS/CYCLIC KEMPE)
// =============================================================================

fn exact_26x26_pair_greedy(
    cp: &CompactProblem,
    state: &mut TabuGlsState,
    scratch: &mut Scratch,
    r1: usize,
    r2: usize,
    allow_plateau: bool,
    rng: &mut FastRng,
) -> bool {
    if r1 == r2 {
        return false;
    }
    let old_k1 = state.keys[r1] as usize;
    let old_k2 = state.keys[r2] as usize;

    let table = compute_exact_26x26_table(
        cp,
        &state.keys,
        &mut state.slot_counts,
        &state.entry_slots,
        scratch,
        r1,
        r2,
        &mut state.moves_evaluated,
    );

    let cur_val = table[old_k1][old_k2];
    let mut best_val = cur_val;
    let mut best_k1 = old_k1;
    let mut best_k2 = old_k2;
    let mut ties = 0usize;

    for k1 in 0..NUM_KEYS {
        let row = &table[k1];
        for k2 in 0..NUM_KEYS {
            if k1 == old_k1 && k2 == old_k2 {
                continue;
            }
            let v = row[k2];
            if v < best_val {
                best_val = v;
                best_k1 = k1;
                best_k2 = k2;
                ties = 1;
            } else if v == best_val && (best_val < cur_val || allow_plateau) {
                ties += 1;
                if rng.gen_range(ties) == 0 {
                    best_k1 = k1;
                    best_k2 = k2;
                }
            }
        }
    }

    if best_val < cur_val || (allow_plateau && ties > 0 && (best_k1 != old_k1 || best_k2 != old_k2))
    {
        state.apply_move(cp, r1, best_k1 as u8);
        state.apply_move(cp, r2, best_k2 as u8);
        true
    } else {
        false
    }
}

fn exact_26x26_pair_tunnel(
    cp: &CompactProblem,
    state: &mut TabuGlsState,
    scratch: &mut Scratch,
    r1: usize,
    r2: usize,
    temp_iec: f64,
    rng: &mut FastRng,
) -> bool {
    if r1 == r2 {
        return false;
    }
    let old_k1 = state.keys[r1] as usize;
    let old_k2 = state.keys[r2] as usize;

    let table = compute_exact_26x26_table(
        cp,
        &state.keys,
        &mut state.slot_counts,
        &state.entry_slots,
        scratch,
        r1,
        r2,
        &mut state.moves_evaluated,
    );

    let cur_val = table[old_k1][old_k2];
    let mut best_nt_val = i32::MAX;
    let mut best_k1 = old_k1;
    let mut best_k2 = old_k2;
    let mut ties = 0usize;

    for k1 in 0..NUM_KEYS {
        let row = &table[k1];
        for k2 in 0..NUM_KEYS {
            if k1 == old_k1 && k2 == old_k2 {
                continue;
            }
            let v = row[k2];
            if v < best_nt_val {
                best_nt_val = v;
                best_k1 = k1;
                best_k2 = k2;
                ties = 1;
            } else if v == best_nt_val {
                ties += 1;
                if rng.gen_range(ties) == 0 {
                    best_k1 = k1;
                    best_k2 = k2;
                }
            }
        }
    }

    if best_nt_val < cur_val {
        state.apply_move(cp, r1, best_k1 as u8);
        state.apply_move(cp, r2, best_k2 as u8);
        return true;
    }

    let inv_t = 1.0 / ((temp_iec * (W3 as f64)).max(8.0));
    let cutoff = best_nt_val + W3 * 2;
    scratch.gibbs_cands.clear();
    let mut sum = 0.0_f64;
    for k1 in 0..NUM_KEYS {
        let row = &table[k1];
        for k2 in 0..NUM_KEYS {
            if k1 == old_k1 && k2 == old_k2 {
                continue;
            }
            let v = row[k2];
            if v <= cutoff {
                let w = (-((v - best_nt_val) as f64) * inv_t).exp();
                scratch.gibbs_cands.push((k1 as u8, k2 as u8, w));
                sum += w;
            }
        }
    }
    if scratch.gibbs_cands.is_empty() {
        return false;
    }
    let mut u = rng.next_f64() * sum;
    let mut chosen = (best_k1 as u8, best_k2 as u8);
    for &(k1, k2, w) in &scratch.gibbs_cands {
        u -= w;
        if u <= 0.0 {
            chosen = (k1, k2);
            break;
        }
    }
    state.apply_move(cp, r1, chosen.0);
    state.apply_move(cp, r2, chosen.1);
    true
}

/// Exact 3-Root Star Optimization (Top-K x Exact 26x26 = up to 4,056 exact triples).
fn exact_3root_star_opt(
    cp: &CompactProblem,
    state: &mut TabuGlsState,
    scratch: &mut Scratch,
    r0: usize,
    r1: usize,
    r2: usize,
    top_k: usize,
    require_nontrivial: bool,
    rng: &mut FastRng,
) -> bool {
    if r0 == r1 || r0 == r2 || r1 == r2 {
        return false;
    }
    let old_k0 = state.keys[r0];
    let old_k1 = state.keys[r1];
    let old_k2 = state.keys[r2];
    let start_score = state.smooth_score();

    let costs0 = state.eval_all_keys_pure(cp, &mut scratch.eval, r0);
    let mut order = [(0u16, 0u8); NUM_KEYS];
    for k in 0..NUM_KEYS {
        order[k] = (costs0[k], k as u8);
    }
    order.sort_unstable_by_key(|x| x.0);

    let mut cands = [0u8; 8];
    let mut n_cands = 0usize;
    let cap = top_k.min(8);
    for &(_, k) in &order {
        if require_nontrivial && k == old_k0 {
            continue;
        }
        cands[n_cands] = k;
        n_cands += 1;
        if n_cands >= cap {
            break;
        }
    }
    if !require_nontrivial && !cands[..n_cands].contains(&old_k0) && n_cands > 0 {
        cands[n_cands - 1] = old_k0;
    }

    let mut best_score = if require_nontrivial {
        i32::MAX
    } else {
        start_score
    };
    let mut best_triple = (old_k0, old_k1, old_k2);
    let mut ties = 0usize;

    for &k0 in &cands[..n_cands] {
        state.apply_move(cp, r0, k0);
        let base_after_0 = state.smooth_score();
        let table = compute_exact_26x26_table(
            cp,
            &state.keys,
            &mut state.slot_counts,
            &state.entry_slots,
            scratch,
            r1,
            r2,
            &mut state.moves_evaluated,
        );
        let ref_pair = table[old_k1 as usize][old_k2 as usize];

        for k1 in 0..NUM_KEYS {
            let row = &table[k1];
            for k2 in 0..NUM_KEYS {
                if k0 == old_k0 && k1 as u8 == old_k1 && k2 as u8 == old_k2 {
                    continue;
                }
                let est_score = base_after_0 + (row[k2] - ref_pair);
                if est_score < best_score {
                    best_score = est_score;
                    best_triple = (k0, k1 as u8, k2 as u8);
                    ties = 1;
                } else if est_score == best_score {
                    ties += 1;
                    if rng.gen_range(ties) == 0 {
                        best_triple = (k0, k1 as u8, k2 as u8);
                    }
                }
            }
        }
    }

    state.apply_move(cp, r0, best_triple.0);
    state.apply_move(cp, r1, best_triple.1);
    state.apply_move(cp, r2, best_triple.2);

    if require_nontrivial {
        best_triple != (old_k0, old_k1, old_k2)
    } else if state.smooth_score() < start_score {
        true
    } else {
        state.apply_move(cp, r2, old_k2);
        state.apply_move(cp, r1, old_k1);
        state.apply_move(cp, r0, old_k0);
        false
    }
}

/// Persistent-Queue Multi-Conflict Ejection Chain with Exact 26x26 Tail Closure.
fn run_persistent_ejection_chain(
    cp: &CompactProblem,
    state: &mut TabuGlsState,
    scratch: &mut Scratch,
    start_r: usize,
    start_key: u8,
    max_depth: usize,
    lookahead_limit: usize,
    allow_plateau: bool,
    allow_uphill_max: i32,
    try_26x26_closure: bool,
    rng: &mut FastRng,
) -> (bool, i32) {
    if state.keys[start_r] == start_key {
        return (false, 0);
    }

    let lock_stamp = scratch.next_lock_stamp();
    scratch.chain_moves.clear();
    scratch.pending_slots.clear();

    let mut cur_r = start_r;
    let mut cur_new_k = start_key;
    let mut cum_delta = 0i32;

    let mut best_prefix_len = 0usize;
    let mut best_prefix_delta = if allow_uphill_max > 0 { i32::MAX } else { 0 };

    for depth in 0..max_depth {
        let old_k = state.keys[cur_r];
        scratch.locked[cur_r] = lock_stamp;

        let step_delta = state.move_root_track(
            cp,
            cur_r,
            cur_new_k,
            Some(&mut scratch.pending_slots),
        );
        cum_delta += step_delta;
        scratch.chain_moves.push((cur_r, old_k, cur_new_k));

        if allow_uphill_max > 0 {
            let better = cum_delta < best_prefix_delta
                || (cum_delta == best_prefix_delta && depth >= 1 && best_prefix_len <= 1);
            if better && cum_delta <= allow_uphill_max {
                best_prefix_delta = cum_delta;
                best_prefix_len = scratch.chain_moves.len();
            }
        } else if cum_delta < best_prefix_delta
            || (allow_plateau
                && cum_delta == best_prefix_delta
                && best_prefix_len == 0
                && depth >= 1)
        {
            best_prefix_delta = cum_delta;
            best_prefix_len = scratch.chain_moves.len();
        }

        if depth + 1 >= max_depth {
            break;
        }
        if best_prefix_delta <= -W3 && depth >= 2 {
            break;
        }
        if depth >= 1 && cum_delta > W3 * 6 {
            break;
        }

        let mut write = 0usize;
        for read in 0..scratch.pending_slots.len() {
            let s = scratch.pending_slots[read];
            if state.slot_counts[s as usize] >= 2 {
                let mut dup = false;
                for prev in 0..write {
                    if scratch.pending_slots[prev] == s {
                        dup = true;
                        break;
                    }
                }
                if !dup {
                    scratch.pending_slots[write] = s;
                    write += 1;
                }
            }
        }
        scratch.pending_slots.truncate(write);
        if scratch.pending_slots.is_empty() {
            break;
        }

        let mut cands = [0usize; 16];
        let mut n_cands = 0usize;
        let num_dyn = cp.n_dyn;
        'outer: for &s_u16 in scratch.pending_slots.iter().rev() {
            let s = s_u16 as usize;
            let mut eidx = state.slot_head[s];
            while eidx != NONE16 {
                let e = cp.entries[eidx as usize];
                let rs = [e.r0, e.r1, e.r2];
                for &r_u16 in &rs[..e.len as usize] {
                    let r = r_u16 as usize;
                    if r < num_dyn && scratch.locked[r] != lock_stamp {
                        if !cands[..n_cands].contains(&r) {
                            cands[n_cands] = r;
                            n_cands += 1;
                            if n_cands >= 16 {
                                break 'outer;
                            }
                        }
                    }
                }
                eidx = state.entry_next[eidx as usize];
            }
        }

        if n_cands == 0 {
            break;
        }

        if try_26x26_closure
            && depth >= 2
            && n_cands >= 2
            && cum_delta > 0
            && cum_delta <= W3 * 2
            && scratch.pending_slots.len() <= 2
        {
            let ra = cands[0];
            let rb = cands[1];
            let old_ka = state.keys[ra];
            let old_kb = state.keys[rb];
            let before_pair = state.smooth_score();
            if exact_26x26_pair_greedy(cp, state, scratch, ra, rb, false, rng) {
                let d_pair = state.smooth_score() - before_pair;
                let new_cum = cum_delta + d_pair;
                if new_cum < best_prefix_delta && new_cum <= allow_uphill_max {
                    scratch.chain_moves.push((ra, old_ka, state.keys[ra]));
                    scratch.chain_moves.push((rb, old_kb, state.keys[rb]));
                    best_prefix_delta = new_cum;
                    best_prefix_len = scratch.chain_moves.len();
                    break;
                } else {
                    state.apply_move(cp, rb, old_kb);
                    state.apply_move(cp, ra, old_ka);
                }
            }
        }

        if n_cands > lookahead_limit {
            for i in 0..lookahead_limit {
                let j = i + rng.gen_range(n_cands - i);
                cands.swap(i, j);
            }
            n_cands = lookahead_limit;
        }

        let mut next_r = usize::MAX;
        let mut next_k = 0u8;
        let mut next_best_delta = i32::MAX;
        let mut ties = 0usize;

        for &cand_r in &cands[..n_cands] {
            let costs = state.eval_all_keys_pure(cp, &mut scratch.eval, cand_r);
            let cur_k = state.keys[cand_r] as usize;
            let cur_c = costs[cur_k] as i32;
            let mut local_best = i32::MAX;
            let mut local_k = cur_k;
            let mut local_ties = 0usize;
            for k in 0..NUM_KEYS {
                if k == cur_k {
                    continue;
                }
                let d = (costs[k] as i32) - cur_c;
                if d < local_best {
                    local_best = d;
                    local_k = k;
                    local_ties = 1;
                } else if d == local_best {
                    local_ties += 1;
                    if rng.gen_range(local_ties) == 0 {
                        local_k = k;
                    }
                }
            }
            if local_best < next_best_delta {
                next_best_delta = local_best;
                next_r = cand_r;
                next_k = local_k as u8;
                ties = 1;
            } else if local_best == next_best_delta {
                ties += 1;
                if rng.gen_range(ties) == 0 {
                    next_r = cand_r;
                    next_k = local_k as u8;
                }
            }
        }

        if next_r == usize::MAX {
            break;
        }
        cur_r = next_r;
        cur_new_k = next_k;
    }

    let commit_len = if allow_uphill_max > 0 {
        if best_prefix_len > 0 && best_prefix_delta <= allow_uphill_max {
            best_prefix_len
        } else {
            0
        }
    } else if best_prefix_len > 0 && best_prefix_delta < 0 {
        best_prefix_len
    } else if allow_plateau && best_prefix_len > 0 && best_prefix_delta == 0 {
        best_prefix_len
    } else {
        0
    };

    while scratch.chain_moves.len() > commit_len {
        let (r, old_k, _) = scratch.chain_moves.pop().unwrap();
        state.apply_move(cp, r, old_k);
    }

    if commit_len > 0 {
        (true, best_prefix_delta)
    } else {
        (false, 0)
    }
}

/// True BFS Two-Key Kempe Component Cascade alternating between `(ka, kb)`.
fn run_bfs_kempe_cascade(
    cp: &CompactProblem,
    state: &mut TabuGlsState,
    scratch: &mut Scratch,
    start_r: usize,
    kb: u8,
    max_depth: usize,
    allow_plateau: bool,
    allow_uphill_max: i32,
    rng: &mut FastRng,
) -> (bool, i32) {
    let ka = state.keys[start_r];
    if ka == kb {
        return (false, 0);
    }

    let lock_stamp = scratch.next_lock_stamp();
    scratch.chain_moves.clear();
    scratch.pending_slots.clear();

    let mut frontier = [(0usize, 0u8); 24];
    let mut nf = 0usize;

    let mut cur_r = start_r;
    let mut to_k = kb;
    let mut cum_delta = 0i32;

    let mut best_prefix_len = 0usize;
    let mut best_prefix_delta = if allow_uphill_max > 0 { i32::MAX } else { 0 };

    for depth in 0..max_depth {
        let from_k = state.keys[cur_r];
        scratch.locked[cur_r] = lock_stamp;

        let prev_pending_len = scratch.pending_slots.len();
        let step_delta = state.move_root_track(
            cp,
            cur_r,
            to_k,
            Some(&mut scratch.pending_slots),
        );
        state.moves_evaluated += 1;
        cum_delta += step_delta;
        scratch.chain_moves.push((cur_r, from_k, to_k));

        if allow_uphill_max > 0 {
            let better = cum_delta < best_prefix_delta
                || (cum_delta == best_prefix_delta && depth >= 1 && best_prefix_len <= 1);
            if better && cum_delta <= allow_uphill_max {
                best_prefix_delta = cum_delta;
                best_prefix_len = scratch.chain_moves.len();
            }
        } else if cum_delta < best_prefix_delta
            || (allow_plateau
                && cum_delta == best_prefix_delta
                && best_prefix_len == 0
                && depth >= 1)
        {
            best_prefix_delta = cum_delta;
            best_prefix_len = scratch.chain_moves.len();
        }

        if depth + 1 >= max_depth || cum_delta > W3 * 7 {
            break;
        }

        let opp_k = from_k;
        for &s_u16 in &scratch.pending_slots[prev_pending_len..] {
            let s = s_u16 as usize;
            if state.slot_counts[s] < 2 {
                continue;
            }
            let mut eidx = state.slot_head[s];
            while eidx != NONE16 {
                let e = cp.entries[eidx as usize];
                let rs = [e.r0, e.r1, e.r2];
                for &r_u16 in &rs[..e.len as usize] {
                    let r = r_u16 as usize;
                    if r < cp.n_dyn && state.keys[r] == to_k && scratch.locked[r] != lock_stamp {
                        let mut exists = false;
                        for &(fr, _) in &frontier[..nf] {
                            if fr == r {
                                exists = true;
                                break;
                            }
                        }
                        if !exists && nf < 24 {
                            frontier[nf] = (r, opp_k);
                            nf += 1;
                        }
                    }
                }
                eidx = state.entry_next[eidx as usize];
            }
        }

        let mut w = 0usize;
        for i in 0..nf {
            if scratch.locked[frontier[i].0] != lock_stamp {
                frontier[w] = frontier[i];
                w += 1;
            }
        }
        nf = w;
        if nf == 0 {
            break;
        }

        let eval_n = nf.min(6);
        let mut best_idx = 0usize;
        let mut best_d = i32::MAX;
        let mut ties = 0usize;
        for i in 0..eval_n {
            let (fr, fk) = frontier[i];
            let old_fk = state.keys[fr];
            let d = state.move_root_track(cp, fr, fk, None);
            state.moves_evaluated += 1;
            state.apply_move(cp, fr, old_fk);
            if d < best_d {
                best_d = d;
                best_idx = i;
                ties = 1;
            } else if d == best_d {
                ties += 1;
                if rng.gen_range(ties) == 0 {
                    best_idx = i;
                }
            }
        }
        let (next_r, next_k) = frontier[best_idx];
        frontier[best_idx] = frontier[nf - 1];
        nf -= 1;
        cur_r = next_r;
        to_k = next_k;
    }

    let commit_len = if allow_uphill_max > 0 {
        if best_prefix_len > 0 && best_prefix_delta <= allow_uphill_max {
            best_prefix_len
        } else {
            0
        }
    } else if best_prefix_len > 0 && best_prefix_delta < 0 {
        best_prefix_len
    } else if allow_plateau && best_prefix_len > 0 && best_prefix_delta == 0 {
        best_prefix_len
    } else {
        0
    };

    while scratch.chain_moves.len() > commit_len {
        let (r, old_k, _) = scratch.chain_moves.pop().unwrap();
        state.apply_move(cp, r, old_k);
    }

    if commit_len > 0 {
        (true, best_prefix_delta)
    } else {
        (false, 0)
    }
}

/// 3-Key Cyclic Kempe Cascade (`k0 -> k1 -> k2 -> k0`).
fn run_cyclic_3key_kempe(
    cp: &CompactProblem,
    state: &mut TabuGlsState,
    scratch: &mut Scratch,
    start_r: usize,
    k1: u8,
    max_depth: usize,
    allow_uphill_max: i32,
    rng: &mut FastRng,
) -> (bool, i32) {
    let k0 = state.keys[start_r];
    if k0 == k1 {
        return (false, 0);
    }

    let lock_stamp = scratch.next_lock_stamp();
    scratch.chain_moves.clear();
    scratch.pending_slots.clear();

    scratch.locked[start_r] = lock_stamp;
    let d0 = state.move_root_track(cp, start_r, k1, Some(&mut scratch.pending_slots));
    state.moves_evaluated += 1;
    scratch.chain_moves.push((start_r, k0, k1));
    let mut cum_delta = d0;
    let mut best_prefix_len = if d0 <= allow_uphill_max { 1 } else { 0 };
    let mut best_prefix_delta = if d0 <= allow_uphill_max { d0 } else { i32::MAX };

    let mut first_blocker = usize::MAX;
    'find_b: for &s_u16 in scratch.pending_slots.iter().rev() {
        let s = s_u16 as usize;
        if state.slot_counts[s] < 2 {
            continue;
        }
        let mut eidx = state.slot_head[s];
        while eidx != NONE16 {
            let e = cp.entries[eidx as usize];
            let rs = [e.r0, e.r1, e.r2];
            for &r_u16 in &rs[..e.len as usize] {
                let r = r_u16 as usize;
                if r < cp.n_dyn && state.keys[r] == k1 && scratch.locked[r] != lock_stamp {
                    first_blocker = r;
                    break 'find_b;
                }
            }
            eidx = state.entry_next[eidx as usize];
        }
    }

    if first_blocker == usize::MAX {
        if best_prefix_len == 0 {
            state.apply_move(cp, start_r, k0);
            return (false, 0);
        }
        return (true, best_prefix_delta);
    }

    let costs_b = state.eval_all_keys_pure(cp, &mut scratch.eval, first_blocker);
    let mut k2 = 0u8;
    let mut best_c = u16::MAX;
    for k in 0..NUM_KEYS {
        if k as u8 == k0 || k as u8 == k1 {
            continue;
        }
        if costs_b[k] < best_c {
            best_c = costs_b[k];
            k2 = k as u8;
        }
    }

    let cycle = [k0, k1, k2];
    let mut cur_r = first_blocker;
    let mut phase = 1usize;

    for depth in 1..max_depth {
        let from_k = cycle[phase];
        let to_k = cycle[(phase + 1) % 3];
        scratch.locked[cur_r] = lock_stamp;

        let prev_len = scratch.pending_slots.len();
        let step_d = state.move_root_track(cp, cur_r, to_k, Some(&mut scratch.pending_slots));
        state.moves_evaluated += 1;
        cum_delta += step_d;
        scratch.chain_moves.push((cur_r, from_k, to_k));

        if cum_delta <= allow_uphill_max
            && (cum_delta < best_prefix_delta
                || (cum_delta == best_prefix_delta && best_prefix_len <= 1))
        {
            best_prefix_delta = cum_delta;
            best_prefix_len = scratch.chain_moves.len();
        }

        if depth + 1 >= max_depth || cum_delta > W3 * 6 {
            break;
        }

        let mut cands = [0usize; 8];
        let mut nc = 0usize;
        'csearch: for &s_u16 in scratch.pending_slots[prev_len..].iter().rev() {
            let s = s_u16 as usize;
            if state.slot_counts[s] < 2 {
                continue;
            }
            let mut eidx = state.slot_head[s];
            while eidx != NONE16 {
                let e = cp.entries[eidx as usize];
                let rs = [e.r0, e.r1, e.r2];
                for &r_u16 in &rs[..e.len as usize] {
                    let r = r_u16 as usize;
                    if r < cp.n_dyn
                        && state.keys[r] == to_k
                        && scratch.locked[r] != lock_stamp
                        && !cands[..nc].contains(&r)
                    {
                        cands[nc] = r;
                        nc += 1;
                        if nc >= 8 {
                            break 'csearch;
                        }
                    }
                }
                eidx = state.entry_next[eidx as usize];
            }
        }
        if nc == 0 {
            break;
        }
        let next_phase = (phase + 1) % 3;
        let next_target = cycle[(next_phase + 1) % 3];
        let mut next_r = cands[0];
        if nc > 1 {
            let mut best_d = i32::MAX;
            let mut ties = 0usize;
            for &cr in &cands[..nc.min(4)] {
                let d = state.move_root_track(cp, cr, next_target, None);
                state.moves_evaluated += 1;
                state.apply_move(cp, cr, to_k);
                if d < best_d {
                    best_d = d;
                    next_r = cr;
                    ties = 1;
                } else if d == best_d {
                    ties += 1;
                    if rng.gen_range(ties) == 0 {
                        next_r = cr;
                    }
                }
            }
        }
        cur_r = next_r;
        phase = next_phase;
    }

    let commit_len = if best_prefix_len > 0 && best_prefix_delta <= allow_uphill_max {
        best_prefix_len
    } else {
        0
    };
    while scratch.chain_moves.len() > commit_len {
        let (r, old_k, _) = scratch.chain_moves.pop().unwrap();
        state.apply_move(cp, r, old_k);
    }

    if commit_len > 0 {
        (true, best_prefix_delta)
    } else {
        (false, 0)
    }
}

// =============================================================================
// GLS-GUIDED HOTSPOT WAVE DESTROY + L1-COST RECREATE ENGINES
// =============================================================================

fn build_gls_hotspot_wave(
    cp: &CompactProblem,
    state: &mut TabuGlsState,
    scratch: &mut Scratch,
    shape: usize,
    target_k: usize,
    prefer_len2_pct: usize,
    step: u64,
    elite_archive: &[(usize, Vec<u8>)],
    rng: &mut FastRng,
) {
    let k = target_k.min(cp.n_dyn).min(MAX_WAVE_K);
    let wstamp = scratch.next_wave_stamp();
    scratch.wave_buf.clear();

    let add_r = |r: usize, buf: &mut Vec<usize>, in_w: &mut [u32]| -> bool {
        if r < cp.n_dyn && in_w[r] != wstamp && buf.len() < k {
            in_w[r] = wstamp;
            buf.push(r);
            true
        } else {
            false
        }
    };

    let pick_diverse = |src: &[usize], last_t: &[u64], rng: &mut FastRng| -> usize {
        if src.len() == 1 {
            return src[0];
        }
        let a = src[rng.gen_range(src.len())];
        let b = src[rng.gen_range(src.len())];
        if last_t[a] <= last_t[b] { a } else { b }
    };

    match shape {
        0 => {
            if let Some(slot) = state.sample_gls_hotspot_slot(rng, prefer_len2_pct) {
                state.collect_slot_culprits(cp, slot, &mut scratch.diff_buf, &mut scratch.all_buf);
                let src = if !scratch.diff_buf.is_empty() {
                    scratch.diff_buf.as_slice()
                } else {
                    scratch.all_buf.as_slice()
                };
                if !src.is_empty() {
                    let seed = if src.len() > 1 && rng.gen_range(10) < 7 {
                        src[0]
                    } else {
                        pick_diverse(src, &scratch.last_touched_step, rng)
                    };
                    add_r(seed, &mut scratch.wave_buf, &mut scratch.in_wave);
                    if src.len() > 1 && scratch.wave_buf.len() < k && rng.gen_range(2) == 0 {
                        let sk = state.keys[seed];
                        for &other in src {
                            if other != seed && state.keys[other] == sk {
                                add_r(other, &mut scratch.wave_buf, &mut scratch.in_wave);
                                break;
                            }
                        }
                    }
                }
            }
            let mut q = 0usize;
            while scratch.wave_buf.len() < k && q < scratch.wave_buf.len() {
                let r = scratch.wave_buf[q];
                q += 1;
                let old_k = state.keys[r];
                let costs = state.eval_all_keys_pure(cp, &mut scratch.eval, r);
                let mut best1 = (u16::MAX, 0u8);
                let mut best2 = (u16::MAX, 0u8);
                for c in 0..NUM_KEYS {
                    if c as u8 == old_k {
                        continue;
                    }
                    let v = costs[c];
                    if v < best1.0 || (v == best1.0 && rng.gen_range(3) == 0) {
                        best2 = best1;
                        best1 = (v, c as u8);
                    } else if v < best2.0 || (v == best2.0 && rng.gen_range(3) == 0) {
                        best2 = (v, c as u8);
                    }
                }
                let target_k_key = if best2.0 != u16::MAX && rng.gen_range(4) == 0 {
                    best2.1
                } else {
                    best1.1
                };
                state.collect_blockers_at_key(cp, r, target_k_key, &mut scratch.blockers_buf);
                if !scratch.blockers_buf.is_empty() {
                    for i in (1..scratch.blockers_buf.len()).rev() {
                        let j = rng.gen_range(i + 1);
                        scratch.blockers_buf.swap(i, j);
                    }
                    let mut added = 0usize;
                    for &br in &scratch.blockers_buf {
                        if scratch.wave_buf.len() >= k || added >= 4 {
                            break;
                        }
                        if add_r(br, &mut scratch.wave_buf, &mut scratch.in_wave) {
                            added += 1;
                        }
                    }
                }
                if scratch.wave_buf.len() < k && q == scratch.wave_buf.len() {
                    if let Some(slot) = state.sample_gls_hotspot_slot(rng, prefer_len2_pct) {
                        state.collect_slot_culprits(
                            cp,
                            slot,
                            &mut scratch.diff_buf,
                            &mut scratch.all_buf,
                        );
                        let src = if !scratch.diff_buf.is_empty() {
                            scratch.diff_buf.as_slice()
                        } else {
                            scratch.all_buf.as_slice()
                        };
                        if !src.is_empty() {
                            let nr = pick_diverse(src, &scratch.last_touched_step, rng);
                            add_r(nr, &mut scratch.wave_buf, &mut scratch.in_wave);
                        }
                    }
                }
            }
        }
        1 => {
            let mut key1 = rng.gen_range(NUM_KEYS) as u8;
            let mut seed_root = None;
            // 35% of the time, directly target one of the top-3 highest-hit colliding hubs
            // so locked hubs (e.g. deg 200-544) can cleanly Kempe-swap keys!
            if rng.gen_range(100) < 35 {
                state.collect_colliding_roots_ranked(cp, &mut scratch.coll_roots);
                if !scratch.coll_roots.is_empty() {
                    let sr = scratch.coll_roots[rng.gen_range(scratch.coll_roots.len().min(3))];
                    seed_root = Some(sr);
                    key1 = state.keys[sr];
                    add_r(sr, &mut scratch.wave_buf, &mut scratch.in_wave);
                }
            }
            if seed_root.is_none() {
                if let Some(slot) = state.sample_gls_hotspot_slot(rng, prefer_len2_pct) {
                    state.collect_slot_culprits(cp, slot, &mut scratch.diff_buf, &mut scratch.all_buf);
                    let src = if !scratch.diff_buf.is_empty() {
                        scratch.diff_buf.as_slice()
                    } else {
                        scratch.all_buf.as_slice()
                    };
                    if !src.is_empty() {
                        let sr = pick_diverse(src, &scratch.last_touched_step, rng);
                        seed_root = Some(sr);
                        key1 = state.keys[sr];
                        add_r(sr, &mut scratch.wave_buf, &mut scratch.in_wave);
                    }
                }
            }
            let mut key2 = ((key1 as usize + 1 + rng.gen_range(NUM_KEYS - 1)) % NUM_KEYS) as u8;
            if let Some(sr) = seed_root {
                let costs = state.eval_all_keys_pure(cp, &mut scratch.eval, sr);
                let mut best_c = u16::MAX;
                for c in 0..NUM_KEYS {
                    if c as u8 != key1
                        && (costs[c] < best_c || (costs[c] == best_c && rng.gen_range(3) == 0))
                    {
                        best_c = costs[c];
                        key2 = c as u8;
                    }
                }
                state.collect_blockers_at_key(cp, sr, key2, &mut scratch.blockers_buf);
                for &br in &scratch.blockers_buf {
                    if scratch.wave_buf.len() >= k {
                        break;
                    }
                    add_r(br, &mut scratch.wave_buf, &mut scratch.in_wave);
                }
            }
            scratch.blockers_buf.clear();
            for r in 0..cp.n_dyn {
                if (state.keys[r] == key1 || state.keys[r] == key2) && scratch.in_wave[r] != wstamp
                {
                    scratch.blockers_buf.push(r);
                }
            }
            for i in (1..scratch.blockers_buf.len()).rev() {
                let j = rng.gen_range(i + 1);
                scratch.blockers_buf.swap(i, j);
            }
            for &r in &scratch.blockers_buf {
                if scratch.wave_buf.len() >= k {
                    break;
                }
                add_r(r, &mut scratch.wave_buf, &mut scratch.in_wave);
            }
        }
        2 => {
            let mut attempts = 0usize;
            while scratch.wave_buf.len() < k && attempts < k * 4 {
                attempts += 1;
                if let Some(slot) = state.sample_gls_hotspot_slot(rng, prefer_len2_pct) {
                    state.collect_slot_culprits(
                        cp,
                        slot,
                        &mut scratch.diff_buf,
                        &mut scratch.all_buf,
                    );
                    let src = if !scratch.diff_buf.is_empty() && rng.gen_range(4) != 0 {
                        scratch.diff_buf.as_slice()
                    } else {
                        scratch.all_buf.as_slice()
                    };
                    if !src.is_empty() {
                        let r1 = pick_diverse(src, &scratch.last_touched_step, rng);
                        add_r(r1, &mut scratch.wave_buf, &mut scratch.in_wave);
                        if src.len() > 1 && scratch.wave_buf.len() < k && rng.gen_range(2) == 0 {
                            let r2 = src[rng.gen_range(src.len())];
                            add_r(r2, &mut scratch.wave_buf, &mut scratch.in_wave);
                        }
                    }
                } else {
                    break;
                }
            }
        }
        _ => {
            if let Some(slot) = state.sample_gls_hotspot_slot(rng, prefer_len2_pct) {
                state.collect_slot_culprits(cp, slot, &mut scratch.diff_buf, &mut scratch.all_buf);
                let src = if !scratch.diff_buf.is_empty() {
                    scratch.diff_buf.as_slice()
                } else {
                    scratch.all_buf.as_slice()
                };
                if !src.is_empty() {
                    let sr = pick_diverse(src, &scratch.last_touched_step, rng);
                    add_r(sr, &mut scratch.wave_buf, &mut scratch.in_wave);
                }
            }
            if scratch.wave_buf.is_empty() {
                let sr = rng.gen_range(cp.n_dyn);
                add_r(sr, &mut scratch.wave_buf, &mut scratch.in_wave);
            }
            if shape == 4 && elite_archive.len() >= 2 {
                let eidx = rng.gen_range(elite_archive.len());
                let ref_keys = &elite_archive[eidx].1;
                let mut attempts = 0usize;
                while scratch.wave_buf.len() < k && attempts < k * 4 {
                    attempts += 1;
                    let base_r = scratch.wave_buf[rng.gen_range(scratch.wave_buf.len())];
                    let adj = &cp.direct_adj[base_r];
                    if !adj.is_empty() {
                        let nb = adj[rng.gen_range(adj.len().min(12))].0 as usize;
                        if state.keys[nb] != ref_keys[nb] {
                            add_r(nb, &mut scratch.wave_buf, &mut scratch.in_wave);
                        }
                    }
                }
                scratch.blockers_buf.clear();
                for r in 0..cp.n_dyn {
                    if state.keys[r] != ref_keys[r] && scratch.in_wave[r] != wstamp {
                        scratch.blockers_buf.push(r);
                    }
                }
                for i in (1..scratch.blockers_buf.len()).rev() {
                    let j = rng.gen_range(i + 1);
                    scratch.blockers_buf.swap(i, j);
                }
                for &r in &scratch.blockers_buf {
                    if scratch.wave_buf.len() >= k {
                        break;
                    }
                    add_r(r, &mut scratch.wave_buf, &mut scratch.in_wave);
                }
            } else {
                let use_co = rng.gen_range(3) == 0;
                let mut attempts = 0usize;
                while scratch.wave_buf.len() < k && attempts < k * 6 {
                    attempts += 1;
                    let base_r = scratch.wave_buf[rng.gen_range(scratch.wave_buf.len())];
                    let adj = if use_co {
                        &cp.cooccur_adj[base_r]
                    } else {
                        &cp.direct_adj[base_r]
                    };
                    if !adj.is_empty() {
                        let nb = adj[rng.gen_range(adj.len().min(12))].0 as usize;
                        add_r(nb, &mut scratch.wave_buf, &mut scratch.in_wave);
                    }
                }
            }
        }
    }

    while scratch.wave_buf.len() < k {
        let r = rng.gen_range(cp.n_dyn);
        add_r(r, &mut scratch.wave_buf, &mut scratch.in_wave);
    }

    for &r in &scratch.wave_buf {
        scratch.last_touched_step[r] = step;
    }
}

fn close_wave_regret2(
    cp: &CompactProblem,
    state: &mut TabuGlsState,
    rng: &mut FastRng,
    wave: &[usize],
    saved_keys: &[u8],
    forbid_seed: bool,
    w_pen: i32,
) {
    let k = wave.len();
    let mut rem = [0usize; MAX_WAVE_K];
    let mut n_rem = 0usize;
    let mut best_keys = [0u8; NUM_KEYS];

    let start_idx = if forbid_seed && k > 0 {
        let seed_r = wave[0];
        let old_k = saved_keys[seed_r];
        let (costs, _) = state.eval_unassigned_all_26(cp, seed_r, w_pen);
        let mut min_c = i32::MAX;
        let mut nb = 0usize;
        for c in 0..NUM_KEYS {
            if c as u8 == old_k {
                continue;
            }
            let v = costs[c];
            if v < min_c {
                min_c = v;
                best_keys[0] = c as u8;
                nb = 1;
            } else if v == min_c {
                best_keys[nb] = c as u8;
                nb += 1;
            }
        }
        state.assign_root(cp, seed_r, best_keys[rng.gen_range(nb)]);
        1
    } else {
        0
    };

    for &r in &wave[start_idx..k] {
        rem[n_rem] = r;
        n_rem += 1;
    }

    while n_rem > 0 {
        let mut pick_idx = 0usize;
        let mut pick_score = i64::MIN;
        let mut pick_key = 0u8;

        for i in 0..n_rem {
            let r = rem[i];
            let (costs, act_deg) = state.eval_unassigned_all_26(cp, r, w_pen);
            let mut best1 = i32::MAX;
            let mut best2 = i32::MAX;
            let mut nb = 0usize;
            for c in 0..NUM_KEYS {
                let v = costs[c];
                if v < best1 {
                    best2 = best1;
                    best1 = v;
                    best_keys[0] = c as u8;
                    nb = 1;
                } else if v == best1 {
                    best_keys[nb] = c as u8;
                    nb += 1;
                } else if v < best2 {
                    best2 = v;
                }
            }
            let regret = if nb > 1 {
                0
            } else {
                best2.saturating_sub(best1) as i64
            };
            let mrv = (NUM_KEYS - nb) as i64;
            let jitter = (rng.gen_range(16) as i64) - 8;
            let score = regret * 3 + mrv * 8 + (best1 as i64) / 2 + (act_deg as i64) / 4 + jitter;

            if score > pick_score {
                pick_score = score;
                pick_idx = i;
                pick_key = best_keys[rng.gen_range(nb)];
            }
        }

        let r = rem[pick_idx];
        rem[pick_idx] = rem[n_rem - 1];
        n_rem -= 1;
        state.assign_root(cp, r, pick_key);
    }
}

fn close_wave_fast_boltzmann(
    cp: &CompactProblem,
    state: &mut TabuGlsState,
    rng: &mut FastRng,
    wave: &[usize],
    saved_keys: &[u8],
    forbid_seed: bool,
    boltzmann_temp: f64,
    w_pen: i32,
) {
    let k = wave.len();
    let mut order = [0usize; MAX_WAVE_K];
    order[..k].copy_from_slice(wave);

    let start_sort = if forbid_seed && k > 0 { 1 } else { 0 };
    let mut prio = [0i32; MAX_WAVE_K];
    for i in start_sort..k {
        let r = order[i];
        prio[i] = (cp.root_len2_count[r] as i32) * 100
            + (cp.root_deg[r] as i32)
            + (rng.gen_range(40) as i32);
    }
    for i in (start_sort + 1)..k {
        let kr = order[i];
        let kp = prio[i];
        let mut j = i;
        while j > start_sort && prio[j - 1] < kp {
            order[j] = order[j - 1];
            prio[j] = prio[j - 1];
            j -= 1;
        }
        order[j] = kr;
        prio[j] = kp;
    }

    let use_boltz = boltzmann_temp > 0.16;
    let inv_t_scaled = if use_boltz {
        1.0 / (boltzmann_temp * (W3 as f64))
    } else {
        0.0
    };
    let mut best_keys = [0u8; NUM_KEYS];
    let mut probs = [0.0_f64; NUM_KEYS];

    for (pos, &r) in order[..k].iter().enumerate() {
        let forbid = if pos == 0 && forbid_seed {
            saved_keys[r]
        } else {
            UNASSIGNED_KEY
        };
        let (costs, _) = state.eval_unassigned_all_26(cp, r, w_pen);
        let mut min_c = i32::MAX;
        let mut nb = 0usize;
        for c in 0..NUM_KEYS {
            if c as u8 == forbid {
                continue;
            }
            let v = costs[c];
            if v < min_c {
                min_c = v;
                best_keys[0] = c as u8;
                nb = 1;
            } else if v == min_c {
                best_keys[nb] = c as u8;
                nb += 1;
            }
        }
        let chosen = if use_boltz && rng.gen_range(3) == 0 {
            let mut sum = 0.0_f64;
            for c in 0..NUM_KEYS {
                let p = if c as u8 == forbid {
                    0.0
                } else {
                    let diff = (costs[c] - min_c) as f64;
                    if diff <= (3 * W3) as f64 {
                        (-diff * inv_t_scaled).exp()
                    } else {
                        0.0
                    }
                };
                sum += p;
                probs[c] = sum;
            }
            let u = rng.next_f64() * sum;
            let mut pick = best_keys[0];
            for c in 0..NUM_KEYS {
                if u <= probs[c] {
                    pick = c as u8;
                    break;
                }
            }
            pick
        } else {
            best_keys[rng.gen_range(nb)]
        };
        state.assign_root(cp, r, chosen);
    }
}

fn close_wave_beam(
    cp: &CompactProblem,
    state: &mut TabuGlsState,
    rng: &mut FastRng,
    wave: &[usize],
    saved_keys: &[u8],
    forbid_seed: bool,
) {
    let k = wave.len();
    let mut order = [0usize; MAX_WAVE_K];
    order[..k].copy_from_slice(wave);
    let start = if forbid_seed && k > 0 { 1 } else { 0 };

    let mut scores = [0i32; MAX_WAVE_K];
    for i in start..k {
        let r = order[i];
        let (costs, act_deg) = state.eval_unassigned_all_26(cp, r, 0);
        let mut best1 = i32::MAX;
        let mut best2 = i32::MAX;
        let mut nb = 0usize;
        for &v in &costs {
            if v < best1 {
                best2 = best1;
                best1 = v;
                nb = 1;
            } else if v == best1 {
                nb += 1;
            } else if v < best2 {
                best2 = v;
            }
        }
        let regret = if nb > 1 {
            0
        } else {
            best2.saturating_sub(best1)
        };
        let mrv = (NUM_KEYS - nb) as i32;
        scores[i] = regret * 2 + mrv * 5 + (act_deg as i32) / 3 + (rng.gen_range(9) as i32);
    }
    for i in (start + 1)..k {
        let kr = order[i];
        let ks = scores[i];
        let mut j = i;
        while j > start && scores[j - 1] < ks {
            order[j] = order[j - 1];
            scores[j] = scores[j - 1];
            j -= 1;
        }
        order[j] = kr;
        scores[j] = ks;
    }

    let beam_depth = k.min(9);
    let beam_width: usize = if beam_depth <= 6 { 6 } else { 4 };
    const BRANCH_FACTOR: usize = 4;

    #[derive(Clone, Copy)]
    struct BeamNode {
        keys: [u8; 10],
        cost: u32,
        tie: u32,
    }

    let mut beam = [BeamNode {
        keys: [0; 10],
        cost: 0,
        tie: 0,
    }; 8];
    let mut beam_len = 1usize;
    let mut next_cands = [BeamNode {
        keys: [0; 10],
        cost: u32::MAX,
        tie: 0,
    }; 32];

    for depth in 0..beam_depth {
        let r = order[depth];
        let forbid = if depth == 0 && forbid_seed {
            saved_keys[r]
        } else {
            UNASSIGNED_KEY
        };
        let mut n_next = 0usize;

        for bi in 0..beam_len {
            let node = beam[bi];
            for d in 0..depth {
                let _ = state.temp_apply_root(cp, order[d], node.keys[d]);
            }

            let (costs, _) = state.eval_unassigned_all_26(cp, r, 0);

            let mut top = [(i32::MAX, u32::MAX, 0u8); BRANCH_FACTOR];
            for c in 0..NUM_KEYS {
                if c as u8 == forbid {
                    continue;
                }
                let cand = (costs[c], rng.next_u64() as u32, c as u8);
                if cand < top[BRANCH_FACTOR - 1] {
                    top[BRANCH_FACTOR - 1] = cand;
                    let mut p = BRANCH_FACTOR - 1;
                    while p > 0 && top[p] < top[p - 1] {
                        top.swap(p, p - 1);
                        p -= 1;
                    }
                }
            }

            for &(cost_est, tie_c, key_c) in &top {
                if cost_est == i32::MAX {
                    break;
                }
                let exact_d = state.temp_apply_root(cp, r, key_c);
                state.temp_unapply_root(cp, r);
                let mut child = node;
                child.keys[depth] = key_c;
                child.cost = node.cost + exact_d;
                child.tie = tie_c;
                if n_next < next_cands.len() {
                    next_cands[n_next] = child;
                    n_next += 1;
                }
            }

            for d in (0..depth).rev() {
                state.temp_unapply_root(cp, order[d]);
            }
        }

        next_cands[..n_next].sort_unstable_by_key(|n| (n.cost, n.tie));
        beam_len = n_next.min(beam_width);
        beam[..beam_len].copy_from_slice(&next_cands[..beam_len]);
    }

    let winner = beam[0];
    for d in 0..beam_depth {
        state.assign_root(cp, order[d], winner.keys[d]);
    }
    if beam_depth < k {
        close_wave_regret2(cp, state, rng, &order[beam_depth..k], saved_keys, false, 0);
    }
}

fn close_wave_bnb_or_regret(
    cp: &CompactProblem,
    state: &mut TabuGlsState,
    rng: &mut FastRng,
    wave: &[usize],
    saved_keys: &[u8],
    old_sub_cost: u32,
    forbid_seed: bool,
    w_pen: i32,
) {
    let k = wave.len();
    if k > 8 {
        close_wave_regret2(cp, state, rng, wave, saved_keys, forbid_seed, w_pen);
        return;
    }

    let mut order = [0usize; MAX_WAVE_K];
    order[..k].copy_from_slice(wave);
    let start = if forbid_seed && k > 0 { 1 } else { 0 };
    let mut scores = [0i32; MAX_WAVE_K];
    for i in start..k {
        let r = order[i];
        let (costs, act_deg) = state.eval_unassigned_all_26(cp, r, 0);
        let mut best1 = i32::MAX;
        let mut best2 = i32::MAX;
        let mut nb = 0usize;
        for &v in &costs {
            if v < best1 {
                best2 = best1;
                best1 = v;
                nb = 1;
            } else if v == best1 {
                nb += 1;
            } else if v < best2 {
                best2 = v;
            }
        }
        let regret = if nb > 1 {
            0
        } else {
            best2.saturating_sub(best1)
        };
        let mrv = (NUM_KEYS - nb) as i32;
        scores[i] = regret * 2 + mrv * 5 + (act_deg as i32) / 3 + (rng.gen_range(9) as i32);
    }
    for i in (start + 1)..k {
        let kr = order[i];
        let ks = scores[i];
        let mut j = i;
        while j > start && scores[j - 1] < ks {
            order[j] = order[j - 1];
            scores[j] = scores[j - 1];
            j -= 1;
        }
        order[j] = kr;
        scores[j] = ks;
    }

    let forbid_root0 = if forbid_seed {
        saved_keys[order[0]]
    } else {
        UNASSIGNED_KEY
    };

    struct BnbCtx<'a> {
        cp: &'a CompactProblem,
        state: &'a mut TabuGlsState,
        rng: &'a mut FastRng,
        order: &'a [usize],
        forbid_root0: u8,
        best_cost: u32,
        best_assign: [u8; 8],
        cur_assign: [u8; 8],
        found_any: bool,
        nodes_left: usize,
    }

    fn dfs(ctx: &mut BnbCtx<'_>, depth: usize, cur_cost: u32) {
        if ctx.nodes_left == 0 {
            return;
        }
        ctx.nodes_left -= 1;

        let r = ctx.order[depth];
        let forbid = if depth == 0 {
            ctx.forbid_root0
        } else {
            UNASSIGNED_KEY
        };
        let (costs, _) = ctx.state.eval_unassigned_all_26(ctx.cp, r, 0);

        if depth + 1 == ctx.order.len() {
            let mut top = [(i32::MAX, u32::MAX, 0u8); 3];
            for c in 0..NUM_KEYS {
                if c as u8 == forbid {
                    continue;
                }
                let v = costs[c];
                if cur_cost + (v as u32) > ctx.best_cost {
                    continue;
                }
                let cand = (v, ctx.rng.next_u64() as u32, c as u8);
                if cand < top[2] {
                    top[2] = cand;
                    if top[2] < top[1] {
                        top.swap(1, 2);
                        if top[1] < top[0] {
                            top.swap(0, 1);
                        }
                    }
                }
            }
            for &(v, _, key_c) in &top {
                if v == i32::MAX {
                    break;
                }
                let exact_d = ctx.state.temp_apply_root(ctx.cp, r, key_c);
                ctx.state.temp_unapply_root(ctx.cp, r);
                let total = cur_cost + exact_d;
                if total < ctx.best_cost
                    || (total == ctx.best_cost && (!ctx.found_any || ctx.rng.gen_range(3) == 0))
                {
                    ctx.best_cost = total;
                    ctx.cur_assign[depth] = key_c;
                    ctx.best_assign[..ctx.order.len()]
                        .copy_from_slice(&ctx.cur_assign[..ctx.order.len()]);
                    ctx.found_any = true;
                }
            }
            return;
        }

        let mut top = [(i32::MAX, u32::MAX, 0u8); 4];
        for c in 0..NUM_KEYS {
            if c as u8 == forbid {
                continue;
            }
            let v = costs[c];
            if cur_cost + (v as u32) > ctx.best_cost {
                continue;
            }
            let cand = (v, ctx.rng.next_u64() as u32, c as u8);
            if cand < top[3] {
                top[3] = cand;
                let mut p = 3;
                while p > 0 && top[p] < top[p - 1] {
                    top.swap(p, p - 1);
                    p -= 1;
                }
            }
        }

        for &(v, _, key_c) in &top {
            if v == i32::MAX || ctx.nodes_left == 0 {
                break;
            }
            if cur_cost + (v as u32) > ctx.best_cost {
                break;
            }
            let exact_d = ctx.state.temp_apply_root(ctx.cp, r, key_c);
            let next_cost = cur_cost + exact_d;
            if next_cost <= ctx.best_cost {
                ctx.cur_assign[depth] = key_c;
                dfs(ctx, depth + 1, next_cost);
            }
            ctx.state.temp_unapply_root(ctx.cp, r);
        }
    }

    let mut ctx = BnbCtx {
        cp,
        state,
        rng,
        order: &order[..k],
        forbid_root0,
        best_cost: old_sub_cost,
        best_assign: [0u8; 8],
        cur_assign: [0u8; 8],
        found_any: false,
        nodes_left: 96,
    };
    dfs(&mut ctx, 0, 0);

    let found = ctx.found_any;
    let assign = ctx.best_assign;
    drop(ctx);

    if found {
        for d in 0..k {
            state.assign_root(cp, order[d], assign[d]);
        }
    } else {
        close_wave_fast_boltzmann(
            cp,
            state,
            rng,
            &order[..k],
            saved_keys,
            forbid_seed,
            0.0,
            w_pen,
        );
    }
}

// =============================================================================
// POLISH HIERARCHY & DEEP COMPOUND INTENSIFIER
// =============================================================================

fn targeted_neighborhood_polish(
    cp: &CompactProblem,
    state: &mut TabuGlsState,
    scratch: &mut Scratch,
    touched_roots: &[usize],
    allow_plateau: bool,
    rng: &mut FastRng,
    iterations: &mut u64,
) {
    scratch.polish_buf.clear();
    let st = state.next_stamp();

    for &r in touched_roots {
        if state.stamp[r] != st {
            state.stamp[r] = st;
            scratch.polish_buf.push(r);
        }
        for &inc in &cp.root_inc[r] {
            let s = state.entry_slots[inc.eidx as usize] as usize;
            if state.slot_counts[s] > 1 {
                let mut head = state.slot_head[s];
                while head != NONE16 {
                    let e = cp.entries[head as usize];
                    let rs = [e.r0, e.r1, e.r2];
                    for &nr in &rs[..e.len as usize] {
                        let nru = nr as usize;
                        if nru < cp.n_dyn && state.stamp[nru] != st {
                            state.stamp[nru] = st;
                            scratch.polish_buf.push(nru);
                        }
                    }
                    head = state.entry_next[head as usize];
                }
            }
        }
    }

    for i in (1..scratch.polish_buf.len()).rev() {
        let j = rng.gen_range(i + 1);
        scratch.polish_buf.swap(i, j);
    }

    let mut best_keys = [0u8; NUM_KEYS];
    let mut plateau_left: usize = if allow_plateau { 2 } else { 0 };
    let mut q_head = 0usize;
    let max_evals = (touched_roots.len() * 4).clamp(24, 96);
    let mut evals = 0usize;

    while q_head < scratch.polish_buf.len() && evals < max_evals {
        let r = scratch.polish_buf[q_head];
        q_head += 1;
        evals += 1;

        let old_k = state.keys[r];
        let costs = state.eval_all_keys_pure(cp, &mut scratch.eval, r);
        let cur_c = costs[old_k as usize];
        let mut min_c = cur_c;
        let mut nb = 0usize;
        for k in 0..NUM_KEYS {
            if k as u8 == old_k {
                continue;
            }
            let c = costs[k];
            if c < min_c {
                min_c = c;
                best_keys[0] = k as u8;
                nb = 1;
            } else if c == min_c {
                best_keys[nb] = k as u8;
                nb += 1;
            }
        }

        if min_c < cur_c && nb > 0 {
            let before = state.smooth_score();
            let chosen = best_keys[rng.gen_range(nb)];
            state.apply_move(cp, r, chosen);
            if state.smooth_score() >= before {
                state.apply_move(cp, r, old_k);
                continue;
            }
            *iterations += 1;
            for &inc in &cp.root_inc[r] {
                let s = state.entry_slots[inc.eidx as usize] as usize;
                if state.slot_counts[s] > 1 {
                    let mut head = state.slot_head[s];
                    while head != NONE16 {
                        let e = cp.entries[head as usize];
                        let rs = [e.r0, e.r1, e.r2];
                        for &nr in &rs[..e.len as usize] {
                            let nru = nr as usize;
                            if nru < cp.n_dyn && state.stamp[nru] != st {
                                state.stamp[nru] = st;
                                scratch.polish_buf.push(nru);
                            }
                        }
                        head = state.entry_next[head as usize];
                    }
                }
            }
        } else if min_c == cur_c && nb > 0 && plateau_left > 0 && rng.gen_range(6) == 0 {
            let before = state.smooth_score();
            let chosen = best_keys[rng.gen_range(nb)];
            state.apply_move(cp, r, chosen);
            if state.smooth_score() > before {
                state.apply_move(cp, r, old_k);
            } else {
                *iterations += 1;
                plateau_left -= 1;
            }
        }
    }
}

fn full_1opt_polish(
    cp: &CompactProblem,
    state: &mut TabuGlsState,
    scratch: &mut Scratch,
    full_first_pass: bool,
    rng: &mut FastRng,
    iterations: &mut u64,
) -> bool {
    let mut any_improved = false;
    let mut best_keys = [0u8; NUM_KEYS];
    for pass in 0..20 {
        if pass == 0 && full_first_pass {
            scratch.polish_buf.clear();
            scratch.polish_buf.extend(0..cp.n_dyn);
        } else {
            state.collect_all_conflict_roots(cp, &mut scratch.polish_buf);
            if scratch.polish_buf.is_empty() {
                break;
            }
        }
        for i in (1..scratch.polish_buf.len()).rev() {
            let j = rng.gen_range(i + 1);
            scratch.polish_buf.swap(i, j);
        }
        let mut improved = false;
        let len = scratch.polish_buf.len();
        for idx in 0..len {
            let r = scratch.polish_buf[idx];
            let old_k = state.keys[r];
            let costs = state.eval_all_keys_pure(cp, &mut scratch.eval, r);
            let cur_c = costs[old_k as usize];
            let mut min_c = cur_c;
            let mut nb = 0usize;
            for k in 0..NUM_KEYS {
                if k as u8 == old_k {
                    continue;
                }
                let c = costs[k];
                if c < min_c {
                    min_c = c;
                    best_keys[0] = k as u8;
                    nb = 1;
                } else if c == min_c {
                    best_keys[nb] = k as u8;
                    nb += 1;
                }
            }
            if min_c < cur_c && nb > 0 {
                let before = state.smooth_score();
                let chosen = best_keys[rng.gen_range(nb)];
                state.apply_move(cp, r, chosen);
                if state.smooth_score() < before {
                    improved = true;
                    any_improved = true;
                    *iterations += 1;
                } else {
                    state.apply_move(cp, r, old_k);
                }
            }
        }
        if !improved {
            break;
        }
    }
    any_improved
}

fn wave_micro_26x26_closure(
    cp: &CompactProblem,
    state: &mut TabuGlsState,
    scratch: &mut Scratch,
    wave: &[usize],
    max_pairs: usize,
    rng: &mut FastRng,
) -> bool {
    let mut coll = [0usize; MAX_WAVE_K];
    let mut nc = 0usize;
    for &r in wave {
        let mut is_coll = false;
        for &inc in &cp.root_inc[r] {
            let s = state.entry_slots[inc.eidx as usize] as usize;
            if state.slot_counts[s] >= 2 {
                is_coll = true;
                break;
            }
        }
        if is_coll && nc < MAX_WAVE_K {
            coll[nc] = r;
            nc += 1;
        }
    }
    if nc < 2 {
        return false;
    }

    let mut improved = false;
    let mut tried = 0usize;
    for i in 0..nc {
        for j in (i + 1)..nc {
            if tried >= max_pairs {
                return improved;
            }
            tried += 1;
            if exact_26x26_pair_greedy(cp, state, scratch, coll[i], coll[j], false, rng) {
                improved = true;
            }
        }
    }
    improved
}

fn collect_gls_targeted_pairs(
    cp: &CompactProblem,
    state: &TabuGlsState,
    scratch: &mut Scratch,
    co_limit: usize,
) {
    let stamp = scratch.next_pair_stamp();
    scratch.pair_list.clear();
    let num_dyn = cp.n_dyn;

    let mut slot_roots = [0usize; 24];
    let mut coll_roots = [0usize; 256];
    let mut n_coll = 0usize;
    let mut seen_root = [false; 256];

    for pass in 0..2 {
        for &s_u16 in &state.colliding_slots {
            let s = s_u16 as usize;
            let is_hot = state.slot_pen[s] > 0 || state.slot_counts[s] >= 3 || s < NUM_LEN2_SLOTS;
            if (pass == 0 && !is_hot) || (pass == 1 && is_hot) {
                continue;
            }
            let mut n_sr = 0usize;
            let mut eidx = state.slot_head[s];
            while eidx != NONE16 {
                let e = cp.entries[eidx as usize];
                let rs = [e.r0, e.r1, e.r2];
                for &r_u16 in &rs[..e.len as usize] {
                    let r = r_u16 as usize;
                    if r < num_dyn {
                        if !seen_root[r] {
                            seen_root[r] = true;
                            coll_roots[n_coll] = r;
                            n_coll += 1;
                        }
                        if n_sr < 24 && !slot_roots[..n_sr].contains(&r) {
                            slot_roots[n_sr] = r;
                            n_sr += 1;
                        }
                    }
                }
                eidx = state.entry_next[eidx as usize];
            }
            for i in 0..n_sr {
                for j in (i + 1)..n_sr {
                    let (a, b) = if slot_roots[i] < slot_roots[j] {
                        (slot_roots[i], slot_roots[j])
                    } else {
                        (slot_roots[j], slot_roots[i])
                    };
                    let idx = a * num_dyn + b;
                    if scratch.pair_seen[idx] != stamp {
                        scratch.pair_seen[idx] = stamp;
                        scratch.pair_list.push((a as u16, b as u16));
                    }
                }
            }
        }
    }

    let hub_n = cp.roots_by_deg.len().min(16);
    for i in 0..hub_n {
        let r1 = cp.roots_by_deg[i];
        for j in (i + 1)..hub_n {
            let r2 = cp.roots_by_deg[j];
            let (a, b) = if r1 < r2 { (r1, r2) } else { (r2, r1) };
            let idx = a * num_dyn + b;
            if scratch.pair_seen[idx] != stamp {
                scratch.pair_seen[idx] = stamp;
                scratch.pair_list.push((a as u16, b as u16));
            }
        }
    }

    for &r1 in &coll_roots[..n_coll] {
        let k1 = state.keys[r1];
        for r2 in 0..num_dyn {
            if r1 != r2 && state.keys[r2] == k1 {
                let (a, b) = if r1 < r2 { (r1, r2) } else { (r2, r1) };
                let idx = a * num_dyn + b;
                if scratch.pair_seen[idx] != stamp {
                    scratch.pair_seen[idx] = stamp;
                    scratch.pair_list.push((a as u16, b as u16));
                }
            }
        }
        for &(r2_u16, _) in cp.direct_adj[r1].iter().take(co_limit) {
            let r2 = r2_u16 as usize;
            let (a, b) = if r1 < r2 { (r1, r2) } else { (r2, r1) };
            let idx = a * num_dyn + b;
            if scratch.pair_seen[idx] != stamp {
                scratch.pair_seen[idx] = stamp;
                scratch.pair_list.push((a as u16, b as u16));
            }
        }
        for &(r2_u16, _) in cp.cooccur_adj[r1].iter().take(co_limit / 2) {
            let r2 = r2_u16 as usize;
            let (a, b) = if r1 < r2 { (r1, r2) } else { (r2, r1) };
            let idx = a * num_dyn + b;
            if scratch.pair_seen[idx] != stamp {
                scratch.pair_seen[idx] = stamp;
                scratch.pair_list.push((a as u16, b as u16));
            }
        }
    }
}

fn fast_tie_26x26_squeeze(
    cp: &CompactProblem,
    state: &mut TabuGlsState,
    scratch: &mut Scratch,
    max_pairs: usize,
    rng: &mut FastRng,
    iterations: &mut u64,
) -> bool {
    let mut imp = full_1opt_polish(cp, state, scratch, false, rng, iterations);
    collect_gls_targeted_pairs(cp, state, scratch, 4);
    let n_pairs = scratch.pair_list.len().min(max_pairs);
    let mut pair_imp = false;
    for i in 0..n_pairs {
        let (a, b) = scratch.pair_list[i];
        if exact_26x26_pair_greedy(cp, state, scratch, a as usize, b as usize, false, rng) {
            pair_imp = true;
            imp = true;
            *iterations += 2;
        }
    }
    if pair_imp {
        full_1opt_polish(cp, state, scratch, false, rng, iterations);
    }
    imp
}

fn quick_ejection_squeeze(
    cp: &CompactProblem,
    state: &mut TabuGlsState,
    scratch: &mut Scratch,
    max_roots: usize,
    allow_zero_plateau: bool,
    rng: &mut FastRng,
) -> bool {
    state.collect_colliding_roots_ranked(cp, &mut scratch.coll_roots);
    if scratch.coll_roots.is_empty() {
        return false;
    }
    let n_r = scratch.coll_roots.len().min(max_roots).min(32);
    let mut roots_copy = [0usize; 32];
    roots_copy[..n_r].copy_from_slice(&scratch.coll_roots[..n_r]);

    let mut any_imp = false;
    let mut zero_left = if allow_zero_plateau { 2usize } else { 0usize };

    for &r in &roots_copy[..n_r] {
        let costs = state.eval_all_keys_pure(cp, &mut scratch.eval, r);
        let cur_k = state.keys[r] as usize;
        let mut best_k = (cur_k + 1) % NUM_KEYS;
        let mut best_c = u16::MAX;
        let mut ties = 0usize;
        for k in 0..NUM_KEYS {
            if k == cur_k {
                continue;
            }
            if costs[k] < best_c {
                best_c = costs[k];
                best_k = k;
                ties = 1;
            } else if costs[k] == best_c {
                ties += 1;
                if rng.gen_range(ties) == 0 {
                    best_k = k;
                }
            }
        }
        let do_zero = zero_left > 0;
        let (ok, d) = run_persistent_ejection_chain(
            cp,
            state,
            scratch,
            r,
            best_k as u8,
            7,
            5,
            do_zero,
            0,
            true,
            rng,
        );
        if ok {
            if d < 0 {
                any_imp = true;
            } else if do_zero {
                zero_left = zero_left.saturating_sub(1);
            }
        }
    }
    any_imp
}

fn len2_zero_squeeze(
    cp: &CompactProblem,
    state: &mut TabuGlsState,
    scratch: &mut Scratch,
    rng: &mut FastRng,
    config: &SolveConfig,
    deadline: f64,
    iterations: &mut u64,
) -> bool {
    if state.colliding_len2_slots.is_empty() {
        return false;
    }
    let mut improved = false;
    let l2_slots: Vec<u16> = state.colliding_len2_slots.clone();
    for &s_u16 in &l2_slots {
        if config.elapsed_secs() >= deadline || state.colliding_len2_slots.is_empty() {
            break;
        }
        let s = s_u16 as usize;
        if state.slot_counts[s] < 2 {
            continue;
        }
        state.collect_slot_culprits(cp, s, &mut scratch.diff_buf, &mut scratch.all_buf);
        let culprits: Vec<usize> = if !scratch.diff_buf.is_empty() {
            scratch.diff_buf.clone()
        } else {
            scratch.all_buf.clone()
        };
        for &r in &culprits {
            if config.elapsed_secs() >= deadline {
                break;
            }
            let costs = state.eval_all_keys_pure(cp, &mut scratch.eval, r);
            let cur_k = state.keys[r] as usize;
            let mut order = [(u16::MAX, 0u8); NUM_KEYS];
            let mut n = 0usize;
            for k in 0..NUM_KEYS {
                if k != cur_k {
                    order[n] = (costs[k], k as u8);
                    n += 1;
                }
            }
            order[..n].sort_unstable_by_key(|x| x.0);
            for &(_, target_k) in order[..n.min(4)].iter() {
                let (ok, d) = run_persistent_ejection_chain(
                    cp, state, scratch, r, target_k, 8, 6, false, 0, true, rng,
                );
                if ok && d < 0 {
                    improved = true;
                    break;
                }
                let (ok_k, dk) = run_bfs_kempe_cascade(
                    cp, state, scratch, r, target_k, 12, false, 0, rng,
                );
                if ok_k && dk < 0 {
                    improved = true;
                    break;
                }
                state.collect_blockers_at_key(cp, r, target_k, &mut scratch.blockers_buf);
                let blks: Vec<usize> = scratch.blockers_buf.iter().copied().take(4).collect();
                for &b in &blks {
                    if exact_26x26_pair_greedy(cp, state, scratch, r, b, false, rng) {
                        improved = true;
                        break;
                    }
                }
                if improved {
                    break;
                }
            }
        }
    }
    if improved {
        full_1opt_polish(cp, state, scratch, false, rng, iterations);
    }
    improved
}

fn deep_compound_intensify(
    cp: &CompactProblem,
    state: &mut TabuGlsState,
    scratch: &mut Scratch,
    config: &SolveConfig,
    phase_deadline: f64,
    allow_full_sweep: bool,
    endgame: bool,
    rng: &mut FastRng,
    iterations: &mut u64,
    best: &mut BestTracker,
) {
    let mut full_sweeps_done = 0usize;
    let max_full_sweeps = if endgame {
        2
    } else if allow_full_sweep {
        1
    } else {
        0
    };
    let mut plateau_rounds = 0usize;
    let max_plateau_rounds = if endgame { 3 } else { 0 };
    let mut rounds = 0usize;
    let max_rounds = if endgame { 8 } else { 4 };

    while rounds < max_rounds && config.elapsed_secs() < phase_deadline {
        rounds += 1;
        let mut improved = false;

        if full_1opt_polish(cp, state, scratch, rounds == 1, rng, iterations) {
            improved = true;
            best.consider(
                state.avoidable_total(),
                state.avoidable_len2,
                state.quad_excess,
                &state.keys[..cp.n_dyn],
                config.elapsed_secs(),
            );
        }

        if !state.colliding_len2_slots.is_empty() && config.elapsed_secs() < phase_deadline {
            if len2_zero_squeeze(cp, state, scratch, rng, config, phase_deadline, iterations) {
                improved = true;
                best.consider(
                    state.avoidable_total(),
                    state.avoidable_len2,
                    state.quad_excess,
                    &state.keys[..cp.n_dyn],
                    config.elapsed_secs(),
                );
            }
        }

        collect_gls_targeted_pairs(cp, state, scratch, if allow_full_sweep { 6 } else { 3 });
        let n_pairs = scratch.pair_list.len();
        for idx in 0..n_pairs {
            if (idx & 31) == 0 && config.elapsed_secs() >= phase_deadline {
                break;
            }
            let (a, b) = scratch.pair_list[idx];
            *iterations += 1;
            if exact_26x26_pair_greedy(cp, state, scratch, a as usize, b as usize, false, rng) {
                improved = true;
                best.consider(
                    state.avoidable_total(),
                    state.avoidable_len2,
                    state.quad_excess,
                    &state.keys[..cp.n_dyn],
                    config.elapsed_secs(),
                );
            }
        }
        if improved {
            continue;
        }

        state.collect_colliding_roots_ranked(cp, &mut scratch.coll_roots);
        let coll_roots: Vec<usize> = scratch.coll_roots.clone();
        let beam_k = if endgame { 3 } else { 2 };
        let max_depth = if endgame { 8 } else { 6 };

        for &r in coll_roots.iter().take(if allow_full_sweep { 72 } else { 36 }) {
            if config.elapsed_secs() >= phase_deadline {
                break;
            }
            *iterations += 1;
            let costs = state.eval_all_keys_pure(cp, &mut scratch.eval, r);
            let cur_k = state.keys[r] as usize;
            let cur_c = costs[cur_k] as i32;
            let mut key_order = [(i32::MAX, 0u8); NUM_KEYS];
            let mut n_alt = 0usize;
            for k in 0..NUM_KEYS {
                if k == cur_k {
                    continue;
                }
                let d = (costs[k] as i32) - cur_c;
                key_order[n_alt] = (d * 2 + (rng.next_u64() & 1) as i32, k as u8);
                n_alt += 1;
            }
            key_order[..n_alt].sort_unstable_by_key(|x| x.0);

            for &(_, start_k) in &key_order[..beam_k.min(n_alt)] {
                let d_est = (costs[start_k as usize] as i32) - cur_c;
                if d_est > W3 * 4 {
                    break;
                }
                let (ok, d) = run_persistent_ejection_chain(
                    cp, state, scratch, r, start_k, max_depth, 6, false, 0, true, rng,
                );
                if ok && d < 0 {
                    improved = true;
                    best.consider(
                        state.avoidable_total(),
                        state.avoidable_len2,
                        state.quad_excess,
                        &state.keys[..cp.n_dyn],
                        config.elapsed_secs(),
                    );
                    break;
                }
            }
        }
        if improved {
            continue;
        }

        let kempe_targets = if endgame { 3 } else { 2 };
        let kempe_depth = if endgame { 14 } else { 10 };
        for &r in coll_roots.iter().take(if allow_full_sweep { 64 } else { 32 }) {
            if config.elapsed_secs() >= phase_deadline {
                break;
            }
            *iterations += 1;
            let costs = state.eval_all_keys_pure(cp, &mut scratch.eval, r);
            let cur_k = state.keys[r] as usize;
            let mut key_order = [(u16::MAX, 0u8); NUM_KEYS];
            let mut n_alt = 0usize;
            for k in 0..NUM_KEYS {
                if k != cur_k {
                    key_order[n_alt] = (costs[k], k as u8);
                    n_alt += 1;
                }
            }
            key_order[..n_alt].sort_unstable_by_key(|x| x.0);

            for &(_, kb) in &key_order[..kempe_targets.min(n_alt)] {
                let (ok, d) = run_bfs_kempe_cascade(
                    cp, state, scratch, r, kb, kempe_depth, false, 0, rng,
                );
                if ok && d < 0 {
                    improved = true;
                    best.consider(
                        state.avoidable_total(),
                        state.avoidable_len2,
                        state.quad_excess,
                        &state.keys[..cp.n_dyn],
                        config.elapsed_secs(),
                    );
                    break;
                }
            }
        }
        if improved {
            continue;
        }

        if (endgame || allow_full_sweep) && config.elapsed_secs() < phase_deadline {
            let slots: Vec<u16> = state.colliding_slots.clone();
            let max_triples = if endgame { 32 } else { 10 };
            for &s_u16 in slots.iter().take(max_triples) {
                if config.elapsed_secs() >= phase_deadline {
                    break;
                }
                let s = s_u16 as usize;
                if state.slot_counts[s] < 2 {
                    continue;
                }
                state.collect_slot_culprits(cp, s, &mut scratch.diff_buf, &mut scratch.all_buf);
                let mut triple = [usize::MAX; 3];
                let mut nt = 0usize;
                for &r in &scratch.diff_buf {
                    if nt < 3 {
                        triple[nt] = r;
                        nt += 1;
                    }
                }
                for &r in &scratch.all_buf {
                    if nt < 3 && !triple[..nt].contains(&r) {
                        triple[nt] = r;
                        nt += 1;
                    }
                }
                if nt < 3 && nt >= 1 {
                    let r0 = triple[0];
                    for &(nb, _) in &cp.direct_adj[r0] {
                        let nbu = nb as usize;
                        if nt < 3 && !triple[..nt].contains(&nbu) {
                            triple[nt] = nbu;
                            nt += 1;
                        }
                    }
                }
                if nt == 3 {
                    *iterations += 1;
                    if exact_3root_star_opt(
                        cp, state, scratch, triple[0], triple[1], triple[2], 6, false, rng,
                    ) {
                        improved = true;
                        best.consider(
                            state.avoidable_total(),
                            state.avoidable_len2,
                            state.quad_excess,
                            &state.keys[..cp.n_dyn],
                            config.elapsed_secs(),
                        );
                    }
                }
            }
            if improved {
                continue;
            }
        }

        if full_sweeps_done < max_full_sweeps && config.elapsed_secs() < phase_deadline {
            full_sweeps_done += 1;
            let n = cp.n_dyn;
            let stamp = scratch.next_pair_stamp();
            'sweep: for &r1 in &coll_roots {
                if config.elapsed_secs() >= phase_deadline {
                    break 'sweep;
                }
                for j in 0..n {
                    if (j & 31) == 0 && config.elapsed_secs() >= phase_deadline {
                        break 'sweep;
                    }
                    let r2 = cp.roots_by_deg[j];
                    if r1 == r2 {
                        continue;
                    }
                    let (a, b) = if r1 < r2 { (r1, r2) } else { (r2, r1) };
                    let idx = a * n + b;
                    if scratch.pair_seen[idx] == stamp {
                        continue;
                    }
                    scratch.pair_seen[idx] = stamp;
                    *iterations += 1;
                    if exact_26x26_pair_greedy(cp, state, scratch, a, b, false, rng) {
                        improved = true;
                        best.consider(
                            state.avoidable_total(),
                            state.avoidable_len2,
                            state.quad_excess,
                            &state.keys[..cp.n_dyn],
                            config.elapsed_secs(),
                        );
                    }
                }
            }
            if improved {
                continue;
            }
        }

        if plateau_rounds < max_plateau_rounds && config.elapsed_secs() < phase_deadline {
            plateau_rounds += 1;
            if quick_ejection_squeeze(cp, state, scratch, 16, true, rng) {
                best.consider(
                    state.avoidable_total(),
                    state.avoidable_len2,
                    state.quad_excess,
                    &state.keys[..cp.n_dyn],
                    config.elapsed_secs(),
                );
                continue;
            }
        }

        break;
    }
}

// =============================================================================
// PHASE 0 / MACRO-HOP: L1 u8 `slot_cost` GIBBS + COOL-TAIL 26x26 GIBBS COOLING
// =============================================================================

fn run_fast_gibbs_cooling(
    cp: &CompactProblem,
    fc: &mut FastCoolingState,
    scratch: &mut Scratch,
    tmp_counts: &mut [u16; NUM_SLOTS],
    rng: &mut FastRng,
    all_order: &mut [usize],
    config: &SolveConfig,
    cool_duration: f64,
    deadline_secs: f64,
    t_start: f64,
    t_end: f64,
    iterations: &mut u64,
    moves_evaluated: &mut u64,
    best: &mut BestTracker,
) -> Vec<u8> {
    let start_t = config.elapsed_secs();
    let end_t = (start_t + cool_duration).min(deadline_secs);
    let span = (end_t - start_t).max(0.01);
    let log_ratio = (t_end / t_start).ln();
    let use_critical_zone = t_start > 1.5;
    let t_hi_crit = 0.92_f64;
    let t_lo_crit = 0.22_f64;
    let lr1 = (t_hi_crit / t_start).ln();
    let lr2 = (t_lo_crit / t_hi_crit).ln();
    let lr3 = (t_end / t_lo_crit).ln();

    let mut sweep_idx: u64 = 0;
    let mut lut = [0.0_f64; EXP_LUT_LEN];
    let mut temp = t_start;
    let mut inv_temp_scaled = 1.0 / (temp * (W3 as f64));

    let mut phase_best_av = fc.avoidable_total();
    let mut phase_best_l2 = fc.avoidable_len2;
    let mut phase_best_keys = fc.keys[..cp.n_dyn].to_vec();

    loop {
        if (sweep_idx & 7) == 0 {
            let elapsed = config.elapsed_secs();
            if elapsed >= end_t {
                break;
            }
            let frac = ((elapsed - start_t) / span).clamp(0.0, 1.0);
            if use_critical_zone {
                // 66% of cooling time focused on the exact critical glass transition (0.90 -> 0.24)
                temp = if frac < 0.18 {
                    t_start * (lr1 * (frac / 0.18)).exp()
                } else if frac < 0.84 {
                    t_hi_crit * (lr2 * ((frac - 0.18) / 0.66)).exp()
                } else {
                    t_lo_crit * (lr3 * ((frac - 0.84) / 0.16)).exp()
                };
            } else {
                temp = t_start * (log_ratio * frac).exp();
            }
            inv_temp_scaled = 1.0 / (temp * (W3 as f64));
            rebuild_exp_lut(&mut lut, temp, W3 as f64);
        }

        fc.gibbs_sweep_with_lut(
            cp,
            &mut scratch.eval,
            rng,
            &lut,
            all_order,
            moves_evaluated,
        );
        *iterations += 1;
        sweep_idx += 1;

        // Cool-tail Exact 26x26 Coupled-Pair Gibbs Tunneling (T < 0.50; 50% top-64 hub pairs!)
        if temp < 0.50 && (sweep_idx & 15) == 0 && !cp.top_coupled_pairs.is_empty() {
            let lim = if rng.gen_range(2) == 0 {
                cp.top_coupled_pairs.len().min(64)
            } else {
                cp.top_coupled_pairs.len()
            };
            let p = cp.top_coupled_pairs[rng.gen_range(lim)];
            fc.gibbs_26x26_pair_move(
                cp,
                scratch,
                tmp_counts,
                p.0 as usize,
                p.1 as usize,
                inv_temp_scaled,
                rng,
                moves_evaluated,
            );
        }

        let av = fc.avoidable_total();
        if av < phase_best_av || (av == phase_best_av && fc.avoidable_len2 < phase_best_l2) {
            phase_best_av = av;
            phase_best_l2 = fc.avoidable_len2;
            phase_best_keys.copy_from_slice(&fc.keys[..cp.n_dyn]);
        }

        if av as usize + cp.unavoidable <= best.total_collisions {
            best.consider(
                av,
                fc.avoidable_len2,
                fc.quad_excess,
                &fc.keys[..cp.n_dyn],
                config.elapsed_secs(),
            );
        }
    }

    phase_best_keys
}

// =============================================================================
// MAIN SOLVER ENTRY POINT
// =============================================================================

pub fn solve(problem: &Problem, config: &SolveConfig) -> SolveResult {
    let deadline_secs = (config.time_budget_secs - 0.15).max(0.05);
    let mut rng = FastRng::new(config.seed);

    let cp = CompactProblem::build(problem);
    let n_dyn = cp.n_dyn;

    let mut zrng = FastRng::new(config.seed ^ 0x9e37_79b9_7f4a_7c15);
    let mut fc = FastCoolingState::new(&cp, problem);
    let mut state = TabuGlsState::new(&cp, problem, &mut zrng);
    let mut scratch = Scratch::new(n_dyn, cp.max_deg);

    let mut init_keys = vec![0u8; n_dyn];
    for k in &mut init_keys {
        *k = rng.gen_range(NUM_KEYS) as u8;
    }
    fc.rebuild(&cp, &init_keys);

    let mut best = BestTracker::new(
        cp.unavoidable,
        init_keys,
        fc.avoidable_total(),
        fc.avoidable_len2,
        fc.quad_excess,
        config.elapsed_secs(),
    );

    let mut all_order: Vec<usize> = (0..n_dyn).collect();
    let mut conflict_roots: Vec<usize> = Vec::with_capacity(n_dyn);
    let mut saved_keys = vec![0u8; n_dyn];
    let mut wave_copy = [0usize; MAX_WAVE_K];
    let mut tmp_counts = [0u16; NUM_SLOTS];
    let mut iterations: u64 = 0;

    // =========================================================================
    // PHASE 0: Ultra-Fast Multi-Start Macro-Basin Screening
    //          (Single-Array 18KB L1 u8 `slot_cost` Critical-Zone Gibbs + 26x26)
    // =========================================================================
    let n_starts: usize = if deadline_secs < 12.0 { 2 } else { 4 };
    let start_dur = ((deadline_secs * 0.31) / (n_starts as f64))
        .clamp(0.85, 4.4)
        .min((deadline_secs * 0.42) / (n_starts as f64));
    let phase0_int_cap = (deadline_secs * 0.022).clamp(0.08, 0.70);

    for st_idx in 0..n_starts {
        if config.elapsed_secs() >= deadline_secs * 0.46 {
            break;
        }
        if st_idx > 0 {
            for k in &mut saved_keys {
                *k = rng.gen_range(NUM_KEYS) as u8;
            }
            fc.rebuild(&cp, &saved_keys);
        }

        let phase_keys = run_fast_gibbs_cooling(
            &cp,
            &mut fc,
            &mut scratch,
            &mut tmp_counts,
            &mut rng,
            &mut all_order,
            config,
            start_dur,
            deadline_secs,
            2.45,
            0.14,
            &mut iterations,
            &mut state.moves_evaluated,
            &mut best,
        );

        if config.elapsed_secs() >= deadline_secs {
            break;
        }
        state.clear_penalties();
        state.load_assignment(&cp, &phase_keys);
        let int_end = (config.elapsed_secs() + phase0_int_cap).min(deadline_secs);
        deep_compound_intensify(
            &cp,
            &mut state,
            &mut scratch,
            config,
            int_end,
            false,
            false,
            &mut rng,
            &mut iterations,
            &mut best,
        );
        let total = cp.unavoidable + state.avoidable_total() as usize;
        best.update_elite(total, &state.keys[..n_dyn]);
        best.consider(
            state.avoidable_total(),
            state.avoidable_len2,
            state.quad_excess,
            &state.keys[..n_dyn],
            config.elapsed_secs(),
        );
    }

    // Polish winning macro-basin crystal with colliding-first 26x26 + Len-2/Ejection/Kempe
    if config.elapsed_secs() < deadline_secs {
        state.clear_penalties();
        state.load_assignment(&cp, &best.dyn_keys);
        let init_int_end =
            (config.elapsed_secs() + (deadline_secs * 0.022).clamp(0.08, 0.80)).min(deadline_secs);
        deep_compound_intensify(
            &cp,
            &mut state,
            &mut scratch,
            config,
            init_int_end,
            true,
            false,
            &mut rng,
            &mut iterations,
            &mut best,
        );
        state.load_assignment(&cp, &best.dyn_keys);
    }

    // =========================================================================
    // PHASE 1: Unified Island-0 All-26 Single-Scan Reactive Tabu + Dynamic GLS
    //          Synergized with Adaptive Hotspot Waves, Exact 26x26/3-Root Star,
    //          Persistent Ejection/Kempe & Active Multi-Mode Basin-Hopping
    // =========================================================================
    let mut op_wheel = AdaptiveWheel::<NUM_OPS>::new([3.0, 2.0, 1.8, 1.8, 1.3, 1.1]);
    let mut size_wheel = AdaptiveWheel::<NUM_SIZES>::new([1.6, 1.7, 1.3, 0.9, 0.6]);
    let mut closure_wheel = AdaptiveWheel::<NUM_CLOSURES>::new([1.6, 1.5, 1.5, 1.5]);

    let phase1_start = config.elapsed_secs();
    let phase1_budget = (deadline_secs - phase1_start).max(0.05);
    let mut next_log_secs = phase1_start + (phase1_budget / 20.0).max(0.25);
    let stagnation_limit_secs = (phase1_budget * 0.21).clamp(0.85, 5.0);
    best.last_improve_secs = phase1_start;

    let mut sweep_tabu_until = vec![0u64; n_dyn * NUM_KEYS];
    let mut col_tabu_until = vec![0u64; n_dyn * NUM_KEYS];
    const RTS_MASK: usize = 16383;
    let mut rts_hashes = vec![0u64; RTS_MASK + 1];
    let mut rts_iters = vec![0u64; RTS_MASK + 1];

    let mut sweep_idx: u64 = 0;
    let mut col_tabu_iter: u64 = 0;
    let mut base_sweep_tenure: f64 = 4.0;
    let mut last_revisit_sw: u64 = 0;
    let mut gls_bumps: u32 = 0;
    let mut no_imp_waves: u32 = 0;
    let mut stag_steps: u32 = 0;

    let mut lahc_hist = [state.smooth_score(); LAHC_LEN];
    let mut outer_step: u64 = 0;
    let mut wave_count: u64 = 0;
    let mut reheat_count: usize = 0;
    let mut entered_endgame = false;

    let num_cycles = if deadline_secs >= 25.0 { 6.0 } else { 2.5 };
    let mut temp_search = 1.45_f64;
    let mut rrt_margin_cols = 4_i32;
    let mut in_endgame = false;

    loop {
        if (outer_step & 31) == 0 {
            let elapsed = config.elapsed_secs();
            if elapsed >= deadline_secs {
                break;
            }
            let progress = ((elapsed - phase1_start) / phase1_budget).clamp(0.0, 1.0);

            if elapsed >= next_log_secs {
                best.trajectory.push((elapsed, best.total_collisions));
                next_log_secs = (elapsed + (phase1_budget / 20.0).max(0.25)).min(deadline_secs);
            }

            if progress < 0.90 {
                let phase = (progress / 0.90) * num_cycles;
                let cyc = phase - phase.floor();
                let t_hi = 1.90 - 0.35 * (progress / 0.90);
                let t_lo = 0.62;
                temp_search = t_hi * ((t_lo / t_hi).ln() * cyc).exp();
                rrt_margin_cols = if cyc < 0.5 { 5 } else { 3 };
            } else {
                in_endgame = true;
                if !entered_endgame {
                    entered_endgame = true;
                    state.clear_penalties();
                    state.load_assignment(&cp, &best.dyn_keys);
                    let eg_end = (elapsed + (deadline_secs - elapsed) * 0.40).min(deadline_secs);
                    deep_compound_intensify(
                        &cp,
                        &mut state,
                        &mut scratch,
                        config,
                        eg_end,
                        true,
                        true,
                        &mut rng,
                        &mut iterations,
                        &mut best,
                    );
                    state.load_assignment(&cp, &best.dyn_keys);
                    lahc_hist.fill(state.smooth_score());
                }
                let tail = (progress - 0.90) / 0.10;
                temp_search = 0.85 * ((0.30_f64 / 0.85_f64).ln() * tail).exp();
                rrt_margin_cols = if tail < 0.5 { 3 } else { 2 };
            }

            // Active Multi-Mode Stagnation Basin-Hopping (resets timer AFTER hop!)
            if elapsed - best.last_improve_secs > stagnation_limit_secs && progress < 0.88 {
                reheat_count += 1;
                no_imp_waves = 0;
                stag_steps = 0;
                state.clear_penalties();
                sweep_tabu_until.fill(0);

                let rem = deadline_secs - elapsed;
                let hop_dur = (phase1_budget * 0.11).clamp(0.45, 2.8).min(rem * 0.38);

                let do_fresh = if deadline_secs < 12.0 {
                    reheat_count % 2 == 0 && rem > 0.95
                } else {
                    reheat_count % 3 == 0 && rem > 4.0
                };

                let phase_keys = if do_fresh {
                    for k in &mut saved_keys {
                        *k = rng.gen_range(NUM_KEYS) as u8;
                    }
                    fc.rebuild(&cp, &saved_keys);
                    run_fast_gibbs_cooling(
                        &cp,
                        &mut fc,
                        &mut scratch,
                        &mut tmp_counts,
                        &mut rng,
                        &mut all_order,
                        config,
                        (hop_dur * 1.25).min(rem * 0.50),
                        deadline_secs,
                        2.45,
                        0.14,
                        &mut iterations,
                        &mut state.moves_evaluated,
                        &mut best,
                    )
                } else {
                    let (base, t_hi_hop) = if reheat_count % 3 == 2 && best.elite_archive.len() > 1
                    {
                        let pick = rng.gen_range(best.elite_archive.len());
                        (&best.elite_archive[pick].1, 1.38)
                    } else if reheat_count % 3 == 2 {
                        (&best.dyn_keys, 1.72)
                    } else {
                        (&best.dyn_keys, 1.25)
                    };
                    fc.rebuild(&cp, base);
                    run_fast_gibbs_cooling(
                        &cp,
                        &mut fc,
                        &mut scratch,
                        &mut tmp_counts,
                        &mut rng,
                        &mut all_order,
                        config,
                        hop_dur,
                        deadline_secs,
                        t_hi_hop,
                        0.14,
                        &mut iterations,
                        &mut state.moves_evaluated,
                        &mut best,
                    )
                };

                if config.elapsed_secs() >= deadline_secs {
                    break;
                }
                state.load_assignment(&cp, &phase_keys);
                let pol_end =
                    (config.elapsed_secs() + (hop_dur * 0.22).clamp(0.08, 0.55)).min(deadline_secs);
                deep_compound_intensify(
                    &cp,
                    &mut state,
                    &mut scratch,
                    config,
                    pol_end,
                    false,
                    false,
                    &mut rng,
                    &mut iterations,
                    &mut best,
                );
                let total = cp.unavoidable + state.avoidable_total() as usize;
                best.update_elite(total, &state.keys[..n_dyn]);
                best.consider(
                    state.avoidable_total(),
                    state.avoidable_len2,
                    state.quad_excess,
                    &state.keys[..n_dyn],
                    config.elapsed_secs(),
                );
                if total > best.total_collisions + 6 {
                    state.load_assignment(&cp, &best.dyn_keys);
                    quick_ejection_squeeze(&cp, &mut state, &mut scratch, 16, true, &mut rng);
                }
                lahc_hist.fill(state.smooth_score());
                best.last_improve_secs = config.elapsed_secs();
            }
        }

        outer_step += 1;

        // ---------------------------------------------------------------------
        // Stage 1A (Every 32nd step): Island 0 Zero-Linked-List Single-Array
        // Reactive Tabu + Escalating Max-Utility GLS Escape-and-Collapse Burst
        // ---------------------------------------------------------------------
        if (outer_step & 31) == 1 {
            wave_count += 1;
            saved_keys.copy_from_slice(&state.keys[..n_dyn]);
            let pre_sm = state.smooth_score();
            let best_sm_ref = best.best_smooth_ref();
            let prev_best_cols = best.total_collisions;

            let w_gls = if in_endgame {
                10 + (no_imp_waves.min(3) as i32) * 3
            } else {
                12 + (no_imp_waves.min(6) as i32) * 3
            };
            let ridge_t = if in_endgame { 0.14 } else { 0.24 };
            let ridge_cap = if in_endgame { 3 } else { 5 };

            state.bump_gls_penalties(1);
            gls_bumps += 1;
            if gls_bumps >= 9 {
                gls_bumps = 0;
                state.decay_penalties();
            }

            // On repeated stagnation, precede burst with a GLS Hotspot Culprit-Pair 26x26 Tunnel
            let mut touched_state = false;
            if no_imp_waves >= 2 {
                if let Some(hot_s) = state.sample_gls_hotspot_slot(&mut rng, 40) {
                    state.collect_slot_culprits(
                        &cp,
                        hot_s,
                        &mut scratch.diff_buf,
                        &mut scratch.all_buf,
                    );
                    if !scratch.diff_buf.is_empty() {
                        let r1 = scratch.diff_buf[0];
                        let partner = if scratch.diff_buf.len() >= 2 {
                            scratch.diff_buf[1]
                        } else if !cp.direct_adj[r1].is_empty() {
                            cp.direct_adj[r1][0].0 as usize
                        } else {
                            (r1 + 1) % n_dyn
                        };
                        if exact_26x26_pair_tunnel(
                            &cp, &mut state, &mut scratch, r1, partner, temp_search, &mut rng,
                        ) {
                            touched_state = true;
                        }
                    }
                }
            }

            // Sync into zero-linked-list 64 KB Transposed SIMD engine and run exact GLS+Tabu burst!
            let has_pen = w_gls > 0 && !state.penalized_slots.is_empty();
            fc.sync_from_tabu_state(n_dyn, &state);
            let esc_sw = if in_endgame { 6 } else { 9 };
            let mut imp = fc.gls_tabu_escape_and_collapse(
                &cp,
                &mut scratch,
                &state.zobrist,
                &state.slot_pen,
                &state.pen3_p0,
                &state.pen3_p1,
                &state.pen3_p2,
                &mut rng,
                esc_sw,
                3,
                w_gls,
                has_pen,
                ridge_t,
                ridge_cap,
                &mut all_order,
                &mut sweep_tabu_until,
                &mut rts_hashes,
                &mut rts_iters,
                &mut sweep_idx,
                &mut base_sweep_tenure,
                &mut last_revisit_sw,
                &mut best,
                config,
                &mut iterations,
                &mut state.moves_evaluated,
            );

            let mut post_cols = cp.unavoidable + fc.avoidable_total() as usize;
            let mut post_sm = fc.smooth_score();
            let lslot = (outer_step as usize) % LAHC_LEN;
            let rrt_m = rrt_margin_cols * W3;
            let near_best = post_cols <= best.total_collisions + 1;
            let prelim_accept = imp
                || near_best
                || post_sm <= pre_sm
                || (post_sm <= best_sm_ref + rrt_m && post_sm <= lahc_hist[lslot])
                || (post_cols <= best.total_collisions + 3
                    && rng.next_f64()
                        < (-((post_sm - pre_sm) as f64) / (temp_search * (W3 as f64))).exp());

            if prelim_accept {
                state.restore_keys(&cp, &fc.keys[..n_dyn]);
                if (wave_count & 1) == 0 && post_cols <= best.total_collisions + 3 {
                    imp |= candidate_tabucol_burst(
                        &cp,
                        &mut state,
                        &mut scratch.eval,
                        &mut rng,
                        14,
                        w_gls,
                        &mut col_tabu_until,
                        &mut col_tabu_iter,
                        &mut conflict_roots,
                        &mut best,
                        config,
                        &mut iterations,
                    );
                    full_1opt_polish(&cp, &mut state, &mut scratch, false, &mut rng, &mut iterations);
                    post_cols = cp.unavoidable + state.avoidable_total() as usize;
                }

                if post_cols <= best.total_collisions + 1 {
                    if fast_tie_26x26_squeeze(
                        &cp,
                        &mut state,
                        &mut scratch,
                        48,
                        &mut rng,
                        &mut iterations,
                    ) {
                        post_cols = cp.unavoidable + state.avoidable_total() as usize;
                    }
                    if post_cols <= best.total_collisions + 1 {
                        if quick_ejection_squeeze(&cp, &mut state, &mut scratch, 10, false, &mut rng)
                        {
                            full_1opt_polish(
                                &cp,
                                &mut state,
                                &mut scratch,
                                false,
                                &mut rng,
                                &mut iterations,
                            );
                            post_cols = cp.unavoidable + state.avoidable_total() as usize;
                        }
                    }
                }
                post_sm = state.smooth_score();
            } else if touched_state {
                state.restore_keys(&cp, &saved_keys);
            }

            let strict_new_best = if prelim_accept {
                best.consider(
                    state.avoidable_total(),
                    state.avoidable_len2,
                    state.quad_excess,
                    &state.keys[..n_dyn],
                    config.elapsed_secs(),
                ) || best.total_collisions < prev_best_cols
                    || imp
            } else {
                best.total_collisions < prev_best_cols
            };

            if strict_new_best {
                no_imp_waves = 0;
                stag_steps = 0;
                state.load_assignment(&cp, &best.dyn_keys);
                let pol_end = (config.elapsed_secs() + 0.30).min(deadline_secs);
                deep_compound_intensify(
                    &cp,
                    &mut state,
                    &mut scratch,
                    config,
                    pol_end,
                    true,
                    in_endgame,
                    &mut rng,
                    &mut iterations,
                    &mut best,
                );
                state.load_assignment(&cp, &best.dyn_keys);
                lahc_hist.fill(state.smooth_score());
            } else {
                no_imp_waves = no_imp_waves.saturating_add(1);
                if prelim_accept {
                    let accept_wave = post_sm <= pre_sm
                        || (post_sm <= best_sm_ref + rrt_m && post_sm <= lahc_hist[lslot])
                        || (post_cols <= best.total_collisions + 3
                            && rng.next_f64()
                                < (-((post_sm - pre_sm) as f64) / (temp_search * (W3 as f64)))
                                    .exp());
                    if accept_wave {
                        if post_sm < lahc_hist[lslot] {
                            lahc_hist[lslot] = post_sm;
                        }
                    } else {
                        state.restore_keys(&cp, &saved_keys);
                        if pre_sm < lahc_hist[lslot] {
                            lahc_hist[lslot] = pre_sm;
                        }
                    }
                } else if pre_sm < lahc_hist[lslot] {
                    lahc_hist[lslot] = pre_sm;
                }
            }
            continue;
        }

        // ---------------------------------------------------------------------
        // Stage 1B: Adaptive 6-Operator GLS-Guided Hotspot Waves + Compound Chains
        // ---------------------------------------------------------------------
        iterations += 1;

        let prefer_len2_pct = if state.avoidable_len2 > 0 {
            if in_endgame { 65 } else { 45 }
        } else {
            0
        };

        saved_keys.copy_from_slice(&state.keys[..n_dyn]);
        let cur_score = state.smooth_score();
        let best_score_ref = best.best_smooth_ref();
        let prev_best_cols = best.total_collisions;
        let prev_best_len2 = best.avoidable_len2;
        let prev_best_quad = best.quad_excess;

        let op = op_wheel.select(&mut rng);
        let s_idx = size_wheel.select(&mut rng);
        let c_op = closure_wheel.select(&mut rng);
        let base_w = if in_endgame {
            WAVE_SIZES[s_idx].min(12)
        } else {
            WAVE_SIZES[s_idx]
        };
        let target_k =
            (base_w as isize + (rng.gen_range(3) as isize - 1)).clamp(3, MAX_WAVE_K as isize) as usize;

        let recreate_w_pen: i32 = if !in_endgame && !state.penalized_slots.is_empty() && (outer_step & 1) == 0 {
            2
        } else {
            0
        };

        let mut wave_len = 0usize;
        let mut used_wave = false;

        if op <= 4 && !(op == 1 && rng.gen_range(4) == 0) && !(op == 3 && rng.gen_range(5) == 0) {
            used_wave = true;
            build_gls_hotspot_wave(
                &cp,
                &mut state,
                &mut scratch,
                op,
                target_k,
                prefer_len2_pct,
                outer_step,
                &best.elite_archive,
                &mut rng,
            );
            wave_len = scratch.wave_buf.len();
            wave_copy[..wave_len].copy_from_slice(&scratch.wave_buf[..wave_len]);
            for &r in &wave_copy[..wave_len] {
                state.unassign_root(&cp, r);
            }
            let after_evict_score = state.smooth_score();
            let old_sub_cost = (cur_score - after_evict_score).max(0) as u32;
            let forbid_seed = rng.gen_range(10) < 7;
            match c_op {
                0 => close_wave_regret2(
                    &cp,
                    &mut state,
                    &mut rng,
                    &wave_copy[..wave_len],
                    &saved_keys,
                    forbid_seed,
                    recreate_w_pen,
                ),
                1 => close_wave_fast_boltzmann(
                    &cp,
                    &mut state,
                    &mut rng,
                    &wave_copy[..wave_len],
                    &saved_keys,
                    forbid_seed,
                    temp_search * 0.35,
                    recreate_w_pen,
                ),
                2 => close_wave_beam(
                    &cp,
                    &mut state,
                    &mut rng,
                    &wave_copy[..wave_len],
                    &saved_keys,
                    forbid_seed,
                ),
                _ => close_wave_bnb_or_regret(
                    &cp,
                    &mut state,
                    &mut rng,
                    &wave_copy[..wave_len],
                    &saved_keys,
                    old_sub_cost,
                    forbid_seed,
                    recreate_w_pen,
                ),
            }
            targeted_neighborhood_polish(
                &cp,
                &mut state,
                &mut scratch,
                &wave_copy[..wave_len],
                (outer_step & 3) == 0,
                &mut rng,
                &mut iterations,
            );
        } else {
            let Some(slot) = state.sample_gls_hotspot_slot(&mut rng, prefer_len2_pct) else {
                continue;
            };
            state.collect_slot_culprits(&cp, slot, &mut scratch.diff_buf, &mut scratch.all_buf);
            if scratch.all_buf.is_empty() {
                continue;
            }
            let seed_r = if !scratch.diff_buf.is_empty() && rng.gen_range(10) < 8 {
                scratch.diff_buf[rng.gen_range(scratch.diff_buf.len())]
            } else {
                scratch.all_buf[rng.gen_range(scratch.all_buf.len())]
            };
            let uphill_allow = if in_endgame { W3 * 2 } else { W3 * 3 };

            if op == 1 {
                let costs = state.eval_all_keys_pure(&cp, &mut scratch.eval, seed_r);
                let cur_k = state.keys[seed_r] as usize;
                let mut order = [(u16::MAX, 0u8); NUM_KEYS];
                let mut n = 0usize;
                for k in 0..NUM_KEYS {
                    if k != cur_k {
                        order[n] = (costs[k], k as u8);
                        n += 1;
                    }
                }
                order[..n].sort_unstable_by_key(|x| x.0);
                let kb = order[rng.gen_range(n.min(4))].1;
                if rng.gen_range(3) < 2 {
                    let _ = run_bfs_kempe_cascade(
                        &cp, &mut state, &mut scratch, seed_r, kb, 12, true, uphill_allow, &mut rng,
                    );
                } else {
                    let _ = run_cyclic_3key_kempe(
                        &cp, &mut state, &mut scratch, seed_r, kb, 9, uphill_allow, &mut rng,
                    );
                }
            } else if op == 3 {
                let costs = state.eval_all_keys_pure(&cp, &mut scratch.eval, seed_r);
                let cur_k = state.keys[seed_r] as usize;
                let mut best_k = (cur_k + 1) % NUM_KEYS;
                let mut best_c = u16::MAX;
                for k in 0..NUM_KEYS {
                    if k != cur_k && costs[k] < best_c {
                        best_c = costs[k];
                        best_k = k;
                    }
                }
                state.collect_blockers_at_key(&cp, seed_r, best_k as u8, &mut scratch.blockers_buf);
                let partner = if !scratch.blockers_buf.is_empty() {
                    scratch.blockers_buf[rng.gen_range(scratch.blockers_buf.len())]
                } else if !cp.direct_adj[seed_r].is_empty() {
                    let lim = cp.direct_adj[seed_r].len().min(6);
                    cp.direct_adj[seed_r][rng.gen_range(lim)].0 as usize
                } else {
                    (seed_r + 1 + rng.gen_range(n_dyn - 1)) % n_dyn
                };
                let _ = exact_26x26_pair_tunnel(
                    &cp, &mut state, &mut scratch, seed_r, partner, temp_search, &mut rng,
                );
            } else if rng.gen_range(3) < 2 {
                let costs = state.eval_all_keys_pure(&cp, &mut scratch.eval, seed_r);
                let cur_k = state.keys[seed_r] as usize;
                let mut order = [(u16::MAX, 0u8); NUM_KEYS];
                let mut n = 0usize;
                for k in 0..NUM_KEYS {
                    if k != cur_k {
                        order[n] = (costs[k], k as u8);
                        n += 1;
                    }
                }
                order[..n].sort_unstable_by_key(|x| x.0);
                let target_k = order[rng.gen_range(n.min(3))].1;
                let _ = run_persistent_ejection_chain(
                    &cp,
                    &mut state,
                    &mut scratch,
                    seed_r,
                    target_k,
                    if in_endgame { 9 } else { 7 },
                    6,
                    true,
                    uphill_allow,
                    true,
                    &mut rng,
                );
            } else {
                let mut triple = [usize::MAX; 3];
                triple[0] = seed_r;
                let mut nt = 1usize;
                for &r in &scratch.diff_buf {
                    if nt < 3 && !triple[..nt].contains(&r) {
                        triple[nt] = r;
                        nt += 1;
                    }
                }
                for &r in &scratch.all_buf {
                    if nt < 3 && !triple[..nt].contains(&r) {
                        triple[nt] = r;
                        nt += 1;
                    }
                }
                if nt < 3 {
                    for &(nb, _) in &cp.direct_adj[seed_r] {
                        let nbu = nb as usize;
                        if nt < 3 && !triple[..nt].contains(&nbu) {
                            triple[nt] = nbu;
                            nt += 1;
                        }
                    }
                }
                if nt == 3 {
                    let _ = exact_3root_star_opt(
                        &cp, &mut state, &mut scratch, triple[0], triple[1], triple[2], 5, true,
                        &mut rng,
                    );
                }
            }

            wave_len = 0;
            for r in 0..n_dyn {
                if state.keys[r] != saved_keys[r] && wave_len < MAX_WAVE_K {
                    wave_copy[wave_len] = r;
                    wave_len += 1;
                }
            }
            if wave_len > 0 {
                targeted_neighborhood_polish(
                    &cp,
                    &mut state,
                    &mut scratch,
                    &wave_copy[..wave_len],
                    false,
                    &mut rng,
                    &mut iterations,
                );
            }
        }

        let mut cand_score = state.smooth_score();
        let mut cand_true = cp.unavoidable + state.avoidable_total() as usize;

        if wave_len >= 2 && cand_true <= prev_best_cols + 1 {
            if wave_micro_26x26_closure(
                &cp,
                &mut state,
                &mut scratch,
                &wave_copy[..wave_len],
                4,
                &mut rng,
            ) {
                targeted_neighborhood_polish(
                    &cp,
                    &mut state,
                    &mut scratch,
                    &wave_copy[..wave_len],
                    false,
                    &mut rng,
                    &mut iterations,
                );
                cand_score = state.smooth_score();
                cand_true = cp.unavoidable + state.avoidable_total() as usize;
            }
        }

        if cand_true <= prev_best_cols + 2 && (outer_step & 7) == 0 {
            if quick_ejection_squeeze(&cp, &mut state, &mut scratch, 12, false, &mut rng) {
                full_1opt_polish(&cp, &mut state, &mut scratch, false, &mut rng, &mut iterations);
                cand_score = state.smooth_score();
                cand_true = cp.unavoidable + state.avoidable_total() as usize;
            }
        }

        if cand_true < prev_best_cols {
            let pol_end = (config.elapsed_secs() + 0.30).min(deadline_secs);
            deep_compound_intensify(
                &cp,
                &mut state,
                &mut scratch,
                config,
                pol_end,
                true,
                in_endgame,
                &mut rng,
                &mut iterations,
                &mut best,
            );
            cand_score = state.smooth_score();
            cand_true = cp.unavoidable + state.avoidable_total() as usize;
        } else if cand_true == prev_best_cols && (outer_step & 3) == 0 {
            fast_tie_26x26_squeeze(&cp, &mut state, &mut scratch, 112, &mut rng, &mut iterations);
            cand_score = state.smooth_score();
            cand_true = cp.unavoidable + state.avoidable_total() as usize;
        }

        let delta = cand_score - cur_score;
        let lahc_slot = (outer_step as usize) % LAHC_LEN;
        let rrt_margin_scaled = rrt_margin_cols * W3;

        let is_new_best = cand_true < prev_best_cols
            || (cand_true == prev_best_cols
                && (state.avoidable_len2 < prev_best_len2
                    || (state.avoidable_len2 == prev_best_len2
                        && state.quad_excess < prev_best_quad)));

        let accepted = if is_new_best || delta <= 0 {
            true
        } else if cand_score <= best_score_ref + rrt_margin_scaled {
            cand_score <= lahc_hist[lahc_slot]
                || rng.next_f64() < (-(delta as f64) / (temp_search * (W3 as f64))).exp()
        } else {
            false
        };

        let reward = if is_new_best {
            16.0
        } else if delta < 0 {
            5.5
        } else if accepted && delta == 0 {
            let mut moved = false;
            if used_wave {
                for &r in &wave_copy[..wave_len] {
                    if state.keys[r] != saved_keys[r] {
                        moved = true;
                        break;
                    }
                }
            } else {
                for r in 0..n_dyn {
                    if state.keys[r] != saved_keys[r] {
                        moved = true;
                        break;
                    }
                }
            }
            if moved { 2.0 } else { 0.15 }
        } else if accepted {
            0.70
        } else {
            0.0
        };

        op_wheel.reward(op, reward);
        if used_wave {
            size_wheel.reward(s_idx, reward);
            closure_wheel.reward(c_op, reward);
        }

        if is_new_best {
            no_imp_waves = 0;
            stag_steps = 0;
            best.consider(
                state.avoidable_total(),
                state.avoidable_len2,
                state.quad_excess,
                &state.keys[..n_dyn],
                config.elapsed_secs(),
            );
        } else {
            stag_steps += 1;
            if stag_steps >= 24 {
                stag_steps = 0;
                state.bump_gls_penalties(1);
                gls_bumps += 1;
                if gls_bumps >= 9 {
                    gls_bumps = 0;
                    state.decay_penalties();
                }
            }
        }

        if accepted {
            if cand_score < lahc_hist[lahc_slot] {
                lahc_hist[lahc_slot] = cand_score;
            }
        } else {
            state.restore_keys(&cp, &saved_keys);
            if cur_score < lahc_hist[lahc_slot] {
                lahc_hist[lahc_slot] = cur_score;
            }
        }

        if (outer_step % 64) == 0 {
            if quick_ejection_squeeze(&cp, &mut state, &mut scratch, 12, true, &mut rng) {
                full_1opt_polish(&cp, &mut state, &mut scratch, false, &mut rng, &mut iterations);
                best.consider(
                    state.avoidable_total(),
                    state.avoidable_len2,
                    state.quad_excess,
                    &state.keys[..n_dyn],
                    config.elapsed_secs(),
                );
            }
        }

        if (outer_step % 160) == 0 {
            op_wheel.update_segment();
            size_wheel.update_segment();
            closure_wheel.update_segment();
        }
    }

    // Final Len-2 Zero-Avoidable safety net if any avoidable len-2 remains and headroom exists
    let hard_cap = (config.time_budget_secs - 0.05).max(0.05);
    if best.avoidable_len2 > 0 && config.elapsed_secs() < hard_cap {
        state.clear_penalties();
        state.load_assignment(&cp, &best.dyn_keys);
        if len2_zero_squeeze(&cp, &mut state, &mut scratch, &mut rng, config, hard_cap, &mut iterations) {
            best.consider(
                state.avoidable_total(),
                state.avoidable_len2,
                state.quad_excess,
                &state.keys[..n_dyn],
                config.elapsed_secs(),
            );
        }
    }

    best.trajectory
        .push((config.elapsed_secs(), best.total_collisions));

    SolveResult {
        dyn_keys: best.dyn_keys,
        iterations,
        moves_evaluated: state.moves_evaluated,
        trajectory: best.trajectory,
    }
}

// EVOLVE-BLOCK-END

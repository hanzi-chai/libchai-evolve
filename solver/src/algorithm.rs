use crate::io::{FastRng, Problem, SolveConfig, SolveResult, NUM_KEYS, NUM_SLOTS};

// EVOLVE-BLOCK-START

/// Baseline solver: single-threaded incremental Simulated Annealing with
/// single-root moves and occasional 2-root swaps, plus periodic reheating.
///
/// This is intentionally a clean, straightforward baseline designed to leave
/// substantial algorithmic headroom for evolutionary search and agent exploration.
pub fn solve(problem: &Problem, config: &SolveConfig) -> SolveResult {
    let n_dyn = problem.num_dyn;
    let mut rng = FastRng::new(config.seed);

    // Reserve a small safety margin so I/O finishes strictly inside wall-clock budget.
    let deadline_secs = (config.time_budget_secs - 0.15).max(0.05);

    // Build full key table: [0..n_dyn] mutable dynamic keys, [n_dyn..] immutable fixed keys.
    let mut keys = vec![0u8; n_dyn + problem.num_fixed];
    for k in keys.iter_mut().take(n_dyn) {
        *k = rng.gen_range(NUM_KEYS) as u8;
    }
    keys[n_dyn..].copy_from_slice(&problem.fixed_keys);

    // Slot occupancy counts (fits entirely in L1 cache: 18,252 * 2 bytes = 36.5 KB).
    let mut slot_counts = vec![0u16; NUM_SLOTS];
    let mut entry_slots = vec![0usize; problem.entries.len()];
    let mut cur_collisions: i64 = 0;

    for (idx, &e) in problem.entries.iter().enumerate() {
        let s = Problem::entry_slot(e, &keys);
        entry_slots[idx] = s;
        if slot_counts[s] > 0 {
            cur_collisions += 1;
        }
        slot_counts[s] += 1;
    }

    let mut best_collisions = cur_collisions;
    let mut best_dyn_keys = keys[..n_dyn].to_vec();

    let mut iterations: u64 = 0;
    let mut moves_evaluated: u64 = 0;
    let mut trajectory: Vec<(f64, usize)> = Vec::with_capacity(64);
    trajectory.push((config.elapsed_secs(), best_collisions as usize));

    // Exponential cooling schedule parameters
    let t_start: f64 = 8.0;
    let t_end: f64 = 0.05;
    let log_ratio = (t_end / t_start).ln();

    // Scratch buffer for incremental delta evaluation of single-root move
    let mut next_log_secs = 0.5_f64.min(deadline_secs * 0.1);
    let mut temp = t_start;

    loop {
        // Check wall-clock time every 4096 iterations to amortize syscall overhead.
        if (iterations & 4095) == 0 {
            let elapsed = config.elapsed_secs();
            if elapsed >= deadline_secs {
                break;
            }
            let progress = (elapsed / deadline_secs).clamp(0.0, 1.0);
            temp = t_start * (log_ratio * progress).exp();

            if elapsed >= next_log_secs {
                trajectory.push((elapsed, best_collisions as usize));
                next_log_secs = (elapsed + (deadline_secs / 20.0).max(0.5)).min(deadline_secs);
            }
        }
        iterations += 1;

        // 85% single-root move, 15% two-root key swap
        let do_swap = (rng.next_u64() & 15) < 2;

        if !do_swap {
            let r = rng.gen_range(n_dyn);
            let old_key = keys[r];
            let mut new_key = rng.gen_range(NUM_KEYS - 1) as u8;
            if new_key >= old_key {
                new_key += 1;
            }

            let delta = apply_single_move(
                problem,
                &mut keys,
                &mut slot_counts,
                &mut entry_slots,
                r,
                new_key,
            );
            moves_evaluated += 1;

            let accept = if delta <= 0 {
                true
            } else {
                rng.next_f64() < (-(delta as f64) / temp).exp()
            };

            if accept {
                cur_collisions += delta;
                if cur_collisions < best_collisions {
                    best_collisions = cur_collisions;
                    best_dyn_keys.copy_from_slice(&keys[..n_dyn]);
                }
            } else {
                // Revert move
                let _ = apply_single_move(
                    problem,
                    &mut keys,
                    &mut slot_counts,
                    &mut entry_slots,
                    r,
                    old_key,
                );
            }
        } else {
            let r1 = rng.gen_range(n_dyn);
            let mut r2 = rng.gen_range(n_dyn - 1);
            if r2 >= r1 {
                r2 += 1;
            }
            let k1 = keys[r1];
            let k2 = keys[r2];
            if k1 == k2 {
                continue;
            }

            let d1 = apply_single_move(
                problem,
                &mut keys,
                &mut slot_counts,
                &mut entry_slots,
                r1,
                k2,
            );
            let d2 = apply_single_move(
                problem,
                &mut keys,
                &mut slot_counts,
                &mut entry_slots,
                r2,
                k1,
            );
            let delta = d1 + d2;
            moves_evaluated += 1;

            let accept = if delta <= 0 {
                true
            } else {
                rng.next_f64() < (-(delta as f64) / temp).exp()
            };

            if accept {
                cur_collisions += delta;
                if cur_collisions < best_collisions {
                    best_collisions = cur_collisions;
                    best_dyn_keys.copy_from_slice(&keys[..n_dyn]);
                }
            } else {
                let _ = apply_single_move(
                    problem,
                    &mut keys,
                    &mut slot_counts,
                    &mut entry_slots,
                    r2,
                    k2,
                );
                let _ = apply_single_move(
                    problem,
                    &mut keys,
                    &mut slot_counts,
                    &mut entry_slots,
                    r1,
                    k1,
                );
            }
        }
    }

    trajectory.push((config.elapsed_secs(), best_collisions as usize));

    SolveResult {
        dyn_keys: best_dyn_keys,
        iterations,
        moves_evaluated,
        trajectory,
    }
}

/// Incrementally moves dynamic root `r` to `new_key`, updating `keys`,
/// `slot_counts`, and `entry_slots` in place, and returns the exact delta
/// in collision count.
#[inline]
fn apply_single_move(
    problem: &Problem,
    keys: &mut [u8],
    slot_counts: &mut [u16],
    entry_slots: &mut [usize],
    r: usize,
    new_key: u8,
) -> i64 {
    keys[r] = new_key;
    let mut delta: i64 = 0;
    let affected = &problem.dyn_to_entries[r];

    for &eidx in affected {
        let old_slot = entry_slots[eidx];
        let new_slot = Problem::entry_slot(problem.entries[eidx], keys);
        if old_slot == new_slot {
            continue;
        }
        slot_counts[old_slot] -= 1;
        if slot_counts[old_slot] > 0 {
            delta -= 1;
        }
        if slot_counts[new_slot] > 0 {
            delta += 1;
        }
        slot_counts[new_slot] += 1;
        entry_slots[eidx] = new_slot;
    }

    delta
}

// EVOLVE-BLOCK-END

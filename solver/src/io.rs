#![allow(dead_code)]

use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::time::Instant;

pub const NUM_KEYS: usize = 26;
pub const NUM_LEN2_SLOTS: usize = NUM_KEYS * NUM_KEYS; // 676
pub const NUM_LEN3_SLOTS: usize = NUM_KEYS * NUM_KEYS * NUM_KEYS; // 17_576
pub const NUM_SLOTS: usize = NUM_LEN2_SLOTS + NUM_LEN3_SLOTS; // 18_252

/// A single character entry from 拆分表.txt.
/// Root IDs:
///   0..problem.num_dyn                     => dynamic roots (mutable)
///   problem.num_dyn..problem.num_total_roots => fixed roots (immutable)
#[derive(Clone, Copy, Debug)]
pub struct Entry {
    pub len: u8, // 2 or 3
    pub r0: u16,
    pub r1: u16,
    pub r2: u16, // u16::MAX if len == 2
}

pub struct Problem {
    pub num_dyn: usize,
    pub num_fixed: usize,
    pub dyn_names: Vec<String>,
    pub fixed_names: Vec<String>,
    /// Fixed key assignment (0..26) for each fixed root (index 0..num_fixed).
    pub fixed_keys: Vec<u8>,
    pub char_names: Vec<String>,
    pub entries: Vec<Entry>,
    /// Deduplicated list of entry indices affected by each dynamic root (0..num_dyn).
    pub dyn_to_entries: Vec<Vec<usize>>,
}

pub struct SolveConfig {
    pub time_budget_secs: f64,
    pub seed: u64,
    pub threads: usize,
    pub start_instant: Instant,
}

impl SolveConfig {
    #[inline]
    pub fn elapsed_secs(&self) -> f64 {
        self.start_instant.elapsed().as_secs_f64()
    }

    #[inline]
    pub fn remaining_secs(&self) -> f64 {
        (self.time_budget_secs - self.elapsed_secs()).max(0.0)
    }
}

pub struct SolveResult {
    /// Key assignment (0..26) for each dynamic root (length == problem.num_dyn).
    pub dyn_keys: Vec<u8>,
    pub iterations: u64,
    pub moves_evaluated: u64,
    /// Optional (elapsed_secs, best_collisions) progress points for diagnostics.
    pub trajectory: Vec<(f64, usize)>,
}

/// Fast, deterministic, zero-dependency PRNG (xoshiro256++ seeded via SplitMix64).
#[derive(Clone, Debug)]
pub struct FastRng {
    s: [u64; 4],
}

impl FastRng {
    pub fn new(mut seed: u64) -> Self {
        let mut s = [0u64; 4];
        for slot in &mut s {
            seed = seed.wrapping_add(0x9e37_79b9_7f4a_7c15);
            let mut z = seed;
            z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
            z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
            *slot = z ^ (z >> 31);
        }
        Self { s }
    }

    #[inline]
    pub fn next_u64(&mut self) -> u64 {
        let result = (self.s[0].wrapping_add(self.s[3]))
            .rotate_left(23)
            .wrapping_add(self.s[0]);
        let t = self.s[1] << 17;
        self.s[2] ^= self.s[0];
        self.s[3] ^= self.s[1];
        self.s[1] ^= self.s[2];
        self.s[0] ^= self.s[3];
        self.s[2] ^= t;
        self.s[3] = self.s[3].rotate_left(45);
        result
    }

    #[inline]
    pub fn gen_range(&mut self, upper: usize) -> usize {
        debug_assert!(upper > 0);
        // Fast Lemire-style reduction
        ((self.next_u64() as u128 * upper as u128) >> 64) as usize
    }

    #[inline]
    pub fn next_f64(&mut self) -> f64 {
        // Uniform in [0, 1)
        ((self.next_u64() >> 11) as f64) * (1.0 / ((1u64 << 53) as f64))
    }
}

impl Problem {
    pub fn load(data_dir: &Path) -> Result<Self, String> {
        let fixed_path = data_dir.join("固定字根.txt");
        let dyn_path = data_dir.join("动态字根.txt");
        let table_path = data_dir.join("拆分表.txt");

        let dyn_content = fs::read_to_string(&dyn_path)
            .map_err(|e| format!("Failed to read {}: {}", dyn_path.display(), e))?;
        let mut dyn_names = Vec::new();
        let mut root_to_id: HashMap<String, u16> = HashMap::new();

        for line in dyn_content.lines() {
            let name = line.trim();
            if name.is_empty() {
                continue;
            }
            let id = dyn_names.len() as u16;
            if root_to_id.insert(name.to_string(), id).is_some() {
                return Err(format!("Duplicate dynamic root: {}", name));
            }
            dyn_names.push(name.to_string());
        }
        let num_dyn = dyn_names.len();

        let fixed_content = fs::read_to_string(&fixed_path)
            .map_err(|e| format!("Failed to read {}: {}", fixed_path.display(), e))?;
        let mut fixed_names = Vec::new();
        let mut fixed_keys = Vec::new();

        for line in fixed_content.lines() {
            let line = line.trim();
            if line.is_empty() {
                continue;
            }
            let mut parts = line.split('\t');
            let name = parts
                .next()
                .ok_or_else(|| format!("Bad line in 固定字根.txt: {}", line))?;
            let key_str = parts
                .next()
                .ok_or_else(|| format!("Missing key in 固定字根.txt: {}", line))?;
            let key_bytes = key_str.as_bytes();
            if key_bytes.len() != 1 || !(b'a'..=b'z').contains(&key_bytes[0]) {
                return Err(format!("Invalid key '{}' for fixed root {}", key_str, name));
            }
            let key = key_bytes[0] - b'a';
            let id = (num_dyn + fixed_names.len()) as u16;
            if root_to_id.insert(name.to_string(), id).is_some() {
                return Err(format!("Duplicate/overlapping fixed root: {}", name));
            }
            fixed_names.push(name.to_string());
            fixed_keys.push(key);
        }
        let num_fixed = fixed_names.len();

        let table_content = fs::read_to_string(&table_path)
            .map_err(|e| format!("Failed to read {}: {}", table_path.display(), e))?;
        let mut char_names = Vec::new();
        let mut entries = Vec::new();
        let mut dyn_to_entries = vec![Vec::new(); num_dyn];

        for line in table_content.lines() {
            let line = line.trim();
            if line.is_empty() {
                continue;
            }
            let parts: Vec<&str> = line.split('\t').collect();
            if parts.len() < 2 {
                return Err(format!("Bad line in 拆分表.txt: {}", line));
            }
            let ch = parts[0].to_string();
            let seq_chars: Vec<char> = parts[1].chars().collect();
            if seq_chars.len() != 2 && seq_chars.len() != 3 {
                return Err(format!(
                    "Unsupported sequence length {} for char {}",
                    seq_chars.len(),
                    ch
                ));
            }

            let mut ids = [u16::MAX; 3];
            for (pos, rc) in seq_chars.iter().enumerate() {
                let s = rc.to_string();
                let &id = root_to_id
                    .get(&s)
                    .ok_or_else(|| format!("Unknown root '{}' in char '{}'", s, ch))?;
                ids[pos] = id;
            }

            let entry_idx = entries.len();
            char_names.push(ch);
            entries.push(Entry {
                len: seq_chars.len() as u8,
                r0: ids[0],
                r1: ids[1],
                r2: ids[2],
            });

            // Add entry_idx to each distinct dynamic root in this entry
            for &id in &ids[..seq_chars.len()] {
                let id_usize = id as usize;
                if id_usize < num_dyn {
                    let list = &mut dyn_to_entries[id_usize];
                    if list.last().copied() != Some(entry_idx) {
                        list.push(entry_idx);
                    }
                }
            }
        }

        Ok(Self {
            num_dyn,
            num_fixed,
            dyn_names,
            fixed_names,
            fixed_keys,
            char_names,
            entries,
            dyn_to_entries,
        })
    }

    #[inline]
    pub fn full_key_table(&self, dyn_keys: &[u8]) -> Vec<u8> {
        let mut keys = Vec::with_capacity(self.num_dyn + self.num_fixed);
        keys.extend_from_slice(dyn_keys);
        keys.extend_from_slice(&self.fixed_keys);
        keys
    }

    #[inline]
    pub fn entry_slot(entry: Entry, all_keys: &[u8]) -> usize {
        let k0 = all_keys[entry.r0 as usize] as usize;
        let k1 = all_keys[entry.r1 as usize] as usize;
        if entry.len == 2 {
            k0 * NUM_KEYS + k1
        } else {
            let k2 = all_keys[entry.r2 as usize] as usize;
            NUM_LEN2_SLOTS + (k0 * NUM_KEYS + k1) * NUM_KEYS + k2
        }
    }

    /// Reference exact collision computation (total = N - unique_codes).
    pub fn compute_collisions(&self, dyn_keys: &[u8]) -> usize {
        let all_keys = self.full_key_table(dyn_keys);
        let mut counts = vec![0u16; NUM_SLOTS];
        let mut collisions = 0usize;
        for &e in &self.entries {
            let slot = Self::entry_slot(e, &all_keys);
            if counts[slot] > 0 {
                collisions += 1;
            }
            counts[slot] += 1;
        }
        collisions
    }
}

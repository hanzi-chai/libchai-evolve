mod algorithm;
mod io;

use io::{Problem, SolveConfig, NUM_KEYS};
use std::env;
use std::fs::{self, File};
use std::io::{BufWriter, Write};
use std::path::PathBuf;
use std::process;
use std::time::Instant;

struct CliArgs {
    data_dir: PathBuf,
    time_budget_secs: f64,
    seed: u64,
    threads: usize,
    output_path: PathBuf,
    meta_path: Option<PathBuf>,
}

fn parse_args() -> Result<CliArgs, String> {
    let mut data_dir = PathBuf::from(".");
    let mut time_budget_secs = 60.0_f64;
    let mut seed = 42_u64;
    let mut threads = 1_usize;
    let mut output_path: Option<PathBuf> = None;
    let mut meta_path: Option<PathBuf> = None;

    let args: Vec<String> = env::args().collect();
    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--data-dir" => {
                i += 1;
                data_dir = PathBuf::from(args.get(i).ok_or("Missing value for --data-dir")?);
            }
            "--time-budget" => {
                i += 1;
                time_budget_secs = args
                    .get(i)
                    .ok_or("Missing value for --time-budget")?
                    .parse()
                    .map_err(|_| "Invalid float for --time-budget")?;
            }
            "--seed" => {
                i += 1;
                seed = args
                    .get(i)
                    .ok_or("Missing value for --seed")?
                    .parse()
                    .map_err(|_| "Invalid u64 for --seed")?;
            }
            "--threads" => {
                i += 1;
                threads = args
                    .get(i)
                    .ok_or("Missing value for --threads")?
                    .parse()
                    .map_err(|_| "Invalid usize for --threads")?;
                if threads == 0 {
                    return Err("--threads must be >= 1".to_string());
                }
            }
            "--output" => {
                i += 1;
                output_path = Some(PathBuf::from(
                    args.get(i).ok_or("Missing value for --output")?,
                ));
            }
            "--meta" => {
                i += 1;
                meta_path = Some(PathBuf::from(
                    args.get(i).ok_or("Missing value for --meta")?,
                ));
            }
            other => {
                return Err(format!("Unknown argument: {}", other));
            }
        }
        i += 1;
    }

    let output_path = output_path.ok_or("Missing required argument --output")?;
    Ok(CliArgs {
        data_dir,
        time_budget_secs,
        seed,
        threads,
        output_path,
        meta_path,
    })
}

fn write_mapping(path: &PathBuf, problem: &Problem, dyn_keys: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|e| format!("Failed to create output dir: {}", e))?;
        }
    }
    let file = File::create(path).map_err(|e| format!("Failed to create {}: {}", path.display(), e))?;
    let mut writer = BufWriter::new(file);
    for (name, &key) in problem.dyn_names.iter().zip(dyn_keys.iter()) {
        let ch = (b'a' + key) as char;
        writeln!(writer, "{}\t{}", name, ch)
            .map_err(|e| format!("Failed to write mapping: {}", e))?;
    }
    writer
        .flush()
        .map_err(|e| format!("Failed to flush mapping: {}", e))
}

fn write_meta(
    path: &PathBuf,
    elapsed_secs: f64,
    reported_collisions: usize,
    iterations: u64,
    moves_evaluated: u64,
    trajectory: &[(f64, usize)],
) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|e| format!("Failed to create meta dir: {}", e))?;
        }
    }
    let mut traj_json = String::from("[");
    for (idx, &(t, c)) in trajectory.iter().enumerate() {
        if idx > 0 {
            traj_json.push(',');
        }
        traj_json.push_str(&format!("[{:.4},{}]", t, c));
    }
    traj_json.push(']');

    let json = format!(
        "{{\n  \"elapsed_secs\": {:.6},\n  \"reported_collisions\": {},\n  \"iterations\": {},\n  \"moves_evaluated\": {},\n  \"trajectory\": {}\n}}\n",
        elapsed_secs, reported_collisions, iterations, moves_evaluated, traj_json
    );
    fs::write(path, json).map_err(|e| format!("Failed to write {}: {}", path.display(), e))
}

fn main() {
    let cli = match parse_args() {
        Ok(c) => c,
        Err(e) => {
            eprintln!("Argument error: {}", e);
            process::exit(2);
        }
    };

    let problem = match Problem::load(&cli.data_dir) {
        Ok(p) => p,
        Err(e) => {
            eprintln!("Load error: {}", e);
            process::exit(2);
        }
    };

    let start_instant = Instant::now();
    let config = SolveConfig {
        time_budget_secs: cli.time_budget_secs,
        seed: cli.seed,
        threads: cli.threads,
        start_instant,
    };

    let result = algorithm::solve(&problem, &config);
    let elapsed_secs = start_instant.elapsed().as_secs_f64();

    if result.dyn_keys.len() != problem.num_dyn {
        eprintln!(
            "Invalid solution length: expected {}, got {}",
            problem.num_dyn,
            result.dyn_keys.len()
        );
        process::exit(3);
    }
    for (i, &k) in result.dyn_keys.iter().enumerate() {
        if (k as usize) >= NUM_KEYS {
            eprintln!("Invalid key {} at dynamic root index {}", k, i);
            process::exit(3);
        }
    }

    let reported_collisions = problem.compute_collisions(&result.dyn_keys);

    if let Err(e) = write_mapping(&cli.output_path, &problem, &result.dyn_keys) {
        eprintln!("{}", e);
        process::exit(4);
    }

    if let Some(ref meta_path) = cli.meta_path {
        if let Err(e) = write_meta(
            meta_path,
            elapsed_secs,
            reported_collisions,
            result.iterations,
            result.moves_evaluated,
            &result.trajectory,
        ) {
            eprintln!("{}", e);
            process::exit(4);
        }
    }
}

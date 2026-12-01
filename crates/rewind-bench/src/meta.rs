//! 元数据负载：大量小文件的 创建 / stat / readdir / 读 / 改名 / 删除，每个阶段单独计时。
//!
//! 这类负载（解压源码包、`git checkout`、`npm install`、`rm -rf`）几乎不传输数据，
//! 瓶颈全在“每个系统调用要不要进一次用户态守护进程”。FUSE 文件系统在这里吃亏最多，
//! 所以必须单独测、如实报。
//!
//! 每个线程在自己的子目录 `<dir>/t<线程号>/` 里工作，文件再按 `--per-dir` 分到二级子目录，
//! 避免单个目录过大时把“目录数据结构的扩展性”和“每次操作的固定开销”混在一起。

use crate::util::*;
use serde_json::{json, Value};
use std::fs;
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::PathBuf;
use std::sync::{Arc, Barrier};
use std::time::Instant;

#[derive(Clone)]
struct Cfg {
    dir: PathBuf,
    files: u64,
    per_dir: u64,
    fsize: usize,
    pattern: String,
    seed: u64,
    fsync: bool,
}

fn file_path(cfg: &Cfg, t: usize, i: u64) -> PathBuf {
    cfg.dir.join(format!("t{t}")).join(format!("d{:04}", i / cfg.per_dir)).join(format!("f{i:07}"))
}

type PhaseFn = fn(&Cfg, usize, &[u8], &mut Vec<u64>) -> Result<u64, String>;

fn ph_mkdir(cfg: &Cfg, t: usize, _d: &[u8], lat: &mut Vec<u64>) -> Result<u64, String> {
    let base = cfg.dir.join(format!("t{t}"));
    fs::create_dir_all(&base).map_err(|e| format!("mkdir {}: {e}", base.display()))?;
    let n = cfg.files.div_ceil(cfg.per_dir);
    for d in 0..n {
        let p = base.join(format!("d{d:04}"));
        let t0 = Instant::now();
        fs::create_dir(&p).map_err(|e| format!("mkdir {}: {e}", p.display()))?;
        lat.push(t0.elapsed().as_nanos() as u64);
    }
    Ok(n)
}

fn ph_create(cfg: &Cfg, t: usize, data: &[u8], lat: &mut Vec<u64>) -> Result<u64, String> {
    for i in 0..cfg.files {
        let p = file_path(cfg, t, i);
        let t0 = Instant::now();
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o644)
            .open(&p)
            .map_err(|e| format!("create {}: {e}", p.display()))?;
        if cfg.fsize > 0 {
            // 每个文件取数据池里不同的一段，内容互不相同（不让去重帮忙）。
            let off = (i as usize * 61) % (data.len() - cfg.fsize + 1);
            f.write_all(&data[off..off + cfg.fsize]).map_err(|e| format!("write {}: {e}", p.display()))?;
        }
        if cfg.fsync {
            f.sync_all().map_err(|e| format!("fsync {}: {e}", p.display()))?;
        }
        drop(f);
        lat.push(t0.elapsed().as_nanos() as u64);
    }
    Ok(cfg.files)
}

fn ph_stat(cfg: &Cfg, t: usize, _d: &[u8], lat: &mut Vec<u64>) -> Result<u64, String> {
    for i in 0..cfg.files {
        let p = file_path(cfg, t, i);
        let t0 = Instant::now();
        let md = fs::symlink_metadata(&p).map_err(|e| format!("stat {}: {e}", p.display()))?;
        lat.push(t0.elapsed().as_nanos() as u64);
        if md.len() != cfg.fsize as u64 {
            return Err(format!("stat {}: size {} != {}", p.display(), md.len(), cfg.fsize));
        }
    }
    Ok(cfg.files)
}

fn ph_readdir(cfg: &Cfg, t: usize, _d: &[u8], lat: &mut Vec<u64>) -> Result<u64, String> {
    let base = cfg.dir.join(format!("t{t}"));
    let mut n = 0u64;
    let nd = cfg.files.div_ceil(cfg.per_dir);
    for d in 0..nd {
        let p = base.join(format!("d{d:04}"));
        let t0 = Instant::now();
        let mut c = 0u64;
        for e in fs::read_dir(&p).map_err(|e| format!("readdir {}: {e}", p.display()))? {
            e.map_err(|e| format!("readdir {}: {e}", p.display()))?;
            c += 1;
        }
        lat.push(t0.elapsed().as_nanos() as u64);
        n += c;
    }
    if n != cfg.files {
        return Err(format!("readdir saw {n} entries, expected {}", cfg.files));
    }
    Ok(n)
}

fn ph_read(cfg: &Cfg, t: usize, data: &[u8], lat: &mut Vec<u64>) -> Result<u64, String> {
    for i in 0..cfg.files {
        let p = file_path(cfg, t, i);
        let t0 = Instant::now();
        let got = fs::read(&p).map_err(|e| format!("read {}: {e}", p.display()))?;
        lat.push(t0.elapsed().as_nanos() as u64);
        let off = (i as usize * 61) % (data.len() - cfg.fsize + 1);
        if got != data[off..off + cfg.fsize] {
            return Err(format!("read {}: content mismatch", p.display()));
        }
    }
    Ok(cfg.files)
}

fn ph_rename(cfg: &Cfg, t: usize, _d: &[u8], lat: &mut Vec<u64>) -> Result<u64, String> {
    for i in 0..cfg.files {
        let p = file_path(cfg, t, i);
        let q = p.with_extension("r");
        let t0 = Instant::now();
        fs::rename(&p, &q).map_err(|e| format!("rename {}: {e}", p.display()))?;
        lat.push(t0.elapsed().as_nanos() as u64);
        // 改回去（不计时），后面的阶段仍按原名访问。
        fs::rename(&q, &p).map_err(|e| format!("rename back {}: {e}", q.display()))?;
    }
    Ok(cfg.files)
}

fn ph_unlink(cfg: &Cfg, t: usize, _d: &[u8], lat: &mut Vec<u64>) -> Result<u64, String> {
    for i in 0..cfg.files {
        let p = file_path(cfg, t, i);
        let t0 = Instant::now();
        fs::remove_file(&p).map_err(|e| format!("unlink {}: {e}", p.display()))?;
        lat.push(t0.elapsed().as_nanos() as u64);
    }
    Ok(cfg.files)
}

fn ph_rmdir(cfg: &Cfg, t: usize, _d: &[u8], lat: &mut Vec<u64>) -> Result<u64, String> {
    let base = cfg.dir.join(format!("t{t}"));
    let n = cfg.files.div_ceil(cfg.per_dir);
    for d in 0..n {
        let p = base.join(format!("d{d:04}"));
        let t0 = Instant::now();
        fs::remove_dir(&p).map_err(|e| format!("rmdir {}: {e}", p.display()))?;
        lat.push(t0.elapsed().as_nanos() as u64);
    }
    fs::remove_dir(&base).map_err(|e| format!("rmdir {}: {e}", base.display()))?;
    Ok(n)
}

fn run_phase(name: &str, f: PhaseFn, cfg: &Cfg, threads: usize, data: &Arc<Vec<u8>>) -> Value {
    let barrier = Arc::new(Barrier::new(threads + 1));
    let handles: Vec<_> = (0..threads)
        .map(|t| {
            let (cfg, data, barrier) = (cfg.clone(), data.clone(), barrier.clone());
            std::thread::spawn(move || {
                let mut lat = Vec::with_capacity(cfg.files as usize);
                barrier.wait();
                let r = f(&cfg, t, &data, &mut lat);
                (r, lat)
            })
        })
        .collect();
    barrier.wait();
    let sw = Stopwatch::start();
    let mut all = Vec::new();
    let mut ops = 0u64;
    let mut errors = Vec::new();
    for h in handles {
        let (r, lat) = h.join().unwrap();
        match r {
            Ok(n) => ops += n,
            Err(e) => errors.push(e),
        }
        all.extend(lat);
    }
    let secs = sw.secs();
    let lat = lat_stats(&mut all);
    json!({
        "phase": name, "ops": ops, "secs": secs,
        "ops_per_sec": if secs > 0.0 { ops as f64 / secs } else { 0.0 },
        "lat": lat, "errors": errors,
    })
}

pub fn main(argv: &[String]) {
    let a = Args::parse(argv, &["fsync", "keep"]);
    let cfg = Cfg {
        dir: PathBuf::from(a.req("dir")),
        files: a.u64_or("files", 10000),
        per_dir: a.u64_or("per-dir", 1000).max(1),
        fsize: a.u64_or("fsize", 0) as usize,
        pattern: a.str_or("pattern", "text"),
        seed: a.u64_or("seed", 7),
        fsync: a.flag("fsync"),
    };
    let threads = a.u64_or("threads", 1) as usize;
    if threads == 0 || threads > 64 {
        die("--threads must be 1..=64");
    }
    let phases_arg = a.str_or("phases", "mkdir,create,stat,readdir,read,rename,unlink,rmdir");
    fs::create_dir_all(&cfg.dir).unwrap_or_else(|e| die(&format!("mkdir {}: {e}", cfg.dir.display())));
    // 数据池：比单个文件大得多，保证各文件内容不同。
    let pool_len = if cfg.fsize > 0 { (cfg.fsize * 64).max(1 << 20) } else { 1 };
    let data = Arc::new(make_data(&cfg.pattern, cfg.seed, pool_len));
    let load_before = loadavg();
    let start_ms = unix_ms();
    let cpu0 = self_cpu_secs();
    let mut phases = Vec::new();
    let mut failed = false;
    for name in phases_arg.split(',') {
        let f: PhaseFn = match name {
            "mkdir" => ph_mkdir,
            "create" => ph_create,
            "stat" => ph_stat,
            "readdir" => ph_readdir,
            "read" => {
                if cfg.fsize == 0 {
                    continue;
                }
                ph_read
            }
            "rename" => ph_rename,
            "unlink" => ph_unlink,
            "rmdir" => ph_rmdir,
            other => die(&format!("unknown phase {other}")),
        };
        let r = run_phase(name, f, &cfg, threads, &data);
        if !r["errors"].as_array().unwrap().is_empty() {
            failed = true;
        }
        phases.push(r);
        if failed {
            break;
        }
    }
    let out = json!({
        "tool": "rwbench meta",
        "dir": cfg.dir.to_string_lossy(),
        "files_per_thread": cfg.files, "per_dir": cfg.per_dir, "fsize": cfg.fsize,
        "threads": threads, "pattern": cfg.pattern, "fsync": cfg.fsync,
        "start_ms": start_ms, "cpu_secs_self": self_cpu_secs() - cpu0,
        "loadavg_before": load_before, "loadavg_after": loadavg(),
        "phases": phases,
    });
    let mut so = std::io::stdout().lock();
    let _ = writeln!(so, "{}", out);
    if failed {
        std::process::exit(1);
    }
}

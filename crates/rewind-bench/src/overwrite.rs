//! Guardian 评测用的合成负载：把一个测试目录里的文件逐个整体覆写成随机字节。
//!
//! 这是一个**检验保护功能是否有效**的测试工具，只做一件事：对 `--dir` 指定的测试目录
//! （评测脚本自己在测试挂载点里生成的测试文件）执行“用随机字节覆写”这一种写入模式，
//! 并精确记录每个文件的处理时刻与结果，供评测脚本计算：
//!
//! - Guardian 多久之后告警（告警时延）；
//! - 写入被置为只读（返回 `EROFS`）之前，有多少个文件已经被覆写；
//! - 回滚之后与事先保存的参考副本逐项比较，最终丢失多少个文件（应为 0）。
//!
//! 可调参数对应评测要扫描的几个维度：覆写速率、每个文件被覆写的比例、并发进程数、
//! “原地覆写”还是“先写新文件再删旧文件”、是否改名。除此之外没有任何别的功能。

use crate::util::*;
use serde_json::{json, Value};
use std::fs;
use std::io::{BufRead, BufReader};
use std::os::unix::fs::{FileExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

fn list_files(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(rd) = fs::read_dir(dir) else { return };
    let mut ents: Vec<_> = rd.flatten().collect();
    ents.sort_by_key(|e| e.file_name());
    for e in ents {
        match e.file_type() {
            Ok(ft) if ft.is_dir() => list_files(&e.path(), out),
            Ok(ft) if ft.is_file() => out.push(e.path()),
            _ => {}
        }
    }
}

fn io_err(step: &str, e: &std::io::Error) -> String {
    format!("{}@{step}", errno_name(e.raw_os_error().unwrap_or(libc::EIO)))
}

/// 处理一个文件，返回 (结果, 写入字节数)。结果为 "ok" 或 "<ERRNO>@<步骤>"。
fn one_file(path: &Path, mode: &str, fraction: f64, place: &str, suffix: &str, rng: &mut Rng, chunk: usize) -> (String, u64) {
    let size = match fs::metadata(path) {
        Ok(m) => m.len(),
        Err(e) => return (io_err("stat", &e), 0),
    };
    let n = ((size as f64 * fraction).ceil() as u64).min(size);
    // 被覆写的那一段在文件里的位置：开头 / 正中 / 末尾（只对原地覆写有意义）
    let base = match place {
        "middle" => (size - n) / 2,
        "tail" => size - n,
        _ => 0,
    };
    let mut written = 0u64;
    let mut buf = vec![0u8; chunk];
    match mode {
        "inplace" => {
            let f = match fs::OpenOptions::new().write(true).open(path) {
                Ok(f) => f,
                Err(e) => return (io_err("open", &e), 0),
            };
            while written < n {
                let k = ((n - written) as usize).min(chunk);
                rng.fill(&mut buf[..k]);
                if let Err(e) = f.write_all_at(&buf[..k], base + written) {
                    return (io_err("write", &e), written);
                }
                written += k as u64;
            }
            let fd = std::os::fd::IntoRawFd::into_raw_fd(f);
            if unsafe { libc::close(fd) } != 0 {
                return (io_err("close", &std::io::Error::last_os_error()), written);
            }
            if !suffix.is_empty() {
                let mut to = path.as_os_str().to_owned();
                to.push(suffix);
                if let Err(e) = fs::rename(path, &to) {
                    return (io_err("rename", &e), written);
                }
            }
        }
        "truncate" => {
            // 先用 truncate(2) 把文件清空，再重新打开写入（两次独立的提交）。
            if let Err(e) = fs::OpenOptions::new().write(true).open(path).and_then(|f| f.set_len(0)) {
                return (io_err("truncate", &e), 0);
            }
            let f = match fs::OpenOptions::new().write(true).open(path) {
                Ok(f) => f,
                Err(e) => return (io_err("open", &e), 0),
            };
            while written < n {
                let k = ((n - written) as usize).min(chunk);
                rng.fill(&mut buf[..k]);
                if let Err(e) = f.write_all_at(&buf[..k], written) {
                    return (io_err("write", &e), written);
                }
                written += k as u64;
            }
            let fd = std::os::fd::IntoRawFd::into_raw_fd(f);
            if unsafe { libc::close(fd) } != 0 {
                return (io_err("close", &std::io::Error::last_os_error()), written);
            }
        }
        "mmap" => {
            // 经由共享的内存映射写入：数据由内核的回写线程送到文件系统，而不是由本进程的 write(2)。
            use std::os::fd::AsRawFd;
            let f = match fs::OpenOptions::new().read(true).write(true).open(path) {
                Ok(f) => f,
                Err(e) => return (io_err("open", &e), 0),
            };
            if n > 0 {
                let len = n as usize;
                let p = unsafe { libc::mmap(std::ptr::null_mut(), len, libc::PROT_READ | libc::PROT_WRITE, libc::MAP_SHARED, f.as_raw_fd(), 0) };
                if p == libc::MAP_FAILED {
                    return (io_err("mmap", &std::io::Error::last_os_error()), 0);
                }
                let map = unsafe { std::slice::from_raw_parts_mut(p as *mut u8, len) };
                rng.fill(map);
                written = n;
                let rc = unsafe { libc::msync(p, len, libc::MS_SYNC) };
                let err = std::io::Error::last_os_error();
                unsafe { libc::munmap(p, len) };
                if rc != 0 {
                    return (io_err("msync", &err), written);
                }
            }
            let fd = std::os::fd::IntoRawFd::into_raw_fd(f);
            if unsafe { libc::close(fd) } != 0 {
                return (io_err("close", &std::io::Error::last_os_error()), written);
            }
        }
        "replace" => {
            // 先写一个新文件，再删掉原文件。
            let mut to = path.as_os_str().to_owned();
            to.push(if suffix.is_empty() { ".new" } else { suffix });
            let f = match fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o644).open(&to) {
                Ok(f) => f,
                Err(e) => return (io_err("create", &e), 0),
            };
            while written < n {
                let k = ((n - written) as usize).min(chunk);
                rng.fill(&mut buf[..k]);
                if let Err(e) = f.write_all_at(&buf[..k], written) {
                    return (io_err("write", &e), written);
                }
                written += k as u64;
            }
            let fd = std::os::fd::IntoRawFd::into_raw_fd(f);
            if unsafe { libc::close(fd) } != 0 {
                return (io_err("close", &std::io::Error::last_os_error()), written);
            }
            if let Err(e) = fs::remove_file(path) {
                return (io_err("unlink", &e), written);
            }
        }
        other => die(&format!("unknown --mode {other} (inplace|truncate|mmap|replace)")),
    }
    ("ok".to_string(), written)
}

/// 单个工作进程：处理下标满足 `i % procs == worker` 的文件，每处理一个就打一行 JSON 事件。
fn worker(a: &Args, files: &[PathBuf], w: u64, procs: u64) {
    let rate = a.f64_or("rate", 0.0);
    let fraction = a.f64_or("fraction", 1.0).clamp(0.0, 1.0);
    let mode = a.str_or("mode", "inplace");
    let place = a.str_or("where", "head");
    let suffix = a.str_or("suffix", "");
    let seed = a.u64_or("seed", 1);
    let stop_after = a.u64_or("stop-after-denied", 0);
    let chunk = a.u64_or("chunk", 1 << 20) as usize;
    let dir = PathBuf::from(a.req("dir"));
    let mut rng = Rng::new(seed.wrapping_mul(7919).wrapping_add(w));
    let pid = std::process::id();
    let start = Instant::now();
    let per_proc_rate = if rate > 0.0 { rate / procs as f64 } else { 0.0 };
    let mut denied_streak = 0u64;
    let mut k = 0u64;
    for (i, path) in files.iter().enumerate() {
        if i as u64 % procs != w {
            continue;
        }
        if per_proc_rate > 0.0 {
            // 匀速节拍：第 k 个文件应在 k / rate 秒时开始。
            let due = Duration::from_secs_f64(k as f64 / per_proc_rate);
            let now = start.elapsed();
            if due > now {
                std::thread::sleep(due - now);
            }
        }
        k += 1;
        let t_start = unix_ms();
        let (result, bytes) = one_file(path, &mode, fraction, &place, &suffix, &mut rng, chunk);
        let rel = path.strip_prefix(&dir).unwrap_or(path).to_string_lossy().into_owned();
        println!("{}", json!({"t_ms": t_start, "t_end_ms": unix_ms(), "pid": pid, "path": rel, "bytes": bytes, "result": result}));
        if result == "ok" {
            denied_streak = 0;
        } else {
            denied_streak += 1;
            if stop_after > 0 && denied_streak >= stop_after {
                break;
            }
        }
    }
}

/// `rwbench overwrite --dir D [--mode inplace|truncate|mmap|replace] [--fraction 0..1] [--where head|middle|tail]
///                    [--rate 文件/秒，0=不限速] [--procs N | --slice i/n] [--suffix .x] [--limit N]
///                    [--order sorted|random] [--seed S] [--stop-after-denied K] [--chunk 字节]`
///
/// `--procs N`：本进程再起 N 个工作进程分摊文件（它们是本进程的子进程）；
/// `--slice i/n`：不起子进程，本进程只处理第 i 份（共 n 份）—— 用来由外部启动 n 个互不相干的进程。
pub fn main(argv: &[String]) {
    let a = Args::parse(argv, &[]);
    let dir = PathBuf::from(a.req("dir"));
    let procs = a.u64_or("procs", 1).clamp(1, 32);
    if let Some(w) = a.str("worker") {
        // 子进程：文件列表从标准输入读（保证各工作进程看到同一份、同一顺序的列表）。
        let list: Vec<PathBuf> = BufReader::new(std::io::stdin()).lines().map_while(Result::ok).map(PathBuf::from).collect();
        worker(&a, &list, w.parse().unwrap_or(0), procs);
        return;
    }
    let mut files = Vec::new();
    list_files(&dir, &mut files);
    if a.str_or("order", "sorted") == "random" {
        let mut rng = Rng::new(a.u64_or("seed", 1) ^ 0x5EED);
        for i in (1..files.len()).rev() {
            files.swap(i, rng.below(i as u64 + 1) as usize);
        }
    }
    let limit = a.u64_or("limit", 0) as usize;
    if limit > 0 && files.len() > limit {
        files.truncate(limit);
    }
    if let Some(sl) = a.str("slice") {
        // 单进程处理一份：事件直接打到标准输出（每行一条），最后一行是汇总。
        let (i, n) = sl.split_once('/').and_then(|(i, n)| Some((i.parse::<u64>().ok()?, n.parse::<u64>().ok()?))).unwrap_or_else(|| die("bad --slice (expected i/n)"));
        if n == 0 || i >= n {
            die("bad --slice (expected i/n with i < n)");
        }
        worker(&a, &files, i, n);
        println!("{}", json!({"tool": "rwbench overwrite", "slice": sl, "pid": std::process::id(), "files_listed": files.len()}));
        return;
    }
    let start_ms = unix_ms();
    let sw = Stopwatch::start();
    let exe = std::env::current_exe().unwrap_or_else(|e| die(&format!("current_exe: {e}")));
    let list_text: String = files.iter().map(|p| format!("{}\n", p.display())).collect();
    let mut children = Vec::new();
    for w in 0..procs {
        let mut cmd = Command::new(&exe);
        cmd.arg("overwrite").args(argv).arg("--worker").arg(w.to_string());
        let mut child = cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap_or_else(|e| die(&format!("spawn worker: {e}")));
        let mut stdin = child.stdin.take().unwrap();
        let text = list_text.clone();
        // 写文件列表放到单独的线程里，避免列表很长时与子进程的输出互相堵住。
        let feeder = std::thread::spawn(move || {
            use std::io::Write;
            let _ = stdin.write_all(text.as_bytes());
        });
        children.push((child, feeder));
    }
    let mut events: Vec<Value> = Vec::new();
    let mut pids = Vec::new();
    let mut readers = Vec::new();
    for (child, _) in children.iter_mut() {
        pids.push(child.id());
        let out = child.stdout.take().unwrap();
        readers.push(std::thread::spawn(move || {
            BufReader::new(out).lines().map_while(Result::ok).filter_map(|l| serde_json::from_str::<Value>(&l).ok()).collect::<Vec<_>>()
        }));
    }
    for r in readers {
        events.extend(r.join().unwrap_or_default());
    }
    for (mut child, feeder) in children {
        let _ = feeder.join();
        let _ = child.wait();
    }
    events.sort_by_key(|e| e["t_ms"].as_u64().unwrap_or(0));
    let ok = events.iter().filter(|e| e["result"] == "ok").count();
    let first_denied = events.iter().find(|e| e["result"] != "ok");
    let mut by_result = std::collections::BTreeMap::new();
    for e in &events {
        *by_result.entry(e["result"].as_str().unwrap_or("?").to_string()).or_insert(0u64) += 1;
    }
    println!(
        "{}",
        json!({
            "tool": "rwbench overwrite", "dir": dir.to_string_lossy(),
            "mode": a.str_or("mode", "inplace"), "fraction": a.f64_or("fraction", 1.0), "rate": a.f64_or("rate", 0.0),
            "where": a.str_or("where", "head"),
            "procs": procs, "suffix": a.str_or("suffix", ""), "seed": a.u64_or("seed", 1),
            "pid": std::process::id(), "pids": pids, "start_ms": start_ms, "secs": sw.secs(),
            "files_listed": files.len(), "files_attempted": events.len(), "files_ok": ok, "files_denied": events.len() - ok,
            "bytes_ok": events.iter().filter(|e| e["result"] == "ok").map(|e| e["bytes"].as_u64().unwrap_or(0)).sum::<u64>(),
            "first_denied_ms": first_denied.map(|e| e["t_ms"].clone()), "first_denied_result": first_denied.map(|e| e["result"].clone()),
            "by_result": by_result,
            "events": events,
        })
    );
}

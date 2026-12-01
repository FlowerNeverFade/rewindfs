//! 崩溃一致性：带“确认日志”的写入负载（`crashload`）与重启后的校验器（`crashcheck`）。
//!
//! # 思路
//!
//! 负载进程不断地给一批文件写入“第 v 版”的内容（内容由 `(种子, 线程, 文件, 版本)` 唯一确定，
//! 事后可以凭空重算出来），并把自己**观察到的事实**记到挂载点之外的一份日志里：
//!
//! ```text
//!   B t i v m size hash   开始写 文件(t,i) 的第 v 版，方式 m（i=原地覆写  r=写临时文件再改名  n=不 fsync）
//!   S t i v               fsync 已经成功返回 —— 从这一刻起，这一版“应当丢不了”
//!   C t i v               close 成功返回
//!   U t i v / D t i v     开始删除 / 删除并且目录 fsync 成功
//!   E t i v step errno    某一步失败（守护进程被杀之后会看到 ENOTCONN）
//! ```
//!
//! 评测脚本在负载进行中杀掉文件系统守护进程（或者注入掉电），重新挂载之后运行 `crashcheck`：
//! 把每个文件现在的内容与日志对照，归入以下几类 ——
//!
//! | 类别 | 含义 | 是否违规 |
//! |---|---|---|
//! | `durable`   | 等于最后一个已确认 fsync 的版本 | 否 |
//! | `newer`     | 等于其后某个已经开始写的版本（写完了、只是没来得及确认） | 否 |
//! | `absent_ok` | 文件不存在，且从未有过已确认的版本（或最后确认的是删除） | 否 |
//! | `partial`   | 是其后某个**原地覆写**版本的前缀（含空文件）。POSIX 允许：O_TRUNC 之后旧内容本就不再受保护 | 否（单独统计） |
//! | `STALE`     | 等于一个比“已确认版本”更旧的版本 —— **丢了已经 fsync 的数据** | 是 |
//! | `LOST`      | 有已确认的版本，文件却不见了 | 是 |
//! | `TORN`      | 用“写临时文件 + rename”方式更新的文件出现了半截内容 —— 原子替换被破坏 | 是 |
//! | `GARBAGE`   | 与任何一个版本、任何一个前缀都对不上 | 是 |

use crate::util::*;
use serde_json::json;
use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

fn vseed(seed: u64, t: u64, i: u64, v: u64) -> u64 {
    let mut h = blake3::Hasher::new();
    h.update(&seed.to_le_bytes());
    h.update(&t.to_le_bytes());
    h.update(&i.to_le_bytes());
    h.update(&v.to_le_bytes());
    u64::from_le_bytes(h.finalize().as_bytes()[..8].try_into().unwrap())
}

/// 文件 (t,i) 第 v 版的内容：长度与内容都由参数唯一确定。
fn content(seed: u64, t: u64, i: u64, v: u64, size_max: u64) -> Vec<u8> {
    let s = vseed(seed, t, i, v);
    let mut r = Rng::new(s);
    // 长度分布偏向小文件，偶尔出现跨越 4 MiB 逻辑区的大文件。
    let len = match r.below(20) {
        0 => r.range(size_max / 2, size_max),
        1..=5 => r.range(64 << 10, (512 << 10).min(size_max)),
        _ => r.range(1, (64 << 10).min(size_max)),
    };
    make_data(if v % 3 == 0 { "random" } else { "text" }, s, len as usize)
}

fn h16(d: &[u8]) -> String {
    blake3::hash(d).to_hex()[..16].to_string()
}

fn file_path(dir: &Path, t: u64, i: u64) -> PathBuf {
    dir.join(format!("t{t}")).join(format!("f{i:04}.dat"))
}

fn fsync_dir(p: &Path) -> std::io::Result<()> {
    File::open(p)?.sync_all()
}

fn en(e: &std::io::Error) -> String {
    errno_name(e.raw_os_error().unwrap_or(libc::EIO))
}

fn fatal(e: &std::io::Error) -> bool {
    // 守护进程死了（ENOTCONN）、底下的“盘”掉电了（EIO）、文件系统因 I/O 错误转为只读（EROFS）：负载到此为止。
    matches!(e.raw_os_error(), Some(libc::ENOTCONN) | Some(libc::ECONNABORTED) | Some(libc::ENODEV) | Some(libc::EIO) | Some(libc::EROFS))
}

/// `rwbench crashload --dir D --log FILE [--threads T] [--files N] [--seed S] [--size-max B]
///                    [--method mix|inplace|replace|nosync] [--runtime SECS] [--delete-pct P]`
pub fn load_main(argv: &[String]) {
    let a = Args::parse(argv, &[]);
    let dir = PathBuf::from(a.req("dir"));
    let threads = a.u64_or("threads", 4).clamp(1, 32);
    let files = a.u64_or("files", 40);
    let seed = a.u64_or("seed", 1);
    let size_max = a.u64_or("size-max", 6 << 20).max(1024);
    let method = a.str_or("method", "mix");
    let runtime = a.f64_or("runtime", 0.0);
    let delete_pct = a.u64_or("delete-pct", 4);
    let log = Arc::new(Mutex::new(
        fs::OpenOptions::new().create(true).append(true).open(a.req("log")).unwrap_or_else(|e| die(&format!("open log: {e}"))),
    ));
    let stop = Arc::new(AtomicBool::new(false));
    let (n_ops, n_synced) = (Arc::new(AtomicU64::new(0)), Arc::new(AtomicU64::new(0)));
    let first_err = Arc::new(Mutex::new(None::<String>));
    let sw = Stopwatch::start();
    let start_ms = unix_ms();
    // 续跑：从已有日志里恢复每个文件写到了第几版，保证版本号单调（多轮崩溃共用一份日志）。
    let mut ver0: BTreeMap<(u64, u64), u64> = BTreeMap::new();
    if let Ok(text) = fs::read_to_string(a.req("log")) {
        for l in text.lines() {
            let f: Vec<&str> = l.split_whitespace().collect();
            if f.len() >= 4 && matches!(f[0], "B" | "U") {
                if let (Ok(t), Ok(i), Ok(v)) = (f[1].parse(), f[2].parse(), f[3].parse::<u64>()) {
                    let e = ver0.entry((t, i)).or_insert(0);
                    *e = (*e).max(v);
                }
            }
        }
    }
    {
        let mut l = log.lock().unwrap();
        let _ = writeln!(l, "# crashload start seed={seed} threads={threads} files={files} size_max={size_max} method={method} t_ms={start_ms}");
    }
    let mut hs = Vec::new();
    for t in 0..threads {
        let (dir, log, stop, n_ops, n_synced, first_err, method) =
            (dir.clone(), log.clone(), stop.clone(), n_ops.clone(), n_synced.clone(), first_err.clone(), method.clone());
        let mut ver: Vec<u64> = (0..files).map(|i| ver0.get(&(t, i)).copied().unwrap_or(0)).collect();
        hs.push(std::thread::spawn(move || {
            let say = |s: String| {
                let mut l = log.lock().unwrap();
                let _ = l.write_all(format!("{s}\n").as_bytes());
            };
            let tdir = dir.join(format!("t{t}"));
            if let Err(e) = fs::create_dir_all(&tdir) {
                say(format!("E {t} 0 0 mkdir {}", en(&e)));
                *first_err.lock().unwrap() = Some(format!("mkdir: {e}"));
                return;
            }
            let mut rng = Rng::new(seed ^ (t << 20) ^ unix_ms());
            while !stop.load(Ordering::Relaxed) {
                let i = rng.below(files);
                ver[i as usize] += 1;
                let v = ver[i as usize];
                let path = file_path(&dir, t, i);
                n_ops.fetch_add(1, Ordering::Relaxed);
                let fail = |step: &str, e: &std::io::Error| -> bool {
                    say(format!("E {t} {i} {v} {step} {}", en(e)));
                    if fatal(e) {
                        let mut fe = first_err.lock().unwrap();
                        if fe.is_none() {
                            *fe = Some(format!("{step}: {e}"));
                        }
                        true
                    } else {
                        false
                    }
                };
                // 偶尔删除一个文件，并让“删除”本身持久化。
                if rng.below(100) < delete_pct && path.exists() {
                    say(format!("U {t} {i} {v}"));
                    match fs::remove_file(&path) {
                        Ok(()) => match fsync_dir(&tdir) {
                            Ok(()) => {
                                say(format!("D {t} {i} {v}"));
                                n_synced.fetch_add(1, Ordering::Relaxed);
                            }
                            Err(e) => {
                                if fail("fsyncdir", &e) {
                                    return;
                                }
                            }
                        },
                        Err(e) => {
                            if fail("unlink", &e) {
                                return;
                            }
                        }
                    }
                    continue;
                }
                let m = match method.as_str() {
                    "inplace" => 'i',
                    "replace" => 'r',
                    "nosync" => 'n',
                    _ => match rng.below(10) {
                        0..=4 => 'i',
                        5..=8 => 'r',
                        _ => 'n',
                    },
                };
                let data = content(seed, t, i, v, size_max);
                say(format!("B {t} {i} {v} {m} {} {}", data.len(), h16(&data)));
                let target = if m == 'r' { path.with_extension("tmp") } else { path.clone() };
                let mut f = match fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o644).open(&target) {
                    Ok(f) => f,
                    Err(e) => {
                        if fail("open", &e) {
                            return;
                        }
                        continue;
                    }
                };
                // 分几次写，让崩溃有机会落在一个文件的中间。
                let mut ok = true;
                for part in data.chunks(((data.len() / 4).max(4096)).min(1 << 20)) {
                    if let Err(e) = f.write_all(part) {
                        ok = false;
                        if fail("write", &e) {
                            return;
                        }
                        break;
                    }
                }
                if !ok {
                    continue;
                }
                if m != 'n' {
                    if let Err(e) = f.sync_all() {
                        if fail("fsync", &e) {
                            return;
                        }
                        continue;
                    }
                }
                let fd = std::os::fd::IntoRawFd::into_raw_fd(f);
                if unsafe { libc::close(fd) } != 0 {
                    let e = std::io::Error::last_os_error();
                    if fail("close", &e) {
                        return;
                    }
                    continue;
                }
                match m {
                    'i' => {
                        say(format!("S {t} {i} {v}"));
                        n_synced.fetch_add(1, Ordering::Relaxed);
                    }
                    'r' => {
                        if let Err(e) = fs::rename(&target, &path) {
                            if fail("rename", &e) {
                                return;
                            }
                            continue;
                        }
                        // rename 的持久化要靠目录 fsync。
                        match fsync_dir(&tdir) {
                            Ok(()) => {
                                say(format!("S {t} {i} {v}"));
                                n_synced.fetch_add(1, Ordering::Relaxed);
                            }
                            Err(e) => {
                                if fail("fsyncdir", &e) {
                                    return;
                                }
                            }
                        }
                    }
                    _ => {}
                }
                say(format!("C {t} {i} {v}"));
            }
        }));
    }
    if runtime > 0.0 {
        let fe = first_err.clone();
        while sw.secs() < runtime && fe.lock().unwrap().is_none() {
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        stop.store(true, Ordering::Relaxed);
    }
    for h in hs {
        let _ = h.join();
    }
    let err = first_err.lock().unwrap().clone();
    println!(
        "{}",
        json!({
            "tool": "rwbench crashload", "dir": dir.to_string_lossy(), "seed": seed, "threads": threads, "files_per_thread": files,
            "method": method, "start_ms": start_ms, "secs": sw.secs(),
            "ops": n_ops.load(Ordering::Relaxed), "acknowledged": n_synced.load(Ordering::Relaxed), "stopped_by": err,
        })
    );
}

#[derive(Clone, Debug)]
struct Ver {
    v: u64,
    method: char,
    size: u64,
    hash: String,
}

#[derive(Default)]
struct FileHist {
    begun: Vec<Ver>,
    /// 最后一个确认持久化的事件：Some((版本, 是否为删除))
    synced: Option<(u64, bool)>,
    deletes_begun: Vec<u64>,
}

/// `rwbench crashcheck --dir D --log FILE --seed S [--size-max B]`
pub fn check_main(argv: &[String]) {
    let a = Args::parse(argv, &["verbose"]);
    let dir = PathBuf::from(a.req("dir"));
    let seed = a.u64_or("seed", 1);
    let size_max = a.u64_or("size-max", 6 << 20).max(1024);
    let text = fs::read_to_string(a.req("log")).unwrap_or_else(|e| die(&format!("read log: {e}")));
    let mut hist: BTreeMap<(u64, u64), FileHist> = BTreeMap::new();
    let mut errors_logged: BTreeMap<String, u64> = BTreeMap::new();
    for l in text.lines() {
        let f: Vec<&str> = l.split_whitespace().collect();
        if f.len() < 4 || f[0].starts_with('#') {
            continue;
        }
        let (Ok(t), Ok(i), Ok(v)) = (f[1].parse::<u64>(), f[2].parse::<u64>(), f[3].parse::<u64>()) else { continue };
        let h = hist.entry((t, i)).or_default();
        match f[0] {
            "B" if f.len() >= 7 => h.begun.push(Ver { v, method: f[4].chars().next().unwrap_or('i'), size: f[5].parse().unwrap_or(0), hash: f[6].to_string() }),
            "S" => h.synced = Some((v, false)),
            "D" => h.synced = Some((v, true)),
            "U" => h.deletes_begun.push(v),
            "E" if f.len() >= 6 => *errors_logged.entry(format!("{}@{}", f[5], f[4])).or_insert(0) += 1,
            _ => {}
        }
    }
    let mut counts: BTreeMap<&str, u64> = BTreeMap::new();
    let mut violations = Vec::new();
    for ((t, i), h) in &hist {
        let path = file_path(&dir, *t, *i);
        let actual = fs::read(&path);
        let (sv, sdel) = h.synced.unwrap_or((0, false));
        let later: Vec<&Ver> = h.begun.iter().filter(|x| x.v > sv).collect();
        let later_delete = h.deletes_begun.iter().any(|&v| v > sv);
        let class: &str = match &actual {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                if h.synced.is_none() || sdel || later_delete {
                    "absent_ok"
                } else {
                    "LOST"
                }
            }
            Err(_) => "UNREADABLE",
            Ok(data) => {
                let hh = h16(data);
                let synced_ver = h.begun.iter().find(|x| x.v == sv && !sdel && h.synced.is_some());
                if synced_ver.map(|x| x.hash == hh && x.size == data.len() as u64).unwrap_or(false) {
                    "durable"
                } else if later.iter().any(|x| x.hash == hh && x.size == data.len() as u64) {
                    "newer"
                } else if h.begun.iter().any(|x| x.v < sv && x.hash == hh && x.size == data.len() as u64) {
                    "STALE"
                } else {
                    // 是否是某个后续版本的前缀？（需要重算那一版的内容）
                    let mut c = "GARBAGE";
                    for x in &later {
                        let full = content(seed, *t, *i, x.v, size_max);
                        if data.len() <= full.len() && full[..data.len()] == data[..] {
                            c = if x.method == 'r' { "TORN" } else { "partial" };
                            break;
                        }
                    }
                    // 已确认删除之后又出现了文件，而且对不上任何后续版本
                    if c == "GARBAGE" && sdel && later.is_empty() {
                        c = "RESURRECTED";
                    }
                    c
                }
            }
        };
        *counts.entry(class).or_insert(0) += 1;
        if class.chars().next().map(|c| c.is_ascii_uppercase()).unwrap_or(false) && violations.len() < 30 {
            violations.push(json!({
                "file": format!("t{t}/f{i:04}.dat"), "class": class,
                "last_acknowledged_version": sv, "acknowledged_is_delete": sdel,
                "versions_begun_after": later.iter().map(|x| x.v).collect::<Vec<_>>(),
                "actual_size": actual.as_ref().map(|d| d.len()).ok(),
                "actual_hash": actual.as_ref().map(|d| h16(d)).ok(),
            }));
        }
    }
    let n_viol: u64 = counts.iter().filter(|(k, _)| k.chars().next().unwrap().is_ascii_uppercase()).map(|(_, v)| *v).sum();
    println!(
        "{}",
        json!({
            "tool": "rwbench crashcheck", "dir": dir.to_string_lossy(), "files_tracked": hist.len(),
            "acknowledged_files": hist.values().filter(|h| h.synced.is_some()).count(),
            "classes": counts, "violations": n_viol, "violation_samples": violations,
            "errors_seen_by_load": errors_logged, "pass": n_viol == 0,
        })
    );
    if n_viol > 0 {
        std::process::exit(1);
    }
}

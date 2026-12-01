//! I/O 负载生成器：顺序 / 随机读写。
//!
//! 设计上的几个取舍（都是为了让“三方对比”公平、让数字说得清楚）：
//!
//! 1. **数据在计时之前生成好**。写入的内容事先放进内存（每个线程一份），计时区间里只有
//!    `write()` / `pread()` 这些系统调用，负载生成器自身的开销不会混进吞吐里。
//! 2. **数据是“不重复”的**。RewindFS 会去重和压缩：如果反复写同一个缓冲区，或者写全零，
//!    测出来的是“去重命中”的速度，不是真实写入速度。这里用伪随机流生成整份文件内容：
//!    `random` 不可压缩（LZ4 白忙一场，是 RewindFS 的最坏情况），`text` 约可压到一半。
//! 3. **写吞吐把 fsync 和 close 算进去**。带页缓存的文件系统上，不 fsync 的 `write()` 只是
//!    一次内存拷贝；而 RewindFS 在 close / fsync 时才真正提交（分块、哈希、压缩、写日志）。
//!    结果里把 写循环 / fsync / close 三段时间分开给出，吞吐按三段之和计算。
//! 4. 每个线程一个独立文件，用栅栏同时起跑；逐次系统调用记延迟，给出分位数。

use crate::util::*;
use serde_json::json;
use std::fs::File;
use std::io;
use std::os::fd::AsRawFd;
use std::os::unix::fs::{FileExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Barrier};
use std::time::Instant;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Mode {
    SeqWrite,
    SeqRead,
    RandWrite,
    RandRead,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Fsync {
    None,
    End,
    Every(u64),
}

struct ThreadOut {
    lat: Vec<u64>,
    bytes: u64,
    ops: u64,
    /// 读写循环本身的时间
    loop_ns: u64,
    fsync_ns: u64,
    close_ns: u64,
    open_ns: u64,
    err: Option<String>,
}

fn open_for(path: &Path, mode: Mode, direct: bool, trunc: bool) -> io::Result<File> {
    let mut o = std::fs::OpenOptions::new();
    match mode {
        Mode::SeqWrite => {
            o.write(true).create(true).truncate(trunc);
        }
        Mode::RandWrite => {
            o.read(true).write(true).create(true);
        }
        Mode::SeqRead | Mode::RandRead => {
            o.read(true);
        }
    }
    if direct {
        o.custom_flags(libc::O_DIRECT);
    }
    o.open(path)
}

fn fadvise(f: &File, advice: i32) {
    unsafe { libc::posix_fadvise(f.as_raw_fd(), 0, 0, advice) };
}

/// O_DIRECT 需要按 4096 对齐的缓冲区。
struct Aligned {
    ptr: *mut u8,
    len: usize,
}
unsafe impl Send for Aligned {}
impl Aligned {
    fn new(len: usize) -> Aligned {
        let mut p: *mut libc::c_void = std::ptr::null_mut();
        let r = unsafe { libc::posix_memalign(&mut p, 4096, len.max(4096)) };
        if r != 0 {
            die("posix_memalign failed");
        }
        unsafe { std::ptr::write_bytes(p as *mut u8, 0, len.max(4096)) };
        Aligned { ptr: p as *mut u8, len }
    }
    fn slice(&self) -> &[u8] {
        unsafe { std::slice::from_raw_parts(self.ptr, self.len) }
    }
    fn slice_mut(&mut self) -> &mut [u8] {
        unsafe { std::slice::from_raw_parts_mut(self.ptr, self.len) }
    }
}
impl Drop for Aligned {
    fn drop(&mut self) {
        unsafe { libc::free(self.ptr as *mut libc::c_void) };
    }
}

pub fn main(argv: &[String]) {
    let a = Args::parse(argv, &["direct", "keep", "no-trunc", "evict", "verify", "per-op", "prefault"]);
    let dir = PathBuf::from(a.req("dir"));
    let mode = match a.req("rw").as_str() {
        "seqwrite" => Mode::SeqWrite,
        "seqread" => Mode::SeqRead,
        "randwrite" => Mode::RandWrite,
        "randread" => Mode::RandRead,
        o => die(&format!("unknown --rw {o} (seqwrite|seqread|randwrite|randread)")),
    };
    let bs = a.u64_or("bs", 128 << 10) as usize;
    let size = a.u64_or("size", 256 << 20);
    let threads = a.u64_or("threads", 1) as usize;
    let runtime = a.f64_or("runtime", 0.0);
    let max_ops = a.u64_or("ops", 0);
    let pattern = a.str_or("pattern", "random");
    let seed = a.u64_or("seed", 1);
    let direct = a.flag("direct");
    let prefix = a.str_or("name", "io");
    let fsync = match a.str_or("fsync", "end").as_str() {
        "none" => Fsync::None,
        "end" => Fsync::End,
        "each" => Fsync::Every(1),
        n => Fsync::Every(n.parse().unwrap_or_else(|_| die("bad --fsync (none|end|each|N)"))),
    };
    if threads == 0 || threads > 64 {
        die("--threads must be 1..=64");
    }
    if bs == 0 || size < bs as u64 {
        die("--size must be >= --bs > 0");
    }
    let nblocks = size / bs as u64;
    let size = nblocks * bs as u64;
    let is_write = matches!(mode, Mode::SeqWrite | Mode::RandWrite);
    let is_rand = matches!(mode, Mode::RandWrite | Mode::RandRead);
    if is_rand && runtime <= 0.0 && max_ops == 0 {
        die("random workloads need --runtime SECS or --ops N");
    }
    std::fs::create_dir_all(&dir).unwrap_or_else(|e| die(&format!("mkdir {}: {e}", dir.display())));

    // ── 计时之前：准备数据 ──
    // 顺序写：整份文件内容；随机写：一个 256 MiB（或与文件等大）的数据池，逐次轮转取块。
    // 数据由**之后负责写它的那个线程**自己生成（见下面的工作线程）：这台机器有两个 NUMA 节点，
    // 内存页落在“第一次碰它的线程”所在的节点上；如果由别的线程代为生成，写的时候就可能是在
    // 跨节点拷贝，吞吐会凭空低三成，而且高低取决于生成花了多久 —— 这是负载生成器自己的
    // 假象，不是被测文件系统的差别（阶段一的第一轮数据里“文本比随机数慢”就是这么来的）。
    let prep = Stopwatch::start();
    let pool_len = match mode {
        Mode::SeqWrite => size as usize,
        Mode::RandWrite => (size as usize).min(256 << 20).max(bs),
        _ => 0,
    };
    let barrier = Arc::new(Barrier::new(threads + 1));
    let stop = Arc::new(AtomicBool::new(false));
    let evict = a.flag("evict");
    // 随机读之前，先通过同一个描述符把整个文件顺序读一遍（不计时），让页缓存全部就位：
    // 这样量到的是“全部命中页缓存”的随机读；不加则量到的是“每次都要问文件系统”的随机读。
    let prefault = a.flag("prefault");
    let no_trunc = a.flag("no-trunc");

    let mut handles = Vec::new();
    for t in 0..threads {
        let path = dir.join(format!("{prefix}.{t}"));
        let barrier = barrier.clone();
        let stop = stop.clone();
        let pattern = pattern.clone();
        handles.push(std::thread::spawn(move || -> ThreadOut {
            let mut out = ThreadOut { lat: Vec::new(), bytes: 0, ops: 0, loop_ns: 0, fsync_ns: 0, close_ns: 0, open_ns: 0, err: None };
            pin_to_current_node();
            // 本线程自己生成要写的数据（first-touch：内存页落在本线程所在的 NUMA 节点）。
            let pool: Option<Vec<u8>> =
                if is_write { Some(make_data(&pattern, seed.wrapping_mul(1000003).wrapping_add(t as u64), pool_len)) } else { None };
            // 随机写需要文件事先存在且有内容：没有就先顺序写满（不计时）。
            if matches!(mode, Mode::RandWrite) {
                let cur = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
                if cur < size {
                    let pool = pool.as_ref().unwrap();
                    match open_for(&path, Mode::SeqWrite, false, true) {
                        Ok(f) => {
                            let mut off = 0u64;
                            while off < size {
                                let n = ((size - off) as usize).min(pool.len()).min(4 << 20);
                                let src = (off as usize) % (pool.len() - n + 1);
                                if let Err(e) = f.write_all_at(&pool[src..src + n], off) {
                                    out.err = Some(format!("prefill: {e}"));
                                    break;
                                }
                                off += n as u64;
                            }
                            f.sync_all().ok();
                        }
                        Err(e) => out.err = Some(format!("prefill open {}: {e}", path.display())),
                    }
                }
            }
            let mut rng = Rng::new(seed ^ 0xA5A5_0000 ^ ((t as u64) << 32));
            let mut rbuf = Aligned::new(bs);
            let mut wbuf = if direct && pool.is_some() { Some(Aligned::new(bs)) } else { None };
            out.lat.reserve(if is_rand { 1 << 20 } else { nblocks as usize });
            barrier.wait();
            if out.err.is_some() {
                return out;
            }
            let t_open = Instant::now();
            let f = match open_for(&path, mode, direct, !no_trunc) {
                Ok(f) => f,
                Err(e) => {
                    out.err = Some(format!("open {}: {e}", path.display()));
                    return out;
                }
            };
            out.open_ns = t_open.elapsed().as_nanos() as u64;
            if evict && !is_write {
                fadvise(&f, libc::POSIX_FADV_DONTNEED);
            }
            if matches!(mode, Mode::SeqRead) {
                fadvise(&f, libc::POSIX_FADV_SEQUENTIAL);
            }
            if prefault && !is_write {
                let mut big = vec![0u8; 1 << 20];
                let mut off = 0u64;
                while off < size {
                    match f.read_at(&mut big, off) {
                        Ok(0) => break,
                        Ok(n) => off += n as u64,
                        Err(_) => break,
                    }
                }
            }
            if is_rand {
                fadvise(&f, libc::POSIX_FADV_RANDOM);
            }
            let t_loop = Instant::now();
            let mut i = 0u64;
            loop {
                if is_rand {
                    if stop.load(Ordering::Relaxed) || (max_ops > 0 && i >= max_ops) {
                        break;
                    }
                    // 每个线程按自己的计时循环起点计运行时长（预读不占用测量时间）。
                    if runtime > 0.0 && (i & 63) == 0 && t_loop.elapsed().as_secs_f64() >= runtime {
                        break;
                    }
                } else if i >= nblocks {
                    break;
                }
                let off = if is_rand { rng.below(nblocks) * bs as u64 } else { i * bs as u64 };
                let t0 = Instant::now();
                let r: io::Result<usize> = match mode {
                    Mode::SeqWrite | Mode::RandWrite => {
                        let pool = pool.as_ref().unwrap();
                        let src = if is_rand { ((i as usize).wrapping_mul(bs)) % (pool.len() - bs + 1) } else { off as usize };
                        let data = &pool[src..src + bs];
                        let data: &[u8] = match wbuf.as_mut() {
                            Some(w) => {
                                w.slice_mut().copy_from_slice(data);
                                w.slice()
                            }
                            None => data,
                        };
                        f.write_all_at(data, off).map(|_| bs)
                    }
                    Mode::SeqRead | Mode::RandRead => {
                        let buf = rbuf.slice_mut();
                        let mut done = 0usize;
                        let mut res = Ok(0usize);
                        while done < bs {
                            match f.read_at(&mut buf[done..], off + done as u64) {
                                Ok(0) => break,
                                Ok(n) => done += n,
                                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                                Err(e) => {
                                    res = Err(e);
                                    break;
                                }
                            }
                        }
                        res.map(|_| done)
                    }
                };
                match r {
                    Ok(n) => {
                        out.bytes += n as u64;
                        out.ops += 1;
                        if n == 0 && !is_write {
                            out.err = Some(format!("unexpected EOF at offset {off}"));
                            break;
                        }
                    }
                    Err(e) => {
                        out.err = Some(format!("io at {off}: {e}"));
                        break;
                    }
                }
                if let Fsync::Every(k) = fsync {
                    if is_write && (i + 1) % k == 0 {
                        if let Err(e) = f.sync_data() {
                            out.err = Some(format!("fdatasync: {e}"));
                            break;
                        }
                    }
                }
                out.lat.push(t0.elapsed().as_nanos() as u64);
                i += 1;
            }
            out.loop_ns = t_loop.elapsed().as_nanos() as u64;
            if is_write && fsync != Fsync::None {
                let t0 = Instant::now();
                if let Err(e) = f.sync_all() {
                    out.err.get_or_insert(format!("fsync: {e}"));
                }
                out.fsync_ns = t0.elapsed().as_nanos() as u64;
            }
            let t0 = Instant::now();
            // 显式 close 并检查返回值：FUSE 文件系统在 FLUSH 里报的错只能从这里拿到。
            let fd = std::os::fd::IntoRawFd::into_raw_fd(f);
            if unsafe { libc::close(fd) } != 0 {
                out.err.get_or_insert(format!("close: {}", io::Error::last_os_error()));
            }
            out.close_ns = t0.elapsed().as_nanos() as u64;
            out
        }));
    }

    barrier.wait();
    // 所有线程都已准备好数据、停在起跑线上：此刻才开始计“测量期间”的各项。
    let prep_secs = prep.secs();
    let load_before = loadavg();
    let cpu_before = self_cpu_secs();
    let start_ms = unix_ms();
    let wall = Stopwatch::start();
    let _ = &stop; // 各线程自行计时停止；stop 仅保留给将来的外部中止
    let outs: Vec<ThreadOut> = handles.into_iter().map(|h| h.join().unwrap()).collect();
    let wall_secs = wall.secs();
    let cpu_secs = self_cpu_secs() - cpu_before;

    let mut all: Vec<u64> = Vec::new();
    let (mut bytes, mut ops) = (0u64, 0u64);
    let (mut loop_max, mut fsync_max, mut close_max, mut open_max) = (0u64, 0u64, 0u64, 0u64);
    let mut errors: Vec<String> = Vec::new();
    for o in &outs {
        all.extend_from_slice(&o.lat);
        bytes += o.bytes;
        ops += o.ops;
        loop_max = loop_max.max(o.loop_ns);
        fsync_max = fsync_max.max(o.fsync_ns);
        close_max = close_max.max(o.close_ns);
        open_max = open_max.max(o.open_ns);
        if let Some(e) = &o.err {
            errors.push(e.clone());
        }
    }
    let lat = lat_stats(&mut all);
    let mib = bytes as f64 / (1 << 20) as f64;
    // 计入吞吐的时间：open + 读写循环 + fsync + close（各线程取最慢的那个）；不含预读（prefault）。
    let busy_secs = outs.iter().map(|o| o.open_ns + o.loop_ns + o.fsync_ns + o.close_ns).max().unwrap_or(0) as f64 / 1e9;

    // 校验模式：顺序读之后再读一遍并与期望内容的哈希比较（只在 --verify 且存在同种子的写入时有意义）。
    let mut verify = serde_json::Value::Null;
    if a.flag("verify") && matches!(mode, Mode::SeqRead) {
        let mut ok = true;
        for t in 0..threads {
            let expect = make_data(&pattern, seed.wrapping_mul(1000003).wrapping_add(t as u64), size as usize);
            let got = std::fs::read(dir.join(format!("{prefix}.{t}"))).unwrap_or_default();
            if blake3::hash(&expect) != blake3::hash(&got) {
                ok = false;
            }
        }
        verify = json!(ok);
    }

    let per_op = if a.flag("per-op") { json!(all.iter().map(|&x| x / 1000).collect::<Vec<u64>>()) } else { serde_json::Value::Null };
    let out = json!({
        "tool": "rwbench io",
        "rw": a.req("rw"),
        "dir": dir.to_string_lossy(),
        "bs": bs,
        "size_per_thread": size,
        "threads": threads,
        "pattern": pattern,
        "fsync": a.str_or("fsync", "end"),
        "direct": direct,
        "evict": evict,
        "prefault": prefault,
        "seed": seed,
        "runtime_req": runtime,
        "start_ms": start_ms,
        "prep_secs": prep_secs,
        "wall_secs": wall_secs,
        "open_secs": open_max as f64 / 1e9,
        "loop_secs": loop_max as f64 / 1e9,
        "fsync_secs": fsync_max as f64 / 1e9,
        "close_secs": close_max as f64 / 1e9,
        "bytes": bytes,
        "ops": ops,
        "busy_secs": busy_secs,
        // 吞吐按最慢线程的 open + 读写循环 + fsync + close 之和算（各线程同时起跑）。
        "mib_per_sec": if busy_secs > 0.0 { mib / busy_secs } else { 0.0 },
        // 只看读写循环（不含 fsync / close），用于区分“写进缓存”和“真正提交”的代价。
        "mib_per_sec_loop": if loop_max > 0 { mib / (loop_max as f64 / 1e9) } else { 0.0 },
        "iops": if busy_secs > 0.0 { ops as f64 / busy_secs } else { 0.0 },
        "lat": lat,
        "cpu_secs_self": cpu_secs,
        "loadavg_before": load_before,
        "loadavg_after": loadavg(),
        "errors": errors,
        "verify_ok": verify,
        "lat_us_samples": per_op,
    });
    println!("{}", out);
    if !a.flag("keep") && is_write && a.flag("verify") {
        // nothing: 写入的文件默认保留给后续的读测试，由编排脚本负责清理
    }
    if !out["errors"].as_array().unwrap().is_empty() {
        std::process::exit(1);
    }
}

/// `rwbench evict --dir D`：对目录树里的每个普通文件做 fsync + `POSIX_FADV_DONTNEED`，
/// 并用 `mincore` 报告驱逐前后驻留在页缓存里的比例。
///
/// 没有 root 权限就不能 `echo 3 > /proc/sys/vm/drop_caches`；但对**自己拥有的文件**，
/// `posix_fadvise(DONTNEED)` 可以把干净页逐出页缓存，这是无特权条件下制造“冷缓存”的办法。
/// （tmpfs 上的文件驱逐不了 —— 页缓存就是它的存储本身 —— 所以冷读只对磁盘后端有意义。）
pub fn evict_main(argv: &[String]) {
    let a = Args::parse(argv, &["quiet"]);
    let dir = PathBuf::from(a.req("dir"));
    let mut files = Vec::new();
    walk_files(&dir, &mut files);
    let (mut total_pages, mut before, mut after) = (0u64, 0u64, 0u64);
    for p in &files {
        let Ok(f) = File::open(p) else { continue };
        let len = f.metadata().map(|m| m.len()).unwrap_or(0);
        if len == 0 {
            continue;
        }
        let (r0, n) = resident_pages(&f, len);
        let _ = f.sync_all();
        fadvise(&f, libc::POSIX_FADV_DONTNEED);
        let (r1, _) = resident_pages(&f, len);
        total_pages += n;
        before += r0;
        after += r1;
    }
    println!(
        "{}",
        json!({
            "tool": "rwbench evict", "dir": dir.to_string_lossy(), "files": files.len(),
            "pages": total_pages, "resident_before": before, "resident_after": after,
            "resident_frac_before": if total_pages > 0 { before as f64 / total_pages as f64 } else { 0.0 },
            "resident_frac_after": if total_pages > 0 { after as f64 / total_pages as f64 } else { 0.0 },
        })
    );
}

fn walk_files(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let Ok(ft) = e.file_type() else { continue };
        if ft.is_dir() {
            walk_files(&e.path(), out);
        } else if ft.is_file() {
            out.push(e.path());
        }
    }
}

/// 用 mmap + mincore 统计一个文件有多少页驻留在页缓存里。返回 (驻留页数, 总页数)。
fn resident_pages(f: &File, len: u64) -> (u64, u64) {
    let pages = len.div_ceil(4096);
    let mut resident = 0u64;
    // 分段映射，避免一次映射特别大的文件。
    const SEG: u64 = 1 << 30;
    let mut off = 0u64;
    while off < len {
        let seg = (len - off).min(SEG);
        let p = unsafe {
            libc::mmap(std::ptr::null_mut(), seg as usize, libc::PROT_NONE, libc::MAP_SHARED, f.as_raw_fd(), off as libc::off_t)
        };
        if p == libc::MAP_FAILED {
            return (0, pages);
        }
        let n = seg.div_ceil(4096) as usize;
        let mut vec = vec![0u8; n];
        if unsafe { libc::mincore(p, seg as usize, vec.as_mut_ptr()) } == 0 {
            resident += vec.iter().filter(|&&b| b & 1 != 0).count() as u64;
        }
        unsafe { libc::munmap(p, seg as usize) };
        off += seg;
    }
    (resident, pages)
}

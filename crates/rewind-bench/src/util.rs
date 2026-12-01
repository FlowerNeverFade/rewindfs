//! 公共小工具：命令行解析、伪随机数、延迟统计、系统信息。
//!
//! 评测工具刻意不引入 clap / rand 之类的依赖：一是服务器只能走镜像下载，依赖越少越稳；
//! 二是伪随机数发生器写在自己手里，才能保证“同一个种子在任何机器上生成同一串操作”，
//! 差分测试发现的问题才能被别人原样复现。

use std::collections::{HashMap, HashSet};
use std::ffi::CString;
use std::os::unix::ffi::OsStrExt;
use std::path::Path;
use std::time::Instant;

// ───────────────────────────── 命令行 ─────────────────────────────

/// 极简的命令行解析：`--key value`、`--flag`、位置参数。
#[derive(Debug, Default)]
pub struct Args {
    pub map: HashMap<String, String>,
    pub flags: HashSet<String>,
    pub pos: Vec<String>,
}

impl Args {
    /// `bool_flags` 列出不带值的开关；其余 `--key` 一律带一个值。
    pub fn parse(argv: &[String], bool_flags: &[&str]) -> Args {
        let mut a = Args::default();
        let mut i = 0;
        while i < argv.len() {
            let s = &argv[i];
            if let Some(k) = s.strip_prefix("--") {
                if let Some((k, v)) = k.split_once('=') {
                    a.map.insert(k.to_string(), v.to_string());
                } else if bool_flags.contains(&k) {
                    a.flags.insert(k.to_string());
                } else if i + 1 < argv.len() {
                    a.map.insert(k.to_string(), argv[i + 1].clone());
                    i += 1;
                } else {
                    die(&format!("option --{k} needs a value"));
                }
            } else {
                a.pos.push(s.clone());
            }
            i += 1;
        }
        a
    }
    pub fn flag(&self, k: &str) -> bool {
        self.flags.contains(k)
    }
    pub fn str(&self, k: &str) -> Option<&str> {
        self.map.get(k).map(|s| s.as_str())
    }
    pub fn str_or(&self, k: &str, d: &str) -> String {
        self.str(k).unwrap_or(d).to_string()
    }
    pub fn req(&self, k: &str) -> String {
        match self.str(k) {
            Some(v) => v.to_string(),
            None => die(&format!("missing required option --{k}")),
        }
    }
    pub fn u64_or(&self, k: &str, d: u64) -> u64 {
        match self.str(k) {
            Some(v) => parse_size(v).unwrap_or_else(|| die(&format!("bad number for --{k}: {v}"))),
            None => d,
        }
    }
    pub fn f64_or(&self, k: &str, d: f64) -> f64 {
        match self.str(k) {
            Some(v) => v.parse().unwrap_or_else(|_| die(&format!("bad number for --{k}: {v}"))),
            None => d,
        }
    }
}

pub fn die(msg: &str) -> ! {
    eprintln!("rwbench: {msg}");
    std::process::exit(2)
}

/// 解析 `4k` / `1M` / `2G` / `123` 这样的大小（二进制单位）。
pub fn parse_size(s: &str) -> Option<u64> {
    let s = s.trim();
    let (num, mul) = match s.chars().last()? {
        'k' | 'K' => (&s[..s.len() - 1], 1u64 << 10),
        'm' | 'M' => (&s[..s.len() - 1], 1u64 << 20),
        'g' | 'G' => (&s[..s.len() - 1], 1u64 << 30),
        _ => (s, 1),
    };
    if let Ok(v) = num.parse::<u64>() {
        return Some(v * mul);
    }
    num.parse::<f64>().ok().map(|f| (f * mul as f64) as u64)
}

// ───────────────────────────── 伪随机数 ─────────────────────────────

/// xoshiro256++：快、统计性质好、状态只有 32 字节。种子经 SplitMix64 扩展。
#[derive(Clone)]
pub struct Rng {
    s: [u64; 4],
}

fn splitmix64(state: &mut u64) -> u64 {
    *state = state.wrapping_add(0x9E37_79B9_7F4A_7C15);
    let mut z = *state;
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    z ^ (z >> 31)
}

impl Rng {
    pub fn new(seed: u64) -> Rng {
        let mut sm = seed;
        Rng { s: [splitmix64(&mut sm), splitmix64(&mut sm), splitmix64(&mut sm), splitmix64(&mut sm)] }
    }
    #[inline]
    pub fn next_u64(&mut self) -> u64 {
        let r = self.s[0].wrapping_add(self.s[3]).rotate_left(23).wrapping_add(self.s[0]);
        let t = self.s[1] << 17;
        self.s[2] ^= self.s[0];
        self.s[3] ^= self.s[1];
        self.s[1] ^= self.s[2];
        self.s[0] ^= self.s[3];
        self.s[2] ^= t;
        self.s[3] = self.s[3].rotate_left(45);
        r
    }
    /// `[0, n)` 上的均匀整数（n > 0）。用 128 位乘法取高位，避免取模偏差。
    #[inline]
    pub fn below(&mut self, n: u64) -> u64 {
        debug_assert!(n > 0);
        ((self.next_u64() as u128 * n as u128) >> 64) as u64
    }
    /// `[lo, hi]` 闭区间。
    pub fn range(&mut self, lo: u64, hi: u64) -> u64 {
        lo + self.below(hi - lo + 1)
    }
    pub fn f64(&mut self) -> f64 {
        (self.next_u64() >> 11) as f64 / (1u64 << 53) as f64
    }
    pub fn chance(&mut self, p: f64) -> bool {
        self.f64() < p
    }
    pub fn pick<'a, T>(&mut self, v: &'a [T]) -> &'a T {
        &v[self.below(v.len() as u64) as usize]
    }
    /// 填充不可压缩的随机字节。
    pub fn fill(&mut self, buf: &mut [u8]) {
        let mut chunks = buf.chunks_exact_mut(8);
        for c in &mut chunks {
            c.copy_from_slice(&self.next_u64().to_le_bytes());
        }
        let rem = chunks.into_remainder();
        if !rem.is_empty() {
            let b = self.next_u64().to_le_bytes();
            rem.copy_from_slice(&b[..rem.len()]);
        }
    }
    pub fn bytes(&mut self, n: usize) -> Vec<u8> {
        let mut v = vec![0u8; n];
        self.fill(&mut v);
        v
    }
}

const WORDS: &[&str] = &[
    "the", "of", "and", "to", "in", "is", "that", "for", "it", "as", "with", "was", "on", "be", "by", "this",
    "file", "system", "kernel", "process", "version", "block", "inode", "journal", "commit", "restore",
    "snapshot", "rewind", "buffer", "cache", "thread", "lock", "page", "write", "read", "open", "close",
    "let", "mut", "fn", "pub", "struct", "impl", "match", "return", "if", "else", "while", "loop", "use",
    "error", "result", "option", "vector", "string", "index", "offset", "length", "chunk", "hash", "table",
    "request", "reply", "mount", "daemon", "user", "space", "device", "directory", "entry", "link", "time",
    "0", "1", "2", "42", "64", "256", "4096", "0x1f", "true", "false", "none", "some", "ok", "err",
];

/// 生成“像源码 / 文档”的可压缩文本：词表上的偏斜分布 + 换行与缩进。
/// 香农熵约 4.3 bit/byte，LZ4 大约能压到一半；任意两段之间几乎不会整块重复（不会被去重）。
pub fn fill_text(rng: &mut Rng, buf: &mut [u8]) {
    let mut pos = 0;
    let mut col = 0;
    while pos < buf.len() {
        // 偏斜分布：两次取随机数取较小者，常用词出现得更多。
        let a = rng.below(WORDS.len() as u64);
        let b = rng.below(WORDS.len() as u64);
        let w = WORDS[a.min(b) as usize].as_bytes();
        let n = w.len().min(buf.len() - pos);
        buf[pos..pos + n].copy_from_slice(&w[..n]);
        pos += n;
        col += n;
        if pos >= buf.len() {
            break;
        }
        if col > 60 + (rng.below(30) as usize) {
            buf[pos] = b'\n';
            pos += 1;
            col = 0;
            let indent = (rng.below(4) * 4) as usize;
            let n = indent.min(buf.len() - pos);
            buf[pos..pos + n].fill(b' ');
            pos += n;
            col += n;
        } else {
            buf[pos] = b" _.;(,"[(rng.below(12).min(5)) as usize];
            pos += 1;
            col += 1;
        }
    }
}

/// 按名字生成一段数据：`random`（不可压缩）/ `text`（可压缩）/ `zero`。
pub fn make_data(pattern: &str, seed: u64, len: usize) -> Vec<u8> {
    let mut v = vec![0u8; len];
    let mut rng = Rng::new(seed);
    match pattern {
        "random" => rng.fill(&mut v),
        "text" => fill_text(&mut rng, &mut v),
        "zero" => {}
        other => die(&format!("unknown data pattern: {other}")),
    }
    v
}

// ───────────────────────────── 延迟统计 ─────────────────────────────

#[derive(Debug, Clone, Copy, Default, serde::Serialize)]
pub struct Lat {
    pub n: u64,
    pub mean_us: f64,
    pub p50_us: f64,
    pub p90_us: f64,
    pub p99_us: f64,
    pub p999_us: f64,
    pub max_us: f64,
}

/// 由逐次延迟（纳秒）计算分位数。会对输入排序。
pub fn lat_stats(ns: &mut [u64]) -> Lat {
    if ns.is_empty() {
        return Lat::default();
    }
    ns.sort_unstable();
    let n = ns.len();
    let q = |p: f64| -> f64 {
        let idx = ((n as f64 - 1.0) * p).round() as usize;
        ns[idx.min(n - 1)] as f64 / 1000.0
    };
    let sum: u128 = ns.iter().map(|&x| x as u128).sum();
    Lat {
        n: n as u64,
        mean_us: sum as f64 / n as f64 / 1000.0,
        p50_us: q(0.50),
        p90_us: q(0.90),
        p99_us: q(0.99),
        p999_us: q(0.999),
        max_us: ns[n - 1] as f64 / 1000.0,
    }
}

// ───────────────────────────── 系统 ─────────────────────────────

pub fn errno() -> i32 {
    std::io::Error::last_os_error().raw_os_error().unwrap_or(libc::EIO)
}

pub fn cpath(p: &Path) -> CString {
    CString::new(p.as_os_str().as_bytes()).unwrap_or_else(|_| die("path contains NUL"))
}

pub fn loadavg() -> [f64; 3] {
    let mut out = [0.0; 3];
    if let Ok(s) = std::fs::read_to_string("/proc/loadavg") {
        for (i, tok) in s.split_whitespace().take(3).enumerate() {
            out[i] = tok.parse().unwrap_or(0.0);
        }
    }
    out
}

pub fn unix_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// 自身进程（含已回收的子线程）累计的用户态 + 内核态 CPU 秒数。
pub fn self_cpu_secs() -> f64 {
    let mut ru: libc::rusage = unsafe { std::mem::zeroed() };
    unsafe { libc::getrusage(libc::RUSAGE_SELF, &mut ru) };
    let tv = |t: libc::timeval| t.tv_sec as f64 + t.tv_usec as f64 / 1e6;
    tv(ru.ru_utime) + tv(ru.ru_stime)
}

/// 把本进程可打开的文件描述符数提到硬上限（默认软上限只有 1024；透传文件系统
/// 为每个被内核引用的 inode 持有一个 O_PATH 描述符，几万个文件就会用完）。
pub fn raise_nofile() -> u64 {
    let mut rl = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
    unsafe {
        if libc::getrlimit(libc::RLIMIT_NOFILE, &mut rl) != 0 {
            return 0;
        }
        if rl.rlim_cur < rl.rlim_max {
            rl.rlim_cur = rl.rlim_max;
            libc::setrlimit(libc::RLIMIT_NOFILE, &rl);
            libc::getrlimit(libc::RLIMIT_NOFILE, &mut rl);
        }
    }
    rl.rlim_cur as u64
}

/// 让本进程的内存退出内核的“自动 NUMA 平衡”（AutoNUMA）扫描，分配策略仍是“就近分配”。
///
/// AutoNUMA 会周期性地把进程的页表项改成不可访问，借由随后的缺页来统计访问位置；
/// 一个进程活过约 1 秒之后就开始被扫描。负载生成器手里攥着几个 GiB 的待写数据，
/// 被扫到之后，计时循环里每碰一页就多一次缺页 —— 于是“准备数据花得久的配置”
/// （比如生成文本比生成随机数慢）会凭空测出更低的吞吐。给进程设一个显式的内存策略
/// （`MPOL_LOCAL`，不带 `MPOL_F_NUMA_BALANCING`）即可让内核跳过它；无需特权。
pub fn opt_out_of_numa_balancing() -> bool {
    const MPOL_LOCAL: libc::c_long = 4;
    unsafe { libc::syscall(libc::SYS_set_mempolicy, MPOL_LOCAL, 0 as libc::c_long, 0 as libc::c_long) == 0 }
}

/// 把当前线程限制在它此刻所在的 NUMA 节点的那些 CPU 上（节点内仍可自由调度）。
///
/// 负载线程先在本节点上生成数据（first-touch），随后读写；如果中途被调度器挪到另一个节点，
/// 每次系统调用都变成跨节点拷贝，吞吐会无规律地掉一截。限制在节点内可以去掉这个噪声源。
/// 返回节点号；拿不到拓扑信息时什么也不做，返回 -1。
pub fn pin_to_current_node() -> i32 {
    let cpu = unsafe { libc::sched_getcpu() };
    if cpu < 0 {
        return -1;
    }
    let Ok(rd) = std::fs::read_dir("/sys/devices/system/node") else { return -1 };
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        let Some(node) = name.strip_prefix("node").and_then(|n| n.parse::<i32>().ok()) else { continue };
        let Ok(list) = std::fs::read_to_string(e.path().join("cpulist")) else { continue };
        let mut cpus = Vec::new();
        for part in list.trim().split(',') {
            match part.split_once('-') {
                Some((a, b)) => {
                    if let (Ok(a), Ok(b)) = (a.parse::<usize>(), b.parse::<usize>()) {
                        cpus.extend(a..=b);
                    }
                }
                None => {
                    if let Ok(c) = part.parse::<usize>() {
                        cpus.push(c);
                    }
                }
            }
        }
        if cpus.contains(&(cpu as usize)) {
            unsafe {
                let mut set: libc::cpu_set_t = std::mem::zeroed();
                for c in cpus {
                    if c < libc::CPU_SETSIZE as usize {
                        libc::CPU_SET(c, &mut set);
                    }
                }
                libc::sched_setaffinity(0, std::mem::size_of::<libc::cpu_set_t>(), &set);
            }
            return node;
        }
    }
    -1
}

pub struct Stopwatch(Instant);
impl Stopwatch {
    pub fn start() -> Stopwatch {
        Stopwatch(Instant::now())
    }
    pub fn secs(&self) -> f64 {
        self.0.elapsed().as_secs_f64()
    }
    pub fn ns(&self) -> u64 {
        self.0.elapsed().as_nanos() as u64
    }
}

pub fn errno_name(e: i32) -> String {
    let s = match e {
        0 => "OK",
        libc::EPERM => "EPERM",
        libc::ENOENT => "ENOENT",
        libc::EIO => "EIO",
        libc::EBADF => "EBADF",
        libc::EACCES => "EACCES",
        libc::EBUSY => "EBUSY",
        libc::EEXIST => "EEXIST",
        libc::EXDEV => "EXDEV",
        libc::ENODEV => "ENODEV",
        libc::ENOTDIR => "ENOTDIR",
        libc::EISDIR => "EISDIR",
        libc::EINVAL => "EINVAL",
        libc::EFBIG => "EFBIG",
        libc::ENOSPC => "ENOSPC",
        libc::EROFS => "EROFS",
        libc::EMLINK => "EMLINK",
        libc::ERANGE => "ERANGE",
        libc::ENAMETOOLONG => "ENAMETOOLONG",
        libc::ENOSYS => "ENOSYS",
        libc::ENOTEMPTY => "ENOTEMPTY",
        libc::ELOOP => "ELOOP",
        libc::ENODATA => "ENODATA",
        libc::EOPNOTSUPP => "EOPNOTSUPP",
        libc::ESTALE => "ESTALE",
        libc::ENOTCONN => "ENOTCONN",
        libc::ETXTBSY => "ETXTBSY",
        libc::EOVERFLOW => "EOVERFLOW",
        _ => return format!("E{e}"),
    };
    s.to_string()
}

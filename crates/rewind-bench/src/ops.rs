//! 文件系统操作的模型：随机生成器 + 执行器。差分测试与“按进程撤销”测试共用。
//!
//! - [`Op`] 是一条**与根目录无关**的操作（路径都是相对路径），可以原样作用到任意两棵树上；
//!   它能序列化成一行 JSON，于是一次失败的测试可以把操作序列存下来、原样重放。
//! - [`exec`] 用最直接的系统调用执行一条操作，返回 `(返回值或 -errno, 附加观测)`。
//!   “附加观测”是这条操作里**读到的东西**（读回数据的哈希、fstat 的结果……），
//!   两棵树上的返回值与附加观测都必须一致。
//! - [`Gen`] 维护一个很小的命名空间模型，据此生成“大多数合法、少数故意非法”的操作，
//!   既能把状态推得足够深，又能覆盖各种出错路径（ENOENT / EEXIST / ENOTEMPTY / EISDIR …）。

use crate::util::*;
use serde::{Deserialize, Serialize};
use std::ffi::CString;
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum Op {
    /// open(O_CREAT|O_EXCL|O_WRONLY, mode) + close
    Create { path: String, mode: u32 },
    /// 打开并写一段数据再关闭。`how`: plain（O_WRONLY，文件必须存在）/ append（O_APPEND）/
    /// trunc（O_CREAT|O_TRUNC，整体替换）
    Write { path: String, how: String, off: u64, len: u64, seed: u64, pat: String },
    /// 一次打开里做多次 pwrite，关闭之前先通过同一个描述符把整个文件读回来（read-your-writes）
    MultiWrite { path: String, parts: Vec<(u64, u64, u64)>, pat: String, fsync: bool },
    Truncate { path: String, size: u64 },
    Mkdir { path: String, mode: u32 },
    Rmdir { path: String },
    Unlink { path: String },
    Rename { from: String, to: String, flags: u32 },
    Link { from: String, to: String },
    Symlink { target: String, path: String },
    Chmod { path: String, mode: u32 },
    Utimens { path: String, atime_ns: i64, mtime_ns: i64 },
    Read { path: String, off: u64, len: u64 },
    Readlink { path: String },
    /// 打开 → 写 → 趁文件还开着把它删掉 → fstat / 读回 / ftruncate → 关闭。
    /// POSIX 要求已打开的文件在被 unlink 之后仍然可用，直到最后一个描述符关闭。
    OpenUnlink { path: String, len: u64, seed: u64 },
    /// 通过共享可写的 mmap 写入（链接器、数据库常用的写法）
    MmapWrite { path: String, off: u64, len: u64, seed: u64 },
    /// fallocate(mode=0)：预分配并可能扩展文件长度
    Fallocate { path: String, off: u64, len: u64 },
}

impl Op {
    pub fn kind(&self) -> &'static str {
        match self {
            Op::Create { .. } => "create",
            Op::Write { how, .. } => match how.as_str() {
                "append" => "append",
                "trunc" => "overwrite",
                _ => "write",
            },
            Op::MultiWrite { .. } => "multiwrite",
            Op::Truncate { .. } => "truncate",
            Op::Mkdir { .. } => "mkdir",
            Op::Rmdir { .. } => "rmdir",
            Op::Unlink { .. } => "unlink",
            Op::Rename { .. } => "rename",
            Op::Link { .. } => "link",
            Op::Symlink { .. } => "symlink",
            Op::Chmod { .. } => "chmod",
            Op::Utimens { .. } => "utimens",
            Op::Read { .. } => "read",
            Op::Readlink { .. } => "readlink",
            Op::OpenUnlink { .. } => "open_unlink",
            Op::MmapWrite { .. } => "mmap_write",
            Op::Fallocate { .. } => "fallocate",
        }
    }
    /// 这条操作涉及的全部路径。
    pub fn paths(&self) -> Vec<&str> {
        match self {
            Op::Rename { from, to, .. } | Op::Link { from, to } => vec![from.as_str(), to.as_str()],
            Op::Create { path, .. }
            | Op::Write { path, .. }
            | Op::MultiWrite { path, .. }
            | Op::Truncate { path, .. }
            | Op::Mkdir { path, .. }
            | Op::Rmdir { path }
            | Op::Unlink { path }
            | Op::Symlink { path, .. }
            | Op::Chmod { path, .. }
            | Op::Utimens { path, .. }
            | Op::Read { path, .. }
            | Op::Readlink { path }
            | Op::OpenUnlink { path, .. }
            | Op::MmapWrite { path, .. }
            | Op::Fallocate { path, .. } => vec![path.as_str()],
        }
    }
    /// 是否会改变文件系统状态（成功时）。只读操作不会产生新的 seq。
    pub fn mutates(&self) -> bool {
        !matches!(self, Op::Read { .. } | Op::Readlink { .. })
    }
    /// 是否会改变命名空间（成功时需要刷新生成器的模型）。
    pub fn changes_namespace(&self) -> bool {
        matches!(
            self,
            Op::Create { .. }
                | Op::Mkdir { .. }
                | Op::Rmdir { .. }
                | Op::Unlink { .. }
                | Op::Rename { .. }
                | Op::Link { .. }
                | Op::Symlink { .. }
                | Op::OpenUnlink { .. }
        ) || matches!(self, Op::Write { how, .. } if how == "trunc")
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct OpRes {
    /// ≥ 0：成功（含义因操作而异）；< 0：`-errno`
    pub ret: i64,
    /// 出错的步骤，或成功时读到的观测值
    pub extra: String,
}

impl OpRes {
    fn ok(extra: impl Into<String>) -> OpRes {
        OpRes { ret: 0, extra: extra.into() }
    }
    fn err(step: &str) -> OpRes {
        OpRes { ret: -(errno() as i64), extra: step.to_string() }
    }
    pub fn show(&self) -> String {
        if self.ret < 0 {
            format!("{}@{}", errno_name(-self.ret as i32), self.extra)
        } else {
            format!("ok({}) {}", self.ret, self.extra)
        }
    }
}

#[derive(Clone, Copy, Debug, Default)]
pub struct ExecOpts {
    /// 每次写入在 close 之前先 fsync。
    pub fsync_writes: bool,
}

fn c(root: &Path, rel: &str) -> CString {
    let p: PathBuf = if rel.is_empty() { root.to_path_buf() } else { root.join(rel) };
    CString::new(p.as_os_str().as_bytes()).unwrap_or_else(|_| CString::new("/nonexistent/nul").unwrap())
}

fn hash16(data: &[u8]) -> String {
    blake3::hash(data).to_hex()[..16].to_string()
}

fn pwrite_all(fd: i32, data: &[u8], off: u64) -> bool {
    let mut done = 0usize;
    while done < data.len() {
        let n = unsafe {
            libc::pwrite(fd, data[done..].as_ptr() as *const libc::c_void, data.len() - done, (off + done as u64) as libc::off_t)
        };
        if n < 0 {
            if errno() == libc::EINTR {
                continue;
            }
            return false;
        }
        done += n as usize;
    }
    true
}

fn write_all(fd: i32, data: &[u8]) -> bool {
    let mut done = 0usize;
    while done < data.len() {
        let n = unsafe { libc::write(fd, data[done..].as_ptr() as *const libc::c_void, data.len() - done) };
        if n < 0 {
            if errno() == libc::EINTR {
                continue;
            }
            return false;
        }
        done += n as usize;
    }
    true
}

/// 从 `off` 起最多读 `len` 字节（读到 EOF 为止）。
fn pread_upto(fd: i32, off: u64, len: usize) -> Option<Vec<u8>> {
    let mut buf = vec![0u8; len];
    let mut done = 0usize;
    while done < len {
        let n = unsafe {
            libc::pread(fd, buf[done..].as_mut_ptr() as *mut libc::c_void, len - done, (off + done as u64) as libc::off_t)
        };
        if n < 0 {
            if errno() == libc::EINTR {
                continue;
            }
            return None;
        }
        if n == 0 {
            break;
        }
        done += n as usize;
    }
    buf.truncate(done);
    Some(buf)
}

fn fstat(fd: i32) -> Option<libc::stat> {
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(fd, &mut st) } < 0 {
        None
    } else {
        Some(st)
    }
}

/// close 并把 FLUSH 报的错带回来。
fn close_checked(fd: i32, on_ok: OpRes) -> OpRes {
    if unsafe { libc::close(fd) } < 0 {
        OpRes::err("close")
    } else {
        on_ok
    }
}

pub fn exec(root: &Path, op: &Op, o: &ExecOpts) -> OpRes {
    unsafe {
        match op {
            Op::Create { path, mode } => {
                let fd = libc::open(c(root, path).as_ptr(), libc::O_CREAT | libc::O_EXCL | libc::O_WRONLY | libc::O_CLOEXEC, *mode as libc::c_uint);
                if fd < 0 {
                    return OpRes::err("open");
                }
                close_checked(fd, OpRes::ok(""))
            }
            Op::Write { path, how, off, len, seed, pat } => {
                let flags = match how.as_str() {
                    "append" => libc::O_WRONLY | libc::O_APPEND,
                    "trunc" => libc::O_WRONLY | libc::O_CREAT | libc::O_TRUNC,
                    _ => libc::O_WRONLY,
                };
                let fd = libc::open(c(root, path).as_ptr(), flags | libc::O_CLOEXEC, 0o644 as libc::c_uint);
                if fd < 0 {
                    return OpRes::err("open");
                }
                let data = make_data(pat, *seed, *len as usize);
                let ok = if how == "plain" { pwrite_all(fd, &data, *off) } else { write_all(fd, &data) };
                if !ok {
                    let r = OpRes::err("write");
                    libc::close(fd);
                    return r;
                }
                if o.fsync_writes && libc::fsync(fd) < 0 {
                    let r = OpRes::err("fsync");
                    libc::close(fd);
                    return r;
                }
                let size = fstat(fd).map(|s| s.st_size).unwrap_or(-1);
                close_checked(fd, OpRes::ok(format!("size={size}")))
            }
            Op::MultiWrite { path, parts, pat, fsync } => {
                let fd = libc::open(c(root, path).as_ptr(), libc::O_RDWR | libc::O_CLOEXEC);
                if fd < 0 {
                    return OpRes::err("open");
                }
                for (off, len, seed) in parts {
                    let data = make_data(pat, *seed, *len as usize);
                    if !pwrite_all(fd, &data, *off) {
                        let r = OpRes::err("write");
                        libc::close(fd);
                        return r;
                    }
                }
                if (*fsync || o.fsync_writes) && libc::fsync(fd) < 0 {
                    let r = OpRes::err("fsync");
                    libc::close(fd);
                    return r;
                }
                // 关闭之前，通过同一个描述符读回整个文件：必须看到刚写进去的内容。
                let size = fstat(fd).map(|s| s.st_size).unwrap_or(0).max(0) as usize;
                let back = match pread_upto(fd, 0, size) {
                    Some(b) => b,
                    None => {
                        let r = OpRes::err("readback");
                        libc::close(fd);
                        return r;
                    }
                };
                close_checked(fd, OpRes::ok(format!("size={size} readback={}", hash16(&back))))
            }
            Op::Truncate { path, size } => {
                if libc::truncate(c(root, path).as_ptr(), *size as libc::off_t) < 0 {
                    return OpRes::err("truncate");
                }
                OpRes::ok("")
            }
            Op::Mkdir { path, mode } => {
                if libc::mkdir(c(root, path).as_ptr(), *mode as libc::mode_t) < 0 {
                    return OpRes::err("mkdir");
                }
                OpRes::ok("")
            }
            Op::Rmdir { path } => {
                if libc::rmdir(c(root, path).as_ptr()) < 0 {
                    return OpRes::err("rmdir");
                }
                OpRes::ok("")
            }
            Op::Unlink { path } => {
                if libc::unlink(c(root, path).as_ptr()) < 0 {
                    return OpRes::err("unlink");
                }
                OpRes::ok("")
            }
            Op::Rename { from, to, flags } => {
                let r = if *flags == 0 {
                    libc::rename(c(root, from).as_ptr(), c(root, to).as_ptr())
                } else {
                    libc::renameat2(libc::AT_FDCWD, c(root, from).as_ptr(), libc::AT_FDCWD, c(root, to).as_ptr(), *flags)
                };
                if r < 0 {
                    return OpRes::err("rename");
                }
                OpRes::ok("")
            }
            Op::Link { from, to } => {
                if libc::link(c(root, from).as_ptr(), c(root, to).as_ptr()) < 0 {
                    return OpRes::err("link");
                }
                OpRes::ok("")
            }
            Op::Symlink { target, path } => {
                let t = CString::new(target.as_bytes()).unwrap();
                if libc::symlink(t.as_ptr(), c(root, path).as_ptr()) < 0 {
                    return OpRes::err("symlink");
                }
                OpRes::ok("")
            }
            Op::Chmod { path, mode } => {
                if libc::chmod(c(root, path).as_ptr(), *mode as libc::mode_t) < 0 {
                    return OpRes::err("chmod");
                }
                OpRes::ok("")
            }
            Op::Utimens { path, atime_ns, mtime_ns } => {
                let ts = |ns: i64| libc::timespec { tv_sec: ns.div_euclid(1_000_000_000) as libc::time_t, tv_nsec: ns.rem_euclid(1_000_000_000) as _ };
                let times = [ts(*atime_ns), ts(*mtime_ns)];
                let p = c(root, path);
                if libc::utimensat(libc::AT_FDCWD, p.as_ptr(), times.as_ptr(), libc::AT_SYMLINK_NOFOLLOW) < 0 {
                    return OpRes::err("utimensat");
                }
                // 读回 mtime：显式设置的时间戳必须按纳秒精度原样保存。
                let mut st: libc::stat = std::mem::zeroed();
                if libc::lstat(p.as_ptr(), &mut st) < 0 {
                    return OpRes::err("lstat");
                }
                OpRes::ok(format!("mtime={}.{:09}", st.st_mtime, st.st_mtime_nsec))
            }
            Op::Read { path, off, len } => {
                let fd = libc::open(c(root, path).as_ptr(), libc::O_RDONLY | libc::O_CLOEXEC);
                if fd < 0 {
                    return OpRes::err("open");
                }
                let r = match pread_upto(fd, *off, *len as usize) {
                    Some(b) => OpRes { ret: b.len() as i64, extra: hash16(&b) },
                    None => OpRes::err("read"),
                };
                libc::close(fd);
                r
            }
            Op::Readlink { path } => {
                let mut buf = vec![0u8; 4097];
                let n = libc::readlink(c(root, path).as_ptr(), buf.as_mut_ptr() as *mut libc::c_char, buf.len());
                if n < 0 {
                    return OpRes::err("readlink");
                }
                OpRes { ret: n as i64, extra: String::from_utf8_lossy(&buf[..n as usize]).into_owned() }
            }
            Op::OpenUnlink { path, len, seed } => {
                let p = c(root, path);
                let fd = libc::open(p.as_ptr(), libc::O_RDWR | libc::O_CREAT | libc::O_CLOEXEC, 0o644 as libc::c_uint);
                if fd < 0 {
                    return OpRes::err("open");
                }
                let data = make_data("text", *seed, *len as usize);
                if !pwrite_all(fd, &data, 0) {
                    let r = OpRes::err("write");
                    libc::close(fd);
                    return r;
                }
                if libc::unlink(p.as_ptr()) < 0 {
                    let r = OpRes::err("unlink");
                    libc::close(fd);
                    return r;
                }
                let Some(st) = fstat(fd) else {
                    let r = OpRes::err("fstat-after-unlink");
                    libc::close(fd);
                    return r;
                };
                // 文件已经没有名字了，但描述符还开着：继续写、读、截断都必须照常工作。
                let tail = make_data("random", seed ^ 0x55, 1000);
                if !pwrite_all(fd, &tail, *len) {
                    let r = OpRes::err("write-after-unlink");
                    libc::close(fd);
                    return r;
                }
                let back = match pread_upto(fd, 0, *len as usize + 1000) {
                    Some(b) => b,
                    None => {
                        let r = OpRes::err("read-after-unlink");
                        libc::close(fd);
                        return r;
                    }
                };
                if libc::ftruncate(fd, (*len / 2) as libc::off_t) < 0 {
                    let r = OpRes::err("ftruncate-after-unlink");
                    libc::close(fd);
                    return r;
                }
                let size2 = fstat(fd).map(|s| s.st_size).unwrap_or(-1);
                close_checked(
                    fd,
                    OpRes::ok(format!("nlink={} size={} readback={} size2={size2}", st.st_nlink, st.st_size, hash16(&back))),
                )
            }
            Op::MmapWrite { path, off, len, seed } => {
                let fd = libc::open(c(root, path).as_ptr(), libc::O_RDWR | libc::O_CLOEXEC);
                if fd < 0 {
                    return OpRes::err("open");
                }
                let Some(st) = fstat(fd) else {
                    let r = OpRes::err("fstat");
                    libc::close(fd);
                    return r;
                };
                let end = off + len;
                if (st.st_size as u64) < end && libc::ftruncate(fd, end as libc::off_t) < 0 {
                    let r = OpRes::err("ftruncate");
                    libc::close(fd);
                    return r;
                }
                let map_off = off / 4096 * 4096;
                let map_len = (end - map_off) as usize;
                let p = libc::mmap(std::ptr::null_mut(), map_len, libc::PROT_READ | libc::PROT_WRITE, libc::MAP_SHARED, fd, map_off as libc::off_t);
                if p == libc::MAP_FAILED {
                    let r = OpRes::err("mmap");
                    libc::close(fd);
                    return r;
                }
                let data = make_data("text", *seed, *len as usize);
                std::ptr::copy_nonoverlapping(data.as_ptr(), (p as *mut u8).add((off - map_off) as usize), data.len());
                if libc::msync(p, map_len, libc::MS_SYNC) < 0 {
                    let r = OpRes::err("msync");
                    libc::munmap(p, map_len);
                    libc::close(fd);
                    return r;
                }
                libc::munmap(p, map_len);
                close_checked(fd, OpRes::ok(""))
            }
            Op::Fallocate { path, off, len } => {
                let fd = libc::open(c(root, path).as_ptr(), libc::O_WRONLY | libc::O_CLOEXEC);
                if fd < 0 {
                    return OpRes::err("open");
                }
                if libc::fallocate(fd, 0, *off as libc::off_t, *len as libc::off_t) < 0 {
                    let r = OpRes::err("fallocate");
                    libc::close(fd);
                    return r;
                }
                let size = fstat(fd).map(|s| s.st_size).unwrap_or(-1);
                close_checked(fd, OpRes::ok(format!("size={size}")))
            }
        }
    }
}

// ───────────────────────────── 随机生成器 ─────────────────────────────

#[derive(Clone, Debug)]
pub struct GenCfg {
    pub max_entries: usize,
    pub max_file: u64,
    /// 允许生成会让属主自己也无权访问的权限位（0444 / 0000 / 目录 0555 …）以及 setuid / sticky 位。
    pub perm_ops: bool,
    /// 允许 renameat2 的 NOREPLACE / EXCHANGE。
    pub rename_flags: bool,
    pub mmap: bool,
    pub fallocate: bool,
    /// 只生成这些名字前缀之下的新对象（撤销测试用来给两个进程划分“各自的文件”）。
    pub name_prefix: String,
    /// 是否生成“故意踩错”的路径（把文件当目录、对目录 unlink ……）。撤销测试里关掉，
    /// 保证每个进程只碰自己名下的对象。
    pub wild: bool,
}

impl Default for GenCfg {
    fn default() -> Self {
        GenCfg { max_entries: 120, max_file: 12 << 20, perm_ops: false, rename_flags: false, mmap: true, fallocate: true, name_prefix: String::new(), wild: true }
    }
}

const NAMES: &[&str] = &[
    "a", "b", "c", "d", "e", "f", "g", "h", "main.rs", "lib.rs", "README.md", "data.csv", "notes.txt", "Makefile",
    "x y", "中文名.txt", "α-β", ".hidden", "tmp", "src", "docs", "out.bin", "a.txt", "b.txt", "report-2026.md",
    "with'quote", "tab\there", "UPPER", "upper", "0", "-dash", "trailing.",
];

pub struct Gen {
    pub rng: Rng,
    pub cfg: GenCfg,
    pub files: Vec<String>,
    /// 可以在里面新建对象的目录（含根目录 ""）
    pub dirs: Vec<String>,
    /// 可以被删除 / 改名 / chmod 的目录
    pub mdirs: Vec<String>,
    pub links: Vec<String>,
    /// 参考目录的根（第一次 `resync` 时记下），用来在生成时查询“这条路径现在是不是目录”。
    root: Option<PathBuf>,
}

impl Gen {
    pub fn new(seed: u64, cfg: GenCfg) -> Gen {
        Gen { rng: Rng::new(seed), cfg, files: Vec::new(), dirs: vec![String::new()], mdirs: Vec::new(), links: Vec::new(), root: None }
    }

    /// 按参考目录的真实内容重建命名空间模型。
    ///
    /// 设置了 `name_prefix`（撤销测试的“进程专属前缀”，形如 `A_`）时：只有最后一个路径分量
    /// 带本前缀的对象才算“自己的”；不带任何进程前缀的目录是共享目录，只能往里放东西、
    /// 不能动它本身；带别的前缀的对象一概不碰。
    pub fn resync(&mut self, root: &Path) {
        self.root = Some(root.to_path_buf());
        self.files.clear();
        self.links.clear();
        self.mdirs.clear();
        self.dirs = vec![String::new()];
        let pre = self.cfg.name_prefix.clone();
        let own = |name: &str| pre.is_empty() || name.starts_with(&pre);
        // 共享对象 = 名字不是 "<大写字母>_…" 这种进程前缀开头
        let shared = |name: &str| {
            let b = name.as_bytes();
            pre.is_empty() || !(b.len() > 2 && b[1] == b'_' && b[0].is_ascii_uppercase())
        };
        let mut stack = vec![(root.to_path_buf(), String::new())];
        while let Some((dir, rel)) = stack.pop() {
            let Ok(rd) = std::fs::read_dir(&dir) else { continue };
            let mut names: Vec<_> = rd.flatten().collect();
            names.sort_by_key(|e| e.file_name());
            for e in names {
                let Some(name) = e.file_name().to_str().map(|s| s.to_string()) else { continue };
                let crel = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
                match e.file_type() {
                    Ok(ft) if ft.is_dir() => {
                        if own(&name) {
                            self.dirs.push(crel.clone());
                            self.mdirs.push(crel.clone());
                            stack.push((e.path(), crel));
                        } else if shared(&name) {
                            self.dirs.push(crel.clone());
                            stack.push((e.path(), crel));
                        }
                    }
                    Ok(ft) if ft.is_symlink() => {
                        if own(&name) {
                            self.links.push(crel)
                        }
                    }
                    Ok(_) => {
                        if own(&name) {
                            self.files.push(crel)
                        }
                    }
                    Err(_) => {}
                }
            }
        }
        self.files.sort();
        self.dirs.sort();
        self.mdirs.sort();
        self.links.sort();
    }

    /// 这条路径（跟随符号链接之后）现在是不是目录。
    fn is_dir(&self, rel: &str) -> bool {
        match &self.root {
            Some(r) => std::fs::metadata(r.join(rel)).map(|m| m.is_dir()).unwrap_or(false),
            None => self.dirs.iter().any(|d| d == rel),
        }
    }

    fn name(&mut self) -> String {
        let r = self.rng.below(100);
        let base = if r < 2 {
            "L".repeat(255)
        } else if r < 3 {
            "X".repeat(256) // ENAMETOOLONG
        } else if r < 15 {
            format!("n{}", self.rng.below(40))
        } else {
            (*self.rng.pick(NAMES)).to_string()
        };
        if self.cfg.name_prefix.is_empty() {
            base
        } else if base.len() > 200 {
            // 带进程前缀时保持总长度不变（255 仍然合法，256 仍然 ENAMETOOLONG）。
            format!("{}{}", self.cfg.name_prefix, &base[self.cfg.name_prefix.len()..])
        } else {
            format!("{}{}", self.cfg.name_prefix, base)
        }
    }

    fn join(dir: &str, name: &str) -> String {
        if dir.is_empty() {
            name.to_string()
        } else {
            format!("{dir}/{name}")
        }
    }

    fn pick_dir(&mut self) -> String {
        self.rng.pick(&self.dirs).clone()
    }

    fn new_path(&mut self) -> String {
        let d = self.pick_dir();
        let n = self.name();
        Self::join(&d, &n)
    }

    /// 一个“可能存在也可能不存在、类型也可能不对”的路径，用来踩出错分支。
    fn wild_path(&mut self) -> String {
        if !self.cfg.wild {
            return self.new_path();
        }
        match self.rng.below(5) {
            0 if !self.files.is_empty() => {
                // 把普通文件当目录用 → ENOTDIR
                let f = self.rng.pick(&self.files).clone();
                format!("{f}/{}", self.name())
            }
            1 if !self.links.is_empty() => self.rng.pick(&self.links).clone(),
            2 if !self.mdirs.is_empty() => self.rng.pick(&self.mdirs).clone(),
            _ => self.new_path(),
        }
    }

    fn file(&mut self) -> String {
        if self.files.is_empty() || self.rng.chance(0.06) {
            self.wild_path()
        } else {
            self.rng.pick(&self.files).clone()
        }
    }

    fn nonroot_dir(&mut self) -> String {
        if self.mdirs.is_empty() || self.rng.chance(0.08) {
            self.wild_path()
        } else {
            self.rng.pick(&self.mdirs).clone()
        }
    }

    fn any(&mut self) -> String {
        let total = self.files.len() + self.mdirs.len() + self.links.len();
        if total == 0 || self.rng.chance(0.05) {
            return self.wild_path();
        }
        let mut i = self.rng.below(total as u64) as usize;
        if i < self.files.len() {
            return self.files[i].clone();
        }
        i -= self.files.len();
        if i < self.mdirs.len() {
            return self.mdirs[i].clone();
        }
        i -= self.mdirs.len();
        self.links[i].clone()
    }

    fn len(&mut self) -> u64 {
        match self.rng.below(100) {
            0..=4 => 0,
            5..=44 => self.rng.range(1, 4096),
            45..=79 => self.rng.range(4097, 128 << 10),
            80..=93 => self.rng.range((128 << 10) + 1, 1 << 20),
            94..=98 => self.rng.range((1 << 20) + 1, 5 << 20),
            // 大于一个逻辑区（4 MiB）且大于最大块长：跨区、多块
            _ => self.rng.range((5 << 20) + 1, 9 << 20),
        }
    }

    fn offset(&mut self) -> u64 {
        const REGION: u64 = 4 << 20;
        match self.rng.below(100) {
            0..=24 => 0,
            25..=64 => self.rng.below(256 << 10),
            65..=84 => self.rng.below(2 << 20),
            // 贴着 4 MiB 区边界前后：最容易出边界错误的地方
            85..=94 => (REGION * self.rng.range(1, 2)).saturating_sub(self.rng.below(8192)) + self.rng.below(4096),
            // 远处的稀疏写
            _ => self.rng.range(REGION, 3 * REGION),
        }
    }

    fn pat(&mut self) -> String {
        match self.rng.below(10) {
            0..=5 => "text",
            6..=8 => "random",
            _ => "zero",
        }
        .to_string()
    }

    fn file_mode(&mut self) -> u32 {
        if self.cfg.perm_ops {
            *self.rng.pick(&[0o644, 0o600, 0o755, 0o444, 0o400, 0o000, 0o640, 0o711, 0o4755, 0o2755, 0o666, 0o200])
        } else {
            *self.rng.pick(&[0o644, 0o600, 0o755, 0o640, 0o664, 0o700, 0o666, 0o751])
        }
    }

    fn dir_mode(&mut self) -> u32 {
        if self.cfg.perm_ops {
            *self.rng.pick(&[0o755, 0o700, 0o775, 0o555, 0o500, 0o1777, 0o711, 0o000])
        } else {
            *self.rng.pick(&[0o755, 0o700, 0o775, 0o750, 0o777])
        }
    }

    pub fn total(&self) -> usize {
        self.files.len() + self.mdirs.len() + self.links.len()
    }

    pub fn next(&mut self) -> Op {
        let crowded = self.total() >= self.cfg.max_entries;
        let sparse = self.total() < 6;
        let r = self.rng.below(1000);
        // 树太大时偏向删除，太小时偏向创建。
        if crowded && r < 500 {
            return if self.rng.chance(0.75) { Op::Unlink { path: self.any() } } else { Op::Rmdir { path: self.nonroot_dir() } };
        }
        if sparse && r < 500 {
            return if self.rng.chance(0.6) {
                let (path, len, seed, pat) = (self.new_path(), self.len(), self.rng.next_u64(), self.pat());
                Op::Write { path, how: "trunc".into(), off: 0, len, seed, pat }
            } else {
                Op::Mkdir { path: self.new_path(), mode: self.dir_mode() }
            };
        }
        match r {
            0..=69 => Op::Create { path: self.new_path(), mode: self.file_mode() },
            70..=189 => {
                // 整体替换（编辑器保存的最常见形态），也可能新建
                let path = if self.rng.chance(0.35) { self.new_path() } else { self.file() };
                let (len, seed, pat) = (self.len(), self.rng.next_u64(), self.pat());
                Op::Write { path, how: "trunc".into(), off: 0, len, seed, pat }
            }
            190..=299 => {
                let (path, off, seed, pat) = (self.file(), self.offset(), self.rng.next_u64(), self.pat());
                let len = self.len().min(self.cfg.max_file.saturating_sub(off).max(1)).min(6 << 20);
                Op::Write { path, how: "plain".into(), off, len, seed, pat }
            }
            300..=369 => {
                let (path, seed, pat) = (self.file(), self.rng.next_u64(), self.pat());
                let len = self.len().min(1 << 20);
                Op::Write { path, how: "append".into(), off: 0, len, seed, pat }
            }
            370..=419 => {
                let path = self.file();
                let n = self.rng.range(2, 6);
                let mut parts = Vec::new();
                for _ in 0..n {
                    let off = self.offset().min(self.cfg.max_file);
                    parts.push((off, self.len().min(512 << 10), self.rng.next_u64()));
                }
                Op::MultiWrite { path, parts, pat: self.pat(), fsync: self.rng.chance(0.4) }
            }
            420..=479 => {
                let path = self.file();
                let size = match self.rng.below(10) {
                    0..=2 => 0,
                    3..=6 => self.rng.below(1 << 20),
                    7..=8 => (4u64 << 20).saturating_sub(self.rng.below(5000)) + self.rng.below(5000),
                    _ => self.rng.below(self.cfg.max_file),
                };
                Op::Truncate { path, size }
            }
            480..=549 => Op::Mkdir { path: self.new_path(), mode: self.dir_mode() },
            550..=579 => Op::Rmdir { path: self.nonroot_dir() },
            580..=649 => Op::Unlink { path: if self.rng.chance(0.2) { self.any() } else { self.file() } },
            650..=759 => {
                let from = self.any();
                let to = match self.rng.below(100) {
                    0..=59 => self.new_path(),
                    60..=84 => self.file(),
                    _ => self.nonroot_dir(),
                };
                let flags = if self.cfg.rename_flags && self.rng.chance(0.25) {
                    if self.rng.chance(0.5) {
                        libc::RENAME_NOREPLACE
                    } else {
                        libc::RENAME_EXCHANGE
                    }
                } else {
                    0
                };
                Op::Rename { from, to, flags }
            }
            760..=789 => Op::Link { from: self.file(), to: self.new_path() },
            790..=819 => {
                let target = match self.rng.below(4) {
                    0 => self.name(),
                    // 注意：目标里绝不出现 ".."。经符号链接写入时内核会跟随链接，带 ".." 的目标
                    // 可能把操作带到测试目录之外；这里所有目标都只在链接所在目录之内解析。
                    1 => "./".to_string() + &self.name(),
                    2 if !self.files.is_empty() => {
                        // 指向同目录下的真实文件名
                        let f = self.rng.pick(&self.files).clone();
                        f.rsplit('/').next().unwrap().to_string()
                    }
                    _ => "dangling/target".to_string(),
                };
                Op::Symlink { target, path: self.new_path() }
            }
            820..=859 => {
                let path = if self.rng.chance(0.3) { self.nonroot_dir() } else { self.file() };
                // 目录（包括经符号链接指向的目录）必须用“目录的权限位”：默认模式下不能把
                // 属主自己的 x 位去掉，否则之后的差异就只是在测“权限检查由谁来做”。
                let mode = if self.is_dir(&path) { self.dir_mode() } else { self.file_mode() };
                Op::Chmod { path, mode }
            }
            860..=889 => {
                // 2000-01-01 … 2030-01-01 之间的任意纳秒
                let lo = 946_684_800i64 * 1_000_000_000;
                let span = 946_771_200u64 * 1_000_000_000;
                let path = self.any();
                Op::Utimens { path, atime_ns: lo + self.rng.below(span) as i64, mtime_ns: lo + self.rng.below(span) as i64 }
            }
            890..=939 => Op::Read { path: self.file(), off: self.offset(), len: self.rng.range(1, 2 << 20) },
            940..=949 => {
                let path = if self.links.is_empty() || self.rng.chance(0.2) { self.any() } else { self.rng.pick(&self.links).clone() };
                Op::Readlink { path }
            }
            950..=969 => Op::OpenUnlink { path: self.new_path(), len: self.rng.range(1, 300 << 10), seed: self.rng.next_u64() },
            970..=984 if self.cfg.mmap => {
                let off = self.offset().min(8 << 20);
                Op::MmapWrite { path: self.file(), off, len: self.rng.range(1, 256 << 10), seed: self.rng.next_u64() }
            }
            985..=999 if self.cfg.fallocate => {
                Op::Fallocate { path: self.file(), off: self.offset().min(8 << 20), len: self.rng.range(1, 1 << 20) }
            }
            _ => Op::Truncate { path: self.file(), size: self.rng.below(64 << 10) },
        }
    }
}

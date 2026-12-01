//! 纯 FUSE 透传对照组（passthrough）。
//!
//! # 它回答什么问题
//!
//! RewindFS 比原生文件系统慢，慢在哪里？一部分是 **FUSE 机制本身**的代价（每个请求两次
//! 用户态 / 内核态切换、数据在内核与守护进程之间的拷贝、请求排队唤醒），另一部分才是
//! **RewindFS 自己做的事**（分块、哈希、压缩、写日志、维护版本链）。
//!
//! 这个文件系统把每个 FUSE 请求**原样转发**给后备目录上的同名系统调用，自己几乎不做任何
//! 事情。于是：
//!
//! ```text
//!   原生（tmpfs / ext4）  ──►  透传（FUSE + 几乎为零的用户态逻辑）  ──►  RewindFS
//!        基线                    差值 = FUSE 机制的固定开销              差值 = 版本化的开销
//! ```
//!
//! # 做法（与 libfuse 的 passthrough_ll / passthrough_hp 相同的经典结构）
//!
//! - 每个被内核引用的 inode 持有后备对象的一个 `O_PATH` 文件描述符；`lookup` 就是
//!   `openat(父目录 fd, 名字, O_PATH|O_NOFOLLOW)` + `fstatat`；
//! - FUSE 的 inode 号直接取后备文件系统的 `st_ino`（根目录固定映射为 1），所以硬链接
//!   天然共用同一个节点；
//! - `open` 通过 `/proc/self/fd/<n>` 把 `O_PATH` 描述符重新打开成可读写的描述符，
//!   文件句柄 `fh` 就是这个描述符的编号，`read` / `write` 直接 `pread` / `pwrite`；
//! - 内核侧的缓存策略（属性 / 目录项 TTL、writeback cache、readdirplus 等）全部做成
//!   命令行开关，评测时与 RewindFS 的挂载参数保持一致，保证两者只差“用户态做了什么”。
//!
//! # 掉电注入（`--powerloss`）
//!
//! `kill -9` 杀不掉已经进了宿主机页缓存的数据：一个**从不调用 fsync** 的存储引擎照样能通过
//! “杀进程再重启”的测试。要检验“fsync 过的数据都在”，必须让没 fsync 的数据真的丢掉。
//!
//! 这个模式把透传文件系统变成一块“会掉电的盘”（思路同 LazyFS / dm-log-writes）：把被测存储引擎的
//! 数据目录放在它上面，它照常把写入转发给后备目录，但为每个文件记住——
//!
//! - **已持久化的长度**：最近一次 `fsync` 成功时文件有多长；
//! - **未持久化的覆盖写**：落在已持久化范围内、之后还没 fsync 的写入，连同被它盖掉的旧内容。
//!
//! 收到 `SIGUSR1`（“拔电源”）时：此后所有请求一律返回 `EIO`；然后对每个文件，把未持久化的覆盖写
//! 恢复成旧内容，把超出已持久化长度的尾巴**随机截掉一段**（全留 / 全丢 / 留一个任意前缀，
//! 由种子决定，各文件相互独立）。这正是真实掉电时会发生的事：没有 fsync 的数据可能写了一半，
//! 不同文件之间没有先后保证。
//!
//! 模型的边界（如实说明）：只模拟**文件数据**的丢失；目录项的创建 / 改名 / 删除视为立即持久
//! （相当于 ext4 每次元数据操作都立刻提交日志），`truncate` 也视为立即持久。

use crate::util::{die, Args};
use fuser::{
    AccessFlags, Config, CopyFileRangeFlags, Errno, FileAttr, FileHandle, FileType, Filesystem, FopenFlags,
    Generation, INodeNo, InitFlags, KernelConfig, LockOwner, MountOption, OpenFlags, Owner, RenameFlags, ReplyAttr,
    ReplyCreate, ReplyData, ReplyDirectory, ReplyDirectoryPlus, ReplyEmpty, ReplyEntry, ReplyLseek, ReplyOpen,
    ReplyStatfs, ReplyWrite, ReplyXattr, Request, TimeOrNow, WriteFlags,
};
use std::cell::RefCell;
use std::collections::HashMap;
use std::ffi::{CString, OsStr, OsString};
use std::io;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::DirEntryExt;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// 后备文件系统里恰好有 inode 号为 1 的对象时（与 FUSE 根冲突），改用这个号。
const INO_ONE_REMAP: u64 = 0xFFFF_FFFF_FFFF_FF01;

struct Node {
    fd: OwnedFd,
    nlookup: AtomicU64,
}

struct DirEnt {
    ino: u64,
    kind: FileType,
    name: OsString,
}

#[derive(Default)]
struct DirHandle {
    entries: Option<Vec<DirEnt>>,
}

#[derive(Clone, Debug)]
pub struct PassOpts {
    pub ttl: Duration,
    pub writeback: bool,
    pub direct_io: bool,
    pub keep_cache: bool,
    pub readdirplus: bool,
    pub parallel_dirops: bool,
    pub xattr: bool,
    pub atomic_trunc: bool,
    pub max_write: u32,
    pub max_readahead: u32,
    pub max_background: u16,
    pub cache_symlinks: bool,
    pub auto_inval: bool,
    pub verbose: bool,
    pub powerloss: Option<(u64, Option<std::path::PathBuf>)>,
}

/// 掉电注入用到的每文件状态。
struct PlFile {
    /// 自己持有的可读写描述符（内核忘掉这个 inode 之后仍然要用它来回滚 / 截断）。
    fd: OwnedFd,
    durable_len: u64,
    /// 未持久化的覆盖写：(偏移, 被盖掉的旧内容)，按发生顺序。
    undo: Vec<(u64, Vec<u8>)>,
}

struct PowerLoss {
    /// 请求处理期间持读锁，“掉电”时持写锁：掉电瞬间没有执行到一半的写请求。
    gate: RwLock<()>,
    tripped: std::sync::atomic::AtomicBool,
    files: Mutex<HashMap<u64, PlFile>>,
    seed: u64,
    report: Option<std::path::PathBuf>,
    writes: AtomicU64,
    fsyncs: AtomicU64,
}

static PL_SIGNAL: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

// ── 请求计数：每种 FUSE 请求各收到了多少次 ──
// 收到 SIGUSR2 时（以及卸载时）往标准错误打一行 `passthru-stats {...}`。用来回答
// “一次 open+read+close 到底变成了几个 FUSE 请求”，以及验证某个测量有没有绕过守护进程（命中内核缓存）。
const OP_NAMES: [&str; 33] = ["lookup", "forget", "getattr", "setattr", "readlink", "mknod", "mkdir", "unlink", "rmdir", "symlink", "rename", "link", "open", "read", "write", "flush", "release", "fsync", "opendir", "readdir", "readdirplus", "releasedir", "fsyncdir", "statfs", "setxattr", "getxattr", "listxattr", "removexattr", "access", "create", "fallocate", "lseek", "copy_file_range"];
static OP_COUNTS: [AtomicU64; 33] = [const { AtomicU64::new(0) }; 33];
static STATS_SIGNAL: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

extern "C" fn stats_on_signal(_sig: libc::c_int) {
    STATS_SIGNAL.store(true, Ordering::SeqCst);
}

#[inline]
fn count(op: usize) {
    OP_COUNTS[op].fetch_add(1, Ordering::Relaxed);
}

fn dump_stats() {
    let parts: Vec<String> = OP_NAMES.iter().zip(OP_COUNTS.iter()).filter(|(_, c)| c.load(Ordering::Relaxed) > 0)
        .map(|(n, c)| format!("\"{n}\":{}", c.load(Ordering::Relaxed))).collect();
    eprintln!("passthru-stats {{{}}}", parts.join(","));
}

extern "C" fn pl_on_signal(_sig: libc::c_int) {
    PL_SIGNAL.store(true, Ordering::SeqCst);
}

fn fd_size(fd: RawFd) -> u64 {
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(fd, &mut st) } < 0 {
        0
    } else {
        st.st_size as u64
    }
}

fn fd_ino(fd: RawFd) -> u64 {
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(fd, &mut st) } < 0 {
        0
    } else {
        st.st_ino
    }
}

impl PowerLoss {
    fn dead(&self) -> bool {
        self.tripped.load(Ordering::SeqCst)
    }

    /// 开始跟踪一个文件。`fresh` = 刚刚由 create 建出来的（已持久化长度为 0）；
    /// 否则把“第一次见到它时已有的内容”当作已持久化。
    fn track(&self, fh: RawFd, fresh: bool) {
        let ino = fd_ino(fh);
        let mut files = self.files.lock().unwrap();
        if files.contains_key(&ino) {
            return;
        }
        let own = unsafe { libc::open(proc_path(fh).as_ptr(), libc::O_RDWR | libc::O_CLOEXEC) };
        if own < 0 {
            return;
        }
        let fd = unsafe { OwnedFd::from_raw_fd(own) };
        let durable_len = if fresh { 0 } else { fd_size(fh) };
        files.insert(ino, PlFile { fd, durable_len, undo: Vec::new() });
    }

    /// 一次写入即将发生：如果它落在已持久化的范围内，先把旧内容存下来。
    fn before_write(&self, fh: RawFd, offset: u64, len: usize) {
        self.track(fh, false);
        self.writes.fetch_add(1, Ordering::Relaxed);
        let ino = fd_ino(fh);
        let mut files = self.files.lock().unwrap();
        let Some(f) = files.get_mut(&ino) else { return };
        if offset < f.durable_len && len > 0 {
            let n = ((offset + len as u64).min(f.durable_len) - offset) as usize;
            let mut old = vec![0u8; n];
            let r = unsafe { libc::pread(f.fd.as_raw_fd(), old.as_mut_ptr() as *mut libc::c_void, n, offset as libc::off_t) };
            if r > 0 {
                old.truncate(r as usize);
                f.undo.push((offset, old));
            }
        }
    }

    fn after_fsync(&self, fh: RawFd) {
        self.fsyncs.fetch_add(1, Ordering::Relaxed);
        let ino = fd_ino(fh);
        let mut files = self.files.lock().unwrap();
        if let Some(f) = files.get_mut(&ino) {
            f.durable_len = fd_size(fh);
            f.undo.clear();
        }
    }

    fn after_truncate(&self, ino_backing: u64, size: u64) {
        let mut files = self.files.lock().unwrap();
        if let Some(f) = files.get_mut(&ino_backing) {
            f.durable_len = f.durable_len.min(size);
            f.undo.retain(|(off, _)| *off < size);
        }
    }

    /// “拔电源”。
    fn trip(&self) {
        let _g = self.gate.write().unwrap();
        self.tripped.store(true, Ordering::SeqCst);
        let mut rng = crate::util::Rng::new(self.seed);
        let mut files = self.files.lock().unwrap();
        let mut rows = Vec::new();
        let (mut dropped, mut reverted) = (0u64, 0u64);
        let mut keys: Vec<u64> = files.keys().copied().collect();
        keys.sort_unstable();
        for k in keys {
            let f = files.get_mut(&k).unwrap();
            let fd = f.fd.as_raw_fd();
            // 1) 未持久化的覆盖写：恢复成旧内容（倒序）
            for (off, old) in f.undo.iter().rev() {
                unsafe { libc::pwrite(fd, old.as_ptr() as *const libc::c_void, old.len(), *off as libc::off_t) };
                reverted += old.len() as u64;
            }
            // 2) 未持久化的尾巴：随机留一个前缀
            let cur = fd_size(fd);
            let tail = cur.saturating_sub(f.durable_len);
            let keep = if tail == 0 {
                0
            } else {
                match rng.below(10) {
                    0..=2 => 0,
                    3..=4 => tail,
                    _ => rng.below(tail + 1),
                }
            };
            let new_len = f.durable_len + keep;
            if new_len < cur {
                unsafe { libc::ftruncate(fd, new_len as libc::off_t) };
                dropped += cur - new_len;
            }
            unsafe { libc::fsync(fd) };
            let name = std::fs::read_link(format!("/proc/self/fd/{fd}")).map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
            if tail > 0 || !f.undo.is_empty() {
                rows.push(format!(
                    "{{\"file\":{:?},\"durable_len\":{},\"len_before\":{},\"len_after\":{},\"overwrites_reverted\":{}}}",
                    name.rsplit('/').next().unwrap_or(""), f.durable_len, cur, new_len, f.undo.len()
                ));
            }
        }
        let report = format!(
            "{{\"tool\":\"rwbench passthru --powerloss\",\"seed\":{},\"files_tracked\":{},\"writes_seen\":{},\"fsyncs_seen\":{},\"unsynced_bytes_dropped\":{},\"overwritten_bytes_reverted\":{},\"affected\":[{}]}}",
            self.seed, files.len(), self.writes.load(Ordering::Relaxed), self.fsyncs.load(Ordering::Relaxed), dropped, reverted, rows.join(",")
        );
        if let Some(p) = &self.report {
            let _ = std::fs::write(p, &report);
        }
        eprintln!("{report}");
    }
}

pub struct PassFs {
    opts: PassOpts,
    root_backing_ino: u64,
    nodes: RwLock<HashMap<u64, Arc<Node>>>,
    dirs: Mutex<HashMap<u64, Arc<Mutex<DirHandle>>>>,
    next_dh: AtomicU64,
    pl: Option<Arc<PowerLoss>>,
}

fn last_err() -> Errno {
    Errno::from(io::Error::last_os_error())
}

fn cname(name: &OsStr) -> Result<CString, Errno> {
    CString::new(name.as_bytes()).map_err(|_| Errno::EINVAL)
}

fn proc_path(fd: RawFd) -> CString {
    CString::new(format!("/proc/self/fd/{fd}")).unwrap()
}

fn stat_fd(fd: RawFd) -> Result<libc::stat, Errno> {
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    let r = unsafe { libc::fstatat(fd, c"".as_ptr(), &mut st, libc::AT_EMPTY_PATH | libc::AT_SYMLINK_NOFOLLOW) };
    if r < 0 {
        Err(last_err())
    } else {
        Ok(st)
    }
}

fn systime(sec: i64, nsec: i64) -> SystemTime {
    if sec >= 0 {
        UNIX_EPOCH + Duration::new(sec as u64, nsec as u32)
    } else {
        UNIX_EPOCH - Duration::new((-sec) as u64, 0) + Duration::new(0, nsec as u32)
    }
}

fn kind_of(mode: libc::mode_t) -> FileType {
    match mode & libc::S_IFMT {
        libc::S_IFDIR => FileType::Directory,
        libc::S_IFLNK => FileType::Symlink,
        libc::S_IFIFO => FileType::NamedPipe,
        libc::S_IFSOCK => FileType::Socket,
        libc::S_IFCHR => FileType::CharDevice,
        libc::S_IFBLK => FileType::BlockDevice,
        _ => FileType::RegularFile,
    }
}

thread_local! {
    /// 每个事件循环线程一块可复用的读缓冲，避免每个 READ 请求都分配 + 清零。
    static READ_BUF: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

impl PassFs {
    pub fn new(backing: &Path, opts: PassOpts) -> io::Result<PassFs> {
        let c = CString::new(backing.as_os_str().as_bytes())?;
        let fd = unsafe { libc::open(c.as_ptr(), libc::O_PATH | libc::O_DIRECTORY | libc::O_CLOEXEC) };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        let root = unsafe { OwnedFd::from_raw_fd(fd) };
        let st = stat_fd(root.as_raw_fd()).map_err(|e| io::Error::from_raw_os_error(e.code()))?;
        let mut nodes = HashMap::new();
        nodes.insert(1u64, Arc::new(Node { fd: root, nlookup: AtomicU64::new(1) }));
        let pl = opts.powerloss.clone().map(|(seed, report)| {
            let pl = Arc::new(PowerLoss {
                gate: RwLock::new(()),
                tripped: std::sync::atomic::AtomicBool::new(false),
                files: Mutex::new(HashMap::new()),
                seed,
                report,
                writes: AtomicU64::new(0),
                fsyncs: AtomicU64::new(0),
            });
            unsafe { libc::signal(libc::SIGUSR1, pl_on_signal as usize) };
            let watcher = pl.clone();
            std::thread::spawn(move || loop {
                if PL_SIGNAL.swap(false, Ordering::SeqCst) && !watcher.dead() {
                    watcher.trip();
                }
                std::thread::sleep(Duration::from_millis(1));
            });
            pl
        });
        Ok(PassFs {
            opts,
            root_backing_ino: st.st_ino,
            nodes: RwLock::new(nodes),
            dirs: Mutex::new(HashMap::new()),
            next_dh: AtomicU64::new(1),
            pl,
        })
    }

    fn map_ino(&self, backing: u64) -> u64 {
        if backing == self.root_backing_ino {
            1
        } else if backing == 1 {
            INO_ONE_REMAP
        } else {
            backing
        }
    }

    fn node(&self, ino: INodeNo) -> Result<Arc<Node>, Errno> {
        if self.pl.as_ref().is_some_and(|p| p.dead()) {
            return Err(Errno::EIO); // 已经“掉电”
        }
        self.nodes.read().unwrap().get(&ino.0).cloned().ok_or(Errno::ESTALE)
    }

    fn attr_of(&self, st: &libc::stat) -> FileAttr {
        FileAttr {
            ino: INodeNo(self.map_ino(st.st_ino)),
            size: st.st_size as u64,
            blocks: st.st_blocks as u64,
            atime: systime(st.st_atime, st.st_atime_nsec),
            mtime: systime(st.st_mtime, st.st_mtime_nsec),
            ctime: systime(st.st_ctime, st.st_ctime_nsec),
            crtime: UNIX_EPOCH,
            kind: kind_of(st.st_mode),
            perm: (st.st_mode & 0o7777) as u16,
            nlink: st.st_nlink as u32,
            uid: st.st_uid,
            gid: st.st_gid,
            rdev: st.st_rdev as u32,
            blksize: st.st_blksize as u32,
            flags: 0,
        }
    }

    /// `lookup` 的核心：打开后备对象、登记节点（已登记则引用计数 +1），返回属性。
    fn do_lookup(&self, parent: &Node, name: &CString) -> Result<FileAttr, Errno> {
        let fd = unsafe {
            libc::openat(parent.fd.as_raw_fd(), name.as_ptr(), libc::O_PATH | libc::O_NOFOLLOW | libc::O_CLOEXEC)
        };
        if fd < 0 {
            return Err(last_err());
        }
        let fd = unsafe { OwnedFd::from_raw_fd(fd) };
        let st = stat_fd(fd.as_raw_fd())?;
        let attr = self.attr_of(&st);
        let ino = attr.ino.0;
        {
            // 快路径：节点已在表里，只需把引用计数加一（forget 在写锁下做“减一并摘除”，
            // 所以读锁下的自增不会与摘除竞争）。
            let nodes = self.nodes.read().unwrap();
            if let Some(n) = nodes.get(&ino) {
                n.nlookup.fetch_add(1, Ordering::Relaxed);
                return Ok(attr);
            }
        }
        let mut nodes = self.nodes.write().unwrap();
        match nodes.get(&ino) {
            Some(n) => {
                n.nlookup.fetch_add(1, Ordering::Relaxed);
            }
            None => {
                nodes.insert(ino, Arc::new(Node { fd, nlookup: AtomicU64::new(1) }));
            }
        }
        Ok(attr)
    }

    fn do_forget(&self, ino: u64, n: u64) {
        if ino == 1 {
            return;
        }
        let mut nodes = self.nodes.write().unwrap();
        if let Some(node) = nodes.get(&ino) {
            let cur = node.nlookup.load(Ordering::Relaxed);
            if cur <= n {
                nodes.remove(&ino);
            } else {
                node.nlookup.store(cur - n, Ordering::Relaxed);
            }
        }
    }

    fn load_dir(&self, node: &Node, self_ino: u64) -> Result<Vec<DirEnt>, Errno> {
        let path = format!("/proc/self/fd/{}", node.fd.as_raw_fd());
        let mut out = vec![
            DirEnt { ino: self_ino, kind: FileType::Directory, name: OsString::from(".") },
            DirEnt { ino: self_ino, kind: FileType::Directory, name: OsString::from("..") },
        ];
        for e in std::fs::read_dir(path).map_err(Errno::from)? {
            let e = e.map_err(Errno::from)?;
            let kind = e.file_type().ok().and_then(FileType::from_std).unwrap_or(FileType::RegularFile);
            out.push(DirEnt { ino: self.map_ino(e.ino()), kind, name: e.file_name() });
        }
        Ok(out)
    }

    fn open_flags(&self) -> FopenFlags {
        let mut f = FopenFlags::empty();
        if self.opts.direct_io {
            f |= FopenFlags::FOPEN_DIRECT_IO;
        }
        if self.opts.keep_cache {
            f |= FopenFlags::FOPEN_KEEP_CACHE;
        }
        f
    }

    /// writeback cache 打开时，内核可能对一个只写打开的文件发 READ（读-改-写一页），
    /// 并且 O_APPEND 由内核自己处理；所以要把 O_WRONLY 换成 O_RDWR 并去掉 O_APPEND。
    fn fix_open_flags(&self, mut flags: i32) -> i32 {
        flags &= !libc::O_NOFOLLOW;
        if self.opts.writeback {
            if flags & libc::O_ACCMODE == libc::O_WRONLY {
                flags = (flags & !libc::O_ACCMODE) | libc::O_RDWR;
            }
            flags &= !libc::O_APPEND;
        }
        flags
    }
}

impl Filesystem for PassFs {
    fn init(&mut self, _req: &Request, config: &mut KernelConfig) -> io::Result<()> {
        let caps = config.capabilities();
        let mut want: Vec<(&str, InitFlags)> = Vec::new();
        if self.opts.auto_inval {
            want.push(("auto_inval_data", InitFlags::FUSE_AUTO_INVAL_DATA));
        }
        if self.opts.writeback {
            want.push(("writeback_cache", InitFlags::FUSE_WRITEBACK_CACHE));
        }
        if self.opts.parallel_dirops {
            want.push(("parallel_dirops", InitFlags::FUSE_PARALLEL_DIROPS));
        }
        if self.opts.readdirplus {
            want.push(("do_readdirplus", InitFlags::FUSE_DO_READDIRPLUS));
            want.push(("readdirplus_auto", InitFlags::FUSE_READDIRPLUS_AUTO));
        }
        if self.opts.atomic_trunc {
            want.push(("atomic_o_trunc", InitFlags::FUSE_ATOMIC_O_TRUNC));
        }
        if self.opts.cache_symlinks {
            want.push(("cache_symlinks", InitFlags::FUSE_CACHE_SYMLINKS));
        }
        let mut got = Vec::new();
        for (name, cap) in want {
            if caps.contains(cap) && config.add_capabilities(cap).is_ok() {
                got.push(name);
            }
        }
        let _ = config.set_max_write(self.opts.max_write);
        if self.opts.max_readahead > 0 {
            let _ = config.set_max_readahead(self.opts.max_readahead);
        }
        let _ = config.set_max_background(self.opts.max_background);
        if self.opts.verbose {
            eprintln!(
                "passthru: kernel ABI {:?}, requested caps {:?}, max_write {}, ttl {:?}",
                config.kernel_abi(),
                got,
                self.opts.max_write,
                self.opts.ttl
            );
        }
        Ok(())
    }

    fn destroy(&mut self) {
        dump_stats();
    }

    fn lookup(&self, _req: &Request, parent: INodeNo, name: &OsStr, reply: ReplyEntry) {
        count(0); // lookup
        let r = (|| {
            let p = self.node(parent)?;
            self.do_lookup(&p, &cname(name)?)
        })();
        match r {
            Ok(attr) => reply.entry(&self.opts.ttl, &attr, Generation(0)),
            Err(e) => reply.error(e),
        }
    }

    fn forget(&self, _req: &Request, ino: INodeNo, nlookup: u64) {
        count(1); // forget
        self.do_forget(ino.0, nlookup);
    }

    fn getattr(&self, _req: &Request, ino: INodeNo, _fh: Option<FileHandle>, reply: ReplyAttr) {
        count(2); // getattr
        match self.node(ino).and_then(|n| stat_fd(n.fd.as_raw_fd())) {
            Ok(st) => reply.attr(&self.opts.ttl, &self.attr_of(&st)),
            Err(e) => reply.error(e),
        }
    }

    fn setattr(
        &self,
        _req: &Request,
        ino: INodeNo,
        mode: Option<u32>,
        uid: Option<u32>,
        gid: Option<u32>,
        size: Option<u64>,
        atime: Option<TimeOrNow>,
        mtime: Option<TimeOrNow>,
        _ctime: Option<SystemTime>,
        fh: Option<FileHandle>,
        _crtime: Option<SystemTime>,
        _chgtime: Option<SystemTime>,
        _bkuptime: Option<SystemTime>,
        _flags: Option<fuser::BsdFileFlags>,
        _kill_suid_gid: bool,
        reply: ReplyAttr,
    ) {
        count(3); // setattr
        let r = (|| -> Result<libc::stat, Errno> {
            let node = self.node(ino)?;
            let fd = node.fd.as_raw_fd();
            let pp = proc_path(fd);
            if let Some(m) = mode {
                if unsafe { libc::chmod(pp.as_ptr(), m as libc::mode_t) } < 0 {
                    return Err(last_err());
                }
            }
            if uid.is_some() || gid.is_some() {
                let r = unsafe {
                    libc::fchownat(
                        fd,
                        c"".as_ptr(),
                        uid.unwrap_or(u32::MAX),
                        gid.unwrap_or(u32::MAX),
                        libc::AT_EMPTY_PATH | libc::AT_SYMLINK_NOFOLLOW,
                    )
                };
                if r < 0 {
                    return Err(last_err());
                }
            }
            if let Some(sz) = size {
                let r = match fh {
                    Some(fh) => unsafe { libc::ftruncate(fh.0 as RawFd, sz as libc::off_t) },
                    None => unsafe { libc::truncate(pp.as_ptr(), sz as libc::off_t) },
                };
                if r < 0 {
                    return Err(last_err());
                }
                if let Some(p) = &self.pl {
                    if let Ok(st) = stat_fd(fd) {
                        p.after_truncate(st.st_ino, sz);
                    }
                }
            }
            if atime.is_some() || mtime.is_some() {
                let conv = |t: Option<TimeOrNow>| -> libc::timespec {
                    match t {
                        None => libc::timespec { tv_sec: 0, tv_nsec: libc::UTIME_OMIT },
                        Some(TimeOrNow::Now) => libc::timespec { tv_sec: 0, tv_nsec: libc::UTIME_NOW },
                        Some(TimeOrNow::SpecificTime(st)) => match st.duration_since(UNIX_EPOCH) {
                            Ok(d) => libc::timespec { tv_sec: d.as_secs() as libc::time_t, tv_nsec: d.subsec_nanos() as _ },
                            Err(e) => {
                                let d = e.duration();
                                let mut sec = -(d.as_secs() as i64);
                                let mut nsec = 0i64;
                                if d.subsec_nanos() > 0 {
                                    sec -= 1;
                                    nsec = 1_000_000_000 - d.subsec_nanos() as i64;
                                }
                                libc::timespec { tv_sec: sec as libc::time_t, tv_nsec: nsec as _ }
                            }
                        },
                    }
                };
                let ts = [conv(atime), conv(mtime)];
                // 用 AT_EMPTY_PATH 直接作用在 O_PATH 描述符指向的对象上（对符号链接同样有效）。
                let r = unsafe { libc::utimensat(fd, c"".as_ptr(), ts.as_ptr(), libc::AT_EMPTY_PATH) };
                if r < 0 {
                    return Err(last_err());
                }
            }
            stat_fd(fd)
        })();
        match r {
            Ok(st) => reply.attr(&self.opts.ttl, &self.attr_of(&st)),
            Err(e) => reply.error(e),
        }
    }

    fn readlink(&self, _req: &Request, ino: INodeNo, reply: ReplyData) {
        count(4); // readlink
        let node = match self.node(ino) {
            Ok(n) => n,
            Err(e) => return reply.error(e),
        };
        let mut buf = vec![0u8; libc::PATH_MAX as usize + 1];
        let n = unsafe {
            libc::readlinkat(node.fd.as_raw_fd(), c"".as_ptr(), buf.as_mut_ptr() as *mut libc::c_char, buf.len())
        };
        if n < 0 {
            reply.error(last_err());
        } else {
            reply.data(&buf[..n as usize]);
        }
    }

    fn mknod(
        &self,
        _req: &Request,
        parent: INodeNo,
        name: &OsStr,
        mode: u32,
        _umask: u32,
        rdev: u32,
        _owner: Owner,
        reply: ReplyEntry,
    ) {
        count(5); // mknod
        let r = (|| {
            let p = self.node(parent)?;
            let c = cname(name)?;
            let r = unsafe { libc::mknodat(p.fd.as_raw_fd(), c.as_ptr(), mode as libc::mode_t, rdev as libc::dev_t) };
            if r < 0 {
                return Err(last_err());
            }
            self.do_lookup(&p, &c)
        })();
        match r {
            Ok(attr) => reply.entry(&self.opts.ttl, &attr, Generation(0)),
            Err(e) => reply.error(e),
        }
    }

    fn mkdir(
        &self,
        _req: &Request,
        parent: INodeNo,
        name: &OsStr,
        mode: u32,
        _umask: u32,
        _owner: Owner,
        reply: ReplyEntry,
    ) {
        count(6); // mkdir
        let r = (|| {
            let p = self.node(parent)?;
            let c = cname(name)?;
            if unsafe { libc::mkdirat(p.fd.as_raw_fd(), c.as_ptr(), mode as libc::mode_t) } < 0 {
                return Err(last_err());
            }
            self.do_lookup(&p, &c)
        })();
        match r {
            Ok(attr) => reply.entry(&self.opts.ttl, &attr, Generation(0)),
            Err(e) => reply.error(e),
        }
    }

    fn unlink(&self, _req: &Request, parent: INodeNo, name: &OsStr, reply: ReplyEmpty) {
        count(7); // unlink
        let r = (|| {
            let p = self.node(parent)?;
            let c = cname(name)?;
            if unsafe { libc::unlinkat(p.fd.as_raw_fd(), c.as_ptr(), 0) } < 0 {
                return Err(last_err());
            }
            Ok(())
        })();
        match r {
            Ok(()) => reply.ok(),
            Err(e) => reply.error(e),
        }
    }

    fn rmdir(&self, _req: &Request, parent: INodeNo, name: &OsStr, reply: ReplyEmpty) {
        count(8); // rmdir
        let r = (|| {
            let p = self.node(parent)?;
            let c = cname(name)?;
            if unsafe { libc::unlinkat(p.fd.as_raw_fd(), c.as_ptr(), libc::AT_REMOVEDIR) } < 0 {
                return Err(last_err());
            }
            Ok(())
        })();
        match r {
            Ok(()) => reply.ok(),
            Err(e) => reply.error(e),
        }
    }

    fn symlink(
        &self,
        _req: &Request,
        parent: INodeNo,
        link_name: &OsStr,
        target: &Path,
        _owner: Owner,
        reply: ReplyEntry,
    ) {
        count(9); // symlink
        let r = (|| {
            let p = self.node(parent)?;
            let c = cname(link_name)?;
            let t = cname(target.as_os_str())?;
            if unsafe { libc::symlinkat(t.as_ptr(), p.fd.as_raw_fd(), c.as_ptr()) } < 0 {
                return Err(last_err());
            }
            self.do_lookup(&p, &c)
        })();
        match r {
            Ok(attr) => reply.entry(&self.opts.ttl, &attr, Generation(0)),
            Err(e) => reply.error(e),
        }
    }

    fn rename(
        &self,
        _req: &Request,
        parent: INodeNo,
        name: &OsStr,
        newparent: INodeNo,
        newname: &OsStr,
        flags: RenameFlags,
        _owner: Option<Owner>,
        reply: ReplyEmpty,
    ) {
        count(10); // rename
        let r = (|| {
            let p = self.node(parent)?;
            let np = self.node(newparent)?;
            let (a, b) = (cname(name)?, cname(newname)?);
            let r = unsafe {
                libc::renameat2(p.fd.as_raw_fd(), a.as_ptr(), np.fd.as_raw_fd(), b.as_ptr(), flags.bits())
            };
            if r < 0 {
                return Err(last_err());
            }
            Ok(())
        })();
        match r {
            Ok(()) => reply.ok(),
            Err(e) => reply.error(e),
        }
    }

    fn link(&self, _req: &Request, ino: INodeNo, newparent: INodeNo, newname: &OsStr, reply: ReplyEntry) {
        count(11); // link
        let r = (|| {
            let node = self.node(ino)?;
            let np = self.node(newparent)?;
            let c = cname(newname)?;
            let pp = proc_path(node.fd.as_raw_fd());
            let r = unsafe {
                libc::linkat(libc::AT_FDCWD, pp.as_ptr(), np.fd.as_raw_fd(), c.as_ptr(), libc::AT_SYMLINK_FOLLOW)
            };
            if r < 0 {
                return Err(last_err());
            }
            let st = stat_fd(node.fd.as_raw_fd())?;
            node.nlookup.fetch_add(1, Ordering::Relaxed);
            Ok(self.attr_of(&st))
        })();
        match r {
            Ok(attr) => reply.entry(&self.opts.ttl, &attr, Generation(0)),
            Err(e) => reply.error(e),
        }
    }

    fn open(&self, _req: &Request, ino: INodeNo, flags: OpenFlags, _kill_suid_gid: bool, reply: ReplyOpen) {
        count(12); // open
        let node = match self.node(ino) {
            Ok(n) => n,
            Err(e) => return reply.error(e),
        };
        let pp = proc_path(node.fd.as_raw_fd());
        let fd = unsafe { libc::open(pp.as_ptr(), self.fix_open_flags(flags.0) | libc::O_CLOEXEC) };
        if fd < 0 {
            return reply.error(last_err());
        }
        reply.opened(FileHandle(fd as u64), self.open_flags());
    }

    fn create(
        &self,
        _req: &Request,
        parent: INodeNo,
        name: &OsStr,
        mode: u32,
        _umask: u32,
        flags: i32,
        _kill_suid_gid: bool,
        _owner: Owner,
        reply: ReplyCreate,
    ) {
        count(29); // create
        let r = (|| {
            let p = self.node(parent)?;
            let c = cname(name)?;
            let fd = unsafe {
                libc::openat(
                    p.fd.as_raw_fd(),
                    c.as_ptr(),
                    self.fix_open_flags(flags) | libc::O_CREAT | libc::O_CLOEXEC,
                    mode as libc::c_uint,
                )
            };
            if fd < 0 {
                return Err(last_err());
            }
            match self.do_lookup(&p, &c) {
                Ok(attr) => Ok((attr, fd)),
                Err(e) => {
                    unsafe { libc::close(fd) };
                    Err(e)
                }
            }
        })();
        match r {
            Ok((attr, fd)) => {
                if let Some(p) = &self.pl {
                    p.track(fd, true);
                }
                reply.created(&self.opts.ttl, &attr, Generation(0), FileHandle(fd as u64), self.open_flags())
            }
            Err(e) => reply.error(e),
        }
    }

    fn read(
        &self,
        _req: &Request,
        _ino: INodeNo,
        fh: FileHandle,
        offset: u64,
        size: u32,
        _flags: OpenFlags,
        _lock_owner: Option<LockOwner>,
        reply: ReplyData,
    ) {
        count(13); // read
        if self.pl.as_ref().is_some_and(|p| p.dead()) {
            return reply.error(Errno::EIO);
        }
        READ_BUF.with(|b| {
            let mut buf = b.borrow_mut();
            let size = size as usize;
            if buf.len() < size {
                buf.resize(size, 0);
            }
            let mut done = 0usize;
            while done < size {
                let n = unsafe {
                    libc::pread(
                        fh.0 as RawFd,
                        buf[done..].as_mut_ptr() as *mut libc::c_void,
                        size - done,
                        (offset + done as u64) as libc::off_t,
                    )
                };
                if n < 0 {
                    return reply.error(last_err());
                }
                if n == 0 {
                    break;
                }
                done += n as usize;
            }
            reply.data(&buf[..done]);
        })
    }

    fn write(
        &self,
        _req: &Request,
        _ino: INodeNo,
        fh: FileHandle,
        offset: u64,
        data: &[u8],
        _write_flags: WriteFlags,
        _flags: OpenFlags,
        _lock_owner: Option<LockOwner>,
        reply: ReplyWrite,
    ) {
        count(14); // write
        let _gate = self.pl.as_ref().map(|p| p.gate.read().unwrap());
        if let Some(p) = &self.pl {
            if p.dead() {
                return reply.error(Errno::EIO);
            }
            p.before_write(fh.0 as RawFd, offset, data.len());
        }
        let mut done = 0usize;
        while done < data.len() {
            let n = unsafe {
                libc::pwrite(
                    fh.0 as RawFd,
                    data[done..].as_ptr() as *const libc::c_void,
                    data.len() - done,
                    (offset + done as u64) as libc::off_t,
                )
            };
            if n < 0 {
                return reply.error(last_err());
            }
            done += n as usize;
        }
        reply.written(done as u32);
    }

    fn flush(&self, _req: &Request, _ino: INodeNo, fh: FileHandle, _lock_owner: LockOwner, reply: ReplyEmpty) {
        count(15); // flush
        // 与 libfuse 的 passthrough 相同：close(dup(fd))，让后备文件系统有机会在 close 时报错。
        let d = unsafe { libc::dup(fh.0 as RawFd) };
        if d < 0 {
            return reply.error(last_err());
        }
        if unsafe { libc::close(d) } < 0 {
            reply.error(last_err())
        } else {
            reply.ok()
        }
    }

    fn release(
        &self,
        _req: &Request,
        _ino: INodeNo,
        fh: FileHandle,
        _flags: OpenFlags,
        _lock_owner: Option<LockOwner>,
        _flush: bool,
        reply: ReplyEmpty,
    ) {
        count(16); // release
        unsafe { libc::close(fh.0 as RawFd) };
        reply.ok();
    }

    fn fsync(&self, _req: &Request, _ino: INodeNo, fh: FileHandle, datasync: bool, reply: ReplyEmpty) {
        count(17); // fsync
        let _gate = self.pl.as_ref().map(|p| p.gate.read().unwrap());
        if self.pl.as_ref().is_some_and(|p| p.dead()) {
            return reply.error(Errno::EIO);
        }
        let r = unsafe {
            if datasync {
                libc::fdatasync(fh.0 as RawFd)
            } else {
                libc::fsync(fh.0 as RawFd)
            }
        };
        if r < 0 {
            reply.error(last_err())
        } else {
            if let Some(p) = &self.pl {
                p.after_fsync(fh.0 as RawFd);
            }
            reply.ok()
        }
    }

    fn opendir(&self, _req: &Request, ino: INodeNo, _flags: OpenFlags, reply: ReplyOpen) {
        count(18); // opendir
        if let Err(e) = self.node(ino) {
            return reply.error(e);
        }
        let id = self.next_dh.fetch_add(1, Ordering::Relaxed);
        self.dirs.lock().unwrap().insert(id, Arc::new(Mutex::new(DirHandle::default())));
        reply.opened(FileHandle(id), FopenFlags::empty());
    }

    fn readdir(&self, _req: &Request, ino: INodeNo, fh: FileHandle, offset: u64, mut reply: ReplyDirectory) {
        count(19); // readdir
        let dh = match self.dirs.lock().unwrap().get(&fh.0).cloned() {
            Some(d) => d,
            None => return reply.error(Errno::EBADF),
        };
        let mut dh = dh.lock().unwrap();
        if offset == 0 || dh.entries.is_none() {
            // 偏移为 0（opendir 之后第一次读，或 rewinddir）时重新取一份目录快照。
            let node = match self.node(ino) {
                Ok(n) => n,
                Err(e) => return reply.error(e),
            };
            match self.load_dir(&node, ino.0) {
                Ok(v) => dh.entries = Some(v),
                Err(e) => return reply.error(e),
            }
        }
        let entries = dh.entries.as_ref().unwrap();
        for (i, e) in entries.iter().enumerate().skip(offset as usize) {
            if reply.add(INodeNo(e.ino), (i + 1) as u64, e.kind, &e.name) {
                break;
            }
        }
        reply.ok();
    }

    fn readdirplus(&self, _req: &Request, ino: INodeNo, fh: FileHandle, offset: u64, mut reply: ReplyDirectoryPlus) {
        count(20); // readdirplus
        let dh = match self.dirs.lock().unwrap().get(&fh.0).cloned() {
            Some(d) => d,
            None => return reply.error(Errno::EBADF),
        };
        let node = match self.node(ino) {
            Ok(n) => n,
            Err(e) => return reply.error(e),
        };
        let mut dh = dh.lock().unwrap();
        if offset == 0 || dh.entries.is_none() {
            match self.load_dir(&node, ino.0) {
                Ok(v) => dh.entries = Some(v),
                Err(e) => return reply.error(e),
            }
        }
        let entries = dh.entries.as_ref().unwrap();
        for (i, e) in entries.iter().enumerate().skip(offset as usize) {
            let dot = e.name == "." || e.name == "..";
            let attr = if dot {
                match stat_fd(node.fd.as_raw_fd()) {
                    Ok(st) => self.attr_of(&st),
                    Err(_) => continue,
                }
            } else {
                // readdirplus 的每一项都相当于一次 lookup（内核会为它记一次引用）。
                let c = match cname(&e.name) {
                    Ok(c) => c,
                    Err(_) => continue,
                };
                match self.do_lookup(&node, &c) {
                    Ok(a) => a,
                    Err(_) => continue, // 快照之后被删掉了
                }
            };
            let full = reply.add(attr.ino, (i + 1) as u64, &e.name, &self.opts.ttl, &attr, Generation(0));
            if full {
                // 这一项没能放进缓冲区，内核不会为它记引用：把刚才加的引用退回去。
                if !dot {
                    self.do_forget(attr.ino.0, 1);
                }
                break;
            }
        }
        reply.ok();
    }

    fn releasedir(&self, _req: &Request, _ino: INodeNo, fh: FileHandle, _flags: OpenFlags, reply: ReplyEmpty) {
        count(21); // releasedir
        self.dirs.lock().unwrap().remove(&fh.0);
        reply.ok();
    }

    fn fsyncdir(&self, _req: &Request, ino: INodeNo, _fh: FileHandle, datasync: bool, reply: ReplyEmpty) {
        count(22); // fsyncdir
        let r = (|| {
            let node = self.node(ino)?;
            let pp = proc_path(node.fd.as_raw_fd());
            let fd = unsafe { libc::open(pp.as_ptr(), libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC) };
            if fd < 0 {
                return Err(last_err());
            }
            let r = unsafe {
                if datasync {
                    libc::fdatasync(fd)
                } else {
                    libc::fsync(fd)
                }
            };
            let e = last_err();
            unsafe { libc::close(fd) };
            if r < 0 {
                Err(e)
            } else {
                Ok(())
            }
        })();
        match r {
            Ok(()) => reply.ok(),
            Err(e) => reply.error(e),
        }
    }

    fn statfs(&self, _req: &Request, ino: INodeNo, reply: ReplyStatfs) {
        count(23); // statfs
        let node = match self.node(ino).or_else(|_| self.node(INodeNo::ROOT)) {
            Ok(n) => n,
            Err(e) => return reply.error(e),
        };
        let mut sv: libc::statvfs = unsafe { std::mem::zeroed() };
        if unsafe { libc::fstatvfs(node.fd.as_raw_fd(), &mut sv) } < 0 {
            return reply.error(last_err());
        }
        reply.statfs(
            sv.f_blocks as u64,
            sv.f_bfree as u64,
            sv.f_bavail as u64,
            sv.f_files as u64,
            sv.f_ffree as u64,
            sv.f_bsize as u32,
            sv.f_namemax as u32,
            sv.f_frsize as u32,
        );
    }

    fn setxattr(
        &self,
        _req: &Request,
        ino: INodeNo,
        name: &OsStr,
        value: &[u8],
        flags: i32,
        _position: u32,
        reply: ReplyEmpty,
    ) {
        count(24); // setxattr
        if !self.opts.xattr {
            return reply.error(Errno::ENOSYS);
        }
        let r = (|| {
            let node = self.node(ino)?;
            let pp = proc_path(node.fd.as_raw_fd());
            let n = cname(name)?;
            let r = unsafe {
                libc::setxattr(pp.as_ptr(), n.as_ptr(), value.as_ptr() as *const libc::c_void, value.len(), flags)
            };
            if r < 0 {
                Err(last_err())
            } else {
                Ok(())
            }
        })();
        match r {
            Ok(()) => reply.ok(),
            Err(e) => reply.error(e),
        }
    }

    fn getxattr(&self, _req: &Request, ino: INodeNo, name: &OsStr, size: u32, reply: ReplyXattr) {
        count(25); // getxattr
        if !self.opts.xattr {
            return reply.error(Errno::ENOSYS);
        }
        let r = (|| {
            let node = self.node(ino)?;
            let pp = proc_path(node.fd.as_raw_fd());
            let n = cname(name)?;
            let mut buf = vec![0u8; size as usize];
            let r = unsafe {
                libc::getxattr(pp.as_ptr(), n.as_ptr(), buf.as_mut_ptr() as *mut libc::c_void, buf.len())
            };
            if r < 0 {
                return Err(last_err());
            }
            buf.truncate(r as usize);
            Ok((r as u32, buf))
        })();
        match r {
            Ok((n, _)) if size == 0 => reply.size(n),
            Ok((_, buf)) => reply.data(&buf),
            Err(e) => reply.error(e),
        }
    }

    fn listxattr(&self, _req: &Request, ino: INodeNo, size: u32, reply: ReplyXattr) {
        count(26); // listxattr
        if !self.opts.xattr {
            return reply.error(Errno::ENOSYS);
        }
        let r = (|| {
            let node = self.node(ino)?;
            let pp = proc_path(node.fd.as_raw_fd());
            let mut buf = vec![0u8; size as usize];
            let r = unsafe { libc::listxattr(pp.as_ptr(), buf.as_mut_ptr() as *mut libc::c_char, buf.len()) };
            if r < 0 {
                return Err(last_err());
            }
            buf.truncate(r as usize);
            Ok((r as u32, buf))
        })();
        match r {
            Ok((n, _)) if size == 0 => reply.size(n),
            Ok((_, buf)) => reply.data(&buf),
            Err(e) => reply.error(e),
        }
    }

    fn removexattr(&self, _req: &Request, ino: INodeNo, name: &OsStr, reply: ReplyEmpty) {
        count(27); // removexattr
        if !self.opts.xattr {
            return reply.error(Errno::ENOSYS);
        }
        let r = (|| {
            let node = self.node(ino)?;
            let pp = proc_path(node.fd.as_raw_fd());
            let n = cname(name)?;
            if unsafe { libc::removexattr(pp.as_ptr(), n.as_ptr()) } < 0 {
                Err(last_err())
            } else {
                Ok(())
            }
        })();
        match r {
            Ok(()) => reply.ok(),
            Err(e) => reply.error(e),
        }
    }

    fn access(&self, _req: &Request, _ino: INodeNo, _mask: AccessFlags, reply: ReplyEmpty) {
        count(28); // access
        // 回 ENOSYS 之后内核不再发送 ACCESS 请求（视为总是允许），与 libfuse 透传示例一致。
        reply.error(Errno::ENOSYS);
    }

    fn fallocate(
        &self,
        _req: &Request,
        _ino: INodeNo,
        fh: FileHandle,
        offset: u64,
        length: u64,
        mode: i32,
        reply: ReplyEmpty,
    ) {
        count(30); // fallocate
        let r = unsafe { libc::fallocate(fh.0 as RawFd, mode, offset as libc::off_t, length as libc::off_t) };
        if r < 0 {
            reply.error(last_err())
        } else {
            reply.ok()
        }
    }

    fn lseek(&self, _req: &Request, _ino: INodeNo, fh: FileHandle, offset: i64, whence: i32, reply: ReplyLseek) {
        count(31); // lseek
        let r = unsafe { libc::lseek(fh.0 as RawFd, offset as libc::off_t, whence) };
        if r < 0 {
            reply.error(last_err())
        } else {
            reply.offset(r as i64)
        }
    }

    fn copy_file_range(
        &self,
        _req: &Request,
        _ino_in: INodeNo,
        fh_in: FileHandle,
        offset_in: u64,
        _ino_out: INodeNo,
        fh_out: FileHandle,
        offset_out: u64,
        len: u64,
        _flags: CopyFileRangeFlags,
        reply: ReplyWrite,
    ) {
        count(32); // copy_file_range
        let mut off_in = offset_in as libc::off64_t;
        let mut off_out = offset_out as libc::off64_t;
        let r = unsafe {
            libc::copy_file_range(fh_in.0 as RawFd, &mut off_in, fh_out.0 as RawFd, &mut off_out, len as usize, 0)
        };
        if r < 0 {
            reply.error(last_err())
        } else {
            reply.written(r as u32)
        }
    }
}

/// `rwbench passthru <后备目录> <挂载点> [选项]`：前台运行，直到被卸载（`fusermount3 -u`）。
pub fn main(argv: &[String]) {
    let a = Args::parse(
        argv,
        &[
            "writeback",
            "direct-io",
            "keep-cache",
            "readdirplus",
            "parallel-dirops",
            "xattr",
            "atomic-trunc",
            "clone-fd",
            "default-permissions",
            "noatime",
            "cache-symlinks",
            "no-auto-inval",
            "boost",
            "powerloss",
            "verbose",
        ],
    );
    if a.pos.len() != 2 {
        die("usage: rwbench passthru <backing-dir> <mountpoint> [--threads N] [--ttl-ms N] [--writeback] \
             [--direct-io] [--keep-cache] [--readdirplus] [--parallel-dirops] [--xattr] [--atomic-trunc] \
             [--clone-fd] [--default-permissions] [--noatime] [--cache-symlinks] [--boost] [--max-readahead BYTES] [--powerloss [--pl-seed N] [--pl-report FILE]] [--max-write BYTES] [--max-background N] [--verbose]");
    }
    let opts = PassOpts {
        ttl: Duration::from_millis(a.u64_or("ttl-ms", 1000)),
        writeback: a.flag("writeback"),
        direct_io: a.flag("direct-io"),
        keep_cache: a.flag("keep-cache"),
        readdirplus: a.flag("readdirplus"),
        parallel_dirops: a.flag("parallel-dirops"),
        xattr: a.flag("xattr"),
        atomic_trunc: a.flag("atomic-trunc"),
        max_write: a.u64_or("max-write", 1 << 20) as u32,
        max_readahead: a.u64_or("max-readahead", 0) as u32,
        cache_symlinks: a.flag("cache-symlinks"),
        auto_inval: !a.flag("no-auto-inval"),
        max_background: a.u64_or("max-background", 64) as u16,
        verbose: a.flag("verbose"),
        powerloss: a.flag("powerloss").then(|| (a.u64_or("pl-seed", 1), a.str("pl-report").map(std::path::PathBuf::from))),
    };
    if a.flag("boost") {
        // 与 RewindFS 守护进程完全相同的调度提示（rewind-fuse 的 sys::request_high_frequency）：对当前线程设置
        // uclamp.min = 1024，此后创建的线程（事件循环线程）都会继承。必须在创建任何线程之前。
        #[repr(C)]
        struct SchedAttr {
            size: u32,
            policy: u32,
            flags: u64,
            nice: i32,
            priority: u32,
            runtime: u64,
            deadline: u64,
            period: u64,
            util_min: u32,
            util_max: u32,
        }
        let attr = SchedAttr { size: 56, policy: 0, flags: 0x08 | 0x10 | 0x20, nice: 0, priority: 0, runtime: 0, deadline: 0, period: 0, util_min: 1024, util_max: 0 };
        let rc = unsafe { libc::syscall(libc::SYS_sched_setattr, 0 as libc::pid_t, &attr as *const SchedAttr, 0 as libc::c_uint) };
        if rc != 0 {
            eprintln!("rwbench passthru: --boost is not available here: {}", std::io::Error::last_os_error());
        }
    }
    unsafe { libc::signal(libc::SIGUSR2, stats_on_signal as usize) };
    std::thread::spawn(|| loop {
        if STATS_SIGNAL.swap(false, Ordering::SeqCst) {
            dump_stats();
        }
        std::thread::sleep(Duration::from_millis(2));
    });
    let fs = match PassFs::new(Path::new(&a.pos[0]), opts) {
        Ok(fs) => fs,
        Err(e) => die(&format!("cannot open backing dir {}: {e}", a.pos[0])),
    };
    let mut cfg = Config::default();
    cfg.mount_options = vec![
        MountOption::FSName("rwbench-passthru".to_string()),
        MountOption::Subtype("passthru".to_string()),
        MountOption::NoSuid,
        MountOption::NoDev,
    ];
    if a.flag("noatime") {
        cfg.mount_options.push(MountOption::NoAtime);
    }
    if a.flag("default-permissions") {
        // 让内核按 inode 的属主 / 权限位做访问检查（本地文件系统的常规语义）。
        // 不加的话，FUSE 默认把权限检查完全交给守护进程。
        cfg.mount_options.push(MountOption::DefaultPermissions);
    }
    cfg.n_threads = Some(a.u64_or("threads", 4) as usize);
    cfg.clone_fd = a.flag("clone-fd");
    if let Err(e) = fuser::mount(fs, &a.pos[1], &cfg) {
        die(&format!("mount failed: {e}"));
    }
}

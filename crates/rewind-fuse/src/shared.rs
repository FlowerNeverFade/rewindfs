//! 守护进程的共享状态：FUSE 工作线程、HTTP 线程、后台刷写线程都通过它协作。
//!
//! # 锁的层次（只允许按这个顺序加锁，杜绝死锁）
//!
//! ```text
//! 每个文件一把的 FileState 互斥锁  →  文件系统读写锁 (RwLock<Fs>)
//! ```
//!
//! - 读请求只拿 `Fs` 的读锁，彼此完全并行；
//! - 写请求先进入该文件的写缓冲（只锁这一个文件），提交时才短暂拿 `Fs` 的写锁；
//! - 向内核发送“缓存失效”通知一律交给专门的线程，绝不在持有任何锁、
//!   或正在处理 FUSE 请求的线程里发 —— 内核在处理通知时可能反过来等待我们的应答。

use crate::sys;
use rewind_core::fs::Fs;
use rewind_core::state::Inval;
use rewind_core::types::*;
use rewind_core::wbuf::WriteBuf;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::Sender;
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

/// 一个 inode 的“打开 / 未提交”状态。
#[derive(Default)]
pub struct FileState {
    /// 尚未提交的写入。
    pub wbuf: Option<WriteBuf>,
    /// 以可写方式打开的句柄数。
    pub writers: u32,
    /// 最后一个写入者（提交时记到它名下）。
    pub actor: ActorId,
    pub uid: u32,
    pub gid: u32,
    /// 最后一次写入的时间（`getattr` 用它覆盖 mtime）。
    pub mtime: TimeNs,
    pub first_dirty: Option<Instant>,
    pub last_write: Option<Instant>,
    /// 上一次提交是缓冲超限触发的中间提交：下一次提交属于同一次“保存”。
    pub cont: bool,
}

impl FileState {
    pub fn dirty(&self) -> bool {
        self.wbuf.as_ref().is_some_and(|w| w.is_dirty())
    }
}

pub struct Handle {
    pub ino: u64,
    pub writable: bool,
    pub actor: ActorId,
    /// 虚拟文件（`.rewind/status` 等）在打开时生成的内容。
    pub content: Option<Arc<Vec<u8>>>,
}

pub struct DirEntry {
    pub ino: u64,
    pub kind: Kind,
    pub name: Vec<u8>,
}

#[derive(Default)]
pub struct DirHandle {
    /// 首次 readdir 时拍下的目录快照，保证一次遍历看到的内容前后一致。
    pub entries: Option<Arc<Vec<DirEntry>>>,
}

/// 发给通知线程的消息。
pub enum Notice {
    /// 让内核丢弃一项缓存。
    Inval(Inval),
    /// 回执点：通知线程处理到这里时回一声，表示排在它前面的失效通知都已被内核处理完。
    Barrier(Sender<()>),
}

pub struct Config {
    pub store: PathBuf,
    pub mountpoint: PathBuf,
    pub endpoint: String,
    pub token: String,
    pub owner_uid: u32,
    pub owner_gid: u32,
    /// 单个文件的写缓冲超过这个大小就先提交一部分。
    pub flush_bytes: usize,
    /// 所有文件的未提交数据合计超过这个大小时，正在写的文件提前提交。
    pub dirty_limit: usize,
    /// 写入停顿这么久之后自动提交（文件仍然开着也提交）。
    pub commit_idle: Duration,
    /// 持续写入的文件最长多久提交一次。
    pub commit_max_age: Duration,
    /// 后台落盘（fsync）的间隔。
    pub sync_interval: Duration,
    pub dashboard: Option<PathBuf>,
    /// 是否向内核申请 FUSE_AUTO_INVAL_DATA（默认否，仅用于对比实验）。
    pub auto_inval: bool,
    /// 是否已向调度器申请高频："on" | "off" | "unavailable"（内核不支持）。
    pub freq_hint: &'static str,
}

pub struct Shared {
    pub fs: RwLock<Fs>,
    pub files: RwLock<HashMap<Ino, Arc<Mutex<FileState>>>>,
    pub handles: Mutex<HashMap<u64, Handle>>,
    pub dirs: Mutex<HashMap<u64, DirHandle>>,
    pub next_fh: AtomicU64,
    /// 所有写缓冲里未提交数据的总字节数。
    pub dirty_total: AtomicUsize,
    pub actors: Actors,
    pub views: Mutex<Views>,
    pub perf: Perf,
    pub inval_tx: Mutex<Sender<Notice>>,
    pub cfg: Config,
    pub started: Instant,
    /// API / 命令行触发的事务记在这个操作者名下。
    pub api_actor: ActorId,
}

impl Shared {
    pub fn fs_read(&self) -> std::sync::RwLockReadGuard<'_, Fs> {
        self.fs.read().unwrap_or_else(|e| e.into_inner())
    }
    pub fn fs_write(&self) -> std::sync::RwLockWriteGuard<'_, Fs> {
        self.fs.write().unwrap_or_else(|e| e.into_inner())
    }

    pub fn file(&self, ino: Ino) -> Option<Arc<Mutex<FileState>>> {
        self.files.read().unwrap().get(&ino).cloned()
    }
    pub fn file_or_insert(&self, ino: Ino) -> Arc<Mutex<FileState>> {
        if let Some(f) = self.file(ino) {
            return f;
        }
        self.files.write().unwrap().entry(ino).or_default().clone()
    }
    /// 既没人打开、也没有未提交数据的条目可以丢掉。
    pub fn forget_file_if_idle(&self, ino: Ino) {
        let mut files = self.files.write().unwrap();
        let idle = files.get(&ino).is_some_and(|f| f.try_lock().is_ok_and(|st| st.writers == 0 && !st.dirty()));
        if idle {
            files.remove(&ino);
        }
    }

    /// 未提交的状态对属性的影响：(大小, mtime)。
    pub fn overlay(&self, ino: Ino) -> Option<(u64, TimeNs)> {
        let f = self.file(ino)?;
        let st = f.lock().unwrap();
        st.wbuf.as_ref().filter(|w| w.is_dirty()).map(|w| (w.size, st.mtime))
    }

    /// 记一笔某个写缓冲的大小变化，返回变化后的全局未提交字节数。
    pub fn track_dirty(&self, before: usize, after: usize) -> usize {
        if after >= before {
            self.dirty_total.fetch_add(after - before, Ordering::Relaxed) + (after - before)
        } else {
            self.dirty_total.fetch_sub(before - after, Ordering::Relaxed).saturating_sub(before - after)
        }
    }

    pub fn send_invals(&self, list: Vec<Inval>) {
        if list.is_empty() {
            return;
        }
        let tx = self.inval_tx.lock().unwrap();
        for i in list {
            let _ = tx.send(Notice::Inval(i));
        }
    }

    /// 发送失效通知，并且**等内核把它们全部处理完**再返回。
    ///
    /// 恢复 / 撤销 / 回滚是绕过内核修改文件的：如果 API 在通知送达之前就返回，调用者紧接着的读取
    /// 仍可能命中内核里的旧缓存（页缓存、目录项、属性），看到“还没恢复”的内容。所以这些操作的
    /// 语义定为：**返回即可见**。
    ///
    /// 只能在不持有任何锁、也不是在处理 FUSE 请求的线程里调用（HTTP / 命令行路径）：
    /// 内核处理通知时要拿目录的 i_rwsem，而它可能正替某个等待我们应答的请求拿着这把锁 ——
    /// 在请求处理线程里等待就会死锁，那里只能异步发送（[`Shared::send_invals`]）。
    pub fn send_invals_and_wait(&self, list: Vec<Inval>) {
        if list.is_empty() {
            return;
        }
        let (ack_tx, ack_rx) = std::sync::mpsc::channel();
        {
            let tx = self.inval_tx.lock().unwrap();
            for i in list {
                let _ = tx.send(Notice::Inval(i));
            }
            let _ = tx.send(Notice::Barrier(ack_tx));
        }
        // 正常情况下是毫秒级；设一个上限，免得内核那边卡住时 API 永远不返回。
        let _ = ack_rx.recv_timeout(Duration::from_secs(15));
    }

    /// 把一个文件的写缓冲提交成新版本。
    ///
    /// 这是“写入流水线”在适配层的入口：`prepare_write`（分块、哈希、压缩、落盘）只拿读锁，
    /// 可以和其他请求并行；`commit_write`（更新元数据、写日志）拿写锁，但只有微秒级。
    pub fn commit(&self, ino: Ino, flags: u8) -> Result<()> {
        let Some(f) = self.file(ino) else { return Ok(()) };
        let mut st = f.lock().unwrap();
        self.commit_locked(ino, &mut st, flags)
    }

    pub fn commit_locked(&self, ino: Ino, st: &mut FileState, flags: u8) -> Result<()> {
        let Some(wb) = st.wbuf.as_ref() else { return Ok(()) };
        if !wb.is_dirty() {
            st.wbuf = None;
            st.first_dirty = None;
            return Ok(());
        }
        let ctx = Ctx::new(sys::now_ns(), st.actor).with_ids(st.uid, st.gid);
        let flags = flags | if st.cont { FLAG_CONT } else { 0 };
        let mut result = Err(FsError::new(Errno::EBUSY));
        for _ in 0..8 {
            let prepared = {
                let fs = self.fs_read();
                fs.check_write(&ctx).and_then(|_| fs.prepare_write(ino, wb))
            };
            let prepared = match prepared {
                Ok(p) => p,
                Err(e) => {
                    result = Err(e);
                    break;
                }
            };
            let (res, invals) = {
                let mut fs = self.fs_write();
                let res = fs.commit_write(&ctx, prepared, flags);
                (res, fs.take_invalidations())
            };
            self.send_invals(invals);
            match res {
                Err(e) if e.errno == Errno::ESTALE => continue,
                Ok(_) => {
                    result = Ok(());
                    break;
                }
                Err(e) => {
                    result = Err(e);
                    break;
                }
            }
        }
        // 无论成败，缓冲都要清空：失败意味着这次写入被拒绝（例如作业已被 Guardian 熔断）。
        self.track_dirty(st.wbuf.as_ref().map_or(0, |w| w.dirty_bytes()), 0);
        st.wbuf = None;
        st.first_dirty = None;
        st.cont = result.is_ok() && flags & FLAG_PARTIAL != 0;
        if result.is_err() {
            // 内核页缓存里还留着被拒绝的数据，让它失效。
            self.send_invals(vec![Inval::Inode(ino)]);
        }
        result
    }

    /// 提交所有未提交的写缓冲（恢复 / 撤销 / 卸载之前调用）。
    pub fn flush_all(&self) {
        let all: Vec<(Ino, Arc<Mutex<FileState>>)> = self.files.read().unwrap().iter().map(|(k, v)| (*k, v.clone())).collect();
        for (ino, f) in all {
            let mut st = f.lock().unwrap();
            if st.dirty() {
                if let Err(e) = self.commit_locked(ino, &mut st, 0) {
                    eprintln!("rewind: commit of inode {ino} failed: {e}");
                }
            }
        }
    }

    /// 后台线程每个节拍做的事：提交“写完了但还没关”的文件、给持续写入的文件分段、定期落盘。
    pub fn background_tick(&self, last_sync: &mut Instant, synced_head: &mut Seq) {
        let now = Instant::now();
        let all: Vec<(Ino, Arc<Mutex<FileState>>)> = self.files.read().unwrap().iter().map(|(k, v)| (*k, v.clone())).collect();
        // 连续十秒没有任何文件在写：把写缓冲的复用池还给操作系统。
        static IDLE_TICKS: AtomicU32 = AtomicU32::new(0);
        if !all.is_empty() {
            IDLE_TICKS.store(0, Ordering::Relaxed);
        } else if IDLE_TICKS.fetch_add(1, Ordering::Relaxed) == 40 {
            rewind_core::wbuf::pool_trim(4);
        }
        for (ino, f) in all {
            let Ok(mut st) = f.try_lock() else { continue };
            if !st.dirty() {
                continue;
            }
            let idle = st.last_write.is_none_or(|t| now.duration_since(t) >= self.cfg.commit_idle);
            let old = st.first_dirty.is_some_and(|t| now.duration_since(t) >= self.cfg.commit_max_age);
            if idle || old {
                let flags = if idle { 0 } else { FLAG_PARTIAL };
                if let Err(e) = self.commit_locked(ino, &mut st, flags) {
                    eprintln!("rewind: background commit of inode {ino} failed: {e}");
                }
            }
            drop(st);
            self.forget_file_if_idle(ino);
        }
        if now.duration_since(*last_sync) >= self.cfg.sync_interval {
            *last_sync = now;
            let head = self.fs_read().head();
            if head != *synced_head {
                // 组提交：这一秒内的所有事务共用一次 fsync。
                if let Err(e) = self.fs_write().sync() {
                    eprintln!("rewind: sync failed: {e}");
                } else {
                    *synced_head = head;
                }
            }
        }
    }
}

// ───────────────────────────── 进程归因 ─────────────────────────────

/// 把 FUSE 请求头里的 pid 变成内核认识的“操作者”。
///
/// 处理 FUSE 请求时，发起请求的进程正阻塞在系统调用里等我们应答，所以这时去读
/// `/proc/<pid>` 一定读得到（哪怕它是一个转瞬即逝的 `rm`）。读到的内容：
/// 进程号（线程号要先换成进程号）、启动时间、父进程、会话、控制终端、命令名、可执行文件、命令行。
///
/// # 进程树
///
/// 沿**真实的父进程链**向上登记，跨越会话边界 —— `setsid`、`nohup`、被另起会话的子任务都还在同一棵树上，
/// `rewind undo --actor <根>` 才能把它们一并撤销。向上追溯到下面三者之一为止：
///
/// - 一个**交互式 shell**：它就是这棵树的顶，再往上（终端模拟器、tmux、sshd）与“谁干的”无关；
/// - 会话管理进程（sshd、systemd、cron、tmux 服务端……）或 1 号进程；
/// - 属于另一个用户的进程（`sudo` / `su` 的边界）。
///
/// # 登录会话
///
/// 每棵进程树的顶再往上挂一层：它所在的 **cgroup**（用 systemd 的系统上，一次登录是一个 `session-N.scope`，
/// 一个服务是一个 `xxx.service`）。这一层在操作者列表里显示为一个没有进程号的条目，它本身从不发起操作。
/// 原因：进程可以靠两次 fork 让自己被 1 号进程收养，从而脱离原来的进程树 —— 但它离不开自己的 cgroup。
/// 有了这一层，“每个文件交给一个脱离了进程树的后台进程去改”的做法也躲不过 Guardian 的累计；
/// `rewind undo --actor <会话>` 则可以撤销一次登录里所有进程做过的事。
///
/// # 作业
///
/// **作业（job）** 是 Guardian 评分与熔断的基本单位。一个进程自成一个作业，如果它
///
/// - 是在交互式 shell 里直接敲出来的命令（要熔断的是那条命令，而不是用户的整个 shell）；
/// - 是一个新会话的首进程（`setsid`、ssh 远程命令、cron 任务、被别的程序以独立会话启动的子任务）；
/// - 上面没有可登记的父进程；
/// - 或者被 `rewind run` 显式声明为一个会话。
///
/// 其余进程并入父进程所在的作业。作业划得细没有关系：Guardian 沿着“作业 → 启动它的作业 → …… → 树顶”
/// 逐层累计证据（见 `rewind_core::guardian` 的“按范围累计”），拆成许多小作业的批量改写会在外层汇合。
///
/// # 怎样认出“交互式 shell”
///
/// 命令名是一个 shell、有控制终端、标准输入就是终端、命令行里既没有 `-c` 也没有脚本文件，并且它是 exec 出来的、
/// 不是 fork 出来的拷贝 —— 子 shell `( … )` 和管道里的 `while` 循环属于后者，它们是“一条命令”而不是“一个 shell”。
/// 判断不了的一律按“不是”处理：最坏的结果是作业划得粗一些，而不是漏掉什么。
#[derive(Default)]
pub struct Actors {
    by_tid: Mutex<HashMap<u32, (ActorId, Instant)>>,
    by_proc: Mutex<HashMap<(u32, u64), ActorId>>,
    /// 登记是串行的：一个多线程程序的头几个请求会同时到达，不能把同一个进程登记成好几个操作者。
    register: Mutex<()>,
    /// cgroup 路径 → 代表这个登录会话 / 服务的操作者。
    by_cgroup: Mutex<HashMap<String, ActorId>>,
    /// 被认定为交互式 shell 的操作者。
    interactive: Mutex<HashSet<ActorId>>,
    /// 登记时还没有 exec 的进程：接下来的几次请求里再看一眼，exec 之后把名字换成真正的程序。
    pre_exec: Mutex<HashMap<ActorId, PreExec>>,
    /// 复查只在“最近登记过尚未 exec 的进程”之后的一小段时间里进行（`Shared::started` 起算的毫秒数）；
    /// 过了这个时刻，请求路径上只多一次原子读。
    pre_exec_until: AtomicU64,
}

struct PreExec {
    pid: u32,
    starttime: u64,
    checks_left: u8,
    since: Instant,
}

const TID_CACHE_TTL: Duration = Duration::from_secs(2);
/// 一个登记时还没有 exec 的进程，最多在它随后的这么多次请求里复查。
const PRE_EXEC_CHECKS: u8 = 16;
/// fork → 打开重定向目标 → exec 是紧挨着发生的：登记之后这么久还没有 exec 的，就是一个真正的子 shell。
const PRE_EXEC_WINDOW: Duration = Duration::from_secs(2);

const SHELLS: &[&str] = &["bash", "sh", "zsh", "fish", "dash", "ksh", "ksh93", "mksh", "ash", "tcsh", "csh"];

/// 会话管理进程：进程树向上追溯到这里为止。
fn is_session_manager(comm: &str) -> bool {
    matches!(
        comm,
        "sshd"
            | "sshd-session"
            | "systemd"
            | "init"
            | "login"
            | "cron"
            | "crond"
            | "atd"
            | "tmux: server"
            | "screen"
            | "SCREEN"
            | "containerd-shim"
            | "dockerd"
            | "runc"
    )
}

/// 这个 shell 是不是被叫来执行一段给定的命令或一个脚本文件的（那它就不是交互式的）。
pub(crate) fn shell_runs_something(argv: &[String]) -> bool {
    let mut args = argv.iter().skip(1).map(String::as_str);
    while let Some(a) = args.next() {
        if a == "--" {
            return args.next().is_some();
        }
        if let Some(long) = a.strip_prefix("--") {
            if long == "command" || long.starts_with("command=") {
                return true; // fish
            }
            if matches!(long, "rcfile" | "init-file" | "init-command") {
                args.next(); // 这几个选项后面跟着一个参数，不是脚本
            }
        } else if a.len() > 1 && (a.starts_with('-') || a.starts_with('+')) {
            let flags = &a[1..];
            if a.starts_with('-') && flags.contains('c') {
                return true; // -c、-lc、-ic …
            }
            if flags.ends_with('o') || flags.ends_with('O') {
                args.next(); // -o vi、-O extglob
            }
        } else {
            return true; // 第一个不是选项的参数就是脚本文件
        }
    }
    false
}

fn is_interactive_shell(pid: u32, info: &sys::ProcInfo, argv: &[String]) -> bool {
    info.tty != 0 && info.flags & sys::PF_FORKNOEXEC == 0 && SHELLS.contains(&info.comm.as_str()) && !shell_runs_something(argv) && sys::proc_stdin_is_tty(pid)
}

impl Actors {
    pub fn resolve(&self, shared: &Shared, tid: u32) -> ActorId {
        if tid == 0 {
            return 0;
        }
        let now = Instant::now();
        let cached = self.by_tid.lock().unwrap().get(&tid).filter(|(_, when)| now.duration_since(*when) < TID_CACHE_TTL).map(|(id, _)| *id);
        if let Some(id) = cached {
            if (now.duration_since(shared.started).as_millis() as u64) < self.pre_exec_until.load(Ordering::Relaxed) {
                self.check_exec(shared, id);
            }
            return id;
        }
        let tgid = sys::tgid_of(tid).unwrap_or(tid);
        let id = {
            let _serial = self.register.lock().unwrap();
            self.resolve_proc(shared, tgid, 0).unwrap_or(0)
        };
        let mut cache = self.by_tid.lock().unwrap();
        if cache.len() > 65_536 {
            cache.retain(|_, v| now.duration_since(v.1) < TID_CACHE_TTL);
        }
        cache.insert(tid, (id, now));
        id
    }

    fn resolve_proc(&self, shared: &Shared, pid: u32, depth: u32) -> Option<ActorId> {
        if pid <= 1 || depth > 24 {
            return None;
        }
        let info = sys::proc_info(pid)?;
        let key = (pid, info.starttime);
        if let Some(id) = self.by_proc.lock().unwrap().get(&key) {
            return Some(*id);
        }
        // 向上追溯时遇到会话管理进程就到头了。发起请求的进程本身不受此限：sftp-server 也得有个名字。
        if depth > 0 && is_session_manager(&info.comm) {
            return None;
        }
        let argv = sys::proc_argv(pid);
        let pre_exec = info.flags & sys::PF_FORKNOEXEC != 0;
        let interactive = is_interactive_shell(pid, &info, &argv);
        // 交互式 shell 是树顶；换了用户也到此为止。
        let parent = if interactive || info.ppid <= 1 || sys::proc_uid(info.ppid) != sys::proc_uid(pid) {
            None
        } else {
            self.resolve_proc(shared, info.ppid, depth + 1)
        };
        let exe = sys::proc_exe(pid);
        // 进程树的顶再往上挂一层：它所在的登录会话（cgroup）。
        let session = if parent.is_none() { sys::proc_cgroup(pid).and_then(|cg| self.session_scope(shared, &cg)) } else { None };
        let mut fs = shared.fs_write();
        let root = match parent {
            None => None,                                                     // 树顶
            Some(p) if self.interactive.lock().unwrap().contains(&p) => None, // 在交互式 shell 里敲的命令
            Some(_) if pid == info.session => None,                           // 新会话的首进程
            Some(p) => Some(fs.state().root_of(p)),                           // 其余并入父进程所在的作业
        };
        let id = fs.register_actor(pid, sys::proc_start_ms(info.starttime), &info.comm, &exe, &argv.join(" "), parent.or(session), root, None).ok()?;
        drop(fs);
        if interactive {
            self.interactive.lock().unwrap().insert(id);
        }
        if pre_exec {
            let mut map = self.pre_exec.lock().unwrap();
            // 没等到 exec 就退出了的进程（子 shell、重定向失败的命令）会留在这里：顺手清掉。
            map.retain(|_, p| p.since.elapsed() < PRE_EXEC_WINDOW);
            map.insert(id, PreExec { pid, starttime: info.starttime, checks_left: PRE_EXEC_CHECKS, since: Instant::now() });
            let until = shared.started.elapsed() + PRE_EXEC_WINDOW;
            self.pre_exec_until.store(until.as_millis() as u64, Ordering::Relaxed);
        }
        self.by_proc.lock().unwrap().insert(key, id);
        Some(id)
    }

    /// 代表一个 cgroup（登录会话 / 服务）的操作者，没有就登记一个。它没有进程号，自成一个作业，是范围链的最外层。
    fn session_scope(&self, shared: &Shared, cgroup: &str) -> Option<ActorId> {
        if let Some(id) = self.by_cgroup.lock().unwrap().get(cgroup) {
            return Some(*id);
        }
        let name = cgroup.rsplit('/').next().unwrap_or(cgroup);
        let id = shared.fs_write().register_actor(0, sys::now_ns() / 1_000_000, name, "", cgroup, None, None, None).ok()?;
        self.by_cgroup.lock().unwrap().insert(cgroup.to_string(), id);
        Some(id)
    }

    /// `cmd > file`：shell 先 fork，子进程打开（并截断）`file`，然后才 exec `cmd`。第一个请求到来时它还叫 `bash`。
    /// 所以对登记时尚未 exec 的进程，在它随后的几次请求里复查一下：exec 发生了，就把名字换成真正干活的程序。
    fn check_exec(&self, shared: &Shared, id: ActorId) {
        let (pid, starttime) = {
            let mut map = self.pre_exec.lock().unwrap();
            let Some(p) = map.get_mut(&id) else { return };
            let key = (p.pid, p.starttime);
            p.checks_left -= 1;
            if p.checks_left == 0 {
                map.remove(&id);
            }
            key
        };
        let Some(info) = sys::proc_info(pid) else { return };
        if info.starttime != starttime || info.flags & sys::PF_FORKNOEXEC != 0 {
            return;
        }
        let argv = sys::proc_argv(pid);
        let _ = shared.fs_write().refresh_actor(id, &info.comm, &sys::proc_exe(pid), &argv.join(" "));
        if is_interactive_shell(pid, &info, &argv) {
            self.interactive.lock().unwrap().insert(id);
        }
        self.pre_exec.lock().unwrap().remove(&id);
    }
}

#[cfg(test)]
mod actor_tests {
    use super::shell_runs_something;

    fn runs(cmdline: &str) -> bool {
        let argv: Vec<String> = cmdline.split(' ').map(str::to_string).collect();
        shell_runs_something(&argv)
    }

    #[test]
    fn interactive_shells_are_told_apart_from_script_runners() {
        // 交互式：没有命令、没有脚本。
        for c in [
            "bash",
            "-bash",
            "-zsh",
            "bash -i",
            "bash --login",
            "bash -l -i",
            "zsh -il",
            "bash --norc --noprofile",
            "bash --rcfile /tmp/rc",
            "bash -O extglob",
            "sh -o vi",
        ] {
            assert!(!runs(c), "{c} should count as interactive");
        }
        // 被叫来执行某样东西的。
        for c in [
            "bash -c ls",
            "sh -c true",
            "bash -lc ls",
            "bash -ic ls",
            "bash script.sh",
            "bash -x script.sh arg",
            "sh /tmp/a.sh",
            "bash -- script.sh",
            "fish --command ls",
            "bash --rcfile /tmp/rc run.sh",
        ] {
            assert!(runs(c), "{c} runs a command or a script");
        }
    }
}

// ───────────────────────────── 历史视图 ─────────────────────────────

/// `.rewind/at/<时刻>/` 下的 inode 号：最高位标记“这是历史视图”，中间是视图槽位，低 40 位是内核里的 inode 号。
pub const VIEW_BIT: u64 = 1 << 63;
const VIEW_SHIFT: u32 = 40;
const INO_MASK: u64 = (1 << VIEW_SHIFT) - 1;
const MAX_VIEWS: usize = 1 << 20;

#[derive(Default)]
pub struct Views {
    seqs: Vec<Seq>,
    slots: HashMap<Seq, u32>,
}

impl Views {
    pub fn slot_for(&mut self, seq: Seq) -> Option<u32> {
        if let Some(s) = self.slots.get(&seq) {
            return Some(*s);
        }
        if self.seqs.len() >= MAX_VIEWS {
            return None;
        }
        let slot = self.seqs.len() as u32;
        self.seqs.push(seq);
        self.slots.insert(seq, slot);
        Some(slot)
    }
    pub fn seq_of(&self, slot: u32) -> Option<Seq> {
        self.seqs.get(slot as usize).copied()
    }
}

pub fn view_ino(slot: u32, ino: Ino) -> u64 {
    VIEW_BIT | ((slot as u64) << VIEW_SHIFT) | (ino & INO_MASK)
}
pub fn split_view_ino(fuse_ino: u64) -> (u32, Ino) {
    ((((fuse_ino & !VIEW_BIT) >> VIEW_SHIFT) & 0xF_FFFF) as u32, fuse_ino & INO_MASK)
}

// ───────────────────────────── 时延统计 ─────────────────────────────

pub const OPS: [&str; 21] = [
    "lookup",
    "getattr",
    "setattr",
    "readlink",
    "mknod",
    "mkdir",
    "unlink",
    "rmdir",
    "symlink",
    "rename",
    "link",
    "open",
    "read",
    "write",
    "flush",
    "release",
    "fsync",
    "readdir",
    "create",
    "commit",
    "write.buffer",
];
const BUCKETS: usize = 160;

/// 每种操作一个对数直方图（每个 2 倍区间再分 4 档），用来估计 p50 / p99。
pub struct Perf {
    stats: Vec<OpStat>,
}

struct OpStat {
    count: AtomicU64,
    total_ns: AtomicU64,
    hist: Vec<AtomicU64>,
}

impl Default for Perf {
    fn default() -> Self {
        Perf {
            stats: OPS
                .iter()
                .map(|_| OpStat { count: AtomicU64::new(0), total_ns: AtomicU64::new(0), hist: (0..BUCKETS).map(|_| AtomicU64::new(0)).collect() })
                .collect(),
        }
    }
}

fn bucket_of(ns: u64) -> usize {
    let ns = ns.max(1);
    let log = 63 - ns.leading_zeros() as usize;
    let frac = if log >= 2 { ((ns >> (log - 2)) & 3) as usize } else { 0 };
    (log * 4 + frac).min(BUCKETS - 1)
}
fn bucket_upper_ns(b: usize) -> u64 {
    let (log, frac) = (b / 4, b % 4);
    if log >= 2 {
        (1u64 << log) + ((frac as u64 + 1) << (log - 2))
    } else {
        1u64 << (log + 1)
    }
}

pub struct Timer<'a> {
    perf: &'a Perf,
    op: usize,
    start: Instant,
}

impl Drop for Timer<'_> {
    fn drop(&mut self) {
        let ns = self.start.elapsed().as_nanos() as u64;
        let s = &self.perf.stats[self.op];
        s.count.fetch_add(1, Ordering::Relaxed);
        s.total_ns.fetch_add(ns, Ordering::Relaxed);
        s.hist[bucket_of(ns)].fetch_add(1, Ordering::Relaxed);
    }
}

impl Perf {
    pub fn time(&self, op: usize) -> Timer<'_> {
        Timer { perf: self, op, start: Instant::now() }
    }
    pub fn to_json(&self) -> Value {
        let mut m = serde_json::Map::new();
        for (i, name) in OPS.iter().enumerate() {
            let s = &self.stats[i];
            let count = s.count.load(Ordering::Relaxed);
            if count == 0 {
                continue;
            }
            let hist: Vec<u64> = s.hist.iter().map(|h| h.load(Ordering::Relaxed)).collect();
            let total: u64 = hist.iter().sum();
            let quantile = |q: f64| -> f64 {
                let target = (total as f64 * q).ceil() as u64;
                let mut acc = 0;
                for (b, c) in hist.iter().enumerate() {
                    acc += c;
                    if acc >= target {
                        return bucket_upper_ns(b) as f64 / 1000.0;
                    }
                }
                0.0
            };
            m.insert(
                name.to_string(),
                json!({
                    "count": count,
                    "mean_us": (s.total_ns.load(Ordering::Relaxed) as f64 / count as f64 / 10.0).round() / 100.0,
                    "p50_us": (quantile(0.50) * 100.0).round() / 100.0,
                    "p99_us": (quantile(0.99) * 100.0).round() / 100.0,
                }),
            );
        }
        Value::Object(m)
    }
}

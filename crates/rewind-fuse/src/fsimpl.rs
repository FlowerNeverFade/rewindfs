//! `fuser::Filesystem` 的实现：把内核发来的 FUSE 请求翻译成对内核引擎（`rewind-core`）的调用。
//!
//! # Rust 与 FUSE 在这里是怎么“融合”的
//!
//! - **`&self` + `Send + Sync`**：fuser 0.17 起，`Filesystem` 的方法都是 `&self`，并要求实现者
//!   `Send + Sync + 'static`。多个事件循环线程会**同时**调用这些方法，于是“哪些状态被共享、
//!   靠什么保护”必须在类型里写清楚（`RwLock<Fs>`、`Mutex<FileState>`、原子计数器……），
//!   写漏了根本编译不过 —— 数据竞争在编译期就被排除。
//! - **应答对象按值消费**：每个请求带一个 `Reply*` 对象，`reply.ok()` / `reply.error()` 等方法
//!   拿走它的所有权。于是“一个请求恰好应答一次”由所有权保证：应答两次编译不过，
//!   忘了应答则在析构时自动回一个错误，不会让发起请求的进程永远挂住。
//! - **错误用 `Result` 传递**：内核引擎的每个操作返回 `Result<T, FsError>`，这里统一在
//!   出口处把错误码翻译成 errno，不存在“忘了检查返回值”的路径。
//!
//! # inode 号的三个区间
//!
//! ```text
//! 0 … 2^40        当前文件系统里的 inode（与内核引擎的编号相同，根目录 = 1）
//! 2^62 | n        挂载点里的虚拟节点：.rewind、.rewind/at、.rewind/status …
//! 2^63 | 槽位<<40 | n   历史视图里的 inode：.rewind/at/<时刻>/ 之下的一切
//! ```

use crate::fmt;
use crate::shared::*;
use crate::sys;
use fuser::{
    Errno as FErrno, FileAttr, FileHandle, FileType, Filesystem, FopenFlags, Generation, INodeNo, InitFlags, KernelConfig, OpenAccMode, OpenFlags, Owner,
    RenameFlags, ReplyAttr, ReplyCreate, ReplyData, ReplyDirectory, ReplyDirectoryPlus, ReplyEmpty, ReplyEntry, ReplyOpen, ReplyStatfs, ReplyWrite, Request,
    TimeOrNow, WriteFlags,
};
use rewind_core::fs::{Fs, SetAttr, Stat, RENAME_EXCHANGE, RENAME_NOREPLACE};
use rewind_core::state::Inval;
use rewind_core::types::*;
use rewind_core::wbuf::WriteBuf;
use std::collections::HashMap;
use std::ffi::OsStr;
use std::io;
use std::os::unix::ffi::OsStrExt;
use std::path::Path;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// 当前树的目录项 / 属性在内核里缓存多久。绕过内核的修改（恢复、撤销）会显式发失效通知，所以可以放心地长。
const TTL: Duration = Duration::from_secs(60);
/// 历史是不可变的，缓存可以更久。
const TTL_HISTORY: Duration = Duration::from_secs(300);
const TTL_VIRT: Duration = Duration::from_secs(1);

const VIRT_BIT: u64 = 1 << 62;
const V_DIR: u64 = VIRT_BIT | 1;
const V_AT: u64 = VIRT_BIT | 2;
const V_STATUS: u64 = VIRT_BIT | 3;
const V_LOG: u64 = VIRT_BIT | 4;
const V_ENDPOINT: u64 = VIRT_BIT | 5;
const V_README: u64 = VIRT_BIT | 6;
const VIRT_NAME: &[u8] = b".rewind";

const OP_LOOKUP: usize = 0;
const OP_GETATTR: usize = 1;
const OP_SETATTR: usize = 2;
const OP_READLINK: usize = 3;
const OP_MKNOD: usize = 4;
const OP_MKDIR: usize = 5;
const OP_UNLINK: usize = 6;
const OP_RMDIR: usize = 7;
const OP_SYMLINK: usize = 8;
const OP_RENAME: usize = 9;
const OP_LINK: usize = 10;
const OP_OPEN: usize = 11;
const OP_READ: usize = 12;
const OP_WRITE: usize = 13;
const OP_FLUSH: usize = 14;
const OP_RELEASE: usize = 15;
const OP_FSYNC: usize = 16;
const OP_READDIR: usize = 17;
const OP_CREATE: usize = 18;
pub const OP_COMMIT: usize = 19;
const OP_W_BUF: usize = 20;

const README: &str = "这是 RewindFS 的“时间机器”目录。\n\
\n\
  at/<时刻>/      那个时刻的整棵目录树（只读）。<时刻> 可以写成：\n\
                    5m  30s  2h  1d        相对现在往前\n\
                    @1042                  第 1042 号操作之后\n\
                    2026-12-01T16:00:00    某个具体时间\n\
                    16:30                  今天的 16:30\n\
                    <标签名>               rewind tag 打的标签\n\
                  例如：  ls .rewind/at/5m/      diff -r .rewind/at/10m/src src\n\
  status          容量、去重率、版本数\n\
  log             最近的操作记录（谁、何时、做了什么）\n\
  endpoint        守护进程的地址与访问令牌（rewind 命令行靠它找到守护进程）\n";

thread_local! {
    /// 每个 FUSE 工作线程一块可复用的读缓冲。
    static READ_BUF: std::cell::RefCell<Vec<u8>> = const { std::cell::RefCell::new(Vec::new()) };
}

enum Node {
    Live(Ino),
    View { slot: u32, seq: Seq, ino: Ino },
    Virt(u64),
}

pub struct RewindFs {
    pub sh: Arc<Shared>,
}

fn eno(e: FsError) -> FErrno {
    FErrno::from_i32(e.errno.code())
}
fn err_of<T>(errno: Errno) -> Result<T> {
    Err(FsError::new(errno))
}

fn systime(t: TimeNs) -> SystemTime {
    if t >= 0 {
        UNIX_EPOCH + Duration::from_nanos(t as u64)
    } else {
        UNIX_EPOCH - Duration::from_nanos(t.unsigned_abs())
    }
}
fn time_ns(t: SystemTime) -> TimeNs {
    match t.duration_since(UNIX_EPOCH) {
        Ok(d) => d.as_nanos() as i64,
        Err(e) => -(e.duration().as_nanos() as i64),
    }
}

fn file_type(k: Kind) -> FileType {
    match k {
        Kind::File => FileType::RegularFile,
        Kind::Dir => FileType::Directory,
        Kind::Symlink => FileType::Symlink,
        Kind::Fifo => FileType::NamedPipe,
        Kind::Socket => FileType::Socket,
        Kind::CharDev => FileType::CharDevice,
        Kind::BlockDev => FileType::BlockDevice,
    }
}

fn make_attr(fuse_ino: u64, st: &Stat) -> FileAttr {
    FileAttr {
        ino: INodeNo(fuse_ino),
        size: st.size,
        blocks: st.size.div_ceil(512),
        atime: systime(st.attr.atime),
        mtime: systime(st.attr.mtime),
        ctime: systime(st.attr.ctime),
        crtime: systime(st.attr.ctime),
        kind: file_type(st.kind),
        // 历史视图也如实报告当时的权限位（像 ZFS 的 .zfs/snapshot 一样）：`cp -a` 出来的副本权限正确；
        // 往历史里写会在各个操作的入口处得到 EROFS。
        perm: st.attr.mode as u16,
        // 已删除但仍被打开的文件如实报告 0（有的程序靠 st_nlink == 0 判断“我的文件被删了”）。
        nlink: st.nlink,
        uid: st.attr.uid,
        gid: st.attr.gid,
        rdev: st.attr.rdev,
        blksize: 4096,
        flags: 0,
    }
}

impl RewindFs {
    fn node(&self, ino: u64) -> Result<Node> {
        if ino & VIEW_BIT != 0 {
            let (slot, core) = split_view_ino(ino);
            let seq = self.sh.views.lock().unwrap().seq_of(slot).ok_or(FsError::new(Errno::ESTALE))?;
            Ok(Node::View { slot, seq, ino: core })
        } else if ino & VIRT_BIT != 0 {
            Ok(Node::Virt(ino))
        } else {
            Ok(Node::Live(ino))
        }
    }

    fn live(&self, ino: u64) -> Result<Ino> {
        match self.node(ino)? {
            Node::Live(i) => Ok(i),
            // 历史视图与虚拟目录都是只读的。
            _ => err_of(Errno::EROFS),
        }
    }

    fn ctx(&self, req: &Request, ids: Option<Owner>) -> Ctx {
        let actor = self.sh.actors.resolve(&self.sh, req.pid());
        let (uid, gid) = match ids {
            Some(o) => (o.uid, o.gid),
            None => (req.uid().unwrap_or(self.sh.cfg.owner_uid), req.gid().unwrap_or(self.sh.cfg.owner_gid)),
        };
        Ctx::new(sys::now_ns(), actor).with_ids(uid, gid)
    }

    /// 在写锁下执行一个变更操作，并把它产生的“缓存失效”交给通知线程。
    fn mutate<R>(&self, f: impl FnOnce(&mut Fs) -> Result<R>) -> Result<R> {
        let (res, invals) = {
            let mut fs = self.sh.fs_write();
            let res = f(&mut fs);
            (res, fs.take_invalidations())
        };
        self.sh.send_invals(invals);
        res
    }

    /// 当前树中一个 inode 的属性（叠加上尚未提交的写入）。
    fn live_attr(&self, ino: Ino) -> Result<FileAttr> {
        let overlay = self.sh.overlay(ino);
        let mut attr = make_attr(ino, &self.sh.fs_read().stat(ino, None)?);
        if let Some((size, mtime)) = overlay {
            attr.size = size;
            attr.blocks = size.div_ceil(512);
            attr.mtime = systime(mtime);
            attr.ctime = attr.mtime;
        }
        Ok(attr)
    }

    fn virt_content(&self, v: u64) -> Vec<u8> {
        match v {
            V_STATUS => fmt::status_text(&self.sh).into_bytes(),
            V_LOG => fmt::log_text(&self.sh, 100).into_bytes(),
            V_ENDPOINT => format!("{} token={}\n", self.sh.cfg.endpoint, self.sh.cfg.token).into_bytes(),
            V_README => README.as_bytes().to_vec(),
            _ => Vec::new(),
        }
    }

    fn virt_attr(&self, v: u64) -> FileAttr {
        let is_dir = v == V_DIR || v == V_AT;
        let size = if is_dir { 0 } else { self.virt_content(v).len() as u64 };
        let now = SystemTime::now();
        FileAttr {
            ino: INodeNo(v),
            size,
            blocks: size.div_ceil(512),
            atime: now,
            mtime: now,
            ctime: now,
            crtime: now,
            kind: if is_dir { FileType::Directory } else { FileType::RegularFile },
            perm: if is_dir {
                0o555
            } else if v == V_ENDPOINT {
                0o400
            } else {
                0o444
            },
            nlink: if is_dir { 2 } else { 1 },
            uid: self.sh.cfg.owner_uid,
            gid: self.sh.cfg.owner_gid,
            rdev: 0,
            blksize: 4096,
            flags: 0,
        }
    }

    fn attr_of(&self, fuse_ino: u64) -> Result<(FileAttr, Duration)> {
        match self.node(fuse_ino)? {
            Node::Live(i) => Ok((self.live_attr(i)?, TTL)),
            Node::View { seq, ino, .. } => Ok((make_attr(fuse_ino, &self.sh.fs_read().stat(ino, Some(seq))?), TTL_HISTORY)),
            Node::Virt(v) => Ok((self.virt_attr(v), TTL_VIRT)),
        }
    }

    /// 解析 `.rewind/at/<时刻>`：把时刻变成 seq，再给它分配一个视图槽位。
    fn view_root(&self, when: &[u8]) -> Result<FileAttr> {
        let when = std::str::from_utf8(when).map_err(|_| FsError::new(Errno::ENOENT))?;
        let fs = self.sh.fs_read();
        let seq = fs.resolve_when(when, sys::now_ns()).map_err(|_| FsError::new(Errno::ENOENT))?;
        let slot = self.sh.views.lock().unwrap().slot_for(seq).ok_or(FsError::new(Errno::ENOSPC))?;
        Ok(make_attr(view_ino(slot, ROOT_INO), &fs.stat(ROOT_INO, Some(seq))?))
    }

    /// 返回 (属性, 属性缓存时间, 目录项缓存时间)。
    fn do_lookup(&self, parent: u64, name: &[u8]) -> Result<(FileAttr, Duration, Duration)> {
        // 超长的名字不可能存在。像本地文件系统那样回答 ENAMETOOLONG 而不是 ENOENT：
        // 内核对 unlink / rename / open 都是先 LOOKUP，这里答错，上面的系统调用就跟着报错的错误码。
        if name.len() > NAME_MAX {
            return err_of(Errno::ENAMETOOLONG);
        }
        match self.node(parent)? {
            Node::Live(p) => {
                if p == ROOT_INO && name == VIRT_NAME {
                    return Ok((self.virt_attr(V_DIR), TTL_VIRT, TTL));
                }
                let ino = self.sh.fs_read().lookup(p, name, None)?;
                Ok((self.live_attr(ino)?, TTL, TTL))
            }
            Node::View { slot, seq, ino: p } => {
                let fs = self.sh.fs_read();
                let ino = fs.lookup(p, name, Some(seq))?;
                Ok((make_attr(view_ino(slot, ino), &fs.stat(ino, Some(seq))?), TTL_HISTORY, TTL_HISTORY))
            }
            Node::Virt(V_DIR) => {
                let v = match name {
                    b"at" => V_AT,
                    b"status" => V_STATUS,
                    b"log" => V_LOG,
                    b"endpoint" => V_ENDPOINT,
                    b"README" => V_README,
                    _ => return err_of(Errno::ENOENT),
                };
                Ok((self.virt_attr(v), TTL_VIRT, TTL))
            }
            // “5m” 这样的相对时刻每次都要重新解析，所以目录项不缓存。
            Node::Virt(V_AT) => Ok((self.view_root(name)?, TTL_HISTORY, Duration::ZERO)),
            Node::Virt(_) => err_of(Errno::ENOTDIR),
        }
    }

    fn reply_entry(&self, reply: ReplyEntry, res: Result<(FileAttr, Duration, Duration)>) {
        match res {
            Ok((attr, attr_ttl, entry_ttl)) => reply.entry_with_ttls(&attr_ttl, &entry_ttl, &attr, Generation(0)),
            Err(e) => reply.error(eno(e)),
        }
    }

    fn check_name(&self, parent: Ino, name: &[u8]) -> Result<()> {
        if parent == ROOT_INO && name == VIRT_NAME {
            return Err(FsError::with(Errno::EPERM, ".rewind is reserved"));
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    fn make_node(
        &self,
        req: &Request,
        parent: u64,
        name: &OsStr,
        kind: Kind,
        mode: u32,
        rdev: u32,
        target: Option<&[u8]>,
        owner: Owner,
    ) -> Result<(FileAttr, Duration, Duration)> {
        let parent = self.live(parent)?;
        self.check_name(parent, name.as_bytes())?;
        let ctx = self.ctx(req, Some(owner));
        let ino = self.mutate(|fs| fs.create(&ctx, parent, name.as_bytes(), kind, mode & 0o7777, rdev, target))?;
        Ok((self.live_attr(ino)?, TTL, TTL))
    }

    fn new_fh(&self) -> u64 {
        self.sh.next_fh.fetch_add(1, Ordering::Relaxed)
    }

    /// 登记一个可写句柄；`truncate` 对应 O_TRUNC。
    fn open_for_write(&self, ino: Ino, ctx: &Ctx, truncate: bool) -> Result<()> {
        let f = self.sh.file_or_insert(ino);
        let mut st = f.lock().unwrap();
        let fs = self.sh.fs_read();
        fs.check_write(ctx)?;
        if truncate {
            let size = fs.stat(ino, None)?.size;
            drop(fs);
            let wb = st.wbuf.get_or_insert_with(|| WriteBuf::new(size));
            let before = wb.dirty_bytes();
            wb.truncate(0);
            wb.mtime = Some(ctx.now);
            self.sh.track_dirty(before, wb.dirty_bytes());
            st.first_dirty.get_or_insert_with(Instant::now);
            st.last_write = Some(Instant::now());
            st.mtime = ctx.now;
            st.actor = ctx.actor;
            st.uid = ctx.uid;
            st.gid = ctx.gid;
        }
        st.writers += 1;
        Ok(())
    }

    /// 缓冲一次截断 / 扩展。文件没有被任何人以可写方式打开时立即提交。
    fn buffered_truncate(&self, ino: Ino, ctx: &Ctx, size: u64) -> Result<()> {
        if size > MAX_FILE_SIZE {
            return err_of(Errno::EFBIG);
        }
        let f = self.sh.file_or_insert(ino);
        let mut st = f.lock().unwrap();
        let base = {
            let fs = self.sh.fs_read();
            fs.check_write(ctx)?;
            let s = fs.stat(ino, None)?;
            match s.kind {
                Kind::Dir => return err_of(Errno::EISDIR),
                Kind::File => s.size,
                _ => return err_of(Errno::EINVAL),
            }
        };
        let wb = st.wbuf.get_or_insert_with(|| WriteBuf::new(base));
        let before = wb.dirty_bytes();
        wb.truncate(size);
        wb.mtime = Some(ctx.now);
        self.sh.track_dirty(before, wb.dirty_bytes());
        st.first_dirty.get_or_insert_with(Instant::now);
        st.last_write = Some(Instant::now());
        st.mtime = ctx.now;
        st.actor = ctx.actor;
        st.uid = ctx.uid;
        st.gid = ctx.gid;
        let res = if st.writers == 0 { self.sh.commit_locked(ino, &mut st, 0) } else { Ok(()) };
        drop(st);
        self.sh.forget_file_if_idle(ino);
        res
    }

    fn list_dir(&self, fuse_ino: u64) -> Result<Vec<DirEntry>> {
        let dot = |ino: u64| [DirEntry { ino, kind: Kind::Dir, name: b".".to_vec() }, DirEntry { ino, kind: Kind::Dir, name: b"..".to_vec() }];
        let mut out: Vec<DirEntry> = dot(fuse_ino).into();
        match self.node(fuse_ino)? {
            Node::Live(i) => {
                // 注意：根目录的列表里没有 .rewind —— 它“隐身但可达”，这样 cp -r、tar、find 不会一头扎进历史里。
                out.extend(self.sh.fs_read().readdir(i, None)?.into_iter().map(|e| DirEntry { ino: e.ino, kind: e.kind, name: e.name.to_vec() }));
            }
            Node::View { slot, seq, ino } => {
                out.extend(self.sh.fs_read().readdir(ino, Some(seq))?.into_iter().map(|e| DirEntry {
                    ino: view_ino(slot, e.ino),
                    kind: e.kind,
                    name: e.name.to_vec(),
                }));
            }
            Node::Virt(V_DIR) => {
                out.push(DirEntry { ino: V_AT, kind: Kind::Dir, name: b"at".to_vec() });
                for (v, name) in [(V_STATUS, "status"), (V_LOG, "log"), (V_ENDPOINT, "endpoint"), (V_README, "README")] {
                    out.push(DirEntry { ino: v, kind: Kind::File, name: name.as_bytes().to_vec() });
                }
            }
            Node::Virt(V_AT) => {
                // 可列出的只有标签；其余时刻写法（5m、@42…）直接访问即可。
                let tags: Vec<(String, Seq)> = self.sh.fs_read().state().tags.iter().map(|(k, v)| (k.clone(), v.0)).collect();
                let mut views = self.sh.views.lock().unwrap();
                for (name, seq) in tags {
                    if let Some(slot) = views.slot_for(seq) {
                        out.push(DirEntry { ino: view_ino(slot, ROOT_INO), kind: Kind::Dir, name: name.into_bytes() });
                    }
                }
            }
            Node::Virt(_) => return err_of(Errno::ENOTDIR),
        }
        Ok(out)
    }

    fn dir_entries(&self, ino: u64, fh: u64, offset: u64) -> Result<Arc<Vec<DirEntry>>> {
        if offset != 0 {
            if let Some(e) = self.sh.dirs.lock().unwrap().get(&fh).and_then(|h| h.entries.clone()) {
                return Ok(e);
            }
        }
        let list = Arc::new(self.list_dir(ino)?);
        self.sh.dirs.lock().unwrap().entry(fh).or_default().entries = Some(list.clone());
        Ok(list)
    }

    /// 写入者是谁：正常情况取请求里的 pid；由页缓存回写触发的写入（mmap）没有可靠的 pid，退回到打开文件的那个进程。
    fn writer_of(&self, req: &Request, fh: u64, cached: bool) -> (ActorId, u32, u32) {
        if cached || req.pid() == 0 {
            let actor = self.sh.handles.lock().unwrap().get(&fh).map(|h| h.actor).unwrap_or(0);
            (actor, self.sh.cfg.owner_uid, self.sh.cfg.owner_gid)
        } else {
            let actor = self.sh.actors.resolve(&self.sh, req.pid());
            (actor, req.uid().unwrap_or(self.sh.cfg.owner_uid), req.gid().unwrap_or(self.sh.cfg.owner_gid))
        }
    }
}

impl Filesystem for RewindFs {
    fn init(&mut self, _req: &Request, config: &mut KernelConfig) -> io::Result<()> {
        // 能力协商：只申请内核支持的那些。
        let mut wanted = vec![
            InitFlags::FUSE_ATOMIC_O_TRUNC,  // O_TRUNC 随 open 一起到达：“清空 + 写入”只产生一个版本
            InitFlags::FUSE_PARALLEL_DIROPS, // 同一目录下的 lookup / readdir 可并行
            InitFlags::FUSE_DO_READDIRPLUS,  // readdir 顺带返回属性，ls -l 不必逐个 lookup
            InitFlags::FUSE_READDIRPLUS_AUTO,
            InitFlags::FUSE_CACHE_SYMLINKS,
        ];
        // FUSE_AUTO_INVAL_DATA（内核发现 mtime 变了就丢弃页缓存）默认**不开**：
        // 内核自己在 write() 时更新的 mtime 与我们随后报告的 mtime 取自不同的时钟读数，几乎必然不相等，
        // 于是刚写进页缓存的数据会在下一次 getattr 时被整个丢掉、再从用户态读一遍。
        // 而所有“绕过内核”的修改（恢复、撤销、被拒绝的提交）我们都会显式发送失效通知，不需要内核去猜。
        if self.sh.cfg.auto_inval {
            wanted.push(InitFlags::FUSE_AUTO_INVAL_DATA);
        }
        let caps = config.capabilities();
        for flag in wanted {
            if caps.contains(flag) {
                let _ = config.add_capabilities(flag);
            }
        }
        // 注意：故意**不**开 FUSE_WRITEBACK_CACHE。开了以后写请求由内核回写线程发出，
        // 请求头里的 pid 不再是真正的写入者，进程级归因就失效了。
        let _ = config.set_max_write(1 << 20);
        let _ = config.set_max_readahead(1 << 20);
        let _ = config.set_max_background(64);
        Ok(())
    }

    fn destroy(&mut self) {
        self.sh.flush_all();
        let mut fs = self.sh.fs_write();
        if let Err(e) = fs.sync() {
            eprintln!("rewind: final sync failed: {e}");
        }
        // 日志较长时顺手做个检查点，下次挂载就不用重放整份日志。
        if fs.journal_bytes() > 4 << 20 {
            if let Err(e) = fs.checkpoint() {
                eprintln!("rewind: checkpoint failed: {e}");
            }
        }
    }

    fn lookup(&self, _req: &Request, parent: INodeNo, name: &OsStr, reply: ReplyEntry) {
        let _t = self.sh.perf.time(OP_LOOKUP);
        self.reply_entry(reply, self.do_lookup(parent.0, name.as_bytes()));
    }

    fn getattr(&self, _req: &Request, ino: INodeNo, _fh: Option<FileHandle>, reply: ReplyAttr) {
        let _t = self.sh.perf.time(OP_GETATTR);
        match self.attr_of(ino.0) {
            Ok((attr, ttl)) => reply.attr(&ttl, &attr),
            Err(e) => reply.error(eno(e)),
        }
    }

    fn setattr(
        &self,
        req: &Request,
        ino: INodeNo,
        mode: Option<u32>,
        uid: Option<u32>,
        gid: Option<u32>,
        size: Option<u64>,
        atime: Option<TimeOrNow>,
        mtime: Option<TimeOrNow>,
        _ctime: Option<SystemTime>,
        _fh: Option<FileHandle>,
        _crtime: Option<SystemTime>,
        _chgtime: Option<SystemTime>,
        _bkuptime: Option<SystemTime>,
        _flags: Option<fuser::BsdFileFlags>,
        _kill_suid_gid: bool,
        reply: ReplyAttr,
    ) {
        let _t = self.sh.perf.time(OP_SETATTR);
        let res = (|| -> Result<FileAttr> {
            let ino = self.live(ino.0)?;
            let ctx = self.ctx(req, None);
            if let Some(size) = size {
                self.buffered_truncate(ino, &ctx, size)?;
            }
            if mode.is_some() || uid.is_some() || gid.is_some() || atime.is_some() || mtime.is_some() {
                if mtime.is_some() {
                    // 显式设置的 mtime 不能被稍后的提交冲掉：先把未提交的数据提交了。
                    self.sh.commit(ino, 0)?;
                }
                let t = |v: Option<TimeOrNow>| {
                    v.map(|v| match v {
                        TimeOrNow::SpecificTime(t) => time_ns(t),
                        TimeOrNow::Now => ctx.now,
                    })
                };
                let a = SetAttr { mode: mode.map(|m| m & 0o7777), uid, gid, atime: t(atime), mtime: t(mtime) };
                self.mutate(|fs| fs.setattr(&ctx, ino, a))?;
            }
            self.live_attr(ino)
        })();
        match res {
            Ok(attr) => reply.attr(&TTL, &attr),
            Err(e) => reply.error(eno(e)),
        }
    }

    fn readlink(&self, _req: &Request, ino: INodeNo, reply: ReplyData) {
        let _t = self.sh.perf.time(OP_READLINK);
        let res = match self.node(ino.0) {
            Ok(Node::Live(i)) => self.sh.fs_read().readlink(i, None),
            Ok(Node::View { seq, ino, .. }) => self.sh.fs_read().readlink(ino, Some(seq)),
            Ok(Node::Virt(_)) => err_of(Errno::EINVAL),
            Err(e) => Err(e),
        };
        match res {
            Ok(t) => reply.data(&t),
            Err(e) => reply.error(eno(e)),
        }
    }

    fn mknod(&self, req: &Request, parent: INodeNo, name: &OsStr, mode: u32, _umask: u32, rdev: u32, owner: Owner, reply: ReplyEntry) {
        let _t = self.sh.perf.time(OP_MKNOD);
        let kind = match mode & libc::S_IFMT {
            libc::S_IFREG | 0 => Kind::File,
            libc::S_IFIFO => Kind::Fifo,
            libc::S_IFSOCK => Kind::Socket,
            libc::S_IFCHR => Kind::CharDev,
            libc::S_IFBLK => Kind::BlockDev,
            _ => return reply.error(FErrno::EINVAL),
        };
        self.reply_entry(reply, self.make_node(req, parent.0, name, kind, mode, rdev, None, owner));
    }

    fn mkdir(&self, req: &Request, parent: INodeNo, name: &OsStr, mode: u32, _umask: u32, owner: Owner, reply: ReplyEntry) {
        let _t = self.sh.perf.time(OP_MKDIR);
        self.reply_entry(reply, self.make_node(req, parent.0, name, Kind::Dir, mode, 0, None, owner));
    }

    fn symlink(&self, req: &Request, parent: INodeNo, link_name: &OsStr, target: &Path, owner: Owner, reply: ReplyEntry) {
        let _t = self.sh.perf.time(OP_SYMLINK);
        self.reply_entry(reply, self.make_node(req, parent.0, link_name, Kind::Symlink, 0o777, 0, Some(target.as_os_str().as_bytes()), owner));
    }

    fn unlink(&self, req: &Request, parent: INodeNo, name: &OsStr, reply: ReplyEmpty) {
        let _t = self.sh.perf.time(OP_UNLINK);
        let res = self.live(parent.0).and_then(|p| {
            let ctx = self.ctx(req, None);
            self.mutate(|fs| fs.unlink(&ctx, p, name.as_bytes(), false))
        });
        match res {
            Ok(()) => reply.ok(),
            Err(e) => reply.error(eno(e)),
        }
    }

    fn rmdir(&self, req: &Request, parent: INodeNo, name: &OsStr, reply: ReplyEmpty) {
        let _t = self.sh.perf.time(OP_RMDIR);
        let res = self.live(parent.0).and_then(|p| {
            let ctx = self.ctx(req, None);
            self.mutate(|fs| fs.unlink(&ctx, p, name.as_bytes(), true))
        });
        match res {
            Ok(()) => reply.ok(),
            Err(e) => reply.error(eno(e)),
        }
    }

    fn rename(
        &self,
        req: &Request,
        parent: INodeNo,
        name: &OsStr,
        newparent: INodeNo,
        newname: &OsStr,
        flags: RenameFlags,
        _owner: Option<Owner>,
        reply: ReplyEmpty,
    ) {
        let _t = self.sh.perf.time(OP_RENAME);
        let res = (|| -> Result<()> {
            let (p, np) = (self.live(parent.0)?, self.live(newparent.0)?);
            self.check_name(np, newname.as_bytes())?;
            let bits = flags.bits();
            if bits & !(libc::RENAME_NOREPLACE | libc::RENAME_EXCHANGE) != 0 {
                return err_of(Errno::EINVAL);
            }
            let mut f = 0;
            if bits & libc::RENAME_NOREPLACE != 0 {
                f |= RENAME_NOREPLACE;
            }
            if bits & libc::RENAME_EXCHANGE != 0 {
                f |= RENAME_EXCHANGE;
            }
            let ctx = self.ctx(req, None);
            self.mutate(|fs| fs.rename(&ctx, p, name.as_bytes(), np, newname.as_bytes(), f))
        })();
        match res {
            Ok(()) => reply.ok(),
            Err(e) => reply.error(eno(e)),
        }
    }

    fn link(&self, req: &Request, ino: INodeNo, newparent: INodeNo, newname: &OsStr, reply: ReplyEntry) {
        let _t = self.sh.perf.time(OP_LINK);
        let res = (|| {
            let (ino, np) = (self.live(ino.0)?, self.live(newparent.0)?);
            self.check_name(np, newname.as_bytes())?;
            let ctx = self.ctx(req, None);
            self.mutate(|fs| fs.link(&ctx, ino, np, newname.as_bytes()))?;
            Ok((self.live_attr(ino)?, TTL, TTL))
        })();
        self.reply_entry(reply, res);
    }

    fn open(&self, req: &Request, ino: INodeNo, flags: OpenFlags, _kill_suid_gid: bool, reply: ReplyOpen) {
        let _t = self.sh.perf.time(OP_OPEN);
        let writable = flags.acc_mode() != OpenAccMode::O_RDONLY;
        let res = (|| -> Result<(u64, FopenFlags)> {
            match self.node(ino.0)? {
                Node::Virt(v) => {
                    if writable {
                        return err_of(Errno::EROFS);
                    }
                    let fh = self.new_fh();
                    let content = Some(Arc::new(self.virt_content(v)));
                    self.sh.handles.lock().unwrap().insert(fh, Handle { ino: ino.0, writable: false, actor: 0, content });
                    // 内容是打开时现生成的：绕过页缓存，读到多少算多少。
                    Ok((fh, FopenFlags::FOPEN_DIRECT_IO))
                }
                Node::View { .. } => {
                    if writable {
                        return Err(FsError::with(Errno::EROFS, "history is read-only"));
                    }
                    let fh = self.new_fh();
                    self.sh.handles.lock().unwrap().insert(fh, Handle { ino: ino.0, writable: false, actor: 0, content: None });
                    Ok((fh, FopenFlags::FOPEN_KEEP_CACHE))
                }
                Node::Live(i) => {
                    let mut actor = 0;
                    if writable {
                        let ctx = self.ctx(req, None);
                        actor = ctx.actor;
                        self.open_for_write(i, &ctx, flags.0 & libc::O_TRUNC != 0)?;
                    }
                    let fh = self.new_fh();
                    self.sh.handles.lock().unwrap().insert(fh, Handle { ino: i, writable, actor, content: None });
                    Ok((fh, FopenFlags::FOPEN_KEEP_CACHE))
                }
            }
        })();
        match res {
            Ok((fh, fl)) => reply.opened(FileHandle(fh), fl),
            Err(e) => reply.error(eno(e)),
        }
    }

    fn read(&self, _req: &Request, ino: INodeNo, fh: FileHandle, offset: u64, size: u32, _flags: OpenFlags, _lock: Option<fuser::LockOwner>, reply: ReplyData) {
        let _t = self.sh.perf.time(OP_READ);
        let size = size as usize;
        let (core_ino, at) = match self.node(ino.0) {
            Err(e) => return reply.error(eno(e)),
            Ok(Node::Virt(_)) => {
                let content = self.sh.handles.lock().unwrap().get(&fh.0).and_then(|h| h.content.clone());
                return match content {
                    Some(c) => {
                        let start = (offset as usize).min(c.len());
                        reply.data(&c[start..(start + size).min(c.len())])
                    }
                    None => reply.error(FErrno::EIO),
                };
            }
            Ok(Node::View { seq, ino, .. }) => (ino, Some(seq)),
            Ok(Node::Live(i)) => {
                // 有未提交的写入时，读到的必须是“已提交内容 + 写缓冲”的叠加（read-your-writes）。
                if let Some(f) = self.sh.file(i) {
                    let st = f.lock().unwrap();
                    if let Some(wb) = st.wbuf.as_ref().filter(|w| w.is_dirty()) {
                        let res = {
                            let fs = self.sh.fs_read();
                            wb.read(offset, size, |off, buf| fs.read(i, None, off, buf).map(|_| ()))
                        };
                        drop(st);
                        return match res {
                            Ok(data) => reply.data(&data),
                            Err(e) => reply.error(eno(e)),
                        };
                    }
                }
                (i, None)
            }
        };
        // 常规路径：读进本线程复用的缓冲区（免得每个请求都向系统要一块新内存再清零），然后应答给内核。
        READ_BUF.with(|cell| {
            let mut buf = cell.borrow_mut();
            if buf.len() < size {
                buf.resize(size, 0);
            }
            // 文件系统的读锁只在取数据时持有，应答（写 /dev/fuse）时已经放开。
            let res = self.sh.fs_read().read(core_ino, at, offset, &mut buf[..size]);
            match res {
                Ok(n) => reply.data(&buf[..n]),
                Err(e) => reply.error(eno(e)),
            }
        });
    }

    fn write(
        &self,
        req: &Request,
        ino: INodeNo,
        fh: FileHandle,
        offset: u64,
        data: &[u8],
        write_flags: WriteFlags,
        _flags: OpenFlags,
        _lock: Option<fuser::LockOwner>,
        reply: ReplyWrite,
    ) {
        let _t = self.sh.perf.time(OP_WRITE);
        let res = (|| -> Result<()> {
            let ino = self.live(ino.0)?;
            if offset.saturating_add(data.len() as u64) > MAX_FILE_SIZE {
                return err_of(Errno::EFBIG);
            }
            let (actor, uid, gid) = self.writer_of(req, fh.0, write_flags.contains(WriteFlags::FUSE_WRITE_CACHE));
            let ctx = Ctx::new(sys::now_ns(), actor).with_ids(uid, gid);
            let f = self.sh.file_or_insert(ino);
            let mut st = f.lock().unwrap();
            {
                let fs = self.sh.fs_read();
                // 被 Guardian 熔断的作业：写入在这里就被拒绝（EROFS）。
                fs.check_write(&ctx)?;
                if st.wbuf.is_none() {
                    st.wbuf = Some(WriteBuf::new(fs.stat(ino, None)?.size));
                }
            }
            // 数据先进写缓冲；真正的分块、去重、压缩、落盘发生在提交时。
            let tb = self.sh.perf.time(OP_W_BUF);
            let wb = st.wbuf.as_mut().unwrap();
            let before = wb.dirty_bytes();
            wb.write(offset, data);
            wb.mtime = Some(ctx.now);
            let mine = wb.dirty_bytes();
            drop(tb);
            let total = self.sh.track_dirty(before, mine);
            let now = Instant::now();
            st.first_dirty.get_or_insert(now);
            st.last_write = Some(now);
            st.mtime = ctx.now;
            st.actor = actor;
            st.uid = uid;
            st.gid = gid;
            // 缓冲太大（这个文件超限，或者全局脏数据超限）：先提交一部分（标记为中间版本），把内存占用限制住。
            if mine >= self.sh.cfg.flush_bytes || (total >= self.sh.cfg.dirty_limit && mine >= 4 << 20) {
                let _c = self.sh.perf.time(OP_COMMIT);
                self.sh.commit_locked(ino, &mut st, FLAG_PARTIAL)?;
            }
            Ok(())
        })();
        match res {
            Ok(()) => reply.written(data.len() as u32),
            Err(e) => reply.error(eno(e)),
        }
    }

    fn flush(&self, _req: &Request, ino: INodeNo, fh: FileHandle, _lock_owner: fuser::LockOwner, reply: ReplyEmpty) {
        let _t = self.sh.perf.time(OP_FLUSH);
        // close() 时提交：一次“保存”恰好对应一个版本，而且提交失败能通过 close() 的返回值告诉应用。
        // 只有 O_TRUNC、还没写数据的情况留到后面（典型如 shell 的 `cmd > file`：shell 先打开并截断，随后才由 cmd 写入）。
        let writable = self.sh.handles.lock().unwrap().get(&fh.0).is_some_and(|h| h.writable);
        if writable && ino.0 & (VIEW_BIT | VIRT_BIT) == 0 {
            if let Some(f) = self.sh.file(ino.0) {
                let mut st = f.lock().unwrap();
                if st.wbuf.as_ref().is_some_and(|w| w.is_dirty() && w.written > 0) {
                    let _c = self.sh.perf.time(OP_COMMIT);
                    if let Err(e) = self.sh.commit_locked(ino.0, &mut st, 0) {
                        return reply.error(eno(e));
                    }
                }
            }
        }
        reply.ok();
    }

    fn release(&self, _req: &Request, ino: INodeNo, fh: FileHandle, _flags: OpenFlags, _lock_owner: Option<fuser::LockOwner>, _flush: bool, reply: ReplyEmpty) {
        let _t = self.sh.perf.time(OP_RELEASE);
        let handle = self.sh.handles.lock().unwrap().remove(&fh.0);
        if let Some(h) = handle.filter(|h| h.writable) {
            if let Some(f) = self.sh.file(h.ino) {
                let mut st = f.lock().unwrap();
                st.writers = st.writers.saturating_sub(1);
                if st.writers == 0 && st.dirty() {
                    let _c = self.sh.perf.time(OP_COMMIT);
                    if let Err(e) = self.sh.commit_locked(h.ino, &mut st, 0) {
                        eprintln!("rewind: commit on release of inode {} failed: {e}", h.ino);
                    }
                }
            }
            self.sh.forget_file_if_idle(h.ino);
        }
        let _ = ino;
        reply.ok();
    }

    fn fsync(&self, _req: &Request, ino: INodeNo, _fh: FileHandle, _datasync: bool, reply: ReplyEmpty) {
        let _t = self.sh.perf.time(OP_FSYNC);
        let res = (|| -> Result<()> {
            if let Ok(i) = self.live(ino.0) {
                self.sh.commit(i, 0)?;
            }
            // 先数据块、后日志（见内核引擎 Fs::sync 的说明）。
            self.sh.fs_write().sync()
        })();
        match res {
            Ok(()) => reply.ok(),
            Err(e) => reply.error(eno(e)),
        }
    }

    fn opendir(&self, _req: &Request, _ino: INodeNo, _flags: OpenFlags, reply: ReplyOpen) {
        let fh = self.new_fh();
        self.sh.dirs.lock().unwrap().insert(fh, DirHandle::default());
        reply.opened(FileHandle(fh), FopenFlags::empty());
    }

    fn readdir(&self, _req: &Request, ino: INodeNo, fh: FileHandle, offset: u64, mut reply: ReplyDirectory) {
        let _t = self.sh.perf.time(OP_READDIR);
        match self.dir_entries(ino.0, fh.0, offset) {
            Ok(entries) => {
                for (i, e) in entries.iter().enumerate().skip(offset as usize) {
                    if reply.add(INodeNo(e.ino), (i + 1) as u64, file_type(e.kind), OsStr::from_bytes(&e.name)) {
                        break;
                    }
                }
                reply.ok();
            }
            Err(e) => reply.error(eno(e)),
        }
    }

    fn readdirplus(&self, _req: &Request, ino: INodeNo, fh: FileHandle, offset: u64, mut reply: ReplyDirectoryPlus) {
        let _t = self.sh.perf.time(OP_READDIR);
        let entries = match self.dir_entries(ino.0, fh.0, offset) {
            Ok(e) => e,
            Err(e) => return reply.error(eno(e)),
        };
        // 先拍下“未提交写入”的快照（需要文件锁），再拿文件系统读锁 —— 顺序不能反。
        let dirty: HashMap<Ino, (u64, TimeNs)> = {
            let files: Vec<(Ino, Arc<std::sync::Mutex<FileState>>)> = self.sh.files.read().unwrap().iter().map(|(k, v)| (*k, v.clone())).collect();
            files
                .into_iter()
                .filter_map(|(ino, f)| f.lock().ok().and_then(|st| st.wbuf.as_ref().filter(|w| w.is_dirty()).map(|w| (ino, (w.size, st.mtime)))))
                .collect()
        };
        let node = self.node(ino.0);
        let fs = self.sh.fs_read();
        for (i, e) in entries.iter().enumerate().skip(offset as usize) {
            let dotted = e.name == b"." || e.name == b"..";
            let target = if dotted { ino.0 } else { e.ino };
            let (attr, ttl) = if target & VIEW_BIT != 0 {
                let (slot, core) = split_view_ino(target);
                let Some(seq) = self.sh.views.lock().unwrap().seq_of(slot) else { continue };
                match fs.stat(core, Some(seq)) {
                    Ok(st) => (make_attr(target, &st), TTL_HISTORY),
                    Err(_) => continue,
                }
            } else if target & VIRT_BIT != 0 {
                drop(fs);
                let a = (self.virt_attr(target), TTL_VIRT);
                // 虚拟目录很小，逐项处理即可。
                if reply.add(INodeNo(target), (i + 1) as u64, OsStr::from_bytes(&e.name), &a.1, &a.0, Generation(0)) {
                    return reply.ok();
                }
                return self.finish_virtual_readdirplus(entries, i + 1, ino.0, reply);
            } else {
                match fs.stat(target, None) {
                    Ok(st) => {
                        let mut a = make_attr(target, &st);
                        if let Some((size, mtime)) = dirty.get(&target) {
                            a.size = *size;
                            a.blocks = size.div_ceil(512);
                            a.mtime = systime(*mtime);
                        }
                        (a, TTL)
                    }
                    Err(_) => continue, // 快照之后被删掉了
                }
            };
            if reply.add(INodeNo(target), (i + 1) as u64, OsStr::from_bytes(&e.name), &ttl, &attr, Generation(0)) {
                break;
            }
        }
        let _ = node;
        reply.ok();
    }

    fn releasedir(&self, _req: &Request, _ino: INodeNo, fh: FileHandle, _flags: OpenFlags, reply: ReplyEmpty) {
        self.sh.dirs.lock().unwrap().remove(&fh.0);
        reply.ok();
    }

    fn fsyncdir(&self, _req: &Request, _ino: INodeNo, _fh: FileHandle, _datasync: bool, reply: ReplyEmpty) {
        match self.sh.fs_write().sync() {
            Ok(()) => reply.ok(),
            Err(e) => reply.error(eno(e)),
        }
    }

    fn statfs(&self, _req: &Request, _ino: INodeNo, reply: ReplyStatfs) {
        let (blocks, bfree, bavail, frsize) = sys::statvfs(&self.sh.cfg.store).unwrap_or((1 << 28, 1 << 27, 1 << 27, 4096));
        let scale = |n: u64| n.saturating_mul(frsize) / 4096;
        let files = self.sh.fs_read().state().inodes.len() as u64;
        reply.statfs(scale(blocks), scale(bfree), scale(bavail), files + (1 << 32), 1 << 32, 4096, NAME_MAX as u32, 4096);
    }

    fn create(&self, req: &Request, parent: INodeNo, name: &OsStr, mode: u32, _umask: u32, flags: i32, _kill_suid_gid: bool, owner: Owner, reply: ReplyCreate) {
        let _t = self.sh.perf.time(OP_CREATE);
        let res = (|| -> Result<(FileAttr, u64)> {
            let parent = self.live(parent.0)?;
            self.check_name(parent, name.as_bytes())?;
            let ctx = self.ctx(req, Some(owner));
            let created = self.mutate(|fs| fs.create(&ctx, parent, name.as_bytes(), Kind::File, mode & 0o7777, 0, None));
            let (ino, existed) = match created {
                Ok(i) => (i, false),
                // 查找与创建之间被别人抢先了：没要求 O_EXCL 就按“打开已有文件”处理。
                Err(e) if e.errno == Errno::EEXIST && flags & libc::O_EXCL == 0 => (self.sh.fs_read().lookup(parent, name.as_bytes(), None)?, true),
                Err(e) => return Err(e),
            };
            let writable = flags & libc::O_ACCMODE != libc::O_RDONLY;
            if writable {
                self.open_for_write(ino, &ctx, existed && flags & libc::O_TRUNC != 0)?;
            }
            let fh = self.new_fh();
            self.sh.handles.lock().unwrap().insert(fh, Handle { ino, writable, actor: ctx.actor, content: None });
            Ok((self.live_attr(ino)?, fh))
        })();
        match res {
            Ok((attr, fh)) => reply.created(&TTL, &attr, Generation(0), FileHandle(fh), FopenFlags::FOPEN_KEEP_CACHE),
            Err(e) => reply.error(eno(e)),
        }
    }

    fn fallocate(&self, req: &Request, ino: INodeNo, _fh: FileHandle, offset: u64, length: u64, mode: i32, reply: ReplyEmpty) {
        let res = (|| -> Result<()> {
            let ino = self.live(ino.0)?;
            if mode & !libc::FALLOC_FL_KEEP_SIZE != 0 {
                return err_of(Errno::ENOTSUP); // 打洞、清零等暂不支持
            }
            if mode & libc::FALLOC_FL_KEEP_SIZE != 0 {
                return Ok(()); // 只预留空间、不改大小：内容寻址存储里无事可做
            }
            let end = offset.saturating_add(length);
            let size = self.live_attr(ino)?.size;
            if end > size {
                let ctx = self.ctx(req, None);
                self.buffered_truncate(ino, &ctx, end)?;
            }
            Ok(())
        })();
        match res {
            Ok(()) => reply.ok(),
            Err(e) => reply.error(eno(e)),
        }
    }
}

impl RewindFs {
    fn finish_virtual_readdirplus(&self, entries: Arc<Vec<DirEntry>>, from: usize, dir: u64, mut reply: ReplyDirectoryPlus) {
        for (i, e) in entries.iter().enumerate().skip(from) {
            let target = if e.name == b"." || e.name == b".." { dir } else { e.ino };
            let Ok((attr, ttl)) = self.attr_of(target) else { continue };
            if reply.add(INodeNo(target), (i + 1) as u64, OsStr::from_bytes(&e.name), &ttl, &attr, Generation(0)) {
                break;
            }
        }
        reply.ok();
    }
}

/// 通知线程：把“缓存失效”逐条告诉内核。
pub fn notifier_loop(notifier: fuser::Notifier, rx: std::sync::mpsc::Receiver<Notice>) {
    for notice in rx {
        let inval = match notice {
            Notice::Inval(i) => i,
            Notice::Barrier(ack) => {
                // 排在这个回执点之前的通知都已经写进 /dev/fuse 并被内核处理完了。
                let _ = ack.send(());
                continue;
            }
        };
        let res = match &inval {
            Inval::Inode(ino) => notifier.inval_inode(INodeNo(*ino), 0, 0),
            Inval::Entry(parent, name) => notifier.inval_entry(INodeNo(*parent), OsStr::from_bytes(name)),
        };
        // ENOENT 表示内核本来就没有缓存这一项，属于正常情况。
        if let Err(e) = res {
            if e.raw_os_error() != Some(libc::ENOENT) && e.raw_os_error() != Some(libc::ENOTDIR) {
                eprintln!("rewind: cache invalidation {inval:?} failed: {e}");
            }
        }
    }
}

//! 文件系统引擎：把块仓库、元数据状态机、事务日志和 Guardian 组装成一个文件系统。
//!
//! # 并发模型
//!
//! - **读**（`lookup` / `stat` / `readdir` / `read` …）只需要 `&self`，可以任意并行；
//! - **写**分两步：
//!   1. [`Fs::prepare_write`]（`&self`）：重分块、算哈希、压缩、把新块追加进段文件 ——
//!      所有耗时的工作都在这一步，多个文件、同一文件的多个逻辑区都可以并行；
//!   2. [`Fs::commit_write`]（`&mut self`）：检查“基于的版本”没变（乐观并发），
//!      然后只做一次元数据更新和一条日志追加，微秒级。
//!
//! 宿主（FUSE 适配层）用一把读写锁包住 `Fs`：第 1 步拿读锁，第 2 步拿写锁。
//! 于是耗时的数据处理从不阻塞别的请求，真正互斥的只有极短的提交。
//!
//! # 事务
//!
//! 每个修改操作都经过 [`Fs::txn`]：先全部校验，再逐条执行原语（同时记录下来），
//! 最后把整个事务追加进日志。日志写入失败时文件系统转为只读（与 ext4 的
//! `errors=remount-ro` 同理），避免内存状态与磁盘状态分叉。

use crate::backend::Backend;
use crate::cdc::ChunkParams;
use crate::chunkstore::{ChunkStore, StoreOptions};
use crate::entropy::{sniff, Magic};
use crate::guardian::{AlertState, GuardConfig, GuardMode, Guardian, Observation};
use crate::journal::{self, JRec, Journal};
use crate::state::*;
use crate::types::*;
use crate::wbuf::{rechunk_region, WriteBuf};
use crate::REGION_SIZE;
use std::collections::BTreeSet;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

#[derive(Clone, Debug)]
pub struct Options {
    pub chunk: ChunkParams,
    pub compress: bool,
    pub cache_bytes: usize,
    pub segment_max: u64,
    /// 提交时用于并行处理逻辑区的线程数。
    pub threads: usize,
    pub guard_mode: GuardMode,
    pub guard: GuardConfig,
    /// 新建文件系统时根目录的属主。
    pub root_uid: u32,
    pub root_gid: u32,
    /// 本地时区相对 UTC 的偏移（秒），用于解析 `16:30`、`2026-12-01T16:00` 这类不带时区的时刻。
    pub tz_offset_secs: i32,
}

impl Default for Options {
    fn default() -> Self {
        Options {
            chunk: ChunkParams::DEFAULT,
            compress: true,
            cache_bytes: 256 << 20,
            segment_max: 256 << 20,
            threads: 4,
            guard_mode: GuardMode::Freeze,
            guard: GuardConfig::default(),
            root_uid: 0,
            root_gid: 0,
            tz_offset_secs: 8 * 3600,
        }
    }
}

/// `stat` 的结果。
#[derive(Clone, Copy, Debug)]
pub struct Stat {
    pub ino: Ino,
    pub kind: Kind,
    pub size: u64,
    pub nlink: u32,
    pub attr: Attr,
    /// 该 inode 的版本数。
    pub versions: u32,
    /// 这个状态所属版本的 seq。
    pub seq: Seq,
}

#[derive(Clone, Debug)]
pub struct DirItem {
    pub name: Name,
    pub ino: Ino,
    pub kind: Kind,
}

/// [`Fs::prepare_write`] 的产物：新块已经落盘，只差一次元数据提交。
pub struct Prepared {
    pub ino: Ino,
    base: Content,
    pub size: u64,
    regions: Vec<(u32, Vec<ChunkRef>)>,
    pub size_before: u64,
    pub written: u64,
    pub new_bytes: u64,
    pub entropy: Option<f32>,
    pub shared: Option<f32>,
    stored_entropy: u8,
    mtime: Option<TimeNs>,
    magic: Magic,
    old_magic: Magic,
    old_entropy: Option<f32>,
    /// 开始准备时块仓库的回收代数（见 [`ChunkStore::removals`]）。
    store_gen: u64,
}

#[derive(Clone, Copy, Debug)]
pub struct CommitInfo {
    pub seq: Seq,
    pub size: u64,
    pub new_bytes: u64,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct SetAttr {
    pub mode: Option<u32>,
    pub uid: Option<u32>,
    pub gid: Option<u32>,
    pub atime: Option<TimeNs>,
    pub mtime: Option<TimeNs>,
}

pub const RENAME_NOREPLACE: u32 = 1;
pub const RENAME_EXCHANGE: u32 = 2;

pub(crate) struct ObsExtra {
    pub parent: Ino,
    pub old_entropy: Option<f32>,
    pub old_magic: Magic,
    pub new_magic: Magic,
    pub replaced: bool,
}

/// 正在执行的事务。原语一经 `exec` 立即作用于状态并被记录。
pub(crate) struct Tx<'a> {
    pub st: &'a mut State,
    pub head: TxnHead,
    pub prims: Vec<Prim>,
    pub sum: Summary,
    pub inval: Vec<Inval>,
    pub obs: Option<ObsExtra>,
}

impl Tx<'_> {
    pub fn exec(&mut self, p: Prim) -> Result<()> {
        self.st.apply_prim(&self.head, &p, &mut self.inval)?;
        self.prims.push(p);
        Ok(())
    }
}

pub struct Fs {
    pub(crate) st: State,
    pub(crate) store: ChunkStore,
    pub(crate) backend: Arc<dyn Backend>,
    pub(crate) journal: Journal,
    pub opts: Options,
    pub guard: Guardian,
    pub(crate) failed: Option<String>,
    pub(crate) inval: Vec<Inval>,
    pub(crate) pending_rollback: Option<u32>,
}

pub(crate) fn check_name(name: &[u8]) -> Result<()> {
    if name.is_empty() || name == b"." || name == b".." || name.contains(&b'/') || name.contains(&0) {
        return err(Errno::EINVAL);
    }
    if name.len() > NAME_MAX {
        return err(Errno::ENAMETOOLONG);
    }
    Ok(())
}

pub(crate) fn join_path(dir: &str, name: &[u8]) -> String {
    let name = String::from_utf8_lossy(name);
    if dir == "/" {
        format!("/{name}")
    } else {
        format!("{dir}/{name}")
    }
}

impl Fs {
    /// 打开（或新建）一个文件系统。`now` 仅在新建时用作根目录的时间戳。
    pub fn open(backend: Arc<dyn Backend>, opts: Options, now: TimeNs) -> Result<Fs> {
        let store = ChunkStore::open(backend.clone(), StoreOptions { compress: opts.compress, segment_max: opts.segment_max, cache_bytes: opts.cache_bytes })?;
        let objects = backend.list()?;
        // 选定要采用的 epoch。一个 epoch 可用的条件是：有它的检查点，或者它是最初的那份日志
        // （里面有创世记录）。“只有日志、没有检查点”的更高 epoch 是切换检查点时中断留下的空壳，
        // 绝不能采用 —— 否则会把一个有数据的仓库当成空的。
        let journals: Vec<u32> = objects.iter().filter_map(|(n, _)| journal::parse_epoch(n, "journal-", ".log")).collect();
        let ckpts: Vec<u32> = objects.iter().filter_map(|(n, _)| journal::parse_epoch(n, "checkpoint-", ".ckpt")).collect();
        let epoch = ckpts.iter().max().copied().or_else(|| journals.iter().min().copied()).unwrap_or(0);
        let mut guard = Guardian::new(opts.guard_mode, opts.guard);
        let mut opts = opts;
        let mut st: Option<State> = None;
        if ckpts.contains(&epoch) {
            let (state, chunk, alerts) = crate::gc::load_checkpoint(&*backend, epoch)?;
            st = Some(state);
            opts.chunk = chunk;
            for a in alerts {
                guard.restore_alert(a);
            }
        }
        let (recs, ends) = Journal::read(&*backend, epoch)?;
        let mut valid_len = 0u64;
        'replay: for (i, rec) in recs.iter().enumerate() {
            match rec {
                JRec::Genesis { time, uid, gid, region_size, chunk_min, chunk_avg, chunk_max } => {
                    if *region_size as usize != REGION_SIZE {
                        return Err(FsError::with(Errno::EINVAL, "store was created with a different region size"));
                    }
                    if st.is_none() {
                        st = Some(State::new(*time, *uid, *gid));
                        opts.chunk = ChunkParams::new(*chunk_min as usize, *chunk_avg as usize, *chunk_max as usize);
                    }
                }
                JRec::Txn(txn) => {
                    let Some(s) = st.as_mut() else { break 'replay };
                    if txn.head.seq <= s.head {
                        // 已包含在检查点里
                    } else {
                        // 日志记录完好，但它引用的块不在仓库里。两种可能：
                        //  - 掉电时块没来得及落盘（先写块、后写日志，但两者都还没 fsync）：这条事务从未被确认过，
                        //    从这里起全部丢弃，恢复出的状态是已提交历史的一个前缀；
                        //  - 块落过盘，后来在段中间坏掉了（位翻转），打开时被跳过：这是介质损坏，不是掉电。
                        //    此时若照样截断，一个比特就会连带丢掉它之后的全部事务。所以照常重放：
                        //    只有引用了坏块的那个文件版本读不出来（EIO，fsck 会报告），别的毫发无损。
                        let missing = txn.prims.iter().any(|p| match p {
                            Prim::SetContent { regions, .. } => regions.iter().flat_map(|(_, c)| c).any(|c| !store.contains(&c.hash)),
                            _ => false,
                        });
                        if missing && store.damaged_at_open() == 0 {
                            break 'replay;
                        }
                        s.apply_txn(txn)?;
                    }
                }
                JRec::Actor(a) => {
                    if let Some(s) = st.as_mut() {
                        s.add_actor(a.clone());
                    }
                }
                JRec::Alert(a) => guard.restore_alert(a.clone()),
                JRec::AlertState { id, state } => {
                    guard.set_alert_state(*id, AlertState::from_u8(*state));
                }
            }
            valid_len = ends[i];
        }
        let (st, journal) = match st {
            Some(st) => (st, Journal::open(backend.clone(), epoch, valid_len)?),
            None => {
                // 读不出创世记录。只有全新的（空的）数据目录才允许初始化；
                // 已经有数据的仓库宁可报错，也不能悄悄当成空的重新开始。
                if objects.iter().any(|(n, _)| n.starts_with("chunks-") || n.starts_with("checkpoint-")) {
                    return Err(FsError::with(Errno::EIO, "store contains data but its journal has no genesis record; refusing to re-initialize it"));
                }
                let mut j = Journal::open(backend.clone(), epoch, 0)?;
                j.append(&journal::genesis(now, opts.root_uid, opts.root_gid, &opts.chunk))?;
                // 创世记录先落盘，再允许写入任何数据。
                j.sync()?;
                (State::new(now, opts.root_uid, opts.root_gid), j)
            }
        };
        // 状态已经成功恢复，现在才清理不属于当前 epoch 的日志 / 检查点：
        // 更早的已被当前检查点完全取代，更晚的是中断的切换留下的空壳。
        for (name, _) in &objects {
            let e = journal::parse_epoch(name, "journal-", ".log").or_else(|| journal::parse_epoch(name, "checkpoint-", ".ckpt"));
            if e.is_some_and(|e| e != epoch) {
                backend.remove(name)?;
            }
        }
        Ok(Fs { st, store, backend, journal, opts, guard, failed: None, inval: Vec::new(), pending_rollback: None })
    }

    /// 纯内存文件系统（测试与浏览器演示用）。
    pub fn in_memory(opts: Options, now: TimeNs) -> Fs {
        Fs::open(Arc::new(crate::backend::MemBackend::new()), opts, now).expect("in-memory open cannot fail")
    }

    pub fn head(&self) -> Seq {
        self.st.head
    }
    pub fn state(&self) -> &State {
        &self.st
    }
    pub fn store(&self) -> &ChunkStore {
        &self.store
    }
    pub fn journal_bytes(&self) -> u64 {
        self.journal.bytes
    }

    /// 取走待通知内核失效的缓存项（恢复 / 撤销之后调用）。
    pub fn take_invalidations(&mut self) -> Vec<Inval> {
        std::mem::take(&mut self.inval)
    }

    /// 把数据与日志刷到稳定存储。顺序很重要：**先数据块，后日志** ——
    /// 日志里的事务引用数据块，反过来会出现“日志说有，块却没了”。
    pub fn sync(&mut self) -> Result<()> {
        self.store.sync()?;
        self.journal.sync()
    }

    /// 文件系统是否还能接受修改（出过 I/O 错误之后转为只读）。
    fn check_alive(&self) -> Result<()> {
        match &self.failed {
            Some(msg) => Err(FsError::with(Errno::EROFS, format!("filesystem is read-only after an I/O error: {msg}"))),
            None => Ok(()),
        }
    }

    /// 这个操作者现在是否允许修改文件系统（文件系统未转只读、所在作业未被 Guardian 熔断）。
    pub fn check_write(&self, ctx: &Ctx) -> Result<()> {
        self.check_alive()?;
        // 操作者所在的作业、或者任何一层把它包在里面的作业被熔断，它都不能写。
        if self.guard.any_frozen() {
            if let Some(scope) = self.guard.frozen_scope(&self.st.scopes(ctx.actor)) {
                let id = self.guard.alert_of(scope).unwrap_or(0);
                return Err(FsError::with(Errno::EROFS, format!("actor frozen by guardian (alert #{id})")));
            }
        }
        Ok(())
    }

    /// 这个操作者现在是否被 Guardian 熔断（它自己的作业，或者外层的某个作业）。
    pub fn is_frozen(&self, actor: ActorId) -> bool {
        self.guard.any_frozen() && self.guard.frozen_scope(&self.st.scopes(actor)).is_some()
    }

    /// 执行一个事务。闭包必须先完成所有校验再调用 `exec`。
    pub(crate) fn txn<R>(&mut self, ctx: &Ctx, kind: OpKind, f: impl FnOnce(&mut Tx) -> Result<R>) -> Result<(R, Seq)> {
        // 恢复、撤销、打标签只能经由控制接口（命令行 / 仪表盘 / API）发起，文件接口上发不出这些操作 ——
        // 它们是用户明确的决定，是“补救措施”本身，不受熔断限制。否则被熔断的 shell 连回滚都做不了。
        if matches!(kind, OpKind::Restore | OpKind::Undo | OpKind::Tag) {
            self.check_alive()?;
        } else {
            self.check_write(ctx)?;
        }
        let head = TxnHead { seq: self.st.head + 1, time: ctx.now.max(self.st.last_time), actor: ctx.actor, kind };
        let mut tx = Tx { st: &mut self.st, head, prims: Vec::new(), sum: Summary::new(0, String::new()), inval: Vec::new(), obs: None };
        let out = match f(&mut tx) {
            Ok(v) => v,
            Err(e) => {
                if !tx.prims.is_empty() {
                    // 不应发生：事务执行到一半失败，内存状态已不可信。
                    self.failed = Some(format!("transaction aborted midway: {e}"));
                }
                return Err(e);
            }
        };
        let Tx { prims, mut sum, inval, obs, .. } = tx;

        // Guardian 在提交路径上观察这次操作。
        let mut new_alert = None;
        if let Some(x) = obs {
            let scopes = self.st.scopes(ctx.actor);
            let verdict = self.guard.observe(&Observation {
                seq: head.seq,
                time: head.time,
                scopes: &scopes,
                kind,
                ino: sum.ino,
                parent: x.parent,
                path: &sum.path,
                size_before: sum.size_before,
                size_after: sum.size_after,
                written: sum.bytes,
                entropy: entropy_from_u8(sum.entropy),
                shared: ratio_from_u8(sum.shared),
                old_entropy: x.old_entropy,
                old_magic: x.old_magic,
                new_magic: x.new_magic,
                replaced: x.replaced,
            });
            if verdict.suspicious {
                sum.flags |= FLAG_SUSPICIOUS;
            }
            if verdict.new_alert {
                new_alert = verdict.alert.clone();
            }
            if verdict.rollback {
                self.pending_rollback = verdict.alert.as_ref().map(|a| a.id);
            }
        }

        self.st.finish_txn(&head, &sum);
        if matches!(kind, OpKind::Restore | OpKind::Undo) {
            // 同一个目录下恢复一千个文件，会产生一千条“这个目录的属性变了”：去重后再交给宿主。
            let mut seen = std::collections::HashSet::new();
            self.inval.extend(inval.into_iter().filter(|i| seen.insert(i.clone())));
        }
        let mut res = self.journal.append(&JRec::Txn(Txn { head, prims, sum }));
        if let (Ok(()), Some(a)) = (&res, new_alert) {
            res = self.journal.append(&JRec::Alert(a));
        }
        if let Err(e) = res {
            self.failed = Some(e.message());
            return Err(e);
        }
        Ok((out, head.seq))
    }

    // ───────────────────────────── 读 ─────────────────────────────

    pub fn lookup(&self, parent: Ino, name: &[u8], at: Option<Seq>) -> Result<Ino> {
        self.st.lookup(parent, name, at)
    }

    pub fn stat(&self, ino: Ino, at: Option<Seq>) -> Result<Stat> {
        let inode = self.st.inode(ino)?;
        let v = inode.version_at(at).ok_or(FsError::new(Errno::ENOENT))?;
        Ok(Stat { ino, kind: inode.kind, size: v.size, nlink: v.nlink, attr: v.attr, versions: inode.versions.len() as u32, seq: v.seq })
    }

    pub fn readdir(&self, ino: Ino, at: Option<Seq>) -> Result<Vec<DirItem>> {
        let list = self.st.list(ino, at)?;
        Ok(list.into_iter().filter_map(|(name, ino)| self.st.inodes.get(&ino).map(|i| DirItem { name, ino, kind: i.kind })).collect())
    }

    pub fn readlink(&self, ino: Ino, at: Option<Seq>) -> Result<Arc<[u8]>> {
        match &self.st.version_at(ino, at)?.content {
            Content::Symlink(t) => Ok(t.clone()),
            _ => err(Errno::EINVAL),
        }
    }

    /// 读取已提交的文件内容，返回读到的字节数（到文件末尾为止）。
    pub fn read(&self, ino: Ino, at: Option<Seq>, off: u64, buf: &mut [u8]) -> Result<usize> {
        let inode = self.st.inode(ino)?;
        let v = inode.version_at(at).ok_or(FsError::new(Errno::ENOENT))?;
        let map = match &v.content {
            Content::File(m) => m,
            _ if inode.kind == Kind::Dir => return err(Errno::EISDIR),
            _ => return err(Errno::EINVAL),
        };
        if off >= v.size {
            return Ok(0);
        }
        let n = (buf.len() as u64).min(v.size - off) as usize;
        self.read_map(map, off, &mut buf[..n])?;
        Ok(n)
    }

    pub(crate) fn read_map(&self, map: &FileMap, off: u64, buf: &mut [u8]) -> Result<()> {
        const R: u64 = REGION_SIZE as u64;
        let end = off + buf.len() as u64;
        let mut pos = off;
        while pos < end {
            let ri = (pos / R) as usize;
            let rstart = ri as u64 * R;
            let rend = end.min(rstart + R);
            // 区内偏移：这一轮要读 [p, part_end)。
            let mut p = (pos - rstart) as u32;
            let part_end = (rend - rstart) as u32;
            if let Some(Some(region)) = map.regions.get(ri) {
                let stop = part_end.min(region.covered());
                if p < stop {
                    let mut ci = region.chunk_at(p);
                    while p < stop {
                        let cs = region.start_of(ci);
                        let ce = region.ends[ci].min(stop);
                        let data = self.store.get(&region.chunks[ci].hash)?;
                        if data.len() != region.chunks[ci].len as usize {
                            return Err(FsError::with(Errno::EIO, "chunk length mismatch"));
                        }
                        let dst = (rstart + p as u64 - off) as usize;
                        buf[dst..dst + (ce - p) as usize].copy_from_slice(&data[(p - cs) as usize..(ce - cs) as usize]);
                        p = ce;
                        ci += 1;
                    }
                }
            }
            // 空洞：没有数据块覆盖的部分读出为 0。
            if p < part_end {
                let a = (rstart + p as u64 - off) as usize;
                let b = (rend - off) as usize;
                buf[a..b].fill(0);
            }
            pos = rend;
        }
        Ok(())
    }

    /// 读出整个文件（小文件 / 测试 / API 用）。
    pub fn read_all(&self, ino: Ino, at: Option<Seq>) -> Result<Vec<u8>> {
        let size = self.stat(ino, at)?.size as usize;
        let mut buf = vec![0u8; size];
        self.read(ino, at, 0, &mut buf)?;
        Ok(buf)
    }

    // ───────────────────────────── 命名空间操作 ─────────────────────────────

    /// 创建文件 / 目录 / 符号链接 / 特殊文件。
    #[allow(clippy::too_many_arguments)]
    pub fn create(&mut self, ctx: &Ctx, parent: Ino, name: &[u8], kind: Kind, mode: u32, rdev: u32, target: Option<&[u8]>) -> Result<Ino> {
        check_name(name)?;
        let op = match kind {
            Kind::Dir => OpKind::Mkdir,
            Kind::Symlink => OpKind::Symlink,
            _ => OpKind::Create,
        };
        let (ino, _) = self.txn(ctx, op, |tx| {
            let p = tx.st.inode(parent)?;
            let pv = p.latest();
            let d = p.dir()?;
            if pv.nlink == 0 {
                return err(Errno::ENOENT);
            }
            if d.live.contains_key(name) {
                return err(Errno::EEXIST);
            }
            if kind == Kind::Symlink && target.is_none_or(|t| t.is_empty() || t.len() > 4096) {
                return err(Errno::EINVAL);
            }
            let mut mode = mode & 0o7777;
            let mut gid = ctx.gid;
            // setgid 目录：新文件继承目录的属组，新子目录还继承 setgid 位。
            if pv.attr.mode & 0o2000 != 0 {
                gid = pv.attr.gid;
                if kind == Kind::Dir {
                    mode |= 0o2000;
                }
            }
            let ino = tx.st.next_ino;
            let t = tx.head.time;
            let attr = Attr { mode, uid: ctx.uid, gid, rdev, atime: t, mtime: t, ctime: t };
            tx.sum = Summary::new(ino, join_path(&tx.st.path_of(parent, None), name));
            tx.sum.size_after = target.map(|t| t.len() as u64).unwrap_or(0);
            tx.exec(Prim::NewInode { ino, kind, attr, target: target.map(|t| t.to_vec()) })?;
            tx.exec(Prim::Link { parent, name: name.to_vec(), ino })?;
            Ok(ino)
        })?;
        Ok(ino)
    }

    pub fn link(&mut self, ctx: &Ctx, ino: Ino, new_parent: Ino, new_name: &[u8]) -> Result<()> {
        check_name(new_name)?;
        self.txn(ctx, OpKind::Link, |tx| {
            let inode = tx.st.inode(ino)?;
            if inode.kind == Kind::Dir {
                return err(Errno::EPERM);
            }
            if inode.latest().nlink == 0 {
                return err(Errno::ENOENT);
            }
            let p = tx.st.inode(new_parent)?;
            if p.latest().nlink == 0 {
                return err(Errno::ENOENT);
            }
            if p.dir()?.live.contains_key(new_name) {
                return err(Errno::EEXIST);
            }
            tx.sum = Summary::new(ino, tx.st.path_of(ino, None));
            tx.sum.path2 = Some(join_path(&tx.st.path_of(new_parent, None), new_name));
            tx.sum.size_before = inode.latest().size;
            tx.sum.size_after = tx.sum.size_before;
            tx.exec(Prim::Link { parent: new_parent, name: new_name.to_vec(), ino })
        })?;
        Ok(())
    }

    /// 删除一个目录项。`dir = true` 对应 `rmdir`。
    pub fn unlink(&mut self, ctx: &Ctx, parent: Ino, name: &[u8], dir: bool) -> Result<()> {
        let op = if dir { OpKind::Rmdir } else { OpKind::Unlink };
        self.txn(ctx, op, |tx| {
            let ino = tx.st.lookup(parent, name, None)?;
            let inode = tx.st.inode(ino)?;
            match (dir, inode.kind == Kind::Dir) {
                (true, false) => return err(Errno::ENOTDIR),
                (false, true) => return err(Errno::EISDIR),
                (true, true) if !inode.dir()?.live.is_empty() => return err(Errno::ENOTEMPTY),
                _ => {}
            }
            let v = inode.latest();
            tx.sum = Summary::new(ino, join_path(&tx.st.path_of(parent, None), name));
            tx.sum.size_before = v.size;
            tx.obs = Some(ObsExtra {
                parent,
                old_entropy: entropy_from_u8(v.entropy),
                old_magic: Magic::from_u8(v.magic),
                new_magic: Magic::Unknown,
                replaced: false,
            });
            tx.exec(Prim::Unlink { parent, name: name.to_vec() })
        })?;
        self.run_pending_rollback(ctx.now);
        Ok(())
    }

    /// `ancestor` 是否是 `ino` 自己或它（当前）的祖先目录。
    fn is_ancestor(st: &State, ancestor: Ino, mut ino: Ino) -> bool {
        for _ in 0..4096 {
            if ino == ancestor {
                return true;
            }
            if ino == ROOT_INO {
                return false;
            }
            match st.inodes.get(&ino).and_then(|i| i.links.iter().rev().find(|l| l.died == SEQ_LIVE)) {
                Some(l) => ino = l.parent,
                None => return false,
            }
        }
        false
    }

    pub fn rename(&mut self, ctx: &Ctx, parent: Ino, name: &[u8], new_parent: Ino, new_name: &[u8], flags: u32) -> Result<()> {
        check_name(new_name)?;
        if flags & !(RENAME_NOREPLACE | RENAME_EXCHANGE) != 0 || flags == RENAME_NOREPLACE | RENAME_EXCHANGE {
            return err(Errno::EINVAL);
        }
        if parent == new_parent && name == new_name {
            self.st.lookup(parent, name, None)?;
            return Ok(());
        }
        // 两个名字指向同一个 inode（硬链接）时 POSIX 规定什么也不做。
        if let (Ok(a), Ok(b)) = (self.st.lookup(parent, name, None), self.st.lookup(new_parent, new_name, None)) {
            if a == b && flags & RENAME_EXCHANGE == 0 {
                return Ok(());
            }
        }
        self.txn(ctx, OpKind::Rename, |tx| {
            let st = &*tx.st;
            let src = st.lookup(parent, name, None)?;
            let src_inode = st.inode(src)?;
            let np = st.inode(new_parent)?;
            np.dir()?;
            if np.latest().nlink == 0 {
                return err(Errno::ENOENT);
            }
            let dst = st.lookup(new_parent, new_name, None).ok();
            // 不能把目录移进它自己的子树。
            if src_inode.kind == Kind::Dir && Self::is_ancestor(st, src, new_parent) {
                return err(Errno::EINVAL);
            }
            let exchange = flags & RENAME_EXCHANGE != 0;
            match dst {
                Some(_) if flags & RENAME_NOREPLACE != 0 => return err(Errno::EEXIST),
                None if exchange => return err(Errno::ENOENT),
                Some(d) => {
                    let dst_inode = st.inode(d)?;
                    if exchange {
                        if dst_inode.kind == Kind::Dir && Self::is_ancestor(st, d, parent) {
                            return err(Errno::EINVAL);
                        }
                    } else {
                        match (src_inode.kind == Kind::Dir, dst_inode.kind == Kind::Dir) {
                            (true, false) => return err(Errno::ENOTDIR),
                            (false, true) => return err(Errno::EISDIR),
                            (true, true) if !dst_inode.dir()?.live.is_empty() => return err(Errno::ENOTEMPTY),
                            _ => {}
                        }
                    }
                }
                None => {}
            }
            let v = src_inode.latest();
            tx.sum = Summary::new(src, join_path(&st.path_of(parent, None), name));
            tx.sum.path2 = Some(join_path(&st.path_of(new_parent, None), new_name));
            tx.sum.size_before = v.size;
            tx.sum.size_after = v.size;
            // 覆盖了一个已有文件时，Guardian 关心的是“被覆盖掉的是什么”。
            let replaced = dst.filter(|_| !exchange).and_then(|d| st.inode(d).ok()).map(|i| i.latest());
            let victim = replaced.unwrap_or(v);
            tx.obs = Some(ObsExtra {
                parent: new_parent,
                old_entropy: entropy_from_u8(victim.entropy),
                old_magic: Magic::from_u8(victim.magic),
                new_magic: Magic::from_u8(v.magic),
                replaced: replaced.is_some(),
            });
            tx.exec(Prim::Unlink { parent, name: name.to_vec() })?;
            if let Some(d) = dst {
                tx.exec(Prim::Unlink { parent: new_parent, name: new_name.to_vec() })?;
                if exchange {
                    tx.exec(Prim::Link { parent, name: name.to_vec(), ino: d })?;
                }
            }
            tx.exec(Prim::Link { parent: new_parent, name: new_name.to_vec(), ino: src })
        })?;
        self.run_pending_rollback(ctx.now);
        Ok(())
    }

    pub fn setattr(&mut self, ctx: &Ctx, ino: Ino, a: SetAttr) -> Result<Stat> {
        if a.mode.is_none() && a.uid.is_none() && a.gid.is_none() && a.atime.is_none() && a.mtime.is_none() {
            return self.stat(ino, None);
        }
        self.txn(ctx, OpKind::SetAttr, |tx| {
            let v = tx.st.inode(ino)?.latest();
            tx.sum = Summary::new(ino, tx.st.path_of(ino, None));
            tx.sum.size_before = v.size;
            tx.sum.size_after = v.size;
            if a.mode.is_some() || a.uid.is_some() || a.gid.is_some() {
                tx.sum.flags |= FLAG_ATTRS;
            }
            tx.exec(Prim::SetAttr { ino, mode: a.mode, uid: a.uid, gid: a.gid, atime: a.atime, mtime: a.mtime })
        })?;
        self.stat(ino, None)
    }

    pub fn tag(&mut self, ctx: &Ctx, name: &str) -> Result<Seq> {
        if name.is_empty() || name.len() > 64 || name.starts_with('@') || name.chars().next().is_some_and(|c| c.is_ascii_digit()) {
            return Err(FsError::with(Errno::EINVAL, "tag names must be 1–64 characters and start with a letter"));
        }
        let (_, seq) = self.txn(ctx, OpKind::Tag, |tx| {
            tx.sum = Summary::new(ROOT_INO, name.to_string());
            tx.exec(Prim::Tag { name: name.to_string() })
        })?;
        Ok(seq)
    }

    // ───────────────────────────── 写入 ─────────────────────────────

    /// 写入流水线的第一步（只读锁即可）：对受影响的逻辑区做增量重分块，
    /// 新块经 BLAKE3 → 去重 → LZ4 → 追加进段文件。多个逻辑区并行处理。
    pub fn prepare_write(&self, ino: Ino, wb: &WriteBuf) -> Result<Prepared> {
        const R: u64 = REGION_SIZE as u64;
        // 必须在第一次去重判断之前读取：之后任何一次回收都会让代数前进，提交时据此复查。
        let store_gen = self.store.removals();
        let inode = self.st.inode(ino)?;
        let v = inode.latest();
        let map = match &v.content {
            Content::File(m) => m,
            _ if inode.kind == Kind::Dir => return err(Errno::EISDIR),
            _ => return err(Errno::EINVAL),
        };
        let old_size = v.size;
        let new_size = wb.size;
        if new_size > MAX_FILE_SIZE {
            return err(Errno::EFBIG);
        }
        let valid = wb.valid.min(old_size);
        let n_new = new_size.div_ceil(R) as usize;
        let n_old = map.regions.len();

        // 哪些逻辑区受影响：有脏数据的，以及被截断波及的。
        let mut affected: BTreeSet<usize> = BTreeSet::new();
        for (s, d) in wb.extents_in(0, u64::MAX) {
            for r in (s / R)..=((s + d.len() as u64 - 1) / R) {
                affected.insert(r as usize);
            }
        }
        if valid < old_size {
            for r in (valid / R) as usize..n_old.min(n_new) {
                affected.insert(r);
            }
        }
        let affected: Vec<usize> = affected.into_iter().filter(|r| *r < n_new).collect();

        struct RegionOut {
            idx: usize,
            chunks: Vec<ChunkRef>,
            shared: u64,
            new_bytes: u64,
        }
        let params = self.opts.chunk;
        // 熵接近 8 bit/byte 的数据（已压缩 / 已加密 / 多媒体）LZ4 压不动，不必白费力气。
        let try_compress = wb.entropy().is_none_or(|e| e < 7.9);
        let do_region = |r: usize| -> Result<RegionOut> {
            let rs = r as u64 * R;
            let new_len = R.min(new_size - rs) as u32;
            let old = map.regions.get(r).and_then(|x| x.as_deref());
            let old_valid = valid.saturating_sub(rs).min(R) as u32;
            let dirty: Vec<(u32, &[u8])> = wb.extents_in(rs, rs + new_len as u64).map(|(s, d)| ((s - rs) as u32, d)).collect();
            // 新块直接编码成落盘格式（去重 → LZ4 → 记录头），整个区攒成一批、一次追加进段文件。
            let mut batch = self.store.batch(try_compress);
            let (chunks, shared) =
                rechunk_region(old, old_valid, &dirty, new_len, &params, &|h| self.store.get(h), &mut |h, d| self.store.batch_add(&mut batch, h, d))?;
            let put = self.store.batch_commit(batch)?;
            Ok(RegionOut { idx: r, chunks, shared, new_bytes: put.new_raw_bytes })
        };

        let threads = if cfg!(target_arch = "wasm32") { 1 } else { self.opts.threads.clamp(1, affected.len().max(1)) };
        let mut outs: Vec<RegionOut> = if threads <= 1 {
            affected.iter().map(|&r| do_region(r)).collect::<Result<_>>()?
        } else {
            let next = AtomicUsize::new(0);
            let results: Mutex<Vec<Result<RegionOut>>> = Mutex::new(Vec::with_capacity(affected.len()));
            std::thread::scope(|s| {
                for _ in 0..threads {
                    s.spawn(|| loop {
                        let i = next.fetch_add(1, Ordering::Relaxed);
                        let Some(&r) = affected.get(i) else { break };
                        let out = do_region(r);
                        results.lock().unwrap().push(out);
                    });
                }
            });
            results.into_inner().unwrap().into_iter().collect::<Result<_>>()?
        };
        outs.sort_by_key(|o| o.idx);

        // 统计：与上一版本共享的比例、真正新增的字节数。
        let mut shared_bytes = 0u64;
        let mut data_bytes = 0u64;
        let mut new_bytes = 0u64;
        let mut oi = 0;
        for r in 0..n_new {
            if oi < outs.len() && outs[oi].idx == r {
                let o = &outs[oi];
                shared_bytes += o.shared;
                data_bytes += o.chunks.iter().map(|c| c.len as u64).sum::<u64>();
                new_bytes += o.new_bytes;
                oi += 1;
            } else if let Some(Some(reg)) = map.regions.get(r) {
                shared_bytes += reg.covered() as u64;
                data_bytes += reg.covered() as u64;
            }
        }
        let shared = (old_size > 0 && data_bytes > 0).then(|| shared_bytes as f32 / data_bytes as f32);

        // 新版本头部的类型。
        let old_magic = Magic::from_u8(v.magic);
        let magic = if new_size == 0 {
            Magic::Empty
        } else if let Some(o) = outs.first().filter(|o| o.idx == 0) {
            let head_len = new_size.min(512);
            // 文件头就在写缓冲里时直接看缓冲（最常见的情况），否则才去块仓库取回第一块。
            match wb.extents_in(0, head_len).next() {
                Some((0, head)) if head.len() as u64 == head_len => sniff(head),
                _ => match o.chunks.first() {
                    Some(c) => {
                        let data = self.store.get(&c.hash)?;
                        sniff(&data[..data.len().min(512)])
                    }
                    None => Magic::Unknown,
                },
            }
        } else {
            old_magic
        };

        // 版本上记录的熵：本次重写了至少一半内容时用写入数据的熵，否则沿用旧值。
        let entropy = wb.entropy();
        let stored_entropy = match entropy {
            Some(e) if wb.written * 2 >= new_size => entropy_to_u8(e),
            _ if new_size == 0 => U8_NA,
            _ => v.entropy,
        };

        Ok(Prepared {
            ino,
            base: v.content.clone(),
            size: new_size,
            regions: outs.into_iter().map(|o| (o.idx as u32, o.chunks)).collect(),
            size_before: old_size,
            written: wb.written,
            new_bytes,
            entropy,
            shared,
            stored_entropy,
            mtime: wb.mtime,
            magic,
            old_magic,
            old_entropy: entropy_from_u8(v.entropy),
            store_gen,
        })
    }

    /// 写入流水线的第二步（需要写锁）：一次元数据更新 + 一条日志。
    ///
    /// 若自 `prepare_write` 以来该文件的内容被别的事务改过，返回 `ESTALE`，调用方重新 prepare。
    ///
    /// **不变式：已提交的版本只引用仓库里确实存在的块。** prepare 与 commit 之间不持锁，这段时间里如果做过
    /// 垃圾回收（或者有坏块被遗忘），这次提交要引用的块可能已经不在了：
    ///
    /// - 去重时认定“已有”的块，当时只被即将裁掉的历史引用，随后被回收；
    /// - 这次写入自己刚写进仓库的新块，在提交之前还没有任何版本引用它，在回收器眼里就是垃圾。
    ///
    /// 两种情况都会留下一个读不出来的文件；更糟的是崩溃恢复时，重放到这条事务会认定“数据没来得及落盘”，
    /// 把它连同之后的所有事务一起丢掉。所以只要回收代数变过，就逐块确认；有缺的返回 `ESTALE`，
    /// 调用方重新 prepare —— 那时缺的块会被当作新块重新写入。
    pub fn commit_write(&mut self, ctx: &Ctx, p: Prepared, flags: u8) -> Result<CommitInfo> {
        if self.store.removals() != p.store_gen && p.regions.iter().flat_map(|(_, c)| c).any(|c| !self.store.contains(&c.hash)) {
            return Err(FsError::with(Errno::ESTALE, "chunks were garbage-collected since prepare_write"));
        }
        let kind = if p.written == 0 { OpKind::Truncate } else { OpKind::Write };
        let size = p.size;
        let new_bytes = p.new_bytes;
        let (_, seq) = self.txn(ctx, kind, |tx| {
            let inode = tx.st.inode(p.ino)?;
            if !inode.latest().content.same(&p.base) {
                return Err(FsError::with(Errno::ESTALE, "file changed since prepare_write"));
            }
            let parent = inode.links.iter().rev().find(|l| l.died == SEQ_LIVE).map(|l| l.parent).unwrap_or(0);
            tx.sum = Summary::new(p.ino, tx.st.path_of(p.ino, None));
            tx.sum.size_before = p.size_before;
            tx.sum.size_after = p.size;
            tx.sum.bytes = p.written;
            tx.sum.new_bytes = p.new_bytes;
            tx.sum.entropy = p.entropy.map(entropy_to_u8).unwrap_or(U8_NA);
            tx.sum.shared = p.shared.map(ratio_to_u8).unwrap_or(U8_NA);
            tx.sum.flags = flags;
            tx.obs = Some(ObsExtra { parent, old_entropy: p.old_entropy, old_magic: p.old_magic, new_magic: p.magic, replaced: false });
            tx.exec(Prim::SetContent { ino: p.ino, size: p.size, regions: p.regions, entropy: p.stored_entropy, magic: p.magic as u8, mtime: p.mtime })
        })?;
        self.run_pending_rollback(ctx.now);
        Ok(CommitInfo { seq, size, new_bytes })
    }

    /// 把一个写缓冲提交成新版本（prepare + commit，带乐观重试）。
    pub fn commit_buf(&mut self, ctx: &Ctx, ino: Ino, wb: &WriteBuf, flags: u8) -> Result<CommitInfo> {
        self.check_write(ctx)?;
        for _ in 0..8 {
            let p = self.prepare_write(ino, wb)?;
            match self.commit_write(ctx, p, flags) {
                Err(e) if e.errno == Errno::ESTALE => continue,
                other => return other,
            }
        }
        err(Errno::EBUSY)
    }

    /// 便捷接口：在 `off` 处写入并立即提交。
    pub fn write_at(&mut self, ctx: &Ctx, ino: Ino, off: u64, data: &[u8]) -> Result<CommitInfo> {
        let mut wb = WriteBuf::new(self.stat(ino, None)?.size);
        wb.write(off, data);
        self.commit_buf(ctx, ino, &wb, 0)
    }

    /// 便捷接口：整体替换文件内容并立即提交。
    pub fn write_file(&mut self, ctx: &Ctx, ino: Ino, data: &[u8]) -> Result<CommitInfo> {
        let mut wb = WriteBuf::new(self.stat(ino, None)?.size);
        wb.truncate(0);
        wb.write(0, data);
        self.commit_buf(ctx, ino, &wb, 0)
    }

    pub fn truncate(&mut self, ctx: &Ctx, ino: Ino, size: u64) -> Result<CommitInfo> {
        let mut wb = WriteBuf::new(self.stat(ino, None)?.size);
        wb.truncate(size);
        if !wb.is_dirty() {
            return Ok(CommitInfo { seq: self.st.head, size, new_bytes: 0 });
        }
        self.commit_buf(ctx, ino, &wb, 0)
    }

    // ───────────────────────────── 操作者 ─────────────────────────────

    /// 登记一个操作者（进程）。`root = None` 表示它自己就是作业根。
    #[allow(clippy::too_many_arguments)]
    pub fn register_actor(
        &mut self,
        pid: u32,
        start_ms: i64,
        comm: &str,
        exe: &str,
        cmdline: &str,
        parent: Option<ActorId>,
        root: Option<ActorId>,
        label: Option<&str>,
    ) -> Result<ActorId> {
        let id = self.st.actors.len() as ActorId;
        let clip = |s: &str, n: usize| -> String { s.chars().take(n).collect() };
        let info = ActorInfo {
            id,
            pid,
            start_ms,
            comm: clip(comm, 64),
            exe: clip(exe, 256),
            cmdline: clip(cmdline, 512),
            parent,
            root: root.unwrap_or(id),
            label: label.map(|s| clip(s, 64)),
        };
        self.journal.append(&JRec::Actor(info.clone()))?;
        self.st.add_actor(info);
        Ok(id)
    }

    pub fn label_actor(&mut self, id: ActorId, label: &str) -> Result<()> {
        let mut info = self.st.actor(id).ok_or(FsError::new(Errno::ENOENT))?.clone();
        info.label = Some(label.chars().take(64).collect());
        self.journal.append(&JRec::Actor(info.clone()))?;
        self.st.actors[id as usize] = info;
        Ok(())
    }

    /// 进程在登记之后才 `exec` 成别的程序（shell 先打开重定向的目标文件、再 exec 命令，是最常见的情形）：
    /// 更新它的名字，让日志里显示的是真正干活的那个程序。
    pub fn refresh_actor(&mut self, id: ActorId, comm: &str, exe: &str, cmdline: &str) -> Result<()> {
        let mut info = self.st.actor(id).ok_or(FsError::new(Errno::ENOENT))?.clone();
        let clip = |s: &str, n: usize| -> String { s.chars().take(n).collect() };
        info.comm = clip(comm, 64);
        info.exe = clip(exe, 256);
        info.cmdline = clip(cmdline, 512);
        self.journal.append(&JRec::Actor(info.clone()))?;
        self.st.actors[id as usize] = info;
        Ok(())
    }

    /// 把一个操作者设为“作业”的根（`rewind run` 启动的会话就是这样一个作业）：
    /// 之后登记的后代进程都归入它，Guardian 的评分、熔断以及按会话撤销都以它为单位。
    pub fn set_job_root(&mut self, id: ActorId, label: Option<&str>) -> Result<()> {
        let mut info = self.st.actor(id).ok_or(FsError::new(Errno::ENOENT))?.clone();
        info.root = id;
        if let Some(l) = label {
            info.label = Some(l.chars().take(64).collect());
        }
        self.journal.append(&JRec::Actor(info.clone()))?;
        self.st.actors[id as usize] = info;
        Ok(())
    }

    // ───────────────────────────── Guardian ─────────────────────────────

    /// Rollback 模式下，在触发告警的操作返回之前自动撤销该作业的改动。
    pub(crate) fn run_pending_rollback(&mut self, now: TimeNs) {
        if let Some(id) = self.pending_rollback.take() {
            let _ = self.guardian_rollback(&Ctx::new(now, 0), id);
        }
    }

    /// 撤销一条告警所涉的改动。
    ///
    /// 撤销的对象是**做了被标记操作的那些作业**（连同各自的进程子树），而不是被判定的整个范围：
    /// 告警可能落在一个 shell、甚至一次登录上，那里面还有许多与此无关的命令，它们的工作不该被带走。
    /// 告警落在单个作业上时，两者是一回事。
    pub fn guardian_rollback(&mut self, ctx: &Ctx, alert_id: u32) -> Result<crate::timetravel::UndoResult> {
        let alert = self.guard.alert(alert_id).ok_or(FsError::with(Errno::ENOENT, "no such alert"))?.clone();
        let st = &self.st;
        // 这次事件里被标记为可疑的操作，各自出自哪个作业。
        let mut jobs: Vec<ActorId> = Vec::new();
        let start = st.ops.partition_point(|o| o.seq < alert.first_seq);
        for o in st.ops[start..].iter().take_while(|o| o.seq <= alert.last_seq) {
            if o.flags & FLAG_SUSPICIOUS != 0 && st.is_descendant(o.actor, alert.actor) {
                let job = st.root_of(o.actor);
                if !jobs.contains(&job) {
                    jobs.push(job);
                }
            }
        }
        if jobs.is_empty() {
            jobs.push(alert.actor);
        }
        let member: Vec<bool> = (0..st.actors.len() as ActorId).map(|i| jobs.iter().any(|j| st.is_descendant(i, *j))).collect();
        // 从“第一个可疑操作之前一个检测窗口”算起：把这些作业紧挨着它之前的铺垫动作
        // （比如先写出一个新文件、随后才删除原文件）也一并撤销。
        let t0 = st.time_of_seq(alert.first_seq) - self.guard.cfg.window_ms as i64 * NS_PER_MS;
        let since = st.seq_at_time(t0).min(alert.first_seq.saturating_sub(1));
        let res = self.undo_members(ctx, alert.actor, &member, Some(since), None, false)?;
        self.guard.set_alert_state(alert_id, AlertState::RolledBack);
        self.journal.append(&JRec::AlertState { id: alert_id, state: AlertState::RolledBack.to_u8() })?;
        Ok(res)
    }

    /// 放行：解除熔断。可以按告警编号，也可以直接按作业。
    pub fn guardian_release(&mut self, alert_id: Option<u32>, actor: Option<ActorId>) -> Result<()> {
        let mut ids = Vec::new();
        if let Some(id) = alert_id {
            self.guard.set_alert_state(id, AlertState::Released).ok_or(FsError::with(Errno::ENOENT, "no such alert"))?;
            ids.push(id);
        }
        if let Some(a) = actor {
            // 放行它自己的作业；外层如果有被熔断（或正在告警）的范围，也一并放行，否则它还是写不了。
            for (level, scope) in self.st.scopes(a).into_iter().enumerate() {
                if level == 0 || self.guard.is_frozen(scope) || self.guard.has_open_alert(scope) {
                    ids.extend(self.guard.release_actor(scope));
                }
            }
        }
        for id in ids {
            self.journal.append(&JRec::AlertState { id, state: AlertState::Released.to_u8() })?;
        }
        Ok(())
    }
}

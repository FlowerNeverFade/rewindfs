//! 垃圾回收、检查点与完整性检查。
//!
//! 版本化文件系统只增不减，需要一个“遗忘”机制：
//!
//! 1. **裁剪元数据**（[`Fs::gc`]）：给定保留边界 `horizon`，每个 inode 只保留
//!    “horizon 时刻有效的那个版本”以及之后的全部版本；在 horizon 之前就已消亡的
//!    目录项、链接记录、操作日志一并丢弃；彻底不可达的 inode 被移除。
//! 2. **回收数据块**：标记—清除。从所有保留下来的版本出发标记仍被引用的块，
//!    再由块仓库的段清理器（见 `chunkstore.rs`）回收其余的块。
//! 3. **写检查点**：把裁剪后的完整元数据写成一个检查点文件，并切换到一份新的日志
//!    （日志里的旧事务已经没有意义，也无法在裁剪后的状态上重放）。
//!
//! 检查点同时解决“日志越来越长、挂载越来越慢”的问题：挂载时先载入检查点，
//! 再只重放检查点之后的那一小段日志。
//!
//! 崩溃安全：检查点用“写临时文件 + rename”原子落盘，之后才创建新日志、删除旧文件；
//! 数据块的清理放在最后。任何一步中断，重启后要么看到旧的 (检查点, 日志) 组合，
//! 要么看到新的检查点，两者都自洽；最坏只是多留了一些未回收的块，下次 GC 再收。

use crate::backend::Backend;
use crate::cdc::ChunkParams;
use crate::fs::Fs;
use crate::guardian::Alert;
use crate::journal::{self, Journal};
use crate::state::*;
use crate::types::*;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;

const CKPT_MAGIC: &[u8; 8] = b"RWCKP01\n";

#[derive(Serialize, Deserialize)]
enum ContentRec {
    None,
    Symlink(Vec<u8>),
    File(Vec<Option<u32>>),
}

#[derive(Serialize, Deserialize)]
struct VersionRec {
    seq: Seq,
    time: TimeNs,
    actor: ActorId,
    op: OpKind,
    nlink: u32,
    attr: Attr,
    size: u64,
    entropy: u8,
    magic: u8,
    content: ContentRec,
}

#[derive(Serialize, Deserialize)]
struct InodeRec {
    ino: Ino,
    kind: Kind,
    versions: Vec<VersionRec>,
    /// (parent, name, born, died)
    links: Vec<(Ino, Vec<u8>, Seq, Seq)>,
    /// (name, ino, born)
    live: Vec<(Vec<u8>, Ino, Seq)>,
    /// (name, ino, born, died)
    dead: Vec<(Vec<u8>, Ino, Seq, Seq)>,
}

#[derive(Serialize, Deserialize)]
struct Checkpoint {
    region_size: u32,
    chunk_min: u32,
    chunk_avg: u32,
    chunk_max: u32,
    head: Seq,
    last_time: TimeNs,
    next_ino: Ino,
    horizon: Seq,
    ops_base: Seq,
    ops: Vec<OpRec>,
    actors: Vec<ActorInfo>,
    tags: Vec<(String, Seq, TimeNs)>,
    /// 逻辑区表：检查点内所有版本共享同一张表，保住“相邻版本共享未修改的区”这一结构。
    regions: Vec<Vec<ChunkRef>>,
    inodes: Vec<InodeRec>,
    alerts: Vec<Alert>,
}

fn encode_checkpoint(st: &State, chunk: &ChunkParams, alerts: &[Alert]) -> Result<Vec<u8>> {
    let mut region_ids: HashMap<*const Region, u32> = HashMap::new();
    let mut regions: Vec<Vec<ChunkRef>> = Vec::new();
    let mut inos: Vec<Ino> = st.inodes.keys().copied().collect();
    inos.sort_unstable();
    let mut inodes = Vec::with_capacity(inos.len());
    for ino in inos {
        let inode = &st.inodes[&ino];
        let versions = inode
            .versions
            .iter()
            .map(|v| VersionRec {
                seq: v.seq,
                time: v.time,
                actor: v.actor,
                op: v.op,
                nlink: v.nlink,
                attr: v.attr,
                size: v.size,
                entropy: v.entropy,
                magic: v.magic,
                content: match &v.content {
                    Content::None => ContentRec::None,
                    Content::Symlink(t) => ContentRec::Symlink(t.to_vec()),
                    Content::File(m) => ContentRec::File(
                        m.regions
                            .iter()
                            .map(|r| {
                                r.as_ref().map(|r| {
                                    *region_ids.entry(Arc::as_ptr(r)).or_insert_with(|| {
                                        regions.push(r.chunks.to_vec());
                                        regions.len() as u32 - 1
                                    })
                                })
                            })
                            .collect(),
                    ),
                },
            })
            .collect();
        let (mut live, mut dead) = (Vec::new(), Vec::new());
        if let Some(d) = &inode.dir {
            live = d.live.iter().map(|(n, e)| (n.to_vec(), e.ino, e.born)).collect();
            for (n, list) in &d.dead {
                dead.extend(list.iter().map(|e| (n.to_vec(), e.ino, e.born, e.died)));
            }
        }
        inodes.push(InodeRec {
            ino,
            kind: inode.kind,
            versions,
            links: inode.links.iter().map(|l| (l.parent, l.name.to_vec(), l.born, l.died)).collect(),
            live,
            dead,
        });
    }
    let ck = Checkpoint {
        region_size: crate::REGION_SIZE as u32,
        chunk_min: chunk.min as u32,
        chunk_avg: chunk.avg as u32,
        chunk_max: chunk.max as u32,
        head: st.head,
        last_time: st.last_time,
        next_ino: st.next_ino,
        horizon: st.horizon,
        ops_base: st.ops_base,
        ops: st.ops.clone(),
        actors: st.actors.clone(),
        tags: st.tags.iter().map(|(k, v)| (k.clone(), v.0, v.1)).collect(),
        regions,
        inodes,
        alerts: alerts.to_vec(),
    };
    let mut out = CKPT_MAGIC.to_vec();
    let body = postcard::to_allocvec(&ck).map_err(|e| FsError::with(Errno::EIO, format!("checkpoint encode: {e}")))?;
    out.extend_from_slice(&body);
    let crc = crc32fast::hash(&out);
    out.extend_from_slice(&crc.to_le_bytes());
    Ok(out)
}

/// 载入检查点，重建内存状态。
pub(crate) fn load_checkpoint(backend: &dyn Backend, epoch: u32) -> Result<(State, ChunkParams, Vec<Alert>)> {
    let raw = backend.read_all(&journal::checkpoint_name(epoch))?;
    let bad = |m: &str| FsError::with(Errno::EIO, format!("checkpoint-{epoch:06}: {m}"));
    if raw.len() < 12 || &raw[..8] != CKPT_MAGIC {
        return Err(bad("bad magic"));
    }
    let (body, crc) = raw.split_at(raw.len() - 4);
    if crc32fast::hash(body).to_le_bytes() != crc {
        return Err(bad("checksum mismatch"));
    }
    let ck: Checkpoint = postcard::from_bytes(&body[8..]).map_err(|_| bad("cannot decode"))?;
    if ck.region_size as usize != crate::REGION_SIZE {
        return Err(bad("created with a different region size"));
    }
    let regions: Vec<Arc<Region>> = ck.regions.into_iter().map(Region::new).collect();
    let mut st = State::new(ck.last_time, 0, 0);
    st.inodes.clear();
    st.head = ck.head;
    st.last_time = ck.last_time;
    st.next_ino = ck.next_ino;
    st.horizon = ck.horizon;
    st.ops_base = ck.ops_base;
    st.ops = ck.ops;
    st.actors = ck.actors;
    st.actor_stats = vec![ActorStat::default(); st.actors.len()];
    for o in &st.ops {
        if let Some(s) = st.actor_stats.get_mut(o.actor as usize) {
            s.ops += 1;
            s.bytes_written += o.bytes;
        }
    }
    st.tags = ck.tags.into_iter().map(|(k, s, t)| (k, (s, t))).collect();
    st.history_bytes = 0;
    st.versions_total = 0;
    for rec in ck.inodes {
        let mut versions = Vec::with_capacity(rec.versions.len());
        let mut prev_map: Option<Arc<FileMap>> = None;
        for v in rec.versions {
            let content = match v.content {
                ContentRec::None => Content::None,
                ContentRec::Symlink(t) => Content::Symlink(t.into()),
                ContentRec::File(ids) => {
                    let map: Vec<Option<Arc<Region>>> = ids
                        .iter()
                        .map(|id| match id {
                            Some(i) => regions.get(*i as usize).cloned().map(Some).ok_or_else(|| bad("dangling region id")),
                            None => Ok(None),
                        })
                        .collect::<Result<_>>()?;
                    // 相邻版本内容完全相同（比如只改了权限）时复用同一个 FileMap。
                    let same_as_prev = prev_map.as_ref().is_some_and(|p| {
                        p.regions.len() == map.len()
                            && p.regions.iter().zip(&map).all(|(a, b)| match (a, b) {
                                (None, None) => true,
                                (Some(a), Some(b)) => Arc::ptr_eq(a, b),
                                _ => false,
                            })
                    });
                    let arc = if same_as_prev { prev_map.clone().unwrap() } else { Arc::new(FileMap { regions: map }) };
                    if !same_as_prev {
                        st.history_bytes += v.size;
                    }
                    prev_map = Some(arc.clone());
                    Content::File(arc)
                }
            };
            versions.push(Version {
                seq: v.seq,
                time: v.time,
                actor: v.actor,
                op: v.op,
                nlink: v.nlink,
                attr: v.attr,
                size: v.size,
                entropy: v.entropy,
                magic: v.magic,
                content,
            });
        }
        if versions.is_empty() {
            return Err(bad("inode without versions"));
        }
        st.versions_total += versions.len() as u64;
        let dir = (rec.kind == Kind::Dir).then(|| {
            let mut d = DirData::default();
            for (n, ino, born) in rec.live {
                d.live.insert(n.into(), LiveEntry { ino, born });
            }
            for (n, ino, born, died) in rec.dead {
                d.dead.entry(n.into()).or_default().push(DeadEntry { ino, born, died });
            }
            for list in d.dead.values_mut() {
                list.sort_by_key(|e| e.born);
            }
            Box::new(d)
        });
        st.inodes.insert(
            rec.ino,
            Inode {
                ino: rec.ino,
                kind: rec.kind,
                versions,
                links: rec.links.into_iter().map(|(parent, name, born, died)| LinkRec { parent, name: name.into(), born, died }).collect(),
                dir,
            },
        );
    }
    // 子目录计数需要所有 inode 就位后才能算。
    let kinds: HashMap<Ino, Kind> = st.inodes.iter().map(|(k, v)| (*k, v.kind)).collect();
    for inode in st.inodes.values_mut() {
        if let Some(d) = inode.dir.as_deref_mut() {
            d.subdirs = d.live.values().filter(|e| kinds.get(&e.ino) == Some(&Kind::Dir)).count() as u32;
        }
    }
    if !st.inodes.contains_key(&ROOT_INO) {
        return Err(bad("no root inode"));
    }
    st.recompute_history_bytes();
    let chunk = ChunkParams::new(ck.chunk_min as usize, ck.chunk_avg as usize, ck.chunk_max as usize);
    Ok((st, chunk, ck.alerts))
}

#[derive(Clone, Debug, Default)]
pub struct GcResult {
    pub horizon_seq: Seq,
    pub pruned_versions: u64,
    pub pruned_ops: u64,
    pub pruned_inodes: u64,
    pub freed_bytes: u64,
    pub segments_rewritten: u32,
    pub dry_run: bool,
}

#[derive(Clone, Debug, Default)]
pub struct FsckReport {
    pub inodes: u64,
    pub versions: u64,
    pub chunks_checked: u64,
    pub errors: Vec<String>,
}

impl Fs {
    /// 当前所有版本引用到的块。
    fn live_chunks(st: &State) -> HashSet<Hash> {
        let mut seen_regions: HashSet<*const Region> = HashSet::new();
        let mut live = HashSet::new();
        for inode in st.inodes.values() {
            for v in &inode.versions {
                if let Content::File(m) = &v.content {
                    for r in m.regions.iter().flatten() {
                        if seen_regions.insert(Arc::as_ptr(r)) {
                            live.extend(r.chunks.iter().map(|c| c.hash));
                        }
                    }
                }
            }
        }
        live
    }

    /// 写一个检查点并切换到新的日志（不裁剪历史）。
    pub fn checkpoint(&mut self) -> Result<()> {
        if let Some(m) = &self.failed {
            return Err(FsError::with(Errno::EROFS, m.clone()));
        }
        self.sync()?;
        let old = self.journal.epoch;
        let new = old + 1;
        let data = encode_checkpoint(&self.st, &self.opts.chunk, self.guard.alerts())?;
        self.backend.put(&journal::checkpoint_name(new), &data)?;
        self.journal = Journal::open(self.backend.clone(), new, 0)?;
        self.journal.sync()?;
        self.backend.remove(&journal::journal_name(old))?;
        self.backend.remove(&journal::checkpoint_name(old))?;
        Ok(())
    }

    /// 回收 `horizon` 之前的历史。`horizon` 之后（含）的任意时刻仍然可以访问。
    pub fn gc(&mut self, horizon: Seq, dry_run: bool) -> Result<GcResult> {
        let horizon = horizon.min(self.st.head);
        let mut res = GcResult { horizon_seq: horizon, dry_run, ..Default::default() };
        if horizon <= self.st.horizon {
            // 边界没有前进：没有新的历史可裁。注意这也意味着，上一次回收如果在“写完检查点、还没清理数据块”时中断，
            // 留下的死块要等下一次边界更靠后的回收才收得走（正常使用中边界总在前进）。
            res.horizon_seq = self.st.horizon;
            return Ok(res);
        }
        // 统计将被裁掉的东西。
        for inode in self.st.inodes.values() {
            let keep_from = inode.versions.partition_point(|v| v.seq <= horizon).saturating_sub(1);
            res.pruned_versions += keep_from as u64;
        }
        res.pruned_ops = self.st.ops.partition_point(|o| o.seq <= horizon) as u64;
        if dry_run {
            // 估算可释放的空间：裁剪后不再被引用的块。
            let before = Self::live_chunks(&self.st);
            let mut after = HashSet::new();
            let mut seen: HashSet<*const Region> = HashSet::new();
            for inode in self.st.inodes.values() {
                let keep_from = inode.versions.partition_point(|v| v.seq <= horizon).saturating_sub(1);
                for v in &inode.versions[keep_from..] {
                    if let Content::File(m) = &v.content {
                        for r in m.regions.iter().flatten() {
                            if seen.insert(Arc::as_ptr(r)) {
                                after.extend(r.chunks.iter().map(|c| c.hash));
                            }
                        }
                    }
                }
            }
            res.freed_bytes = before.difference(&after).filter_map(|h| self.store.stored_len(h)).map(|l| l as u64).sum();
            return Ok(res);
        }
        if let Some(m) = &self.failed {
            return Err(FsError::with(Errno::EROFS, m.clone()));
        }

        // ① 裁剪版本链、目录项、链接记录。
        let st = &mut self.st;
        for inode in st.inodes.values_mut() {
            let keep_from = inode.versions.partition_point(|v| v.seq <= horizon).saturating_sub(1);
            if keep_from > 0 {
                inode.versions.drain(..keep_from);
            }
            inode.links.retain(|l| l.died > horizon);
            if let Some(d) = inode.dir.as_deref_mut() {
                d.dead.retain(|_, list| {
                    list.retain(|e| e.died > horizon);
                    !list.is_empty()
                });
            }
        }
        // ② 移除彻底不可达的 inode：在 horizon 时刻已经没有任何名字，之后也没有被重新引用。
        let mut referenced: HashSet<Ino> = HashSet::new();
        referenced.insert(ROOT_INO);
        for inode in st.inodes.values() {
            if let Some(d) = &inode.dir {
                referenced.extend(d.live.values().map(|e| e.ino));
                referenced.extend(d.dead.values().flatten().map(|e| e.ino));
            }
        }
        let before = st.inodes.len();
        st.inodes.retain(|ino, inode| referenced.contains(ino) || inode.versions.iter().any(|v| v.nlink > 0));
        res.pruned_inodes = (before - st.inodes.len()) as u64;
        // ③ 裁剪操作日志与标签。
        let cut = st.ops.partition_point(|o| o.seq <= horizon);
        st.ops.drain(..cut);
        st.ops_base = horizon;
        st.horizon = horizon;
        st.tags.retain(|_, v| v.0 >= horizon);
        // 操作者表按编号定位，不能删项；但那些只出现在已遗忘历史里的操作者，
        // 可以丢掉最占内存的部分（可执行文件路径与命令行），只留下进程号与命令名。
        let mut keep: HashSet<ActorId> = st.ops.iter().map(|o| o.actor).collect();
        keep.extend(st.inodes.values().flat_map(|i| i.versions.iter().map(|v| v.actor)));
        keep.extend(self.guard.alerts().iter().map(|a| a.actor));
        let mut frontier: Vec<ActorId> = keep.iter().copied().collect();
        while let Some(id) = frontier.pop() {
            if let Some(a) = st.actor(id) {
                for up in [a.parent, Some(a.root)].into_iter().flatten() {
                    if keep.insert(up) {
                        frontier.push(up);
                    }
                }
            }
        }
        for a in st.actors.iter_mut().filter(|a| !keep.contains(&a.id) && a.label.is_none()) {
            a.exe = String::new();
            a.cmdline = String::new();
        }
        // ④ 重新统计。
        st.versions_total = st.inodes.values().map(|i| i.versions.len() as u64).sum();
        st.recompute_history_bytes();

        // ⑤ 先落检查点，再回收数据块（顺序不能反）。
        self.checkpoint()?;
        let live = Self::live_chunks(&self.st);
        let g = self.store.gc(&|h| live.contains(h), 0.25)?;
        res.freed_bytes = g.freed_bytes;
        res.segments_rewritten = g.segments_rewritten + g.segments_removed;

        let ctx = Ctx::new(self.st.last_time, 0);
        let (pv, fb) = (res.pruned_versions, res.freed_bytes);
        let _ = self.txn(&ctx, OpKind::Gc, |tx| {
            tx.sum = Summary::new(ROOT_INO, format!("@{horizon}"));
            tx.sum.path2 = Some(format!("pruned {pv} versions, freed {fb} bytes"));
            Ok(())
        });
        Ok(res)
    }

    /// 完整性检查：元数据内部的一致性 + （可选）逐块校验数据。
    pub fn fsck(&self, verify_data: bool) -> Result<FsckReport> {
        let st = &self.st;
        let mut rep = FsckReport::default();
        let mut e = |m: String| {
            if rep.errors.len() < 200 {
                rep.errors.push(m);
            }
        };
        let mut link_count: BTreeMap<Ino, u32> = BTreeMap::new();
        for (ino, inode) in &st.inodes {
            rep.inodes += 1;
            rep.versions += inode.versions.len() as u64;
            if inode.versions.is_empty() {
                e(format!("inode {ino}: no versions"));
                continue;
            }
            if inode.versions.windows(2).any(|w| w[0].seq >= w[1].seq) {
                e(format!("inode {ino}: version seqs are not strictly increasing"));
            }
            if inode.versions.last().unwrap().seq > st.head {
                e(format!("inode {ino}: version from the future"));
            }
            for v in &inode.versions {
                if let Content::File(m) = &v.content {
                    let n = v.size.div_ceil(crate::REGION_SIZE as u64) as usize;
                    if m.regions.len() != n {
                        e(format!("inode {ino}@{}: {} regions for size {}", v.seq, m.regions.len(), v.size));
                    }
                    for (i, r) in m.regions.iter().enumerate() {
                        let Some(r) = r else { continue };
                        let cap = (v.size - i as u64 * crate::REGION_SIZE as u64).min(crate::REGION_SIZE as u64);
                        if r.covered() as u64 > cap {
                            e(format!("inode {ino}@{}: region {i} overflows the file size", v.seq));
                        }
                        for c in r.chunks.iter() {
                            if !self.store.contains(&c.hash) {
                                e(format!("inode {ino}@{}: chunk {:?} missing from the store", v.seq, c.hash));
                            }
                        }
                    }
                }
            }
            if let Some(d) = &inode.dir {
                let mut subdirs = 0;
                for (name, en) in &d.live {
                    match st.inodes.get(&en.ino) {
                        None => e(format!("dir {ino}: entry {:?} points to missing inode {}", String::from_utf8_lossy(name), en.ino)),
                        Some(c) => {
                            *link_count.entry(en.ino).or_default() += 1;
                            if c.kind == Kind::Dir {
                                subdirs += 1;
                            }
                        }
                    }
                }
                if subdirs != d.subdirs {
                    e(format!("dir {ino}: subdir count {} but {} live subdirectories", d.subdirs, subdirs));
                }
                let v = inode.latest();
                if v.nlink > 0 && v.nlink != 2 + subdirs {
                    e(format!("dir {ino}: nlink {} != 2 + {subdirs}", v.nlink));
                }
                for (name, list) in &d.dead {
                    if list.windows(2).any(|w| w[0].died > w[1].born) || list.iter().any(|x| x.born >= x.died) {
                        e(format!("dir {ino}: overlapping lifetimes for {:?}", String::from_utf8_lossy(name)));
                    }
                }
            }
        }
        for (ino, inode) in &st.inodes {
            if inode.kind == Kind::Dir {
                continue;
            }
            let expect = link_count.get(ino).copied().unwrap_or(0);
            if inode.latest().nlink != expect {
                e(format!("inode {ino}: nlink {} but {expect} live directory entries", inode.latest().nlink));
            }
        }
        if st.ops.iter().enumerate().any(|(i, o)| o.seq != st.ops_base + 1 + i as Seq) {
            e("operation log has gaps".to_string());
        }
        if verify_data {
            let (n, bad) = self.store.verify_all()?;
            rep.chunks_checked = n;
            for h in bad {
                e(format!("chunk {h:?}: data does not match its checksum / content hash"));
            }
        }
        Ok(rep)
    }
}

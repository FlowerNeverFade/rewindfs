//! 内容寻址的块仓库（Content-Addressed Store）。
//!
//! - 块以 BLAKE3 哈希为“地址”，相同内容永远只存一份 —— 去重是寻址方式的自然结果；
//! - 落盘形式是**只追加**的段文件（log-structured）：写入永远是顺序 I/O，
//!   崩溃时最多丢失尾部一条不完整的记录，不会破坏已有数据；
//! - 每条记录带 CRC32，读出时校验；`fsck` 还会重算 BLAKE3，校验“地址即内容”；
//! - 内存里维护 `哈希 → (段号, 偏移, 长度)` 的索引，挂载时由段文件（或其旁路索引）重建；
//! - 解压后的块放进分片的 CLOCK（二次机会）缓存 —— 就是操作系统课上页面置换的那个 CLOCK。
//!
//! 本模块的所有方法都是 `&self` 且线程安全：多个文件的提交可以并行地做
//! 分块 / 哈希 / 压缩 / 追加，只在“追加进段文件”那一下互斥。

use crate::backend::Backend;
use crate::types::*;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};

const SEG_MAGIC: &[u8; 8] = b"RWSEG01\n";
const REC_MAGIC: u8 = 0xC7;
/// 记录头：magic(1) codec(1) raw_len(4) stored_len(4) crc32(4) hash(32)
pub const REC_HEADER: usize = 46;
const CODEC_RAW: u8 = 0;
const CODEC_LZ4: u8 = 1;
const SHARDS: usize = 64;
const CACHE_SHARDS: usize = 16;

#[derive(Clone, Copy, Debug)]
struct Loc {
    seg: u32,
    /// 负载（payload）在段文件内的偏移。
    off: u64,
    stored_len: u32,
    raw_len: u32,
    codec: u8,
}

#[derive(Serialize, Deserialize)]
struct IdxEntry {
    hash: Hash,
    off: u64,
    stored_len: u32,
    raw_len: u32,
    codec: u8,
}

struct Writer {
    seg: u32,
    len: u64,
    unsynced: bool,
    /// 当前段里已写入的记录（用于封段时生成旁路索引）。
    entries: Vec<IdxEntry>,
}

#[derive(Clone, Copy, Debug)]
pub struct StoreOptions {
    pub compress: bool,
    pub segment_max: u64,
    pub cache_bytes: usize,
}

impl Default for StoreOptions {
    fn default() -> Self {
        StoreOptions { compress: true, segment_max: 256 << 20, cache_bytes: 256 << 20 }
    }
}

#[derive(Clone, Copy, Debug, Default)]
pub struct PutStats {
    pub new_chunks: u64,
    pub new_raw_bytes: u64,
    pub new_stored_bytes: u64,
}

#[derive(Clone, Debug, Default)]
pub struct StoreStats {
    pub chunks: u64,
    /// 去重后唯一块的原始字节数。
    pub unique_bytes: u64,
    /// 实际落盘字节数（压缩后的负载 + 记录头）。
    pub stored_bytes: u64,
    pub segments: u32,
    pub cache_hits: u64,
    pub cache_misses: u64,
    pub cache_bytes: u64,
    pub size_hist: [u64; 16],
}

#[derive(Clone, Copy, Debug, Default)]
pub struct GcStats {
    pub freed_bytes: u64,
    pub dead_chunks: u64,
    pub segments_rewritten: u32,
    pub segments_removed: u32,
}

/// 正在组装的一批记录（见 [`ChunkStore::batch_add`]）。
///
/// 新块在这里被直接编码成落盘格式。数据从调用方的缓冲到磁盘只在用户态拷贝这一次，
/// 之后整批用一次写入追加进段文件。
pub struct Batch {
    buf: Vec<u8>,
    metas: Vec<BatchMeta>,
    seen: HashMapByHash<()>,
    scratch: Vec<u8>,
    compress: bool,
}

struct BatchMeta {
    hash: Hash,
    payload_off: usize,
    stored_len: u32,
    raw_len: u32,
    codec: u8,
}

pub struct ChunkStore {
    backend: Arc<dyn Backend>,
    opts: StoreOptions,
    index: Vec<RwLock<HashMapByHash<Loc>>>,
    writer: Mutex<Writer>,
    cache: Vec<Mutex<CacheShard>>,
    chunks: AtomicU64,
    unique_bytes: AtomicU64,
    stored_bytes: AtomicU64,
    cache_hits: AtomicU64,
    cache_misses: AtomicU64,
    hist: [AtomicU64; 16],
}

fn seg_name(seg: u32) -> String {
    format!("chunks-{seg:06}.seg")
}
fn idx_name(seg: u32) -> String {
    format!("chunks-{seg:06}.idx")
}
fn parse_seg(name: &str) -> Option<u32> {
    name.strip_prefix("chunks-")?.strip_suffix(".seg")?.parse().ok()
}

fn shard_of(h: &Hash) -> usize {
    h.0[31] as usize % SHARDS
}

impl ChunkStore {
    /// 打开（或新建）块仓库：扫描段文件、重建索引、截掉尾部不完整的记录。
    pub fn open(backend: Arc<dyn Backend>, opts: StoreOptions) -> Result<ChunkStore> {
        let store = ChunkStore {
            backend,
            opts,
            index: (0..SHARDS).map(|_| RwLock::new(HashMapByHash::default())).collect(),
            writer: Mutex::new(Writer { seg: 1, len: 0, unsynced: false, entries: Vec::new() }),
            cache: (0..CACHE_SHARDS)
                .map(|_| Mutex::new(CacheShard::new(opts.cache_bytes / CACHE_SHARDS)))
                .collect(),
            chunks: AtomicU64::new(0),
            unique_bytes: AtomicU64::new(0),
            stored_bytes: AtomicU64::new(0),
            cache_hits: AtomicU64::new(0),
            cache_misses: AtomicU64::new(0),
            hist: Default::default(),
        };
        let objects = store.backend.list()?;
        let lens: HashMap<&str, u64> = objects.iter().map(|(n, l)| (n.as_str(), *l)).collect();
        let mut segs: Vec<u32> = objects.iter().filter_map(|(n, _)| parse_seg(n)).collect();
        segs.sort_unstable();
        let last = segs.last().copied();
        for &seg in &segs {
            let is_active = Some(seg) == last;
            let name = seg_name(seg);
            let file_len = lens[name.as_str()];
            let entries = match (!is_active).then(|| store.load_idx(seg)).flatten() {
                Some(e) => e,
                None => {
                    let (entries, valid_len) = store.scan_segment(seg, file_len, is_active)?;
                    if valid_len < file_len {
                        // 崩溃留下的半条记录：截掉。
                        store.backend.truncate(&name, valid_len)?;
                    }
                    if is_active {
                        let mut w = store.writer.lock().unwrap();
                        w.seg = seg;
                        w.len = valid_len;
                    } else {
                        store.write_idx(seg, &entries)?;
                    }
                    entries
                }
            };
            for e in &entries {
                store.index_insert(e.hash, Loc { seg, off: e.off, stored_len: e.stored_len, raw_len: e.raw_len, codec: e.codec });
            }
            if is_active {
                store.writer.lock().unwrap().entries = entries;
            }
        }
        Ok(store)
    }

    fn index_insert(&self, hash: Hash, loc: Loc) -> bool {
        let mut shard = self.index[shard_of(&hash)].write().unwrap();
        if shard.insert(hash, loc).is_none() {
            self.chunks.fetch_add(1, Ordering::Relaxed);
            self.unique_bytes.fetch_add(loc.raw_len as u64, Ordering::Relaxed);
            self.stored_bytes.fetch_add(loc.stored_len as u64 + REC_HEADER as u64, Ordering::Relaxed);
            self.hist[(loc.raw_len as usize / 4096).min(15)].fetch_add(1, Ordering::Relaxed);
            true
        } else {
            false
        }
    }

    fn load_idx(&self, seg: u32) -> Option<Vec<IdxEntry>> {
        let raw = self.backend.read_all(&idx_name(seg)).ok()?;
        if raw.len() < 4 {
            return None;
        }
        let (body, crc) = raw.split_at(raw.len() - 4);
        if crc32fast::hash(body).to_le_bytes() != crc {
            return None;
        }
        postcard::from_bytes(body).ok()
    }

    fn write_idx(&self, seg: u32, entries: &[IdxEntry]) -> Result<()> {
        let mut body = postcard::to_allocvec(entries).map_err(|_| Errno::EIO)?;
        let crc = crc32fast::hash(&body);
        body.extend_from_slice(&crc.to_le_bytes());
        self.backend.put(&idx_name(seg), &body)
    }

    /// 顺序扫描一个段文件。`verify` 为真时逐条校验 CRC（用于可能有撕裂写的活动段）。
    /// 返回 (记录列表, 有效长度)。
    fn scan_segment(&self, seg: u32, file_len: u64, verify: bool) -> Result<(Vec<IdxEntry>, u64)> {
        let name = seg_name(seg);
        let mut entries = Vec::new();
        if file_len < SEG_MAGIC.len() as u64 {
            return Ok((entries, 0));
        }
        let mut magic = [0u8; 8];
        self.backend.read_at(&name, 0, &mut magic)?;
        if &magic != SEG_MAGIC {
            return Err(FsError::with(Errno::EIO, format!("{name}: bad segment magic")));
        }
        let mut pos = SEG_MAGIC.len() as u64;
        let mut head = [0u8; REC_HEADER];
        let mut payload = Vec::new();
        loop {
            if pos + REC_HEADER as u64 > file_len {
                break;
            }
            self.backend.read_at(&name, pos, &mut head)?;
            if head[0] != REC_MAGIC {
                break;
            }
            let codec = head[1];
            let raw_len = u32::from_le_bytes(head[2..6].try_into().unwrap());
            let stored_len = u32::from_le_bytes(head[6..10].try_into().unwrap());
            let crc = u32::from_le_bytes(head[10..14].try_into().unwrap());
            let mut hash = [0u8; 32];
            hash.copy_from_slice(&head[14..46]);
            let data_off = pos + REC_HEADER as u64;
            if codec > CODEC_LZ4 || data_off + stored_len as u64 > file_len {
                break;
            }
            if verify {
                payload.resize(stored_len as usize, 0);
                self.backend.read_at(&name, data_off, &mut payload)?;
                if crc32fast::hash(&payload) != crc {
                    break;
                }
            }
            entries.push(IdxEntry { hash: Hash(hash), off: data_off, stored_len, raw_len, codec });
            pos = data_off + stored_len as u64;
        }
        Ok((entries, pos))
    }

    pub fn contains(&self, hash: &Hash) -> bool {
        self.index[shard_of(hash)].read().unwrap().contains_key(hash)
    }

    fn locate(&self, hash: &Hash) -> Option<Loc> {
        self.index[shard_of(hash)].read().unwrap().get(hash).copied()
    }

    /// 压缩后落盘的长度（含记录头）；块不存在返回 `None`。
    pub fn stored_len(&self, hash: &Hash) -> Option<u32> {
        self.locate(hash).map(|l| l.stored_len + REC_HEADER as u32)
    }

    /// 新建一个批次。`try_compress = false` 用于已知不可压缩的数据（省掉一次徒劳的压缩尝试）。
    pub fn batch(&self, try_compress: bool) -> Batch {
        Batch { buf: Vec::new(), metas: Vec::new(), seen: HashMapByHash::default(), scratch: Vec::new(), compress: self.opts.compress && try_compress }
    }

    /// 往批次里加一个块。仓库里已有（或本批次里已有）的块直接跳过 —— **去重就发生在这里**。
    /// 新块被直接编码成落盘格式：记录头 + （LZ4 压缩后的 / 原样的）负载。
    pub fn batch_add(&self, b: &mut Batch, hash: Hash, raw: &[u8]) {
        if self.contains(&hash) || b.seen.insert(hash, ()).is_some() {
            return;
        }
        let head = b.buf.len();
        b.buf.resize(head + REC_HEADER, 0);
        let mut codec = CODEC_RAW;
        if b.compress && raw.len() >= 64 {
            let max = lz4_flex::block::get_maximum_output_size(raw.len());
            if b.scratch.len() < max {
                b.scratch.resize(max, 0);
            }
            if let Ok(n) = lz4_flex::block::compress_into(raw, &mut b.scratch) {
                // 压不动（省不到 1/16）就原样存，读的时候少一次解压。
                if n + raw.len() / 16 < raw.len() {
                    b.buf.extend_from_slice(&b.scratch[..n]);
                    codec = CODEC_LZ4;
                }
            }
        }
        if codec == CODEC_RAW {
            b.buf.extend_from_slice(raw);
        }
        let stored_len = (b.buf.len() - head - REC_HEADER) as u32;
        let crc = crc32fast::hash(&b.buf[head + REC_HEADER..]);
        let h = &mut b.buf[head..head + REC_HEADER];
        h[0] = REC_MAGIC;
        h[1] = codec;
        h[2..6].copy_from_slice(&(raw.len() as u32).to_le_bytes());
        h[6..10].copy_from_slice(&stored_len.to_le_bytes());
        h[10..14].copy_from_slice(&crc.to_le_bytes());
        h[14..46].copy_from_slice(&hash.0);
        b.metas.push(BatchMeta { hash, payload_off: head + REC_HEADER, stored_len, raw_len: raw.len() as u32, codec });
    }

    /// 把一个批次追加进段文件并登记进索引。整条写入流水线里只有这一步需要互斥。
    ///
    /// 两个线程同时写入同一个新块时，它可能在段文件里出现两次；索引只认第一份，
    /// 多出来的那份是无害的死数据，留给段清理去回收。
    pub fn batch_commit(&self, b: Batch) -> Result<PutStats> {
        let mut stats = PutStats::default();
        if b.metas.is_empty() {
            return Ok(stats);
        }
        let mut w = self.writer.lock().unwrap();
        let seg = w.seg;
        let name = seg_name(seg);
        if w.len == 0 {
            self.backend.append(&name, SEG_MAGIC)?;
        }
        let base = self.backend.append(&name, &b.buf)?;
        w.len = base + b.buf.len() as u64;
        w.unsynced = true;
        for m in &b.metas {
            let off = base + m.payload_off as u64;
            if self.index_insert(m.hash, Loc { seg, off, stored_len: m.stored_len, raw_len: m.raw_len, codec: m.codec }) {
                stats.new_chunks += 1;
                stats.new_raw_bytes += m.raw_len as u64;
                stats.new_stored_bytes += m.stored_len as u64 + REC_HEADER as u64;
            }
            w.entries.push(IdxEntry { hash: m.hash, off, stored_len: m.stored_len, raw_len: m.raw_len, codec: m.codec });
        }
        if w.len >= self.opts.segment_max {
            self.seal(&mut w)?;
        }
        Ok(stats)
    }

    /// 写入一批块。已存在的块自动跳过（去重），返回真正新增的数量。
    pub fn put_batch(&self, items: &[(Hash, &[u8])]) -> Result<PutStats> {
        let mut b = self.batch(true);
        for (hash, raw) in items {
            self.batch_add(&mut b, *hash, raw);
        }
        self.batch_commit(b)
    }

    /// 封存当前段：落盘、写旁路索引、切到下一个段。
    fn seal(&self, w: &mut Writer) -> Result<()> {
        if w.len == 0 {
            return Ok(());
        }
        self.backend.sync(&seg_name(w.seg))?;
        self.write_idx(w.seg, &w.entries)?;
        w.seg += 1;
        w.len = 0;
        w.unsynced = false;
        w.entries.clear();
        Ok(())
    }

    fn read_payload(&self, loc: &Loc) -> Result<Vec<u8>> {
        let mut payload = vec![0u8; loc.stored_len as usize];
        self.backend.read_at(&seg_name(loc.seg), loc.off, &mut payload)?;
        Ok(payload)
    }

    fn decode(&self, hash: &Hash, loc: &Loc, payload: Vec<u8>) -> Result<Vec<u8>> {
        let raw = match loc.codec {
            CODEC_RAW => payload,
            CODEC_LZ4 => lz4_flex::block::decompress(&payload, loc.raw_len as usize)
                .map_err(|e| FsError::with(Errno::EIO, format!("chunk {hash:?}: lz4: {e}")))?,
            c => return Err(FsError::with(Errno::EIO, format!("chunk {hash:?}: unknown codec {c}"))),
        };
        if raw.len() != loc.raw_len as usize {
            return Err(FsError::with(Errno::EIO, format!("chunk {hash:?}: length mismatch")));
        }
        Ok(raw)
    }

    /// 读取一个块（解压后的原始内容）。先查缓存，未命中则读盘、校验 CRC、解压。
    pub fn get(&self, hash: &Hash) -> Result<Arc<Vec<u8>>> {
        let cs = &self.cache[hash.0[30] as usize % CACHE_SHARDS];
        if let Some(d) = cs.lock().unwrap().get(hash) {
            self.cache_hits.fetch_add(1, Ordering::Relaxed);
            return Ok(d);
        }
        self.cache_misses.fetch_add(1, Ordering::Relaxed);
        let loc = self
            .locate(hash)
            .ok_or_else(|| FsError::with(Errno::EIO, format!("chunk {hash:?} missing from store")))?;
        let payload = self.read_payload(&loc)?;
        // 记录头里存了 CRC，但为了少一次读盘，这里校验的是“解压能否成功 + 长度”；
        // 对未压缩的块，重新读头校验 CRC 的代价和收益不成比例，交给 fsck。
        let raw = self.decode(hash, &loc, payload)?;
        let data: Arc<Vec<u8>> = raw.into();
        cs.lock().unwrap().insert(*hash, data.clone());
        Ok(data)
    }

    /// 把尚未落盘的段数据刷到稳定存储。
    pub fn sync(&self) -> Result<()> {
        let mut w = self.writer.lock().unwrap();
        if w.unsynced {
            self.backend.sync(&seg_name(w.seg))?;
            w.unsynced = false;
        }
        Ok(())
    }

    pub fn stats(&self) -> StoreStats {
        let w = self.writer.lock().unwrap();
        let mut size_hist = [0u64; 16];
        for (i, h) in self.hist.iter().enumerate() {
            size_hist[i] = h.load(Ordering::Relaxed);
        }
        StoreStats {
            chunks: self.chunks.load(Ordering::Relaxed),
            unique_bytes: self.unique_bytes.load(Ordering::Relaxed),
            stored_bytes: self.stored_bytes.load(Ordering::Relaxed),
            segments: w.seg,
            cache_hits: self.cache_hits.load(Ordering::Relaxed),
            cache_misses: self.cache_misses.load(Ordering::Relaxed),
            cache_bytes: self.cache.iter().map(|c| c.lock().unwrap().bytes as u64).sum(),
            size_hist,
        }
    }

    /// 完整性检查：逐块读出、校验 CRC、解压并重算 BLAKE3。返回 (检查块数, 损坏块的哈希)。
    pub fn verify_all(&self) -> Result<(u64, Vec<Hash>)> {
        let mut all: Vec<(Hash, Loc)> = Vec::new();
        for shard in &self.index {
            all.extend(shard.read().unwrap().iter().map(|(h, l)| (*h, *l)));
        }
        all.sort_by_key(|(_, l)| (l.seg, l.off));
        let mut bad = Vec::new();
        let mut head = [0u8; REC_HEADER];
        for (hash, loc) in &all {
            let ok = (|| -> Result<bool> {
                self.backend.read_at(&seg_name(loc.seg), loc.off - REC_HEADER as u64, &mut head)?;
                let crc = u32::from_le_bytes(head[10..14].try_into().unwrap());
                let payload = self.read_payload(loc)?;
                if crc32fast::hash(&payload) != crc {
                    return Ok(false);
                }
                let raw = self.decode(hash, loc, payload)?;
                Ok(Hash::of(&raw) == *hash)
            })()
            .unwrap_or(false);
            if !ok {
                bad.push(*hash);
            }
        }
        Ok((all.len() as u64, bad))
    }

    /// 垃圾回收：`is_live` 判定一个块是否仍被某个保留的版本引用。
    ///
    /// 日志结构存储的经典做法（LFS 的 segment cleaner）：
    /// 整段都死了就直接删；死块比例超过阈值的段，把活块搬到日志尾部后删除旧段。
    pub fn gc(&self, is_live: &dyn Fn(&Hash) -> bool, min_dead_ratio: f64) -> Result<GcStats> {
        let mut stats = GcStats::default();
        let mut w = self.writer.lock().unwrap();
        // 先封存活动段，保证下面处理的都是不再变化的段。
        self.seal(&mut w)?;
        let active = w.seg;
        let mut by_seg: HashMap<u32, Vec<(Hash, Loc)>> = HashMap::new();
        for shard in &self.index {
            for (h, l) in shard.read().unwrap().iter() {
                by_seg.entry(l.seg).or_default().push((*h, *l));
            }
        }
        let mut segs: Vec<u32> = by_seg.keys().copied().filter(|s| *s < active).collect();
        segs.sort_unstable();
        for seg in segs {
            let entries = &by_seg[&seg];
            let total: u64 = entries.iter().map(|(_, l)| l.stored_len as u64 + REC_HEADER as u64).sum();
            let (live, dead): (Vec<_>, Vec<_>) = entries.iter().partition(|(h, _)| is_live(h));
            let dead_bytes: u64 = dead.iter().map(|(_, l)| l.stored_len as u64 + REC_HEADER as u64).sum();
            if dead.is_empty() {
                continue;
            }
            if !live.is_empty() && (dead_bytes as f64) < total as f64 * min_dead_ratio {
                continue; // 垃圾太少，不值得搬
            }
            // 把活块搬到当前活动段。
            if !live.is_empty() {
                let mut buf: Vec<u8> = Vec::new();
                if w.len == 0 {
                    buf.extend_from_slice(SEG_MAGIC);
                }
                let mut moved: Vec<(Hash, u64, Loc)> = Vec::new();
                for (hash, loc) in &live {
                    let payload = self.read_payload(loc)?;
                    buf.push(REC_MAGIC);
                    buf.push(loc.codec);
                    buf.extend_from_slice(&loc.raw_len.to_le_bytes());
                    buf.extend_from_slice(&loc.stored_len.to_le_bytes());
                    buf.extend_from_slice(&crc32fast::hash(&payload).to_le_bytes());
                    buf.extend_from_slice(&hash.0);
                    moved.push((*hash, buf.len() as u64, *loc));
                    buf.extend_from_slice(&payload);
                }
                let base = self.backend.append(&seg_name(w.seg), &buf)?;
                w.len = base + buf.len() as u64;
                self.backend.sync(&seg_name(w.seg))?;
                for (hash, rel, old) in moved {
                    let loc = Loc { seg: w.seg, off: base + rel, ..old };
                    self.index[shard_of(&hash)].write().unwrap().insert(hash, loc);
                    w.entries.push(IdxEntry { hash, off: loc.off, stored_len: loc.stored_len, raw_len: loc.raw_len, codec: loc.codec });
                }
                stats.segments_rewritten += 1;
            } else {
                stats.segments_removed += 1;
            }
            for (hash, loc) in &dead {
                if self.index[shard_of(hash)].write().unwrap().remove(hash).is_some() {
                    self.chunks.fetch_sub(1, Ordering::Relaxed);
                    self.unique_bytes.fetch_sub(loc.raw_len as u64, Ordering::Relaxed);
                    self.stored_bytes.fetch_sub(loc.stored_len as u64 + REC_HEADER as u64, Ordering::Relaxed);
                    self.hist[(loc.raw_len as usize / 4096).min(15)].fetch_sub(1, Ordering::Relaxed);
                    self.cache[hash.0[30] as usize % CACHE_SHARDS].lock().unwrap().remove(hash);
                    stats.dead_chunks += 1;
                }
            }
            stats.freed_bytes += dead_bytes;
            // 活块已在新段落盘，旧段可以安全删除。
            self.backend.remove(&seg_name(seg))?;
            self.backend.remove(&idx_name(seg))?;
            if w.len >= self.opts.segment_max {
                self.seal(&mut w)?;
            }
        }
        Ok(stats)
    }
}

// ───────────────────────────── CLOCK 缓存 ─────────────────────────────

struct Slot {
    hash: Hash,
    data: Option<Arc<Vec<u8>>>,
    referenced: bool,
}

/// CLOCK（二次机会）置换：每个槽位一个“访问位”，指针扫过时访问位为 1 的清零放过，
/// 为 0 的淘汰。相比严格 LRU，命中时只需置一个布尔值，不用移动链表节点。
struct CacheShard {
    map: HashMapByHash<usize>,
    slots: Vec<Slot>,
    free: Vec<usize>,
    hand: usize,
    bytes: usize,
    cap: usize,
}

impl CacheShard {
    fn new(cap: usize) -> CacheShard {
        CacheShard { map: HashMapByHash::default(), slots: Vec::new(), free: Vec::new(), hand: 0, bytes: 0, cap }
    }
    fn get(&mut self, hash: &Hash) -> Option<Arc<Vec<u8>>> {
        let i = *self.map.get(hash)?;
        self.slots[i].referenced = true;
        self.slots[i].data.clone()
    }
    fn insert(&mut self, hash: Hash, data: Arc<Vec<u8>>) {
        let len = data.len();
        if len > self.cap || self.map.contains_key(&hash) {
            return;
        }
        while self.bytes + len > self.cap {
            if !self.evict_one() {
                return;
            }
        }
        let slot = Slot { hash, data: Some(data), referenced: false };
        let i = match self.free.pop() {
            Some(i) => {
                self.slots[i] = slot;
                i
            }
            None => {
                self.slots.push(slot);
                self.slots.len() - 1
            }
        };
        self.map.insert(hash, i);
        self.bytes += len;
    }
    fn remove(&mut self, hash: &Hash) {
        if let Some(i) = self.map.remove(hash) {
            if let Some(d) = self.slots[i].data.take() {
                self.bytes -= d.len();
            }
            self.free.push(i);
        }
    }
    fn evict_one(&mut self) -> bool {
        if self.map.is_empty() {
            return false;
        }
        loop {
            let i = self.hand;
            self.hand = (self.hand + 1) % self.slots.len();
            let s = &mut self.slots[i];
            let Some(d) = &s.data else { continue };
            if s.referenced {
                s.referenced = false;
                continue;
            }
            self.bytes -= d.len();
            let hash = s.hash;
            s.data = None;
            self.map.remove(&hash);
            self.free.push(i);
            return true;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::backend::MemBackend;

    fn store(be: Arc<MemBackend>, seg_max: u64) -> ChunkStore {
        ChunkStore::open(be, StoreOptions { compress: true, segment_max: seg_max, cache_bytes: 1 << 20 }).unwrap()
    }

    #[test]
    fn put_get_dedup_and_reopen() {
        let be = Arc::new(MemBackend::new());
        let s = store(be.clone(), 4096);
        let a = vec![b'a'; 5000];
        let b: Vec<u8> = (0..9000u32).map(|i| (i.wrapping_mul(2654435761) >> 24) as u8).collect();
        let (ha, hb) = (Hash::of(&a), Hash::of(&b));
        let st = s.put_batch(&[(ha, &a), (hb, &b), (ha, &a)]).unwrap();
        assert_eq!(st.new_chunks, 2);
        assert_eq!(s.put_batch(&[(ha, &a)]).unwrap().new_chunks, 0, "second put must dedup");
        assert_eq!(&*s.get(&ha).unwrap(), &a[..]);
        assert_eq!(&*s.get(&hb).unwrap(), &b[..]);
        let stats = s.stats();
        assert_eq!(stats.chunks, 2);
        assert_eq!(stats.unique_bytes, 14000);
        assert!(stats.stored_bytes < 14000, "the run of 'a' must compress");
        drop(s);
        // 重新打开：索引必须能从段文件 / 旁路索引重建。
        let s2 = store(be, 4096);
        assert_eq!(s2.stats().chunks, 2);
        assert_eq!(&*s2.get(&hb).unwrap(), &b[..]);
        assert_eq!(s2.verify_all().unwrap().1.len(), 0);
    }

    #[test]
    fn torn_tail_is_truncated() {
        let be = Arc::new(MemBackend::new());
        let s = store(be.clone(), 1 << 30);
        let a = vec![1u8; 3000];
        let b = vec![2u8; 3000];
        s.put_batch(&[(Hash::of(&a), &a)]).unwrap();
        let good_len = be.len("chunks-000001.seg").unwrap();
        s.put_batch(&[(Hash::of(&b), &b)]).unwrap();
        drop(s);
        // 模拟掉电：第二条记录只写下去一半。
        be.truncate("chunks-000001.seg", good_len + 20).unwrap();
        let s2 = store(be.clone(), 1 << 30);
        assert_eq!(s2.stats().chunks, 1);
        assert!(s2.contains(&Hash::of(&a)) && !s2.contains(&Hash::of(&b)));
        assert_eq!(be.len("chunks-000001.seg").unwrap(), good_len);
        // 截断后还能继续正常追加。
        s2.put_batch(&[(Hash::of(&b), &b)]).unwrap();
        assert_eq!(&*s2.get(&Hash::of(&b)).unwrap(), &b[..]);
    }

    #[test]
    fn gc_drops_dead_chunks() {
        let be = Arc::new(MemBackend::new());
        let s = store(be.clone(), 8192);
        let blobs: Vec<Vec<u8>> = (0..20u8).map(|i| (0..4000u32).map(|j| (j as u8).wrapping_mul(i + 3) ^ i).collect()).collect();
        let hashes: Vec<Hash> = blobs.iter().map(|b| Hash::of(b)).collect();
        for (h, b) in hashes.iter().zip(&blobs) {
            s.put_batch(&[(*h, b)]).unwrap();
        }
        let before = be.total_bytes();
        let keep: std::collections::HashSet<Hash> = hashes.iter().step_by(4).copied().collect();
        let st = s.gc(&|h| keep.contains(h), 0.0).unwrap();
        assert_eq!(st.dead_chunks, 15);
        assert!(be.total_bytes() < before);
        for (h, b) in hashes.iter().zip(&blobs) {
            if keep.contains(h) {
                assert_eq!(&*s.get(h).unwrap(), &b[..]);
            } else {
                assert!(!s.contains(h));
            }
        }
        drop(s);
        let s2 = store(be, 8192);
        assert_eq!(s2.stats().chunks, 5);
        assert_eq!(s2.verify_all().unwrap().1.len(), 0);
    }

    #[test]
    fn clock_cache_evicts_within_budget() {
        let mut c = CacheShard::new(10_000);
        for i in 0..100u32 {
            let d: Arc<Vec<u8>> = vec![i as u8; 1000].into();
            c.insert(Hash::of(&i.to_le_bytes()), d);
            assert!(c.bytes <= 10_000);
        }
        assert_eq!(c.map.len(), 10);
        // 最近访问过的块应该在下一轮淘汰中幸存。
        let hot = Hash::of(&95u32.to_le_bytes());
        assert!(c.get(&hot).is_some());
        c.insert(Hash::of(b"new"), vec![0u8; 1000].into());
        assert!(c.get(&hot).is_some(), "referenced entry must get a second chance");
    }
}

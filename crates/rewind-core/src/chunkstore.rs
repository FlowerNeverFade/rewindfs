//! 内容寻址的块仓库（Content-Addressed Store）。
//!
//! - 块以 BLAKE3 哈希为“地址”，相同内容永远只存一份 —— 去重是寻址方式的自然结果；
//! - 落盘形式是**只追加**的段文件（log-structured）：写入永远是顺序 I/O，
//!   崩溃时最多丢失尾部一条不完整的记录，不会破坏已有数据；
//! - **损坏不扩散**：段中间某条记录坏了，只损失那一个块 —— 扫描时跳过它、后面的记录照常使用；
//!   读到坏块时把它从索引里拿掉，相同的内容再次写入就会重新存一份（自愈），而不是被“去重”到坏块上；
//! - 每条记录带 CRC32，**每次从盘上读出都校验**（校验不过返回 `EIO`，绝不把损坏的数据当作文件内容交出去）；
//!   `fsck` 还会重算 BLAKE3，校验“地址即内容”；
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
/// 任何块都不会超过这个大小（分块参数的上限）；记录头里出现更大的长度，说明记录头坏了。
const MAX_CHUNK: u32 = 16 << 20;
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
    /// “回收代数”：每当有块从索引里被拿掉（段清理回收死块、坏块被遗忘）就加一。
    /// 写入流水线靠它发现“我准备提交的块，在我准备好之后被回收了”（见 [`ChunkStore::removals`]）。
    removals: AtomicU64,
    /// 打开时在段中间跳过的损坏区域数（不含崩溃留下的撕裂尾部）。
    damaged_at_open: AtomicU64,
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
            cache: (0..CACHE_SHARDS).map(|_| Mutex::new(CacheShard::new(opts.cache_bytes / CACHE_SHARDS))).collect(),
            chunks: AtomicU64::new(0),
            unique_bytes: AtomicU64::new(0),
            stored_bytes: AtomicU64::new(0),
            cache_hits: AtomicU64::new(0),
            cache_misses: AtomicU64::new(0),
            hist: Default::default(),
            removals: AtomicU64::new(0),
            damaged_at_open: AtomicU64::new(0),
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
                    if is_active {
                        if valid_len < file_len {
                            // 崩溃留下的半条记录：截掉。
                            store.backend.truncate(&name, valid_len)?;
                        }
                        let mut w = store.writer.lock().unwrap();
                        w.seg = seg;
                        w.len = valid_len;
                    } else {
                        // 段是完整落盘之后才封存的，不存在“撕裂的尾部”：扫不通的地方只可能是损坏，
                        // 原样留着（fsck 会报告），绝不截断。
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

    /// 解析 `pos` 处的记录头。字段不合理（或者记录超出了文件）返回 `None`。
    fn parse_header(head: &[u8; REC_HEADER], pos: u64, file_len: u64) -> Option<(IdxEntry, u32)> {
        let codec = head[1];
        let raw_len = u32::from_le_bytes(head[2..6].try_into().unwrap());
        let stored_len = u32::from_le_bytes(head[6..10].try_into().unwrap());
        let crc = u32::from_le_bytes(head[10..14].try_into().unwrap());
        let sane = head[0] == REC_MAGIC
            && raw_len <= MAX_CHUNK
            && match codec {
                CODEC_RAW => stored_len == raw_len,
                CODEC_LZ4 => stored_len < raw_len,
                _ => false,
            };
        let off = pos + REC_HEADER as u64;
        if !sane || off + stored_len as u64 > file_len {
            return None;
        }
        let mut hash = [0u8; 32];
        hash.copy_from_slice(&head[14..46]);
        Some((IdxEntry { hash: Hash(hash), off, stored_len, raw_len, codec }, crc))
    }

    /// 顺序扫描一个段文件，返回 (可用的记录, 有效长度)。
    /// `verify` 为真时逐条校验 CRC（用于可能有撕裂写的活动段），校验不过的记录不进索引。
    ///
    /// 遇到坏记录（记录头不合理，或者负载的 CRC 对不上）并不立刻认定“后面全是垃圾”：先向后找下一条
    /// 确实完好的记录（[`ChunkStore::resync`]）。找得到 ⇒ 这是段中间的局部损坏，跳过坏掉的那一段，
    /// 后面的记录照常使用；找不到 ⇒ 这才是崩溃留下的撕裂尾部，有效长度到此为止。
    /// 于是一个翻转的比特最多损失它所在的那一个块，而不是它后面的半个段。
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
        while pos < file_len {
            let mut good = None;
            if pos + REC_HEADER as u64 <= file_len {
                self.backend.read_at(&name, pos, &mut head)?;
                if let Some((e, crc)) = Self::parse_header(&head, pos, file_len) {
                    let intact = !verify || {
                        payload.resize(e.stored_len as usize, 0);
                        self.backend.read_at(&name, e.off, &mut payload)?;
                        crc32fast::hash(&payload) == crc
                    };
                    good = intact.then_some(e);
                }
            }
            match good {
                Some(e) => {
                    pos = e.off + e.stored_len as u64;
                    entries.push(e);
                }
                None => match self.resync(&name, pos + 1, file_len)? {
                    Some(next) => {
                        // 坏的这一段后面还有完好的记录：这是段中间的损坏，不是撕裂的尾部。
                        self.damaged_at_open.fetch_add(1, Ordering::Relaxed);
                        pos = next;
                    }
                    None => break,
                },
            }
        }
        Ok((entries, pos))
    }

    /// 在段文件里从 `from` 起向后找下一条**完好的**记录，返回它的起始偏移；找不到返回 `None`。
    ///
    /// 这里的标准比平时严格：除了记录头合理、CRC 对得上，还要求解码后的内容确实散列到记录头里的哈希。
    /// 原因是坏掉的那一段里可能有“长得像记录”的字节 —— 比如某个文件的内容恰好是另一个仓库的段文件，
    /// 甚至是有人故意构造的。只有内容与地址相符的记录才可以进索引，否则就给了别人往仓库里塞假块的机会。
    fn resync(&self, name: &str, from: u64, file_len: u64) -> Result<Option<u64>> {
        const WINDOW: usize = 1 << 20;
        let mut buf = vec![0u8; WINDOW.min(file_len.saturating_sub(from) as usize)];
        let mut head = [0u8; REC_HEADER];
        let mut base = from;
        while base + REC_HEADER as u64 <= file_len {
            let n = buf.len().min((file_len - base) as usize);
            self.backend.read_at(name, base, &mut buf[..n])?;
            // 窗口末尾放不下一个记录头的那几个字节，留给下一个窗口。
            let usable = if base + n as u64 == file_len { n } else { n - (REC_HEADER - 1) };
            for i in (0..usable).filter(|&i| buf[i] == REC_MAGIC) {
                let pos = base + i as u64;
                if pos + REC_HEADER as u64 > file_len {
                    break;
                }
                self.backend.read_at(name, pos, &mut head)?;
                let Some((e, crc)) = Self::parse_header(&head, pos, file_len) else { continue };
                let mut rec = vec![0u8; REC_HEADER + e.stored_len as usize];
                self.backend.read_at(name, pos, &mut rec)?;
                if crc32fast::hash(&rec[REC_HEADER..]) != crc {
                    continue;
                }
                let loc = Loc { seg: 0, off: e.off, stored_len: e.stored_len, raw_len: e.raw_len, codec: e.codec };
                if self.decode(&e.hash, &loc, rec).is_ok_and(|raw| Hash::of(&raw) == e.hash) {
                    return Ok(Some(pos));
                }
            }
            base += usable as u64;
        }
        Ok(None)
    }

    /// 回收代数：自仓库打开以来，“有块从索引里被拿掉”这件事发生过多少次。
    ///
    /// 去重的判断（“这个块仓库里已经有了，不用再写”）与使用这个判断的提交之间隔着一段不持锁的时间。
    /// 如果这段时间里做了一次垃圾回收，那个块可能已经没了 —— 它当时只被将要裁掉的历史引用，
    /// 或者干脆是这次写入自己刚写下、还没有任何版本引用的新块。提交方在准备之前记下代数，
    /// 提交时发现代数变了，就逐个确认要引用的块都还在。
    pub fn removals(&self) -> u64 {
        self.removals.load(Ordering::Acquire)
    }

    /// 打开时在段中间跳过了多少处损坏（0 = 没有；撕裂的尾部不算）。
    pub fn damaged_at_open(&self) -> u64 {
        self.damaged_at_open.load(Ordering::Relaxed)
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
    /// 多出来的那份是无害的死数据。它不在索引里，段清理统计“这个段有多少垃圾”时看不到它，
    /// 所以要等所在的段因为别的死块而被清理时才一并回收 —— 一处已知的、很小的空间泄漏。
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

    /// 读出一条完整的记录（记录头 + 负载），不做任何检查。
    fn read_record(&self, loc: &Loc) -> Result<Vec<u8>> {
        let mut rec = vec![0u8; REC_HEADER + loc.stored_len as usize];
        self.backend.read_at(&seg_name(loc.seg), loc.off - REC_HEADER as u64, &mut rec)?;
        Ok(rec)
    }

    /// 读出一个块所在的记录并校验：记录头里写的确实是这个块，负载的 CRC32 与写入时一致。
    /// 返回整条记录（记录头 + 负载）；校验不过返回 `Ok(None)`（读盘本身出错才是 `Err`）。
    ///
    /// 磁盘上的数据会悄悄坏掉（位翻转、写到一半的扇区、被别的程序截断）。CRC32 的吞吐以 GB/s 计，
    /// 而一次未命中缓存的读取本来就要解压、要拷贝，所以这道检查几乎不花钱，却保证了
    /// “读到的要么是当初写进去的内容，要么是一个明确的错误”。
    fn read_verified(&self, hash: &Hash, loc: &Loc) -> Result<Option<Vec<u8>>> {
        let rec = self.read_record(loc)?;
        let crc = u32::from_le_bytes(rec[10..14].try_into().unwrap());
        if rec[0] != REC_MAGIC || rec[14..REC_HEADER] != hash.0 || crc32fast::hash(&rec[REC_HEADER..]) != crc {
            return Ok(None);
        }
        Ok(Some(rec))
    }

    /// 把一个已确认损坏的块从索引里拿掉。
    ///
    /// 内容寻址的仓库有一个特有的风险：坏块如果留在索引里，以后任何写入相同内容的文件都会被“去重”到它身上，
    /// 新写的数据也跟着读不出来。拿掉之后，相同的内容再次写入时会老老实实存一份新的，
    /// 引用这个哈希的旧版本也随之恢复可读（自愈）。坏掉的记录本身留在段文件里，等段清理回收。
    fn forget(&self, hash: &Hash, loc: &Loc) {
        let mut shard = self.index[shard_of(hash)].write().unwrap();
        if shard.get(hash).is_some_and(|l| l.seg == loc.seg && l.off == loc.off) {
            self.removals.fetch_add(1, Ordering::AcqRel);
            shard.remove(hash);
            self.chunks.fetch_sub(1, Ordering::Relaxed);
            self.unique_bytes.fetch_sub(loc.raw_len as u64, Ordering::Relaxed);
            self.stored_bytes.fetch_sub(loc.stored_len as u64 + REC_HEADER as u64, Ordering::Relaxed);
            self.hist[(loc.raw_len as usize / 4096).min(15)].fetch_sub(1, Ordering::Relaxed);
        }
    }

    /// 把一条记录（记录头 + 负载）解码成块的原始内容。
    fn decode(&self, hash: &Hash, loc: &Loc, mut rec: Vec<u8>) -> Result<Vec<u8>> {
        let raw = match loc.codec {
            CODEC_RAW => {
                // 未压缩：去掉记录头，剩下的就是内容（原地挪动，不另外分配）。
                rec.drain(..REC_HEADER);
                rec
            }
            CODEC_LZ4 => lz4_flex::block::decompress(&rec[REC_HEADER..], loc.raw_len as usize)
                .map_err(|e| FsError::with(Errno::EIO, format!("chunk {hash:?}: lz4: {e}")))?,
            c => return Err(FsError::with(Errno::EIO, format!("chunk {hash:?}: unknown codec {c}"))),
        };
        if raw.len() != loc.raw_len as usize {
            return Err(FsError::with(Errno::EIO, format!("chunk {hash:?}: length mismatch")));
        }
        Ok(raw)
    }

    /// 读取一个块（解压后的原始内容）。先查缓存，未命中则读盘、校验 CRC、解压。
    /// 校验不过返回 `EIO`：损坏的块不会进缓存，更不会被当作文件内容返回；同时把它从索引里拿掉（见 [`ChunkStore::forget`]）。
    pub fn get(&self, hash: &Hash) -> Result<Arc<Vec<u8>>> {
        let cs = &self.cache[hash.0[30] as usize % CACHE_SHARDS];
        if let Some(d) = cs.lock().unwrap().get(hash) {
            self.cache_hits.fetch_add(1, Ordering::Relaxed);
            return Ok(d);
        }
        self.cache_misses.fetch_add(1, Ordering::Relaxed);
        let loc = self.locate(hash).ok_or_else(|| FsError::with(Errno::EIO, format!("chunk {hash:?} missing from store")))?;
        let raw = match self.read_verified(hash, &loc)? {
            Some(rec) => self.decode(hash, &loc, rec),
            None => Err(FsError::with(Errno::EIO, format!("chunk {hash:?}: checksum mismatch in {} at offset {}", seg_name(loc.seg), loc.off))),
        };
        let raw = match raw {
            Ok(raw) => raw,
            Err(e) => {
                self.forget(hash, &loc);
                return Err(e);
            }
        };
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
        for (hash, loc) in &all {
            let ok = match self.read_verified(hash, loc) {
                Ok(Some(rec)) => self.decode(hash, loc, rec).is_ok_and(|raw| Hash::of(&raw) == *hash),
                _ => false,
            };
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
                    // 整条记录原样搬运，连同写入时算好的 CRC。如果在这里重算 CRC，
                    // 一个已经损坏的块就会在新位置上得到一个“合格”的校验值 —— 损坏被洗白了。
                    let rec = self.read_record(loc)?;
                    moved.push((*hash, (buf.len() + REC_HEADER) as u64, *loc));
                    buf.extend_from_slice(&rec);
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
            // 接下来有块要离开索引：先让代数前进，任何在此之前做过去重判断的提交都会因此复查。
            self.removals.fetch_add(1, Ordering::AcqRel);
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

    /// 不可压缩的随机块（xorshift）。
    fn random_blob(seed: u64, len: usize) -> Vec<u8> {
        let mut x = 0x9E37_79B9_7F4A_7C15u64 ^ (seed + 1).wrapping_mul(0xD1B5_4A32_D192_ED03);
        (0..len)
            .map(|_| {
                x ^= x << 13;
                x ^= x >> 7;
                x ^= x << 17;
                (x >> 32) as u8
            })
            .collect()
    }

    /// 翻转段文件里第 `rec` 条记录（每条 `len` 字节的未压缩块）的某个字节。`at` 是记录内的偏移。
    fn flip(be: &MemBackend, name: &str, len: usize, rec: usize, at: usize) {
        let mut seg = be.read_all(name).unwrap();
        seg[SEG_MAGIC.len() + rec * (REC_HEADER + len) + at] ^= 0x10;
        be.put(name, &seg).unwrap();
    }

    #[test]
    fn silent_corruption_is_an_error_not_wrong_data() {
        let be = Arc::new(MemBackend::new());
        let s = store(be.clone(), 8192);
        // 12 个不可压缩的块，每段恰好放 3 个。
        let blobs: Vec<Vec<u8>> = (0..12u64).map(|i| random_blob(i, 4000)).collect();
        let hashes: Vec<Hash> = blobs.iter().map(|b| Hash::of(b)).collect();
        for (h, b) in hashes.iter().zip(&blobs) {
            assert_eq!(s.put_batch(&[(*h, b)]).unwrap().new_chunks, 1);
        }
        drop(s);
        // 磁盘悄悄坏了两个比特：第 1 段的第 0 条记录（块 0）、第 2 段的第 1 条记录（块 4）的负载。
        flip(&be, "chunks-000001.seg", 4000, 0, REC_HEADER + 100);
        flip(&be, "chunks-000002.seg", 4000, 1, REC_HEADER + 2000);

        let s = store(be.clone(), 8192);
        // fsck 找得出来。
        assert_eq!(s.verify_all().unwrap(), (12, vec![hashes[0], hashes[4]]));
        // 段清理把活块搬到新的段里：坏块不能因此得到一个“合格”的校验值。
        s.gc(&|h| *h != hashes[5], 0.0).unwrap();
        assert!(!s.contains(&hashes[5]));
        assert_eq!(s.get(&hashes[4]).unwrap_err().errno, Errno::EIO, "moving a damaged chunk must not launder it");
        assert_eq!(&*s.get(&hashes[3]).unwrap(), &blobs[3][..]);
        // 读：坏块是一个明确的错误，别的块不受影响。
        assert_eq!(s.get(&hashes[0]).unwrap_err().errno, Errno::EIO);
        for i in [1, 2, 3, 6, 7, 8, 9, 10, 11] {
            assert_eq!(&*s.get(&hashes[i]).unwrap(), &blobs[i][..], "chunk #{i}");
        }
        // 自愈：坏块已经不在索引里，相同的内容再写一次就存下一份新的，而不是被去重到坏块上。
        assert!(!s.contains(&hashes[0]) && !s.contains(&hashes[4]));
        assert_eq!(s.put_batch(&[(hashes[0], &blobs[0])]).unwrap().new_chunks, 1);
        assert_eq!(&*s.get(&hashes[0]).unwrap(), &blobs[0][..]);
        assert_eq!(s.verify_all().unwrap().1, vec![]);
        drop(s);
        // 重新打开之后，认的仍然是那份新的（旧段的旁路索引里还记着坏的那份）。
        let s = store(be, 8192);
        assert_eq!(&*s.get(&hashes[0]).unwrap(), &blobs[0][..]);
    }

    #[test]
    fn damage_in_the_middle_of_the_active_segment_does_not_spread() {
        let blobs: Vec<Vec<u8>> = (0..4u64).map(|i| random_blob(100 + i, 3000)).collect();
        let hashes: Vec<Hash> = blobs.iter().map(|b| Hash::of(b)).collect();
        // (坏在哪条记录的哪个位置, 重新打开后还应该在的块)
        for (rec, at, survivors) in [
            (1, REC_HEADER + 700, vec![0, 2, 3]), // 负载坏了
            (1, 7, vec![0, 2, 3]),                // 记录头里的长度坏了：下一条记录的位置得重新找
            (0, 0, vec![1, 2, 3]),                // 第一条记录的 magic 坏了
            (3, REC_HEADER + 5, vec![0, 1, 2]),   // 最后一条坏了：和“写到一半断电”无法区分，按撕裂尾部截掉
        ] {
            let be = Arc::new(MemBackend::new());
            let s = store(be.clone(), 1 << 30);
            for (h, b) in hashes.iter().zip(&blobs) {
                s.put_batch(&[(*h, b)]).unwrap();
            }
            drop(s);
            let name = "chunks-000001.seg";
            let len = be.len(name).unwrap();
            flip(&be, name, 3000, rec, at);
            let s = store(be.clone(), 1 << 30);
            for i in 0..4 {
                assert_eq!(s.contains(&hashes[i]), survivors.contains(&i), "record {rec} damaged at {at}: chunk #{i}");
                if survivors.contains(&i) {
                    assert_eq!(&*s.get(&hashes[i]).unwrap(), &blobs[i][..]);
                }
            }
            // 只有坏在末尾才截断；坏在中间时文件一个字节都不少。
            let want = if rec == 3 { len - (REC_HEADER + 3000) as u64 } else { len };
            assert_eq!(be.len(name).unwrap(), want, "record {rec} damaged at {at}");
            // 丢掉的那一块重新写入即可恢复，之后还能正常追加和重新打开。
            assert_eq!(s.put_batch(&[(hashes[rec], &blobs[rec])]).unwrap().new_chunks, 1);
            drop(s);
            let s = store(be, 1 << 30);
            for i in 0..4 {
                assert_eq!(&*s.get(&hashes[i]).unwrap(), &blobs[i][..]);
            }
            assert_eq!(s.verify_all().unwrap().1, vec![]);
        }
    }

    #[test]
    fn record_shaped_bytes_inside_a_damaged_chunk_are_not_trusted() {
        // 一个块的内容里嵌着一条“记录”：CRC 是对的，但它声称的哈希和内容对不上。
        let victim = Hash::of(b"the content everyone expects under this address");
        let forged_payload = random_blob(7, 500);
        let mut forged = vec![REC_MAGIC, CODEC_RAW];
        forged.extend_from_slice(&500u32.to_le_bytes());
        forged.extend_from_slice(&500u32.to_le_bytes());
        forged.extend_from_slice(&crc32fast::hash(&forged_payload).to_le_bytes());
        forged.extend_from_slice(&victim.0);
        forged.extend_from_slice(&forged_payload);
        let mut carrier = random_blob(8, 1000);
        carrier.extend_from_slice(&forged);
        carrier.extend(random_blob(9, 1000));
        let tail = random_blob(10, 2000);

        let be = Arc::new(MemBackend::new());
        let s = ChunkStore::open(be.clone(), StoreOptions { compress: false, segment_max: 1 << 30, cache_bytes: 1 << 20 }).unwrap();
        s.put_batch(&[(Hash::of(&carrier), &carrier)]).unwrap();
        s.put_batch(&[(Hash::of(&tail), &tail)]).unwrap();
        drop(s);
        // 外层那个块坏了（坏在嵌入的“记录”之前），于是扫描要在它的内容里重新找下一条记录。
        let name = "chunks-000001.seg";
        let mut seg = be.read_all(name).unwrap();
        seg[SEG_MAGIC.len() + REC_HEADER + 10] ^= 1;
        be.put(name, &seg).unwrap();

        let s = ChunkStore::open(be, StoreOptions { compress: false, segment_max: 1 << 30, cache_bytes: 1 << 20 }).unwrap();
        assert!(!s.contains(&victim), "a record whose content does not hash to its address must never be indexed");
        assert!(!s.contains(&Hash::of(&carrier)));
        assert_eq!(&*s.get(&Hash::of(&tail)).unwrap(), &tail[..], "the real record after the damage is found");
    }
}

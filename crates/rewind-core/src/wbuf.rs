//! 写缓冲与增量重分块。
//!
//! # 写缓冲（[`WriteBuf`]）
//!
//! `write()` 并不立刻产生新版本：数据先进入每个 inode 一份的写缓冲（一组互不重叠的
//! 脏区间），等到 `close` / `fsync` / 缓冲超限 / 空闲超时再一次性**提交**成一个版本。
//! 这样“保存一次文件”恰好对应一个版本，而不是每个 4 KiB 的 `write` 一个版本。
//! 缓冲期间的读请求要能看到尚未提交的数据（read-your-writes），由 [`WriteBuf::read`] 负责叠加。
//!
//! # 增量重分块（[`rechunk_region`]）
//!
//! 提交时并不把整个文件重新分块。内容定义分块的切点只取决于“本块起点之后的内容”，
//! 所以只需要：
//!
//! 1. 原样保留第一个脏字节所在块之前的所有旧块；
//! 2. 从那个块的起点开始重新分块，穿过被修改的范围；
//! 3. 一旦在修改范围之后产生的新切点**恰好落在旧版本的某个块边界上**，
//!    说明切点已经与旧版本重新同步 —— 之后的旧块全部原样复用。
//!
//! 于是改动文件中间的 4 KiB，只会读回并重新计算附近几十 KiB，
//! 而且得到的结果与“把新内容从头完整分块”**逐块相同**（单元测试验证了这一点）。

use crate::cdc::{self, ChunkParams};
use crate::entropy::Histogram;
use crate::state::{ChunkRef, Region};
use crate::types::*;
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

/// 整块缓冲的容量：恰好一个逻辑区。
const BLOCK: usize = crate::REGION_SIZE;
/// 脏区间长到这么大，就换用（可复用的）整块缓冲。
const BIG_EXTENT: usize = 256 << 10;
/// 复用池最多留多少块（浏览器里内存金贵，少留）。
const POOL_MAX: usize = if cfg!(target_arch = "wasm32") { 2 } else { 32 };

/// 整块缓冲的复用池。
///
/// 连续写大文件时，写缓冲每提交一轮就整体丢弃、再重新长出来。如果每次都向操作系统要新内存，
/// 每个 4 KiB 页都要经历一次缺页中断和清零 —— 实测这比拷贝数据本身还慢得多。
/// 把用过的整块缓冲留下来复用，这部分开销就消失了。
static POOL: Mutex<Vec<Vec<u8>>> = Mutex::new(Vec::new());

fn pool_take() -> Vec<u8> {
    let reused = POOL.lock().ok().and_then(|mut p| p.pop());
    reused.unwrap_or_else(|| Vec::with_capacity(BLOCK))
}

fn pool_give(mut v: Vec<u8>) {
    if v.capacity() == BLOCK {
        v.clear();
        if let Ok(mut p) = POOL.lock() {
            if p.len() < POOL_MAX {
                p.push(v);
            }
        }
    }
}

/// 把复用池收缩到至多 `keep` 块（空闲时由宿主调用，把内存还给操作系统）。
pub fn pool_trim(keep: usize) {
    if let Ok(mut p) = POOL.lock() {
        p.truncate(keep);
        p.shrink_to_fit();
    }
}

/// 一个 inode 尚未提交的修改。
///
/// 脏数据存成一组互不重叠的区间，并且**区间不跨越逻辑区边界**（每 4 MiB 一个区）：
/// 提交时每个区恰好对应自己的那几段数据，被整段写满的区可以零拷贝地直接分块；
/// 长大了的区间住进一块可复用的整块缓冲（见 [`POOL`]），之后在本区内追加不再重新分配。
pub struct WriteBuf {
    /// 缓冲建立时已提交版本的大小。
    pub base_size: u64,
    /// 当前逻辑大小（已计入缓冲中的写入与截断）。
    pub size: u64,
    /// 已提交数据中偏移 ≥ `valid` 的部分已被截断丢弃（读出为 0）。
    pub valid: u64,
    extents: BTreeMap<u64, Vec<u8>>,
    dirty_bytes: usize,
    /// 累计写入的字节数（重复覆盖也计入）。
    pub written: u64,
    /// 最后一次写入 / 截断发生的时间（由宿主填写）。提交时用它作为文件的 mtime，
    /// 这样“写完”与“提交”之间 mtime 不会跳变 —— 内核据此判断页缓存是否仍然有效。
    pub mtime: Option<TimeNs>,
    hist: Histogram,
    /// 区间对齐的粒度（测试里会用很小的值，把区边界上的拆分与合并反复演练）。
    region: u64,
}

impl Drop for WriteBuf {
    fn drop(&mut self) {
        for (_, v) in std::mem::take(&mut self.extents) {
            pool_give(v);
        }
    }
}

impl WriteBuf {
    pub fn new(base_size: u64) -> WriteBuf {
        WriteBuf::with_region(base_size, crate::REGION_SIZE as u64)
    }

    pub fn with_region(base_size: u64, region: u64) -> WriteBuf {
        WriteBuf {
            base_size,
            size: base_size,
            valid: base_size,
            extents: BTreeMap::new(),
            dirty_bytes: 0,
            written: 0,
            mtime: None,
            hist: Histogram::new(),
            region: region.clamp(1, BLOCK as u64),
        }
    }

    pub fn is_dirty(&self) -> bool {
        !self.extents.is_empty() || self.size != self.base_size || self.valid != self.base_size
    }

    /// 缓冲占用的内存字节数。
    pub fn dirty_bytes(&self) -> usize {
        self.dirty_bytes
    }

    /// 本次缓冲中写入内容的香农熵；没写过数据返回 `None`。
    pub fn entropy(&self) -> Option<f32> {
        (self.hist.total() > 0).then(|| self.hist.entropy())
    }

    /// 写入 `[off, off+len)`，与同一个逻辑区内已有的脏区间合并。顺序追加写是 O(len) 的。
    pub fn write(&mut self, off: u64, data: &[u8]) {
        if data.is_empty() {
            return;
        }
        self.hist.add(data);
        self.written += data.len() as u64;
        let mut pos = 0usize;
        while pos < data.len() {
            let o = off + pos as u64;
            let region_start = o / self.region * self.region;
            let region_end = region_start + self.region;
            let n = (data.len() - pos).min((region_end - o) as usize);
            self.write_piece(o, &data[pos..pos + n], region_start, region_end);
            pos += n;
        }
        self.size = self.size.max(off + data.len() as u64);
    }

    /// 写入完全落在逻辑区 `[region_start, region_end)` 之内的一段。
    fn write_piece(&mut self, off: u64, data: &[u8], region_start: u64, region_end: u64) {
        let end = off + data.len() as u64;
        // 起点之前、与本次写入相接或重叠的那个区间（如果有，且在同一个区内）。
        let mut start = off;
        if let Some((&s, v)) = self.extents.range(region_start..=off).next_back() {
            if s + v.len() as u64 >= off {
                start = s;
            }
        }
        let keys: Vec<u64> = self.extents.range(start..=end).map(|(k, _)| *k).filter(|k| *k < region_end).collect();
        let mut buf: Vec<u8> = Vec::new();
        let mut first = true;
        for k in keys {
            let v = self.extents.remove(&k).unwrap();
            self.dirty_bytes -= v.len();
            if first && k == start {
                // 以最前面的区间为基础，把新数据写进去 / 接上去。
                buf = v;
                let rel = (off - start) as usize;
                if buf.len() >= rel + data.len() {
                    buf[rel..rel + data.len()].copy_from_slice(data);
                } else {
                    buf.truncate(rel);
                    Self::make_room(&mut buf, data.len());
                    buf.extend_from_slice(data);
                }
            } else {
                if first {
                    Self::make_room(&mut buf, data.len());
                    buf.extend_from_slice(data);
                }
                // 后续区间：只保留超出当前末尾的部分。
                let cur_end = start + buf.len() as u64;
                let v_end = k + v.len() as u64;
                if v_end > cur_end {
                    let tail = &v[(cur_end - k) as usize..];
                    Self::make_room(&mut buf, tail.len());
                    buf.extend_from_slice(tail);
                }
                pool_give(v);
            }
            first = false;
        }
        if first {
            Self::make_room(&mut buf, data.len());
            buf.extend_from_slice(data);
        }
        self.dirty_bytes += buf.len();
        self.extents.insert(start, buf);
    }

    /// 区间要长大、而且已经够大时，搬进一块整块缓冲：此后在本区内怎么追加都不必再重新分配。
    fn make_room(buf: &mut Vec<u8>, additional: usize) {
        let need = buf.len() + additional;
        if need > buf.capacity() && (BIG_EXTENT..=BLOCK).contains(&need) {
            let mut big = pool_take();
            big.extend_from_slice(buf);
            *buf = big;
        }
    }

    pub fn truncate(&mut self, size: u64) {
        if size < self.size {
            let drop: Vec<u64> = self.extents.range(size..).map(|(k, _)| *k).collect();
            for k in drop {
                let v = self.extents.remove(&k).unwrap();
                self.dirty_bytes -= v.len();
                pool_give(v);
            }
            if let Some((&s, v)) = self.extents.range_mut(..size).next_back() {
                let keep = (size - s) as usize;
                if v.len() > keep {
                    self.dirty_bytes -= v.len() - keep;
                    v.truncate(keep);
                }
            }
            self.valid = self.valid.min(size);
        }
        self.size = size;
    }

    /// 读取 `[off, off+len)` 的**当前**内容：已提交的数据（由 `fetch` 提供）叠加上缓冲。
    pub fn read(&self, off: u64, len: usize, fetch: impl FnOnce(u64, &mut [u8]) -> Result<()>) -> Result<Vec<u8>> {
        let n = (len as u64).min(self.size.saturating_sub(off)) as usize;
        let mut buf = vec![0u8; n];
        if n == 0 {
            return Ok(buf);
        }
        let committed_end = self.valid.min(self.base_size);
        if off < committed_end {
            let m = n.min((committed_end - off) as usize);
            fetch(off, &mut buf[..m])?;
        }
        for (s, d) in self.extents_in(off, off + n as u64) {
            let a = (s - off) as usize;
            buf[a..a + d.len()].copy_from_slice(d);
        }
        Ok(buf)
    }

    /// 与 `[start, end)` 相交的脏区间，裁剪到该范围内，按偏移递增。
    pub fn extents_in(&self, start: u64, end: u64) -> impl Iterator<Item = (u64, &[u8])> {
        let first = match self.extents.range(..=start).next_back() {
            Some((&s, v)) if s + v.len() as u64 > start => s,
            _ => start,
        };
        self.extents.range(first..end).filter_map(move |(&s, v)| {
            let e = s + v.len() as u64;
            let a = s.max(start);
            let b = e.min(end);
            (a < b).then(|| (a, &v[(a - s) as usize..(b - s) as usize]))
        })
    }

    /// 第一个 / 最后一个脏字节的位置。
    pub fn dirty_span(&self) -> Option<(u64, u64)> {
        let (&first, _) = self.extents.iter().next()?;
        let (&last, v) = self.extents.iter().next_back()?;
        Some((first, last + v.len() as u64))
    }
}

/// 重分块一个逻辑区。
///
/// - `old`：旧版本中这个区的块列表；
/// - `old_valid`：旧内容中仍然有效的前缀长度（截断会让它小于 `old.covered()`）；
/// - `dirty`：区内偏移上的脏区间（递增、互不重叠，且都在 `new_len` 之内）；
/// - `new_len`：新版本中这个区的长度；
/// - `fetch`：按哈希取旧块内容；
/// - `emit`：每产生一个新块调用一次（块可能已在仓库中，由调用方去重）。
///
/// 返回 (新的块列表, 其中与旧版本共享的字节数)。
pub fn rechunk_region(
    old: Option<&Region>,
    old_valid: u32,
    dirty: &[(u32, &[u8])],
    new_len: u32,
    params: &ChunkParams,
    fetch: &dyn Fn(&Hash) -> Result<Arc<Vec<u8>>>,
    emit: &mut dyn FnMut(Hash, &[u8]),
) -> Result<(Vec<ChunkRef>, u64)> {
    let empty: [ChunkRef; 0] = [];
    let (old_chunks, old_ends): (&[ChunkRef], &[u32]) = match old {
        Some(r) => (&r.chunks, &r.ends),
        None => (&empty, &[]),
    };
    let old_cov = old_ends.last().copied().unwrap_or(0);
    let old_valid = old_valid.min(old_cov).min(new_len);
    let tail_cut = old_valid < old_cov;
    let dirty_last_end = dirty.last().map(|d| d.0 + d.1.len() as u32).unwrap_or(0);
    debug_assert!(dirty_last_end <= new_len);

    if dirty.is_empty() && !tail_cut {
        return Ok((old_chunks.to_vec(), old_cov as u64));
    }
    // 新内容中“有实际数据”的长度；其后直到 new_len 都是空洞。
    let data_end = old_valid.max(dirty_last_end);
    let first_dirty = match dirty.first() {
        Some(d) if tail_cut => d.0.min(old_valid),
        Some(d) => d.0,
        None => old_valid,
    };
    let last_dirty_end = if tail_cut { dirty_last_end.max(old_valid) } else { dirty_last_end };

    // 从“第一个脏字节之前的那个字节”所在的块开始重新分块。
    // 取前一个字节而不是脏字节本身，是因为如果脏数据正好始于块边界（典型如追加写），
    // 前一块可能只是因为“数据到头了”才结束的，它的切点需要重新判定。
    let p = first_dirty.min(old_valid);
    let (k, start) = match old {
        Some(r) if p > 0 => {
            let k = r.chunk_at(p - 1);
            (k, r.start_of(k))
        }
        _ => (0, 0),
    };

    let mut out: Vec<ChunkRef> = old_chunks[..k].to_vec();
    let mut shared: u64 = start as u64;
    let old_set: HashMapByHash<()> = old_chunks.iter().map(|c| (c.hash, ())).collect();

    // 快速路径：一段脏数据完整覆盖了 [start, data_end)（新文件、整体重写都走这里），
    // 直接在调用方的缓冲上切，不做任何拷贝。
    if let [(d0, d)] = dirty {
        if *d0 <= start && dirty_last_end == data_end {
            let src = &d[(start - d0) as usize..];
            let mut pos = 0usize;
            while pos < src.len() {
                let len = cdc::cut(&src[pos..], params);
                let chunk = &src[pos..pos + len];
                let hash = Hash::of(chunk);
                if old_set.contains_key(&hash) {
                    shared += len as u64;
                }
                emit(hash, chunk);
                out.push(ChunkRef { hash, len: len as u32 });
                pos += len;
            }
            return Ok((out, shared));
        }
    }

    // 一般路径：按需把“新内容”物化进一个滑动窗口，再在窗口上切。
    let fill = |from: u32, to: u32, window: &mut Vec<u8>| -> Result<()> {
        let base = window.len();
        let mut pos = from;
        if let Some(r) = old {
            while pos < to && pos < old_valid {
                let ci = r.chunk_at(pos);
                let cs = r.start_of(ci);
                let ce = r.ends[ci].min(old_valid).min(to);
                let data = fetch(&r.chunks[ci].hash)?;
                if data.len() != r.chunks[ci].len as usize {
                    return Err(FsError::with(Errno::EIO, "chunk length mismatch"));
                }
                window.extend_from_slice(&data[(pos - cs) as usize..(ce - cs) as usize]);
                pos = ce;
            }
        }
        if pos < to {
            window.resize(window.len() + (to - pos) as usize, 0);
        }
        let i0 = dirty.partition_point(|(s, d)| s + d.len() as u32 <= from);
        for (s, d) in &dirty[i0..] {
            if *s >= to {
                break;
            }
            let a = (*s).max(from);
            let b = (s + d.len() as u32).min(to);
            window[base + (a - from) as usize..base + (b - from) as usize].copy_from_slice(&d[(a - s) as usize..(b - s) as usize]);
        }
        Ok(())
    };

    let mut window: Vec<u8> = Vec::new();
    let mut wpos = 0usize;
    let mut pos = start;
    while pos < data_end {
        let want = (params.max as u32).min(data_end - pos) as usize;
        let have = window.len() - wpos;
        if have < want {
            fill(pos + have as u32, pos + want as u32, &mut window)?;
        }
        let len = cdc::cut(&window[wpos..wpos + want], params);
        let chunk = &window[wpos..wpos + len];
        let hash = Hash::of(chunk);
        if old_set.contains_key(&hash) {
            shared += len as u64;
        }
        emit(hash, chunk);
        out.push(ChunkRef { hash, len: len as u32 });
        wpos += len;
        pos += len as u32;
        if wpos >= 1 << 20 {
            window.drain(..wpos);
            wpos = 0;
        }
        // 重新同步：新切点落在修改范围之后的某个旧块边界上 → 之后的旧块原样复用。
        if !tail_cut && pos >= last_dirty_end && pos < old_cov {
            if let Ok(j) = old_ends.binary_search(&pos) {
                out.extend_from_slice(&old_chunks[j + 1..]);
                shared += (old_cov - pos) as u64;
                break;
            }
        }
    }
    Ok((out, shared))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    struct Rng(u64);
    impl Rng {
        fn next(&mut self) -> u64 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            self.0
        }
        fn below(&mut self, n: u64) -> u64 {
            self.next() % n.max(1)
        }
        fn bytes(&mut self, n: usize) -> Vec<u8> {
            (0..n).map(|_| self.next() as u8).collect()
        }
    }

    #[test]
    fn writebuf_matches_model() {
        let mut rng = Rng(0x1234_5678_9ABC_DEF1);
        for round in 0..200 {
            let base: Vec<u8> = {
                let n = rng.below(5000) as usize;
                rng.bytes(n)
            };
            let mut model = base.clone();
            // 区的粒度在“很小”和“默认”之间轮换，把区边界上的拆分与合并反复演练。
            let region = [512u64, 4096, 1 << 22][round % 3];
            let mut wb = WriteBuf::with_region(base.len() as u64, region);
            for _ in 0..rng.below(12) {
                if rng.below(5) == 0 {
                    let n = rng.below(8000) as usize;
                    wb.truncate(n as u64);
                    model.resize(n, 0);
                } else {
                    let off = rng.below(7000) as usize;
                    let data = {
                        let n = 1 + rng.below(1500) as usize;
                        rng.bytes(n)
                    };
                    wb.write(off as u64, &data);
                    if model.len() < off + data.len() {
                        model.resize(off + data.len(), 0);
                    }
                    model[off..off + data.len()].copy_from_slice(&data);
                }
                assert_eq!(wb.size, model.len() as u64, "round {round}");
                let got = wb
                    .read(0, 10_000, |off, buf| {
                        buf.copy_from_slice(&base[off as usize..off as usize + buf.len()]);
                        Ok(())
                    })
                    .unwrap();
                assert_eq!(got, model, "round {round}");
                // 区间互不重叠；同一个区内也不相接；任何区间都不跨区。
                let mut prev_end: Option<u64> = None;
                let mut total = 0;
                for (s, d) in wb.extents_in(0, u64::MAX) {
                    let e = s + d.len() as u64;
                    assert_eq!(s / region, (e - 1) / region, "an extent must stay inside one region");
                    if let Some(p) = prev_end {
                        assert!(s >= p, "extents must not overlap");
                        assert!(s > p || s % region == 0, "extents inside a region must be coalesced");
                    }
                    prev_end = Some(e);
                    total += d.len();
                }
                assert_eq!(total, wb.dirty_bytes());
            }
        }
    }

    /// 增量重分块的结果必须与“把新内容从头完整分块”逐块相同。
    #[test]
    fn incremental_equals_canonical() {
        let params = ChunkParams::new(256, 1024, 4096);
        let region_cap = 200_000u32;
        let mut rng = Rng(0xDEAD_BEEF_CAFE_F00D);
        for round in 0..150 {
            let mut store: HashMap<Hash, Arc<Vec<u8>>> = HashMap::new();
            let mut model: Vec<u8> = Vec::new(); // 区的逻辑内容（长度 = 区长）
            let mut region: Option<Arc<Region>> = None;
            for step in 0..10 {
                // 随机生成一步修改：若干次写 + 可能的截断。
                let mut wb = WriteBuf::new(model.len() as u64);
                let mut new_model = model.clone();
                for _ in 0..1 + rng.below(3) {
                    match rng.below(6) {
                        0 => {
                            let n = rng.below(region_cap as u64) as usize;
                            wb.truncate(n as u64);
                            new_model.resize(n, 0);
                        }
                        1 => {
                            // 追加
                            let data = {
                                let n = 1 + rng.below(20_000) as usize;
                                rng.bytes(n)
                            };
                            let off = new_model.len().min(region_cap as usize - data.len());
                            wb.write(off as u64, &data);
                            if new_model.len() < off + data.len() {
                                new_model.resize(off + data.len(), 0);
                            }
                            new_model[off..off + data.len()].copy_from_slice(&data);
                        }
                        _ => {
                            let data = {
                                let n = 1 + rng.below(6000) as usize;
                                rng.bytes(n)
                            };
                            let off = rng.below((region_cap as usize - data.len()) as u64) as usize;
                            wb.write(off as u64, &data);
                            if new_model.len() < off + data.len() {
                                new_model.resize(off + data.len(), 0);
                            }
                            new_model[off..off + data.len()].copy_from_slice(&data);
                        }
                    }
                }
                let dirty: Vec<(u32, &[u8])> = wb.extents_in(0, u64::MAX).map(|(s, d)| (s as u32, d)).collect();
                let old_cov = region.as_ref().map(|r| r.covered()).unwrap_or(0);
                let old_valid = (wb.valid as u32).min(old_cov);
                let mut emitted: Vec<(Hash, Vec<u8>)> = Vec::new();
                let (chunks, _shared) = rechunk_region(
                    region.as_deref(),
                    old_valid,
                    &dirty,
                    wb.size as u32,
                    &params,
                    &|h| store.get(h).cloned().ok_or(FsError::new(Errno::EIO)),
                    &mut |h, d| emitted.push((h, d.to_vec())),
                )
                .unwrap();
                for (h, d) in emitted {
                    store.insert(h, d.into());
                }
                // (1) 块拼起来等于新内容的“有数据前缀”，其后全为 0。
                let mut cat = Vec::new();
                for c in &chunks {
                    let d = &store[&c.hash];
                    assert_eq!(d.len(), c.len as usize);
                    cat.extend_from_slice(d);
                }
                assert!(cat.len() <= new_model.len(), "round {round} step {step}");
                assert_eq!(&new_model[..cat.len()], &cat[..], "round {round} step {step}: content");
                assert!(new_model[cat.len()..].iter().all(|&b| b == 0), "round {round} step {step}: tail must be a hole");
                // (2) 与完整重分块逐块相同。
                let canonical = cdc::split(&cat, &params);
                let got: Vec<usize> = chunks.iter().map(|c| c.len as usize).collect();
                assert_eq!(got, canonical, "round {round} step {step}: boundaries");
                model = new_model;
                region = Some(Region::new(chunks));
            }
        }
    }

    #[test]
    fn small_edit_touches_few_chunks() {
        let params = ChunkParams::DEFAULT;
        let mut rng = Rng(42);
        let content = rng.bytes(3 << 20);
        let mut store: HashMap<Hash, Arc<Vec<u8>>> = HashMap::new();
        let mut put = |h: Hash, d: &[u8]| {
            store.insert(h, d.to_vec().into());
        };
        let (chunks, _) = rechunk_region(None, 0, &[(0, &content)], content.len() as u32, &params, &|_| err(Errno::EIO), &mut put).unwrap();
        let region = Region::new(chunks);
        let n_old = region.chunks.len();
        // 在中间改 100 个字节。
        let patch = rng.bytes(100);
        let fetches = std::cell::Cell::new(0usize);
        let mut new_chunks = 0usize;
        let (chunks2, shared) = rechunk_region(
            Some(&region),
            region.covered(),
            &[(1_500_000, &patch)],
            content.len() as u32,
            &params,
            &|h| {
                fetches.set(fetches.get() + 1);
                store.get(h).cloned().ok_or(FsError::new(Errno::EIO))
            },
            &mut |_h, _d| new_chunks += 1,
        )
        .unwrap();
        assert_eq!(chunks2.iter().map(|c| c.len as u64).sum::<u64>(), content.len() as u64);
        assert!(new_chunks <= 4, "only the chunks around the edit may change, got {new_chunks}");
        assert!(fetches.get() <= 12, "must not read the whole region back, fetched {}", fetches.get());
        assert!(shared as f64 > content.len() as f64 * 0.95);
        assert!((chunks2.len() as i64 - n_old as i64).abs() <= 3);
    }
}

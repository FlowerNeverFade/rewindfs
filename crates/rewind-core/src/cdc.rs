//! 内容定义分块（Content-Defined Chunking）：自行实现的 FastCDC。
//!
//! # 为什么不用定长分块
//!
//! 定长分块（比如每 4 KiB 一块）在文件**中间插入一个字节**后，其后所有块的内容都会
//! 整体错位，于是全部变成“新块”，去重完全失效（boundary-shift 问题）。
//!
//! 内容定义分块让“在哪里切”由**内容本身**决定：维护一个滚动指纹，当指纹满足某个
//! 条件（低若干位全为 0）时就在此处切一刀。插入 / 删除只会影响附近一两个块，
//! 之后的切点会与旧版本**重新同步**——这正是版本化文件系统想要的性质：
//! 新旧版本之间绝大多数块可以直接共享。
//!
//! # FastCDC（Xia 等，USENIX ATC'16）
//!
//! 1. **Gear 滚动哈希**：`fp = (fp << 1) + GEAR[byte]`，每字节只要一次移位、一次加法、
//!    一次查表；
//! 2. **跳过最小块长**：块的前 `min` 个字节根本不参与判定（cut-point skipping）；
//! 3. **归一化分块（Normalized Chunking）**：块长小于期望值时用更“严格”的掩码
//!    （更难切），超过期望值后换更“宽松”的掩码（更容易切），把块长分布向期望值收拢，
//!    同时保住去重率。
//!
//! Gear 表由固定种子经 SplitMix64 生成，保证任何平台、任何一次运行的切点完全一致
//! （这是“内容寻址”的前提）。

/// 分块参数。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ChunkParams {
    pub min: usize,
    pub avg: usize,
    pub max: usize,
}

impl ChunkParams {
    pub const DEFAULT: ChunkParams = ChunkParams { min: 4 * 1024, avg: 16 * 1024, max: 64 * 1024 };

    pub fn new(min: usize, avg: usize, max: usize) -> ChunkParams {
        ChunkParams::checked(min, avg, max).expect("invalid chunk parameters")
    }

    /// 参数必须满足 `1 ≤ min ≤ avg ≤ max ≤ 16 MiB`，且 `avg` 是不小于 8 的 2 的幂
    /// （归一化分块要用 `log2(avg) ± 2` 位的掩码）。
    pub fn checked(min: usize, avg: usize, max: usize) -> Option<ChunkParams> {
        (min >= 1 && min <= avg && avg <= max && max <= 16 << 20 && avg >= 8 && avg.is_power_of_two()).then_some(ChunkParams { min, avg, max })
    }
}

/// 256 项的 Gear 表（编译期生成）。
const GEAR: [u64; 256] = gear_table();

const fn splitmix64(mut z: u64) -> u64 {
    z = z.wrapping_add(0x9E37_79B9_7F4A_7C15);
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    z ^ (z >> 31)
}

const fn gear_table() -> [u64; 256] {
    let mut t = [0u64; 256];
    let mut i = 0;
    let mut s: u64 = 0x5265_7769_6E64_4653; // "RewindFS"
    while i < 256 {
        s = s.wrapping_add(0x9E37_79B9_7F4A_7C15);
        t[i] = splitmix64(s);
        i += 1;
    }
    t
}

/// 生成“有 `bits` 个 1、且尽量分散在高位”的掩码。
///
/// Gear 哈希里越高的位混入了越多字节的信息（等效滑动窗口更长），所以掩码取高位、
/// 并且把 1 打散，切点的随机性更好（FastCDC 论文中的 padded mask）。
const fn spread_mask(bits: u32) -> u64 {
    // 从最高位开始，每隔一位取一个 1；不够再回填。
    let mut mask = 0u64;
    let mut placed = 0;
    let mut pos: i32 = 63;
    while placed < bits && pos >= 16 {
        mask |= 1u64 << pos;
        placed += 1;
        pos -= 2;
    }
    let mut pos2: i32 = 62;
    while placed < bits && pos2 >= 16 {
        mask |= 1u64 << pos2;
        placed += 1;
        pos2 -= 2;
    }
    mask
}

/// 归一化等级（论文推荐 2）：小于期望块长时用 `log2(avg)+2` 位掩码，之后用 `log2(avg)-2` 位。
const NORMALIZATION: u32 = 2;

/// 在 `data` 开头找下一个切点，返回块长（`1..=data.len()`）。
///
/// - `data.len() <= min` 时整段作为一块（数据不够，由调用方决定是否是文件末尾）；
/// - 找不到自然切点时在 `max` 处强制切开。
///
/// 判定只依赖本块自身的内容：只要块的起点和内容相同，切点就相同。
/// 增量重分块（见 `wbuf.rs`）依赖这一性质与旧版本的块边界“重新同步”。
pub fn cut(data: &[u8], p: &ChunkParams) -> usize {
    let n = data.len();
    if n <= p.min {
        return n;
    }
    let bits = p.avg.trailing_zeros();
    let mask_s = spread_mask(bits + NORMALIZATION);
    let mask_l = spread_mask(bits - NORMALIZATION);
    let end = n.min(p.max);
    let mid = end.min(p.avg);

    let mut fp: u64 = 0;
    let mut i = p.min;
    // 第一阶段：块还“太小”，用严格掩码。
    while i < mid {
        fp = (fp << 1).wrapping_add(GEAR[data[i] as usize]);
        if fp & mask_s == 0 {
            return i + 1;
        }
        i += 1;
    }
    // 第二阶段：已超过期望块长，用宽松掩码。
    while i < end {
        fp = (fp << 1).wrapping_add(GEAR[data[i] as usize]);
        if fp & mask_l == 0 {
            return i + 1;
        }
        i += 1;
    }
    end
}

/// 把一整段数据切成块，返回每块的长度。
pub fn split(data: &[u8], p: &ChunkParams) -> Vec<usize> {
    let mut out = Vec::with_capacity(data.len() / p.avg + 1);
    let mut pos = 0;
    while pos < data.len() {
        let len = cut(&data[pos..], p);
        out.push(len);
        pos += len;
    }
    out
}

/// 定长分块（仅用于对比实验）。
pub fn split_fixed(data: &[u8], size: usize) -> Vec<usize> {
    let mut out = Vec::with_capacity(data.len() / size + 1);
    let mut pos = 0;
    while pos < data.len() {
        let len = size.min(data.len() - pos);
        out.push(len);
        pos += len;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pseudo_random(n: usize, seed: u64) -> Vec<u8> {
        let mut s = seed;
        let mut v = Vec::with_capacity(n);
        while v.len() < n {
            s = splitmix64(s);
            v.extend_from_slice(&s.to_le_bytes());
        }
        v.truncate(n);
        v
    }

    #[test]
    fn chunk_sizes_respect_bounds() {
        let p = ChunkParams::DEFAULT;
        let data = pseudo_random(4 << 20, 7);
        let lens = split(&data, &p);
        assert_eq!(lens.iter().sum::<usize>(), data.len());
        for (i, &l) in lens.iter().enumerate() {
            assert!(l <= p.max, "chunk {i} too large: {l}");
            if i + 1 != lens.len() {
                assert!(l >= p.min, "chunk {i} too small: {l}");
            }
        }
        let avg = data.len() / lens.len();
        // 随机数据上的平均块长应落在期望值附近。
        assert!(avg > p.avg / 2 && avg < p.avg * 2, "avg = {avg}");
    }

    #[test]
    fn deterministic() {
        let p = ChunkParams::DEFAULT;
        let data = pseudo_random(1 << 20, 99);
        assert_eq!(split(&data, &p), split(&data, &p));
    }

    #[test]
    fn insertion_only_disturbs_nearby_chunks() {
        // 在中间插入 10 个字节：定长分块之后全部错位，CDC 只变动一两块。
        let p = ChunkParams::DEFAULT;
        let a = pseudo_random(2 << 20, 3);
        let mut b = a.clone();
        let at = a.len() / 2;
        for (k, byte) in b"HELLO-WORLD".iter().enumerate() {
            b.insert(at + k, *byte);
        }
        let hash_chunks = |data: &[u8], lens: &[usize]| {
            let mut pos = 0;
            lens.iter()
                .map(|&l| {
                    let h = blake3::hash(&data[pos..pos + l]);
                    pos += l;
                    *h.as_bytes()
                })
                .collect::<std::collections::HashSet<_>>()
        };
        let ca = hash_chunks(&a, &split(&a, &p));
        let cb = hash_chunks(&b, &split(&b, &p));
        let new_cdc = cb.difference(&ca).count();
        assert!(new_cdc <= 3, "CDC produced {new_cdc} new chunks");

        let fa = hash_chunks(&a, &split_fixed(&a, p.avg));
        let fb = hash_chunks(&b, &split_fixed(&b, p.avg));
        let new_fixed = fb.difference(&fa).count();
        assert!(new_fixed > 50, "fixed-size produced only {new_fixed} new chunks");
    }

    #[test]
    fn zeros_cut_at_max() {
        let p = ChunkParams::DEFAULT;
        let data = vec![0u8; 300_000];
        let lens = split(&data, &p);
        // 全零数据没有自然切点（指纹恒不为 0 的概率极高）或者恒切在同一位置；
        // 无论哪种，块长都必须在界内且可重复。
        assert!(lens.iter().all(|&l| l <= p.max));
        assert_eq!(lens.iter().sum::<usize>(), data.len());
    }

    #[test]
    fn masks_have_expected_popcount() {
        for bits in 8..=24 {
            assert_eq!(spread_mask(bits).count_ones(), bits);
        }
    }
}

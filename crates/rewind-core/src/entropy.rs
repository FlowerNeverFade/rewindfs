//! 香农熵与文件类型（magic number）识别 —— Guardian 的两个基础信号。
//!
//! - 明文（源码、文档、CSV）的字节熵通常在 4～6 bit/byte；
//! - 压缩或加密后的数据接近 8 bit/byte；
//! - 勒索软件把明文原地加密，表现为“熵骤升 + 文件头部的 magic 消失 + 与旧版本零相似”。

/// 字节直方图，可增量累加。
#[derive(Clone)]
pub struct Histogram {
    counts: [u64; 256],
    total: u64,
    rng: u64,
}

impl Default for Histogram {
    fn default() -> Self {
        Histogram { counts: [0; 256], total: 0, rng: 0x9E37_79B9_7F4A_7C15 }
    }
}

impl Histogram {
    pub fn new() -> Histogram {
        Histogram::default()
    }
    /// 累加一段数据。较长的数据做抽样：每 32 KiB 的窗口里随机取 4 KiB。
    ///
    /// 熵是统计量，估计它只需要足够多的样本，不需要逐字节扫完（写路径上这能省下可观的 CPU）；
    /// 取样位置由一个小的伪随机数发生器决定，而不是固定步长，
    /// 以免与按固定周期交替的内容“对齐”而失真。
    pub fn add(&mut self, data: &[u8]) {
        const FULL_LIMIT: usize = 64 << 10;
        const WINDOW: usize = 32 << 10;
        const SAMPLE: usize = 4 << 10;
        if data.len() <= FULL_LIMIT {
            return self.add_all(data);
        }
        let mut pos = 0;
        while pos < data.len() {
            let win = WINDOW.min(data.len() - pos);
            if win <= SAMPLE {
                self.add_all(&data[pos..pos + win]);
            } else {
                self.rng ^= self.rng << 13;
                self.rng ^= self.rng >> 7;
                self.rng ^= self.rng << 17;
                let at = pos + (self.rng % (win - SAMPLE + 1) as u64) as usize;
                self.add_all(&data[at..at + SAMPLE]);
            }
            pos += WINDOW;
        }
    }
    fn add_all(&mut self, data: &[u8]) {
        // 四路直方图，减少同一计数器上的 store-to-load 依赖。
        let mut c = [[0u32; 256]; 4];
        let mut chunks = data.chunks_exact(4);
        for q in &mut chunks {
            c[0][q[0] as usize] += 1;
            c[1][q[1] as usize] += 1;
            c[2][q[2] as usize] += 1;
            c[3][q[3] as usize] += 1;
        }
        for &b in chunks.remainder() {
            c[0][b as usize] += 1;
        }
        for i in 0..256 {
            self.counts[i] += (c[0][i] + c[1][i] + c[2][i] + c[3][i]) as u64;
        }
        self.total += data.len() as u64;
    }
    pub fn total(&self) -> u64 {
        self.total
    }
    /// 香农熵 H = −Σ p·log₂p，单位 bit/byte，范围 0～8。
    pub fn entropy(&self) -> f32 {
        if self.total == 0 {
            return 0.0;
        }
        let n = self.total as f64;
        let mut h = 0.0f64;
        for &c in &self.counts {
            if c != 0 {
                let p = c as f64 / n;
                h -= p * p.log2();
            }
        }
        h as f32
    }
}

pub fn entropy(data: &[u8]) -> f32 {
    let mut h = Histogram::new();
    h.add(data);
    h.entropy()
}

/// 粗粒度的文件类型。只识别“头部有明确 magic 的常见容器 / 压缩格式”以及纯文本。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum Magic {
    /// 无法识别（对高熵数据而言即“像密文”）。
    Unknown = 0,
    Text = 1,
    Zip = 2, // 也包括 docx / xlsx / pptx / jar / apk
    Gzip = 3,
    Png = 4,
    Jpeg = 5,
    Gif = 6,
    Pdf = 7,
    Elf = 8,
    Sqlite = 9,
    Mp4 = 10,
    Xz = 11,
    Zstd = 12,
    Bzip2 = 13,
    SevenZ = 14,
    Tar = 15,
    Ole = 16, // 旧版 Office (doc/xls/ppt)
    Wasm = 17,
    Riff = 18, // wav / avi / webp
    Mp3 = 19,
    /// zlib 流（git 对象、PNG 之外的各种“压缩后直接落盘”的数据）。
    Zlib = 20,
    /// 其它有明确 magic 的二进制格式（numpy、git 包、rar、ogg、flac、mkv、class、parquet、hdf5、woff、lz4 帧）。
    Binary = 21,
    Empty = 254,
}

impl Magic {
    pub fn from_u8(v: u8) -> Magic {
        match v {
            1 => Magic::Text,
            2 => Magic::Zip,
            3 => Magic::Gzip,
            4 => Magic::Png,
            5 => Magic::Jpeg,
            6 => Magic::Gif,
            7 => Magic::Pdf,
            8 => Magic::Elf,
            9 => Magic::Sqlite,
            10 => Magic::Mp4,
            11 => Magic::Xz,
            12 => Magic::Zstd,
            13 => Magic::Bzip2,
            14 => Magic::SevenZ,
            15 => Magic::Tar,
            16 => Magic::Ole,
            17 => Magic::Wasm,
            18 => Magic::Riff,
            19 => Magic::Mp3,
            20 => Magic::Zlib,
            21 => Magic::Binary,
            254 => Magic::Empty,
            _ => Magic::Unknown,
        }
    }
    pub fn is_known(self) -> bool {
        !matches!(self, Magic::Unknown | Magic::Empty)
    }
    /// 本身就是压缩 / 高熵容器的格式：高熵是正常现象，不应被当作密文。
    pub fn is_container(self) -> bool {
        self.is_known() && self != Magic::Text
    }
    pub fn name(self) -> &'static str {
        match self {
            Magic::Unknown => "unknown",
            Magic::Text => "text",
            Magic::Zip => "zip",
            Magic::Gzip => "gzip",
            Magic::Png => "png",
            Magic::Jpeg => "jpeg",
            Magic::Gif => "gif",
            Magic::Pdf => "pdf",
            Magic::Elf => "elf",
            Magic::Sqlite => "sqlite",
            Magic::Mp4 => "mp4",
            Magic::Xz => "xz",
            Magic::Zstd => "zstd",
            Magic::Bzip2 => "bzip2",
            Magic::SevenZ => "7z",
            Magic::Tar => "tar",
            Magic::Ole => "ole",
            Magic::Wasm => "wasm",
            Magic::Riff => "riff",
            Magic::Mp3 => "mp3",
            Magic::Zlib => "zlib",
            Magic::Binary => "binary",
            Magic::Empty => "empty",
        }
    }
}

/// 根据文件开头的若干字节（建议给 ≥ 512 字节）判断类型。
pub fn sniff(head: &[u8]) -> Magic {
    if head.is_empty() {
        return Magic::Empty;
    }
    let starts = |m: &[u8]| head.len() >= m.len() && &head[..m.len()] == m;
    if starts(b"PK\x03\x04") || starts(b"PK\x05\x06") || starts(b"PK\x07\x08") {
        return Magic::Zip;
    }
    if starts(&[0x1F, 0x8B]) {
        return Magic::Gzip;
    }
    if starts(b"\x89PNG\r\n\x1a\n") {
        return Magic::Png;
    }
    if starts(&[0xFF, 0xD8, 0xFF]) {
        return Magic::Jpeg;
    }
    if starts(b"GIF87a") || starts(b"GIF89a") {
        return Magic::Gif;
    }
    if starts(b"%PDF-") {
        return Magic::Pdf;
    }
    if starts(b"\x7fELF") {
        return Magic::Elf;
    }
    if starts(b"SQLite format 3\0") {
        return Magic::Sqlite;
    }
    if head.len() >= 12 && &head[4..8] == b"ftyp" {
        return Magic::Mp4;
    }
    if starts(&[0xFD, b'7', b'z', b'X', b'Z', 0x00]) {
        return Magic::Xz;
    }
    if starts(&[0x28, 0xB5, 0x2F, 0xFD]) {
        return Magic::Zstd;
    }
    if starts(b"BZh") && head.len() > 3 && (b'1'..=b'9').contains(&head[3]) {
        return Magic::Bzip2;
    }
    if starts(&[b'7', b'z', 0xBC, 0xAF, 0x27, 0x1C]) {
        return Magic::SevenZ;
    }
    if head.len() >= 262 && &head[257..262] == b"ustar" {
        return Magic::Tar;
    }
    if starts(&[0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1]) {
        return Magic::Ole;
    }
    if starts(b"\0asm") {
        return Magic::Wasm;
    }
    if starts(b"RIFF") {
        return Magic::Riff;
    }
    if starts(b"ID3") || (head.len() >= 2 && head[0] == 0xFF && head[1] & 0xE0 == 0xE0 && head[1] != 0xFF) {
        return Magic::Mp3;
    }
    const OTHER: [&[u8]; 12] = [
        b"\x93NUMPY",
        b"PACK",
        b"Rar!",
        b"OggS",
        b"fLaC",
        &[0x1A, 0x45, 0xDF, 0xA3],
        &[0xCA, 0xFE, 0xBA, 0xBE],
        b"PAR1",
        b"\x89HDF",
        b"wOF2",
        b"wOFF",
        &[0x04, 0x22, 0x4D, 0x18],
    ];
    if OTHER.iter().any(|m| starts(m)) {
        return Magic::Binary;
    }
    if looks_like_text(&head[..head.len().min(512)]) {
        return Magic::Text;
    }
    // zlib 头：CM = 8（deflate）、窗口 ≤ 32K，且两个字节作为大端整数能被 31 整除。
    if head.len() >= 2 && head[0] & 0x0F == 8 && head[0] >> 4 <= 7 && (u16::from(head[0]) << 8 | u16::from(head[1])) % 31 == 0 {
        return Magic::Zlib;
    }
    Magic::Unknown
}

/// 合法 UTF-8（允许末尾被截断的多字节字符）且几乎没有控制字符，就认为是文本。
fn looks_like_text(sample: &[u8]) -> bool {
    let valid = match std::str::from_utf8(sample) {
        Ok(_) => true,
        // 采样边界可能把一个多字节字符切断：只要出错位置在最后 3 个字节内就算合法。
        Err(e) => e.error_len().is_none() && e.valid_up_to() + 4 > sample.len(),
    };
    if !valid {
        return false;
    }
    let ctrl = sample.iter().filter(|&&b| b < 0x20 && !matches!(b, b'\n' | b'\r' | b'\t' | 0x0C | 0x1B)).count();
    ctrl * 50 <= sample.len()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn entropy_extremes() {
        assert_eq!(entropy(&[]), 0.0);
        assert_eq!(entropy(&[7u8; 4096]), 0.0);
        let uniform: Vec<u8> = (0..=255u8).cycle().take(256 * 64).collect();
        assert!((entropy(&uniform) - 8.0).abs() < 1e-4);
        let text = "The quick brown fox jumps over the lazy dog. ".repeat(100);
        let e = entropy(text.as_bytes());
        assert!(e > 3.5 && e < 5.0, "english text entropy {e}");
    }

    #[test]
    fn sniff_common_types() {
        assert_eq!(sniff(b"fn main() {\n    println!(\"hi\");\n}\n"), Magic::Text);
        assert_eq!(sniff("中文也是文本\n".as_bytes()), Magic::Text);
        assert_eq!(sniff(b"PK\x03\x04\x14\x00"), Magic::Zip);
        assert_eq!(sniff(&[0x1F, 0x8B, 8, 0]), Magic::Gzip);
        assert_eq!(sniff(b"%PDF-1.7\n"), Magic::Pdf);
        assert_eq!(sniff(&[0xFF, 0xD8, 0xFF, 0xE0]), Magic::Jpeg);
        assert_eq!(sniff(&[0x93, 0x02, 0xF1, 0x7C, 0x00, 0xAA, 0x13, 0x99]), Magic::Unknown);
        assert_eq!(sniff(&[]), Magic::Empty);
        assert_eq!(sniff(&[0x78, 0x9C, 0x4B, 0xCA]), Magic::Zlib);
        assert_eq!(sniff(&[0x78, 0x01, 0x00]), Magic::Zlib);
        assert_eq!(sniff(b"PACK\x00\x00\x00\x02"), Magic::Binary);
        assert_eq!(sniff(b"\x93NUMPY\x01\x00"), Magic::Binary);
        assert_eq!(sniff(b"Salted__\x8a\x11\xf3\x9c\x00\x81\xfe\xd0"), Magic::Unknown, "encrypted output stays unrecognized");
        assert!(Magic::Zip.is_container() && !Magic::Text.is_container());
    }
}

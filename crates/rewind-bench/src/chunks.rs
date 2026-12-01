//! 分块与去重的离线分析：同一批数据，用不同的分块方法各算一遍“要存多少”。
//!
//! 被比较的方法：
//!
//! | 方法 | 说明 |
//! |---|---|
//! | `fastcdc`   | **内核自己的分块器**（`rewind_core::cdc`，默认参数 4K / 16K / 64K），并且和内核一样先把文件按 4 MiB 切成逻辑区、每个区独立分块 |
//! | `fixed4k` / `fixed16k` / `fixed64k` | 定长分块（对照组：经典的块级去重） |
//! | `wholefile` | 整个文件作为一块（对照组：文件级去重，即“内容没变的文件只存一份”） |
//!
//! 输入是一串按时间顺序排列的“版本”（每个版本是一个目录或一个文件）。对每个方法：
//! 逐版本、逐文件分块 → BLAKE3 → 查表去重 → 新块按内核同样的规则做 LZ4（省不到 1/16 就原样存），
//! 并计入内核段文件里每条记录 46 字节的头部。输出每加入一个版本之后的累计
//! 逻辑字节数 / 去重后字节数 / 实际落盘字节数。
//!
//! 这是**模拟**：用来对比分块方法。RewindFS 真正落盘了多少，由挂载后的 `stats` 接口实测，
//! 两者应当吻合（`fastcdc` 这一行与实测的出入会写进报告）。
//!
//! 用法：`rwbench chunks --versions <路径1>,<路径2>,… [--methods fastcdc,fixed4k,…] [--label 名字]`

use crate::util::*;
use rewind_core::cdc::{self, ChunkParams};
use rewind_core::REGION_SIZE;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::{Path, PathBuf};

const REC_HEADER: u64 = 46;

fn walk(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    let mut ents: Vec<_> = rd.flatten().collect();
    ents.sort_by_key(|e| e.file_name());
    for e in ents {
        match e.file_type() {
            Ok(ft) if ft.is_dir() => walk(&e.path(), out),
            Ok(ft) if ft.is_file() => out.push(e.path()),
            _ => {}
        }
    }
}

fn files_of(version: &Path) -> Vec<PathBuf> {
    if version.is_file() {
        return vec![version.to_path_buf()];
    }
    let mut v = Vec::new();
    walk(version, &mut v);
    v
}

/// 与内核 `ChunkStore::encode` 相同的规则：压缩后省不到 1/16 就原样存。
fn stored_len(chunk: &[u8]) -> u64 {
    if chunk.len() >= 64 {
        let c = lz4_flex::block::compress(chunk);
        if c.len() + chunk.len() / 16 < chunk.len() {
            return c.len() as u64 + REC_HEADER;
        }
    }
    chunk.len() as u64 + REC_HEADER
}

fn split_with(method: &str, data: &[u8], p: &ChunkParams) -> Vec<usize> {
    match method {
        "fastcdc" => {
            // 与内核一致：每个 4 MiB 逻辑区独立分块。
            let mut out = Vec::new();
            for region in data.chunks(REGION_SIZE) {
                out.extend(cdc::split(region, p));
            }
            out
        }
        "fastcdc-noregion" => cdc::split(data, p),
        "fixed4k" => cdc::split_fixed(data, 4 << 10),
        "fixed16k" => cdc::split_fixed(data, 16 << 10),
        "fixed64k" => cdc::split_fixed(data, 64 << 10),
        "wholefile" => {
            if data.is_empty() {
                vec![]
            } else {
                vec![data.len()]
            }
        }
        other => die(&format!("unknown method {other}")),
    }
}

fn run_method(method: &str, versions: &[PathBuf], p: &ChunkParams) -> Value {
    let mut seen: HashSet<[u8; 16]> = HashSet::new();
    let (mut logical, mut unique, mut stored, mut chunks, mut uchunks) = (0u64, 0u64, 0u64, 0u64, 0u64);
    let mut hist = [0u64; 16];
    let mut per = Vec::new();
    let sw = Stopwatch::start();
    for v in versions {
        let (l0, u0, s0, c0, uc0) = (logical, unique, stored, chunks, uchunks);
        let files = files_of(v);
        for f in &files {
            let Ok(data) = std::fs::read(f) else { continue };
            logical += data.len() as u64;
            let mut pos = 0;
            for len in split_with(method, &data, p) {
                let c = &data[pos..pos + len];
                pos += len;
                chunks += 1;
                let h = blake3::hash(c);
                let mut key = [0u8; 16];
                key.copy_from_slice(&h.as_bytes()[..16]);
                if seen.insert(key) {
                    unique += len as u64;
                    uchunks += 1;
                    stored += stored_len(c);
                    hist[(len / 4096).min(15)] += 1;
                }
            }
        }
        per.push(json!({
            "version": v.file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default(),
            "files": files.len(),
            "logical_bytes": logical - l0, "new_unique_bytes": unique - u0, "new_stored_bytes": stored - s0,
            "chunks": chunks - c0, "new_chunks": uchunks - uc0,
            "cum_logical_bytes": logical, "cum_unique_bytes": unique, "cum_stored_bytes": stored,
        }));
    }
    json!({
        "method": method, "secs": sw.secs(),
        "logical_bytes": logical, "unique_bytes": unique, "stored_bytes": stored,
        "chunks": chunks, "unique_chunks": uchunks,
        "avg_unique_chunk_bytes": if uchunks > 0 { unique as f64 / uchunks as f64 } else { 0.0 },
        "dedup_ratio": if unique > 0 { logical as f64 / unique as f64 } else { 0.0 },
        "compression_ratio": if stored > 0 { unique as f64 / stored as f64 } else { 0.0 },
        "overall_ratio": if stored > 0 { logical as f64 / stored as f64 } else { 0.0 },
        // 仅统计“唯一块”的长度分布：16 个桶，每 4 KiB 一档，最后一档 ≥ 60 KiB（与 stats.chunk_size_hist 同口径）
        "unique_chunk_size_hist": hist,
        "versions": per,
    })
}

pub fn main(argv: &[String]) {
    let a = Args::parse(argv, &[]);
    let versions: Vec<PathBuf> = a.req("versions").split(',').filter(|s| !s.is_empty()).map(PathBuf::from).collect();
    for v in &versions {
        if !v.exists() {
            die(&format!("no such version path: {}", v.display()));
        }
    }
    let methods: Vec<String> = a.str_or("methods", "fastcdc,fixed4k,fixed16k,fixed64k,wholefile").split(',').map(|s| s.to_string()).collect();
    let p = ChunkParams::DEFAULT;
    let sw = Stopwatch::start();
    // 各方法各用一个线程（互不相干，只共享页缓存里的输入文件）。
    let handles: Vec<_> = methods
        .iter()
        .map(|m| {
            let (m, versions) = (m.clone(), versions.clone());
            std::thread::spawn(move || run_method(&m, &versions, &p))
        })
        .collect();
    let results: Vec<Value> = handles.into_iter().map(|h| h.join().unwrap()).collect();
    println!(
        "{}",
        json!({
            "tool": "rwbench chunks", "label": a.str_or("label", ""), "core_version": rewind_core::VERSION,
            "chunk_params": {"min": p.min, "avg": p.avg, "max": p.max}, "region_size": REGION_SIZE,
            "record_header_bytes": REC_HEADER,
            "versions": versions.iter().map(|v| v.to_string_lossy().into_owned()).collect::<Vec<_>>(),
            "methods": results, "secs": sw.secs(),
        })
    );
}

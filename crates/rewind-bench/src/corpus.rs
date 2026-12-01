//! 合成语料：一个大文件的若干“编辑后版本”，用来检验分块方法对各种修改的反应。
//!
//! `rwbench mkversions --out DIR [--size 64M] [--pattern text] [--seed 1]` 生成：
//!
//! | 文件 | 相对上一版的修改 | 考察点 |
//! |---|---|---|
//! | `v0.bin` | 基准内容 | — |
//! | `v1.bin` | 原地改写 64 处、每处 4 KiB（文件长度不变） | 局部修改：任何分块方法都应当只多存改动附近的块 |
//! | `v2.bin` | 在 3 个位置各**插入** 1 KiB | 边界漂移：定长分块之后的所有块全部错位，内容定义分块应当很快重新同步 |
//! | `v3.bin` | **删除**中间的 1 MiB | 同上（反方向的错位） |
//! | `v4.bin` | 末尾**追加** 1/16 的新内容 | 追加写：旧块应当全部复用 |
//! | `v5.bin` | 开头**插入** 100 字节 | 最坏情况的错位：整个文件都往后挪 |
//!
//! 每一步的修改位置与内容都由种子确定，可重复生成。

use crate::util::*;
use serde_json::json;
use std::path::PathBuf;

pub fn main(argv: &[String]) {
    let a = Args::parse(argv, &[]);
    let out = PathBuf::from(a.req("out"));
    let size = a.u64_or("size", 64 << 20) as usize;
    let pattern = a.str_or("pattern", "text");
    let seed = a.u64_or("seed", 1);
    std::fs::create_dir_all(&out).unwrap_or_else(|e| die(&format!("mkdir {}: {e}", out.display())));
    let mut rng = Rng::new(seed ^ 0xC0FFEE);
    let mut cur = make_data(&pattern, seed, size);
    let mut log = Vec::new();
    let mut save = |i: usize, data: &[u8], what: &str, log: &mut Vec<serde_json::Value>| {
        let p = out.join(format!("v{i}.bin"));
        std::fs::write(&p, data).unwrap_or_else(|e| die(&format!("write {}: {e}", p.display())));
        log.push(json!({"file": format!("v{i}.bin"), "bytes": data.len(), "edit": what}));
    };
    save(0, &cur, "base", &mut log);

    // v1：原地改写 64 处 × 4 KiB
    for k in 0..64u64 {
        let off = (rng.below((size / 4096) as u64 - 1) * 4096) as usize;
        let patch = make_data(&pattern, seed ^ (1000 + k), 4096);
        cur[off..off + 4096].copy_from_slice(&patch);
    }
    save(1, &cur, "64 in-place overwrites of 4 KiB each", &mut log);

    // v2：在 1/4、1/2、3/4 处各插入 1 KiB
    for (k, frac) in [3usize, 2, 1].iter().enumerate() {
        let at = cur.len() / 4 * frac + 12345;
        let ins = make_data(&pattern, seed ^ (2000 + k as u64), 1024);
        cur.splice(at..at, ins);
    }
    save(2, &cur, "3 insertions of 1 KiB each", &mut log);

    // v3：删除中间的 1 MiB
    let at = cur.len() / 2 + 777;
    cur.drain(at..at + (1 << 20).min(cur.len() / 8));
    save(3, &cur, "1 MiB deleted from the middle", &mut log);

    // v4：追加 1/16
    let extra = make_data(&pattern, seed ^ 4000, size / 16);
    cur.extend_from_slice(&extra);
    save(4, &cur, "append 1/16 of new data", &mut log);

    // v5：开头插入 100 字节
    let head = make_data(&pattern, seed ^ 5000, 100);
    cur.splice(0..0, head);
    save(5, &cur, "100 bytes inserted at the very beginning", &mut log);

    println!("{}", json!({"tool": "rwbench mkversions", "out": out.to_string_lossy(), "pattern": pattern, "seed": seed, "versions": log}));
}

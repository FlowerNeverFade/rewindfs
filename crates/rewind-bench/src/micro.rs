//! 基于内核库（rewind-core）的微基准：不经过 FUSE，直接量内核里每一道工序的速度。
//!
//! 写入流水线是 “脏区间 → FastCDC 分块 → BLAKE3 → 去重查表 → LZ4 → 追加进段文件 → 写日志”。
//! 这里把每一道单独拿出来量，再量整条流水线（`Fs::commit_buf` / `Fs::read`）以及元数据操作。
//! 与挂载后的测量对照，就能回答“RewindFS 比透传慢的那部分，慢在内核的哪一道工序上”，
//! 以及“FUSE 传输本身占了多少”。
//!
//! 用法：`rwbench micro [--size 256M] [--reps 5] [--dir <DirBackend 用的目录>] [--only cdc,hash,…]`
//! 每个指标输出各次重复的原始值（MiB/s 或 ops/s），中位数与四分位距由汇总脚本计算。

use crate::util::*;
use rewind_core::backend::{Backend, DirBackend, MemBackend};
use rewind_core::cdc::{self, ChunkParams};
use rewind_core::chunkstore::{ChunkStore, StoreOptions};
use rewind_core::entropy;
use rewind_core::wbuf::WriteBuf;
use rewind_core::{Ctx, Fs, Hash, Kind, Options, ROOT_INO};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Arc;

struct Out {
    rows: Vec<Value>,
    reps: usize,
    only: Vec<String>,
}

impl Out {
    fn want(&self, group: &str) -> bool {
        self.only.is_empty() || self.only.iter().any(|o| o == group)
    }
    /// 重复 `reps` 次（外加 1 次预热），记录每次的 `amount / 秒`。
    fn rate(&mut self, id: &str, unit: &str, labels: Value, amount: f64, mut f: impl FnMut()) {
        f(); // 预热
        let mut vals = Vec::new();
        for _ in 0..self.reps {
            let sw = Stopwatch::start();
            f();
            vals.push(amount / sw.secs());
        }
        self.push(id, unit, labels, vals);
    }
    fn push(&mut self, id: &str, unit: &str, labels: Value, vals: Vec<f64>) {
        let mut s = vals.clone();
        s.sort_by(|a, b| a.partial_cmp(b).unwrap());
        eprintln!("  {id:44} {:>12.1} {unit}", s[s.len() / 2]);
        self.rows.push(json!({"id": id, "unit": unit, "labels": labels, "values": vals}));
    }
}

fn now_ns() -> i64 {
    unix_ms() as i64 * 1_000_000
}

fn dir_backend(dir: &Option<PathBuf>, name: &str) -> Option<(Arc<dyn Backend>, PathBuf)> {
    let d = dir.as_ref()?.join(name);
    let _ = std::fs::remove_dir_all(&d);
    Some((Arc::new(DirBackend::open(&d).ok()?) as Arc<dyn Backend>, d))
}

pub fn main(argv: &[String]) {
    let a = Args::parse(argv, &[]);
    let size = a.u64_or("size", 256 << 20) as usize;
    let dir = a.str("dir").map(PathBuf::from);
    let mut out = Out {
        rows: Vec::new(),
        reps: a.u64_or("reps", 5) as usize,
        only: a.str("only").map(|s| s.split(',').map(|x| x.to_string()).collect()).unwrap_or_default(),
    };
    let p = ChunkParams::DEFAULT;
    let mib = size as f64 / (1 << 20) as f64;
    let start_ms = unix_ms();
    let load_before = loadavg();
    opt_out_of_numa_balancing();
    pin_to_current_node();

    for pat in ["text", "random"] {
        let data = make_data(pat, 42, size);
        let lens = cdc::split(&data, &p);
        let lab = json!({"pattern": pat});

        if out.want("cdc") {
            // 1) 内容定义分块：纯粹的滚动哈希找切点
            out.rate(&format!("cdc.fastcdc.{pat}"), "MiB/s", lab.clone(), mib, || {
                std::hint::black_box(cdc::split(std::hint::black_box(&data), &p));
            });
            out.rate(&format!("cdc.fixed16k.{pat}"), "MiB/s", lab.clone(), mib, || {
                std::hint::black_box(cdc::split_fixed(std::hint::black_box(&data), 16 << 10));
            });
            let n = lens.len();
            let mut sorted = lens.clone();
            sorted.sort_unstable();
            out.push(&format!("cdc.chunks.{pat}"), "bytes", json!({"pattern": pat, "what": "avg/median/p5/p95 chunk length"}),
                vec![size as f64 / n as f64, sorted[n / 2] as f64, sorted[n / 20] as f64, sorted[n * 19 / 20] as f64]);
        }
        if out.want("hash") {
            // 2) BLAKE3：逐块求哈希（块就是上面切出来的那些）
            out.rate(&format!("hash.blake3.{pat}"), "MiB/s", lab.clone(), mib, || {
                let mut pos = 0;
                for &l in &lens {
                    std::hint::black_box(Hash::of(&data[pos..pos + l]));
                    pos += l;
                }
            });
            // 3) 香农熵（Guardian 的信号之一；大于 4 MiB 的数据会抽样）
            out.rate(&format!("entropy.histogram.{pat}"), "MiB/s", lab.clone(), mib, || {
                let mut h = entropy::Histogram::new();
                for c in data.chunks(1 << 20) {
                    h.add(c);
                }
                std::hint::black_box(h.entropy());
            });
        }
        if out.want("lz4") {
            // 4) LZ4：逐块压缩 / 解压
            let mut comp: Vec<Vec<u8>> = Vec::with_capacity(lens.len());
            let mut pos = 0;
            for &l in &lens {
                comp.push(lz4_flex::block::compress(&data[pos..pos + l]));
                pos += l;
            }
            let stored: usize = comp.iter().map(|c| c.len()).sum();
            out.push(&format!("lz4.ratio.{pat}"), "ratio", lab.clone(), vec![size as f64 / stored as f64]);
            out.rate(&format!("lz4.compress.{pat}"), "MiB/s", lab.clone(), mib, || {
                let mut pos = 0;
                for &l in &lens {
                    std::hint::black_box(lz4_flex::block::compress(&data[pos..pos + l]));
                    pos += l;
                }
            });
            out.rate(&format!("lz4.decompress.{pat}"), "MiB/s", lab.clone(), mib, || {
                for (c, &l) in comp.iter().zip(&lens) {
                    std::hint::black_box(lz4_flex::block::decompress(c, l).unwrap());
                }
            });
        }
        if out.want("store") {
            // 5) 块仓库：写入（全是新块）/ 重复写入（全部命中去重）/ 读出
            let hashes: Vec<Hash> = {
                let mut pos = 0;
                lens.iter().map(|&l| { let h = Hash::of(&data[pos..pos + l]); pos += l; h }).collect()
            };
            let items: Vec<(Hash, &[u8])> = {
                let mut pos = 0;
                hashes.iter().zip(&lens).map(|(h, &l)| { let s = &data[pos..pos + l]; pos += l; (*h, s) }).collect()
            };
            for (bname, mk) in [("mem", None), ("dir", Some(()))] {
                if mk.is_some() && dir.is_none() {
                    continue;
                }
                let lab = json!({"pattern": pat, "backend": bname});
                let open = |fresh: bool| -> ChunkStore {
                    let be: Arc<dyn Backend> = match mk {
                        None => Arc::new(MemBackend::new()),
                        Some(()) => {
                            let d = dir.as_ref().unwrap().join(format!("store-{pat}"));
                            if fresh {
                                let _ = std::fs::remove_dir_all(&d);
                            }
                            Arc::new(DirBackend::open(&d).unwrap())
                        }
                    };
                    ChunkStore::open(be, StoreOptions { compress: true, segment_max: 256 << 20, cache_bytes: 64 << 20 }).unwrap()
                };
                let mut vals = Vec::new();
                let mut last = None;
                for _ in 0..out.reps + 1 {
                    let s = open(true);
                    let sw = Stopwatch::start();
                    for batch in items.chunks(256) {
                        s.put_batch(batch).unwrap();
                    }
                    s.sync().unwrap();
                    vals.push(mib / sw.secs());
                    last = Some(s);
                }
                vals.remove(0);
                out.push(&format!("store.put_new.{bname}.{pat}"), "MiB/s", lab.clone(), vals);
                let s = last.unwrap();
                out.rate(&format!("store.put_dup.{bname}.{pat}"), "MiB/s", lab.clone(), mib, || {
                    for batch in items.chunks(256) {
                        s.put_batch(batch).unwrap();
                    }
                });
                // 读：缓存只有 64 MiB，数据 256 MiB，顺序读一遍基本全是未命中
                out.rate(&format!("store.get.{bname}.{pat}"), "MiB/s", lab.clone(), mib, || {
                    for h in &hashes {
                        std::hint::black_box(s.get(h).unwrap());
                    }
                });
            }
        }
        if out.want("fs") {
            // 6) 整条写入流水线：写缓冲 → commit（每 64 MiB 提交一次）；整条读路径
            for threads in [1usize, 4] {
                for bname in ["mem", "dir"] {
                    if bname == "dir" && dir.is_none() {
                        continue;
                    }
                    let lab = json!({"pattern": pat, "backend": bname, "commit_threads": threads});
                    let opts = Options { threads, cache_bytes: 64 << 20, ..Options::default() };
                    let mut wvals = Vec::new();
                    let mut rvals = Vec::new();
                    let mut rcold = Vec::new();
                    for rep in 0..out.reps + 1 {
                        let (be, bdir): (Arc<dyn Backend>, Option<PathBuf>) = match bname {
                            "mem" => (Arc::new(MemBackend::new()), None),
                            _ => {
                                let (b, d) = dir_backend(&dir, &format!("fs-{pat}-{threads}")).unwrap();
                                (b, Some(d))
                            }
                        };
                        let mut fs = Fs::open(be, opts.clone(), now_ns()).unwrap();
                        let ctx = Ctx::new(now_ns(), 0);
                        let ino = fs.create(&ctx, ROOT_INO, b"big", Kind::File, 0o644, 0, None).unwrap();
                        let sw = Stopwatch::start();
                        const COMMIT: usize = 64 << 20;
                        let mut off = 0usize;
                        while off < size {
                            let end = (off + COMMIT).min(size);
                            let mut wb = WriteBuf::new(off as u64);
                            for piece in data[off..end].chunks(128 << 10) {
                                let o = wb.size;
                                wb.write(o, piece);
                            }
                            fs.commit_buf(&ctx, ino, &wb, 0).unwrap();
                            off = end;
                        }
                        fs.sync().unwrap();
                        let w = mib / sw.secs();
                        let mut buf = vec![0u8; 1 << 20];
                        let read_all = |fs: &Fs, buf: &mut [u8]| {
                            let mut off = 0u64;
                            loop {
                                let n = fs.read(ino, None, off, buf).unwrap();
                                if n == 0 {
                                    break;
                                }
                                off += n as u64;
                            }
                        };
                        let sw = Stopwatch::start();
                        read_all(&fs, &mut buf);
                        let r = mib / sw.secs();
                        // 重新打开（重放日志、重建索引、缓存全空）之后再读
                        let mut rc = None;
                        if let Some(d) = &bdir {
                            drop(fs);
                            let be: Arc<dyn Backend> = Arc::new(DirBackend::open(d).unwrap());
                            let fs2 = Fs::open(be, opts.clone(), now_ns()).unwrap();
                            let sw = Stopwatch::start();
                            read_all(&fs2, &mut buf);
                            rc = Some(mib / sw.secs());
                        }
                        if rep > 0 {
                            wvals.push(w);
                            rvals.push(r);
                            if let Some(x) = rc {
                                rcold.push(x);
                            }
                        }
                        if let Some(d) = bdir {
                            let _ = std::fs::remove_dir_all(d);
                        }
                    }
                    out.push(&format!("fs.write.{bname}.t{threads}.{pat}"), "MiB/s", lab.clone(), wvals);
                    out.push(&format!("fs.read.{bname}.t{threads}.{pat}"), "MiB/s", lab.clone(), rvals);
                    if !rcold.is_empty() {
                        out.push(&format!("fs.read_reopen.{bname}.t{threads}.{pat}"), "MiB/s", lab.clone(), rcold);
                    }
                }
            }
        }
    }

    if out.want("meta") {
        // 7) 元数据操作：直接调用内核 API（没有 FUSE、没有系统调用）
        let n = a.u64_or("files", 100_000) as usize;
        for bname in ["mem", "dir"] {
            if bname == "dir" && dir.is_none() {
                continue;
            }
            let lab = json!({"backend": bname, "files": n});
            let mut vals: std::collections::BTreeMap<&str, Vec<f64>> = Default::default();
            let payload = make_data("text", 7, 4096);
            for rep in 0..out.reps + 1 {
                let be: Arc<dyn Backend> = match bname {
                    "mem" => Arc::new(MemBackend::new()),
                    _ => dir_backend(&dir, "meta").unwrap().0,
                };
                let mut fs = Fs::open(be, Options::default(), now_ns()).unwrap();
                let ctx = Ctx::new(now_ns(), 0);
                let d = fs.create(&ctx, ROOT_INO, b"d", Kind::Dir, 0o755, 0, None).unwrap();
                let names: Vec<Vec<u8>> = (0..n).map(|i| format!("f{i:07}").into_bytes()).collect();
                let mut rec = |k: &'static str, v: f64| {
                    if rep > 0 {
                        vals.entry(k).or_default().push(v);
                    }
                };
                let sw = Stopwatch::start();
                let mut inos = Vec::with_capacity(n);
                for name in &names {
                    inos.push(fs.create(&ctx, d, name, Kind::File, 0o644, 0, None).unwrap());
                }
                rec("create", n as f64 / sw.secs());
                let sw = Stopwatch::start();
                for name in &names {
                    let ino = fs.lookup(d, name, None).unwrap();
                    std::hint::black_box(fs.stat(ino, None).unwrap());
                }
                rec("lookup_stat", n as f64 / sw.secs());
                let sw = Stopwatch::start();
                let k = n / 10;
                for &ino in &inos[..k] {
                    fs.write_file(&ctx, ino, &payload).unwrap();
                }
                rec("write4k", k as f64 / sw.secs());
                let sw = Stopwatch::start();
                for &ino in &inos[..k] {
                    std::hint::black_box(fs.read_all(ino, None).unwrap());
                }
                rec("read4k", k as f64 / sw.secs());
                let sw = Stopwatch::start();
                std::hint::black_box(fs.readdir(d, None).unwrap());
                rec("readdir_entries", n as f64 / sw.secs());
                let head_before_delete = fs.head();
                let sw = Stopwatch::start();
                for name in &names {
                    fs.unlink(&ctx, d, name, false).unwrap();
                }
                rec("unlink", n as f64 / sw.secs());
                // 时间旅行：在“删除之前”的那个时刻查找 —— 同一套查找逻辑，只是带上 seq
                let sw = Stopwatch::start();
                for name in &names {
                    let ino = fs.lookup(d, name, Some(head_before_delete)).unwrap();
                    std::hint::black_box(fs.stat(ino, Some(head_before_delete)).unwrap());
                }
                rec("lookup_stat_in_past", n as f64 / sw.secs());
                let sw = Stopwatch::start();
                std::hint::black_box(fs.readdir(d, Some(head_before_delete)).unwrap());
                rec("readdir_entries_in_past", n as f64 / sw.secs());
                fs.sync().unwrap();
            }
            for (k, v) in vals {
                out.push(&format!("meta.{k}.{bname}"), "ops/s", lab.clone(), v);
            }
        }
    }

    println!(
        "{}",
        json!({
            "tool": "rwbench micro", "core_version": rewind_core::VERSION, "size": size, "reps": out.reps,
            "chunk_params": {"min": p.min, "avg": p.avg, "max": p.max}, "region_size": rewind_core::REGION_SIZE,
            "start_ms": start_ms, "loadavg_before": load_before, "loadavg_after": loadavg(),
            "single_threaded": true, "rows": out.rows,
        })
    );
}

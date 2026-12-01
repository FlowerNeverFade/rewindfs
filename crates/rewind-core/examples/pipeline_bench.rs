//! 写入流水线各阶段的吞吐（单线程，内存后端）：用来定位热点。
//! 运行：cargo run --release -p rewind-core --example pipeline_bench
use rewind_core::cdc::{self, ChunkParams};
use rewind_core::entropy::Histogram;
use rewind_core::fs::{Fs, Options};
use rewind_core::types::*;
use rewind_core::wbuf::WriteBuf;
use std::time::Instant;

fn main() {
    let total: usize = 512 << 20;
    let piece = 128 << 10;
    let mut data = vec![0u8; total];
    let mut s = 0x9E37_79B9_7F4A_7C15u64;
    for c in data.chunks_mut(8) {
        s ^= s << 13;
        s ^= s >> 7;
        s ^= s << 17;
        c.copy_from_slice(&s.to_le_bytes()[..c.len()]);
    }
    let mbps = |t: Instant| total as f64 / 1048576.0 / t.elapsed().as_secs_f64();

    let t = Instant::now();
    let mut h = Histogram::new();
    for p in data.chunks(piece) {
        h.add(p);
    }
    println!("{:<34}{:>9.0} MiB/s   (H = {:.3})", "entropy histogram", mbps(t), h.entropy());

    let t = Instant::now();
    let mut wb = WriteBuf::new(0);
    let mut off = 0u64;
    for p in data.chunks(piece) {
        wb.write(off, p);
        off += p.len() as u64;
        if wb.dirty_bytes() >= 64 << 20 {
            wb = WriteBuf::new(off);
        }
    }
    println!("{:<34}{:>9.0} MiB/s", "write buffer (incl. histogram)", mbps(t));

    let t = Instant::now();
    let lens = cdc::split(&data, &ChunkParams::DEFAULT);
    println!("{:<34}{:>9.0} MiB/s   ({} chunks, avg {} B)", "FastCDC", mbps(t), lens.len(), total / lens.len());

    let t = Instant::now();
    let mut pos = 0;
    let mut x = 0u8;
    for l in &lens {
        x ^= Hash::of(&data[pos..pos + l]).0[0];
        pos += l;
    }
    println!("{:<34}{:>9.0} MiB/s   ({x})", "BLAKE3 per chunk", mbps(t));

    let t = Instant::now();
    let mut pos = 0;
    let mut out = 0usize;
    for l in &lens {
        out += lz4_flex::block::compress(&data[pos..pos + l]).len();
        pos += l;
    }
    println!("{:<34}{:>9.0} MiB/s   (ratio {:.3})", "LZ4 per chunk (incompressible)", mbps(t), total as f64 / out as f64);

    for threads in [1usize, 4] {
        let mut fs = Fs::in_memory(Options { threads, cache_bytes: 64 << 20, ..Options::default() }, 0);
        let ctx = Ctx::new(1, 0);
        let ino = fs.create(&ctx, ROOT_INO, b"f", Kind::File, 0o644, 0, None).unwrap();
        let t = Instant::now();
        let mut wb = WriteBuf::new(0);
        let mut off = 0u64;
        for p in data.chunks(piece) {
            wb.write(off, p);
            off += p.len() as u64;
            if wb.dirty_bytes() >= 64 << 20 {
                fs.commit_buf(&ctx, ino, &wb, FLAG_PARTIAL).unwrap();
                wb = WriteBuf::new(off);
            }
        }
        fs.commit_buf(&ctx, ino, &wb, 0).unwrap();
        println!("{:<34}{:>9.0} MiB/s", format!("whole pipeline, {threads} thread(s)"), mbps(t));
        let t = Instant::now();
        let mut buf = vec![0u8; 1 << 20];
        let mut off = 0u64;
        loop {
            let n = fs.read(ino, None, off, &mut buf).unwrap();
            if n == 0 {
                break;
            }
            off += n as u64;
        }
        println!("{:<34}{:>9.0} MiB/s", "read back (cold cache, LZ4/raw)", mbps(t));
    }
}

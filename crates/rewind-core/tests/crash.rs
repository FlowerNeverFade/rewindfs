//! 崩溃一致性与垃圾回收。
//!
//! 用故障注入后端模拟“任意一次写入的途中掉电”：没有 fsync 的数据可能只落下去一部分，
//! 而且日志文件和数据段之间没有先后保证。恢复之后必须满足：
//!
//! 1. **前缀一致**：恢复出的状态恰好等于某个已提交序号 N 时的状态（不多不少，没有半个事务）；
//! 2. **持久性**：N 不早于最后一次成功 `sync` 时的序号；
//! 3. **历史完好**：N 之前的每个时刻仍然可以原样访问；
//! 4. 恢复出的文件系统可以继续正常使用。

mod common;
use common::*;
use rewind_core::backend::{Backend, FaultyBackend, MemBackend};
use rewind_core::fs::Fs;
use rewind_core::types::*;
use std::sync::Arc;

#[test]
fn power_loss_at_any_write_recovers_a_consistent_prefix() {
    let mut checked = 0;
    for seed in 1..=240u64 {
        let faulty = Arc::new(FaultyBackend::new(seed));
        // 掉电点：第 1 ~ 700 次后端写入之间的任意一次（包括文件系统初始化的过程中）。
        let crash_at = 1 + Rng::new(seed ^ 0xC0FFEE).below(700);
        faulty.crash_after_writes(crash_at);
        let mut h = Harness::new(Fs::open(faulty.clone(), small_chunk_opts(), T0).unwrap(), seed);

        let mut synced = 0;
        for _ in 0..1200 {
            if h.try_step(None).is_err() || faulty.is_crashed() {
                break;
            }
            if h.rng.chance(12) {
                if h.fs.sync().is_err() {
                    break;
                }
                if !faulty.is_crashed() {
                    synced = h.fs.head();
                }
            }
            if h.rng.chance(2) {
                // 检查点会先把数据与日志落盘。
                if h.fs.checkpoint().is_err() {
                    break;
                }
                if !faulty.is_crashed() {
                    synced = h.fs.head();
                }
            }
        }
        let what = format!("seed {seed} (crash at write #{crash_at}, synced @{synced}, memory head @{})", h.fs.head());
        if !faulty.is_crashed() {
            continue; // 这一轮没跑到掉电点
        }
        checked += 1;

        // 重启。
        let disk = Arc::new(faulty.crash());
        let fs2 = Fs::open(disk.clone(), small_chunk_opts(), T0).unwrap_or_else(|e| panic!("{what}: recovery failed: {e}"));
        let n = fs2.head();
        assert!(n >= synced, "{what}: lost synced data (recovered @{n})");
        assert!(n <= h.fs.head(), "{what}: recovered a transaction that never happened (@{n})");
        assert_tree_eq(&dump(&fs2, None), &h.history[n as usize], &format!("{what}: recovered state @{n}"));
        for seq in (0..=n).step_by(7) {
            assert_tree_eq(&dump(&fs2, Some(seq)), &h.history[seq as usize], &format!("{what}: history @{seq} after recovery"));
        }
        let rep = fs2.fsck(true).unwrap();
        assert!(rep.errors.is_empty(), "{what}: fsck after recovery: {:#?}", rep.errors);

        // 恢复出的文件系统继续可用，并且再次重启也没问题。
        let mut h2 = Harness::new(fs2, seed + 1000);
        h2.record_history = false;
        for _ in 0..60 {
            h2.step(None);
        }
        h2.check_now(&format!("{what}: after continuing"));
        h2.fs.sync().unwrap();
        let model = h2.model.clone();
        drop(h2);
        let fs3 = Fs::open(disk, small_chunk_opts(), T0).unwrap();
        assert_tree_eq(&dump(&fs3, None), &model, &format!("{what}: second reopen"));
    }
    eprintln!("power-loss test: {checked} crash points exercised");
    assert!(checked >= 235, "only {checked} crash points were exercised");
}

/// 日志尾部的各种损坏：截断在任意字节处、最后一条记录被改坏。
#[test]
fn damaged_journal_tail_is_cut_off_cleanly() {
    let be = Arc::new(MemBackend::new());
    let mut h = Harness::new(Fs::open(be.clone(), small_chunk_opts(), T0).unwrap(), 9);
    for _ in 0..80 {
        h.step(None);
    }
    h.fs.sync().unwrap();
    let head = h.fs.head();
    let snap = be.snapshot();
    let journal = snap.keys().find(|k| k.starts_with("journal-")).unwrap().clone();
    let full = snap[&journal].len();
    let mut rng = Rng::new(77);
    for round in 0..40 {
        let mut files = snap.clone();
        let cut = if round == 0 { full } else { 8 + rng.below(full as u64 - 8) as usize };
        files.get_mut(&journal).unwrap().truncate(cut);
        if round % 3 == 1 && cut > 40 {
            // 把留下来的最后几个字节改坏（模拟撕裂写）。
            let j = files.get_mut(&journal).unwrap();
            let k = j.len() - 1 - rng.below(20) as usize;
            j[k] ^= 0x5A;
        }
        let fs = Fs::open(Arc::new(MemBackend::from_snapshot(files)), small_chunk_opts(), T0).unwrap();
        let n = fs.head();
        assert!(n <= head);
        if cut == full && round % 3 != 1 {
            assert_eq!(n, head);
        }
        assert_tree_eq(&dump(&fs, None), &h.history[n as usize], &format!("journal cut at {cut}/{full}: state @{n}"));
        assert!(fs.fsck(false).unwrap().errors.is_empty());
    }
}

/// 垃圾回收：边界之后的历史分毫不差，边界之前的被遗忘，空间确实被释放。
#[test]
fn gc_forgets_the_distant_past_and_nothing_else() {
    for seed in 201..=206u64 {
        let be = Arc::new(MemBackend::new());
        let mut h = Harness::new(Fs::open(be.clone(), small_chunk_opts(), T0).unwrap(), seed);
        for _ in 0..300 {
            h.step(None);
        }
        let head = h.fs.head();
        let horizon = head * 2 / 3;
        let what = format!("seed {seed} (gc at @{horizon} of @{head})");
        let before = h.fs.store().stats();
        let disk_before = be.total_bytes();

        let dry = h.fs.gc(horizon, true).unwrap();
        assert_eq!(h.fs.head(), head, "{what}: dry run must not change anything");
        let res = h.fs.gc(horizon, false).unwrap();
        h.snap(); // GC 自己也记了一笔
        assert_eq!(res.horizon_seq, horizon);
        assert_eq!(res.pruned_versions, dry.pruned_versions);
        assert!(res.pruned_versions > 0, "{what}: there must be old versions to prune");

        h.check_now(&format!("{what}: current state"));
        h.check_fsck(&what);
        for seq in horizon..=head {
            assert_tree_eq(&dump(&h.fs, Some(seq)), &h.history[seq as usize], &format!("{what}: view at @{seq}"));
        }
        let stale = h.fs.resolve_when(&format!("@{}", horizon - 1), T0).unwrap_err();
        assert_eq!(stale.errno, Errno::ESTALE, "{what}: older history must be reported as gone");
        let after = h.fs.store().stats();
        assert!(after.chunks < before.chunks && after.stored_bytes < before.stored_bytes, "{what}: dead chunks must be reclaimed");
        assert!(be.total_bytes() < disk_before, "{what}: the store must actually shrink on disk");

        // 回收之后照常工作；重启（从检查点 + 新日志恢复）之后一切如故。
        for _ in 0..80 {
            h.step(None);
        }
        h.check_now(&format!("{what}: after more work"));
        h.fs.sync().unwrap();
        let (model, history, head2) = (h.model.clone(), h.history.clone(), h.fs.head());
        drop(h);
        let fs = Fs::open(be.clone(), small_chunk_opts(), T0).unwrap();
        assert_eq!(fs.head(), head2);
        assert_eq!(fs.state().horizon, horizon);
        assert_tree_eq(&dump(&fs, None), &model, &format!("{what}: after reopen"));
        for seq in (horizon..=head2).step_by(11) {
            assert_tree_eq(&dump(&fs, Some(seq)), &history[seq as usize], &format!("{what}: view at @{seq} after reopen"));
        }
        assert!(fs.fsck(true).unwrap().errors.is_empty());
        // 恢复到边界之后的任意时刻仍然可行。
        let mut h = Harness::new(fs, seed);
        h.history = history;
        let ctx = h.ctx();
        h.fs.restore(&ctx, "/", horizon, false).unwrap();
        h.model = h.history[horizon as usize].clone();
        h.check_now(&format!("{what}: restore to the horizon"));
    }
}

/// 检查点：长日志被压缩成一个检查点 + 一小段新日志，内容与历史不变。
#[test]
fn checkpoint_shortens_the_journal_and_changes_nothing() {
    let be = Arc::new(MemBackend::new());
    let mut h = Harness::new(Fs::open(be.clone(), small_chunk_opts(), T0).unwrap(), 31);
    for round in 0..4 {
        for _ in 0..90 {
            h.step(None);
        }
        h.fs.checkpoint().unwrap();
        assert!(h.fs.journal_bytes() < 64, "a fresh journal after a checkpoint (round {round})");
        let names: Vec<String> = be.list().unwrap().into_iter().map(|(n, _)| n).collect();
        assert_eq!(names.iter().filter(|n| n.starts_with("journal-")).count(), 1, "{names:?}");
        assert_eq!(names.iter().filter(|n| n.starts_with("checkpoint-")).count(), 1, "{names:?}");
    }
    for _ in 0..30 {
        h.step(None);
    }
    h.fs.sync().unwrap();
    let (model, history, head) = (h.model.clone(), h.history.clone(), h.fs.head());
    let versions = h.fs.state().versions_total;
    drop(h);
    let fs = Fs::open(be, small_chunk_opts(), T0).unwrap();
    assert_eq!(fs.head(), head);
    assert_eq!(fs.state().versions_total, versions);
    assert_tree_eq(&dump(&fs, None), &model, "after reopen from a checkpoint");
    for seq in (0..=head).step_by(13) {
        assert_tree_eq(&dump(&fs, Some(seq)), &history[seq as usize], &format!("view at @{seq}"));
    }
    assert!(fs.fsck(true).unwrap().errors.is_empty());
}

/// 切换检查点时如果中断，可能留下“只有日志、没有检查点”的更高 epoch。
/// 恢复时必须认出它是空壳并忽略，而不是把仓库当成空的重新初始化。
#[test]
fn orphan_journal_of_an_interrupted_checkpoint_is_ignored() {
    for with_checkpoint in [false, true] {
        let be = Arc::new(MemBackend::new());
        let mut h = Harness::new(Fs::open(be.clone(), small_chunk_opts(), T0).unwrap(), 5);
        for _ in 0..120 {
            h.step(None);
        }
        if with_checkpoint {
            h.fs.checkpoint().unwrap();
            for _ in 0..40 {
                h.step(None);
            }
        }
        h.fs.sync().unwrap();
        let (model, head) = (h.model.clone(), h.fs.head());
        let epoch = if with_checkpoint { 1 } else { 0 };
        drop(h);
        // 伪造中断现场：下一个 epoch 的日志文件已经出现，但对应的检查点并不存在。
        for orphan in [&b""[..], &b"RWJNL01\n"[..]] {
            be.put(&format!("journal-{:06}.log", epoch + 1), orphan).unwrap();
            let fs = Fs::open(be.clone(), small_chunk_opts(), T0).unwrap();
            assert_eq!(fs.head(), head, "the orphan journal must not hide the real history");
            assert_tree_eq(&dump(&fs, None), &model, "state after ignoring the orphan journal");
            let names: Vec<String> = be.list().unwrap().into_iter().map(|(n, _)| n).collect();
            assert!(!names.contains(&format!("journal-{:06}.log", epoch + 1)), "the orphan must be cleaned up: {names:?}");
            assert!(names.contains(&format!("journal-{epoch:06}.log")), "the real journal must be kept: {names:?}");
        }
    }
}

/// 日志被毁、但数据段还在的仓库：宁可报错，也不能悄悄当成空的重新开始。
#[test]
fn a_store_with_data_but_no_genesis_is_never_reinitialized() {
    let be = Arc::new(MemBackend::new());
    let mut h = Harness::new(Fs::open(be.clone(), small_chunk_opts(), T0).unwrap(), 6);
    for _ in 0..60 {
        h.step(None);
    }
    h.fs.sync().unwrap();
    drop(h);
    let before = be.snapshot();
    be.put("journal-000000.log", b"garbage, not a journal").unwrap();
    let err = Fs::open(be.clone(), small_chunk_opts(), T0).err().expect("open must fail");
    assert_eq!(err.errno, Errno::EIO, "{err}");
    // 失败的打开不能动仓库里的任何东西（除了我们自己放进去的那份坏日志）。
    for (name, data) in &before {
        if name != "journal-000000.log" {
            assert_eq!(be.read_all(name).unwrap(), *data, "{name} must be untouched");
        }
    }
    // 一个真正全新的目录则照常初始化。
    let fresh = Fs::open(Arc::new(MemBackend::new()), small_chunk_opts(), T0).unwrap();
    assert_eq!(fresh.head(), 0);
}

// ───────────── 垃圾回收与“准备好了、还没提交”的写入（评测发现的缺陷 #5） ─────────────

fn noise(seed: u64, len: usize) -> Vec<u8> {
    let mut r = Rng::new(seed);
    (0..len).map(|_| (r.next() >> 24) as u8).collect()
}

/// 写入分两步：`prepare_write`（只读锁；分块、去重、把新块写进仓库）与 `commit_write`（写锁；一条日志）。
/// 两步之间不持锁，这段时间里如果做了一次垃圾回收，这次提交要引用的块可能已经被回收：
/// 提交必须发现这一点（`ESTALE`，由调用方重新准备），而不是留下一个引用了不存在的块的版本。
#[test]
fn gc_between_prepare_and_commit_never_leaves_a_dangling_chunk() {
    use rewind_core::wbuf::WriteBuf;
    let be = Arc::new(MemBackend::new());
    let mut opts = small_chunk_opts();
    opts.segment_max = 4096; // 每个段只装得下几个块：回收时整段整段地处理
    let mut fs = Fs::open(be.clone(), opts.clone(), T0).unwrap();
    let mut t = 0i64;
    let mut ctx = || {
        t += 1;
        Ctx::new(T0 + t * SEC, 0).with_ids(1000, 1000)
    };

    // (a) 这次写入自己刚写进仓库的新块：提交之前没有任何版本引用它，在回收器眼里就是垃圾。
    let fresh = fs.create(&ctx(), ROOT_INO, b"fresh.bin", Kind::File, 0o644, 0, None).unwrap();
    let data = noise(1, 20_000);
    let mut wb = WriteBuf::new(0);
    wb.write(0, &data);
    let prepared = fs.prepare_write(fresh, &wb).unwrap();
    assert!(prepared.new_bytes > 0);
    let chunks_before = fs.store().stats().chunks;
    fs.gc(fs.head(), false).unwrap();
    assert!(fs.store().stats().chunks < chunks_before, "the collector must have taken the not-yet-committed chunks");
    let e = fs.commit_write(&ctx(), prepared, 0).unwrap_err();
    assert_eq!(e.errno, Errno::ESTALE, "the commit must notice that its chunks are gone");
    // 重新准备：缺的块被当作新块重新写入；这一次提交成功，内容读得出来。
    let prepared = fs.prepare_write(fresh, &wb).unwrap();
    fs.commit_write(&ctx(), prepared, 0).unwrap();
    assert_eq!(fs.read_all(fresh, None).unwrap(), data);

    // (b) 去重时认定“仓库里已经有了”的块：当时只被将要裁掉的历史引用，随后被回收。
    let old = fs.create(&ctx(), ROOT_INO, b"old.bin", Kind::File, 0o644, 0, None).unwrap();
    let shared = noise(2, 20_000);
    fs.write_file(&ctx(), old, &shared).unwrap();
    fs.unlink(&ctx(), ROOT_INO, b"old.bin", false).unwrap(); // 现在只有历史还引用这些块
    let copy = fs.create(&ctx(), ROOT_INO, b"copy.bin", Kind::File, 0o644, 0, None).unwrap();
    let mut wb = WriteBuf::new(0);
    wb.write(0, &shared);
    let prepared = fs.prepare_write(copy, &wb).unwrap();
    assert_eq!(prepared.new_bytes, 0, "everything deduplicates against the deleted file's chunks");
    fs.gc(fs.head(), false).unwrap(); // 裁掉全部历史：那些块成了垃圾
    assert_eq!(fs.commit_write(&ctx(), prepared, 0).unwrap_err().errno, Errno::ESTALE);
    let prepared = fs.prepare_write(copy, &wb).unwrap();
    assert!(prepared.new_bytes > 0, "the second attempt stores the chunks again");
    fs.commit_write(&ctx(), prepared, 0).unwrap();
    assert_eq!(fs.read_all(copy, None).unwrap(), shared);

    // (c) 没有回收发生时，提交不受任何影响（代数没变，连复查都不做）。
    let plain = fs.create(&ctx(), ROOT_INO, b"plain.bin", Kind::File, 0o644, 0, None).unwrap();
    let mut wb = WriteBuf::new(0);
    wb.write(0, &noise(3, 9_000));
    let prepared = fs.prepare_write(plain, &wb).unwrap();
    fs.commit_write(&ctx(), prepared, 0).unwrap();

    // 一致性检查通过；“崩溃”（不做检查点直接重新打开）之后，三个文件都在，内容不变。
    let report = fs.fsck(true).unwrap();
    assert!(report.errors.is_empty(), "{:?}", report.errors);
    fs.sync().unwrap();
    let head = fs.head();
    drop(fs);
    let fs = Fs::open(be, opts, T0).unwrap();
    assert_eq!(fs.head(), head, "recovery must not cut the journal short");
    assert_eq!(fs.read_all(fresh, None).unwrap(), data);
    assert_eq!(fs.read_all(copy, None).unwrap(), shared);
    assert!(fs.fsck(true).unwrap().errors.is_empty());
}

/// 活动段中间的一个块坏了（位翻转），随后崩溃重启：只损失引用了它的那个文件版本，
/// 它之后的事务一条都不能少 —— 这是介质损坏，不是“掉电时没来得及落盘”。
#[test]
fn a_damaged_chunk_in_the_active_segment_costs_one_file_not_the_journal_tail() {
    let be = Arc::new(MemBackend::new());
    let opts = small_chunk_opts();
    let mut fs = Fs::open(be.clone(), opts.clone(), T0).unwrap();
    let mut t = 0i64;
    let mut ctx = || {
        t += 1;
        Ctx::new(T0 + t * SEC, 0).with_ids(1000, 1000)
    };
    let contents: Vec<Vec<u8>> = (0..5u64).map(|i| noise(40 + i, 9_000)).collect();
    let mut inos = Vec::new();
    for (i, data) in contents.iter().enumerate() {
        let ino = fs.create(&ctx(), ROOT_INO, format!("f{i}.bin").as_bytes(), Kind::File, 0o644, 0, None).unwrap();
        fs.write_file(&ctx(), ino, data).unwrap();
        inos.push(ino);
    }
    fs.create(&ctx(), ROOT_INO, b"later-dir", Kind::Dir, 0o755, 0, None).unwrap();
    let head = fs.head();
    fs.sync().unwrap();
    drop(fs); // 崩溃：没有检查点，全靠重放日志

    // 在段文件里找到 f1 的一段内容，翻转其中一个比特。
    let name = "chunks-000001.seg";
    let mut seg = be.read_all(name).unwrap();
    let needle = &contents[1][100..132];
    let pos = seg.windows(needle.len()).position(|w| w == needle).expect("f1's data is stored uncompressed in the active segment");
    seg[pos + 7] ^= 0x04;
    be.put(name, &seg).unwrap();

    let mut fs = Fs::open(be.clone(), opts, T0).unwrap();
    assert_eq!(fs.head(), head, "one flipped bit must not cost the transactions after it");
    assert!(fs.state().resolve("/later-dir", None).is_ok());
    for (i, data) in contents.iter().enumerate() {
        match fs.read_all(inos[i], None) {
            Ok(got) => assert_eq!((i != 1, &got), (true, data), "file #{i}"),
            Err(e) => assert_eq!((i, e.errno), (1, Errno::EIO), "only the damaged file may fail, and with EIO"),
        }
    }
    let report = fs.fsck(false).unwrap();
    assert!(!report.errors.is_empty() && report.errors.iter().all(|e| e.contains("missing")), "fsck must name the missing chunk: {:?}", report.errors);
    // 自愈：把同样的内容再写一遍，坏掉的块被重新存下。
    fs.write_file(&ctx(), inos[1], &contents[1]).unwrap();
    assert_eq!(fs.read_all(inos[1], None).unwrap(), contents[1]);
    assert!(fs.fsck(true).unwrap().errors.is_empty());
}

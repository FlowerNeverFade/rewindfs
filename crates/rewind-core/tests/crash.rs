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

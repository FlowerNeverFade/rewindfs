//! 基于模型的测试：随机操作序列下，内核的“现在”与“每一个过去”都必须与参考模型一致。

mod common;
use common::*;
use rewind_core::backend::MemBackend;
use rewind_core::fs::Fs;
use rewind_core::timetravel::ChangeKind;
use rewind_core::types::*;
use std::collections::BTreeSet;
use std::sync::Arc;

/// 现在的状态与参考模型一致；任意历史时刻的视图与当时的参考模型一致。
#[test]
fn random_ops_match_model_now_and_at_every_past_seq() {
    for seed in 1..=12u64 {
        let mut h = Harness::new(Fs::in_memory(small_chunk_opts(), T0), seed);
        for i in 0..350 {
            h.step(None);
            if i % 25 == 0 {
                h.check_now(&format!("seed {seed} step {i}"));
            }
        }
        h.check_now(&format!("seed {seed} final"));
        h.check_fsck(&format!("seed {seed}"));
        assert_eq!(h.history.len() as u64, h.fs.head() + 1);
        // 时间旅行：每隔几个 seq 抽查一次“那个时刻的整棵树”。
        let head = h.fs.head();
        for seq in (0..=head).step_by(5) {
            assert_tree_eq(&dump(&h.fs, Some(seq)), &h.history[seq as usize], &format!("seed {seed}: view at @{seq}"));
        }
        assert_tree_eq(&dump(&h.fs, Some(head)), &h.model, "view at head");
    }
}

/// `diff(a, b)` 报告的改动集合，恰好等于两张参考快照之间真正不同的路径。
#[test]
fn diff_reports_exactly_what_changed() {
    for seed in 21..=28u64 {
        let mut h = Harness::new(Fs::in_memory(small_chunk_opts(), T0), seed);
        for _ in 0..250 {
            h.step(None);
        }
        let head = h.fs.head();
        for _ in 0..25 {
            let a = h.rng.below(head + 1);
            let b = h.rng.below(head + 1);
            let (ta, tb) = (&h.history[a as usize], &h.history[b as usize]);
            let d = h.fs.diff(Some(a), Some(b), "/", usize::MAX).unwrap();
            let mut gone = BTreeSet::new();
            let mut changed = BTreeSet::new();
            for c in &d.changes {
                match c.change {
                    ChangeKind::Deleted => {
                        gone.insert(c.path.clone());
                    }
                    ChangeKind::Renamed => {
                        gone.insert(c.from_path.clone().unwrap());
                        changed.insert(c.path.clone());
                    }
                    _ => {
                        changed.insert(c.path.clone());
                    }
                }
            }
            let want_gone: BTreeSet<String> = ta.keys().filter(|p| !tb.contains_key(*p)).cloned().collect();
            let want_changed: BTreeSet<String> = tb.iter().filter(|(p, n)| ta.get(*p) != Some(*n)).map(|(p, _)| p.clone()).collect();
            // 改名而内容不变的条目，diff 报在新路径上；参考模型里它同样是“b 有、a 没有（或不同）”。
            assert_eq!(gone, want_gone, "seed {seed}: diff @{a}..@{b}: removed paths");
            assert_eq!(changed, want_changed, "seed {seed}: diff @{a}..@{b}: added/modified paths");
        }
    }
}

/// 把任意路径恢复到任意过去的时刻：该路径之下与当时完全一致，之外丝毫不动。
#[test]
fn restore_returns_any_subtree_to_any_point() {
    for seed in 41..=52u64 {
        let mut h = Harness::new(Fs::in_memory(small_chunk_opts(), T0), seed);
        for _ in 0..120 {
            h.step(None);
        }
        for round in 0..12 {
            for _ in 0..25 {
                h.step(None);
            }
            let head = h.fs.head();
            let at = h.rng.below(head + 1);
            let then = h.history[at as usize].clone();
            // 候选路径：根，或者那个时刻 / 现在存在、且父目录现在还在的任何路径。
            let mut candidates: Vec<String> = vec!["/".into()];
            for p in then.keys().chain(h.model.keys()) {
                let parent = parent_of(p);
                if parent == "/" || h.model.get(parent) == Some(&Node::Dir) {
                    candidates.push(p.clone());
                }
            }
            let path = h.rng.pick(&candidates).clone();
            let what = format!("seed {seed} round {round}: restore {path} to @{at}");

            let before = h.model.clone();
            let ctx = h.ctx();
            let dry = h.fs.restore(&ctx, &path, at, true).unwrap();
            assert_eq!(h.fs.head(), head, "{what}: dry run must not change anything");
            let res = h.fs.restore(&ctx, &path, at, false).unwrap_or_else(|e| panic!("{what}: {e}"));
            assert_eq!(dry.changes.len(), res.changes.len(), "{what}: dry run must predict the real run");

            // 期望：路径之下取当时的，路径之外保持现在的。
            let mut want: Tree = before.iter().filter(|(p, _)| !is_under(p, &path)).map(|(p, n)| (p.clone(), n.clone())).collect();
            want.extend(then.iter().filter(|(p, _)| is_under(p, &path)).map(|(p, n)| (p.clone(), n.clone())));
            h.model = want;
            h.snap();
            h.check_now(&what);
            h.check_fsck(&what);
            if res.changes.is_empty() {
                assert_eq!(res.seq, None, "{what}: nothing to do means no transaction");
            } else {
                assert_eq!(h.fs.head(), head + 1, "{what}: a restore is exactly one transaction");
            }
            // 恢复不能破坏更早的历史。
            let probe = h.rng.below(head + 1);
            assert_tree_eq(&dump(&h.fs, Some(probe)), &h.history[probe as usize], &format!("{what}: history at @{probe} after restore"));
        }
    }
}

/// 恢复只是让新版本引用旧块：不产生任何新的数据块，日志只增加一条记录。
#[test]
fn restore_copies_references_not_data() {
    let mut h = Harness::new(Fs::in_memory(small_chunk_opts(), T0), 7);
    h.mkdir("/big").unwrap();
    for i in 0..20 {
        let p = format!("/big/f{i}");
        h.create(&p).unwrap();
        let data: Vec<u8> = (0..300_000).map(|_| h.rng.next() as u8).collect();
        h.write_file(&p, &data).unwrap();
    }
    let good = h.fs.head();
    h.rm_rf("/big").unwrap();
    assert!(h.model.is_empty());
    let before = h.fs.store().stats();
    let ctx = h.ctx();
    let res = h.fs.restore(&ctx, "/big", good, false).unwrap();
    let after = h.fs.store().stats();
    assert_eq!(res.files, 20);
    assert_eq!(res.bytes, 20 * 300_000);
    assert_eq!(before.chunks, after.chunks, "restore must not write any chunk");
    assert_eq!(before.stored_bytes, after.stored_bytes);
    h.model = h.history[good as usize].clone();
    h.check_now("after restore");
    // 被删又被恢复的文件还是原来那个 inode：版本历史是连续的。
    let ino = h.ino("/big/f3");
    let kinds: Vec<&str> = h.fs.state().inode(ino).unwrap().versions.iter().map(|v| v.op.as_str()).collect();
    assert_eq!(kinds, ["create", "write", "unlink", "restore"]);
}

/// 关闭再打开（重放日志）之后，现在与全部历史都还在。
#[test]
fn reopen_replays_the_journal() {
    for seed in 61..=66u64 {
        let be = Arc::new(MemBackend::new());
        let mut h = Harness::new(Fs::open(be.clone(), small_chunk_opts(), T0).unwrap(), seed);
        for _ in 0..200 {
            h.step(None);
        }
        let head = h.fs.head();
        h.fs.sync().unwrap();
        let model = h.model.clone();
        let history = h.history.clone();
        drop(h);
        let fs = Fs::open(be, small_chunk_opts(), T0 + 999 * SEC).unwrap();
        assert_eq!(fs.head(), head);
        assert_tree_eq(&dump(&fs, None), &model, "after reopen");
        for seq in (0..=head).step_by(9) {
            assert_tree_eq(&dump(&fs, Some(seq)), &history[seq as usize], &format!("after reopen: view at @{seq}"));
        }
        assert!(fs.fsck(true).unwrap().errors.is_empty());
    }
}

/// 跨越 4 MiB 逻辑区边界的大文件、空洞、截断。
#[test]
fn large_sparse_files_across_regions() {
    let mut h = Harness::new(Fs::in_memory(small_chunk_opts(), T0), 99);
    h.create("/big.bin").unwrap();
    let mb = 1 << 20;
    // 在 6 MiB 处写一小段：前面全是空洞（第 0 区整个不存在）。
    h.write_at("/big.bin", 6 * mb, b"hello at six megabytes").unwrap();
    // 跨区边界写一段随机数据。
    let blob: Vec<u8> = (0..300_000).map(|_| h.rng.next() as u8).collect();
    h.write_at("/big.bin", 4 * mb - 150_000, &blob).unwrap();
    // 追加到 9 MiB 以上，再从区中间截断，再截断到区边界，再扩大。
    h.write_at("/big.bin", 9 * mb, &blob[..5000]).unwrap();
    h.check_now("sparse writes");
    h.truncate("/big.bin", 5 * mb + 123).unwrap();
    h.check_now("truncate inside a region");
    h.truncate("/big.bin", 4 * mb).unwrap();
    h.check_now("truncate to a region boundary");
    h.truncate("/big.bin", 10 * mb).unwrap();
    h.check_now("truncate up");
    h.write_at("/big.bin", 2 * mb, &blob).unwrap();
    h.truncate("/big.bin", 0).unwrap();
    h.write_at("/big.bin", 0, b"small again").unwrap();
    h.check_now("back to small");
    h.check_fsck("large sparse");
    let head = h.fs.head();
    for seq in 0..=head {
        assert_tree_eq(&dump(&h.fs, Some(seq)), &h.history[seq as usize], &format!("view at @{seq}"));
    }
    // 空洞不占空间：10 MiB 的稀疏文件只存了几百 KB。
    assert!(h.fs.store().stats().unique_bytes < 2 * mb as u64);
}

/// 同样的内容只存一份；版本之间只存差异。
#[test]
fn dedup_across_files_and_versions() {
    let mut h = Harness::new(Fs::in_memory(small_chunk_opts(), T0), 5);
    let doc: Vec<u8> = (0..400_000).map(|_| h.rng.next() as u8).collect();
    h.create("/a").unwrap();
    h.write_file("/a", &doc).unwrap();
    let one = h.fs.store().stats().unique_bytes;
    assert!((400_000..420_000).contains(&one));
    // 一模一样的副本：一个新块都不需要。
    h.create("/b").unwrap();
    h.write_file("/b", &doc).unwrap();
    assert_eq!(h.fs.store().stats().unique_bytes, one);
    // 在中间插入 10 个字节后整体重写：只多出插入点附近的几个块。
    let mut edited = doc.clone();
    for (i, b) in b"0123456789".iter().enumerate() {
        edited.insert(200_000 + i, *b);
    }
    h.write_file("/a", &edited).unwrap();
    let grown = h.fs.store().stats().unique_bytes - one;
    assert!(grown < 12_000, "a 10-byte insertion must cost a few chunks, not {grown} bytes");
    let op = h.fs.state().op(h.fs.head()).unwrap().clone();
    assert!(op.shared > 190, "the new version must share >95% with the old one (got {})", op.shared);
    h.check_now("dedup");
}

/// “时刻”的各种写法。
#[test]
fn resolve_when_understands_many_notations() {
    let mut h = Harness::new(Fs::in_memory(small_chunk_opts(), T0), 3);
    h.now = T0; // 2027-01-15T08:00:00Z
    for i in 0..10 {
        h.now = T0 + i * 60 * SEC - 500 * MS; // 让每个操作落在第 i 分钟之内
        h.create(&format!("/f{i}")).unwrap();
    }
    let now = T0 + 9 * 60 * SEC + 30 * SEC;
    let fs = &mut h.fs;
    assert_eq!(fs.resolve_when("now", now).unwrap(), 10);
    assert_eq!(fs.resolve_when("@4", now).unwrap(), 4);
    assert_eq!(fs.resolve_when("7", now).unwrap(), 7);
    // 两分钟前：只有时间戳不晚于 now-120s 的操作。
    let two_min_ago = fs.resolve_when("2m", now).unwrap();
    assert_eq!(fs.state().seq_at_time(now - 120 * SEC), two_min_ago);
    assert!(two_min_ago < 10 && two_min_ago > 0);
    assert_eq!(fs.resolve_when("1d", now).unwrap(), 0);
    // 标签
    let ctx = Ctx::new(now, 0);
    let tagged = fs.tag(&ctx, "before-refactor").unwrap();
    assert_eq!(fs.resolve_when("before-refactor", now).unwrap(), tagged);
    // ISO 时间（带 Z = UTC）
    let iso = fs.resolve_when("2027-01-15T08:03:00Z", now).unwrap();
    assert_eq!(iso, fs.state().seq_at_time(T0 + 3 * 60 * SEC));
    // 错误的写法 / 未来
    assert!(fs.resolve_when("@999", now).is_err());
    assert!(fs.resolve_when("yesterday-ish", now).is_err());
}

/// 大文件分多次“中间提交”写完，只算一次保存；检查点重开（走重新统计）之后口径不变。
#[test]
fn partial_commits_count_as_one_save() {
    use rewind_core::wbuf::WriteBuf;
    let be = Arc::new(MemBackend::new());
    let mut fs = Fs::open(be.clone(), small_chunk_opts(), T0).unwrap();
    let ctx = Ctx::new(T0, 0);
    let piece = vec![7u8; 100_000];
    // 把 n 段数据依次提交：除最后一段外都是“缓冲超限”的中间提交，后续各段带“延续”标志。
    let write_in_pieces = |fs: &mut Fs, name: &[u8], n: usize, last_is_partial: bool| -> Ino {
        let ino = fs.create(&ctx, ROOT_INO, name, Kind::File, 0o644, 0, None).unwrap();
        let mut off = 0u64;
        for i in 0..n {
            let mut wb = WriteBuf::new(off);
            wb.write(off, &piece);
            off += piece.len() as u64;
            let mut flags = if i > 0 { FLAG_CONT } else { 0 };
            if i + 1 < n || last_is_partial {
                flags |= FLAG_PARTIAL;
            }
            fs.commit_buf(&ctx, ino, &wb, flags).unwrap();
        }
        ino
    };
    write_in_pieces(&mut fs, b"big", 5, false);
    assert_eq!(fs.state().history_bytes, 500_000, "five flushes of one save count once");
    // 恰好写满缓冲就关闭：最后一个版本虽然是中间提交，仍然是这次保存的结果。
    let ino2 = write_in_pieces(&mut fs, b"big2", 3, true);
    assert_eq!(fs.state().history_bytes, 800_000);
    // 之后的一次普通改写是新的一次保存。
    fs.write_at(&ctx, ino2, 0, b"edit").unwrap();
    assert_eq!(fs.state().history_bytes, 1_100_000);
    // 每个中间版本仍然是真实存在、可以回去的版本。
    assert_eq!(fs.state().inode(ino2).unwrap().versions.len(), 5);
    fs.checkpoint().unwrap();
    drop(fs);
    let fs = Fs::open(be, small_chunk_opts(), T0).unwrap();
    assert_eq!(fs.state().history_bytes, 1_100_000, "recomputed total must match the incremental one");
}

/// 提交之后，文件的 mtime 仍然是“最后一次写入”的时间，而不是提交发生的时间。
/// （内核靠 mtime 判断页缓存是否有效；如果提交让 mtime 跳变，刚写入的数据就得重新读一遍。）
#[test]
fn commit_keeps_the_last_write_time_as_mtime() {
    use rewind_core::wbuf::WriteBuf;
    let mut fs = Fs::in_memory(small_chunk_opts(), T0);
    let ino = fs.create(&Ctx::new(T0, 0), ROOT_INO, b"f", Kind::File, 0o644, 0, None).unwrap();
    let wrote_at = T0 + 3 * SEC;
    let committed_at = T0 + 8 * SEC;
    let mut wb = WriteBuf::new(0);
    wb.write(0, b"hello");
    wb.mtime = Some(wrote_at);
    fs.commit_buf(&Ctx::new(committed_at, 0), ino, &wb, 0).unwrap();
    let st = fs.stat(ino, None).unwrap();
    assert_eq!(st.attr.mtime, wrote_at, "mtime is when the data was written");
    assert_eq!(st.attr.ctime, committed_at, "ctime is when the version was committed");
    // 没有提供写入时间的调用方（API、测试）照旧使用提交时间。
    fs.write_at(&Ctx::new(T0 + 20 * SEC, 0), ino, 5, b" world").unwrap();
    assert_eq!(fs.stat(ino, None).unwrap().attr.mtime, T0 + 20 * SEC);
}

/// 回收历史时，只出现在已遗忘历史里的操作者丢掉命令行等大字段，仍被引用的保持完整。
#[test]
fn gc_trims_actors_that_only_appear_in_forgotten_history() {
    let mut h = Harness::new(Fs::in_memory(small_chunk_opts(), T0), 11);
    let long_cmd = "oneshot --with-a-very-long-command-line ".repeat(8);
    let oneshot = h.fs.register_actor(4242, 0, "oneshot", "/usr/bin/oneshot", &long_cmd, None, None, None).unwrap();
    let keeper = h.fs.register_actor(4243, 0, "keeper", "/usr/bin/keeper", "keeper --stays", None, None, None).unwrap();
    h.create("/scratch").unwrap();
    h.actor = oneshot;
    h.write_file("/scratch", b"written by the one-shot process").unwrap();
    h.actor = keeper;
    h.write_file("/scratch", b"overwritten by the keeper").unwrap();
    h.create("/kept").unwrap();
    for _ in 0..30 {
        h.step(None);
    }
    let horizon = h.fs.head();
    h.fs.gc(horizon, false).unwrap();
    let st = h.fs.state();
    let (a, b) = (st.actor(oneshot).unwrap(), st.actor(keeper).unwrap());
    assert_eq!((a.comm.as_str(), a.pid), ("oneshot", 4242), "identity is kept");
    assert!(a.cmdline.is_empty() && a.exe.is_empty(), "bulky fields of a forgotten actor are dropped");
    assert_eq!(b.cmdline, "keeper --stays", "an actor that still owns a live version stays intact");
    h.check_fsck("after gc");
}

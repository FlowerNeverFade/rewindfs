//! 按操作者撤销：只撤销指定进程（树）做过的事，别人同期的改动原样保留。

mod common;
use common::*;
use rewind_core::fs::Fs;
use rewind_core::types::*;

fn actor(fs: &mut Fs, comm: &str, parent: Option<ActorId>, root: Option<ActorId>) -> ActorId {
    let pid = 1000 + fs.state().actors.len() as u32;
    fs.register_actor(pid, 0, comm, "", comm, parent, root, None).unwrap()
}

/// 两个操作者各自在自己的目录里随机折腾（交错进行）。撤销其中一个之后：
/// 它的目录回到开始时的样子，另一个目录丝毫不变，没有任何冲突。
#[test]
fn undo_reverts_one_actor_and_keeps_the_other() {
    for seed in 101..=116u64 {
        let mut h = Harness::new(Fs::in_memory(small_chunk_opts(), T0), seed);
        let setup = actor(&mut h.fs, "setup", None, None);
        let a = actor(&mut h.fs, "agent", None, None);
        let b = actor(&mut h.fs, "human", None, None);
        let undoer = actor(&mut h.fs, "rewind", None, None);

        h.actor = setup;
        h.mkdir("/a").unwrap();
        h.mkdir("/b").unwrap();
        for _ in 0..40 {
            h.step(Some("/a"));
            h.step(Some("/b"));
        }
        let seq0 = h.fs.head();
        let a_then: Tree = h.model.iter().filter(|(p, _)| is_under(p, "/a")).map(|(p, n)| (p.clone(), n.clone())).collect();

        for _ in 0..120 {
            if h.rng.chance(50) {
                h.actor = a;
                h.step(Some("/a"));
            } else {
                h.actor = b;
                h.step(Some("/b"));
            }
        }
        let before_undo = h.model.clone();
        let head = h.fs.head();
        let what = format!("seed {seed}");

        h.actor = undoer;
        let ctx = h.ctx();
        let dry = h.fs.undo(&ctx, a, true, None, None, true).unwrap();
        assert_eq!(h.fs.head(), head, "{what}: dry run must not change anything");
        let res = h.fs.undo(&ctx, a, true, None, None, false).unwrap();
        assert!(res.conflicts.is_empty(), "{what}: disjoint work must not conflict: {:?}", res.conflicts);
        assert_eq!(dry.changes.len(), res.changes.len(), "{what}: dry run must predict the real run");

        let mut want: Tree = before_undo.iter().filter(|(p, _)| !is_under(p, "/a")).map(|(p, n)| (p.clone(), n.clone())).collect();
        want.extend(a_then.clone());
        h.model = want;
        h.snap();
        h.check_now(&format!("{what}: after undo"));
        h.check_fsck(&what);
        assert!(h.fs.head() <= head + 1, "{what}: an undo is at most one transaction");

        // 撤销不破坏历史：撤销之前的任何时刻照样看得到。
        for seq in [seq0, (seq0 + head) / 2, head] {
            assert_tree_eq(&dump(&h.fs, Some(seq)), &h.history[seq as usize], &format!("{what}: view at @{seq} after undo"));
        }
        // 撤销本身也是一个普通事务，所以可以“撤销这次撤销”。
        let ctx = h.ctx();
        h.fs.restore(&ctx, "/", head, false).unwrap();
        h.model = before_undo;
        h.snap();
        h.check_now(&format!("{what}: undo of the undo"));
    }
}

struct World {
    h: Harness,
    agent: ActorId,
    human: ActorId,
    me: ActorId,
}

fn world() -> World {
    let mut h = Harness::new(Fs::in_memory(small_chunk_opts(), T0), 1);
    let setup = actor(&mut h.fs, "setup", None, None);
    let agent = actor(&mut h.fs, "agent", None, None);
    let human = actor(&mut h.fs, "vim", None, None);
    let me = actor(&mut h.fs, "rewind", None, None);
    h.actor = setup;
    h.mkdir("/p").unwrap();
    h.mkdir("/p/src").unwrap();
    for (path, text) in [("/p/x.txt", "original x\n"), ("/p/z.txt", "original z\n"), ("/p/src/main.rs", "fn main() {}\n"), ("/p/src/lib.rs", "pub fn f() {}\n")]
    {
        h.create(path).unwrap();
        h.write_file(path, text.as_bytes()).unwrap();
    }
    World { h, agent, human, me }
}

impl World {
    fn undo(&mut self, tree: bool, since: Option<Seq>) -> rewind_core::timetravel::UndoResult {
        self.h.actor = self.me;
        let ctx = self.h.ctx();
        let (agent, me) = (self.agent, self.me);
        let _ = me;
        self.h.fs.undo(&ctx, agent, tree, since, None, false).unwrap()
    }
    fn text(&self, path: &str) -> String {
        String::from_utf8(self.h.fs.read_all(self.h.ino(path), None).unwrap()).unwrap()
    }
    fn exists(&self, path: &str) -> bool {
        self.h.fs.state().resolve(path, None).is_ok()
    }
}

#[test]
fn later_edit_by_someone_else_is_a_conflict_not_an_overwrite() {
    let mut w = world();
    w.h.actor = w.agent;
    w.h.write_file("/p/x.txt", b"agent was here\n").unwrap();
    w.h.actor = w.human;
    w.h.write_file("/p/x.txt", b"human fixed it by hand\n").unwrap();
    let res = w.undo(true, None);
    assert_eq!(res.conflicts.len(), 1, "{:?}", res.conflicts);
    assert_eq!(res.conflicts[0].0, "/p/x.txt");
    assert_eq!(w.text("/p/x.txt"), "human fixed it by hand\n", "the human's later edit must survive");
}

#[test]
fn earlier_edit_by_someone_else_is_what_we_go_back_to() {
    let mut w = world();
    w.h.actor = w.human;
    w.h.write_file("/p/x.txt", b"human edit\n").unwrap();
    w.h.actor = w.agent;
    w.h.write_file("/p/x.txt", b"agent edit 1\n").unwrap();
    w.h.write_file("/p/x.txt", b"agent edit 2\n").unwrap();
    let res = w.undo(true, None);
    assert!(res.conflicts.is_empty());
    assert_eq!(w.text("/p/x.txt"), "human edit\n");
}

#[test]
fn deleted_tree_comes_back_with_its_history() {
    let mut w = world();
    let main_ino = w.h.ino("/p/src/main.rs");
    w.h.actor = w.agent;
    w.h.write_file("/p/src/main.rs", b"fn main() { panic!() }\n").unwrap();
    w.h.rm_rf("/p/src").unwrap();
    w.h.actor = w.human;
    w.h.write_file("/p/z.txt", b"meanwhile, the human edits z\n").unwrap();
    assert!(!w.exists("/p/src"));
    let res = w.undo(true, None);
    assert!(res.conflicts.is_empty(), "{:?}", res.conflicts);
    assert_eq!(w.text("/p/src/main.rs"), "fn main() {}\n");
    assert_eq!(w.text("/p/src/lib.rs"), "pub fn f() {}\n");
    assert_eq!(w.text("/p/z.txt"), "meanwhile, the human edits z\n", "the human's concurrent edit must survive");
    // 回来的是原来那个 inode，而不是一份拷贝。
    assert_eq!(w.h.ino("/p/src/main.rs"), main_ino);
    w.h.check_fsck("after undo");
}

#[test]
fn created_files_are_removed_unless_someone_else_touched_them() {
    let mut w = world();
    w.h.actor = w.agent;
    w.h.mkdir("/p/generated").unwrap();
    w.h.create("/p/generated/a.txt").unwrap();
    w.h.write_file("/p/generated/a.txt", b"generated a\n").unwrap();
    w.h.create("/p/generated/b.txt").unwrap();
    w.h.write_file("/p/generated/b.txt", b"generated b\n").unwrap();
    w.h.create("/p/scratch.tmp").unwrap();
    w.h.actor = w.human;
    w.h.write_at("/p/generated/b.txt", 12, b"human appended this\n").unwrap();
    let res = w.undo(true, None);
    assert!(!w.exists("/p/scratch.tmp"), "untouched creations go away");
    assert!(!w.exists("/p/generated/a.txt"));
    assert!(w.exists("/p/generated/b.txt"), "a file the human edited must be kept");
    assert!(w.exists("/p/generated"), "…and so must the directory holding it");
    assert_eq!(w.text("/p/generated/b.txt"), "generated b\nhuman appended this\n");
    assert_eq!(res.conflicts.len(), 2, "{:?}", res.conflicts);
    w.h.check_fsck("after undo");
}

#[test]
fn renames_are_put_back() {
    let mut w = world();
    w.h.actor = w.agent;
    w.h.rename("/p/x.txt", "/p/renamed.txt").unwrap();
    w.h.rename("/p/src", "/p/source").unwrap();
    w.h.write_file("/p/source/lib.rs", b"// rewritten\n").unwrap();
    let res = w.undo(true, None);
    assert!(res.conflicts.is_empty(), "{:?}", res.conflicts);
    assert!(w.exists("/p/x.txt") && !w.exists("/p/renamed.txt"));
    assert!(w.exists("/p/src/main.rs") && !w.exists("/p/source"));
    assert_eq!(w.text("/p/src/lib.rs"), "pub fn f() {}\n");
    assert_eq!(res.changes.iter().filter(|c| c.change.as_str() == "renamed").count(), 2);
    w.h.check_fsck("after undo");
}

#[test]
fn a_moved_file_is_never_lost_when_its_old_name_was_reused() {
    let mut w = world();
    w.h.actor = w.agent;
    w.h.rename("/p/x.txt", "/p/moved.txt").unwrap();
    w.h.actor = w.human;
    w.h.create("/p/x.txt").unwrap();
    w.h.write_file("/p/x.txt", b"a brand new x by the human\n").unwrap();
    let res = w.undo(true, None);
    assert_eq!(w.text("/p/x.txt"), "a brand new x by the human\n");
    assert!(w.exists("/p/moved.txt"), "the moved file must stay reachable somewhere");
    assert_eq!(w.text("/p/moved.txt"), "original x\n");
    assert!(!res.conflicts.is_empty());
    w.h.check_fsck("after undo");
}

#[test]
fn tree_flag_and_since_limit_what_is_undone() {
    let mut w = world();
    let child = actor(&mut w.h.fs, "agent-worker", Some(w.agent), Some(w.agent));
    w.h.actor = w.agent;
    w.h.write_file("/p/x.txt", b"by the agent\n").unwrap();
    let mid = w.h.fs.head();
    w.h.actor = child;
    w.h.write_file("/p/z.txt", b"by the agent's child\n").unwrap();

    // 只撤销 mid 之后的：只有子进程那次写入在范围内。
    let res = w.undo(true, Some(mid));
    assert_eq!(res.undone_ops, 1);
    assert_eq!(w.text("/p/z.txt"), "original z\n");
    assert_eq!(w.text("/p/x.txt"), "by the agent\n");

    // 子进程再改一次；不带 tree 时只撤销 agent 本人的。
    w.h.actor = child;
    w.h.write_file("/p/z.txt", b"child again\n").unwrap();
    let res = w.undo(false, None);
    assert_eq!(res.undone_ops, 1);
    assert_eq!(w.text("/p/x.txt"), "original x\n");
    assert_eq!(w.text("/p/z.txt"), "child again\n");

    // 带上 tree：连同子进程。
    let res = w.undo(true, None);
    assert!(res.undone_ops >= 2);
    assert_eq!(w.text("/p/z.txt"), "original z\n");
}

#[test]
fn undo_of_nothing_is_a_no_op() {
    let mut w = world();
    let head = w.h.fs.head();
    let res = w.undo(true, None);
    assert_eq!((res.undone_ops, res.seq), (0, None));
    assert_eq!(w.h.fs.head(), head);
}

// ───────────── 交错修改：能撤多少撤多少，撤不了的如实报告（评测报告 #2） ─────────────

#[test]
fn interleaved_edits_undo_the_tail_and_report_the_rest() {
    let mut w = world();
    // A 整体改写 → B 追加 → A 再追加。
    w.h.actor = w.agent;
    w.h.write_file("/p/x.txt", &[b'A'; 100]).unwrap();
    w.h.actor = w.human;
    w.h.write_at("/p/x.txt", 100, &[b'B'; 10]).unwrap();
    w.h.actor = w.agent;
    w.h.write_at("/p/x.txt", 110, &[b'a'; 7]).unwrap();
    let res = w.undo(true, None);
    // 能撤销的只有最后那 7 个字节：再往前退就会毁掉 B 的追加。
    let mut want = vec![b'A'; 100];
    want.extend([b'B'; 10]);
    assert_eq!(w.text("/p/x.txt").as_bytes(), &want[..]);
    assert_eq!(res.conflicts.len(), 1, "{:?}", res.conflicts);
    assert_eq!(res.conflicts[0].0, "/p/x.txt");
    assert!(res.conflicts[0].1.contains("盖在下面"), "{:?}", res.conflicts);
    assert_eq!((res.undone_ops, res.skipped_ops), (1, 1), "one write undone, the other honestly reported as kept");
    w.h.check_fsck("after undo");
}

#[test]
fn counts_tell_undone_from_kept() {
    let mut w = world();
    w.h.actor = w.agent;
    w.h.write_file("/p/x.txt", b"agent x\n").unwrap(); // 之后会被别人盖住
    w.h.write_file("/p/z.txt", b"agent z\n").unwrap(); // 可以撤销
    w.h.actor = w.human;
    w.h.write_file("/p/x.txt", b"human x\n").unwrap();
    let res = w.undo(true, None);
    assert_eq!((res.undone_ops, res.skipped_ops), (1, 1));
    assert_eq!(w.text("/p/z.txt"), "original z\n");
    assert_eq!(w.text("/p/x.txt"), "human x\n");
    assert_eq!(res.conflicts.len(), 1, "{:?}", res.conflicts);
}

#[test]
fn putting_the_original_back_by_hand_leaves_nothing_to_report() {
    let mut w = world();
    w.h.actor = w.agent;
    w.h.write_file("/p/x.txt", b"agent was here\n").unwrap();
    w.h.actor = w.human;
    w.h.write_file("/p/x.txt", b"original x\n").unwrap();
    let res = w.undo(true, None);
    assert!(res.conflicts.is_empty(), "{:?}", res.conflicts);
    assert_eq!((res.undone_ops, res.skipped_ops, res.seq), (1, 0, None));
}

#[test]
fn a_file_we_created_keeps_the_work_others_put_into_it() {
    let mut w = world();
    w.h.actor = w.agent;
    w.h.create("/p/notes.md").unwrap();
    w.h.write_file("/p/notes.md", b"agent draft\n").unwrap();
    w.h.actor = w.human;
    w.h.write_at("/p/notes.md", 12, b"human paragraph\n").unwrap();
    w.h.actor = w.agent;
    w.h.write_at("/p/notes.md", 28, b"agent junk\n").unwrap();
    let res = w.undo(true, None);
    // 文件留下（里面有别人的工作），但该操作者最后那次改动撤销了：回到别人留下的最后状态。
    assert_eq!(w.text("/p/notes.md"), "agent draft\nhuman paragraph\n");
    assert_eq!(res.conflicts.len(), 1, "{:?}", res.conflicts);
    assert!(res.conflicts[0].1.contains("由该操作者创建"), "{:?}", res.conflicts);
    // 创建 + 初稿留下了；最后一次追加撤销了。
    assert_eq!((res.undone_ops, res.skipped_ops), (1, 2));
    w.h.check_fsck("after undo");
}

#[test]
fn a_file_we_created_that_someone_else_renamed_is_kept_and_reported() {
    let mut w = world();
    w.h.actor = w.agent;
    w.h.create("/p/out.log").unwrap();
    w.h.write_file("/p/out.log", b"produced by the agent\n").unwrap();
    w.h.actor = w.human;
    w.h.rename("/p/out.log", "/p/keep-this.log").unwrap();
    let res = w.undo(true, None);
    assert!(w.exists("/p/keep-this.log") && !w.exists("/p/out.log"));
    assert_eq!(res.conflicts.len(), 1, "{:?}", res.conflicts);
    assert_eq!(res.conflicts[0].0, "/p/keep-this.log");
    assert_eq!((res.undone_ops, res.skipped_ops, res.seq), (0, 2, None));
}

#[test]
fn a_lock_file_someone_else_cleaned_up_is_not_noise() {
    let mut w = world();
    w.h.actor = w.agent;
    w.h.create("/p/.lock").unwrap();
    w.h.actor = w.human;
    w.h.unlink("/p/.lock").unwrap();
    let res = w.undo(true, None);
    assert!(res.conflicts.is_empty(), "{:?}", res.conflicts);
    assert_eq!((res.undone_ops, res.skipped_ops), (1, 0));
}

#[test]
fn a_name_reused_in_between_gets_the_other_actors_file_back() {
    let mut w = world();
    w.h.actor = w.agent;
    w.h.unlink("/p/x.txt").unwrap(); // ① 删掉原来的 x
    w.h.actor = w.human;
    w.h.create("/p/x.txt").unwrap(); // ② 人新建了一个 x
    w.h.write_file("/p/x.txt", b"the human's new x\n").unwrap();
    w.h.actor = w.agent;
    w.h.unlink("/p/x.txt").unwrap(); // ③ 又被删掉
    let res = w.undo(true, None);
    // ③ 可以撤销：人的文件回来了。① 撤销不了：原来那个 x 的位置已经被人的文件占了。
    assert_eq!(w.text("/p/x.txt"), "the human's new x\n");
    assert_eq!(res.conflicts.len(), 1, "{:?}", res.conflicts);
    assert!(res.conflicts[0].1.contains("盖在下面"), "{:?}", res.conflicts);
    assert_eq!((res.undone_ops, res.skipped_ops), (1, 1));
    w.h.check_fsck("after undo");
}

/// 两个操作者在**同一个**目录里随机折腾。撤销其中一个之后，不变式是：
/// 每个文件要么保持撤销前的样子，要么回到历史上真实出现过的某个状态；统计数字自洽；fsck 通过；
/// 并且再把整棵树 restore 回撤销之前，一切原样回来。
#[test]
fn overlapping_work_never_invents_a_state_and_the_numbers_add_up() {
    for seed in 301..=324u64 {
        let mut h = Harness::new(Fs::in_memory(small_chunk_opts(), T0), seed);
        let setup = actor(&mut h.fs, "setup", None, None);
        let a = actor(&mut h.fs, "agent", None, None);
        let b = actor(&mut h.fs, "human", None, None);
        let undoer = actor(&mut h.fs, "rewind", None, None);
        h.actor = setup;
        h.mkdir("/w").unwrap();
        for _ in 0..30 {
            h.step(Some("/w"));
        }
        let mut ours = 0u64;
        for _ in 0..80 {
            h.actor = if h.rng.chance(50) { a } else { b };
            let before = h.fs.head();
            h.step(Some("/w"));
            if h.actor == a {
                ours += h.fs.head() - before;
            }
        }
        let before_undo = h.model.clone();
        let head = h.fs.head();
        let what = format!("seed {seed}");

        h.actor = undoer;
        let ctx = h.ctx();
        let res = h.fs.undo(&ctx, a, true, None, None, false).unwrap();
        assert_eq!(res.undone_ops + res.skipped_ops, ours, "{what}: every operation is either undone or reported as kept");
        assert_eq!(res.skipped_ops == 0, res.conflicts.is_empty(), "{what}: kept operations and conflicts go together: {:?}", res.conflicts);
        h.check_fsck(&what);

        // 撤销后的每个文件：内容要么和撤销前一样，要么等于它（同一路径）在历史上某个时刻的内容。
        let after = dump(&h.fs, None);
        for (path, node) in &after {
            if before_undo.get(path) == Some(node) {
                continue;
            }
            let seen = h.history.iter().any(|t| t.values().any(|n| n == node));
            assert!(seen, "{what}: {path} is in a state that never existed: {node:?}");
        }
        // 撤销本身可以撤销。
        let ctx = h.ctx();
        h.fs.restore(&ctx, "/", head, false).unwrap();
        h.model = before_undo;
        h.snap();
        h.check_now(&format!("{what}: undo of the undo"));
    }
}

#[test]
fn a_file_someone_else_moved_on_is_left_where_they_put_it() {
    let mut w = world();
    let ino = w.h.ino("/p/x.txt");
    w.h.actor = w.agent;
    w.h.rename("/p/x.txt", "/p/y.txt").unwrap();
    w.h.actor = w.human;
    w.h.rename("/p/y.txt", "/p/z.txt").unwrap();
    let res = w.undo(true, None);
    // 把它挂回 /p/x.txt 会让同一个文件同时出现在两处（多一个硬链接）：留在人放的地方，并说明原因。
    assert!(!w.exists("/p/x.txt") && !w.exists("/p/y.txt") && w.exists("/p/z.txt"));
    assert_eq!(w.h.fs.stat(ino, None).unwrap().nlink, 1);
    assert_eq!(res.conflicts.len(), 1, "{:?}", res.conflicts);
    assert_eq!(res.conflicts[0].0, "/p/x.txt");
    assert!(res.conflicts[0].1.contains("/p/z.txt"), "{:?}", res.conflicts);
    assert_eq!((res.undone_ops, res.skipped_ops, res.seq), (0, 1, None));
}

#[test]
fn a_removed_hard_link_does_come_back() {
    let mut w = world();
    let ino = w.h.ino("/p/x.txt");
    // 原本就有两个名字的文件，其中一个被删掉：撤销要把它挂回来（这不是“多出一个名字”）。
    w.h.actor = w.human;
    let ctx = w.h.ctx();
    let dir = w.h.ino("/p");
    w.h.fs.link(&ctx, ino, dir, b"x-alias.txt").unwrap();
    w.h.model.insert("/p/x-alias.txt".into(), Node::File(b"original x\n".to_vec()));
    w.h.snap();
    w.h.actor = w.agent;
    w.h.unlink("/p/x.txt").unwrap();
    let res = w.undo(true, None);
    assert!(res.conflicts.is_empty(), "{:?}", res.conflicts);
    assert!(w.exists("/p/x.txt") && w.exists("/p/x-alias.txt"));
    assert_eq!(w.h.fs.stat(ino, None).unwrap().nlink, 2);
    assert_eq!((res.undone_ops, res.skipped_ops), (1, 0));
    w.h.check_fsck("after undo");
}

// ───────────── 别人“什么都没改变”的操作 ─────────────

fn chmod(w: &mut World, path: &str, mode: u32) {
    let ino = w.h.ino(path);
    let ctx = w.h.ctx();
    w.h.fs.setattr(&ctx, ino, rewind_core::fs::SetAttr { mode: Some(mode), ..Default::default() }).unwrap();
    w.h.snap();
}

fn mode_of(w: &World, path: &str) -> u32 {
    w.h.fs.stat(w.h.ino(path), None).unwrap().attr.mode & 0o777
}

/// 人明确地执行了 `chmod 600`，只是恰好 Agent 先一步把它改成了 600，所以这次 chmod “什么都没改变”。
/// 撤销 Agent 时不能越过它：否则权限回到 644，等于替人反悔（评测的重叠撤销测试发现的情形）。
#[test]
fn an_explicit_chmod_by_someone_else_counts_even_when_it_changes_nothing() {
    let mut w = world();
    w.h.actor = w.agent;
    chmod(&mut w, "/p/x.txt", 0o600);
    w.h.actor = w.human;
    chmod(&mut w, "/p/x.txt", 0o600);
    let res = w.undo(true, None);
    assert_eq!(mode_of(&w, "/p/x.txt"), 0o600, "the human asked for 600 and must keep it");
    assert_eq!(res.conflicts.len(), 1, "{:?}", res.conflicts);
    assert_eq!((res.undone_ops, res.skipped_ops, res.seq), (0, 1, None));

    // 夹在中间时同理：Agent 追加 → Agent chmod 600 → 人 chmod 600 → Agent 再改写。只撤销最后那次改写。
    let mut w = world();
    w.h.actor = w.agent;
    w.h.write_at("/p/z.txt", 11, b"agent line\n").unwrap();
    chmod(&mut w, "/p/z.txt", 0o600);
    w.h.actor = w.human;
    chmod(&mut w, "/p/z.txt", 0o600);
    w.h.actor = w.agent;
    w.h.write_file("/p/z.txt", b"agent rewrote everything\n").unwrap();
    let res = w.undo(true, None);
    assert_eq!(w.text("/p/z.txt"), "original z\nagent line\n", "back to what the human last saw and approved");
    assert_eq!(mode_of(&w, "/p/z.txt"), 0o600);
    assert_eq!(res.conflicts.len(), 1, "{:?}", res.conflicts);
    assert_eq!((res.undone_ops, res.skipped_ops), (1, 2));
}

/// 只改时间戳的操作（touch）不是对内容或权限的表态：它不挡撤销。
#[test]
fn a_touch_by_someone_else_does_not_block_the_undo() {
    let mut w = world();
    w.h.actor = w.agent;
    w.h.write_file("/p/x.txt", b"agent edit 1\n").unwrap();
    w.h.actor = w.human;
    let ino = w.h.ino("/p/x.txt");
    let ctx = w.h.ctx();
    w.h.fs.setattr(&ctx, ino, rewind_core::fs::SetAttr { mtime: Some(ctx.now), ..Default::default() }).unwrap();
    w.h.snap();
    w.h.actor = w.agent;
    w.h.write_file("/p/x.txt", b"agent edit 2\n").unwrap();
    let res = w.undo(true, None);
    assert_eq!(w.text("/p/x.txt"), "original x\n");
    assert!(res.conflicts.is_empty(), "{:?}", res.conflicts);
    assert_eq!((res.undone_ops, res.skipped_ops), (2, 0));
}

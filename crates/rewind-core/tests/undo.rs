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

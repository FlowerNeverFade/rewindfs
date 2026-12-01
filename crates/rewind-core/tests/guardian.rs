//! Guardian 端到端：真实内核上的进程树、按范围累计、熔断、回滚与放行。
//!
//! 单元测试（`src/guardian.rs`）验证的是评分规则本身；这里验证的是它和内核其余部分接在一起之后的行为：
//! 写入真的被拒绝、回滚真的把每个字节找回来、熔断的范围不多也不少。

mod common;
use common::*;
use rewind_core::fs::Fs;
use rewind_core::guardian::{AlertKind, AlertState, GuardMode};
use rewind_core::types::*;

const N: usize = 12;

struct World {
    fs: Fs,
    now: i64,
    originals: Vec<Vec<u8>>,
}

/// 约 4 KiB 的普通文本。
fn text(i: usize) -> Vec<u8> {
    let mut s = String::new();
    let mut k = 0;
    while s.len() < 4000 {
        s.push_str(&format!("report {i}, line {k}: the quick brown fox jumps over the lazy dog\n"));
        k += 1;
    }
    s.into_bytes()
}

/// 与旧内容毫无关系的高熵数据。
fn noise(seed: u64, len: usize) -> Vec<u8> {
    let mut r = Rng::new(seed);
    (0..len).map(|_| (r.next() >> 24) as u8).collect()
}

fn report(i: usize) -> String {
    format!("/docs/report-{i}.txt")
}

impl World {
    fn new(mode: GuardMode) -> World {
        let mut opts = small_chunk_opts();
        opts.guard_mode = mode;
        let mut w = World { fs: Fs::in_memory(opts, T0), now: T0, originals: Vec::new() };
        let setup = w.actor("setup", None, None);
        let ctx = w.ctx(setup);
        w.fs.create(&ctx, ROOT_INO, b"docs", Kind::Dir, 0o755, 0, None).unwrap();
        for i in 0..N {
            let data = text(i);
            w.put(setup, &report(i), &data).unwrap();
            w.originals.push(data);
        }
        w.now += 60 * SEC; // 准备阶段彻底滑出检测窗口
        w
    }

    fn ctx(&mut self, actor: ActorId) -> Ctx {
        self.now += 100 * MS;
        Ctx::new(self.now, actor).with_ids(1000, 1000)
    }

    fn actor(&mut self, comm: &str, parent: Option<ActorId>, root: Option<ActorId>) -> ActorId {
        let pid = 1000 + self.fs.state().actors.len() as u32;
        self.fs.register_actor(pid, 0, comm, "", comm, parent, root, None).unwrap()
    }

    /// 创建（如果还没有）并整体写入一个文件。
    fn put(&mut self, actor: ActorId, path: &str, data: &[u8]) -> Result<()> {
        let ctx = self.ctx(actor);
        let ino = match self.fs.state().resolve(path, None) {
            Ok(ino) => ino,
            Err(_) => {
                let dir = self.fs.state().resolve(parent_of(path), None)?;
                self.fs.create(&ctx, dir, name_of(path).as_bytes(), Kind::File, 0o644, 0, None)?
            }
        };
        self.fs.write_file(&ctx, ino, data).map(|_| ())
    }

    /// 把第 i 份报告整体改写成高熵数据。
    fn overwrite(&mut self, actor: ActorId, i: usize) -> Result<()> {
        self.put(actor, &report(i), &noise(7000 + i as u64, 4000))
    }

    /// 还保持原样的报告数。
    fn intact(&self) -> usize {
        (0..N).filter(|&i| self.fs.read_all(self.fs.state().resolve(&report(i), None).unwrap(), None).unwrap() == self.originals[i]).count()
    }
}

/// `for f in docs/*; do tool "$f"; done` —— 每个文件由一个新进程处理。任何一个作业都只碰了一个文件，
/// 但它们都是同一个 shell 启动的：证据在 shell 那一层汇合。
#[test]
fn a_loop_of_single_file_jobs_is_stopped_at_the_enclosing_shell() {
    let mut w = World::new(GuardMode::Freeze);
    let shell = w.actor("bash", None, None);
    let bystander = w.actor("vim", None, None);
    let mut done = 0;
    for i in 0..N {
        let job = w.actor("tool", Some(shell), None); // 在交互式 shell 里敲出的命令：自成一个作业
        match w.overwrite(job, i) {
            Ok(()) => done += 1,
            Err(e) => {
                assert_eq!(e.errno, Errno::EROFS);
                break;
            }
        }
    }
    assert_eq!(done, 5, "the fifth file trips the breaker; the sixth job is refused");
    assert_eq!(w.intact(), N - 5);
    let alert = w.fs.guard.alerts().iter().find(|a| a.kind == AlertKind::Ransomware).cloned().expect("an alert");
    assert_eq!((alert.actor, alert.files, alert.state), (shell, 5, AlertState::Active));

    // 这个 shell 以及它今后启动的任何命令都不能再写；别的进程树不受影响。
    let later = w.actor("tool", Some(shell), None);
    assert!(w.fs.is_frozen(later) && w.fs.is_frozen(shell) && !w.fs.is_frozen(bystander));
    w.put(bystander, "/docs/notes.txt", b"unrelated work goes on\n").unwrap();

    // 一条命令回滚：五个文件原样回来，旁观者的文件还在。
    let me = w.actor("rewind", None, None);
    let ctx = w.ctx(me);
    let res = w.fs.guardian_rollback(&ctx, alert.id).unwrap();
    assert!(res.conflicts.is_empty(), "{:?}", res.conflicts);
    assert_eq!(w.intact(), N);
    assert!(w.fs.state().resolve("/docs/notes.txt", None).is_ok());

    // 回滚之后仍然处于熔断状态，直到被显式放行。
    assert!(w.overwrite(later, 0).is_err());
    w.fs.guardian_release(Some(alert.id), None).unwrap();
    w.overwrite(later, 0).unwrap();
}

/// 一个脚本自己（连同它的子进程）改写了一批文件：熔断的只是这个脚本，同一个 shell 里的其它命令照常工作。
#[test]
fn a_job_that_trips_is_frozen_alone() {
    let mut w = World::new(GuardMode::Freeze);
    let shell = w.actor("bash", None, None);
    let script = w.actor("script.sh", Some(shell), None);
    let mut workers = Vec::new();
    for i in 0..N {
        let worker = w.actor("worker", Some(script), Some(script)); // 脚本派生的子进程：并入脚本这个作业
        if w.overwrite(worker, i).is_err() {
            break;
        }
        workers.push(worker);
    }
    assert_eq!(workers.len(), 5);
    assert_eq!(w.fs.guard.alerts().len(), 1);
    assert_eq!(w.fs.guard.alerts()[0].actor, script);
    assert!(w.fs.is_frozen(script) && w.fs.is_frozen(workers[0]) && !w.fs.is_frozen(shell));

    // 同一个 shell 里的另一条命令照常工作；它再做两次可疑写入，也不会把 shell 连带判进去 ——
    // 脚本那批证据已经记在脚本的告警上，从外层拿掉了。
    let other = w.actor("make", Some(shell), None);
    w.put(other, "/docs/build.log", b"another command in the same shell still works\n").unwrap();
    w.overwrite(other, 10).unwrap();
    w.overwrite(other, 11).unwrap();
    assert!(!w.fs.is_frozen(shell) && !w.fs.is_frozen(other));
    assert_eq!(w.fs.guard.alerts().len(), 1);

    // 按操作者放行：放行的是把它冻住的那一层。
    w.fs.guardian_release(None, Some(workers[0])).unwrap();
    assert!(!w.fs.is_frozen(script));
    w.overwrite(workers[0], 0).unwrap();
}

/// 被别的程序以独立会话启动的子任务各自是一个作业，但仍然挂在启动它的程序下面：
/// 证据在那个程序所在的作业上汇合，熔断的是它，而不是更外层的 shell。
#[test]
fn detached_children_are_caught_at_the_program_that_spawned_them() {
    let mut w = World::new(GuardMode::Freeze);
    let shell = w.actor("bash", None, None);
    let agent = w.actor("agent", Some(shell), None);
    let helper = w.actor("agent-helper", Some(agent), Some(agent));
    let mut done = 0;
    for i in 0..N {
        let cmd = w.actor("sh", Some(helper), None); // setsid：新会话的首进程，自成一个作业
        if w.overwrite(cmd, i).is_err() {
            break;
        }
        done += 1;
    }
    assert_eq!(done, 5);
    assert_eq!(w.fs.guard.alerts()[0].actor, agent);
    assert!(w.fs.is_frozen(helper) && !w.fs.is_frozen(shell));
    // 回滚撤销的是这个程序的整棵进程树，独立会话里的那些命令也在其中。
    let me = w.actor("rewind", None, None);
    let ctx = w.ctx(me);
    let id = w.fs.guard.alerts()[0].id;
    w.fs.guardian_rollback(&ctx, id).unwrap();
    assert_eq!(w.intact(), N);
}

/// 自动回滚模式：越过阈值的那次写入返回时，这一批改动已经被撤销。
#[test]
fn rollback_mode_undoes_the_whole_enclosing_scope() {
    let mut w = World::new(GuardMode::Rollback);
    let shell = w.actor("bash", None, None);
    let mut done = 0;
    for i in 0..N {
        let job = w.actor("tool", Some(shell), None);
        if w.overwrite(job, i).is_err() {
            break;
        }
        done += 1;
    }
    assert_eq!(done, 5);
    assert_eq!(w.intact(), N, "every file is back without anyone asking");
    let alert = w.fs.guard.alerts().last().cloned().unwrap();
    assert_eq!((alert.actor, alert.state), (shell, AlertState::RolledBack));
}

/// 正常使用不受影响：同一个 shell 里一条接一条地运行普通命令（编辑、生成、压缩成合法的容器格式），
/// 无论多少条都不会在外层累计出告警。
#[test]
fn ordinary_commands_never_add_up_at_the_shell() {
    let mut w = World::new(GuardMode::Freeze);
    let shell = w.actor("bash", None, None);
    for round in 0..40usize {
        let job = w.actor("editor", Some(shell), None);
        let i = round % N;
        // 普通编辑：在原文后面追加一行。
        let mut data = w.originals[i].clone();
        data.extend(format!("edit #{round}\n").bytes());
        w.put(job, &report(i), &data).unwrap();
        // 生成一个新的高熵文件（下载、密钥、压缩包分片……）：新文件不是“改写已有文件”。
        w.put(job, &format!("/docs/blob-{round}.bin"), &noise(round as u64, 3000)).unwrap();
        // 把一份文本原地换成 gzip：高熵，但头部是合法的容器。
        let mut gz = vec![0x1f, 0x8b, 0x08, 0x00, 0, 0, 0, 0, 0x00, 0x03];
        gz.extend(noise(900 + round as u64, 3000));
        w.put(job, &format!("/docs/archive-{}.txt", round % 6), &gz).unwrap();
    }
    assert!(w.fs.guard.alerts().is_empty(), "{:?}", w.fs.guard.alerts());
    assert!(!w.fs.is_frozen(shell));
}

/// 补救措施不受熔断限制：被熔断的 shell 自己发起的回滚、恢复、打标签都照常执行（它们只能经由控制接口发起），
/// 而它的普通写入仍然被拒绝。
#[test]
fn the_remedy_is_never_blocked_by_the_breaker() {
    let mut w = World::new(GuardMode::Freeze);
    let shell = w.actor("bash", None, None);
    for i in 0..N {
        let job = w.actor("tool", Some(shell), None);
        if w.overwrite(job, i).is_err() {
            break;
        }
    }
    assert!(w.fs.is_frozen(shell));
    let id = w.fs.guard.alerts()[0].id;
    // 以被熔断的 shell 的身份：
    let ctx = w.ctx(shell);
    w.fs.tag(&ctx, "after-incident").unwrap();
    let ctx = w.ctx(shell);
    let res = w.fs.guardian_rollback(&ctx, id).unwrap();
    assert!(res.conflicts.is_empty(), "{:?}", res.conflicts);
    assert_eq!(w.intact(), N);
    let ctx = w.ctx(shell);
    w.fs.restore(&ctx, "/docs", w.fs.head(), false).unwrap();
    // 普通写入仍然不行，直到放行。
    assert_eq!(w.put(shell, "/docs/new.txt", b"x").unwrap_err().errno, Errno::EROFS);
    w.fs.guardian_release(Some(id), None).unwrap();
    w.put(shell, "/docs/new.txt", b"x").unwrap();
}

/// 告警落在 shell 上时，回滚只撤销做了那些事的命令；同一个 shell 里别的命令（哪怕就在几秒钟之前）不受牵连。
#[test]
fn rollback_takes_only_the_jobs_that_did_it() {
    let mut w = World::new(GuardMode::Freeze);
    let shell = w.actor("bash", None, None);
    // 事发前几秒，用户在同一个 shell 里做了正常的工作。
    let editor = w.actor("vim", Some(shell), None);
    w.put(editor, "/docs/todo.txt", b"written a moment before the incident\n").unwrap();
    let mut edited = w.originals[11].clone();
    edited.extend(b"one more line by the user\n");
    w.put(editor, &report(11), &edited).unwrap();
    // 然后一个逐文件启动进程的循环开始改写文件。
    for i in 0..N {
        let job = w.actor("tool", Some(shell), None);
        if w.overwrite(job, i).is_err() {
            break;
        }
    }
    let alert = w.fs.guard.alerts()[0].clone();
    assert_eq!(alert.actor, shell);
    let me = w.actor("rewind", None, None);
    let ctx = w.ctx(me);
    let res = w.fs.guardian_rollback(&ctx, alert.id).unwrap();
    assert!(res.conflicts.is_empty(), "{:?}", res.conflicts);
    assert_eq!(res.changes.len(), 5, "exactly the five overwritten files: {:?}", res.changes.iter().map(|c| &c.path).collect::<Vec<_>>());
    assert_eq!(w.intact(), N - 1, "the five are back; report-11 keeps the user's edit");
    let read = |w: &World, p: &str| w.fs.read_all(w.fs.state().resolve(p, None).unwrap(), None).unwrap();
    assert_eq!(read(&w, &report(11)), edited);
    assert_eq!(read(&w, "/docs/todo.txt"), b"written a moment before the incident\n");
}

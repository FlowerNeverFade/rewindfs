//! “只撤销一个进程”的性质测试。
//!
//! RewindFS 把每个操作记到发起它的进程（Actor）名下，并承诺能**只撤回某个进程的改动**，
//! 别的进程同时做的修改原样保留。这里用三个真实的子进程来检验这句话：
//!
//! ```text
//!   S（布置现场）：建一个小工程 T0
//!   A、B（两个不同 PID 的进程）：交错地在同一个工程里 创建 / 改写 / 追加 / 截断 / 改名 / 删除 …
//!   ── 调用 undo(actor = A) ──
//!   期望：文件系统 == “在 T0 上只执行 B 的操作”得到的状态
//! ```
//!
//! 测试进程自己从不往挂载点里写东西；同一串操作同步施加到 tmpfs 上的两个参考目录：
//! `all`（A 和 B 的操作都执行）与 `only-b`（只执行 B 的操作）。撤销之前被测目录必须等于 `all`，
//! 撤销之后必须等于 `only-b`。最后再用 `restore` 回到撤销之前的时刻，验证“撤销本身也可以反悔”。
//!
//! 默认（不相交模式）下 A、B 各自只碰名字带自己前缀（`A_…` / `B_…`）的对象，目录是共享的；
//! `--overlap` 额外让两个进程交替改写同一批共享文件，检验冲突处理（见 `expect_shared`）。

use crate::api::Api;
use crate::ops::*;
use crate::tree::{self, DiffOpts, ScanOpts};
use crate::util::*;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};

/// `rwbench actor --root <dir> [--fsync-writes]`：从标准输入逐行读操作（JSON），
/// 在 `<dir>` 下执行，把结果逐行写回标准输出。
pub fn actor_main(argv: &[String]) {
    let a = Args::parse(argv, &["fsync-writes"]);
    let root = PathBuf::from(a.req("root"));
    let o = ExecOpts { fsync_writes: a.flag("fsync-writes") };
    let stdin = std::io::stdin();
    let mut out = std::io::stdout().lock();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let op: Op = match serde_json::from_str(&line) {
            Ok(op) => op,
            Err(e) => die(&format!("actor: bad op: {e}")),
        };
        let r = exec(&root, &op, &o);
        let _ = writeln!(out, "{}", serde_json::to_string(&r).unwrap());
        let _ = out.flush();
    }
}

struct Actor {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    pid: u32,
}

impl Actor {
    fn spawn(root: &Path, fsync: bool) -> Actor {
        let exe = std::env::current_exe().unwrap_or_else(|e| die(&format!("current_exe: {e}")));
        let mut cmd = Command::new(exe);
        cmd.arg("actor").arg("--root").arg(root);
        if fsync {
            cmd.arg("--fsync-writes");
        }
        let mut child = cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap_or_else(|e| die(&format!("spawn actor: {e}")));
        let stdin = child.stdin.take().unwrap();
        let stdout = BufReader::new(child.stdout.take().unwrap());
        let pid = child.id();
        Actor { child, stdin, stdout, pid }
    }
    fn run(&mut self, op: &Op) -> OpRes {
        writeln!(self.stdin, "{}", serde_json::to_string(op).unwrap()).unwrap_or_else(|e| die(&format!("actor pipe: {e}")));
        self.stdin.flush().ok();
        let mut line = String::new();
        self.stdout.read_line(&mut line).unwrap_or_else(|e| die(&format!("actor pipe: {e}")));
        serde_json::from_str(&line).unwrap_or_else(|e| die(&format!("actor reply {line:?}: {e}")))
    }
    fn finish(mut self) {
        drop(self.stdin);
        let _ = self.child.wait();
    }
}

fn sopts(content: bool) -> ScanOpts {
    ScanOpts { exclude_root: vec![".rewind".into()], with_mtime: false, with_nlink: true, with_dir_nlink: false, with_owner: false, no_content: !content }
}

/// 共享文件在某一时刻的可比状态。
#[derive(Clone, Debug, PartialEq, Eq)]
struct FState {
    hash: String,
    size: u64,
    mode: u32,
}

fn fstate(root: &Path, rel: &str) -> Option<FState> {
    use std::os::unix::fs::MetadataExt;
    let p = root.join(rel);
    let md = fs::metadata(&p).ok()?;
    let data = fs::read(&p).ok()?;
    Some(FState { hash: blake3::hash(&data).to_hex()[..32].to_string(), size: md.len(), mode: md.mode() & 0o7777 })
}

pub fn main(argv: &[String]) {
    let a = Args::parse(argv, &["overlap", "fsync-writes", "quiet", "keep"]);
    let mnt = PathBuf::from(a.req("mnt"));
    let subject = PathBuf::from(a.req("subject"));
    let refbase = PathBuf::from(a.req("reference"));
    let seed = a.u64_or("seed", 1);
    let n_ops = a.u64_or("ops", 300);
    let overlap = a.flag("overlap");
    let fsync = a.flag("fsync-writes");
    let rel = subject.strip_prefix(&mnt).unwrap_or_else(|_| die("--subject must be inside --mnt")).to_string_lossy().into_owned();
    let (r_all, r_b) = (refbase.join("all"), refbase.join("only-b"));
    for d in [&subject, &r_all, &r_b] {
        fs::create_dir_all(d).unwrap_or_else(|e| die(&format!("mkdir {}: {e}", d.display())));
        if fs::read_dir(d).map(|mut r| r.next().is_some()).unwrap_or(true) {
            die(&format!("{} must be an empty directory", d.display()));
        }
    }
    let api = Api::discover(Some(&mnt)).unwrap_or_else(|e| die(&e));
    let sw = Stopwatch::start();
    let ex = ExecOpts { fsync_writes: fsync };
    let mut rng = Rng::new(seed ^ 0x0ACE_0FBA_5E00);
    let mut problems: Vec<Value> = Vec::new();
    let mut model_divergence = 0u64;

    // ── 布置现场：进程 S 建一个小工程 ──
    let mut s = Actor::spawn(&subject, fsync);
    let mut setup: Vec<Op> = Vec::new();
    for d in ["src", "docs", "data", "src/util"] {
        setup.push(Op::Mkdir { path: d.into(), mode: 0o755 });
    }
    let mut shared_files: Vec<String> = Vec::new();
    for (i, d) in ["", "src", "src", "docs", "data", "src/util"].iter().cycle().take(30).enumerate() {
        // 每个目录下都有 A 的、B 的、以及谁都不归的（共享）文件。
        let owner = ["A_", "B_", ""][i % 3];
        let name = format!("{owner}{}{i}.txt", if owner.is_empty() { "shared" } else { "file" });
        let path = if d.is_empty() { name } else { format!("{d}/{name}") };
        if owner.is_empty() {
            shared_files.push(path.clone());
        }
        setup.push(Op::Write { path, how: "trunc".into(), off: 0, len: rng.range(200, 48 << 10), seed: rng.next_u64(), pat: "text".into() });
    }
    for op in &setup {
        let rs = s.run(op);
        let ra = exec(&r_all, op, &ex);
        let rb = exec(&r_b, op, &ex);
        if rs != ra || ra != rb {
            problems.push(json!({"phase": "setup", "op": op, "subject": rs.show(), "reference": ra.show()}));
        }
    }
    let s_pid = s.pid;
    s.finish();
    let t0: BTreeMap<String, FState> = shared_files.iter().filter_map(|f| fstate(&r_all, f).map(|st| (f.clone(), st))).collect();
    let seq_t0 = api.flush_head_seq().unwrap_or(0);

    // ── A、B 交错操作 ──
    let mk_gen = |pfx: &str, seed: u64| {
        let mut g = Gen::new(
            seed,
            GenCfg { max_entries: 60, max_file: 6 << 20, perm_ops: false, rename_flags: false, mmap: true, fallocate: true, name_prefix: pfx.into(), wild: false },
        );
        g.resync(&r_all);
        g
    };
    let mut ga = mk_gen("A_", seed.wrapping_mul(31).wrapping_add(1));
    let mut gb = mk_gen("B_", seed.wrapping_mul(31).wrapping_add(2));
    let mut act_a = Actor::spawn(&subject, fsync);
    let mut act_b = Actor::spawn(&subject, fsync);
    let (pid_a, pid_b) = (act_a.pid, act_b.pid);
    let (mut n_a, mut n_b) = (0u64, 0u64);
    // 共享文件：最后一次由 B 修改之后的状态；以及“在一次 A 的修改之后又被 B 改过”的文件集合。
    let mut a_touched: BTreeMap<String, u64> = BTreeMap::new();
    let mut b_after_a: BTreeMap<String, bool> = BTreeMap::new();
    // 每个共享文件上依次发生了什么，如 "A:overwrite B:append A:chmod"
    let mut shared_hist: BTreeMap<String, Vec<String>> = BTreeMap::new();
    // 每个共享文件的状态序列：(是不是 A 做的, 做完之后的状态)。下标 0 是布置现场时的状态。
    let mut states: BTreeMap<String, Vec<(Option<bool>, FState)>> = t0.iter().map(|(k, v)| (k.clone(), vec![(None, v.clone())])).collect();
    let mut is_a = rng.chance(0.5);
    let mut run_left = rng.range(1, 6);
    let mut known_nlink = 0u64;
    for i in 0..n_ops {
        if run_left == 0 {
            is_a = !is_a;
            run_left = rng.range(1, 6);
        }
        run_left -= 1;
        // 重叠模式下，约三成的操作是“改写一个共享文件的内容或权限”。
        let shared_op = overlap && rng.chance(0.3);
        let op = if shared_op {
            let path = rng.pick(&shared_files).clone();
            match rng.below(4) {
                0 => Op::Write { path, how: "trunc".into(), off: 0, len: rng.range(100, 32 << 10), seed: rng.next_u64(), pat: "text".into() },
                1 => Op::Write { path, how: "append".into(), off: 0, len: rng.range(1, 4096), seed: rng.next_u64(), pat: "text".into() },
                2 => Op::Write { path, how: "plain".into(), off: rng.below(8192), len: rng.range(1, 4096), seed: rng.next_u64(), pat: "random".into() },
                _ => Op::Chmod { path, mode: *rng.pick(&[0o644, 0o600, 0o664, 0o640]) },
            }
        } else if is_a {
            ga.next()
        } else {
            gb.next()
        };
        let rs = if is_a { act_a.run(&op) } else { act_b.run(&op) };
        let ra = exec(&r_all, &op, &ex);
        let strip = |x: &str| x.split(' ').filter(|t| !t.starts_with("nlink=")).collect::<Vec<_>>().join(" ");
        let nlink_only = matches!(op, Op::OpenUnlink { .. }) && rs.ret >= 0 && ra.ret >= 0 && rs != ra && strip(&rs.extra) == strip(&ra.extra);
        known_nlink += nlink_only as u64;
        if rs != ra && !nlink_only {
            problems.push(json!({"phase": "interleave", "step": i, "actor": if is_a {"A"} else {"B"}, "op": op, "subject": rs.show(), "reference": ra.show()}));
        }
        if is_a {
            n_a += 1;
        } else {
            n_b += 1;
            let rb = exec(&r_b, &op, &ex);
            // 不相交模式下 B 的操作与 A 无关，两个参考目录上的结果必须一样；不一样说明测试模型自己有问题。
            if !shared_op && rb != ra {
                model_divergence += 1;
            }
        }
        if shared_op && ra.ret >= 0 {
            let path = op.paths()[0].to_string();
            shared_hist.entry(path.clone()).or_default().push(format!("{}:{}", if is_a { "A" } else { "B" }, op.kind()));
            if is_a {
                *a_touched.entry(path.clone()).or_insert(0) += 1;
            } else if a_touched.contains_key(&path) {
                b_after_a.insert(path.clone(), true);
            }
            if let Some(st) = fstate(&r_all, &path) {
                states.entry(path).or_default().push((Some(is_a), st));
            }
        }
        if ra.ret >= 0 && op.changes_namespace() {
            ga.resync(&r_all);
            gb.resync(&r_all);
        }
    }
    act_a.finish();
    act_b.finish();

    // ── 撤销之前：被测目录 == all ──
    let all_tree = tree::scan(&r_all, &sopts(true));
    let before = tree::scan(&subject, &sopts(true));
    let pre_diffs = tree::diff_with(&before, &all_tree, "subject", "reference(all)", 20, &DiffOpts::NO_MTIME);
    let seq_before_undo = api.flush_head_seq().unwrap_or(0);

    // ── 找到进程 A 对应的 Actor，先预演再撤销 ──
    let actors = api.call("actors", json!({})).unwrap_or(Value::Null);
    let find = |pid: u32| -> Option<u64> {
        actors.get("actors")?.as_array()?.iter().filter(|x| x.get("pid").and_then(|p| p.as_u64()) == Some(pid as u64)).filter_map(|x| x.get("id")?.as_u64()).last()
    };
    let (id_a, id_b, id_s) = (find(pid_a), find(pid_b), find(s_pid));
    let mut undo = json!({"actor_found": id_a.is_some()});
    let mut post_diffs: Vec<String> = Vec::new();
    let mut shared_report = json!({});
    let mut redo = Value::Null;
    if let Some(id) = id_a {
        match api.call("undo", json!({"actor": id, "dry_run": true})) {
            Ok(v) => {
                let after = tree::scan(&subject, &sopts(true));
                undo["dry_run_left_tree_unchanged"] = json!(after.digest() == before.digest());
                undo["dry_run_changes"] = json!(v.get("changes").and_then(|c| c.as_array()).map(|x| x.len()));
            }
            Err(e) => undo["dry_run_error"] = json!(e.to_string()),
        }
        let t = Stopwatch::start();
        let res = api.call("undo", json!({"actor": id}));
        undo["secs"] = json!(t.secs());
        match res {
            Ok(v) => {
                undo["undone_ops"] = v.get("undone_ops").cloned().unwrap_or(Value::Null);
                undo["changes"] = json!(v.get("changes").and_then(|c| c.as_array()).map(|x| x.len()));
                let conflicts: Vec<String> = v
                    .get("conflicts")
                    .and_then(|c| c.as_array())
                    .map(|x| x.iter().filter_map(|c| c.get("path").and_then(|p| p.as_str()).map(|s| s.to_string())).collect())
                    .unwrap_or_default();
                undo["conflicts"] = json!(conflicts.len());
                undo["conflict_samples"] = json!(conflicts.iter().take(8).collect::<Vec<_>>());
                // 期望：除共享文件外，全部等于 only-b。
                let after = tree::scan(&subject, &sopts(true));
                let mut want = tree::scan(&r_b, &sopts(true));
                let mut got = after;
                if overlap {
                    // 共享文件（A、B 都改过的文件）逐个判定。内容与权限位分开看，各自只允许两类结果：
                    //
                    //   ideal   == “只执行 B 的操作”的参考目录里的样子：A 的影响完全消失，B 的全部保留；
                    //   partial == 历史上真实出现过的某个状态，并且**不早于 B 最后一次实际改变它的时刻**
                    //              （B 的修改一定还在，只是 A 更早的修改没能撤掉）。此时应当在 conflicts 里报告。
                    //
                    // 其余一律判错：对不上任何历史状态（凭空造出来的内容），或者退回到了 B 最后一次修改之前
                    // （把 B 的工作弄丢了）。这组性质不依赖具体的撤销算法。
                    // 注：B 的一次“没有实际效果”的操作（比如把权限设成 A 已经设好的值）不留痕迹，不在保护之列。
                    let mut classes: BTreeMap<String, u64> = BTreeMap::new();
                    let (mut wrong, mut b_work_lost, mut conflict_expected, mut conflict_reported, mut conflict_missing, mut untouched_changed) = (0u64, 0u64, 0u64, 0u64, 0u64, 0u64);
                    let mut samples = Vec::new();
                    let mut per_file = Vec::new();
                    let judge = |cur: &Option<FState>, ideal: &Option<FState>, hist: &[(Option<bool>, FState)], content: bool| -> &'static str {
                        let key = |f: &FState| if content { format!("{}:{}", f.hash, f.size) } else { format!("{:o}", f.mode) };
                        let Some(cur) = cur else { return if ideal.is_none() { "ideal" } else { "missing" } };
                        if ideal.as_ref().is_some_and(|i| key(i) == key(cur)) {
                            return "ideal";
                        }
                        // B 最后一次“实际改变了这个属性”的位置
                        let last_b = (1..hist.len()).rev().find(|&i| hist[i].0 == Some(false) && key(&hist[i].1) != key(&hist[i - 1].1));
                        let from = last_b.unwrap_or(0);
                        if hist[from..].iter().any(|(_, st)| key(st) == key(cur)) {
                            "partial"
                        } else if hist[..from].iter().any(|(_, st)| key(st) == key(cur)) {
                            "lost-b"
                        } else {
                            "unexplained"
                        }
                    };
                    for f in &shared_files {
                        let key = tree::esc(f.as_bytes());
                        let cur = fstate(&subject, f);
                        let all = fstate(&r_all, f);
                        if a_touched.contains_key(f) {
                            let ideal = fstate(&r_b, f);
                            let hist = states.get(f).cloned().unwrap_or_default();
                            let (cc, mc) = (judge(&cur, &ideal, &hist, true), judge(&cur, &ideal, &hist, false));
                            *classes.entry(format!("content:{cc}")).or_insert(0) += 1;
                            *classes.entry(format!("mode:{mc}")).or_insert(0) += 1;
                            let bad = |c: &str| c != "ideal" && c != "partial";
                            let reported = conflicts.iter().any(|c| c.ends_with(&format!("/{f}")));
                            if bad(cc) || bad(mc) {
                                wrong += 1;
                                b_work_lost += (cc == "lost-b" || mc == "lost-b") as u64;
                                if samples.len() < 6 {
                                    samples.push(json!({"path": f, "content": cc, "mode": mc, "history": shared_hist.get(f).map(|h| h.join(" ")),
                                        "got": format!("{cur:?}"), "ideal(only B)": format!("{ideal:?}"), "before_undo": format!("{all:?}")}));
                                }
                            }
                            if cc == "partial" || mc == "partial" {
                                conflict_expected += 1;
                                if reported {
                                    conflict_reported += 1;
                                } else {
                                    conflict_missing += 1;
                                }
                            }
                            per_file.push(json!({"path": f, "history": shared_hist.get(f).map(|h| h.join(" ")).unwrap_or_default(),
                                "content": cc, "mode": mc, "reported_as_conflict": reported}));
                        } else if cur != all {
                            untouched_changed += 1; // A 没碰过的共享文件不应有任何变化
                        }
                        // 共享文件单独判定，从整树比较里拿掉。
                        want.entries.remove(&key);
                        got.entries.remove(&key);
                    }
                    shared_report = json!({
                        "shared_files": shared_files.len(), "touched_by_a": a_touched.len(), "also_modified_by_b_after_a": b_after_a.len(),
                        "classes": classes, "wrong": wrong, "b_work_lost": b_work_lost, "untouched_by_a_but_changed": untouched_changed,
                        "residue_of_a_remaining": conflict_expected, "of_which_reported_as_conflict": conflict_reported, "not_reported": conflict_missing,
                        "samples": samples, "per_file": per_file,
                    });
                    if wrong > 0 || untouched_changed > 0 {
                        post_diffs.push(format!("shared files: {wrong} violate the safety properties ({b_work_lost} lost B's edits), {untouched_changed} changed although A never touched them"));
                    }
                }
                post_diffs.extend(tree::diff_with(&got, &want, "after-undo", "expected(only-b)", 20, &DiffOpts::NO_MTIME));

                // ── 撤销本身也能反悔：restore 回撤销之前的时刻，应当重新等于 all ──
                let t = Stopwatch::start();
                match api.call("restore", json!({"path": format!("/{rel}"), "at": seq_before_undo})) {
                    Ok(_) => {
                        let again = tree::scan(&subject, &sopts(true));
                        let d = tree::diff_with(&again, &all_tree, "after-redo", "reference(all)", 10, &DiffOpts::NO_MTIME);
                        redo = json!({"ok": d.is_empty(), "secs": t.secs(), "diffs": d});
                    }
                    Err(e) => redo = json!({"ok": false, "error": e.to_string()}),
                }
            }
            Err(e) => {
                undo["error"] = json!(e.to_string());
                post_diffs.push(format!("undo failed: {e}"));
            }
        }
    } else {
        post_diffs.push(format!("actor with pid {pid_a} not found in `actors`"));
    }

    let redo_ok = redo.get("ok").and_then(|x| x.as_bool()).unwrap_or(false);
    let pass = problems.is_empty() && pre_diffs.is_empty() && post_diffs.is_empty() && model_divergence == 0 && redo_ok;
    let out = json!({
        "tool": "rwbench undotest", "seed": seed, "ops": n_ops, "overlap": overlap, "fsync_writes": fsync,
        "pass": pass,
        "pids": {"setup": s_pid, "a": pid_a, "b": pid_b}, "actor_ids": {"setup": id_s, "a": id_a, "b": id_b},
        "ops_a": n_a, "ops_b": n_b,
        "seq": {"after_setup": seq_t0, "before_undo": seq_before_undo},
        "result_mismatches": problems.len(), "result_mismatch_samples": problems.iter().take(8).collect::<Vec<_>>(),
        "tester_model_divergence": model_divergence,
        "known_deviations": {"fstat on an unlinked-but-open file reports st_nlink=1 (reference: 0)": known_nlink},
        "before_undo_equals_all": pre_diffs.is_empty(), "before_undo_diffs": pre_diffs,
        "undo": undo,
        "after_undo_equals_only_b": post_diffs.is_empty(), "after_undo_diffs": post_diffs,
        "shared": shared_report,
        "redo_by_restore": redo,
        "entries": all_tree.entries.len(),
        "secs": sw.secs(),
    });
    println!("{out}");
    if !pass {
        std::process::exit(1);
    }
}

//! 差分测试器：同一串随机操作同时作用于**被测目录**（RewindFS 挂载点里的一个子目录）与
//! **参考目录**（tmpfs 上的普通目录），每一步都比较。
//!
//! 参考实现是 Linux 自己的 tmpfs —— 它就是“POSIX 语义在这台机器上的标准答案”。
//! 被测文件系统只要在任何一步上与它不同，要么是 bug，要么是一条必须写进文档的语义差异。
//!
//! # 每一步比较什么
//!
//! 1. **返回值**：每条操作在两边的返回值（成功 / 具体的 errno）与“附加观测”
//!    （读回数据的哈希、fstat 结果、显式设置后读回的 mtime）必须一致；
//! 2. **整棵树的结构**：每一步之后都全量比较两边的 名字 / 类型 / 权限 / 大小 / 硬链接数 /
//!    硬链接分组 / 符号链接目标；
//! 3. **内容**：本步操作涉及的文件立刻通过一次全新的 open 读回并比较哈希；每隔
//!    `--full-every` 步（以及结束时）对整棵树做一次全量内容比较。
//!
//! # RewindFS 特有的性质（给了 `--mnt` 时启用，通过守护进程的 JSON API）
//!
//! 4. **历史视图**：每一步比较通过后记下当时的 `head_seq` 和参考目录的状态摘要；全部操作
//!    结束后回头检查 `<mnt>/.rewind/at/@<seq>/…`——在那里看到的“过去”必须与当时的参考目录
//!    逐项一致（即：每一个 seq 都是一个免费的、正确的快照）；
//! 5. **恢复**：每隔 `--restore-every` 步随机挑一个过去的检查点，调用 `restore` 把被测目录
//!    整体恢复过去，然后验证它与当时的状态逐项一致；并用 `dry_run` 验证预演不改动任何东西。
//!
//! 失败的用例可以用 `--log` 存成 JSONL，`--replay` 原样重放，`--minimize` 自动缩减成
//! 最小复现序列（delta debugging）。

use crate::api::Api;
use crate::ops::*;
use crate::tree::{self, DiffOpts, HashCache, Mtime, ScanOpts, Tree};
use crate::util::*;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::fs;
use std::io::Write;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::time::Instant;

struct Cfg {
    subject: PathBuf,
    reference: PathBuf,
    exec: ExecOpts,
    full_every: u64,
    dir_nlink: bool,
    max_failures: usize,
    // RewindFS 特有检查
    mnt: Option<PathBuf>,
    rel: String,
    api: Option<Api>,
    restore_every: u64,
    at_verify: usize,
    checkpoint_every: u64,
    quiet: bool,
}

struct Checkpoint {
    step: u64,
    seq: u64,
    tree: Tree,
    /// 当时被测目录里各普通文件 / 符号链接的 mtime（历史视图与恢复之后应当原样重现）
    mtimes: BTreeMap<String, i128>,
}

#[derive(Default)]
struct Report {
    ops: u64,
    by_kind: BTreeMap<&'static str, (u64, u64)>, // (总数, 参考侧成功数)
    result_mismatches: Vec<Value>,
    unsupported: BTreeMap<String, String>,
    tree_failures: Vec<Value>,
    light_checks: u64,
    full_checks: u64,
    cache_crosscheck_failures: u64,
    resyncs: u64,
    seq_first: u64,
    seq_last: u64,
    seq_regressions: u64,
    seq_stalls: u64,
    restores: Vec<Value>,
    restore_ok: u64,
    restore_fail: u64,
    restore_mtime_ok: u64,
    restore_mtime_bad: u64,
    /// restore 返回后立刻检查不对、稍等片刻再查就对了（内核缓存失效是异步送达的）
    restore_stale_then_ok: u64,
    /// 已知的、有意为之的语义偏离（单独计数，不算失败）
    known: BTreeMap<String, u64>,
    dryrun_ok: u64,
    dryrun_bad: u64,
    api_errors: Vec<String>,
}

struct Runner<'a> {
    cfg: &'a Cfg,
    cache: HashCache,
    disabled: HashSet<&'static str>,
    rep: Report,
    cps: Vec<Checkpoint>,
    log: Option<fs::File>,
    last_seq: Option<u64>,
}

fn scan_opts(cfg: &Cfg, content: bool, mtime: bool) -> ScanOpts {
    ScanOpts {
        exclude_root: vec![".rewind".to_string()],
        with_mtime: mtime,
        with_nlink: true,
        with_dir_nlink: cfg.dir_nlink,
        with_owner: false,
        no_content: !content,
    }
}

const STRUCT_ONLY: DiffOpts = DiffOpts { mtime: Mtime::Ignore, mode: true, nlink: true, link_group: true, content: false, mode_mask: 0o7777, only_mtime: false };
/// 历史视图里写权限位被去掉（RewindFS 的设计：历史只读）：比较时忽略 u/g/o 的 w 位。
const NO_WRITE_BITS: DiffOpts = DiffOpts { mtime: Mtime::Ignore, mode: true, nlink: true, link_group: true, content: true, mode_mask: 0o7555, only_mtime: false };

/// 把 "nlink=1 size=…" 里的 `nlink=<n>` 去掉（已删除但仍打开的文件，RewindFS 报 nlink=1 而不是 0）。
fn without_nlink(s: &str) -> String {
    s.split(' ').filter(|t| !t.starts_with("nlink=")).collect::<Vec<_>>().join(" ")
}

fn hash_path(p: &Path) -> String {
    use std::io::Read;
    let mut h = blake3::Hasher::new();
    match fs::File::open(p) {
        Ok(mut f) => {
            let mut buf = vec![0u8; 1 << 20];
            loop {
                match f.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        h.update(&buf[..n]);
                    }
                    Err(e) => return format!("ERR:{e}"),
                }
            }
            h.finalize().to_hex()[..32].to_string()
        }
        Err(e) if e.raw_os_error() == Some(libc::EACCES) => "EACCES".to_string(),
        Err(e) => format!("ERR:{e}"),
    }
}

impl<'a> Runner<'a> {
    fn new(cfg: &'a Cfg, log: Option<fs::File>) -> Runner<'a> {
        Runner { cfg, cache: HashCache::new(), disabled: HashSet::new(), rep: Report::default(), cps: Vec::new(), log, last_seq: None }
    }

    fn failures(&self) -> usize {
        self.rep.tree_failures.len() + self.rep.restore_fail as usize
    }

    /// 把参考目录里某条路径对应的 inode 从哈希缓存里剔除。
    fn invalidate(&mut self, rel: &str) {
        let p = if rel.is_empty() { self.cfg.reference.clone() } else { self.cfg.reference.join(rel) };
        if let Ok(md) = fs::symlink_metadata(&p) {
            self.cache.remove(&(md.dev(), md.ino()));
        }
        // 通过符号链接写入时，被改的是链接指向的文件。
        if let Ok(md) = fs::metadata(&p) {
            self.cache.remove(&(md.dev(), md.ino()));
        }
    }

    fn ref_tree(&mut self) -> Tree {
        let o = scan_opts(self.cfg, true, false);
        tree::scan_with(&self.cfg.reference, &o, Some(&mut self.cache))
    }

    /// 让参考目录重新与被测目录一致（发现“不支持的操作”或做完一次 restore 之后）。
    fn resync_reference(&mut self) -> Result<(), String> {
        self.rep.resyncs += 1;
        self.cache.clear();
        tree::clear_dir(&self.cfg.reference).map_err(|e| format!("clear reference: {e}"))?;
        tree::copy_tree(&self.cfg.subject, &self.cfg.reference).map_err(|e| format!("copy subject -> reference: {e}"))
    }

    /// 比较两边。`touched` 是本步涉及的路径；`full` 为真时做全量内容比较。
    /// 返回 (参考目录的状态, 被测目录的结构扫描, 差异列表)。
    fn compare(&mut self, touched: &[String], full: bool) -> (Tree, Tree, Vec<String>) {
        let rt = self.ref_tree();
        let mut diffs;
        let st;
        if full {
            self.rep.full_checks += 1;
            st = tree::scan(&self.cfg.subject, &scan_opts(self.cfg, true, true));
            diffs = tree::diff_with(&st, &rt, "subject", "reference", 30, &DiffOpts::NO_MTIME);
            // 交叉校验：不带缓存重新扫一遍参考目录，确认缓存没有骗我们。
            let fresh = tree::scan(&self.cfg.reference, &scan_opts(self.cfg, true, false));
            if fresh.digest() != rt.digest() {
                self.rep.cache_crosscheck_failures += 1;
                self.cache.clear();
            }
        } else {
            self.rep.light_checks += 1;
            st = tree::scan(&self.cfg.subject, &scan_opts(self.cfg, false, true));
            diffs = tree::diff_with(&st, &rt, "subject", "reference", 30, &STRUCT_ONLY);
            let mut seen = BTreeSet::new();
            for t in touched {
                let key = tree::esc(t.as_bytes());
                if !seen.insert(key.clone()) {
                    continue;
                }
                if let (Some(es), Some(er)) = (st.entries.get(&key), rt.entries.get(&key)) {
                    if es.kind == 'f' && er.kind == 'f' {
                        let h = hash_path(&self.cfg.subject.join(t));
                        if h != er.hash {
                            diffs.push(format!("/{key}: content {h} vs {} (subject vs reference)", er.hash));
                        }
                    }
                }
            }
        }
        for e in st.errors.iter().chain(rt.errors.iter()) {
            diffs.push(format!("scan error: {e}"));
        }
        (rt, st, diffs)
    }

    fn head_seq(&mut self) -> Option<u64> {
        let api = self.cfg.api.as_ref()?;
        match api.flush_head_seq() {
            Ok(s) => Some(s),
            Err(e) => {
                if self.rep.api_errors.len() < 10 {
                    self.rep.api_errors.push(format!("info: {e}"));
                }
                None
            }
        }
    }

    fn checkpoint(&mut self, step: u64, rt: Tree, st: &Tree, mutated: bool) {
        if self.cfg.api.is_none() {
            return;
        }
        let Some(seq) = self.head_seq() else { return };
        if self.cps.is_empty() {
            self.rep.seq_first = seq;
        }
        if let Some(prev) = self.last_seq {
            if seq < prev {
                self.rep.seq_regressions += 1;
            }
            if seq == prev && mutated {
                // 一条成功的变更操作之后 head_seq 没有前进：提交可能是异步的（close 之后才落账）。
                self.rep.seq_stalls += 1;
            }
        }
        self.last_seq = Some(seq);
        self.rep.seq_last = seq;
        if self.cfg.checkpoint_every > 1 && step % self.cfg.checkpoint_every != 0 {
            return;
        }
        let mtimes = st.entries.iter().filter(|(_, e)| e.kind == 'f' || e.kind == 'l').map(|(p, e)| (p.clone(), e.mtime_ns)).collect();
        self.cps.push(Checkpoint { step, seq, tree: rt, mtimes });
    }

    /// 执行一步。返回 false 表示应当停止。
    fn step(&mut self, i: u64, op: &Op, gen: Option<&mut Gen>) -> bool {
        let kind = op.kind();
        let paths: Vec<String> = op.paths().iter().map(|s| s.to_string()).collect();
        for p in &paths {
            self.invalidate(p);
        }
        let rr = exec(&self.cfg.reference, op, &self.cfg.exec);
        let rs = exec(&self.cfg.subject, op, &self.cfg.exec);
        for p in &paths {
            self.invalidate(p);
        }
        self.rep.ops += 1;
        let e = self.rep.by_kind.entry(kind).or_insert((0, 0));
        e.0 += 1;
        if rr.ret >= 0 {
            e.1 += 1;
        }
        if let Some(log) = self.log.as_mut() {
            let _ = writeln!(log, "{}", json!({"step": i, "op": op, "ref": rr.show(), "subj": rs.show()}));
        }
        let mut need_resync = false;
        let nlink_only = matches!(op, Op::OpenUnlink { .. }) && rr.ret >= 0 && rs.ret >= 0 && rr != rs && without_nlink(&rr.extra) == without_nlink(&rs.extra);
        if nlink_only {
            *self.rep.known.entry("fstat on an unlinked-but-open file reports st_nlink=1 (reference: 0)".into()).or_insert(0) += 1;
        }
        if rr != rs && !nlink_only {
            let unsupported = matches!(-rs.ret as i32, libc::ENOSYS | libc::EOPNOTSUPP) && rr.ret >= 0;
            if unsupported {
                self.rep.unsupported.entry(kind.to_string()).or_insert_with(|| rs.show());
                self.disabled.insert(kind);
                need_resync = true;
            } else if self.rep.result_mismatches.len() < 40 {
                self.rep.result_mismatches.push(json!({"step": i, "op": op, "reference": rr.show(), "subject": rs.show()}));
            } else {
                self.rep.result_mismatches.push(json!({"step": i, "kind": kind}));
            }
        }
        if need_resync {
            // 参考侧做成了、被测侧明确说“不支持”：把参考目录拉回被测目录的状态，继续测别的。
            if let Err(e) = self.resync_reference() {
                self.rep.tree_failures.push(json!({"step": i, "fatal": e}));
                return false;
            }
        }
        let full = self.cfg.full_every > 0 && (i + 1) % self.cfg.full_every == 0;
        let (rt, st, diffs) = self.compare(&paths, full);
        if !diffs.is_empty() {
            self.rep.tree_failures.push(json!({
                "step": i, "op": op, "full_check": full,
                "reference_result": rr.show(), "subject_result": rs.show(), "diffs": diffs,
            }));
            if self.failures() >= self.cfg.max_failures {
                return false;
            }
            // 记下这次失败之后把参考目录对齐到被测目录，继续寻找其它（不同的）问题。
            if let Err(e) = self.resync_reference() {
                self.rep.tree_failures.push(json!({"step": i, "fatal": e}));
                return false;
            }
            if let Some(g) = gen {
                g.resync(&self.cfg.reference);
            }
            return true;
        }
        if let Some(g) = gen {
            if need_resync || (rr.ret >= 0 && op.changes_namespace()) {
                g.resync(&self.cfg.reference);
            }
        }
        self.checkpoint(i, rt, &st, rr.ret >= 0 && op.mutates());
        true
    }

    /// 随机挑一个过去的检查点，把被测目录恢复过去并验证。
    fn restore_test(&mut self, i: u64, rng: &mut Rng, gen: Option<&mut Gen>) -> bool {
        let Some(api) = self.cfg.api.clone() else { return true };
        if self.cps.len() < 3 {
            return true;
        }
        let idx = rng.below(self.cps.len() as u64 - 1) as usize;
        let (seq, cstep) = (self.cps[idx].seq, self.cps[idx].step);
        let path = format!("/{}", self.cfg.rel);
        let before = tree::scan(&self.cfg.subject, &scan_opts(self.cfg, true, false));

        // 1) 预演：不应改动任何东西；它列出的改动应当与我们自己算的差异一致。
        let mut rec = json!({"step": i, "target_step": cstep, "target_seq": seq});
        match api.call("restore", json!({"path": path, "at": seq, "dry_run": true})) {
            Ok(v) => {
                let after = tree::scan(&self.cfg.subject, &scan_opts(self.cfg, true, false));
                let unchanged = after.digest() == before.digest();
                // 预演列出的全部路径（改名的两头都算）
                let strip = |p: &str| p.strip_prefix(&path).unwrap_or(p).trim_start_matches('/').to_string();
                let mut predicted: BTreeSet<String> = BTreeSet::new();
                for c in v.get("changes").and_then(|c| c.as_array()).map(|a| a.as_slice()).unwrap_or(&[]) {
                    for key in ["path", "from_path"] {
                        if let Some(p) = c.get(key).and_then(|p| p.as_str()) {
                            let p = strip(p);
                            if !p.is_empty() {
                                predicted.insert(p);
                            }
                        }
                    }
                }
                // 实际不同的全部路径：只在一边存在，或者 类型 / 内容 / 大小 / 链接目标 / 权限 不同
                let target = &self.cps[idx].tree;
                let mut actual = BTreeSet::new();
                for (p, e) in &before.entries {
                    let same = match target.entries.get(p) {
                        Some(t) => t.kind == e.kind && t.hash == e.hash && t.size == e.size && t.target == e.target && t.mode == e.mode,
                        None => false,
                    };
                    if !same {
                        actual.insert(tree::unesc(p).unwrap_or_else(|| p.clone()));
                    }
                }
                for p in target.entries.keys() {
                    if !before.entries.contains_key(p) {
                        actual.insert(tree::unesc(p).unwrap_or_else(|| p.clone()));
                    }
                }
                // 有属主自己都读不了的文件时（权限位变体），扫描拿不到内容哈希，无法判断“实际是否不同”：只检查预演没有改动任何东西。
                let unreadable = before.entries.values().chain(target.entries.values()).any(|e| e.hash == "EACCES");
                let same_set = unreadable || predicted == actual;
                if unchanged && same_set {
                    self.rep.dryrun_ok += 1;
                } else {
                    self.rep.dryrun_bad += 1;
                    rec["dry_run"] = json!({
                        "left_tree_unchanged": unchanged,
                        "predicted_only": predicted.difference(&actual).take(8).collect::<Vec<_>>(),
                        "actual_only": actual.difference(&predicted).take(8).collect::<Vec<_>>(),
                    });
                }
            }
            Err(e) => {
                self.rep.dryrun_bad += 1;
                rec["dry_run"] = json!({"error": e.to_string()});
            }
        }

        // 2) 真正恢复。
        let t0 = Instant::now();
        let res = api.call("restore", json!({"path": path, "at": seq}));
        rec["restore_secs"] = json!(t0.elapsed().as_secs_f64());
        match res {
            Ok(v) => {
                rec["changes"] = json!(v.get("changes").and_then(|c| c.as_array()).map(|a| a.len()).unwrap_or(0));
                let target = &self.cps[idx].tree;
                let check = |cfg: &Cfg| {
                    let st = tree::scan(&cfg.subject, &scan_opts(cfg, true, true));
                    let mut diffs = tree::diff_with(&st, target, "restored", "expected", 20, &DiffOpts::NO_MTIME);
                    diffs.extend(st.errors.iter().map(|e| format!("scan error: {e}")));
                    (st, diffs)
                };
                // API 一返回就检查（“恢复完成”应当立刻可见）。
                let (mut st, mut diffs) = check(self.cfg);
                if !diffs.is_empty() {
                    // 不对：等半秒再查一遍，区分“最终是对的、只是内核缓存还没失效”与“真的恢复错了”。
                    rec["immediate_diffs"] = json!(diffs.iter().take(6).collect::<Vec<_>>());
                    std::thread::sleep(std::time::Duration::from_millis(500));
                    let (st2, d2) = check(self.cfg);
                    if d2.is_empty() {
                        self.rep.restore_stale_then_ok += 1;
                        rec["stale_right_after_return"] = json!(true);
                    }
                    st = st2;
                    diffs = d2;
                }
                if diffs.is_empty() {
                    self.rep.restore_ok += 1;
                    // mtime 是否也回到了过去（单项统计，不算作正确性失败）
                    let mut bad = 0u64;
                    for (p, want) in &self.cps[idx].mtimes {
                        if let Some(e) = st.entries.get(p) {
                            if e.mtime_ns != *want {
                                bad += 1;
                            }
                        }
                    }
                    if bad == 0 {
                        self.rep.restore_mtime_ok += 1;
                    } else {
                        self.rep.restore_mtime_bad += 1;
                        rec["mtime_mismatch_files"] = json!(bad);
                    }
                    rec["ok"] = json!(true);
                } else {
                    self.rep.restore_fail += 1;
                    rec["ok"] = json!(false);
                    rec["diffs"] = json!(diffs);
                }
            }
            Err(e) => {
                self.rep.restore_fail += 1;
                rec["ok"] = json!(false);
                rec["error"] = json!(e.to_string());
            }
        }
        let ok = rec["ok"] == json!(true);
        if self.rep.restores.len() < 200 || !ok {
            self.rep.restores.push(rec);
        }
        // 无论成功与否，都把参考目录对齐到被测目录的现状再继续。
        if let Err(e) = self.resync_reference() {
            self.rep.tree_failures.push(json!({"step": i, "fatal": e}));
            return false;
        }
        if let Some(g) = gen {
            g.resync(&self.cfg.reference);
        }
        // 恢复本身是一个新事务：它之后的状态也是一个合法的检查点。
        let (rt, st, diffs) = self.compare(&[], true);
        if diffs.is_empty() {
            self.checkpoint(i, rt, &st, true);
        }
        self.failures() < self.cfg.max_failures
    }

    /// 全部操作结束后：回头检查历史视图。
    fn verify_history(&mut self, rng: &mut Rng) -> Value {
        let Some(mnt) = self.cfg.mnt.clone() else { return Value::Null };
        if self.cps.is_empty() {
            return json!({"checked": 0, "note": "no checkpoints (API unavailable?)"});
        }
        let n = self.cps.len();
        let mut idxs: Vec<usize> = (0..n).collect();
        if self.cfg.at_verify > 0 && self.cfg.at_verify < n {
            // 均匀取一半、随机取一半；首尾必取。
            let mut pick = BTreeSet::new();
            pick.insert(0);
            pick.insert(n - 1);
            let half = self.cfg.at_verify / 2;
            for k in 0..half {
                pick.insert(k * n / half.max(1));
            }
            while pick.len() < self.cfg.at_verify {
                pick.insert(rng.below(n as u64) as usize);
            }
            idxs = pick.into_iter().collect();
        }
        let (mut passed, mut failed, mut mtime_bad) = (0u64, 0u64, 0u64);
        let mut write_bits_stripped = 0u64;
        let mut fails = Vec::new();
        let mut first_access_ns = Vec::new();
        let mut scan_ns = Vec::new();
        let mut readonly_errno = BTreeMap::new();
        let o = scan_opts(self.cfg, true, true);
        for &k in &idxs {
            let cp = &self.cps[k];
            let root = mnt.join(".rewind").join("at").join(format!("@{}", cp.seq));
            let at = if self.cfg.rel.is_empty() { root.clone() } else { root.join(&self.cfg.rel) };
            let t0 = Instant::now();
            let md = fs::symlink_metadata(&at);
            first_access_ns.push(t0.elapsed().as_nanos() as u64);
            if let Err(e) = md {
                failed += 1;
                if fails.len() < 10 {
                    fails.push(json!({"step": cp.step, "seq": cp.seq, "error": format!("stat {}: {e}", at.display())}));
                }
                continue;
            }
            let t1 = Instant::now();
            let vt = tree::scan(&at, &o);
            scan_ns.push(t1.elapsed().as_nanos() as u64);
            let mut diffs = tree::diff_with(&vt, &cp.tree, "history-view", "recorded", 12, &DiffOpts::NO_MTIME);
            if !diffs.is_empty() && tree::diff_with(&vt, &cp.tree, "history-view", "recorded", 12, &NO_WRITE_BITS).is_empty() {
                // 唯一的差别是写权限位被去掉了：已知的设计取舍，单独计数。
                diffs.clear();
                write_bits_stripped += 1;
            }
            diffs.extend(vt.errors.iter().take(5).map(|e| format!("scan error: {e}")));
            if diffs.is_empty() {
                passed += 1;
                if cp.mtimes.iter().any(|(p, want)| vt.entries.get(p).map(|e| e.mtime_ns != *want).unwrap_or(false)) {
                    mtime_bad += 1;
                }
            } else {
                failed += 1;
                if fails.len() < 10 {
                    fails.push(json!({"step": cp.step, "seq": cp.seq, "diffs": diffs}));
                }
            }
            // 历史视图必须只读：往里创建文件应当被拒绝。
            if readonly_errno.len() < 4 {
                let probe = Op::Create { path: ".rwbench-probe".into(), mode: 0o644 };
                let r = exec(&at, &probe, &ExecOpts::default());
                *readonly_errno.entry(r.show()).or_insert(0u64) += 1;
            }
        }
        json!({
            "checkpoints": n, "checked": idxs.len(), "passed": passed, "failed": failed,
            "passed_only_after_ignoring_write_permission_bits": write_bits_stripped,
            "mtime_mismatch_views": mtime_bad, "failures": fails,
            "first_access_us": lat_stats(&mut first_access_ns), "scan_us": lat_stats(&mut scan_ns),
            "write_probe_results": readonly_errno,
        })
    }
}

fn load_ops(path: &str) -> Vec<Op> {
    let text = fs::read_to_string(path).unwrap_or_else(|e| die(&format!("read {path}: {e}")));
    let mut out = Vec::new();
    for line in text.lines() {
        if line.trim().is_empty() {
            continue;
        }
        let v: Value = serde_json::from_str(line).unwrap_or_else(|e| die(&format!("bad log line: {e}")));
        let op = v.get("op").cloned().unwrap_or(v);
        out.push(serde_json::from_value(op).unwrap_or_else(|e| die(&format!("bad op: {e}"))));
    }
    out
}

/// 在一对全新的空目录上重放一串操作，返回是否出现了差异（任何一步树不一致 / 返回值不一致）。
fn replay_fails(cfg: &Cfg, ops: &[Op], trial: u64) -> bool {
    let sub = PathBuf::from(format!("{}.min{trial}", cfg.subject.display()));
    let rf = PathBuf::from(format!("{}.min{trial}", cfg.reference.display()));
    for d in [&sub, &rf] {
        let _ = tree::clear_dir(d);
        let _ = fs::remove_dir(d);
        fs::create_dir_all(d).unwrap_or_else(|e| die(&format!("mkdir {}: {e}", d.display())));
    }
    let c2 = Cfg {
        subject: sub.clone(),
        reference: rf.clone(),
        exec: cfg.exec,
        full_every: 1,
        dir_nlink: cfg.dir_nlink,
        max_failures: 1,
        mnt: None,
        rel: String::new(),
        api: None,
        restore_every: 0,
        at_verify: 0,
        checkpoint_every: 1,
        quiet: true,
    };
    let mut r = Runner::new(&c2, None);
    for (i, op) in ops.iter().enumerate() {
        if !r.step(i as u64, op, None) {
            break;
        }
    }
    let failed = !r.rep.tree_failures.is_empty() || !r.rep.result_mismatches.is_empty();
    for d in [&sub, &rf] {
        let _ = tree::clear_dir(d);
        let _ = fs::remove_dir(d);
    }
    failed
}

/// delta debugging（ddmin 的简化版）：成块地删操作，只要失败还在就保留删除。
fn minimize(cfg: &Cfg, mut ops: Vec<Op>, budget: u64) -> (Vec<Op>, u64) {
    let mut trials = 0u64;
    if !replay_fails(cfg, &ops, trials) {
        return (ops, 1); // 重放不出来（例如依赖时序），原样返回
    }
    let mut chunk = ops.len() / 2;
    while chunk >= 1 && trials < budget {
        let mut i = 0;
        let mut removed_any = false;
        while i < ops.len() && trials < budget {
            let end = (i + chunk).min(ops.len());
            let mut cand = ops.clone();
            cand.drain(i..end);
            trials += 1;
            if !cand.is_empty() && replay_fails(cfg, &cand, trials) {
                ops = cand;
                removed_any = true;
            } else {
                i = end;
            }
        }
        if !removed_any || chunk == 1 {
            if chunk == 1 {
                break;
            }
            chunk /= 2;
        }
    }
    (ops, trials)
}

pub fn main(argv: &[String]) {
    let a = Args::parse(
        argv,
        &["fsync-writes", "perm-ops", "rename-flags", "no-mmap", "no-fallocate", "dir-nlink", "minimize", "quiet", "no-api"],
    );
    let subject = PathBuf::from(a.req("subject"));
    let reference = PathBuf::from(a.req("reference"));
    let seed = a.u64_or("seed", 1);
    let n_ops = a.u64_or("ops", 1000);
    for d in [&subject, &reference] {
        fs::create_dir_all(d).unwrap_or_else(|e| die(&format!("mkdir {}: {e}", d.display())));
        if fs::read_dir(d).map(|mut r| r.next().is_some()).unwrap_or(true) {
            die(&format!("{} must be an empty directory", d.display()));
        }
    }
    let mnt = a.str("mnt").map(PathBuf::from);
    let rel = match &mnt {
        Some(m) => subject.strip_prefix(m).unwrap_or_else(|_| die("--subject must be inside --mnt")).to_string_lossy().into_owned(),
        None => String::new(),
    };
    let mut api_note = Value::Null;
    let api = match (&mnt, a.flag("no-api")) {
        (Some(m), false) => match Api::discover(Some(m)) {
            Ok(api) => match api.head_seq() {
                Ok(_) => Some(api),
                Err(e) => {
                    api_note = json!(format!("API unreachable: {e}"));
                    None
                }
            },
            Err(e) => {
                api_note = json!(e);
                None
            }
        },
        _ => None,
    };
    let cfg = Cfg {
        subject,
        reference,
        exec: ExecOpts { fsync_writes: a.flag("fsync-writes") },
        full_every: a.u64_or("full-every", 20),
        dir_nlink: a.flag("dir-nlink"),
        max_failures: a.u64_or("max-failures", 3) as usize,
        mnt,
        rel,
        api,
        restore_every: a.u64_or("restore-every", 0),
        at_verify: a.u64_or("at-verify", 0) as usize,
        checkpoint_every: a.u64_or("checkpoint-every", 1),
        quiet: a.flag("quiet"),
    };
    let gcfg = GenCfg {
        max_entries: a.u64_or("max-entries", 120) as usize,
        max_file: a.u64_or("max-file", 12 << 20),
        perm_ops: a.flag("perm-ops"),
        rename_flags: a.flag("rename-flags"),
        mmap: !a.flag("no-mmap"),
        fallocate: !a.flag("no-fallocate"),
        name_prefix: String::new(),
        wild: true,
    };
    let log = a.str("log").map(|p| fs::File::create(p).unwrap_or_else(|e| die(&format!("create {p}: {e}"))));
    let replay = a.str("replay").map(load_ops);
    let sw = Stopwatch::start();
    let start_ms = unix_ms();
    let mut runner = Runner::new(&cfg, log);
    let mut rng2 = Rng::new(seed ^ 0xD1FF_7E57);
    let mut executed: Vec<Op> = Vec::new();
    let mut stopped_early = false;

    match &replay {
        Some(ops) => {
            for (i, op) in ops.iter().enumerate() {
                executed.push(op.clone());
                if !runner.step(i as u64, op, None) {
                    stopped_early = true;
                    break;
                }
            }
        }
        None => {
            let mut gen = Gen::new(seed, gcfg);
            let mut i = 0u64;
            let mut guard = 0u64;
            while i < n_ops {
                let op = gen.next();
                guard += 1;
                if runner.disabled.contains(op.kind()) && guard < n_ops * 20 {
                    continue;
                }
                executed.push(op.clone());
                if !runner.step(i, &op, Some(&mut gen)) {
                    stopped_early = true;
                    break;
                }
                i += 1;
                if cfg.restore_every > 0 && i % cfg.restore_every == 0 && !runner.restore_test(i, &mut rng2, Some(&mut gen)) {
                    stopped_early = true;
                    break;
                }
                if !cfg.quiet && i % 500 == 0 {
                    eprintln!("difftest seed {seed}: {i}/{n_ops} ops, {} entries, {} failures", gen.total(), runner.failures());
                }
            }
        }
    }
    // 收尾：最后做一次全量比较。
    let (_, _, final_diffs) = runner.compare(&[], true);
    if !final_diffs.is_empty() && runner.rep.tree_failures.len() < cfg.max_failures {
        runner.rep.tree_failures.push(json!({"step": "final", "diffs": final_diffs}));
    }
    let history = runner.verify_history(&mut rng2);

    // 自动最小化第一处失败。
    let mut minimized = Value::Null;
    if a.flag("minimize") && (!runner.rep.tree_failures.is_empty() || !runner.rep.result_mismatches.is_empty()) {
        let first_fail_step = runner
            .rep
            .tree_failures
            .iter()
            .chain(runner.rep.result_mismatches.iter())
            .filter_map(|f| f.get("step").and_then(|s| s.as_u64()))
            .min()
            .unwrap_or(executed.len() as u64 - 1);
        let prefix: Vec<Op> = executed.iter().take(first_fail_step as usize + 1).cloned().collect();
        let (min_ops, trials) = minimize(&cfg, prefix, a.u64_or("minimize-budget", 400));
        minimized = json!({"trials": trials, "ops": min_ops});
    }

    let rep = &runner.rep;
    let by_kind: BTreeMap<_, _> = rep.by_kind.iter().map(|(k, v)| (*k, json!({"n": v.0, "ok": v.1}))).collect();
    let history_failed = history.get("failed").and_then(|x| x.as_u64()).unwrap_or(0);
    // 严格口径：restore 返回后“立刻”就必须对（stale_then_ok 也算不通过）。
    let pass = rep.tree_failures.is_empty() && rep.result_mismatches.is_empty() && rep.restore_fail == 0 && rep.restore_stale_then_ok == 0
        && history_failed == 0 && rep.cache_crosscheck_failures == 0;
    let out = json!({
        "tool": "rwbench difftest",
        "seed": seed, "ops_requested": n_ops, "ops_executed": rep.ops, "stopped_early": stopped_early,
        "subject": cfg.subject.to_string_lossy(), "reference": cfg.reference.to_string_lossy(),
        "fsync_writes": cfg.exec.fsync_writes, "perm_ops": a.flag("perm-ops"), "rename_flags": a.flag("rename-flags"),
        "pass": pass,
        "by_kind": by_kind,
        "light_checks": rep.light_checks, "full_checks": rep.full_checks,
        "result_mismatches": rep.result_mismatches.len(), "result_mismatch_samples": rep.result_mismatches.iter().take(12).collect::<Vec<_>>(),
        "tree_failures": rep.tree_failures,
        "unsupported_ops": rep.unsupported,
        "known_deviations": rep.known,
        "reference_resyncs": rep.resyncs,
        "tester_cache_crosscheck_failures": rep.cache_crosscheck_failures,
        "api": if cfg.api.is_some() { json!("ok") } else { api_note },
        "api_errors": rep.api_errors,
        "seq": {"first": rep.seq_first, "last": rep.seq_last, "regressions": rep.seq_regressions, "stalls_after_mutation": rep.seq_stalls},
        "history": history,
        "restore": {
            "ok": rep.restore_ok, "failed": rep.restore_fail,
            "correct_only_after_waiting_500ms": rep.restore_stale_then_ok,
            "mtime_restored": rep.restore_mtime_ok, "mtime_not_restored": rep.restore_mtime_bad,
            "dry_run_ok": rep.dryrun_ok, "dry_run_bad": rep.dryrun_bad,
            "details": rep.restores,
        },
        "minimized": minimized,
        "start_ms": start_ms, "secs": sw.secs(),
    });
    println!("{out}");
    if !pass {
        std::process::exit(1);
    }
}

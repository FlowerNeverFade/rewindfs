//! 时间旅行：时刻解析、差异比较、恢复、按操作者撤销。
//!
//! 这些功能都建立在 `state.rs` 的多版本结构之上，本身不保存任何额外数据：
//!
//! - **diff**：同时按“时刻 A”和“时刻 B”两种视角遍历同一棵树，逐项比较；
//! - **restore**：把某个路径（文件或整棵子树）变回它在某个时刻的样子。
//!   恢复本身是一个普通事务 —— 它只是让一批 inode 的新版本**引用**旧版本的块列表，
//!   不复制任何数据，所以恢复 1 GB 的文件和恢复 1 KB 的文件一样快；
//!   而且恢复之后还可以再“恢复到恢复之前”。
//! - **undo**：只撤销某个操作者（及其子进程）做过的改动，其他操作者同期的改动原样保留；
//!   如果别人后来又改过同一个对象，则跳过并报告冲突，绝不覆盖别人的工作。

use crate::fs::{join_path, Fs, Tx};
use crate::state::*;
use crate::types::*;
use std::collections::{HashMap, HashSet};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ChangeKind {
    Added,
    Deleted,
    Modified,
    Renamed,
    Type,
}

impl ChangeKind {
    pub fn as_str(self) -> &'static str {
        match self {
            ChangeKind::Added => "added",
            ChangeKind::Deleted => "deleted",
            ChangeKind::Modified => "modified",
            ChangeKind::Renamed => "renamed",
            ChangeKind::Type => "type",
        }
    }
}

#[derive(Clone, Debug)]
pub struct Change {
    pub path: String,
    pub change: ChangeKind,
    pub kind: Kind,
    pub from_path: Option<String>,
    pub size_from: u64,
    pub size_to: u64,
    pub(crate) ino: Ino,
}

#[derive(Clone, Debug, Default)]
pub struct DiffResult {
    pub from_seq: Seq,
    pub to_seq: Seq,
    pub changes: Vec<Change>,
    pub added: u64,
    pub deleted: u64,
    pub modified: u64,
    pub renamed: u64,
    pub bytes_delta: i64,
    pub truncated: bool,
}

#[derive(Clone, Debug, Default)]
pub struct RestoreResult {
    pub seq: Option<Seq>,
    pub at_seq: Seq,
    pub changes: Vec<Change>,
    pub files: u64,
    pub dirs: u64,
    pub deleted: u64,
    pub bytes: u64,
}

#[derive(Clone, Debug, Default)]
pub struct UndoResult {
    pub seq: Option<Seq>,
    /// 效果已被完全撤销（或本来就没有留下效果）的操作数。
    pub undone_ops: u64,
    /// 有一部分效果没能撤销的操作数（每一处都在 `conflicts` 里说明了原因）。
    pub skipped_ops: u64,
    pub changes: Vec<Change>,
    pub conflicts: Vec<(String, String)>,
}

// ───────────────────────────── 时刻解析 ─────────────────────────────

/// 公历日期 → 自 1970-01-01 起的天数（Howard Hinnant 的 days_from_civil 算法）。
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn parse_hms(s: &str) -> Option<i64> {
    let mut it = s.split(':');
    let h: i64 = it.next()?.parse().ok()?;
    let m: i64 = it.next()?.parse().ok()?;
    let sec: f64 = match it.next() {
        Some(x) => x.parse().ok()?,
        None => 0.0,
    };
    if it.next().is_some() || !(0..24).contains(&h) || !(0..60).contains(&m) || !(0.0..61.0).contains(&sec) {
        return None;
    }
    Some(h * 3600 * NS_PER_SEC + m * 60 * NS_PER_SEC + (sec * 1e9) as i64)
}

/// 解析 ISO 8601 时间（`YYYY-MM-DDTHH:MM[:SS]`，可带 `Z` 或 `±HH:MM`；不带时区按本地时区）。
fn parse_iso(s: &str, tz_offset_secs: i32) -> Option<TimeNs> {
    let (date, rest) = match s.find(['T', ' ']) {
        Some(i) => (&s[..i], &s[i + 1..]),
        None => (s, "00:00:00"),
    };
    let mut d = date.split('-');
    let y: i64 = d.next()?.parse().ok()?;
    let mo: i64 = d.next()?.parse().ok()?;
    let da: i64 = d.next()?.parse().ok()?;
    if d.next().is_some() || !(1..=12).contains(&mo) || !(1..=31).contains(&da) {
        return None;
    }
    let (time, offset) = if let Some(t) = rest.strip_suffix('Z') {
        (t, 0i64)
    } else if let Some(i) = rest.rfind(['+', '-']) {
        let sign = if rest.as_bytes()[i] == b'+' { 1 } else { -1 };
        let off = parse_hms(&rest[i + 1..])? / NS_PER_SEC;
        (&rest[..i], sign * off)
    } else {
        (rest, tz_offset_secs as i64)
    };
    let tod = parse_hms(time)?;
    Some(days_from_civil(y, mo, da) * 86_400 * NS_PER_SEC + tod - offset * NS_PER_SEC)
}

/// 解析形如 `30s` / `5m` / `2h` / `1d` / `250ms` 的时间长度。
pub fn parse_duration(s: &str) -> Option<i64> {
    let split = s.find(|c: char| !(c.is_ascii_digit() || c == '.'))?;
    let (num, unit) = s.split_at(split);
    let n: f64 = num.parse().ok()?;
    let mult = match unit {
        "ms" => 1e6,
        "s" | "sec" => 1e9,
        "m" | "min" => 60e9,
        "h" => 3600e9,
        "d" => 86_400e9,
        "w" => 7.0 * 86_400e9,
        _ => return None,
    };
    Some((n * mult) as i64)
}

impl Fs {
    /// 把“时刻”解析成 seq。支持：`now` / `head`、`@123`、纯数字（seq）、
    /// 相对时间（`30s`、`5m`、`2h`、`1d`）、ISO 时间、`HH:MM[:SS]`（今天）、标签名。
    pub fn resolve_when(&self, when: &str, now: TimeNs) -> Result<Seq> {
        let w = when.trim();
        let st = &self.st;
        let seq = if w.is_empty() || w == "now" || w == "head" {
            st.head
        } else if let Some(n) = w.strip_prefix('@') {
            n.parse::<Seq>().map_err(|_| FsError::with(Errno::EINVAL, format!("bad seq: {w}")))?
        } else if w.bytes().all(|b| b.is_ascii_digit()) {
            w.parse::<Seq>().map_err(|_| FsError::with(Errno::EINVAL, format!("bad seq: {w}")))?
        } else if let Some((s, _)) = st.tags.get(w) {
            *s
        } else if let Some(d) = parse_duration(w) {
            st.seq_at_time(now - d)
        } else if w.contains('-') && w.as_bytes()[0].is_ascii_digit() {
            let t = parse_iso(w, self.opts.tz_offset_secs).ok_or_else(|| FsError::with(Errno::EINVAL, format!("bad time: {w}")))?;
            st.seq_at_time(t)
        } else if let Some(tod) = parse_hms(w) {
            // 今天（本地时区）的这个时刻。
            let off = self.opts.tz_offset_secs as i64 * NS_PER_SEC;
            let day_ns = 86_400 * NS_PER_SEC;
            let local_midnight = (now + off).div_euclid(day_ns) * day_ns - off;
            st.seq_at_time(local_midnight + tod)
        } else {
            return Err(FsError::with(Errno::EINVAL, format!("cannot parse time point: {w}")));
        };
        if seq > st.head {
            return Err(FsError::with(Errno::EINVAL, format!("@{seq} is in the future (head is @{})", st.head)));
        }
        if seq < st.horizon {
            return Err(FsError::with(Errno::ESTALE, format!("history before @{} has been garbage-collected", st.horizon)));
        }
        Ok(seq)
    }

    // ───────────────────────────── diff ─────────────────────────────

    fn content_equal(a: &Content, b: &Content) -> bool {
        match (a, b) {
            (Content::None, Content::None) => true,
            (Content::Symlink(x), Content::Symlink(y)) => x == y,
            (Content::File(x), Content::File(y)) => {
                std::sync::Arc::ptr_eq(x, y)
                    || (x.regions.len() == y.regions.len()
                        && x.regions.iter().zip(&y.regions).all(|(p, q)| match (p, q) {
                            (None, None) => true,
                            (Some(p), Some(q)) => std::sync::Arc::ptr_eq(p, q) || p.chunks == q.chunks,
                            _ => false,
                        }))
            }
            _ => false,
        }
    }

    fn emit_subtree(&self, path: &str, ino: Ino, at: Option<Seq>, change: ChangeKind, out: &mut Vec<Change>) {
        let Ok(inode) = self.st.inode(ino) else { return };
        let Some(v) = inode.version_at(at) else { return };
        let (size_from, size_to) = if change == ChangeKind::Added { (0, v.size) } else { (v.size, 0) };
        out.push(Change { path: path.to_string(), change, kind: inode.kind, from_path: None, size_from, size_to, ino });
        if inode.kind == Kind::Dir {
            if let Ok(list) = self.st.list(ino, at) {
                for (name, child) in list {
                    self.emit_subtree(&join_path(path, &name), child, at, change, out);
                }
            }
        }
    }

    fn diff_node(&self, path: &str, a: Option<Ino>, b: Option<Ino>, from: Option<Seq>, to: Option<Seq>, out: &mut Vec<Change>) {
        match (a, b) {
            (None, None) => {}
            (Some(x), None) => self.emit_subtree(path, x, from, ChangeKind::Deleted, out),
            (None, Some(y)) => self.emit_subtree(path, y, to, ChangeKind::Added, out),
            (Some(x), Some(y)) => {
                let (Ok(ia), Ok(ib)) = (self.st.inode(x), self.st.inode(y)) else { return };
                let (Some(va), Some(vb)) = (ia.version_at(from), ib.version_at(to)) else { return };
                if ia.kind != ib.kind {
                    // 类型变了（比如文件变成了目录）：旧的整棵算删除，新的整棵算新增。
                    out.push(Change {
                        path: path.to_string(),
                        change: ChangeKind::Type,
                        kind: ib.kind,
                        from_path: None,
                        size_from: va.size,
                        size_to: vb.size,
                        ino: y,
                    });
                    for (inode, at, change) in [(ia, from, ChangeKind::Deleted), (ib, to, ChangeKind::Added)] {
                        if inode.kind == Kind::Dir {
                            if let Ok(list) = self.st.list(inode.ino, at) {
                                for (name, child) in list {
                                    self.emit_subtree(&join_path(path, &name), child, at, change, out);
                                }
                            }
                        }
                    }
                    return;
                }
                let meta_differs = va.attr.mode != vb.attr.mode || va.attr.uid != vb.attr.uid || va.attr.gid != vb.attr.gid;
                if ia.kind == Kind::Dir {
                    if meta_differs {
                        out.push(Change {
                            path: path.to_string(),
                            change: ChangeKind::Modified,
                            kind: Kind::Dir,
                            from_path: None,
                            size_from: 0,
                            size_to: 0,
                            ino: y,
                        });
                    }
                    let la = self.st.list(x, from).unwrap_or_default();
                    let lb = self.st.list(y, to).unwrap_or_default();
                    // 两个有序列表做归并。
                    let (mut i, mut j) = (0, 0);
                    while i < la.len() || j < lb.len() {
                        let ord = match (la.get(i), lb.get(j)) {
                            (Some(p), Some(q)) => p.0.cmp(&q.0),
                            (Some(_), None) => std::cmp::Ordering::Less,
                            _ => std::cmp::Ordering::Greater,
                        };
                        match ord {
                            std::cmp::Ordering::Less => {
                                self.diff_node(&join_path(path, &la[i].0), Some(la[i].1), None, from, to, out);
                                i += 1;
                            }
                            std::cmp::Ordering::Greater => {
                                self.diff_node(&join_path(path, &lb[j].0), None, Some(lb[j].1), from, to, out);
                                j += 1;
                            }
                            std::cmp::Ordering::Equal => {
                                self.diff_node(&join_path(path, &la[i].0), Some(la[i].1), Some(lb[j].1), from, to, out);
                                i += 1;
                                j += 1;
                            }
                        }
                    }
                } else {
                    let same = (x == y && va.seq == vb.seq) || (va.size == vb.size && !meta_differs && Self::content_equal(&va.content, &vb.content));
                    if !same {
                        out.push(Change {
                            path: path.to_string(),
                            change: ChangeKind::Modified,
                            kind: ib.kind,
                            from_path: None,
                            size_from: va.size,
                            size_to: vb.size,
                            ino: y,
                        });
                    }
                }
            }
        }
    }

    /// 把“同一个 inode 在一处被删、在另一处被加”合并成“重命名”。
    fn fold_renames(changes: Vec<Change>) -> Vec<Change> {
        let mut deleted_at: HashMap<Ino, usize> = HashMap::new();
        for (i, c) in changes.iter().enumerate() {
            if c.change == ChangeKind::Deleted {
                deleted_at.entry(c.ino).or_insert(i);
            }
        }
        let mut drop = vec![false; changes.len()];
        let mut out = changes.clone();
        for (i, c) in changes.iter().enumerate() {
            if c.change == ChangeKind::Added {
                if let Some(&d) = deleted_at.get(&c.ino) {
                    if !drop[d] {
                        drop[d] = true;
                        out[i].change = ChangeKind::Renamed;
                        out[i].from_path = Some(changes[d].path.clone());
                        out[i].size_from = changes[d].size_from;
                    }
                }
            }
        }
        out.into_iter().zip(drop).filter(|(_, d)| !d).map(|(c, _)| c).collect()
    }

    /// 比较 `path` 在两个时刻的状态（`None` = 现在）。
    pub fn diff(&self, from: Option<Seq>, to: Option<Seq>, path: &str, limit: usize) -> Result<DiffResult> {
        let a = self.st.resolve(path, from).ok();
        let b = self.st.resolve(path, to).ok();
        let mut raw = Vec::new();
        let norm = if path.is_empty() || path == "/" { "/".to_string() } else { format!("/{}", path.trim_matches('/')) };
        self.diff_node(&norm, a, b, from, to, &mut raw);
        let changes = Self::fold_renames(raw);
        let mut res = DiffResult { from_seq: from.unwrap_or(self.st.head), to_seq: to.unwrap_or(self.st.head), ..Default::default() };
        for c in &changes {
            match c.change {
                ChangeKind::Added => res.added += 1,
                ChangeKind::Deleted => res.deleted += 1,
                ChangeKind::Modified | ChangeKind::Type => res.modified += 1,
                ChangeKind::Renamed => res.renamed += 1,
            }
            res.bytes_delta += c.size_to as i64 - c.size_from as i64;
        }
        res.truncated = changes.len() > limit;
        res.changes = changes;
        res.changes.truncate(limit);
        Ok(res)
    }

    // ───────────────────────────── restore ─────────────────────────────

    /// 把 `path`（文件或整棵子树）恢复到 `at` 时刻的状态。
    pub fn restore(&mut self, ctx: &Ctx, path: &str, at: Seq, dry_run: bool) -> Result<RestoreResult> {
        if at > self.st.head {
            return err(Errno::EINVAL);
        }
        if at < self.st.horizon {
            return err(Errno::ESTALE);
        }
        let is_root = path.trim_matches('/').is_empty();
        let target = self.st.resolve(path, Some(at)).ok();
        let current = self.st.resolve(path, None).ok();
        if target.is_none() && current.is_none() {
            return Err(FsError::with(Errno::ENOENT, format!("{path} exists neither now nor at @{at}")));
        }
        // 将要发生的改动 = “现在 → 那个时刻”的差异。
        let d = self.diff(None, Some(at), path, usize::MAX)?;
        let mut res = RestoreResult { seq: None, at_seq: at, ..Default::default() };
        for c in &d.changes {
            match (c.change, c.kind) {
                (ChangeKind::Deleted, _) => res.deleted += 1,
                (_, Kind::Dir) => res.dirs += 1,
                _ => {
                    res.files += 1;
                    res.bytes += c.size_to;
                }
            }
        }
        res.changes = d.changes;
        if dry_run || res.changes.is_empty() {
            return Ok(res);
        }
        let (parent, name): (Ino, Vec<u8>) = if is_root {
            (0, Vec::new())
        } else {
            let (p, n) = self
                .st
                .resolve_parent(path, None)
                .map_err(|_| FsError::with(Errno::ENOENT, "the parent directory does not exist now; restore the parent directory instead"))?;
            (p, n.as_bytes().to_vec())
        };
        let norm = if is_root { "/".to_string() } else { format!("/{}", path.trim_matches('/')) };
        let bytes = res.bytes;
        let (_, seq) = self.txn(ctx, OpKind::Restore, |tx| {
            tx.sum = Summary::new(target.or(current).unwrap_or(0), norm);
            tx.sum.path2 = Some(format!("@{at}"));
            tx.sum.flags = FLAG_BY_RESTORE;
            tx.sum.bytes = bytes;
            if is_root {
                // 根目录本身不会消失：直接对它的每个子项做两遍处理。
                let mut names: Vec<Name> = tx.st.list(ROOT_INO, None)?.into_iter().map(|e| e.0).collect();
                for (n, _) in tx.st.list(ROOT_INO, Some(at))? {
                    if !names.contains(&n) {
                        names.push(n);
                    }
                }
                for n in &names {
                    let t = tx.st.lookup(ROOT_INO, n, Some(at)).ok();
                    restore_remove(tx, ROOT_INO, n, t, at)?;
                }
                for n in &names {
                    let t = tx.st.lookup(ROOT_INO, n, Some(at)).ok();
                    restore_create(tx, ROOT_INO, n, t, at)?;
                }
            } else {
                // 第一遍：删掉所有“那个时刻不该在这里”的东西；第二遍：把该在的放回来。
                // 分两遍是为了尽量复用原来的 inode（保住文件完整的版本历史）。
                restore_remove(tx, parent, &name, target, at)?;
                restore_create(tx, parent, &name, target, at)?;
            }
            Ok(())
        })?;
        res.seq = Some(seq);
        Ok(res)
    }

    // ───────────────────────────── undo ─────────────────────────────

    /// 撤销操作者 `actor`（`tree` 为真时包含其所有子进程）在 `(since, until]` 内的全部改动。
    ///
    /// 分两步：先在只读状态上**制定计划**（[`Fs::plan_undo`]），把所有做不到的部分
    /// 变成“冲突”剔除出去；再在一个事务里执行计划。`dry_run` 只做第一步。
    pub fn undo(&mut self, ctx: &Ctx, actor: ActorId, tree: bool, since: Option<Seq>, until: Option<Seq>, dry_run: bool) -> Result<UndoResult> {
        let st = &self.st;
        st.actor(actor).ok_or_else(|| FsError::with(Errno::ENOENT, format!("no such actor: {actor}")))?;
        let member: Vec<bool> = (0..st.actors.len() as ActorId).map(|i| i == actor || (tree && st.is_descendant(i, actor))).collect();
        self.undo_members(ctx, actor, &member, since, until, dry_run)
    }

    /// 撤销一组操作者（`member[id]` 为真的那些）在 `(since, until]` 内的全部改动。`label` 只用于操作日志里的说明。
    pub(crate) fn undo_members(
        &mut self,
        ctx: &Ctx,
        label: ActorId,
        member: &[bool],
        since: Option<Seq>,
        until: Option<Seq>,
        dry_run: bool,
    ) -> Result<UndoResult> {
        let plan = self.plan_undo(label, member, since, until)?;
        let mut res = UndoResult { seq: None, undone_ops: plan.undone_ops, skipped_ops: plan.skipped_ops, changes: plan.changes, conflicts: plan.conflicts };
        if dry_run || (plan.reverts.is_empty() && plan.unbinds.is_empty() && plan.dels.is_empty() && plan.binds.is_empty()) {
            return Ok(res);
        }
        let (label, n_ops, lo, hi) = (plan.label, plan.undone_ops, plan.lo, plan.hi);
        let (unbinds, dels, binds, reverts) = (plan.unbinds, plan.dels, plan.binds, plan.reverts);
        let (late, seq) = self.txn(ctx, OpKind::Undo, |tx| {
            tx.sum = Summary::new(0, format!("actor:{label}"));
            tx.sum.path2 = Some(format!("{n_ops} ops in (@{lo}, @{hi}]"));
            tx.sum.flags = FLAG_BY_RESTORE;
            let mut late: Vec<(String, String)> = Vec::new();
            // ① 先把“要搬回原处”的对象从现在的位置摘下来（目录连同里面的内容一起）。
            for u in &unbinds {
                if tx.st.lookup(u.dir, &u.name, None).ok() == Some(u.ino) {
                    tx.exec(Prim::Unlink { parent: u.dir, name: u.name.to_vec() })?;
                }
            }
            // ② 删除该操作者创建的对象：自底向上，反复扫描直到不再有进展（目录要等里面清空）。
            let mut pending: Vec<&NameOp> = dels.iter().collect();
            loop {
                let before = pending.len();
                let mut next = Vec::new();
                for d in pending {
                    if tx.st.lookup(d.dir, &d.name, None).ok() != Some(d.ino) {
                        continue;
                    }
                    let busy = tx.st.inodes.get(&d.ino).and_then(|i| i.dir.as_deref()).is_some_and(|dd| !dd.live.is_empty());
                    if busy {
                        next.push(d);
                    } else {
                        tx.exec(Prim::Unlink { parent: d.dir, name: d.name.to_vec() })?;
                    }
                }
                pending = next;
                if pending.len() == before || pending.is_empty() {
                    break;
                }
            }
            late.extend(pending.iter().map(|d| (d.path.clone(), "目录未能清空，已保留".to_string())));
            // ③ 把对象挂回原来的名字：自顶向下，父目录活着才能挂。
            let mut pending: Vec<&NameOp> = binds.iter().collect();
            loop {
                let before = pending.len();
                let mut next = Vec::new();
                for b in pending {
                    let parent_alive = b.dir == ROOT_INO || tx.st.inodes.get(&b.dir).is_some_and(|i| i.latest().nlink > 0);
                    let free = tx.st.lookup(b.dir, &b.name, None).is_err();
                    let dir_elsewhere = tx.st.inodes.get(&b.ino).is_some_and(|i| i.kind == Kind::Dir && i.latest().nlink > 0);
                    if parent_alive && free && !dir_elsewhere {
                        tx.exec(Prim::Link { parent: b.dir, name: b.name.to_vec(), ino: b.ino })?;
                    } else {
                        next.push(b);
                    }
                }
                pending = next;
                if pending.len() == before || pending.is_empty() {
                    break;
                }
            }
            late.extend(pending.iter().map(|b| (b.path.clone(), "无法放回原处".to_string())));
            // 兜底：计划保证不会走到这里；万一有对象被摘下来却没能挂回去，就放回它原来的位置，绝不留下孤儿。
            for u in &unbinds {
                let orphan = tx.st.inodes.get(&u.ino).is_some_and(|i| i.latest().nlink == 0);
                let parent_alive = u.dir == ROOT_INO || tx.st.inodes.get(&u.dir).is_some_and(|i| i.latest().nlink > 0);
                if orphan && parent_alive && tx.st.lookup(u.dir, &u.name, None).is_err() {
                    tx.exec(Prim::Link { parent: u.dir, name: u.name.to_vec(), ino: u.ino })?;
                }
            }
            // ④ 内容 / 属性回退：新版本直接引用基准版本的块列表。
            for (ino, base_seq) in reverts {
                tx.exec(Prim::CopyVersion { ino, from_ino: ino, from_seq: base_seq, meta: true })?;
            }
            Ok(late)
        })?;
        res.conflicts.extend(late);
        res.seq = Some(seq);
        Ok(res)
    }

    /// 制定撤销计划（只读）。
    ///
    /// 贯穿始终的一条规则：**只退到“别人最后留下的状态”为止**。撤销之后的每个对象，要么是它现在的样子，
    /// 要么是历史上真实出现过的某个状态 —— 绝不拼出一个从未存在过的状态，也绝不动别人的工作。
    ///
    /// 1. **内容**：现在的内容若是该操作者写的，就回退到它这一串连续改动开始之前的版本；
    ///    若是别人写的，就不动。无论哪种情况，如果该操作者更早的改动还压在别人的版本下面
    ///    （A→B→A 交错修改同一个文件），这部分撤销不了，如实报告为冲突。
    /// 2. **名字**：对每个目录项用同样的规则，得到“解除现在的绑定”和“恢复基准绑定”两类动作。
    /// 3. **可行性**：这些动作互相依赖（名字要先腾出来、父目录要还在、对象不能同时出现在两处）。
    ///    从“全部可行”出发，反复剔除条件不满足的动作，直到不动点 —— 剩下的动作保证可以全部执行，
    ///    被剔除的则作为冲突报告。这样无论情况多复杂，都不会出现“摘下来却挂不回去”的对象。
    /// 4. **兜底**：该操作者创建的对象，撤销之后如果还在，一定已经有一条冲突说明了原因。
    ///
    /// “压在下面的改动”只有在留下了痕迹时才报告：如果它之前的状态和撤销之后的状态一样
    /// （别人后来把它恢复了原样；或者两个进程先后创建又删除同一个锁文件），就没有什么可说的。
    ///
    /// 统计口径：`skipped_ops` 是“至少有一处效果没能撤销”的操作数，`undone_ops` 是其余的。
    fn plan_undo(&self, label: ActorId, member: &[bool], since: Option<Seq>, until: Option<Seq>) -> Result<UndoPlan> {
        let st = &self.st;
        let info = st.actor(label).ok_or_else(|| FsError::with(Errno::ENOENT, format!("no such actor: {label}")))?;
        let lo = since.unwrap_or(0).max(st.horizon);
        let hi = until.unwrap_or(st.head).min(st.head);
        let is_member = |a: ActorId| member.get(a as usize).copied().unwrap_or(false);
        // 某个 seq 的事务是否属于“要撤销的那批”。
        let is_ours = |seq: Seq| seq > lo && seq <= hi && st.actor_of_seq(seq).is_some_and(is_member);
        let actor_name =
            |seq: Seq| -> String { st.actor_of_seq(seq).and_then(|a| st.actor(a)).map(|a| format!("{}[{}]", a.comm, a.pid)).unwrap_or_else(|| "?".into()) };
        let alive = |ino: Ino| ino == ROOT_INO || st.inodes.get(&ino).is_some_and(|i| i.latest().nlink > 0);
        // 别人对这个对象的一次“表态”：改变了内容 / 属性的版本；或者一次明确指定了权限位 / 属主的 setattr ——
        // 哪怕值没有变。它之所以没变，可能正是因为该操作者先把它改成了那个值；撤销时越过它，就等于替别人反悔。
        let explicit_attrs = |seq: Seq| st.op(seq).is_some_and(|o| o.kind == OpKind::SetAttr && o.flags & FLAG_ATTRS != 0);
        // 这个 inode 是否被“别人”改过内容。
        let touched_by_others = |ino: Ino| -> Option<Seq> {
            let vs = &st.inodes.get(&ino)?.versions;
            (1..vs.len()).find(|&j| !is_ours(vs[j].seq) && (vs[j].data_differs(&vs[j - 1]) || explicit_attrs(vs[j].seq))).map(|j| vs[j].seq)
        };

        let total_ops = st.ops.iter().filter(|o| is_ours(o.seq)).count() as u64;
        let mut plan = UndoPlan {
            undone_ops: total_ops,
            skipped_ops: 0,
            reverts: Vec::new(),
            unbinds: Vec::new(),
            dels: Vec::new(),
            binds: Vec::new(),
            changes: Vec::new(),
            conflicts: Vec::new(),
            label: if info.pid == 0 { info.comm.clone() } else { format!("{}[{}]", info.comm, info.pid) },
            lo,
            hi,
        };
        if total_ops == 0 {
            return Ok(plan);
        }
        let mut inos: Vec<Ino> = st.inodes.keys().copied().collect();
        inos.sort_unstable();
        // 该操作者的、至少有一处效果没能撤销的操作（用来如实统计“到底撤销了多少”）。
        let mut skipped: HashSet<Seq> = HashSet::new();
        // 已经为它报告过冲突的对象（第 4 步检查“该操作者创建的对象有没有漏网的”时用）。
        let mut reported: HashSet<Ino> = HashSet::new();

        // ── 1. 内容 / 属性 ──
        // 规则：看“现在的内容是谁写出来的”。
        //   - 是别人（在我们之后）写的 → 我们的改动已被覆盖在下面，撤销会毁掉别人的工作：不动；
        //   - 是我们写的 → 回退到“我们这一串连续改动开始之前”的那个版本（别人留下的最后状态）。
        // 两种情况下，压在别人版本下面的、我们更早的改动都撤销不了：如实报告。
        for ino in &inos {
            let inode = &st.inodes[ino];
            let vs = &inode.versions;
            let ours = |i: usize| is_ours(vs[i].seq);
            let differs = |i: usize| vs[i].data_differs(&vs[i - 1]);
            // 一个“算数”的版本：改变了数据，或者是别人的一次明确表态（见上）。
            let counts = |i: usize| differs(i) || (!ours(i) && explicit_attrs(vs[i].seq));
            let created = ours(0);
            let foreign = (1..vs.len()).find(|&i| !ours(i) && counts(i));
            if created && !(foreign.is_some() && alive(*ino)) {
                continue; // 从头到尾只有该操作者动过它（或者它已经不在了）：整个对象交给下面的名字规则
            }
            let Some(last) = (1..vs.len()).rev().find(|&i| counts(i)) else { continue };
            // 末尾那一串属于我们的改动从哪里开始。现在的内容是别人写的 → 这一串是空的（first = last + 1）。
            let mut first = last + 1;
            if ours(last) {
                first = last;
                // 向前越过我们自己的改动（以及不改变内容的版本），找到这一串改动的起点。
                while first > 1 && (ours(first - 1) || !counts(first - 1)) {
                    first -= 1;
                }
            }
            // 撤销之后的内容 = vs[base]：别人留下的最后状态，或者我们动它之前的状态。
            let base = first - 1;
            let buried: Vec<usize> = (1..base).filter(|&i| ours(i) && differs(i)).collect();
            let path = st.path_of(*ino, None);
            if created {
                // 这个对象是该操作者创建的，但别人已经在里面留下了自己的工作：对象必须保留。
                let who = vs[foreign.unwrap_or(last)].seq;
                plan.conflicts.push((path.clone(), format!("由该操作者创建，但之后被 {} 修改过（@{who}），已保留", actor_name(who))));
                skipped.insert(vs[0].seq);
                skipped.extend(buried.iter().map(|&i| vs[i].seq));
                reported.insert(*ino);
            } else if let Some(&i0) = buried.first() {
                // 只有“我们第一次动它之前”和“撤销之后”不一样（按值比较），才说明我们的改动还留在里面；
                // 别人已经把它改回了原样的，没有什么可报告的。
                let (now, then) = (&vs[base], &vs[i0 - 1]);
                let same = now.size == then.size
                    && now.attr.mode == then.attr.mode
                    && now.attr.uid == then.attr.uid
                    && now.attr.gid == then.attr.gid
                    && Self::content_equal(&now.content, &then.content);
                if !same {
                    let why = if first <= last {
                        let b = (i0 + 1..=base).find(|&i| !ours(i) && counts(i)).unwrap_or(base);
                        format!(
                            "更早的修改（@{}）已被 {} 的修改（@{}）盖在下面，未撤销；只撤销了 @{} 之后的部分",
                            vs[i0].seq,
                            actor_name(vs[b].seq),
                            vs[b].seq,
                            vs[base].seq
                        )
                    } else {
                        format!("之后又被 {} 修改（@{}），已跳过", actor_name(vs[last].seq), vs[last].seq)
                    };
                    plan.conflicts.push((path.clone(), why));
                    skipped.extend(buried.iter().map(|&i| vs[i].seq));
                    reported.insert(*ino);
                }
            }
            let cur = vs.last().unwrap();
            if first <= last && cur.data_differs(&vs[base]) {
                plan.reverts.push((*ino, vs[base].seq));
                plan.changes.push(Change {
                    path,
                    change: ChangeKind::Modified,
                    kind: inode.kind,
                    from_path: None,
                    size_from: cur.size,
                    size_to: vs[base].size,
                    ino: *ino,
                });
            }
        }

        // ── 2. 名字 ──
        let mut removals: Vec<NameOp> = Vec::new();
        for dino in &inos {
            let Some(dir) = st.inodes[dino].dir.as_deref() else { continue };
            let mut names: Vec<&Name> = dir.live.keys().collect();
            names.extend(dir.dead.keys().filter(|n| !dir.live.contains_key(*n)));
            for name in names {
                // 这个名字的绑定历史：(ino, born, died)。
                let mut hist: Vec<(Ino, Seq, Seq)> = dir.dead.get(name).map(|l| l.iter().map(|e| (e.ino, e.born, e.died)).collect()).unwrap_or_default();
                let cur = dir.live.get(name).map(|e| {
                    hist.push((e.ino, e.born, SEQ_LIVE));
                    e.ino
                });
                let mut events: Vec<Seq> = hist.iter().flat_map(|b| [b.1, b.2]).filter(|s| *s != SEQ_LIVE).collect();
                events.sort_unstable();
                events.dedup();
                if !events.iter().any(|s| is_ours(*s)) {
                    continue;
                }
                // 某个事件发生之前，这个名字绑定着谁；以及那时它的路径。
                let bound_before = |e: Seq| hist.iter().find(|b| b.1 < e && b.2 >= e).map(|b| b.0);
                let path_then = |e: Seq| join_path(st.path_of(*dino, Some(e.saturating_sub(1))).trim_end_matches(" (deleted)"), name);
                // 同样的规则用在名字上：末尾那一串属于我们的变动可以撤销，回到别人最后留下的绑定；
                // 最后一次变动是别人做的 → 这一串是空的，名字保持现状。
                let run = events.iter().rev().take_while(|s| is_ours(**s)).count();
                let (kept, tail) = events.split_at(events.len() - run);
                let after = match tail.first() {
                    Some(&first) => bound_before(first),
                    None => cur,
                };
                // 压在别人的变动下面的、我们更早的变动。绑定是整体替换的，所以我们“绑上去”的东西不会残留在这个名字上；
                // 残留的只可能是“被我们从这里拿走的对象没有回来”。
                let buried: Vec<Seq> = kept.iter().copied().filter(|s| is_ours(*s)).collect();
                if let Some(&e0) = buried.first() {
                    let was = bound_before(e0);
                    if was.is_some() && was != after {
                        let by = kept.iter().copied().find(|s| *s > e0 && !is_ours(*s)).unwrap_or(e0);
                        let why = if tail.is_empty() {
                            format!("之后又被 {} 改动（@{by}），已跳过", actor_name(by))
                        } else {
                            format!("更早的改动（@{e0}）已被 {} 的改动（@{by}）盖在下面，未撤销", actor_name(by))
                        };
                        plan.conflicts.push((path_then(e0), why));
                        skipped.extend(buried.iter().copied());
                        reported.extend(was);
                    }
                }
                let Some(&first) = tail.first() else { continue };
                if cur == after {
                    continue;
                }
                if let Some(c) = cur {
                    removals.push(NameOp {
                        dir: *dino,
                        name: name.clone(),
                        ino: c,
                        path: join_path(&st.path_of(*dino, None), name),
                        seqs: tail.to_vec(),
                        active: true,
                    });
                }
                if let Some(b) = after {
                    plan.binds.push(NameOp { dir: *dino, name: name.clone(), ino: b, path: path_then(first), seqs: tail.to_vec(), active: true });
                }
            }
        }
        // 要解除的绑定分两类：对象会被挂回别处的（搬回去），和不再需要的（删除）。
        let rebound: HashSet<Ino> = plan.binds.iter().map(|b| b.ino).collect();
        let removed_names: HashSet<(Ino, Name)> = removals.iter().map(|r| (r.dir, r.name.clone())).collect();
        for r in removals {
            if rebound.contains(&r.ino) {
                plan.unbinds.push(r);
                continue;
            }
            let inode = &st.inodes[&r.ino];
            let created_by_us = is_ours(inode.versions[0].seq);
            // 该操作者给已有文件多加的一个硬链接：去掉这个名字，文件仍通过别的名字存活。
            let extra_link = inode.kind != Kind::Dir && inode.links.iter().any(|l| l.died == SEQ_LIVE && !removed_names.contains(&(l.parent, l.name.clone())));
            if created_by_us {
                if let Some(seq) = touched_by_others(r.ino) {
                    // 第 1 步已经为这个对象报告过的，不再重复。
                    if reported.insert(r.ino) {
                        plan.conflicts.push((r.path.clone(), format!("由该操作者创建，但之后被 {} 修改过（@{seq}），已保留", actor_name(seq))));
                    }
                    skipped.extend(r.seqs.iter().copied());
                    continue;
                }
            } else if !extra_link {
                plan.conflicts.push((r.path.clone(), "它原来的位置已被其他操作者改动，无法搬回，保留在当前位置".to_string()));
                skipped.extend(r.seqs.iter().copied());
                reported.insert(r.ino);
                continue;
            }
            plan.dels.push(r);
        }

        // ── 3. 可行性：迭代到不动点 ──
        loop {
            let mut changed = false;
            let mut vacated: HashMap<Ino, HashSet<Name>> = HashMap::new();
            for o in plan.dels.iter().chain(plan.unbinds.iter()).filter(|o| o.active) {
                vacated.entry(o.dir).or_default().insert(o.name.clone());
            }
            let is_vacated = |dir: Ino, name: &[u8]| vacated.get(&dir).is_some_and(|s| s.contains(name));
            let bound: HashSet<Ino> = plan.binds.iter().filter(|o| o.active).map(|o| o.ino).collect();
            let deleted: HashSet<Ino> = plan.dels.iter().filter(|o| o.active).map(|o| o.ino).collect();
            let unbound: HashSet<Ino> = plan.unbinds.iter().filter(|o| o.active).map(|o| o.ino).collect();

            // (a) 要删除的目录，里面必须能清空。
            for d in plan.dels.iter_mut().filter(|o| o.active) {
                if let Some(dd) = st.inodes[&d.ino].dir.as_deref() {
                    if dd.live.keys().any(|n| !is_vacated(d.ino, n)) {
                        d.active = false;
                        changed = true;
                        plan.conflicts.push((d.path.clone(), "目录里还有其他操作者创建的内容，已保留".to_string()));
                        skipped.extend(d.seqs.iter().copied());
                        reported.insert(d.ino);
                    }
                }
            }
            // (b) 要恢复的绑定：名字得空出来、父目录得还在、对象不能因此多出一个名字。
            // 每个对象在计划执行之后会有多少个名字：现有的 − 要摘掉的 + 要挂回的。
            let mut links_after: HashMap<Ino, i64> = HashMap::new();
            for o in plan.binds.iter().filter(|o| o.active) {
                *links_after.entry(o.ino).or_insert_with(|| st.inodes[&o.ino].links.iter().filter(|l| l.died == SEQ_LIVE).count() as i64) += 1;
            }
            for o in plan.dels.iter().chain(plan.unbinds.iter()).filter(|o| o.active) {
                if let Some(n) = links_after.get_mut(&o.ino) {
                    *n -= 1;
                }
            }
            for b in plan.binds.iter_mut().filter(|o| o.active) {
                let occupied = st.lookup(b.dir, &b.name, None).is_ok() && !is_vacated(b.dir, &b.name);
                let parent_ok = (alive(b.dir) && !deleted.contains(&b.dir)) || bound.contains(&b.dir);
                let inode = &st.inodes[&b.ino];
                let dir_elsewhere = inode.kind == Kind::Dir && alive(b.ino) && !unbound.contains(&b.ino);
                // 我们把它从这里拿走之后，别人又把它挪去了别处：它现在的名字不归我们管。再把它挂回这里，
                // 它就同时出现在两个地方（多出一个硬链接）—— 一个历史上从未有过的状态。留在别人放的地方。
                let first = b.seqs.first().copied().unwrap_or(0);
                let links_then = inode.links.iter().filter(|l| l.born < first && l.died >= first).count() as i64;
                let extra_name = inode.kind != Kind::Dir && links_after.get(&b.ino).copied().unwrap_or(0) > links_then;
                let why = if occupied {
                    "这个名字已被占用，无法放回".to_string()
                } else if !parent_ok {
                    "父目录已不存在，无法放回".to_string()
                } else if dir_elsewhere {
                    "该目录已存在于别处，无法放回".to_string()
                } else if extra_name {
                    format!("已被其他操作者移到别处（{}），保留在那里", st.path_of(b.ino, None))
                } else {
                    continue;
                };
                if let Some(n) = links_after.get_mut(&b.ino) {
                    *n -= 1;
                }
                b.active = false;
                changed = true;
                plan.conflicts.push((b.path.clone(), why));
                skipped.extend(b.seqs.iter().copied());
                reported.insert(b.ino);
            }
            // (c) 挂不回去的对象就不要摘下来。
            let still_bound: HashSet<Ino> = plan.binds.iter().filter(|o| o.active).map(|o| o.ino).collect();
            for u in plan.unbinds.iter_mut().filter(|o| o.active) {
                if !still_bound.contains(&u.ino) {
                    u.active = false;
                    changed = true;
                    skipped.extend(u.seqs.iter().copied());
                }
            }
            if !changed {
                break;
            }
        }
        plan.dels.retain(|o| o.active);
        plan.unbinds.retain(|o| o.active);
        plan.binds.retain(|o| o.active);

        // ── 4. 兜底：该操作者创建的对象，撤销之后如果还在，一定要有个说法 ──
        // 上面的规则只处理“我们动过的名字”。如果别人给我们创建的对象另起了一个名字（改名、硬链接），
        // 那个名字不归我们管，对象就会留下来 —— 这没有错，但必须告诉用户。
        let vacated: HashSet<(Ino, &[u8])> = plan.dels.iter().chain(plan.unbinds.iter()).map(|o| (o.dir, &o.name[..])).collect();
        let rebound: HashSet<Ino> = plan.binds.iter().map(|o| o.ino).collect();
        for ino in &inos {
            let inode = &st.inodes[ino];
            if !is_ours(inode.versions[0].seq) {
                continue;
            }
            let survives = rebound.contains(ino) || inode.links.iter().any(|l| l.died == SEQ_LIVE && !vacated.contains(&(l.parent, &l.name[..])));
            if survives && reported.insert(*ino) {
                plan.conflicts.push((st.path_of(*ino, None), "由该操作者创建，但其他操作者给了它别的名字（改名或硬链接），已保留".to_string()));
                skipped.extend(inode.versions.iter().map(|v| v.seq).filter(|s| is_ours(*s)));
            }
        }
        plan.skipped_ops = skipped.len() as u64;
        plan.undone_ops = total_ops.saturating_sub(plan.skipped_ops);

        // 汇总将要发生的改动（同一个 inode 一摘一挂 = 改名回去）。
        let mut raw: Vec<Change> = Vec::new();
        for o in plan.dels.iter().chain(plan.unbinds.iter()) {
            let inode = &st.inodes[&o.ino];
            raw.push(Change {
                path: o.path.clone(),
                change: ChangeKind::Deleted,
                kind: inode.kind,
                from_path: None,
                size_from: inode.latest().size,
                size_to: 0,
                ino: o.ino,
            });
        }
        for o in &plan.binds {
            let inode = &st.inodes[&o.ino];
            raw.push(Change {
                path: o.path.clone(),
                change: ChangeKind::Added,
                kind: inode.kind,
                from_path: None,
                size_from: 0,
                size_to: inode.latest().size,
                ino: o.ino,
            });
        }
        plan.changes.extend(Self::fold_renames(raw));
        Ok(plan)
    }
}

/// 目录项层面的一个动作：把 `dir` 中的 `name` 与 `ino` 解除 / 建立绑定。
struct NameOp {
    dir: Ino,
    name: Name,
    ino: Ino,
    /// 展示用的路径。
    path: String,
    /// 这个动作是为了撤销哪些操作（该操作者在这个名字上的末尾那一串变动）。
    seqs: Vec<Seq>,
    active: bool,
}

struct UndoPlan {
    undone_ops: u64,
    skipped_ops: u64,
    /// 内容回退：(inode, 基准版本的 seq)。
    reverts: Vec<(Ino, Seq)>,
    /// 摘下来、随后会挂回别处的绑定。
    unbinds: Vec<NameOp>,
    /// 直接删除的绑定（该操作者创建的对象）。
    dels: Vec<NameOp>,
    /// 要恢复的绑定。
    binds: Vec<NameOp>,
    changes: Vec<Change>,
    conflicts: Vec<(String, String)>,
    label: String,
    lo: Seq,
    hi: Seq,
}

/// 恢复的第一遍：移除“目标时刻不该出现在这里”的东西。
fn restore_remove(tx: &mut Tx, parent: Ino, name: &[u8], target: Option<Ino>, at: Seq) -> Result<()> {
    let Ok(cur) = tx.st.lookup(parent, name, None) else { return Ok(()) };
    if Some(cur) == target {
        // 还是同一个 inode：若是目录，向下逐项处理。
        if tx.st.inode(cur)?.kind == Kind::Dir {
            let children: Vec<Name> = tx.st.list(cur, None)?.into_iter().map(|e| e.0).collect();
            for c in children {
                let t = tx.st.lookup(cur, &c, Some(at)).ok();
                restore_remove(tx, cur, &c, t, at)?;
            }
        }
        return Ok(());
    }
    remove_subtree(tx, parent, name)
}

fn remove_subtree(tx: &mut Tx, parent: Ino, name: &[u8]) -> Result<()> {
    let ino = tx.st.lookup(parent, name, None)?;
    if tx.st.inode(ino)?.kind == Kind::Dir {
        let children: Vec<Name> = tx.st.list(ino, None)?.into_iter().map(|e| e.0).collect();
        for c in children {
            remove_subtree(tx, ino, &c)?;
        }
    }
    tx.exec(Prim::Unlink { parent, name: name.to_vec() })
}

/// 恢复的第二遍：把目标时刻存在的东西放回来，并把内容 / 属性调回那个时刻。
fn restore_create(tx: &mut Tx, parent: Ino, name: &[u8], target: Option<Ino>, at: Seq) -> Result<()> {
    let Some(t) = target else { return Ok(()) };
    let (kind, vs, live_nlink) = {
        let inode = tx.st.inode(t)?;
        let vs = inode.version_at(Some(at)).ok_or(FsError::new(Errno::ESTALE))?.clone();
        (inode.kind, vs, inode.latest().nlink)
    };
    let node = match tx.st.lookup(parent, name, None) {
        Ok(cur) => cur, // 第一遍保证了这里只可能是 t 本身
        Err(_) => {
            if live_nlink == 0 || (kind != Kind::Dir && vs.nlink >= 2) {
                // inode 已无人引用（或当时本来就是硬链接）：直接把原 inode 挂回来，版本历史得以延续。
                tx.exec(Prim::Link { parent, name: name.to_vec(), ino: t })?;
                t
            } else {
                // 原 inode 现在还活在别处（比如被移走了）：这里放一份独立的副本（只复制引用，不复制数据）。
                let n = tx.st.next_ino;
                let target_bytes = match &vs.content {
                    Content::Symlink(s) => Some(s.to_vec()),
                    _ => None,
                };
                tx.exec(Prim::NewInode { ino: n, kind, attr: vs.attr, target: target_bytes })?;
                tx.exec(Prim::Link { parent, name: name.to_vec(), ino: n })?;
                if kind == Kind::File {
                    tx.exec(Prim::CopyVersion { ino: n, from_ino: t, from_seq: at, meta: true })?;
                }
                n
            }
        }
    };
    if node == t {
        let vl = tx.st.inode(t)?.latest().clone();
        if vl.seq != vs.seq {
            if kind == Kind::Dir {
                if vl.attr.mode != vs.attr.mode || vl.attr.uid != vs.attr.uid || vl.attr.gid != vs.attr.gid {
                    tx.exec(Prim::SetAttr { ino: t, mode: Some(vs.attr.mode), uid: Some(vs.attr.uid), gid: Some(vs.attr.gid), atime: None, mtime: None })?;
                }
            } else if vl.data_differs(&vs) || vl.attr.mtime != vs.attr.mtime {
                tx.exec(Prim::CopyVersion { ino: t, from_ino: t, from_seq: at, meta: true })?;
            }
        }
    }
    if kind == Kind::Dir {
        let children = tx.st.list(t, Some(at))?;
        for (c, cino) in children {
            restore_create(tx, node, &c, Some(cino), at)?;
        }
        // 放回子项会刷新目录的 mtime；最后把它调回当时的值。
        if tx.st.inode(node)?.latest().attr.mtime != vs.attr.mtime {
            tx.exec(Prim::SetAttr { ino: node, mode: None, uid: None, gid: None, atime: None, mtime: Some(vs.attr.mtime) })?;
        }
    }
    Ok(())
}

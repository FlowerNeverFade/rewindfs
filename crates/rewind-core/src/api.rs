//! JSON API：命令行、HTTP 仪表盘、WebAssembly 演示共用的同一个分发器。
//!
//! 统一形式：`call(method, params) → result`，契约见 `docs/SPEC.md` 第 4 节。
//!
//! - 只读方法（[`call_read`]）只需要 `&Fs`，宿主可以在读锁下并发执行；
//! - 变更方法（[`call_write`]）需要 `&mut Fs`；
//! - `fs.*` / `sim.*` 是演示与仿真专用的：浏览器里没有 FUSE，文件操作只能走 API。
//!   真实挂载时这些方法默认被拒绝（`EPERM`），因为真实的文件操作应当经过 FUSE。

use crate::cdc::{self, ChunkParams};
use crate::fs::{join_path, Fs, SetAttr, Stat};
use crate::guardian::{Alert, GuardMode};
use crate::state::*;
use crate::timetravel::{Change, UndoResult};
use crate::types::*;
use crate::wbuf::WriteBuf;
use crate::REGION_SIZE;
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, BTreeSet, HashSet};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ApiMode {
    /// 真实挂载：由 FUSE 守护进程托管。
    Live,
    /// 浏览器 / 仿真：纯内存，时钟与进程都是模拟的。
    Wasm,
}

/// API 调用的环境：当前时间、默认操作者，以及宿主提供的附加信息。
pub struct ApiEnv {
    pub mode: ApiMode,
    pub now: TimeNs,
    /// 变更方法未指定 `actor` 时使用的操作者。
    pub actor: ActorId,
    pub uid: u32,
    pub gid: u32,
    /// 是否允许 `fs.*`（真实挂载下默认不允许）。
    pub allow_fs: bool,
    /// 并入 `info` 结果的附加字段（挂载点、数据目录等）。
    pub info: Map<String, Value>,
    /// 并入 `stats` 结果的 `perf` 字段（各 FUSE 操作的时延分布）。
    pub perf: Option<Value>,
    pub next_pid: u32,
}

impl ApiEnv {
    pub fn new(mode: ApiMode, now: TimeNs) -> ApiEnv {
        ApiEnv { mode, now, actor: 0, uid: 1000, gid: 1000, allow_fs: mode == ApiMode::Wasm, info: Map::new(), perf: None, next_pid: 1000 }
    }
    fn ctx(&self, actor: Option<ActorId>) -> Ctx {
        Ctx::new(self.now, actor.unwrap_or(self.actor)).with_ids(self.uid, self.gid)
    }
}

/// 该方法是否会修改文件系统（宿主据此决定拿读锁还是写锁）。
pub fn is_mutating(method: &str) -> bool {
    matches!(method, "restore" | "undo" | "tag" | "gc" | "checkpoint" | "sync" | "guardian.release" | "guardian.rollback" | "guardian.config" | "actor.label")
        || method.starts_with("fs.")
        || method.starts_with("sim.")
}

/// 处理一条 `{"method": ..., "params": ...}` 请求，返回 `{"ok": ...}` 响应文本。
pub fn handle_request(fs: &mut Fs, env: &mut ApiEnv, request: &str) -> String {
    let out = (|| -> Result<Value> {
        let req: Value = serde_json::from_str(request).map_err(|e| FsError::with(Errno::EINVAL, format!("bad request JSON: {e}")))?;
        let method = req.get("method").and_then(Value::as_str).ok_or_else(|| FsError::with(Errno::EINVAL, "missing `method`"))?;
        let null = Value::Null;
        call(fs, env, method, req.get("params").unwrap_or(&null))
    })();
    respond(out)
}

pub fn respond(out: Result<Value>) -> String {
    match out {
        Ok(v) => json!({"ok": true, "result": v}).to_string(),
        Err(e) => json!({"ok": false, "error": {"code": e.errno.name(), "message": e.message()}}).to_string(),
    }
}

pub fn call(fs: &mut Fs, env: &mut ApiEnv, method: &str, params: &Value) -> Result<Value> {
    if is_mutating(method) {
        call_write(fs, env, method, params)
    } else {
        call_read(fs, env, method, params)
    }
}

// ───────────────────────────── 参数与编码辅助 ─────────────────────────────

fn ms(t: TimeNs) -> i64 {
    t.div_euclid(NS_PER_MS)
}
fn round(x: f32, digits: i32) -> f64 {
    let m = 10f64.powi(digits);
    (x as f64 * m).round() / m
}
fn einval(msg: impl Into<String>) -> FsError {
    FsError::with(Errno::EINVAL, msg.into())
}
fn p_str<'a>(p: &'a Value, key: &str) -> Result<&'a str> {
    p.get(key).and_then(Value::as_str).ok_or_else(|| einval(format!("missing string parameter `{key}`")))
}
fn p_opt_str<'a>(p: &'a Value, key: &str) -> Option<&'a str> {
    p.get(key).and_then(Value::as_str)
}
fn p_opt_u64(p: &Value, key: &str) -> Option<u64> {
    p.get(key).and_then(Value::as_u64)
}
fn p_bool(p: &Value, key: &str, default: bool) -> bool {
    p.get(key).and_then(Value::as_bool).unwrap_or(default)
}
fn p_actor(p: &Value) -> Option<ActorId> {
    p_opt_u64(p, "actor").map(|a| a as ActorId)
}
fn lossy(name: &[u8]) -> String {
    String::from_utf8_lossy(name).into_owned()
}

/// 规范化路径：以 `/` 开头，去掉多余的 `/`、`.`，按字面解析 `..`。
pub fn norm_path(p: &str) -> String {
    let mut parts: Vec<&str> = Vec::new();
    for c in p.split('/') {
        match c {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            c => parts.push(c),
        }
    }
    let mut s = String::with_capacity(p.len() + 1);
    for c in &parts {
        s.push('/');
        s.push_str(c);
    }
    if s.is_empty() {
        s.push('/');
    }
    s
}

fn split_parent(path: &str) -> Result<(&str, &str)> {
    let i = path.rfind('/').ok_or_else(|| einval("path must be absolute"))?;
    let name = &path[i + 1..];
    if name.is_empty() {
        return Err(einval("path has no final component"));
    }
    Ok((if i == 0 { "/" } else { &path[..i] }, name))
}

fn p_when(fs: &Fs, env: &ApiEnv, p: &Value, key: &str) -> Result<Option<Seq>> {
    match p.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(n)) => {
            let seq = n.as_u64().ok_or_else(|| einval(format!("`{key}` must be a non-negative integer or a string")))?;
            fs.resolve_when(&format!("@{seq}"), env.now).map(Some)
        }
        Some(Value::String(s)) => fs.resolve_when(s, env.now).map(Some),
        _ => Err(einval(format!("`{key}` must be a seq number or a time string"))),
    }
}

/// 把“可选的时刻”变成 (查询用的 at, 回报给调用方的 seq)。等于 head 的时刻按“现在”处理，走快路径。
fn at_of(fs: &Fs, w: Option<Seq>) -> (Option<Seq>, Seq) {
    match w {
        Some(s) if s < fs.head() => (Some(s), s),
        _ => (None, fs.head()),
    }
}

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

pub fn base64_encode(data: &[u8]) -> String {
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for c in data.chunks(3) {
        let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
        out.push(B64[(n >> 18) as usize & 63] as char);
        out.push(B64[(n >> 12) as usize & 63] as char);
        out.push(if c.len() > 1 { B64[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if c.len() > 2 { B64[n as usize & 63] as char } else { '=' });
    }
    out
}

pub fn base64_decode(s: &str) -> Result<Vec<u8>> {
    let mut out = Vec::with_capacity(s.len() / 4 * 3);
    let (mut acc, mut bits) = (0u32, 0u32);
    for b in s.bytes() {
        let v = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' | b'\n' | b'\r' | b' ' => continue,
            _ => return Err(einval("invalid base64")),
        };
        acc = acc << 6 | v as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
        }
    }
    Ok(out)
}

fn attr_json(s: &Stat) -> Value {
    json!({
        "ino": s.ino, "kind": s.kind.as_str(), "size": s.size, "mode": s.attr.mode,
        "uid": s.attr.uid, "gid": s.attr.gid, "nlink": s.nlink,
        "mtime_ms": ms(s.attr.mtime), "ctime_ms": ms(s.attr.ctime), "versions": s.versions,
    })
}

fn actor_json(fs: &Fs, env: &ApiEnv, a: &ActorInfo) -> Value {
    let root = fs.st.root_of(a.id);
    let stat = fs.st.actor_stats.get(a.id as usize).copied().unwrap_or_default();
    json!({
        "id": a.id, "pid": a.pid, "comm": a.comm, "exe": a.exe, "cmdline": a.cmdline,
        "parent": a.parent, "root": root, "label": a.label, "start_ms": a.start_ms,
        "frozen": fs.is_frozen(a.id), "ops": stat.ops, "bytes_written": stat.bytes_written,
        "score": round(fs.guard.score_of(root, env.now), 2),
    })
}

/// 一批操作涉及到的操作者（连同它们的祖先，便于前端画进程树）。
fn actors_for(fs: &Fs, env: &ApiEnv, ids: impl Iterator<Item = ActorId>) -> Value {
    let mut set = BTreeSet::new();
    for a in ids {
        let mut cur = Some(a);
        while let Some(c) = cur {
            if !set.insert(c) {
                break;
            }
            cur = fs.st.actor(c).and_then(|x| x.parent);
        }
    }
    let mut m = Map::new();
    for id in set {
        if let Some(a) = fs.st.actor(id) {
            m.insert(id.to_string(), actor_json(fs, env, a));
        }
    }
    Value::Object(m)
}

fn op_json(o: &OpRec) -> Value {
    let mut m = Map::new();
    m.insert("seq".into(), json!(o.seq));
    m.insert("time_ms".into(), json!(ms(o.time)));
    m.insert("actor".into(), json!(o.actor));
    m.insert("kind".into(), json!(o.kind.as_str()));
    m.insert("ino".into(), json!(o.ino));
    m.insert("path".into(), json!(&*o.path));
    if let Some(p2) = &o.path2 {
        m.insert("path2".into(), json!(&**p2));
    }
    m.insert("size_before".into(), json!(o.size_before));
    m.insert("size_after".into(), json!(o.size_after));
    m.insert("bytes".into(), json!(o.bytes));
    m.insert("new_bytes".into(), json!(o.new_bytes));
    if let Some(e) = entropy_from_u8(o.entropy) {
        m.insert("entropy".into(), json!(round(e, 2)));
    }
    if let Some(s) = ratio_from_u8(o.shared) {
        m.insert("shared".into(), json!(round(s, 3)));
    }
    let mut flags = Vec::new();
    if o.flags & FLAG_PARTIAL != 0 {
        flags.push("partial");
    }
    if o.flags & FLAG_SUSPICIOUS != 0 {
        flags.push("suspicious");
    }
    if o.flags & FLAG_BY_RESTORE != 0 {
        flags.push("by-restore");
    }
    m.insert("flags".into(), json!(flags));
    Value::Object(m)
}

fn change_json(c: &Change) -> Value {
    json!({
        "path": c.path, "change": c.change.as_str(), "kind": c.kind.as_str(),
        "from_path": c.from_path, "size_from": c.size_from, "size_to": c.size_to,
    })
}

fn alert_json(a: &Alert) -> Value {
    json!({
        "id": a.id, "time_ms": ms(a.time), "kind": a.kind.as_str(), "actor": a.actor,
        "score": round(a.score, 2), "files": a.files, "first_seq": a.first_seq, "last_seq": a.last_seq,
        "sample_paths": a.sample_paths, "reasons": a.reasons, "state": a.state.as_str(),
    })
}

fn guard_json(fs: &Fs) -> Value {
    let c = &fs.guard.cfg;
    json!({
        "window_ms": c.window_ms, "threshold": round(c.threshold, 2), "min_files": c.min_files,
        "entropy_high": round(c.entropy_high, 2), "entropy_low": round(c.entropy_low, 2), "mass_delete": c.mass_delete,
    })
}

fn alerts_json(fs: &Fs) -> Value {
    let all = fs.guard.alerts();
    let skip = all.len().saturating_sub(50);
    Value::Array(all[skip..].iter().map(alert_json).collect())
}

fn undo_json(r: &UndoResult) -> Value {
    json!({
        "seq": r.seq, "undone_ops": r.undone_ops, "skipped_ops": r.skipped_ops,
        "changes": r.changes.iter().map(change_json).collect::<Vec<_>>(),
        "conflicts": r.conflicts.iter().map(|(p, why)| json!({"path": p, "reason": why})).collect::<Vec<_>>(),
    })
}

fn path_matches(path: &str, prefix: &str) -> bool {
    prefix == "/" || path == prefix || (path.starts_with(prefix) && path.as_bytes().get(prefix.len()) == Some(&b'/'))
}

// ───────────────────────────── 只读方法 ─────────────────────────────

pub fn call_read(fs: &Fs, env: &ApiEnv, method: &str, p: &Value) -> Result<Value> {
    let st = &fs.st;
    match method {
        "info" => {
            let c = &fs.opts.chunk;
            let mut m = Map::new();
            m.insert("name".into(), json!("RewindFS"));
            m.insert("version".into(), json!(crate::VERSION));
            m.insert("mode".into(), json!(if env.mode == ApiMode::Live { "live" } else { "wasm" }));
            m.insert("now_ms".into(), json!(ms(env.now)));
            m.insert("head_seq".into(), json!(st.head));
            m.insert("horizon_seq".into(), json!(st.horizon));
            m.insert(
                "config".into(),
                json!({
                    "region_size": REGION_SIZE, "chunk_min": c.min, "chunk_avg": c.avg, "chunk_max": c.max,
                    "codec": if fs.opts.compress { "lz4" } else { "none" }, "guard_mode": fs.guard.mode.as_str(),
                }),
            );
            for (k, v) in &env.info {
                m.insert(k.clone(), v.clone());
            }
            Ok(Value::Object(m))
        }
        "stats" => {
            let s = fs.store.stats();
            let (mut inodes_live, mut files_live, mut dirs_live, mut live_bytes) = (0u64, 0u64, 0u64, 0u64);
            for inode in st.inodes.values() {
                let v = inode.latest();
                if v.nlink == 0 {
                    continue;
                }
                inodes_live += 1;
                match inode.kind {
                    Kind::File => {
                        files_live += 1;
                        live_bytes += v.size;
                    }
                    Kind::Dir => dirs_live += 1,
                    _ => {}
                }
            }
            let ratio = |a: u64, b: u64| if b == 0 { 1.0 } else { (a as f64 / b as f64 * 1000.0).round() / 1000.0 };
            let mut m = json!({
                "head_seq": st.head,
                "inodes_live": inodes_live, "files_live": files_live, "dirs_live": dirs_live,
                "versions_total": st.versions_total, "ops_total": st.head, "actors_total": st.actors.len(),
                "logical_live_bytes": live_bytes,
                "logical_history_bytes": st.history_bytes,
                "unique_bytes": s.unique_bytes,
                "stored_bytes": s.stored_bytes,
                "chunks": s.chunks,
                "dedup_ratio": ratio(st.history_bytes, s.unique_bytes),
                "compression_ratio": ratio(s.unique_bytes, s.stored_bytes),
                "overall_ratio": ratio(st.history_bytes, s.stored_bytes),
                "journal_bytes": fs.journal_bytes(),
                "cache": {"hits": s.cache_hits, "misses": s.cache_misses, "bytes": s.cache_bytes},
                "chunk_size_hist": s.size_hist,
            });
            if let Some(perf) = &env.perf {
                m["perf"] = perf.clone();
            }
            Ok(m)
        }
        "resolve" => {
            let seq = p_when(fs, env, p, "when")?.unwrap_or(st.head);
            Ok(json!({"seq": seq, "time_ms": ms(st.time_of_seq(seq))}))
        }
        "stat" => {
            let path = norm_path(p_str(p, "path")?);
            let (at, seq) = at_of(fs, p_when(fs, env, p, "at")?);
            match st.resolve(&path, at) {
                Ok(ino) => {
                    let s = fs.stat(ino, at)?;
                    let mut m = json!({"exists": true, "seq": seq, "path": path, "attr": attr_json(&s)});
                    if s.kind == Kind::Symlink {
                        m["target"] = json!(lossy(&fs.readlink(ino, at)?));
                    }
                    Ok(m)
                }
                Err(e) if e.errno == Errno::ENOENT => Ok(json!({"exists": false, "seq": seq, "path": path})),
                Err(e) => Err(e),
            }
        }
        "tree" => {
            let path = norm_path(p_opt_str(p, "path").unwrap_or("/"));
            let (at, seq) = at_of(fs, p_when(fs, env, p, "at")?);
            let dir = st.resolve(&path, at)?;
            let items = fs.readdir(dir, at)?;
            let mut entries: Vec<(String, Value)> = Vec::with_capacity(items.len());
            match p.get("compare") {
                None | Some(Value::Null) => {
                    for it in items {
                        let s = fs.stat(it.ino, at)?;
                        entries.push((lossy(&it.name), json!({"name": lossy(&it.name), "attr": attr_json(&s)})));
                    }
                }
                Some(_) => {
                    let (cat, _) = at_of(fs, p_when(fs, env, p, "compare")?);
                    let cmap: BTreeMap<Name, Ino> = st.resolve(&path, cat).ok().and_then(|d| st.list(d, cat).ok()).unwrap_or_default().into_iter().collect();
                    let mut seen: BTreeSet<Name> = BTreeSet::new();
                    for it in items {
                        seen.insert(it.name.clone());
                        let s = fs.stat(it.ino, at)?;
                        let status = if !cmap.contains_key(&it.name) {
                            "added"
                        } else {
                            let d = fs.diff(cat, at, &join_path(&path, &it.name), 1)?;
                            if d.changes.is_empty() {
                                "same"
                            } else {
                                "modified"
                            }
                        };
                        entries.push((lossy(&it.name), json!({"name": lossy(&it.name), "attr": attr_json(&s), "status": status})));
                    }
                    for (name, ino) in &cmap {
                        if !seen.contains(name) {
                            if let Ok(s) = fs.stat(*ino, cat) {
                                entries.push((lossy(name), json!({"name": lossy(name), "attr": attr_json(&s), "status": "deleted"})));
                            }
                        }
                    }
                    entries.sort_by(|a, b| a.0.cmp(&b.0));
                }
            }
            Ok(json!({"seq": seq, "path": path, "entries": entries.into_iter().map(|e| e.1).collect::<Vec<_>>()}))
        }
        "read" => {
            let path = norm_path(p_str(p, "path")?);
            let (at, seq) = at_of(fs, p_when(fs, env, p, "at")?);
            let ino = st.resolve(&path, at)?;
            let s = fs.stat(ino, at)?;
            let offset = p_opt_u64(p, "offset").unwrap_or(0);
            let length = p_opt_u64(p, "length").unwrap_or(65_536).min(1 << 20) as usize;
            let mut buf = match s.kind {
                Kind::Dir => return err(Errno::EISDIR),
                Kind::Symlink => fs.readlink(ino, at)?.to_vec(),
                _ => {
                    let mut b = vec![0u8; length];
                    let n = fs.read(ino, at, offset, &mut b)?;
                    b.truncate(n);
                    b
                }
            };
            // 读取范围可能把一个多字节字符切成两半：只要问题仅在末尾，就退回到完整字符处。
            let mut is_text = !buf.contains(&0);
            if is_text {
                if let Err(e) = std::str::from_utf8(&buf) {
                    if e.error_len().is_none() && e.valid_up_to() > 0 {
                        buf.truncate(e.valid_up_to());
                    } else {
                        is_text = false;
                    }
                }
            }
            let mut m = json!({
                "seq": seq, "size": s.size, "offset": offset, "length": buf.len(),
                "binary": !is_text, "eof": offset + buf.len() as u64 >= s.size,
            });
            if is_text {
                m["text"] = json!(String::from_utf8(buf).unwrap_or_default());
            } else {
                m["base64"] = json!(base64_encode(&buf));
            }
            Ok(m)
        }
        "versions" => {
            let asked = p_opt_str(p, "path").map(norm_path);
            let ino = match (p_opt_u64(p, "ino"), &asked) {
                (Some(i), _) => i,
                (None, Some(path)) => match st.resolve(path, None) {
                    Ok(i) => i,
                    // 现在已经不存在：回到它最后一次出现在操作日志里的那个 inode。
                    Err(_) => st.ops.iter().rev().find(|o| o.ino != 0 && &*o.path == path.as_str()).map(|o| o.ino).ok_or(FsError::new(Errno::ENOENT))?,
                },
                (None, None) => return Err(einval("need `path` or `ino`")),
            };
            let inode = st.inode(ino)?;
            let versions: Vec<Value> = inode
                .versions
                .iter()
                .map(|v| {
                    let mut m = json!({
                        "seq": v.seq, "time_ms": ms(v.time), "actor": v.actor, "kind": v.op.as_str(), "size": v.size,
                        "chunks": v.content.file_map().map(|m| m.chunk_count()).unwrap_or(0),
                        "new_bytes": st.op(v.seq).filter(|o| o.ino == ino).map(|o| o.new_bytes).unwrap_or(0),
                        "exists": v.nlink > 0,
                    });
                    if let Some(e) = entropy_from_u8(v.entropy) {
                        m["entropy"] = json!(round(e, 2));
                    }
                    m
                })
                .collect();
            let actors = actors_for(fs, env, inode.versions.iter().map(|v| v.actor));
            // 一个 inode 可能有多个名字（硬链接）：按调用方问的那个名字回答。
            let path = asked.unwrap_or_else(|| st.path_of(ino, None));
            Ok(json!({"ino": ino, "kind": inode.kind.as_str(), "path": path, "versions": versions, "actors": actors}))
        }
        "chunks" => {
            let path = norm_path(p_str(p, "path")?);
            let (at, seq) = at_of(fs, p_when(fs, env, p, "at")?);
            let ino = st.resolve(&path, at)?;
            let inode = st.inode(ino)?;
            let v = inode.version_at(at).ok_or(FsError::new(Errno::ENOENT))?;
            let map = v.content.file_map().ok_or_else(|| einval("not a regular file"))?;
            // “上一个版本”：内容与当前不同的最近一个更早的版本。
            let idx = inode.versions.partition_point(|x| x.seq <= v.seq) - 1;
            let prev: HashSet<Hash> = inode.versions[..idx]
                .iter()
                .rev()
                .find(|x| !x.content.same(&v.content))
                .and_then(|x| x.content.file_map())
                .map(|m| m.regions.iter().flatten().flat_map(|r| r.chunks.iter().map(|c| c.hash)).collect())
                .unwrap_or_default();
            const LIMIT: usize = 4096;
            let mut chunks = Vec::new();
            let mut total = 0usize;
            for (ri, r) in map.regions.iter().enumerate() {
                let Some(r) = r else { continue };
                for (ci, c) in r.chunks.iter().enumerate() {
                    total += 1;
                    if chunks.len() < LIMIT {
                        chunks.push(json!({
                            "offset": ri as u64 * REGION_SIZE as u64 + r.start_of(ci) as u64,
                            "len": c.len, "hash": c.hash.short(),
                            "stored_len": fs.store.stored_len(&c.hash).unwrap_or(0),
                            "shared": prev.contains(&c.hash),
                        }));
                    }
                }
            }
            Ok(json!({"seq": seq, "size": v.size, "regions": map.regions.len(), "total_chunks": total, "truncated": total > LIMIT, "chunks": chunks}))
        }
        "log" => {
            let limit = p_opt_u64(p, "limit").unwrap_or(200).min(5000) as usize;
            let before = p_opt_u64(p, "before_seq");
            let after = p_opt_u64(p, "after_seq");
            let prefix = p_opt_str(p, "path").map(norm_path);
            let actor = p_actor(p);
            let tree = p_bool(p, "tree", false);
            let kinds: Option<Vec<OpKind>> =
                p.get("kinds").and_then(Value::as_array).map(|a| a.iter().filter_map(|k| k.as_str().and_then(OpKind::parse)).collect());
            let mut ops = Vec::new();
            let mut ids = Vec::new();
            for o in st.ops.iter().rev() {
                if before.is_some_and(|b| o.seq >= b) {
                    continue;
                }
                if after.is_some_and(|a| o.seq <= a) || ops.len() >= limit {
                    break;
                }
                if let Some(pre) = &prefix {
                    if !path_matches(&o.path, pre) && !o.path2.as_deref().is_some_and(|p2| path_matches(p2, pre)) {
                        continue;
                    }
                }
                if let Some(a) = actor {
                    if o.actor != a && !(tree && st.is_descendant(o.actor, a)) {
                        continue;
                    }
                }
                if kinds.as_ref().is_some_and(|k| !k.contains(&o.kind)) {
                    continue;
                }
                ids.push(o.actor);
                ops.push(op_json(o));
            }
            Ok(json!({"head_seq": st.head, "ops": ops, "actors": actors_for(fs, env, ids.into_iter())}))
        }
        "events" => {
            let since = p_opt_u64(p, "since_seq").unwrap_or(0).max(st.ops_base);
            let limit = p_opt_u64(p, "limit").unwrap_or(500).min(5000) as usize;
            let start = ((since - st.ops_base) as usize).min(st.ops.len());
            let slice = &st.ops[start..(start + limit).min(st.ops.len())];
            Ok(json!({
                "head_seq": st.head,
                "ops": slice.iter().map(op_json).collect::<Vec<_>>(),
                "actors": actors_for(fs, env, slice.iter().map(|o| o.actor)),
                "alerts": alerts_json(fs),
                "frozen": fs.guard.frozen(),
            }))
        }
        "timeline" => {
            let n = p_opt_u64(p, "buckets").unwrap_or(120).clamp(1, 2000) as usize;
            let from_seq = p_opt_u64(p, "from_seq").unwrap_or(st.ops_base).max(st.ops_base);
            let to_seq = p_opt_u64(p, "to_seq").unwrap_or(st.head).min(st.head);
            let lo = (from_seq - st.ops_base) as usize;
            let hi = ((to_seq.max(from_seq) - st.ops_base) as usize).min(st.ops.len());
            let ops = &st.ops[lo.min(hi)..hi];
            let from_t = ops.first().map(|o| o.time).unwrap_or(st.last_time);
            let to_t = if p.get("to_seq").is_some() { ops.last().map(|o| o.time).unwrap_or(from_t) } else { env.now.max(st.last_time) };
            let by_seq = p_opt_str(p, "by") == Some("seq");
            let span = (to_t - from_t).max(1);
            let mut buckets = Vec::with_capacity(n);
            let mut i = 0usize;
            for b in 0..n {
                // 这个桶的结束位置（操作下标，不含）。
                let end = if by_seq {
                    ops.len() * (b + 1) / n
                } else if b + 1 == n {
                    ops.len()
                } else {
                    let t_end = from_t + (span as i128 * (b as i128 + 1) / n as i128) as i64;
                    i + ops[i..].partition_point(|o| o.time < t_end)
                };
                let part = &ops[i..end];
                let t = if by_seq { part.first().map(|o| o.time).unwrap_or(to_t) } else { from_t + (span as i128 * b as i128 / n as i128) as i64 };
                buckets.push(json!({
                    "seq_start": from_seq + i as u64 + 1,
                    "seq_end": from_seq + end as u64,
                    "t_ms": ms(t),
                    "ops": part.len(),
                    "writes": part.iter().filter(|o| matches!(o.kind, OpKind::Write | OpKind::Truncate)).count(),
                    "deletes": part.iter().filter(|o| o.kind.is_delete()).count(),
                    "bytes": part.iter().map(|o| o.bytes).sum::<u64>(),
                    "suspicious": part.iter().filter(|o| o.flags & FLAG_SUSPICIOUS != 0).count(),
                }));
                i = end;
            }
            Ok(json!({"from_seq": from_seq, "to_seq": to_seq, "from_ms": ms(from_t), "to_ms": ms(to_t), "buckets": buckets}))
        }
        "diff" => {
            let from = p_when(fs, env, p, "from")?.ok_or_else(|| einval("missing `from`"))?;
            let (from_at, from_seq) = at_of(fs, Some(from));
            let (to_at, to_seq) = at_of(fs, p_when(fs, env, p, "to")?);
            let path = norm_path(p_opt_str(p, "path").unwrap_or("/"));
            let limit = p_opt_u64(p, "limit").unwrap_or(2000).min(100_000) as usize;
            let d = fs.diff(from_at, to_at, &path, limit)?;
            Ok(json!({
                "from_seq": from_seq, "to_seq": to_seq,
                "changes": d.changes.iter().map(change_json).collect::<Vec<_>>(),
                "summary": {"added": d.added, "deleted": d.deleted, "modified": d.modified, "renamed": d.renamed, "bytes_delta": d.bytes_delta},
                "truncated": d.truncated,
            }))
        }
        "actors" => {
            let actors: Vec<Value> = st.actors.iter().map(|a| actor_json(fs, env, a)).collect();
            let roots: Vec<ActorId> = st.actors.iter().filter(|a| a.parent.is_none()).map(|a| a.id).collect();
            Ok(json!({"actors": actors, "roots": roots}))
        }
        "tags" => Ok(json!({
            "tags": st.tags.iter().map(|(name, (seq, t))| json!({"name": name, "seq": seq, "time_ms": ms(*t)})).collect::<Vec<_>>()
        })),
        "guardian.status" => Ok(json!({
            "mode": fs.guard.mode.as_str(), "config": guard_json(fs), "alerts": alerts_json(fs), "frozen": fs.guard.frozen(),
        })),
        "fsck" => {
            let r = fs.fsck(p_bool(p, "data", false))?;
            Ok(json!({"ok": r.errors.is_empty(), "inodes": r.inodes, "versions": r.versions, "chunks_checked": r.chunks_checked, "errors": r.errors}))
        }
        // 纯函数：对一段数据做分块，不触碰文件系统（供“定长分块 vs 内容定义分块”的互动演示使用）。
        "cdc.split" => {
            let data = match (p_opt_str(p, "text"), p_opt_str(p, "base64")) {
                (Some(t), _) => t.as_bytes().to_vec(),
                (None, Some(b)) => base64_decode(b)?,
                _ => return Err(einval("need `text` or `base64`")),
            };
            if data.len() > 8 << 20 {
                return Err(einval("input too large (limit 8 MiB)"));
            }
            let lens = match p_opt_u64(p, "fixed") {
                Some(size) if size > 0 => cdc::split_fixed(&data, size as usize),
                _ => {
                    let c = fs.opts.chunk;
                    let params = ChunkParams::checked(
                        p_opt_u64(p, "min").unwrap_or(c.min as u64) as usize,
                        p_opt_u64(p, "avg").unwrap_or(c.avg as u64) as usize,
                        p_opt_u64(p, "max").unwrap_or(c.max as u64) as usize,
                    )
                    .ok_or_else(|| einval("need min ≤ avg ≤ max, with avg a power of two ≥ 8"))?;
                    cdc::split(&data, &params)
                }
            };
            let mut off = 0usize;
            let chunks: Vec<Value> = lens
                .iter()
                .map(|&l| {
                    let h = Hash::of(&data[off..off + l]);
                    let v = json!({"offset": off, "len": l, "hash": h.short()});
                    off += l;
                    v
                })
                .collect();
            Ok(json!({"size": data.len(), "chunks": chunks}))
        }
        _ => Err(FsError::with(Errno::EINVAL, format!("unknown method `{method}`"))),
    }
}

// ───────────────────────────── 变更方法 ─────────────────────────────

pub fn call_write(fs: &mut Fs, env: &mut ApiEnv, method: &str, p: &Value) -> Result<Value> {
    if (method.starts_with("fs.") || method.starts_with("sim.")) && !env.allow_fs {
        return Err(FsError::with(Errno::EPERM, "fs.* / sim.* are only available in simulation mode; on a live mount, file operations go through FUSE"));
    }
    match method {
        "restore" => {
            let path = norm_path(p_str(p, "path")?);
            let at = p_when(fs, env, p, "at")?.ok_or_else(|| einval("missing `at`"))?;
            let r = fs.restore(&env.ctx(p_actor(p)), &path, at, p_bool(p, "dry_run", false))?;
            Ok(json!({
                "seq": r.seq, "at_seq": r.at_seq,
                "changes": r.changes.iter().map(change_json).collect::<Vec<_>>(),
                "summary": {"files": r.files, "dirs": r.dirs, "deleted": r.deleted, "bytes": r.bytes},
            }))
        }
        "undo" => {
            let actor = p_actor(p).ok_or_else(|| einval("missing `actor`"))?;
            let since = p_when(fs, env, p, "since")?;
            let until = p_when(fs, env, p, "until")?;
            let ctx = Ctx::new(env.now, env.actor).with_ids(env.uid, env.gid);
            let r = fs.undo(&ctx, actor, p_bool(p, "tree", true), since, until, p_bool(p, "dry_run", false))?;
            Ok(undo_json(&r))
        }
        "tag" => {
            let name = p_str(p, "name")?;
            let seq = fs.tag(&env.ctx(p_actor(p)), name)?;
            Ok(json!({"name": name, "seq": seq, "time_ms": ms(fs.st.time_of_seq(seq))}))
        }
        "gc" => {
            let horizon = match (p_opt_u64(p, "keep_seq"), p_opt_u64(p, "keep_ms")) {
                (Some(s), _) => s,
                (None, Some(k)) => fs.st.seq_at_time(env.now - k as i64 * NS_PER_MS),
                _ => return Err(einval("need `keep_ms` or `keep_seq`")),
            };
            let r = fs.gc(horizon, p_bool(p, "dry_run", false))?;
            Ok(json!({
                "pruned_versions": r.pruned_versions, "pruned_ops": r.pruned_ops, "pruned_inodes": r.pruned_inodes,
                "freed_bytes": r.freed_bytes, "segments_rewritten": r.segments_rewritten, "horizon_seq": r.horizon_seq, "dry_run": r.dry_run,
            }))
        }
        "checkpoint" => {
            fs.checkpoint()?;
            Ok(json!({"ok": true}))
        }
        "sync" => {
            fs.sync()?;
            Ok(json!({"ok": true}))
        }
        "actor.label" => {
            let actor = p_actor(p).ok_or_else(|| einval("missing `actor`"))?;
            fs.label_actor(actor, p_str(p, "label")?)?;
            Ok(json!({"ok": true}))
        }
        "guardian.release" => {
            let alert = p_opt_u64(p, "alert").map(|a| a as u32);
            let actor = p_actor(p);
            if alert.is_none() && actor.is_none() {
                return Err(einval("need `alert` or `actor`"));
            }
            fs.guardian_release(alert, actor)?;
            Ok(json!({"ok": true}))
        }
        "guardian.rollback" => {
            let alert = p_opt_u64(p, "alert").ok_or_else(|| einval("missing `alert`"))? as u32;
            let ctx = Ctx::new(env.now, env.actor).with_ids(env.uid, env.gid);
            let r = fs.guardian_rollback(&ctx, alert)?;
            Ok(undo_json(&r))
        }
        "guardian.config" => {
            if let Some(m) = p_opt_str(p, "mode") {
                fs.guard.mode = GuardMode::parse(m).ok_or_else(|| einval("mode must be off | alert | freeze | rollback"))?;
            }
            let c = &mut fs.guard.cfg;
            if let Some(v) = p_opt_u64(p, "window_ms") {
                c.window_ms = v.clamp(100, 3_600_000);
            }
            if let Some(v) = p.get("threshold").and_then(Value::as_f64) {
                c.threshold = (v as f32).clamp(0.5, 10_000.0);
            }
            if let Some(v) = p_opt_u64(p, "min_files") {
                c.min_files = v.clamp(1, 1_000_000) as u32;
            }
            if let Some(v) = p.get("entropy_high").and_then(Value::as_f64) {
                c.entropy_high = (v as f32).clamp(0.0, 8.0);
            }
            if let Some(v) = p.get("entropy_low").and_then(Value::as_f64) {
                c.entropy_low = (v as f32).clamp(0.0, 8.0);
            }
            if let Some(v) = p_opt_u64(p, "mass_delete") {
                c.mass_delete = v.clamp(1, u32::MAX as u64) as u32;
            }
            Ok(json!({"mode": fs.guard.mode.as_str(), "config": guard_json(fs)}))
        }

        // ───────────── 仿真 ─────────────
        "sim.reset" => {
            let mut opts = fs.opts.clone();
            if let Some(c) = p.get("chunk") {
                opts.chunk = ChunkParams::checked(
                    p_opt_u64(c, "min").unwrap_or(256) as usize,
                    p_opt_u64(c, "avg").unwrap_or(1024) as usize,
                    p_opt_u64(c, "max").unwrap_or(4096) as usize,
                )
                .ok_or_else(|| einval("need min ≤ avg ≤ max, with avg a power of two ≥ 8"))?;
            }
            *fs = Fs::in_memory(opts, env.now - 600 * NS_PER_SEC);
            env.next_pid = 1000;
            env.actor = match p_opt_str(p, "seed").unwrap_or("empty") {
                "project" => crate::demo::seed_project(fs, env)?,
                "empty" => {
                    let pid = env.next_pid;
                    env.next_pid += 1;
                    fs.register_actor(pid, ms(env.now), "bash", "/usr/bin/bash", "-bash", None, None, Some("alice"))?
                }
                other => return Err(einval(format!("unknown seed `{other}`"))),
            };
            Ok(json!({"head_seq": fs.head(), "actor": env.actor}))
        }
        "sim.clock" => {
            if let Some(v) = p.get("now_ms").and_then(Value::as_i64) {
                env.now = v * NS_PER_MS;
            }
            if let Some(v) = p.get("advance_ms").and_then(Value::as_i64) {
                env.now += v.max(0) * NS_PER_MS;
            }
            Ok(json!({"now_ms": ms(env.now)}))
        }
        "sim.actor" => {
            let comm = p_str(p, "comm")?;
            let parent = p_opt_u64(p, "parent").map(|a| a as ActorId);
            if let Some(pa) = parent {
                fs.st.actor(pa).ok_or_else(|| einval("no such parent actor"))?;
            }
            // 与真实挂载的策略一致：会话 shell 直接启动的命令各自成为一个“作业”，
            // 作业内部再派生的子进程归入同一个作业。
            let root = parent.and_then(|pa| fs.st.actor(pa)).and_then(|pa| pa.parent.map(|_| pa.root));
            let pid = p_opt_u64(p, "pid").map(|v| v as u32).unwrap_or_else(|| {
                env.next_pid += 1;
                env.next_pid - 1
            });
            let cmdline = p_opt_str(p, "cmdline").unwrap_or(comm);
            let id = fs.register_actor(pid, ms(env.now), comm, p_opt_str(p, "exe").unwrap_or(""), cmdline, parent, root, p_opt_str(p, "label"))?;
            Ok(json!({"id": id, "pid": pid}))
        }

        // ───────────── 文件操作（仿真） ─────────────
        "fs.mkdir" => {
            let path = norm_path(p_str(p, "path")?);
            let ctx = env.ctx(p_actor(p));
            let ino = sim_mkdir(fs, &ctx, &path, p_bool(p, "parents", false))?;
            Ok(json!({"seq": fs.head(), "attr": attr_json(&fs.stat(ino, None)?)}))
        }
        "fs.write" => {
            let path = norm_path(p_str(p, "path")?);
            let ctx = env.ctx(p_actor(p));
            let data = match (p_opt_str(p, "text"), p_opt_str(p, "base64")) {
                (Some(t), _) => t.as_bytes().to_vec(),
                (None, Some(b)) => base64_decode(b)?,
                _ => Vec::new(),
            };
            let ino = match fs.st.resolve(&path, None) {
                Ok(i) => i,
                Err(_) => {
                    let (dir, name) = split_parent(&path)?;
                    let parent = fs.st.resolve(dir, None)?;
                    fs.create(&ctx, parent, name.as_bytes(), Kind::File, 0o644, 0, None)?
                }
            };
            let size = fs.stat(ino, None)?.size;
            let mut wb = WriteBuf::new(size);
            let offset = p_opt_u64(p, "offset");
            let append = p_bool(p, "append", false);
            if append {
                wb.write(size, &data);
            } else if let Some(off) = offset {
                wb.write(off, &data);
            } else {
                if p_bool(p, "truncate", true) {
                    wb.truncate(0);
                }
                wb.write(0, &data);
            }
            let seq = if wb.is_dirty() { fs.commit_buf(&ctx, ino, &wb, 0)?.seq } else { fs.head() };
            let op = fs.st.op(seq).map(op_json).unwrap_or(Value::Null);
            Ok(json!({"seq": seq, "attr": attr_json(&fs.stat(ino, None)?), "op": op}))
        }
        "fs.rm" => {
            let path = norm_path(p_str(p, "path")?);
            let ctx = env.ctx(p_actor(p));
            let (dir, name) = split_parent(&path)?;
            let parent = fs.st.resolve(dir, None)?;
            let removed = sim_rm(fs, &ctx, parent, name.as_bytes(), p_bool(p, "recursive", false))?;
            Ok(json!({"seq": fs.head(), "removed": removed}))
        }
        "fs.mv" => {
            let from = norm_path(p_str(p, "from")?);
            let mut to = norm_path(p_str(p, "to")?);
            let ctx = env.ctx(p_actor(p));
            let (fdir, fname) = split_parent(&from)?;
            // 与 `mv` 命令一致：目标是已存在的目录时，移动到它里面。
            if let Ok(t) = fs.st.resolve(&to, None) {
                if fs.st.inode(t)?.kind == Kind::Dir {
                    to = join_path(&to, fname.as_bytes());
                }
            }
            let (tdir, tname) = split_parent(&to)?;
            let (fp, tp) = (fs.st.resolve(fdir, None)?, fs.st.resolve(tdir, None)?);
            fs.rename(&ctx, fp, fname.as_bytes(), tp, tname.as_bytes(), 0)?;
            Ok(json!({"seq": fs.head(), "to": to}))
        }
        "fs.chmod" => {
            let path = norm_path(p_str(p, "path")?);
            let mode = p_opt_u64(p, "mode").ok_or_else(|| einval("missing `mode`"))? as u32;
            let ino = fs.st.resolve(&path, None)?;
            let s = fs.setattr(&env.ctx(p_actor(p)), ino, SetAttr { mode: Some(mode), ..Default::default() })?;
            Ok(json!({"seq": fs.head(), "attr": attr_json(&s)}))
        }
        "fs.symlink" => {
            let path = norm_path(p_str(p, "path")?);
            let target = p_str(p, "target")?;
            let (dir, name) = split_parent(&path)?;
            let parent = fs.st.resolve(dir, None)?;
            let ino = fs.create(&env.ctx(p_actor(p)), parent, name.as_bytes(), Kind::Symlink, 0o777, 0, Some(target.as_bytes()))?;
            Ok(json!({"seq": fs.head(), "attr": attr_json(&fs.stat(ino, None)?)}))
        }
        _ => Err(FsError::with(Errno::EINVAL, format!("unknown method `{method}`"))),
    }
}

pub(crate) fn sim_mkdir(fs: &mut Fs, ctx: &Ctx, path: &str, parents: bool) -> Result<Ino> {
    if !parents {
        let (dir, name) = split_parent(path)?;
        let parent = fs.st.resolve(dir, None)?;
        return fs.create(ctx, parent, name.as_bytes(), Kind::Dir, 0o755, 0, None);
    }
    let mut cur = ROOT_INO;
    for comp in path.split('/').filter(|c| !c.is_empty()) {
        cur = match fs.st.lookup(cur, comp.as_bytes(), None) {
            Ok(i) => {
                fs.st.inode(i)?.dir()?;
                i
            }
            Err(_) => fs.create(ctx, cur, comp.as_bytes(), Kind::Dir, 0o755, 0, None)?,
        };
    }
    Ok(cur)
}

/// 递归删除，返回删除的条目数。和真实的 `rm -rf` 一样，每个条目是一次独立的操作。
pub(crate) fn sim_rm(fs: &mut Fs, ctx: &Ctx, parent: Ino, name: &[u8], recursive: bool) -> Result<u64> {
    let ino = fs.st.lookup(parent, name, None)?;
    if fs.st.inode(ino)?.kind != Kind::Dir {
        fs.unlink(ctx, parent, name, false)?;
        return Ok(1);
    }
    if !recursive {
        return err(Errno::EISDIR);
    }
    let mut n = 0;
    let children: Vec<Name> = fs.st.list(ino, None)?.into_iter().map(|e| e.0).collect();
    for c in children {
        n += sim_rm(fs, ctx, ino, &c, true)?;
    }
    fs.unlink(ctx, parent, name, true)?;
    Ok(n + 1)
}

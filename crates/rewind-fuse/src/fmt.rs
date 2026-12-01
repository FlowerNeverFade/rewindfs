//! 把 JSON API 的结果排版成给人看的文字。命令行输出和 `.rewind/status`、`.rewind/log` 共用。
//!
//! 配色与全作品的语义一致：橙 = RewindFS / 序号，青 = 时间 / 过去，绿 = 新增 / 恢复，
//! 红 = 删除 / 危险，黄 = 修改 / 警告，紫 = 进程。

use crate::http::api_call;
use crate::shared::Shared;
use crate::sys;
use serde_json::{json, Value};

#[derive(Clone, Copy)]
pub struct Style {
    pub color: bool,
}

impl Style {
    fn paint(&self, code: &str, s: &str) -> String {
        if self.color {
            format!("\x1b[{code}m{s}\x1b[0m")
        } else {
            s.to_string()
        }
    }
    pub fn orange(&self, s: &str) -> String {
        self.paint("38;5;208", s)
    }
    pub fn cyan(&self, s: &str) -> String {
        self.paint("38;5;80", s)
    }
    pub fn green(&self, s: &str) -> String {
        self.paint("38;5;78", s)
    }
    pub fn red(&self, s: &str) -> String {
        self.paint("38;5;204", s)
    }
    pub fn yellow(&self, s: &str) -> String {
        self.paint("38;5;221", s)
    }
    pub fn violet(&self, s: &str) -> String {
        self.paint("38;5;141", s)
    }
    pub fn dim(&self, s: &str) -> String {
        self.paint("2", s)
    }
    pub fn bold(&self, s: &str) -> String {
        self.paint("1", s)
    }
}

pub fn human_bytes(n: u64) -> String {
    const UNITS: [&str; 5] = ["B", "KiB", "MiB", "GiB", "TiB"];
    let mut v = n as f64;
    let mut u = 0;
    while v >= 1024.0 && u < UNITS.len() - 1 {
        v /= 1024.0;
        u += 1;
    }
    if u == 0 {
        format!("{n} B")
    } else if v >= 100.0 {
        format!("{v:.0} {}", UNITS[u])
    } else if v >= 10.0 {
        format!("{v:.1} {}", UNITS[u])
    } else {
        format!("{v:.2} {}", UNITS[u])
    }
}

fn thousands(n: u64) -> String {
    let s = n.to_string();
    let mut out = String::new();
    for (i, c) in s.chars().enumerate() {
        if i > 0 && (s.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(c);
    }
    out
}

pub fn time_of(ms: i64, with_date: bool) -> String {
    sys::fmt_local(ms.div_euclid(1000), with_date)
}

fn u(v: &Value, key: &str) -> u64 {
    v.get(key).and_then(Value::as_u64).unwrap_or(0)
}
fn f(v: &Value, key: &str) -> f64 {
    v.get(key).and_then(Value::as_f64).unwrap_or(0.0)
}
fn s<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(Value::as_str).unwrap_or("")
}

/// 显示宽度的近似值：东亚宽字符算两格。
fn width(s: &str) -> usize {
    s.chars().map(|c| if (c as u32) >= 0x1100 && !(0x2000..0x2E80).contains(&(c as u32)) { 2 } else { 1 }).sum()
}
fn pad(s: &str, w: usize) -> String {
    let n = width(s);
    if n >= w {
        s.to_string()
    } else {
        format!("{s}{}", " ".repeat(w - n))
    }
}
/// 截断过长的文本，保留结尾（路径的末尾最有信息量）。
fn clip_left(s: &str, max: usize) -> String {
    if width(s) <= max {
        return s.to_string();
    }
    let mut out: Vec<char> = Vec::new();
    let mut w = 1;
    for c in s.chars().rev() {
        let cw = width(&c.to_string());
        if w + cw > max {
            break;
        }
        w += cw;
        out.push(c);
    }
    out.push('…');
    out.iter().rev().collect()
}

/// 截断过长的文本，保留开头（命令行的开头最有信息量）。
fn clip_right(s: &str, max: usize) -> String {
    if width(s) <= max {
        return s.to_string();
    }
    let mut out = String::new();
    let mut w = 1;
    for c in s.chars() {
        let cw = width(&c.to_string());
        if w + cw > max {
            break;
        }
        w += cw;
        out.push(c);
    }
    out.push('…');
    out
}

pub fn actor_name(actors: &Value, id: u64) -> String {
    match actors.get(id.to_string()) {
        Some(a) => {
            // 没有进程号的操作者是一个登录会话（cgroup），不是进程。
            let base = if u(a, "pid") == 0 { s(a, "comm").to_string() } else { format!("{}[{}]", s(a, "comm"), u(a, "pid")) };
            match a.get("label").and_then(Value::as_str) {
                Some(l) => format!("{base}·{l}"),
                None => base,
            }
        }
        None if id == 0 => "system".to_string(),
        None => format!("actor#{id}"),
    }
}

pub fn format_status(info: &Value, stats: &Value, guard: &Value, st: Style) -> String {
    let mut o = String::new();
    let head = u(stats, "head_seq");
    o.push_str(&format!("{} {}", st.bold(&st.orange("RewindFS")), s(info, "version")));
    if let Some(m) = info.get("mountpoint").and_then(Value::as_str) {
        o.push_str(&format!("   mounted at {}", st.bold(m)));
    }
    o.push('\n');
    if let Some(p) = info.get("store").and_then(Value::as_str) {
        o.push_str(&format!("  {}  {p}\n", pad("store", 10)));
    }
    o.push_str(&format!("  {}  {}   {}\n", pad("head", 10), st.orange(&format!("@{head}")), st.dim(&format!("history from @{}", u(info, "horizon_seq")))));
    o.push_str(&format!(
        "  {}  {} files · {} dirs · {} versions · {} actors\n",
        pad("contents", 10),
        thousands(u(stats, "files_live")),
        thousands(u(stats, "dirs_live")),
        thousands(u(stats, "versions_total")),
        thousands(u(stats, "actors_total").saturating_sub(1))
    ));
    o.push_str(&format!(
        "  {}  {} live · {} across all versions\n",
        pad("logical", 10),
        human_bytes(u(stats, "logical_live_bytes")),
        st.cyan(&human_bytes(u(stats, "logical_history_bytes")))
    ));
    o.push_str(&format!(
        "  {}  {} unique → {} on disk  ({} chunks, journal {})\n",
        pad("stored", 10),
        human_bytes(u(stats, "unique_bytes")),
        st.green(&human_bytes(u(stats, "stored_bytes"))),
        thousands(u(stats, "chunks")),
        human_bytes(u(stats, "journal_bytes"))
    ));
    o.push_str(&format!(
        "  {}  dedup {} · compression {} · overall {}\n",
        pad("savings", 10),
        st.bold(&format!("{:.2}×", f(stats, "dedup_ratio"))),
        st.bold(&format!("{:.2}×", f(stats, "compression_ratio"))),
        st.bold(&st.green(&format!("{:.2}×", f(stats, "overall_ratio"))))
    ));
    let cfg = &info["config"];
    o.push_str(&format!(
        "  {}  FastCDC {} / {} / {} · {} · BLAKE3\n",
        pad("chunking", 10),
        human_bytes(u(cfg, "chunk_min")),
        human_bytes(u(cfg, "chunk_avg")),
        human_bytes(u(cfg, "chunk_max")),
        s(cfg, "codec")
    ));
    let alerts = guard["alerts"].as_array().map(|a| a.iter().filter(|x| s(x, "state") == "active").count()).unwrap_or(0);
    let frozen = guard["frozen"].as_array().map(|a| a.len()).unwrap_or(0);
    let gs = format!("{} active alert(s), {} frozen job(s)", alerts, frozen);
    o.push_str(&format!("  {}  mode {} · {}\n", pad("guardian", 10), st.bold(s(guard, "mode")), if alerts > 0 { st.red(&gs) } else { st.dim(&gs) }));
    o
}

fn op_color(st: Style, kind: &str) -> String {
    let k = pad(kind, 8);
    match kind {
        "create" | "mkdir" | "symlink" | "link" => st.green(&k),
        "unlink" | "rmdir" => st.red(&k),
        "write" | "truncate" | "setattr" | "rename" => st.yellow(&k),
        "restore" | "undo" => st.cyan(&k),
        _ => st.dim(&k),
    }
}

fn op_detail(o: &Value, st: Style) -> String {
    let kind = s(o, "kind");
    let mut parts: Vec<String> = Vec::new();
    match kind {
        "write" | "truncate" => {
            let (a, b) = (u(o, "size_before"), u(o, "size_after"));
            parts.push(if a == b { human_bytes(b) } else { format!("{} → {}", human_bytes(a), human_bytes(b)) });
            if kind == "write" {
                parts.push(format!("+{} new", human_bytes(u(o, "new_bytes"))));
            }
            if let Some(sh) = o.get("shared").and_then(Value::as_f64) {
                parts.push(format!("shared {:.0}%", sh * 100.0));
            }
            if let Some(e) = o.get("entropy").and_then(Value::as_f64) {
                let t = format!("H={e:.2}");
                parts.push(if e >= 7.2 { st.red(&t) } else { t });
            }
        }
        "rename" | "link" => parts.push(format!("→ {}", s(o, "path2"))),
        "restore" | "undo" | "gc" => parts.push(s(o, "path2").to_string()),
        "unlink" => parts.push(human_bytes(u(o, "size_before"))),
        _ => {}
    }
    let flags: Vec<&str> = o["flags"].as_array().map(|a| a.iter().filter_map(Value::as_str).collect()).unwrap_or_default();
    if flags.contains(&"suspicious") {
        parts.push(st.red("⚠ suspicious"));
    }
    if flags.contains(&"partial") {
        parts.push(st.dim("(partial)"));
    }
    parts.join("  ")
}

/// 操作日志（传入的 ops 是最新在前的；这里按时间正序输出，最新的在最下面）。
pub fn format_log(log: &Value, st: Style, newest_last: bool) -> String {
    let empty = Vec::new();
    let ops = log["ops"].as_array().unwrap_or(&empty);
    let actors = &log["actors"];
    let mut rows: Vec<&Value> = ops.iter().collect();
    let first_seq = rows.first().map(|o| u(o, "seq")).unwrap_or(0);
    let last_seq = rows.last().map(|o| u(o, "seq")).unwrap_or(0);
    if newest_last == (first_seq > last_seq) {
        rows.reverse();
    }
    let aw = rows.iter().map(|o| width(&actor_name(actors, u(o, "actor")))).max().unwrap_or(6).clamp(6, 28);
    let mut out = String::new();
    for o in rows {
        let seq = format!("@{}", u(o, "seq"));
        let who = actor_name(actors, u(o, "actor"));
        out.push_str(&format!(
            "{} {}  {}  {} {}  {}\n",
            st.orange(&format!("{seq:>7}")),
            st.cyan(&time_of(o["time_ms"].as_i64().unwrap_or(0), false)),
            st.violet(&pad(&clip_left(&who, aw), aw)),
            op_color(st, s(o, "kind")),
            clip_left(s(o, "path"), 56),
            op_detail(o, st)
        ));
    }
    if out.is_empty() {
        out.push_str("(no operations)\n");
    }
    out
}

pub fn format_versions(v: &Value, st: Style) -> String {
    let mut out = format!("{}  {}\n", st.bold(s(v, "path")), st.dim(&format!("inode {} · {}", u(v, "ino"), s(v, "kind"))));
    let empty = Vec::new();
    let versions = v["versions"].as_array().unwrap_or(&empty);
    let n = versions.len();
    for (i, ver) in versions.iter().enumerate() {
        let kind = s(ver, "kind");
        let exists = ver["exists"].as_bool().unwrap_or(true);
        let mut detail = format!("{:>10}", human_bytes(u(ver, "size")));
        if kind == "write" {
            detail.push_str(&format!("  +{} new", human_bytes(u(ver, "new_bytes"))));
        }
        if let Some(e) = ver.get("entropy").and_then(Value::as_f64) {
            detail.push_str(&format!("  H={e:.2}"));
        }
        if !exists {
            detail.push_str(&format!("  {}", st.red("(deleted)")));
        }
        let mark = if i + 1 == n { st.orange("●") } else { st.cyan("○") };
        out.push_str(&format!(
            "  {} {} {}  {}  {} {}\n",
            mark,
            st.orange(&format!("{:>7}", format!("@{}", u(ver, "seq")))),
            st.cyan(&time_of(ver["time_ms"].as_i64().unwrap_or(0), true)),
            st.violet(&pad(&actor_name(&v["actors"], u(ver, "actor")), 20)),
            op_color(st, kind),
            detail
        ));
    }
    out
}

pub fn format_changes(changes: &Value, st: Style, limit: usize) -> String {
    let empty = Vec::new();
    let list = changes.as_array().unwrap_or(&empty);
    let mut out = String::new();
    for c in list.iter().take(limit) {
        let path = s(c, "path");
        let dir = if s(c, "kind") == "dir" { "/" } else { "" };
        let line = match s(c, "change") {
            "added" => st.green(&format!("  + {path}{dir}")),
            "deleted" => st.red(&format!("  - {path}{dir}")),
            "renamed" => st.cyan(&format!("  → {} → {path}{dir}", s(c, "from_path"))),
            _ => st.yellow(&format!("  ~ {path}{dir}")),
        };
        let (a, b) = (u(c, "size_from"), u(c, "size_to"));
        let sizes = if s(c, "kind") == "dir" {
            String::new()
        } else if a == 0 {
            format!("  {}", human_bytes(b))
        } else if b == 0 || a == b {
            format!("  {}", human_bytes(a))
        } else {
            format!("  {} → {}", human_bytes(a), human_bytes(b))
        };
        out.push_str(&format!("{line}{}\n", st.dim(&sizes)));
    }
    if list.len() > limit {
        out.push_str(&st.dim(&format!("  … and {} more\n", list.len() - limit)));
    }
    out
}

pub fn format_actors(res: &Value, st: Style) -> String {
    let empty = Vec::new();
    let actors = res["actors"].as_array().unwrap_or(&empty);
    let mut out = String::new();
    fn walk(actors: &[Value], id: u64, depth: usize, st: Style, out: &mut String) {
        let Some(a) = actors.iter().find(|a| u(a, "id") == id) else { return };
        let children: Vec<u64> = actors.iter().filter(|c| c["parent"].as_u64() == Some(id)).map(|c| u(c, "id")).collect();
        if id != 0 {
            let name = if u(a, "pid") == 0 {
                format!("{}{}", "  ".repeat(depth), s(a, "comm"))
            } else {
                format!("{}{}[{}]", "  ".repeat(depth), s(a, "comm"), u(a, "pid"))
            };
            let mut tags = String::new();
            if let Some(l) = a.get("label").and_then(Value::as_str) {
                tags.push_str(&format!(" {}", st.orange(&format!("«{l}»"))));
            }
            if a["frozen"].as_bool() == Some(true) {
                tags.push_str(&format!(" {}", st.red("❄ FROZEN")));
            }
            // 评分是整个作业的：只标在作业的根上。
            let score = f(a, "score");
            if score > 0.0 && a["root"].as_u64() == Some(id) {
                tags.push_str(&format!(" {}", st.yellow(&format!("score {score:.1}"))));
            }
            out.push_str(&format!(
                "{} {}  {:>6} ops  {:>10}  {}{}\n",
                st.dim(&format!("{:>4}", u(a, "id"))),
                st.violet(&pad(&clip_left(&name, 34), 34)),
                u(a, "ops"),
                human_bytes(u(a, "bytes_written")),
                st.dim(&clip_right(s(a, "cmdline"), 60)),
                tags
            ));
        }
        for c in children {
            walk(actors, c, if id == 0 { depth } else { depth + 1 }, st, out);
        }
    }
    let roots: Vec<u64> = res["roots"].as_array().map(|r| r.iter().filter_map(Value::as_u64).collect()).unwrap_or_default();
    out.push_str(&st.dim("  id process                                ops     written  command\n"));
    for r in roots {
        walk(actors, r, 0, st, &mut out);
    }
    out
}

pub fn format_alerts(status: &Value, st: Style) -> String {
    let mut out = format!("guardian mode: {}\n", st.bold(s(status, "mode")));
    let c = &status["config"];
    out.push_str(&st.dim(&format!(
        "  window {} s · threshold {} · min files {} · entropy high ≥ {} · mass-delete hint at {}\n",
        u(c, "window_ms") / 1000,
        f(c, "threshold"),
        u(c, "min_files"),
        f(c, "entropy_high"),
        u(c, "mass_delete")
    )));
    let empty = Vec::new();
    let alerts = status["alerts"].as_array().unwrap_or(&empty);
    if alerts.is_empty() {
        out.push_str("  no alerts\n");
    }
    for a in alerts {
        let state = s(a, "state");
        let tag = match state {
            "active" => st.red("ACTIVE"),
            "rolled_back" => st.green("ROLLED BACK"),
            _ => st.dim("released"),
        };
        out.push_str(&format!(
            "\n  {} {}  {}  actor {}  score {:.1}  {} file(s)  ops @{}..@{}  [{}]\n",
            st.red("⚠"),
            st.bold(&format!("alert #{}", u(a, "id"))),
            st.cyan(&time_of(a["time_ms"].as_i64().unwrap_or(0), true)),
            st.violet(&u(a, "actor").to_string()),
            f(a, "score"),
            u(a, "files"),
            u(a, "first_seq"),
            u(a, "last_seq"),
            tag
        ));
        for r in a["reasons"].as_array().unwrap_or(&empty) {
            out.push_str(&format!("      · {}\n", r.as_str().unwrap_or("")));
        }
        for p in a["sample_paths"].as_array().unwrap_or(&empty).iter().take(5) {
            out.push_str(&st.dim(&format!("      {}\n", p.as_str().unwrap_or(""))));
        }
    }
    out
}

// ───────────── `.rewind/status` 与 `.rewind/log` ─────────────

pub fn status_text(sh: &Shared) -> String {
    let plain = Style { color: false };
    let get = |m: &str| api_call(sh, m, &json!({})).unwrap_or(Value::Null);
    format_status(&get("info"), &get("stats"), &get("guardian.status"), plain)
}

pub fn log_text(sh: &Shared, n: usize) -> String {
    match api_call(sh, "log", &json!({"limit": n})) {
        Ok(log) => format_log(&log, Style { color: false }, true),
        Err(e) => format!("error: {e}\n"),
    }
}

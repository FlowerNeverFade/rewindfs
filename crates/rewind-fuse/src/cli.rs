//! 命令行客户端：通过 HTTP 与守护进程对话，把结果排版输出。

use crate::fmt::{self, Style};
use crate::http;
use rewind_core::api::base64_decode;
use serde_json::{json, Value};
use std::io::{IsTerminal, Write};
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

pub struct Client {
    endpoint: String,
    token: String,
    /// 挂载点根目录。
    pub root: PathBuf,
}

fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in path.components() {
        match c {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn absolute(path: &str) -> PathBuf {
    let p = Path::new(path);
    let abs = if p.is_absolute() { p.to_path_buf() } else { std::env::current_dir().unwrap_or_default().join(p) };
    normalize(&abs)
}

impl Client {
    /// 找到守护进程：从给定路径（或当前目录）向上找，直到某一级目录下有 `.rewind/endpoint`。
    pub fn discover(mount: Option<&str>, hints: &[&str]) -> Result<Client, String> {
        let mut starts: Vec<PathBuf> = Vec::new();
        if let Some(m) = mount {
            starts.push(absolute(m));
        }
        if let Some(m) = std::env::var_os("REWIND_MOUNT") {
            starts.push(absolute(&m.to_string_lossy()));
        }
        for h in hints {
            starts.push(absolute(h));
        }
        starts.push(std::env::current_dir().unwrap_or_default());
        for start in &starts {
            let mut dir: Option<&Path> = Some(start.as_path());
            while let Some(d) = dir {
                if let Ok(text) = std::fs::read_to_string(d.join(".rewind/endpoint")) {
                    let mut it = text.split_whitespace();
                    let endpoint = it.next().unwrap_or("").to_string();
                    let token = it.find_map(|t| t.strip_prefix("token=")).unwrap_or("").to_string();
                    let root = d.canonicalize().unwrap_or_else(|_| d.to_path_buf());
                    return Ok(Client { endpoint, token, root });
                }
                dir = d.parent();
            }
        }
        Err("not inside a RewindFS mount (run this inside the mountpoint, or pass --mount <dir>)".into())
    }

    pub fn call(&self, method: &str, params: Value) -> Result<Value, String> {
        let body = json!({"method": method, "params": params}).to_string();
        let text = http::post(&self.endpoint, &self.token, &body).map_err(|e| format!("cannot reach the rewind daemon at {}: {e}", self.endpoint))?;
        let v: Value = serde_json::from_str(&text).map_err(|e| format!("bad response from daemon: {e}"))?;
        if v["ok"] == true {
            Ok(v["result"].clone())
        } else {
            Err(format!("{}: {}", v["error"]["code"].as_str().unwrap_or("error"), v["error"]["message"].as_str().unwrap_or("unknown error")))
        }
    }

    /// 用户给的路径 → 文件系统内的绝对路径（以 `/` 开头）。
    pub fn fs_path(&self, user_path: &str) -> Result<String, String> {
        let abs = absolute(user_path);
        // 先按字面匹配，再按解析符号链接后的路径匹配（挂载点路径里可能有符号链接）。
        let rel = abs.strip_prefix(&self.root).map(Path::to_path_buf).or_else(|_| {
            let parent = abs.parent().unwrap_or(Path::new("/"));
            let canon = parent.canonicalize().map(|p| p.join(abs.file_name().unwrap_or_default())).unwrap_or(abs.clone());
            canon.strip_prefix(&self.root).map(Path::to_path_buf)
        });
        match rel {
            Ok(r) => Ok(format!("/{}", r.to_string_lossy()).trim_end_matches('/').to_string()).map(|s| if s.is_empty() { "/".to_string() } else { s }),
            Err(_) => Err(format!("{user_path} is not inside the mount {}", self.root.display())),
        }
    }
}

pub struct Args {
    pub pos: Vec<String>,
    opts: Vec<(String, Option<String>)>,
    /// `--` 之后的全部内容。
    pub rest: Vec<String>,
}

impl Args {
    /// `valued` 列出需要取值的选项名。
    pub fn parse(raw: &[String], valued: &[&str]) -> Args {
        let mut a = Args { pos: Vec::new(), opts: Vec::new(), rest: Vec::new() };
        let mut i = 0;
        while i < raw.len() {
            let s = &raw[i];
            if s == "--" {
                a.rest = raw[i + 1..].to_vec();
                break;
            }
            if let Some(name) = s.strip_prefix("--").or_else(|| s.strip_prefix('-').filter(|n| n.len() == 1 && !n.chars().all(|c| c.is_ascii_digit()))) {
                if let Some((k, v)) = name.split_once('=') {
                    a.opts.push((k.to_string(), Some(v.to_string())));
                } else if valued.contains(&name) && i + 1 < raw.len() {
                    a.opts.push((name.to_string(), Some(raw[i + 1].clone())));
                    i += 1;
                } else {
                    a.opts.push((name.to_string(), None));
                }
            } else {
                a.pos.push(s.clone());
            }
            i += 1;
        }
        a
    }
    pub fn flag(&self, names: &[&str]) -> bool {
        self.opts.iter().any(|(k, _)| names.contains(&k.as_str()))
    }
    pub fn value(&self, names: &[&str]) -> Option<&str> {
        self.opts.iter().find(|(k, v)| names.contains(&k.as_str()) && v.is_some()).and_then(|(_, v)| v.as_deref())
    }
}

fn style(args: &Args) -> Style {
    Style { color: !args.flag(&["no-color"]) && std::env::var_os("NO_COLOR").is_none() && (std::io::stdout().is_terminal() || args.flag(&["color"])) }
}

fn out(text: &str) {
    let mut so = std::io::stdout().lock();
    let _ = so.write_all(text.as_bytes());
    let _ = so.flush();
}

fn print_json(v: &Value) {
    out(&format!("{}\n", serde_json::to_string_pretty(v).unwrap_or_default()));
}

/// `--actor` 的各种写法：`id:7`、`pid:1234`、纯数字（先按 pid 找最近的一个，再按编号）、会话名或命令名。
fn resolve_actor(c: &Client, spec: &str) -> Result<u64, String> {
    let actors = c.call("actors", json!({}))?;
    let list = actors["actors"].as_array().cloned().unwrap_or_default();
    let by = |pred: &dyn Fn(&Value) -> bool| list.iter().rev().find(|a| a["id"].as_u64() != Some(0) && pred(a)).and_then(|a| a["id"].as_u64());
    if let Some(n) = spec.strip_prefix("id:").and_then(|s| s.parse::<u64>().ok()) {
        return by(&|a| a["id"].as_u64() == Some(n)).ok_or(format!("no actor with id {n}"));
    }
    if let Some(n) = spec.strip_prefix("pid:").and_then(|s| s.parse::<u64>().ok()) {
        return by(&|a| a["pid"].as_u64() == Some(n)).ok_or(format!("no actor with pid {n}"));
    }
    if let Ok(n) = spec.parse::<u64>() {
        return by(&|a| a["pid"].as_u64() == Some(n)).or_else(|| by(&|a| a["id"].as_u64() == Some(n))).ok_or(format!("no actor with pid or id {n}"));
    }
    by(&|a| a["label"].as_str() == Some(spec)).or_else(|| by(&|a| a["comm"].as_str() == Some(spec))).ok_or(format!("no actor named {spec}"))
}

fn when_json(s: &str) -> Value {
    json!(s)
}

pub fn status(c: &Client, a: &Args) -> Result<(), String> {
    let (info, stats, guard) = (c.call("info", json!({}))?, c.call("stats", json!({}))?, c.call("guardian.status", json!({}))?);
    if a.flag(&["json"]) {
        print_json(&json!({"info": info, "stats": stats, "guardian": guard}));
    } else {
        out(&fmt::format_status(&info, &stats, &guard, style(a)));
    }
    Ok(())
}

pub fn log(c: &Client, a: &Args) -> Result<(), String> {
    let mut p = json!({"limit": a.value(&["n", "limit"]).and_then(|v| v.parse::<u64>().ok()).unwrap_or(30)});
    if let Some(path) = a.pos.first() {
        p["path"] = json!(c.fs_path(path)?);
    }
    if let Some(spec) = a.value(&["actor"]) {
        p["actor"] = json!(resolve_actor(c, spec)?);
        p["tree"] = json!(!a.flag(&["no-tree"]));
    }
    if let Some(w) = a.value(&["since"]) {
        p["after_seq"] = c.call("resolve", json!({"when": w}))?["seq"].clone();
    }
    let st = style(a);
    let res = c.call("log", p.clone())?;
    if a.flag(&["json"]) {
        print_json(&res);
        return Ok(());
    }
    out(&fmt::format_log(&res, st, true));
    if a.flag(&["follow", "f"]) {
        let mut since = res["head_seq"].as_u64().unwrap_or(0);
        loop {
            std::thread::sleep(Duration::from_millis(400));
            let ev = c.call("events", json!({"since_seq": since}))?;
            since = ev["ops"].as_array().and_then(|o| o.last()).and_then(|o| o["seq"].as_u64()).unwrap_or(since);
            if ev["ops"].as_array().is_some_and(|o| !o.is_empty()) {
                out(&fmt::format_log(&ev, st, true));
            }
        }
    }
    Ok(())
}

pub fn versions(c: &Client, a: &Args) -> Result<(), String> {
    let path = a.pos.first().ok_or("usage: rewind versions <file>")?;
    let res = c.call("versions", json!({"path": c.fs_path(path)?}))?;
    if a.flag(&["json"]) {
        print_json(&res);
    } else {
        out(&fmt::format_versions(&res, style(a)));
    }
    Ok(())
}

pub fn diff(c: &Client, a: &Args) -> Result<(), String> {
    let from = a.pos.first().ok_or("usage: rewind diff <when> [<when2>] [path]")?;
    let mut p = json!({"from": when_json(from)});
    let mut rest: Vec<&String> = a.pos.iter().skip(1).collect();
    // 第二个参数如果能解析成时刻就是“到”，否则当作路径。
    if let Some(second) = rest.first() {
        if c.call("resolve", json!({"when": second})).is_ok() && !Path::new(second.as_str()).exists() {
            p["to"] = when_json(second);
            rest.remove(0);
        }
    }
    if let Some(path) = rest.first() {
        p["path"] = json!(c.fs_path(path)?);
    }
    let res = c.call("diff", p)?;
    if a.flag(&["json"]) {
        print_json(&res);
        return Ok(());
    }
    let st = style(a);
    let s = &res["summary"];
    out(&format!(
        "{} → {}   {} added, {} deleted, {} modified, {} renamed\n",
        st.cyan(&format!("@{}", res["from_seq"])),
        st.orange(&format!("@{}", res["to_seq"])),
        s["added"],
        s["deleted"],
        s["modified"],
        s["renamed"]
    ));
    out(&fmt::format_changes(&res["changes"], st, 200));
    Ok(())
}

pub fn cat(c: &Client, a: &Args) -> Result<(), String> {
    let path = c.fs_path(a.pos.first().ok_or("usage: rewind cat <file> [--at <when>]")?)?;
    let mut offset = 0u64;
    let mut so = std::io::stdout().lock();
    loop {
        let mut p = json!({"path": path, "offset": offset, "length": 1 << 20});
        if let Some(w) = a.value(&["at"]) {
            p["at"] = when_json(w);
        }
        let r = c.call("read", p)?;
        let bytes = match r["text"].as_str() {
            Some(t) => t.as_bytes().to_vec(),
            None => base64_decode(r["base64"].as_str().unwrap_or("")).map_err(|e| e.to_string())?,
        };
        so.write_all(&bytes).map_err(|e| e.to_string())?;
        offset += bytes.len() as u64;
        if r["eof"].as_bool().unwrap_or(true) || bytes.is_empty() {
            break;
        }
    }
    let _ = so.flush();
    Ok(())
}

pub fn restore(c: &Client, a: &Args) -> Result<(), String> {
    let path = a.pos.first().ok_or("usage: rewind restore <path> --at <when> [--dry-run]")?;
    let at = a.value(&["at"]).ok_or("missing --at <when>   (e.g. --at 5m, --at @1042, --at 16:30)")?;
    let dry = a.flag(&["dry-run", "n"]);
    let res = c.call("restore", json!({"path": c.fs_path(path)?, "at": when_json(at), "dry_run": dry}))?;
    if a.flag(&["json"]) {
        print_json(&res);
        return Ok(());
    }
    let st = style(a);
    let s = &res["summary"];
    out(&fmt::format_changes(&res["changes"], st, 40));
    let n = res["changes"].as_array().map(|x| x.len()).unwrap_or(0);
    if n == 0 {
        out(&format!("nothing to do: {path} is already identical to its state at {}\n", st.cyan(&format!("@{}", res["at_seq"]))));
    } else if dry {
        out(&st.yellow(&format!(
            "dry run: would restore {} file(s), {} dir(s), remove {} newer item(s) — back to @{}\n",
            s["files"], s["dirs"], s["deleted"], res["at_seq"]
        )));
    } else {
        out(&st.green(&format!(
            "✔ restored {path} to @{}: {} file(s), {} dir(s), {} — as transaction @{} (no data was copied)\n",
            res["at_seq"],
            s["files"],
            s["dirs"],
            fmt::human_bytes(s["bytes"].as_u64().unwrap_or(0)),
            res["seq"]
        )));
    }
    Ok(())
}

fn print_undo(res: &Value, st: Style, dry: bool) {
    out(&fmt::format_changes(&res["changes"], st, 40));
    let conflicts = res["conflicts"].as_array().cloned().unwrap_or_default();
    if !conflicts.is_empty() {
        out(&st.yellow(&format!("{} item(s) could not be fully undone because someone else changed them later:\n", conflicts.len())));
        for cf in conflicts.iter().take(20) {
            out(&format!("  ! {}  {}\n", cf["path"].as_str().unwrap_or(""), st.dim(cf["reason"].as_str().unwrap_or(""))));
        }
    }
    let n = res["changes"].as_array().map(|x| x.len()).unwrap_or(0);
    // 如实区分“撤销了的”和“没能（完全）撤销的”操作。
    let skipped = res["skipped_ops"].as_u64().unwrap_or(0);
    let kept = if skipped > 0 { format!(", {skipped} operation(s) kept (see above)") } else { String::new() };
    if dry {
        out(&st.yellow(&format!("dry run: would undo {} operation(s) by this actor: {n} change(s) reverted{kept}\n", res["undone_ops"])));
    } else if res["seq"].is_null() {
        out(&format!("nothing to undo{kept}\n"));
    } else {
        out(&st.green(&format!("✔ undid {} operation(s): {n} change(s) reverted as transaction @{}{kept}\n", res["undone_ops"], res["seq"])));
    }
}

pub fn undo(c: &Client, a: &Args) -> Result<(), String> {
    let spec = a.value(&["actor"]).ok_or("usage: rewind undo --actor <pid | id:N | name> [--since <when>] [--dry-run]")?;
    let actor = resolve_actor(c, spec)?;
    let dry = a.flag(&["dry-run", "n"]);
    let mut p = json!({"actor": actor, "tree": !a.flag(&["no-tree"]), "dry_run": dry});
    if let Some(w) = a.value(&["since"]) {
        p["since"] = when_json(w);
    }
    let res = c.call("undo", p)?;
    if a.flag(&["json"]) {
        print_json(&res);
    } else {
        print_undo(&res, style(a), dry);
    }
    Ok(())
}

pub fn actors(c: &Client, a: &Args) -> Result<(), String> {
    let res = c.call("actors", json!({}))?;
    if a.flag(&["json"]) {
        print_json(&res);
    } else {
        out(&fmt::format_actors(&res, style(a)));
    }
    Ok(())
}

pub fn guard(c: &Client, a: &Args) -> Result<(), String> {
    let st = style(a);
    match a.pos.first().map(String::as_str) {
        None | Some("status") => {
            let res = c.call("guardian.status", json!({}))?;
            if a.flag(&["json"]) {
                print_json(&res);
            } else {
                out(&fmt::format_alerts(&res, st));
            }
        }
        Some("release") => {
            let id: u64 = a.pos.get(1).and_then(|s| s.parse().ok()).ok_or("usage: rewind guard release <alert-id>")?;
            c.call("guardian.release", json!({"alert": id}))?;
            out(&st.green(&format!("✔ alert #{id} released: the job may write again\n")));
        }
        Some("rollback") => {
            let id: u64 = a.pos.get(1).and_then(|s| s.parse().ok()).ok_or("usage: rewind guard rollback <alert-id>")?;
            let res = c.call("guardian.rollback", json!({"alert": id}))?;
            print_undo(&res, st, false);
            out(&st.dim("the job stays frozen; `rewind guard release` lets it write again\n"));
        }
        Some("mode") => {
            let mode = a.pos.get(1).ok_or("usage: rewind guard mode <off|alert|freeze|rollback>")?;
            let res = c.call("guardian.config", json!({"mode": mode}))?;
            out(&format!("guardian mode: {}\n", st.bold(res["mode"].as_str().unwrap_or(""))));
        }
        Some(other) => return Err(format!("unknown guard subcommand `{other}`")),
    }
    Ok(())
}

pub fn tag(c: &Client, a: &Args) -> Result<(), String> {
    match a.pos.first() {
        Some(name) => {
            let res = c.call("tag", json!({"name": name}))?;
            out(&format!("tagged @{} as {}   (browse it at .rewind/at/{}/)\n", res["seq"], style(a).orange(name), name));
        }
        None => {
            let res = c.call("tags", json!({}))?;
            for t in res["tags"].as_array().cloned().unwrap_or_default() {
                out(&format!(
                    "{:>8}  {}  {}\n",
                    format!("@{}", t["seq"]),
                    fmt::time_of(t["time_ms"].as_i64().unwrap_or(0), true),
                    t["name"].as_str().unwrap_or("")
                ));
            }
        }
    }
    Ok(())
}

fn duration_ms(s: &str) -> Option<u64> {
    rewind_core::timetravel::parse_duration(s).map(|ns| (ns / 1_000_000) as u64)
}

pub fn gc(c: &Client, a: &Args) -> Result<(), String> {
    let keep = a.value(&["keep"]).ok_or("usage: rewind gc --keep <duration>   (e.g. --keep 7d)")?;
    let keep_ms = duration_ms(keep).ok_or(format!("cannot parse duration `{keep}`"))?;
    let dry = a.flag(&["dry-run", "n"]);
    let res = c.call("gc", json!({"keep_ms": keep_ms, "dry_run": dry}))?;
    if a.flag(&["json"]) {
        print_json(&res);
        return Ok(());
    }
    out(&format!(
        "{}history before @{} forgotten: {} version(s), {} log record(s), {} inode(s); {} freed\n",
        if dry { "dry run: " } else { "" },
        res["horizon_seq"],
        res["pruned_versions"],
        res["pruned_ops"],
        res["pruned_inodes"],
        fmt::human_bytes(res["freed_bytes"].as_u64().unwrap_or(0))
    ));
    Ok(())
}

pub fn fsck_online(c: &Client, a: &Args) -> Result<(), String> {
    let res = c.call("fsck", json!({"data": !a.flag(&["quick"])}))?;
    print_fsck(&res, style(a))
}

pub fn print_fsck(res: &Value, st: Style) -> Result<(), String> {
    out(&format!("checked {} inode(s), {} version(s), {} chunk(s)\n", res["inodes"], res["versions"], res["chunks_checked"]));
    let errors = res["errors"].as_array().cloned().unwrap_or_default();
    if errors.is_empty() {
        out(&st.green("✔ no problems found\n"));
        Ok(())
    } else {
        for e in &errors {
            out(&st.red(&format!("  ✗ {}\n", e.as_str().unwrap_or(""))));
        }
        Err(format!("{} problem(s) found", errors.len()))
    }
}

pub fn dashboard(c: &Client, _a: &Args) -> Result<(), String> {
    out(&format!("{}/?token={}\n", c.endpoint, c.token));
    Ok(())
}

/// `rewind run [--name N] -- <命令…>`：把一条命令当作一个“可撤销的会话”来运行。
pub fn run(c: &Client, a: &Args) -> Result<i32, String> {
    if a.rest.is_empty() {
        return Err("usage: rewind run [--name NAME] -- <command> [args…]".into());
    }
    let st = style(a);
    let mut p = json!({"pid": std::process::id()});
    let name = a.value(&["name"]).map(str::to_string).unwrap_or_else(|| a.rest[0].rsplit('/').next().unwrap_or("session").to_string());
    p["label"] = json!(name);
    // 把本进程登记为会话的根：之后启动的命令及其所有子进程都是它的后代。
    let id = c.call("actor.adopt", p)?["id"].as_u64().unwrap_or(0);
    let before = c.call("daemon.flush", json!({}))?["head_seq"].as_u64().unwrap_or(0);
    eprintln!("{}", st.dim(&format!("rewind: session «{name}» (actor id:{id}) started at @{before}")));
    let status = std::process::Command::new(&a.rest[0]).args(&a.rest[1..]).status().map_err(|e| format!("cannot run {}: {e}", a.rest[0]))?;
    let after = c.call("daemon.flush", json!({}))?["head_seq"].as_u64().unwrap_or(before);
    let dry = c.call("undo", json!({"actor": id, "since": before, "dry_run": true}))?;
    let ops = dry["undone_ops"].as_u64().unwrap_or(0) + dry["skipped_ops"].as_u64().unwrap_or(0);
    let mut e = std::io::stderr().lock();
    let _ = writeln!(e, "{}", st.dim(&format!("rewind: session «{name}» finished at @{after}: {ops} operation(s)")));
    if ops > 0 {
        let _ = write!(e, "{}", fmt::format_changes(&dry["changes"], Style { color: st.color && std::io::stderr().is_terminal() }, 15));
        let _ = writeln!(e, "{}", st.orange(&format!("rewind: to take all of it back:  rewind undo --actor id:{id}")));
    }
    Ok(status.code().unwrap_or(1))
}

pub fn umount(a: &Args) -> Result<(), String> {
    let mp = a.pos.first().ok_or("usage: rewind umount <mountpoint>")?;
    // 先让守护进程把未提交的数据都提交了，并记下它的进程号。
    let mut daemon_pid = None;
    if let Ok(c) = Client::discover(Some(mp), &[]) {
        let _ = c.call("daemon.flush", json!({}));
        daemon_pid = c.call("info", json!({})).ok().and_then(|i| i["pid"].as_u64());
    }
    let ok = ["fusermount3", "fusermount"].iter().any(|bin| std::process::Command::new(bin).arg("-u").arg(mp).status().is_ok_and(|s| s.success()));
    if !ok {
        return Err(format!("could not unmount {mp} (is something still using it?)"));
    }
    // 等守护进程收尾（提交、落盘、检查点）并退出：之后数据目录才可以被再次打开。
    // 以前台模式（-f）被别的程序启动的守护进程，退出后在父进程回收之前是僵尸，/proc/<pid> 还在 —— 僵尸也算退出了。
    if let Some(pid) = daemon_pid {
        for _ in 0..1200 {
            if crate::sys::proc_gone(pid as u32) {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }
    out(&format!("unmounted {mp}\n"));
    Ok(())
}

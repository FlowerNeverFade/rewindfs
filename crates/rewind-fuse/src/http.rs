//! 守护进程的 API 入口与内嵌的 HTTP 服务（只依赖标准库）。
//!
//! - `POST /api`：`{"method", "params"}` → `{"ok", "result" | "error"}`，需要 `Authorization: Bearer <令牌>`；
//! - `GET /`：仪表盘页面（就是展示网页的同一份单文件 HTML，以“实时模式”连接本守护进程）。
//!
//! 只监听回环地址，并且每次挂载生成一个随机令牌；令牌通过只有属主可读的
//! `<挂载点>/.rewind/endpoint` 交给命令行。

use crate::shared::Shared;
use crate::sys;
use rewind_core::api::{self, ApiEnv, ApiMode};
use rewind_core::types::*;
use serde_json::{json, Value};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::Arc;
use std::time::Duration;

const MAX_HEAD: usize = 64 << 10;
const MAX_BODY: usize = 64 << 20;

/// 守护进程内部的统一 API 入口：HTTP、`.rewind/status`、后台任务都走这里。
pub fn api_call(sh: &Shared, method: &str, params: &Value) -> Result<Value> {
    match method {
        // 把一个正在运行的进程登记为操作者（`rewind run` 用它给会话起名字）。
        "actor.adopt" => {
            let pid = params.get("pid").and_then(Value::as_u64).ok_or_else(|| FsError::with(Errno::EINVAL, "missing `pid`"))? as u32;
            let id = sh.actors.resolve(sh, pid);
            if id == 0 {
                return Err(FsError::with(Errno::ENOENT, format!("process {pid} not found")));
            }
            // 带名字登记的进程是一个会话（`rewind run`）：它自成一个作业，之后启动的子进程都归入其中。
            if let Some(label) = params.get("label").and_then(Value::as_str) {
                sh.fs_write().set_job_root(id, Some(label))?;
            }
            return Ok(json!({"id": id}));
        }
        // 把所有未提交的写缓冲提交并落盘。
        "daemon.flush" => {
            sh.flush_all();
            sh.fs_write().sync()?;
            return Ok(json!({"ok": true, "head_seq": sh.fs_read().head()}));
        }
        _ => {}
    }
    let mut env = ApiEnv::new(ApiMode::Live, sys::now_ns());
    env.actor = sh.api_actor;
    env.uid = sh.cfg.owner_uid;
    env.gid = sh.cfg.owner_gid;
    if api::is_mutating(method) {
        // 恢复 / 撤销 / 回收看到的必须是全部已写入的数据：先把写缓冲都提交了。
        if matches!(method, "restore" | "undo" | "guardian.rollback" | "gc" | "checkpoint" | "sync") {
            sh.flush_all();
        }
        let (res, invals) = {
            let mut fs = sh.fs_write();
            let res = api::call_write(&mut fs, &mut env, method, params);
            (res, fs.take_invalidations())
        };
        // 这些操作绕过了内核：把受影响的目录项与 inode 告诉内核，让它丢弃缓存 ——
        // 并且等它全部处理完再应答，保证“返回即可见”。此时已经不持有任何锁。
        sh.send_invals_and_wait(invals);
        res
    } else {
        match method {
            "info" => {
                env.info.insert("mountpoint".into(), json!(sh.cfg.mountpoint.to_string_lossy()));
                env.info.insert("store".into(), json!(sh.cfg.store.to_string_lossy()));
                env.info.insert("endpoint".into(), json!(sh.cfg.endpoint));
                env.info.insert("uptime_s".into(), json!(sh.started.elapsed().as_secs()));
                env.info.insert("pid".into(), json!(sys::getpid()));
                env.info.insert("freq_hint".into(), json!(sh.cfg.freq_hint));
            }
            "stats" => env.perf = Some(sh.perf.to_json()),
            _ => {}
        }
        let fs = sh.fs_read();
        api::call_read(&fs, &env, method, params)
    }
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

struct Request {
    method: String,
    path: String,
    query: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
    keep_alive: bool,
}

impl Request {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str())
    }
    fn token(&self) -> Option<&str> {
        if let Some(t) = self.header("authorization").and_then(|h| h.strip_prefix("Bearer ")) {
            return Some(t.trim());
        }
        self.query.split('&').find_map(|kv| kv.strip_prefix("token="))
    }
}

fn read_request(stream: &mut TcpStream, carry: &mut Vec<u8>) -> std::io::Result<Option<Request>> {
    let mut buf = std::mem::take(carry);
    let mut tmp = [0u8; 8192];
    let head_end = loop {
        if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break i;
        }
        if buf.len() > MAX_HEAD {
            return Err(std::io::Error::other("request head too large"));
        }
        let n = stream.read(&mut tmp)?;
        if n == 0 {
            return Ok(None);
        }
        buf.extend_from_slice(&tmp[..n]);
    };
    let head = String::from_utf8_lossy(&buf[..head_end]).into_owned();
    let mut lines = head.split("\r\n");
    let mut first = lines.next().unwrap_or("").split(' ');
    let method = first.next().unwrap_or("").to_string();
    let target = first.next().unwrap_or("/").to_string();
    let version = first.next().unwrap_or("HTTP/1.1");
    let (path, query) = match target.split_once('?') {
        Some((p, q)) => (p.to_string(), q.to_string()),
        None => (target, String::new()),
    };
    let headers: Vec<(String, String)> = lines.filter_map(|l| l.split_once(':')).map(|(k, v)| (k.trim().to_string(), v.trim().to_string())).collect();
    let find = |name: &str| headers.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str());
    let len: usize = find("content-length").and_then(|v| v.parse().ok()).unwrap_or(0);
    if len > MAX_BODY {
        return Err(std::io::Error::other("request body too large"));
    }
    let keep_alive = match find("connection") {
        Some(c) if c.eq_ignore_ascii_case("close") => false,
        Some(c) if c.eq_ignore_ascii_case("keep-alive") => true,
        _ => version == "HTTP/1.1",
    };
    let mut body = buf.split_off(head_end + 4);
    while body.len() < len {
        let n = stream.read(&mut tmp)?;
        if n == 0 {
            return Ok(None);
        }
        body.extend_from_slice(&tmp[..n]);
    }
    // 管线化的下一个请求（如果有）留给下一轮。
    *carry = body.split_off(len);
    Ok(Some(Request { method, path, query, headers, body, keep_alive }))
}

fn respond(stream: &mut TcpStream, status: &str, ctype: &str, body: &[u8], keep_alive: bool) -> std::io::Result<()> {
    let head = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {ctype}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: {}\r\n\r\n",
        body.len(),
        if keep_alive { "keep-alive" } else { "close" }
    );
    stream.write_all(head.as_bytes())?;
    stream.write_all(body)?;
    stream.flush()
}

const FALLBACK_PAGE: &str = r#"<!doctype html><meta charset="utf-8"><title>RewindFS</title>
<body style="font:16px/1.6 system-ui;background:#0A0E1A;color:#EEF2FF;max-width:42em;margin:12vh auto;padding:0 1.5em">
<h1 style="color:#FF7A3D">RewindFS 守护进程正在运行</h1>
<p>仪表盘页面没有安装。把展示网页的构建产物（<code>web/dist/index.html</code>）放到 <code>rewind</code> 可执行文件旁边并命名为
<code>dashboard.html</code>，或者在挂载时用 <code>--dashboard &lt;文件&gt;</code> 指定，然后刷新本页。</p>
<p>命令行始终可用：<code>rewind status</code>、<code>rewind log</code>、<code>rewind restore …</code></p></body>"#;

fn handle(sh: &Shared, req: &Request) -> (&'static str, &'static str, Vec<u8>) {
    const JSON: &str = "application/json; charset=utf-8";
    match (req.method.as_str(), req.path.as_str()) {
        ("GET", "/") | ("GET", "/index.html") => {
            let page = sh.cfg.dashboard.as_ref().and_then(|p| std::fs::read(p).ok()).unwrap_or_else(|| FALLBACK_PAGE.as_bytes().to_vec());
            ("200 OK", "text/html; charset=utf-8", page)
        }
        ("GET", "/healthz") => ("200 OK", "text/plain", b"ok\n".to_vec()),
        ("POST", "/api") => {
            if !req.token().is_some_and(|t| constant_time_eq(t.as_bytes(), sh.cfg.token.as_bytes())) {
                return ("401 Unauthorized", JSON, br#"{"ok":false,"error":{"code":"EACCES","message":"missing or wrong token"}}"#.to_vec());
            }
            let out = serde_json::from_slice::<Value>(&req.body).map_err(|e| FsError::with(Errno::EINVAL, format!("bad request JSON: {e}"))).and_then(|v| {
                let method = v.get("method").and_then(Value::as_str).ok_or_else(|| FsError::with(Errno::EINVAL, "missing `method`"))?;
                api_call(sh, method, v.get("params").unwrap_or(&Value::Null))
            });
            ("200 OK", JSON, api::respond(out).into_bytes())
        }
        ("OPTIONS", _) => ("204 No Content", "text/plain", Vec::new()),
        _ => ("404 Not Found", "text/plain", b"not found\n".to_vec()),
    }
}

fn connection(sh: Arc<Shared>, mut stream: TcpStream) {
    let _ = stream.set_nodelay(true);
    let _ = stream.set_read_timeout(Some(Duration::from_secs(30)));
    let mut carry = Vec::new();
    loop {
        let req = match read_request(&mut stream, &mut carry) {
            Ok(Some(r)) => r,
            _ => return,
        };
        let (status, ctype, body) = handle(&sh, &req);
        if respond(&mut stream, status, ctype, &body, req.keep_alive).is_err() || !req.keep_alive {
            return;
        }
    }
}

pub fn serve(sh: Arc<Shared>, listener: TcpListener) {
    for stream in listener.incoming().flatten() {
        let sh = sh.clone();
        let _ = std::thread::Builder::new().name("rewind-http".into()).spawn(move || connection(sh, stream));
    }
}

// ───────────── 给命令行用的极简 HTTP 客户端 ─────────────

pub fn post(endpoint: &str, token: &str, body: &str) -> std::io::Result<String> {
    let addr = endpoint.strip_prefix("http://").unwrap_or(endpoint).trim_end_matches('/');
    let mut stream = TcpStream::connect(addr)?;
    let _ = stream.set_nodelay(true);
    let req = format!(
        "POST /api HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(req.as_bytes())?;
    stream.write_all(body.as_bytes())?;
    let mut resp = Vec::new();
    stream.read_to_end(&mut resp)?;
    let split = resp.windows(4).position(|w| w == b"\r\n\r\n").ok_or_else(|| std::io::Error::other("malformed HTTP response"))?;
    Ok(String::from_utf8_lossy(&resp[split + 4..]).into_owned())
}

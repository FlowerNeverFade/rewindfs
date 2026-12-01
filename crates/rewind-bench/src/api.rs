//! RewindFS 守护进程 JSON API 的极简客户端（SPEC 第 4 节：`POST /api`，Bearer 令牌）。
//!
//! 只用标准库的 `TcpStream` 手写 HTTP/1.1：评测工具不想为了几个请求引入一整套 HTTP 依赖，
//! 而且手写可以精确地知道一次调用里到底发生了什么（每次调用一个连接，`Connection: close`）。

use crate::util::*;
use serde_json::{json, Value};
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::Path;
use std::time::Duration;

#[derive(Clone, Debug)]
pub struct Api {
    pub addr: String,
    pub token: String,
}

#[derive(Debug, Clone)]
pub struct ApiError {
    pub code: String,
    pub message: String,
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

fn transport(msg: impl Into<String>) -> ApiError {
    ApiError { code: "TRANSPORT".into(), message: msg.into() }
}

impl Api {
    /// 发现端点。优先级：环境变量 `REWIND_API`（`host:port`）+ `REWIND_TOKEN`；
    /// 否则读挂载点里的 `<mnt>/.rewind/endpoint`。
    ///
    /// endpoint 文件的格式兼容两种写法：JSON（`{"url"|"addr":…, "token":…}`），
    /// 或纯文本（出现 `http://host:port` / `host:port`，以及 `token=…` / `token: …` / 第二个字段）。
    pub fn discover(mnt: Option<&Path>) -> Result<Api, String> {
        if let Ok(addr) = std::env::var("REWIND_API") {
            return Ok(Api { addr: strip_scheme(&addr), token: std::env::var("REWIND_TOKEN").unwrap_or_default() });
        }
        let mnt = mnt.ok_or("no mountpoint given and REWIND_API is not set")?;
        let p = mnt.join(".rewind").join("endpoint");
        let text = std::fs::read_to_string(&p).map_err(|e| format!("read {}: {e}", p.display()))?;
        Api::parse_endpoint(&text).ok_or_else(|| format!("cannot parse {}: {text:?}", p.display()))
    }

    pub fn parse_endpoint(text: &str) -> Option<Api> {
        let t = text.trim();
        if let Ok(v) = serde_json::from_str::<Value>(t) {
            let addr = ["url", "http", "addr", "endpoint", "api"].iter().find_map(|k| v.get(*k).and_then(|x| x.as_str()))?;
            let token = v.get("token").and_then(|x| x.as_str()).unwrap_or("");
            return Some(Api { addr: strip_scheme(addr), token: token.to_string() });
        }
        let mut addr = None;
        let mut token = None;
        for tok in t.split(|c: char| c.is_whitespace()) {
            if tok.is_empty() {
                continue;
            }
            let low = tok.to_ascii_lowercase();
            if let Some(v) = low.strip_prefix("token=").or_else(|| low.strip_prefix("token:")) {
                let _ = v;
                token = Some(tok[6..].to_string());
            } else if addr.is_none() && (low.starts_with("http://") || looks_like_hostport(tok)) {
                addr = Some(strip_scheme(tok));
            } else if addr.is_some() && token.is_none() && low != "token" && low != "bearer" {
                token = Some(tok.to_string());
            }
        }
        Some(Api { addr: addr?, token: token.unwrap_or_default() })
    }

    pub fn call(&self, method: &str, params: Value) -> Result<Value, ApiError> {
        let body = json!({"method": method, "params": params}).to_string();
        let mut s = TcpStream::connect(&self.addr).map_err(|e| transport(format!("connect {}: {e}", self.addr)))?;
        s.set_nodelay(true).ok();
        s.set_read_timeout(Some(Duration::from_secs(600))).ok();
        let req = format!(
            "POST /api HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            self.addr,
            self.token,
            body.len()
        );
        s.write_all(req.as_bytes()).and_then(|_| s.write_all(body.as_bytes())).map_err(|e| transport(format!("send: {e}")))?;
        let mut raw = Vec::new();
        s.read_to_end(&mut raw).map_err(|e| transport(format!("recv: {e}")))?;
        let split = raw.windows(4).position(|w| w == b"\r\n\r\n").ok_or_else(|| transport("malformed HTTP response"))?;
        let head = String::from_utf8_lossy(&raw[..split]).to_string();
        let mut payload = raw[split + 4..].to_vec();
        if head.to_ascii_lowercase().contains("transfer-encoding: chunked") {
            payload = dechunk(&payload).ok_or_else(|| transport("bad chunked encoding"))?;
        }
        let status = head.lines().next().unwrap_or("").to_string();
        let v: Value = serde_json::from_slice(&payload)
            .map_err(|e| transport(format!("{status}: response is not JSON ({e}): {}", String::from_utf8_lossy(&payload[..payload.len().min(200)]))))?;
        if v.get("ok").and_then(|x| x.as_bool()) == Some(true) {
            Ok(v.get("result").cloned().unwrap_or(Value::Null))
        } else {
            let e = v.get("error").cloned().unwrap_or(Value::Null);
            Err(ApiError {
                code: e.get("code").and_then(|x| x.as_str()).unwrap_or("UNKNOWN").to_string(),
                message: e.get("message").and_then(|x| x.as_str()).unwrap_or(&status).to_string(),
            })
        }
    }

    /// 让守护进程把所有尚未提交的写缓冲提交掉，返回提交之后的 head_seq（SPEC §6.1 的 `daemon.flush`）。
    ///
    /// 版本通常在 close() 时同步提交，但“只做了 O_TRUNC 还没写数据”的句柄会延后到 release
    /// （相对 close() 的返回是异步的）。要把“此刻的文件系统状态”和一个 seq 精确对应起来，就得先 flush。
    pub fn flush_head_seq(&self) -> Result<u64, ApiError> {
        match self.call("daemon.flush", json!({})) {
            Ok(v) => v.get("head_seq").and_then(|x| x.as_u64()).ok_or_else(|| transport("daemon.flush: no head_seq")),
            Err(e) if e.code == "TRANSPORT" => Err(e),
            Err(_) => self.head_seq(),
        }
    }

    pub fn head_seq(&self) -> Result<u64, ApiError> {
        let v = self.call("info", json!({}))?;
        v.get("head_seq").and_then(|x| x.as_u64()).ok_or_else(|| transport("info: no head_seq"))
    }
}

fn strip_scheme(s: &str) -> String {
    let s = s.trim().trim_end_matches('/');
    let s = s.strip_prefix("http://").unwrap_or(s);
    s.split('/').next().unwrap_or(s).to_string()
}

fn looks_like_hostport(s: &str) -> bool {
    match s.rsplit_once(':') {
        Some((h, p)) => !h.is_empty() && p.parse::<u16>().is_ok(),
        None => false,
    }
}

fn dechunk(mut b: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    loop {
        let nl = b.windows(2).position(|w| w == b"\r\n")?;
        let size = usize::from_str_radix(std::str::from_utf8(&b[..nl]).ok()?.split(';').next()?.trim(), 16).ok()?;
        b = &b[nl + 2..];
        if size == 0 {
            return Some(out);
        }
        if b.len() < size + 2 {
            return None;
        }
        out.extend_from_slice(&b[..size]);
        b = &b[size + 2..];
    }
}

/// `rwbench api [--mnt <挂载点>] <method> [<JSON 参数>]`：调用一次 API，把 result 打到标准输出。
/// 加 `--time` 时输出 `{"result":…, "secs":…}`，用于测量 restore / undo / diff 的服务端耗时。
pub fn main(argv: &[String]) {
    let a = Args::parse(argv, &["time", "pretty"]);
    if a.pos.is_empty() {
        die("usage: rwbench api [--mnt MNT] [--time] [--pretty] <method> [json-params]");
    }
    let api = Api::discover(a.str("mnt").map(Path::new)).unwrap_or_else(|e| die(&e));
    let params: Value = match a.pos.get(1) {
        Some(s) => serde_json::from_str(s).unwrap_or_else(|e| die(&format!("bad JSON params: {e}"))),
        None => json!({}),
    };
    let sw = Stopwatch::start();
    let r = api.call(&a.pos[0], params);
    let secs = sw.secs();
    match r {
        Ok(v) => {
            let out = if a.flag("time") { json!({"result": v, "secs": secs}) } else { v };
            if a.flag("pretty") {
                println!("{}", serde_json::to_string_pretty(&out).unwrap());
            } else {
                println!("{out}");
            }
        }
        Err(e) => {
            println!("{}", json!({"error": {"code": e.code, "message": e.message}, "secs": secs}));
            std::process::exit(1);
        }
    }
}

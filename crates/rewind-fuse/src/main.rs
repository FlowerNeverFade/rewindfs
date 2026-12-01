//! `rewind` —— RewindFS 的守护进程与命令行。
//!
//! ```text
//! rewind mount <store> <mountpoint>     挂载（默认转入后台）
//! rewind status | log | versions | diff | cat | restore | undo | run | actors | guard | tag | gc | fsck
//! ```
//!
//! 模块划分：
//! - [`fsimpl`]：`fuser::Filesystem` 的实现（FUSE 请求 → 内核引擎）
//! - [`shared`]：守护进程共享状态、写缓冲提交、进程归因、历史视图的 inode 编码、时延统计
//! - [`mount`]：挂载流程与后台线程
//! - [`http`]：API 入口与内嵌 HTTP 服务
//! - [`cli`] / [`fmt`]：命令行客户端与输出排版
//! - [`sys`]：系统调用与 `/proc` 的薄封装（本 crate 里所有的 `unsafe` 都在这里）

mod cli;
mod fmt;
mod fsimpl;
mod http;
mod mount;
mod shared;
mod sys;

use cli::{Args, Client};
use rewind_core::guardian::GuardMode;
use std::path::PathBuf;
use std::process::ExitCode;

const HELP: &str = "\
RewindFS —— 给文件系统一颗后悔药
每一次保存都是一个版本，每一次事故都能倒带。

用法:
  rewind mount <store> <mountpoint> [选项]   挂载（默认转入后台运行）
      --http <addr>        仪表盘 / API 监听地址（默认 127.0.0.1:0，自动选端口）
      --threads <n>        FUSE 事件循环线程数
      --guard <mode>       off | alert | freeze（默认）| rollback
      --dashboard <file>   仪表盘页面（默认取可执行文件旁的 dashboard.html）
      --commit-idle <ms>   写入停顿多久后自动提交为一个版本（默认 2000）
      --cache-mb <n>       数据块缓存大小（默认 512）
      --no-compress        不压缩
      --auto-inval         申请 FUSE_AUTO_INVAL_DATA（默认不开；用于对比实验）
      --no-boost           不向调度器申请高频（默认申请：对自己的线程设置 uclamp.min）
      -f, --foreground     前台运行
  rewind umount <mountpoint>

以下命令在挂载点内执行（或用 --mount <dir> 指定挂载点）:
  rewind status                              容量、去重率、压缩率、版本数
  rewind log [path] [-n 30] [--actor X] [--since <when>] [--follow]
  rewind versions <file>                     一个文件的全部版本
  rewind diff <when> [<when2>] [path]        两个时刻之间改了什么
  rewind cat <file> --at <when>              读取旧版本
  rewind restore <path> --at <when> [--dry-run]
  rewind undo --actor <X> [--since <when>] [--dry-run]     只撤销某个进程（树）做的事
  rewind run [--name NAME] -- <command…>     把一条命令当作可撤销的会话来运行
  rewind actors                              进程视角：谁改了什么
  rewind guard [status | release <id> | rollback <id> | mode <mode>]
  rewind tag [<name>]                        给现在打标签 / 列出标签
  rewind gc --keep <duration> [--dry-run]    只保留最近一段时间的历史
  rewind fsck [<store>]                      完整性检查（给出 store 则离线检查）
  rewind dashboard                           打印仪表盘地址

<when> 的写法:  5m  30s  2h  1d  |  @1042  |  2026-12-01T16:00:00  |  16:30  |  <标签名>  |  now
--actor 的写法:  <pid>  |  id:<编号>  |  <会话名或命令名>

不用任何命令也能访问历史:  ls <mountpoint>/.rewind/at/5m/    cat <mountpoint>/.rewind/README
通用选项:  --mount <dir>   --json   --no-color   --color
";

fn fail(msg: &str) -> ExitCode {
    eprintln!("rewind: {msg}");
    ExitCode::FAILURE
}

fn cmd_mount(a: &Args) -> Result<(), String> {
    let (Some(store), Some(mp)) = (a.pos.first(), a.pos.get(1)) else {
        return Err("usage: rewind mount <store> <mountpoint> [options]".into());
    };
    let mut m = mount::MountArgs { store: PathBuf::from(store), mountpoint: PathBuf::from(mp), ..Default::default() };
    if let Some(v) = a.value(&["http"]) {
        m.http = v.to_string();
    }
    if let Some(v) = a.value(&["threads"]) {
        m.threads = v.parse().map_err(|_| "bad --threads")?;
    }
    if let Some(v) = a.value(&["guard"]) {
        m.guard = GuardMode::parse(v).ok_or("--guard must be off | alert | freeze | rollback")?;
    }
    if let Some(v) = a.value(&["dashboard"]) {
        m.dashboard = Some(PathBuf::from(v));
    }
    if let Some(v) = a.value(&["commit-idle"]) {
        m.commit_idle_ms = v.parse().map_err(|_| "bad --commit-idle")?;
    }
    if let Some(v) = a.value(&["cache-mb"]) {
        m.cache_mb = v.parse().map_err(|_| "bad --cache-mb")?;
    }
    m.compress = !a.flag(&["no-compress"]);
    m.auto_inval = a.flag(&["auto-inval"]);
    m.boost = !a.flag(&["no-boost"]);
    m.foreground = a.flag(&["f", "foreground"]);
    mount::run(m)
}

/// 离线检查：直接打开数据目录（不能与挂载同时进行）。
fn cmd_fsck_offline(store: &str, a: &Args) -> Result<(), String> {
    use rewind_core::backend::DirBackend;
    use rewind_core::fs::{Fs, Options};
    let path = PathBuf::from(store);
    if !path.is_dir() {
        return Err(format!("{store} is not a directory"));
    }
    let _lock = sys::lock_store(&path).map_err(|e| format!("{store}: {e} (unmount it first, or run `rewind fsck` inside the mount)"))?;
    let backend = std::sync::Arc::new(DirBackend::open(&path).map_err(|e| e.to_string())?);
    let fs = Fs::open(backend, Options::default(), sys::now_ns()).map_err(|e| format!("cannot open store: {e}"))?;
    println!("store {} · head @{} · history from @{}", path.display(), fs.head(), fs.state().horizon);
    let rep = fs.fsck(!a.flag(&["quick"])).map_err(|e| e.to_string())?;
    let json = serde_json::json!({"inodes": rep.inodes, "versions": rep.versions, "chunks_checked": rep.chunks_checked, "errors": rep.errors});
    cli::print_fsck(&json, fmt::Style { color: false })
}

fn main() -> ExitCode {
    let raw: Vec<String> = std::env::args().skip(1).collect();
    let Some(cmd) = raw.first().map(String::as_str) else {
        print!("{HELP}");
        return ExitCode::SUCCESS;
    };
    let valued = ["mount", "m", "http", "threads", "guard", "dashboard", "commit-idle", "cache-mb", "at", "actor", "since", "n", "limit", "name", "keep"];
    let a = Args::parse(&raw[1..], &valued);
    let mount_opt = a.value(&["mount", "m"]);
    let hints: Vec<&str> = a.pos.iter().map(String::as_str).collect();
    let client = || Client::discover(mount_opt, &hints);

    let result: Result<i32, String> = match cmd {
        "help" | "--help" | "-h" => {
            print!("{HELP}");
            Ok(0)
        }
        "version" | "--version" | "-V" => {
            println!("rewind {} (rewind-core {}, fuser 0.19)", env!("CARGO_PKG_VERSION"), rewind_core::VERSION);
            Ok(0)
        }
        "mount" => cmd_mount(&a).map(|_| 0),
        "umount" | "unmount" => cli::umount(&a).map(|_| 0),
        "fsck" if !a.pos.is_empty() => cmd_fsck_offline(&a.pos[0], &a).map(|_| 0),
        "run" => client().and_then(|c| cli::run(&c, &a)),
        other => client().and_then(|c| {
            match other {
                "status" => cli::status(&c, &a),
                "log" => cli::log(&c, &a),
                "versions" => cli::versions(&c, &a),
                "diff" => cli::diff(&c, &a),
                "cat" => cli::cat(&c, &a),
                "restore" => cli::restore(&c, &a),
                "undo" => cli::undo(&c, &a),
                "actors" => cli::actors(&c, &a),
                "guard" | "guardian" => cli::guard(&c, &a),
                "tag" | "tags" => cli::tag(&c, &a),
                "gc" => cli::gc(&c, &a),
                "fsck" => cli::fsck_online(&c, &a),
                "dashboard" => cli::dashboard(&c, &a),
                _ => Err(format!("unknown command `{other}` (try `rewind help`)")),
            }
            .map(|_| 0)
        }),
    };
    match result {
        Ok(0) => ExitCode::SUCCESS,
        Ok(code) => ExitCode::from(code.clamp(1, 255) as u8),
        Err(e) => fail(&e),
    }
}

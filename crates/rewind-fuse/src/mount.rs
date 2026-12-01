//! `rewind mount`：打开数据目录、挂载 FUSE、启动各个后台线程。

use crate::fsimpl::{notifier_loop, RewindFs};
use crate::http;
use crate::shared::*;
use crate::sys;
use fuser::{Config as FuseConfig, MountOption, Session};
use rewind_core::backend::DirBackend;
use rewind_core::fs::{Fs, Options};
use rewind_core::guardian::GuardMode;
use std::collections::HashMap;
use std::io::Write;
use std::net::TcpListener;
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, AtomicUsize};
use std::sync::{mpsc, Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

/// 挂载成功后交给主流程的东西：FUSE 会话、共享状态、失效通知的接收端、HTTP 监听套接字、数据目录的锁。
type Mounted = (Session<RewindFs>, Arc<Shared>, mpsc::Receiver<Notice>, TcpListener, std::fs::File);

pub struct MountArgs {
    pub store: PathBuf,
    pub mountpoint: PathBuf,
    pub http: String,
    pub threads: usize,
    pub guard: GuardMode,
    pub foreground: bool,
    pub dashboard: Option<PathBuf>,
    pub compress: bool,
    pub cache_mb: usize,
    pub commit_idle_ms: u64,
    pub auto_inval: bool,
    /// 向调度器申请高频（见 [`sys::request_high_frequency`]）。
    pub boost: bool,
}

impl Default for MountArgs {
    fn default() -> Self {
        let cores = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4);
        MountArgs {
            store: PathBuf::new(),
            mountpoint: PathBuf::new(),
            http: "127.0.0.1:0".into(),
            // 线程再多，单个大文件的顺序读写也不会更快（请求是串行到达的），反而让每个线程都跑不满频。
            threads: cores.clamp(2, 8),
            guard: GuardMode::Freeze,
            foreground: false,
            dashboard: None,
            compress: true,
            cache_mb: 512,
            commit_idle_ms: 2000,
            auto_inval: false,
            boost: true,
        }
    }
}

fn find_dashboard(explicit: Option<PathBuf>) -> Option<PathBuf> {
    if explicit.is_some() {
        return explicit;
    }
    if let Some(p) = std::env::var_os("REWIND_DASHBOARD") {
        return Some(PathBuf::from(p));
    }
    let exe = std::env::current_exe().ok()?;
    let beside = exe.parent()?.join("dashboard.html");
    beside.exists().then_some(beside)
}

pub fn run(args: MountArgs) -> Result<(), String> {
    std::fs::create_dir_all(&args.store).map_err(|e| format!("cannot create store {}: {e}", args.store.display()))?;
    let store = args.store.canonicalize().map_err(|e| format!("{}: {e}", args.store.display()))?;
    let mountpoint = args.mountpoint.canonicalize().map_err(|e| format!("mountpoint {}: {e}", args.mountpoint.display()))?;
    if !mountpoint.is_dir() {
        return Err(format!("mountpoint {} is not a directory", mountpoint.display()));
    }
    if mountpoint.starts_with(&store) || store.starts_with(&mountpoint) {
        return Err("the store and the mountpoint must not contain each other".into());
    }
    let dashboard = find_dashboard(args.dashboard.clone()).and_then(|p| p.canonicalize().ok());

    // 守护进程化必须发生在创建任何线程之前。
    let mut ready = if args.foreground { None } else { sys::daemonize(&store.join("daemon.log")).map_err(|e| format!("daemonize: {e}"))? };
    // 同样必须在创建任何线程之前：这个设置由之后创建的线程继承（事件循环线程、提交用的线程池、后台线程）。
    let boost = if !args.boost {
        // “关”就是关：把可能从父进程继承来的下限也清零。
        let _ = sys::request_high_frequency(0);
        "off"
    } else if sys::request_high_frequency(1024).is_ok() {
        "on"
    } else {
        "unavailable"
    };
    let fail = |ready: &mut Option<std::fs::File>, msg: String| -> String {
        if let Some(pipe) = ready.as_mut() {
            let _ = writeln!(pipe, "rewind: {msg}");
        }
        msg
    };

    let result = (|| -> Result<Mounted, String> {
        let lock = sys::lock_store(&store).map_err(|e| format!("{}: {e}", store.display()))?;
        let backend = Arc::new(DirBackend::open(&store).map_err(|e| e.to_string())?);
        let opts = Options {
            compress: args.compress,
            cache_bytes: args.cache_mb << 20,
            threads: 4,
            guard_mode: args.guard,
            root_uid: sys::getuid(),
            root_gid: sys::getgid(),
            tz_offset_secs: sys::tz_offset_secs(),
            ..Options::default()
        };
        let t0 = Instant::now();
        let mut fs = Fs::open(backend, opts, sys::now_ns()).map_err(|e| format!("cannot open store: {e}"))?;
        eprintln!("rewind: opened {} at @{} in {:.0} ms", store.display(), fs.head(), t0.elapsed().as_secs_f64() * 1e3);
        let api_actor = fs
            .register_actor(
                sys::getpid(),
                sys::now_ns() / 1_000_000,
                "rewind",
                &sys::proc_exe(sys::getpid()),
                "rewind (command line / dashboard)",
                None,
                None,
                Some("rewind"),
            )
            .map_err(|e| e.to_string())?;

        let listener = TcpListener::bind(&args.http).map_err(|e| format!("cannot listen on {}: {e}", args.http))?;
        let endpoint = format!("http://{}", listener.local_addr().map_err(|e| e.to_string())?);
        let token = sys::random_token();
        let ep_file = store.join("endpoint");
        std::fs::write(&ep_file, format!("{endpoint} token={token}\n")).map_err(|e| e.to_string())?;
        let _ = std::fs::set_permissions(&ep_file, std::fs::Permissions::from_mode(0o600));

        let (tx, rx) = mpsc::channel();
        let shared = Arc::new(Shared {
            fs: RwLock::new(fs),
            files: RwLock::new(HashMap::new()),
            handles: Mutex::new(HashMap::new()),
            dirs: Mutex::new(HashMap::new()),
            next_fh: AtomicU64::new(1),
            dirty_total: AtomicUsize::new(0),
            actors: Actors::default(),
            views: Mutex::new(Views::default()),
            perf: Perf::default(),
            inval_tx: Mutex::new(tx),
            cfg: Config {
                store: store.clone(),
                mountpoint: mountpoint.clone(),
                endpoint,
                token,
                owner_uid: sys::getuid(),
                owner_gid: sys::getgid(),
                flush_bytes: 64 << 20,
                dirty_limit: 1 << 30,
                commit_idle: Duration::from_millis(args.commit_idle_ms),
                commit_max_age: Duration::from_secs(30),
                sync_interval: Duration::from_secs(1),
                dashboard,
                auto_inval: args.auto_inval,
                freq_hint: boost,
            },
            started: Instant::now(),
            api_actor,
        });

        let mut cfg = FuseConfig::default();
        cfg.mount_options = vec![
            MountOption::FSName("rewindfs".into()),
            MountOption::Subtype("rewindfs".into()),
            // 权限检查交给内核（依据我们返回的 mode / uid / gid）。
            MountOption::DefaultPermissions,
            MountOption::NoAtime,
        ];
        cfg.n_threads = Some(args.threads.max(1));
        cfg.clone_fd = true;
        let session = Session::new(RewindFs { sh: shared.clone() }, &mountpoint, &cfg).map_err(|e| format!("mount failed: {e}"))?;
        Ok((session, shared, rx, listener, lock))
    })();

    let (mut session, shared, rx, listener, _lock) = match result {
        Ok(v) => v,
        Err(e) => return Err(fail(&mut ready, e)),
    };

    // 后台线程：缓存失效通知、定时提交与落盘、HTTP、信号。
    let notifier = session.notifier();
    std::thread::Builder::new().name("rewind-notify".into()).spawn(move || notifier_loop(notifier, rx)).map_err(|e| e.to_string())?;
    {
        let sh = shared.clone();
        std::thread::Builder::new()
            .name("rewind-flush".into())
            .spawn(move || {
                let mut last_sync = Instant::now();
                let mut synced = sh.fs_read().head();
                loop {
                    std::thread::sleep(Duration::from_millis(250));
                    sh.background_tick(&mut last_sync, &mut synced);
                }
            })
            .map_err(|e| e.to_string())?;
    }
    {
        let sh = shared.clone();
        std::thread::Builder::new().name("rewind-http-accept".into()).spawn(move || http::serve(sh, listener)).map_err(|e| e.to_string())?;
    }
    sys::install_stop_signals();
    {
        let mut unmounter = session.unmount_callable();
        let mp = mountpoint.clone();
        std::thread::Builder::new()
            .name("rewind-signal".into())
            .spawn(move || loop {
                std::thread::sleep(Duration::from_millis(150));
                if sys::stop_requested() {
                    eprintln!("rewind: signal received, unmounting {}", mp.display());
                    if let Err(e) = unmounter.unmount() {
                        eprintln!("rewind: unmount failed ({e}); trying a lazy unmount");
                        let _ = std::process::Command::new("fusermount3").arg("-u").arg("-z").arg(&mp).status();
                    }
                    break;
                }
            })
            .map_err(|e| e.to_string())?;
    }

    let banner = format!(
        "RewindFS mounted at {}\n  store      {}\n  dashboard  {}/?token={}\n  history    ls {}/.rewind/at/5m/\n  unmount    rewind umount {}\n",
        mountpoint.display(),
        store.display(),
        shared.cfg.endpoint,
        shared.cfg.token,
        mountpoint.display(),
        mountpoint.display()
    );
    match ready.take() {
        Some(mut pipe) => {
            let _ = write!(pipe, "ok\n{banner}");
        }
        None => print!("{banner}"),
    }
    eprintln!(
        "rewind: serving {} with {} FUSE threads, guardian mode {}, cpu frequency hint {}",
        mountpoint.display(),
        args.threads,
        args.guard.as_str(),
        boost
    );

    // 事件循环：直到文件系统被卸载才返回；返回时 fuser 会调用 Filesystem::destroy（提交、落盘、检查点）。
    let res = session.run();
    let _ = std::fs::remove_file(store.join("endpoint"));
    eprintln!("rewind: unmounted {}", mountpoint.display());
    res.map_err(|e| format!("session ended with an error: {e}"))
}

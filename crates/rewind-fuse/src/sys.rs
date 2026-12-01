//! 与操作系统打交道的薄封装：系统调用、`/proc`、时间。
//!
//! 整个 `rewind-fuse` 里的 `unsafe` 都集中在这个文件里，每一处都只是对一个 libc 调用的直接包装。

use std::ffi::CString;
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, RawFd};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

pub fn now_ns() -> i64 {
    match SystemTime::now().duration_since(UNIX_EPOCH) {
        Ok(d) => d.as_nanos() as i64,
        Err(e) => -(e.duration().as_nanos() as i64),
    }
}

pub fn getuid() -> u32 {
    // SAFETY: getuid / getgid 没有参数，也不会失败。
    unsafe { libc::getuid() }
}
pub fn getgid() -> u32 {
    // SAFETY: 同上。
    unsafe { libc::getgid() }
}
pub fn getpid() -> u32 {
    std::process::id()
}

/// 本地时区相对 UTC 的偏移（秒）。
#[allow(deprecated)] // libc 对 musl 的 time_t 标了“将来改为 64 位”的提示；x86-64 上它本来就是 64 位
pub fn tz_offset_secs() -> i32 {
    let t = (now_ns() / 1_000_000_000) as libc::time_t;
    // SAFETY: tm 是在栈上清零的普通结构体，localtime_r 只会写它。
    unsafe {
        let mut tm: libc::tm = std::mem::zeroed();
        if libc::localtime_r(&t, &mut tm).is_null() {
            return 0;
        }
        tm.tm_gmtoff as i32
    }
}

/// 把秒级时间戳格式化成本地时间 `YYYY-MM-DD HH:MM:SS`。
#[allow(deprecated)]
pub fn fmt_local(secs: i64, with_date: bool) -> String {
    let t = secs as libc::time_t;
    // SAFETY: 同 tz_offset_secs。
    let tm = unsafe {
        let mut tm: libc::tm = std::mem::zeroed();
        libc::localtime_r(&t, &mut tm);
        tm
    };
    if with_date {
        format!("{:04}-{:02}-{:02} {:02}:{:02}:{:02}", tm.tm_year + 1900, tm.tm_mon + 1, tm.tm_mday, tm.tm_hour, tm.tm_min, tm.tm_sec)
    } else {
        format!("{:02}:{:02}:{:02}", tm.tm_hour, tm.tm_min, tm.tm_sec)
    }
}

/// 128 位随机令牌（十六进制）。
pub fn random_token() -> String {
    let mut buf = [0u8; 16];
    if File::open("/dev/urandom").and_then(|mut f| f.read_exact(&mut buf)).is_err() {
        // 退路：时间与 pid 混合（只用于本机回环上的访问令牌）。
        let seed = now_ns() as u128 ^ ((getpid() as u128) << 64);
        buf = seed.to_le_bytes();
    }
    buf.iter().map(|b| format!("{b:02x}")).collect()
}

/// 对数据目录加排他锁，防止同一个仓库被挂载两次。返回的文件要一直持有。
pub fn lock_store(dir: &Path) -> io::Result<File> {
    let f = std::fs::OpenOptions::new().create(true).truncate(false).write(true).open(dir.join("LOCK"))?;
    // SAFETY: fd 来自刚打开的文件；flock 不涉及内存。
    let rc = unsafe { libc::flock(f.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
    if rc != 0 {
        return Err(io::Error::new(io::ErrorKind::AddrInUse, "store is in use by another rewind process"));
    }
    Ok(f)
}

/// 底层文件系统的空间情况：(总块数, 空闲块数, 可用块数, 块大小)。
pub fn statvfs(path: &Path) -> Option<(u64, u64, u64, u64)> {
    let c = CString::new(path.as_os_str().as_encoded_bytes()).ok()?;
    // SAFETY: c 是以 NUL 结尾的有效路径；st 由 statvfs 填写。
    unsafe {
        let mut st: libc::statvfs = std::mem::zeroed();
        if libc::statvfs(c.as_ptr(), &mut st) != 0 {
            return None;
        }
        Some((st.f_blocks as u64, st.f_bfree as u64, st.f_bavail as u64, st.f_frsize as u64))
    }
}

static STOP: AtomicBool = AtomicBool::new(false);

extern "C" fn on_signal(_sig: libc::c_int) {
    STOP.store(true, Ordering::SeqCst);
}

/// 安装 SIGINT / SIGTERM 处理函数：只置一个标志位，由专门的线程去卸载。
pub fn install_stop_signals() {
    // SAFETY: 处理函数只做一次原子写，是异步信号安全的。
    unsafe {
        libc::signal(libc::SIGINT, on_signal as *const () as usize);
        libc::signal(libc::SIGTERM, on_signal as *const () as usize);
        libc::signal(libc::SIGHUP, libc::SIG_IGN);
        libc::signal(libc::SIGPIPE, libc::SIG_IGN);
    }
}
pub fn stop_requested() -> bool {
    STOP.load(Ordering::SeqCst)
}

/// 告诉按负载调频的内核：调用它的线程——以及此后由它创建的所有线程，这个设置会被继承——一运行就需要高频。
///
/// FUSE 守护进程的工作线程是“突发”的：处理一个请求只要几十微秒到几毫秒，然后睡很久；内核又把请求**轮流**派给
/// 在 `/dev/fuse` 上等待的线程。调度器按线程的历史利用率给核心选频率（schedutil），这样的线程利用率永远很低，
/// 它所在的核心就一直停在最低频，解压、校验、哈希这些计算因此慢两三倍（评测报告第 3 节量过）。
/// `uclamp.min` 是内核为这种情形准备的提示：把“利用率的下限”设为 `min_util`（0–1024），调频时就按这个下限算。
/// 需要 Linux 5.3+ 且内核带 `CONFIG_UCLAMP_TASK`；普通用户可以对自己的线程设置。不支持时返回错误，调用方忽略即可
/// （不用 schedutil 的机器上它没有任何效果，也没有坏处）。
pub fn request_high_frequency(min_util: u32) -> io::Result<()> {
    /// `struct sched_attr`（include/uapi/linux/sched/types.h），到 `sched_util_max` 为止共 56 字节。
    #[repr(C)]
    struct SchedAttr {
        size: u32,
        sched_policy: u32,
        sched_flags: u64,
        sched_nice: i32,
        sched_priority: u32,
        sched_runtime: u64,
        sched_deadline: u64,
        sched_period: u64,
        sched_util_min: u32,
        sched_util_max: u32,
    }
    const SCHED_FLAG_KEEP_POLICY: u64 = 0x08;
    const SCHED_FLAG_KEEP_PARAMS: u64 = 0x10;
    const SCHED_FLAG_UTIL_CLAMP_MIN: u64 = 0x20;
    let attr = SchedAttr {
        size: std::mem::size_of::<SchedAttr>() as u32,
        sched_policy: 0,
        // 只改利用率下限；调度策略、优先级、nice 值一概不动。
        sched_flags: SCHED_FLAG_KEEP_POLICY | SCHED_FLAG_KEEP_PARAMS | SCHED_FLAG_UTIL_CLAMP_MIN,
        sched_nice: 0,
        sched_priority: 0,
        sched_runtime: 0,
        sched_deadline: 0,
        sched_period: 0,
        sched_util_min: min_util.min(1024),
        sched_util_max: 0,
    };
    // SAFETY: attr 是栈上一个布局与内核约定一致的结构体，调用期间有效，内核只读它；pid 0 表示当前线程。
    let rc = unsafe { libc::syscall(libc::SYS_sched_setattr, 0 as libc::pid_t, &attr as *const SchedAttr, 0 as libc::c_uint) };
    if rc == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

/// 守护进程化：fork 出子进程在后台运行，父进程等待子进程报告“挂载成功 / 失败”。
///
/// 必须在创建任何线程之前调用。在子进程里返回 `Some(通知父进程用的管道)`；
/// 父进程不会从这个函数返回（它在子进程报告后直接退出）。
pub fn daemonize(log_path: &Path) -> io::Result<Option<File>> {
    let mut fds = [0 as RawFd; 2];
    // SAFETY: fds 是长度为 2 的数组，pipe 只会写这两个元素。
    if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: 此时进程还是单线程的，fork 之后父子各自继续执行是安全的。
    let pid = unsafe { libc::fork() };
    if pid < 0 {
        return Err(io::Error::last_os_error());
    }
    if pid > 0 {
        // 父进程：等子进程的消息。
        // SAFETY: fds 是 pipe 刚返回的两个有效描述符，各自只被接管一次。
        let (mut rd, wr) = unsafe { (File::from_raw_fd(fds[0]), File::from_raw_fd(fds[1])) };
        drop(wr);
        let mut msg = String::new();
        let _ = rd.read_to_string(&mut msg);
        if let Some(rest) = msg.strip_prefix("ok\n") {
            print!("{rest}");
            let _ = io::stdout().flush();
            std::process::exit(0);
        }
        eprint!("{}", if msg.is_empty() { "rewind: daemon exited before the filesystem was mounted (see the log)\n" } else { &msg });
        std::process::exit(1);
    }
    // 子进程：脱离终端，标准输入输出改到日志文件。
    // SAFETY: 以下都是对当前进程自身描述符的常规操作。
    unsafe {
        libc::close(fds[0]);
        libc::setsid();
        let devnull = libc::open(c"/dev/null".as_ptr(), libc::O_RDWR);
        if devnull >= 0 {
            libc::dup2(devnull, 0);
            libc::close(devnull);
        }
    }
    if let Ok(log) = std::fs::OpenOptions::new().create(true).append(true).open(log_path) {
        // SAFETY: log 是有效的描述符；dup2 之后 1 / 2 指向日志文件。
        unsafe {
            libc::dup2(log.as_raw_fd(), 1);
            libc::dup2(log.as_raw_fd(), 2);
        }
    }
    // SAFETY: fds[1] 是管道的写端，只在这里被接管一次。
    Ok(Some(unsafe { File::from_raw_fd(fds[1]) }))
}

// ───────────────────────────── /proc ─────────────────────────────

#[derive(Clone, Debug, Default)]
pub struct ProcInfo {
    /// 进程状态字符（`R` 运行、`S` 睡眠、`Z` 僵尸……）。
    pub state: u8,
    pub ppid: u32,
    pub session: u32,
    /// 控制终端的设备号；0 表示没有控制终端。
    pub tty: i32,
    /// 内核的进程标志位（`PF_*`）。
    pub flags: u64,
    /// 进程启动时间（自开机起的时钟滴答数），与 pid 一起唯一标识一个进程。
    pub starttime: u64,
    pub comm: String,
}

/// 线程号 → 进程号（`/proc/<tid>/status` 的 `Tgid:`）。
pub fn tgid_of(tid: u32) -> Option<u32> {
    let s = std::fs::read_to_string(format!("/proc/{tid}/status")).ok()?;
    s.lines().find_map(|l| l.strip_prefix("Tgid:")).and_then(|v| v.trim().parse().ok())
}

/// 读取 `/proc/<pid>/stat`。comm 可能含有空格和括号，所以以最后一个 `)` 为界。
pub fn proc_info(pid: u32) -> Option<ProcInfo> {
    let s = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let open = s.find('(')?;
    let close = s.rfind(')')?;
    let comm = s.get(open + 1..close)?.to_string();
    let rest: Vec<&str> = s.get(close + 2..)?.split_ascii_whitespace().collect();
    // rest[0] = state, [1] = ppid, [2] = pgrp, [3] = session, [4] = tty_nr, [5] = tpgid, [6] = flags, …,
    // [19] = starttime（第 22 个字段）
    Some(ProcInfo {
        state: rest.first()?.bytes().next()?,
        ppid: rest.get(1)?.parse().ok()?,
        session: rest.get(3)?.parse().ok()?,
        tty: rest.get(4)?.parse().ok()?,
        flags: rest.get(6)?.parse().ok()?,
        starttime: rest.get(19)?.parse().ok()?,
        comm,
    })
}

/// `PF_FORKNOEXEC`：fork 出来之后还没有 exec 过 —— 它还是父进程的一份拷贝
/// （shell 的子 shell；或者一条命令刚被 fork 出来、正在打开重定向的目标文件、还没来得及 exec）。
pub const PF_FORKNOEXEC: u64 = 0x40;

/// 进程是否已经结束：不存在了，或者只剩一个等父进程回收的僵尸。
pub fn proc_gone(pid: u32) -> bool {
    proc_info(pid).is_none_or(|i| matches!(i.state, b'Z' | b'X'))
}

/// 进程所在的 cgroup（`/proc/<pid>/cgroup`）。cgroup v2 只有一行 `0::<路径>`；v1 取 systemd 的那个层级。
/// 根 cgroup 与 `init.scope` 没有区分度，不算。
///
/// 在用 systemd 的系统上，每次登录是一个 `session-N.scope`，每个服务是一个 `xxx.service`。
/// 进程可以靠两次 fork 脱离原来的进程树（被 1 号进程收养），却离不开自己的 cgroup —— 没有特权就迁移不了。
pub fn proc_cgroup(pid: u32) -> Option<String> {
    let s = std::fs::read_to_string(format!("/proc/{pid}/cgroup")).ok()?;
    let path = s.lines().find_map(|l| l.strip_prefix("0::")).or_else(|| s.lines().find_map(|l| l.split_once(":name=systemd:").map(|x| x.1)))?.trim();
    (!path.is_empty() && path != "/" && path != "/init.scope").then(|| path.to_string())
}

/// 进程的有效用户（`/proc/<pid>` 目录的属主）。
pub fn proc_uid(pid: u32) -> Option<u32> {
    use std::os::unix::fs::MetadataExt;
    std::fs::metadata(format!("/proc/{pid}")).ok().map(|m| m.uid())
}

/// 进程的标准输入是不是一个终端。读不到（别的用户的进程）按“不是”算。
pub fn proc_stdin_is_tty(pid: u32) -> bool {
    std::fs::read_link(format!("/proc/{pid}/fd/0")).is_ok_and(|p| {
        let p = p.to_string_lossy();
        p.starts_with("/dev/pts/") || p.starts_with("/dev/tty")
    })
}

pub fn proc_exe(pid: u32) -> String {
    std::fs::read_link(format!("/proc/{pid}/exe")).map(|p| p.to_string_lossy().into_owned()).unwrap_or_default()
}

/// 进程的命令行参数（`/proc/<pid>/cmdline`，以 NUL 分隔）。
pub fn proc_argv(pid: u32) -> Vec<String> {
    let raw = std::fs::read(format!("/proc/{pid}/cmdline")).unwrap_or_default();
    raw.split(|b| *b == 0).filter(|p| !p.is_empty()).map(|p| String::from_utf8_lossy(p).into_owned()).collect()
}

/// 进程启动的墙上时间（毫秒）：开机时间 + 启动滴答数 / 每秒滴答数。
pub fn proc_start_ms(starttime: u64) -> i64 {
    static BOOT: std::sync::OnceLock<(i64, i64)> = std::sync::OnceLock::new();
    let (btime, hz) = *BOOT.get_or_init(|| {
        let btime = std::fs::read_to_string("/proc/stat")
            .ok()
            .and_then(|s| s.lines().find_map(|l| l.strip_prefix("btime ").and_then(|v| v.trim().parse::<i64>().ok())))
            .unwrap_or(0);
        // SAFETY: sysconf 没有内存方面的前置条件。
        let hz = unsafe { libc::sysconf(libc::_SC_CLK_TCK) } as i64;
        (btime, if hz > 0 { hz } else { 100 })
    });
    btime * 1000 + starttime as i64 * 1000 / hz
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 读回当前线程的 uclamp.min（`sched_getattr`；结构体布局见 [`request_high_frequency`]）。
    fn current_util_min() -> Option<u32> {
        let mut buf = [0u32; 14];
        // SAFETY: buf 是 56 字节的可写缓冲，我们告诉内核的长度也是 56。
        let rc = unsafe { libc::syscall(libc::SYS_sched_getattr, 0 as libc::pid_t, buf.as_mut_ptr(), 56 as libc::c_uint, 0 as libc::c_uint) };
        (rc == 0).then(|| buf[12])
    }

    #[test]
    fn the_frequency_hint_is_set_inherited_and_can_be_cleared() {
        // 不支持 uclamp 的内核上这个调用返回错误，守护进程照常运行；只在支持时检查效果。
        if request_high_frequency(1024).is_err() {
            return;
        }
        assert_eq!(current_util_min(), Some(1024));
        // 之后创建的线程继承这个设置：事件循环线程、提交用的线程池都是这样得到它的。
        let child = std::thread::spawn(current_util_min).join().unwrap();
        assert_eq!(child, Some(1024));
        request_high_frequency(0).unwrap();
        assert_eq!(current_util_min(), Some(0));
    }
}

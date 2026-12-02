#!/usr/bin/env python3
"""评测编排的公共部分：被测对象（Target）的挂载 / 卸载 / 清理、子进程与结果记录。

只依赖 Python 标准库（服务器上的 python3.10 没有 numpy / matplotlib；统计与出图在本机做）。

被测对象一共六个，分两组，每组内部只有“软件栈”不同、存储介质相同：

    内存组（隔离出纯软件开销）        磁盘组（带真实的 fsync 代价）
    ───────────────────────────      ───────────────────────────
    tmpfs            原生             ext4-nvme        原生
    passthru-tmpfs   纯 FUSE 透传     passthru-nvme    纯 FUSE 透传
    rewind-tmpfs     RewindFS         rewind-nvme      RewindFS

所有挂载点都登记在案，进程退出（包括被 Ctrl-C / SIGTERM 打断）时一律卸载并结束守护进程。
"""
import atexit
import json
import os
import shlex
import shutil
import signal
import socket
import subprocess
import sys
import time

RWS = os.environ.get("RWS", "/dev/shm/rewindfs-oscourse")
EVAL = os.environ.get("EVAL", RWS + "/eval")
NVME = os.environ.get("NVME") or f"/data3/{os.environ.get('USER', 'user')}/rewindfs-eval"
RWBENCH = os.environ.get("RWBENCH", EVAL + "/bin/rwbench")
REWIND = os.environ.get("REWIND") or (EVAL + "/kernel/current/rewind" if os.path.exists(EVAL + "/kernel/current/rewind") else RWS + "/stable/bin/rewind")
REWIND = os.path.realpath(REWIND)     # 解析掉 current 这个符号链接：一次运行自始至终用同一个二进制
WORK = EVAL + "/work"
RESULTS = os.environ.get("RESULTS", EVAL + "/results")
MAX_THREADS = 32

# 透传对照组的挂载参数：与 RewindFS 守护进程和内核协商的选项逐项一致（SPEC §6.1），
# 保证两者只差“用户态做了什么”——
#   default_permissions、noatime；ATOMIC_O_TRUNC、PARALLEL_DIROPS、AUTO_INVAL_DATA、READDIRPLUS(+AUTO)、
#   CACHE_SYMLINKS；max_write = max_readahead = 1 MiB，max_background = 64；clone_fd；8 个事件循环线程；
#   open 返回 FOPEN_KEEP_CACHE；属性 / 目录项缓存 60 s；不开 writeback cache；不实现扩展属性；
#   不开 FUSE_AUTO_INVAL_DATA（M2.1 起 RewindFS 默认不开；用 harness/repro/fuse_cache_probe.py 核对过
#   两者在“写 → 读”各阶段到达守护进程的请求种类与数量完全相同）；
#   向调度器申请高频（--boost：与 RewindFS M2.5 起默认做的事完全相同，对自己的线程设置 uclamp.min = 1024）。
PASSTHRU_FLAGS = os.environ.get(
    "PASSTHRU_FLAGS",
    "--threads 8 --clone-fd --default-permissions --noatime --atomic-trunc --parallel-dirops --readdirplus "
    "--cache-symlinks --keep-cache --ttl-ms 60000 --max-write 1M --max-readahead 1M --max-background 64 --no-auto-inval --boost",
).split()
# RewindFS 的挂载参数。默认关掉 Guardian：性能与正确性测试的负载里有大量“用随机字节覆写已有文件”，
# 会被（正确地）判为异常并熔断测试进程自己；Guardian 的开销与效果另有专门的测试（guardian.py）。
REWIND_FLAGS = os.environ.get("REWIND_FLAGS", "--guard off").split()

_live = []  # 所有尚未卸载的 Target
UNEXPECTED_EXITS = []  # 守护进程在测试中途自己退出了（崩溃 / 被别人卸载）：每次一条记录


def log(*a):
    print(time.strftime("[%H:%M:%S]"), *a, file=sys.stderr, flush=True)


def sh(cmd, check=True, timeout=None, env=None, cwd=None, capture=True):
    """运行一条命令，返回 (退出码, 标准输出, 标准错误)。cmd 可以是列表或字符串（字符串走 bash）。"""
    shell = isinstance(cmd, str)
    p = subprocess.run(
        cmd if not shell else ["bash", "-c", cmd],
        stdout=subprocess.PIPE if capture else None,
        stderr=subprocess.PIPE if capture else None,
        text=True, timeout=timeout, env=env, cwd=cwd,
    )
    if check and p.returncode != 0:
        raise RuntimeError(f"command failed ({p.returncode}): {cmd}\n{(p.stderr or '')[-2000:]}")
    return p.returncode, p.stdout or "", p.stderr or ""


def run_json(cmd, check=True, timeout=None, env=None, cwd=None):
    """运行一个 rwbench 子命令，解析它最后一行输出的 JSON。"""
    rc, out, err = sh(cmd, check=False, timeout=timeout, env=env, cwd=cwd)
    lines = [l for l in out.strip().splitlines() if l.startswith("{")]
    if not lines:
        raise RuntimeError(f"no JSON from {cmd} (rc={rc}): {err[-1500:]}")
    d = json.loads(lines[-1])
    d["_rc"] = rc
    if check and rc != 0:
        raise RuntimeError(f"{cmd} failed rc={rc}: {json.dumps(d)[:1500]}")
    return d


def timed(cmd, cwd=None, env=None, check=True, timeout=None):
    """计时运行一条命令（墙上时间，秒）。"""
    t0 = time.perf_counter()
    rc, out, err = sh(cmd, check=check, cwd=cwd, env=env, timeout=timeout)
    return time.perf_counter() - t0, rc, out, err


def loadavg():
    with open("/proc/loadavg") as f:
        return [float(x) for x in f.read().split()[:3]]


def is_mounted(path):
    path = os.path.realpath(path)
    with open("/proc/mounts") as f:
        for line in f:
            parts = line.split()
            if len(parts) > 1 and parts[1].replace("\\040", " ") == path:
                return True
    return False


def unmount(path, tries=30):
    """卸载一个 FUSE 挂载点（包括守护进程已死、只剩空壳的情况）。"""
    for i in range(tries):
        if not is_mounted(path):
            return True
        rc, _, err = sh(["fusermount3", "-u", path], check=False)
        if rc == 0:
            return True
        time.sleep(0.2)
    sh(["fusermount3", "-u", "-z", path], check=False)  # 最后手段：惰性卸载
    time.sleep(0.2)
    return not is_mounted(path)


def rewind_umount(mnt, proc, timeout=600):
    """用 `rewind umount` 正常卸载（提交、落盘、必要时写检查点），并回收守护进程。

    `rewind umount` 会等 /proc/<pid> 消失才返回；而守护进程是本脚本的子进程，退出后在被 wait() 回收之前
    是僵尸进程，/proc/<pid> 仍然存在。所以要有一个线程同时在 wait()，否则它会白等满 60 秒
    （这是缺陷 #4，M2.3 已修复；这里的写法对修复前后的版本都适用）。
    """
    import threading
    reaper = None
    if proc is not None:
        reaper = threading.Thread(target=proc.wait, daemon=True)
        reaper.start()
    sh([REWIND, "umount", mnt], check=False, timeout=timeout)
    if reaper is not None:
        reaper.join(timeout=60)


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def proc_cpu_secs(pid):
    """进程（含全部线程）累计的 用户态+内核态 CPU 秒数。"""
    try:
        with open(f"/proc/{pid}/stat") as f:
            fields = f.read().rsplit(")", 1)[1].split()
        return (int(fields[11]) + int(fields[12])) / os.sysconf("SC_CLK_TCK")
    except (OSError, IndexError, ValueError):
        return None


def proc_mem(pid):
    """返回 {rss_kb, hwm_kb, threads}。"""
    out = {}
    try:
        with open(f"/proc/{pid}/status") as f:
            for line in f:
                k, _, v = line.partition(":")
                if k == "VmRSS":
                    out["rss_kb"] = int(v.split()[0])
                elif k == "VmHWM":
                    out["hwm_kb"] = int(v.split()[0])
                elif k == "Threads":
                    out["threads"] = int(v.split()[0])
    except OSError:
        pass
    return out


def set_uclamp_min(pid, value=1024):
    """给进程的每个线程设置调度器的利用率下限（uclamp.min，0–1024）：告诉按负载调频的内核“这些线程一运行就需要高频”。

    等价于 `uclampset -a -m <value> -p <pid>`；普通用户对自己的进程就可以设置。返回 {"threads", "errors"}。
    """
    import ctypes
    import struct
    libc = ctypes.CDLL(None, use_errno=True)
    # struct sched_attr { u32 size, policy; u64 flags; s32 nice; u32 prio; u64 runtime, deadline, period; u32 util_min, util_max; }
    # flags = SCHED_FLAG_KEEP_POLICY | SCHED_FLAG_KEEP_PARAMS | SCHED_FLAG_UTIL_CLAMP_MIN：只改下限，其余原样
    attr = struct.pack("=IIQiIQQQII", 56, 0, 0x08 | 0x10 | 0x20, 0, 0, 0, 0, 0, value, 0)
    n = errors = 0
    try:
        tids = os.listdir(f"/proc/{pid}/task")
    except OSError:
        tids = []
    for tid in tids:
        n += 1
        if libc.syscall(314, int(tid), ctypes.c_char_p(attr), 0) != 0:  # 314 = sched_setattr（x86-64）
            errors += 1
    return {"threads": n, "errors": errors, "value": value}


def du_bytes(path):
    """目录下所有普通文件的表观大小之和、以及实际占用块之和。"""
    apparent = blocks = files = 0
    for root, _, names in os.walk(path):
        for n in names:
            try:
                st = os.lstat(os.path.join(root, n))
            except OSError:
                continue
            apparent += st.st_size
            blocks += st.st_blocks * 512
            files += 1
    return {"apparent": apparent, "allocated": blocks, "files": files}


def rm_rf(path):
    if os.path.isdir(path) and not os.path.islink(path):
        # 测试里会造出属主自己都进不去的目录（权限位测试），先放开再删。
        for root, dirs, _ in os.walk(path):
            for d in dirs:
                try:
                    os.chmod(os.path.join(root, d), 0o700)
                except OSError:
                    pass
        shutil.rmtree(path, ignore_errors=True)
    elif os.path.lexists(path):
        os.unlink(path)


class Target:
    """一个被测对象。`path` 是负载应当在其中读写的目录。"""

    def __init__(self, name, tag=None):
        if name not in TARGETS:
            raise ValueError(f"unknown target {name}; known: {', '.join(TARGETS)}")
        self.name = name
        self.kind, self.backend = TARGETS[name]
        base = WORK if self.backend == "tmpfs" else NVME + "/work"
        # 目录名里带上编排脚本的名字：perf.py 与 correctness.py 同时运行时各用各的目录。
        # （教训：阶段三第一轮里两个脚本用了同一个目录，后启动的那个把先启动的挂载点卸掉了。）
        tag = tag or f"{name}-{os.path.splitext(os.path.basename(sys.argv[0]))[0]}"
        self.tag = tag
        self.root = f"{base}/{tag}"
        # 挂载点一律放在 tmpfs 上（挂载点本身只是个空目录，放哪都一样）
        self.mnt = f"{WORK}/mnt-{tag}"
        self._lock = None
        self.store = self.root + "/store"   # passthru 的后备目录 / RewindFS 的 store
        self.proc = None
        self.logf = None
        self.port = None
        self.extra_flags = []
        self.path = self.root + "/data" if self.kind == "native" else self.mnt

    # ── 生命周期 ──
    def setup(self, fresh=True):
        import fcntl
        os.makedirs(WORK, exist_ok=True)
        self._lock = open(f"{WORK}/.lock-{self.tag}", "w")
        try:
            fcntl.flock(self._lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            raise SystemExit(f"target {self.tag} is in use by another harness process")
        if fresh:
            self.destroy()
        os.makedirs(self.root, exist_ok=True)
        if self.kind == "native":
            os.makedirs(self.path, exist_ok=True)
        else:
            os.makedirs(self.store, exist_ok=True)
            os.makedirs(self.mnt, exist_ok=True)
            self.mount()
        return self

    def mount(self):
        if self.kind == "native":
            return
        if is_mounted(self.mnt):
            raise RuntimeError(f"{self.mnt} is already mounted")
        os.makedirs(EVAL + "/logs", exist_ok=True)
        self.logf = open(f"{EVAL}/logs/daemon-{os.path.basename(self.mnt)}.log", "ab")
        if self.kind == "passthru":
            cmd = [RWBENCH, "passthru", self.store, self.mnt] + PASSTHRU_FLAGS + self.extra_flags
        else:
            self.port = free_port()
            cmd = [REWIND, "mount", self.store, self.mnt, "--http", f"127.0.0.1:{self.port}", "-f"] + REWIND_FLAGS + self.extra_flags
        # prefix：包在守护进程命令前面的包装器（如 taskset -c 4,5；它们都是 exec 式的，进程号不变）
        cmd = list(getattr(self, "prefix", None) or []) + cmd
        self.cmd = cmd
        self.proc = subprocess.Popen(cmd, stdout=self.logf, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL)
        if self not in _live:
            _live.append(self)
        t0 = time.time()
        while not is_mounted(self.mnt):
            if self.proc.poll() is not None:
                raise RuntimeError(f"daemon exited early (rc={self.proc.returncode}): {' '.join(cmd)}; see {self.logf.name}")
            if time.time() - t0 > 60:
                raise RuntimeError(f"mount timeout: {' '.join(cmd)}")
            time.sleep(0.02)
        self.mount_secs = time.time() - t0
        # 可选：从外部给守护进程的每个线程设置 uclamp.min（对照实验用；之后新建的线程会继承）
        u = getattr(self, "uclamp_min", None)
        if u is None and os.environ.get("EVAL_UCLAMP_MIN"):
            u = int(os.environ["EVAL_UCLAMP_MIN"])
        if u is not None:
            self.uclamp_result = set_uclamp_min(self.proc.pid, u)

    def check_alive(self, where=""):
        """守护进程是否还活着、挂载点是否还在。不在的话记一笔（并返回 False）。"""
        if self.kind == "native" or self.proc is None:
            return True
        rc = self.proc.poll()
        mounted = is_mounted(self.mnt)
        if rc is None and mounted:
            return True
        tail = ""
        try:
            with open(self.logf.name, "rb") as f:
                tail = f.read()[-1500:].decode("utf-8", "replace")
        except Exception:  # noqa
            pass
        UNEXPECTED_EXITS.append({"target": self.name, "where": where, "daemon_rc": rc, "still_mounted": mounted, "time": time.time(), "log_tail": tail})
        log(f"!!! daemon of {self.name} is gone unexpectedly (rc={rc}, mounted={mounted}) at {where}")
        return False

    def umount(self):
        if self.kind == "native":
            return
        self.check_alive("before umount")
        if self.kind == "rewind" and self.proc is not None and self.proc.poll() is None and is_mounted(self.mnt):
            # 正常卸载走 `rewind umount`：提交、落盘、（必要时）写检查点，并等守护进程退出。
            rewind_umount(self.mnt, self.proc)
        unmount(self.mnt)
        if self.proc is not None:
            try:
                self.proc.wait(timeout=30)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait()
            self.proc = None
        if self.logf:
            self.logf.close()
            self.logf = None
        if self in _live:
            _live.remove(self)

    def kill_daemon(self, sig=signal.SIGKILL):
        """模拟守护进程崩溃：直接发信号，然后清掉残留的死挂载点。"""
        if self.proc is not None:
            self.proc.send_signal(sig)
            self.proc.wait()
            self.proc = None
        unmount(self.mnt)
        if self in _live:
            _live.remove(self)

    def remount(self, evict=False):
        """重新挂载（丢掉 FUSE 层与守护进程自身的全部缓存）；`evict` 时顺便把后备文件逐出页缓存。"""
        if self.kind == "native":
            if evict:
                return self.evict()
            return None
        self.umount()
        ev = self.evict() if evict else None
        self.mount()
        return ev

    def evict(self):
        """对后备数据做 fsync + fadvise(DONTNEED)，返回驱逐前后的页缓存驻留比例（tmpfs 上无效）。"""
        d = self.path if self.kind == "native" else self.store
        return run_json([RWBENCH, "evict", "--dir", d])

    def teardown(self):
        self.umount()

    def reset(self):
        """回到“刚建好、空的”状态：原生清空目录；FUSE 对象卸载、清空后备目录 / 数据目录、重新挂载。

        性能测试的每个测量都从这里开始，保证 RewindFS 不背着之前的测量留下的历史。
        """
        if self.kind == "native":
            rm_rf(self.path)
            os.makedirs(self.path, exist_ok=True)
            return
        self.umount()
        rm_rf(self.store)
        os.makedirs(self.store, exist_ok=True)
        self.mount()

    def destroy(self):
        self.umount()
        if self.kind != "native" and is_mounted(self.mnt):
            raise RuntimeError(f"cannot unmount {self.mnt}")
        rm_rf(self.root)
        if self.kind != "native":
            rm_rf(self.mnt)

    # ── 观测 ──
    @property
    def pid(self):
        return self.proc.pid if self.proc else None

    def daemon_cpu(self):
        return proc_cpu_secs(self.pid) if self.pid else 0.0

    def daemon_mem(self):
        return proc_mem(self.pid) if self.pid else {}

    def store_usage(self):
        return du_bytes(self.store if self.kind != "native" else self.path)

    def api(self, method, params=None, check=True):
        """调用 RewindFS 的 JSON API（仅 rewind 目标）。返回 (result, 耗时秒)。"""
        env = dict(os.environ)
        t0 = time.perf_counter()
        rc, out, err = sh([RWBENCH, "api", "--mnt", self.mnt, method, json.dumps(params or {})], check=False, env=env)
        dt = time.perf_counter() - t0
        try:
            d = json.loads(out.strip().splitlines()[-1])
        except (ValueError, IndexError):
            raise RuntimeError(f"api {method}: bad output: {out[-500:]} {err[-500:]}")
        if rc != 0 and check:
            raise RuntimeError(f"api {method} failed: {d}")
        return d, dt

    def describe(self):
        return {"target": self.name, "kind": self.kind, "backend": self.backend,
                "flags": (PASSTHRU_FLAGS if self.kind == "passthru" else REWIND_FLAGS if self.kind == "rewind" else []) + self.extra_flags}


TARGETS = {
    "tmpfs": ("native", "tmpfs"),
    "passthru-tmpfs": ("passthru", "tmpfs"),
    "rewind-tmpfs": ("rewind", "tmpfs"),
    "ext4-nvme": ("native", "nvme"),
    "passthru-nvme": ("passthru", "nvme"),
    "rewind-nvme": ("rewind", "nvme"),
}


def cleanup_all():
    for t in list(_live):
        try:
            t.umount()
        except Exception as e:  # noqa
            log("cleanup:", t.mnt, e)


def _on_signal(signum, frame):
    log(f"signal {signum}: unmounting everything and exiting")
    cleanup_all()
    os._exit(130)


atexit.register(cleanup_all)
signal.signal(signal.SIGINT, _on_signal)
signal.signal(signal.SIGTERM, _on_signal)


class Sink:
    """把结果一行一条 JSON 追加到 results/raw/<suite>.jsonl。每条都带上采集时刻与系统负载。"""

    def __init__(self, suite, fresh=False):
        os.makedirs(RESULTS + "/raw", exist_ok=True)
        self.path = f"{RESULTS}/raw/{suite}.jsonl"
        self.suite = suite
        if fresh and os.path.exists(self.path):
            os.rename(self.path, self.path + time.strftime(".%Y%m%d-%H%M%S.bak"))
        self.f = open(self.path, "a")

    def close(self):
        """结束时调用：把“守护进程中途意外退出”的记录写进结果（没有也写一条，表示检查过了）。"""
        self.put(test="_daemon_unexpected_exits", count=len(UNEXPECTED_EXITS), events=UNEXPECTED_EXITS)

    def put(self, **row):
        row.setdefault("suite", self.suite)
        row.setdefault("ts", time.time())
        row.setdefault("loadavg", loadavg())
        self.f.write(json.dumps(row, ensure_ascii=False) + "\n")
        self.f.flush()
        return row


def machine_info():
    def first(cmd):
        try:
            return sh(cmd, check=False)[1].strip()
        except Exception:
            return ""
    info = {
        "kernel": first("uname -r"),
        "os": first(". /etc/os-release; echo $PRETTY_NAME"),
        "cpu_model": first("lscpu | sed -n 's/^Model name: *//p' | head -1"),
        "sockets": first("lscpu | sed -n 's/^Socket(s): *//p'"),
        "cores_per_socket": first("lscpu | sed -n 's/^Core(s) per socket: *//p'"),
        "threads": os.cpu_count(),
        "mem_total_gb": round(os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES") / 2**30),
        "nvme_model": first("cat /sys/block/nvme3n1/device/model"),
        "nvme_fs": first("findmnt -no FSTYPE,OPTIONS -T " + shlex.quote(os.path.dirname(NVME)) + " | head -1"),
        "fusermount3": first("fusermount3 -V"),
        "rustc": first("rustc -V"),
        "rwbench": first([RWBENCH, "version"]),
        "rewind_binary": REWIND,
        "rewind_version_file": first(["cat", os.path.join(os.path.dirname(REWIND), "VERSION")]),
        "rewind_sha256": first(["sha256sum", REWIND]).split(" ")[0],
        "loadavg": loadavg(),
        "shared_machine": True,
        "root": False,
        "time": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
    }
    return info


def parse_targets(s, default):
    names = [x for x in (s or default).split(",") if x]
    for n in names:
        if n not in TARGETS:
            raise SystemExit(f"unknown target {n}; known: {', '.join(TARGETS)}")
    return names

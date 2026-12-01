#!/usr/bin/env python3
"""线程数与调频实验：FUSE 守护进程的线程为什么跑不快，以及一句调度提示能挽回多少。

用法（在服务器上，机器上没有别的评测在跑的时候）：
    source bench/env.sh
    python3 bench/harness/threads.py --reps 3 --fresh

背景。M2.4 的性能数据里有一处不合常理：重新挂载后的单路顺序读，RewindFS 每解一个数据块花的时间是微基准里的
三倍；把事件循环线程数从 8 降到 2，同一个二进制反而快了一倍。排查后发现与代码无关 —— 这台服务器按负载调频
（见结果里的 cpufreq），而内核把 FUSE 请求**轮流**派给在 /dev/fuse 上等待的线程（等待队列先进先出）：
每个线程都是“干一下、歇很久”，调度器眼里它们的利用率很低，所在的核心一直升不了频。M2.5 起守护进程对自己的
线程设置 uclamp.min（向调度器申请高频）。本实验把这两件事都量出来：

  * 两个自变量：事件循环线程数（RewindFS 的默认值是 8）× 调度提示开 / 关。
        bN       N 个线程，提示开（M2.5 起的默认行为）
        pN       N 个线程，提示关（M2.4 及以前的行为：rewind --no-boost；透传对照组不加 --boost）
        p8@2cpu  对照：8 个线程、提示关，但用 taskset 把守护进程绑在 2 个核上（线程数不变，只让核心保持繁忙）
  * 被测对象：RewindFS 与纯 FUSE 透传（内存组），其余挂载参数与性能评测完全一致。
  * 每组配置测：单路顺序写、8 路顺序写、单路顺序读、单路 4 KiB 随机读、8 路顺序读、8 路 4 KiB 随机读、
    单路“每次写都 fdatasync”的 4 KiB 随机写。读一律是“重新挂载后首次访问”的口径（每个请求都到守护进程走一趟）。
  * 同时记录：每 5 ms 看一眼守护进程的各个线程，处于运行态的，记下它所在核心此刻的频率（scaling_cur_freq）；
    RewindFS 还记录守护进程内部 read / fsync 处理函数的平均耗时（同样的工作，花的时间不同）。

方法学与 perf.py 相同：先做 1 次不计入结果的预热；配置的先后顺序每轮打乱（种子固定），
同一个配置在两个被测对象之间轮流执行；每个测量从全新的数据目录开始。
"""
import argparse
import os
import random
import statistics
import sys
import threading
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import common  # noqa: E402
from common import *  # noqa: E402,F401,F403
from perf import row  # noqa: E402

CPU = "/sys/devices/system/cpu/cpu%d/"
BASE_PASSTHRU = list(common.PASSTHRU_FLAGS)


def read_text(path):
    try:
        with open(path) as f:
            return f.read().strip()
    except OSError:
        return None


class FreqSampler(threading.Thread):
    """每隔 interval 秒看一眼守护进程的每个线程：处于运行态（R）的，记下它所在核心此刻的频率。"""

    def __init__(self, pid, interval=0.005):
        super().__init__(daemon=True)
        self.pid, self.interval = pid, interval
        self.stop_ev = threading.Event()
        self.khz, self.cores, self.ticks = [], set(), 0

    def run(self):
        task_dir = f"/proc/{self.pid}/task"
        while not self.stop_ev.is_set():
            self.ticks += 1
            try:
                tids = os.listdir(task_dir)
            except OSError:
                break
            for tid in tids:
                try:
                    with open(f"{task_dir}/{tid}/stat") as f:
                        fields = f.read().rsplit(")", 1)[1].split()
                    if fields[0] != "R":
                        continue
                    cpu = int(fields[36])  # 第 39 个字段：最近一次运行所在的处理器
                    khz = int(read_text(CPU % cpu + "cpufreq/scaling_cur_freq") or 0)
                except (OSError, IndexError, ValueError):
                    continue
                if khz:
                    self.khz.append(khz)
                    self.cores.add(cpu)
            self.stop_ev.wait(self.interval)

    def finish(self):
        self.stop_ev.set()
        self.join(timeout=5)
        out = {"ticks": self.ticks, "samples": len(self.khz), "cores_seen": len(self.cores)}
        if self.khz:
            out.update(mean_mhz=round(statistics.fmean(self.khz) / 1000), median_mhz=round(statistics.median(self.khz) / 1000),
                       running_threads_mean=round(len(self.khz) / max(1, self.ticks), 2))
        return out


def cpufreq_info():
    n = os.cpu_count() or 1
    govs, drivers, cur = {}, {}, []
    for c in range(n):
        g = read_text(CPU % c + "cpufreq/scaling_governor")
        d = read_text(CPU % c + "cpufreq/scaling_driver")
        f = read_text(CPU % c + "cpufreq/scaling_cur_freq")
        if g:
            govs[g] = govs.get(g, 0) + 1
        if d:
            drivers[d] = drivers.get(d, 0) + 1
        if f:
            cur.append(int(f) / 1000)
    mhz = lambda name: (lambda v: round(int(v) / 1000) if v else None)(read_text(CPU % 0 + "cpufreq/" + name))  # noqa: E731
    return {"governors": govs, "drivers": drivers, "min_mhz": mhz("cpuinfo_min_freq"), "max_mhz": mhz("cpuinfo_max_freq"),
            "now_mean_mhz": round(statistics.fmean(cur)) if cur else None, "now_median_mhz": round(statistics.median(cur)) if cur else None,
            "cpus_at_or_below_1000_mhz": sum(1 for x in cur if x <= 1000), "cpus": n}


def quiet_cpus(k, secs=1.0):
    """挑 k 个此刻最空闲、互不为超线程兄弟、位于同一个物理 CPU 上的核心（用于“8 个线程绑 2 个核”的对照）。"""
    def snap():
        out = {}
        with open("/proc/stat") as f:
            for line in f:
                p = line.split()
                if p[0].startswith("cpu") and p[0] != "cpu":
                    v = [int(x) for x in p[1:9]]
                    out[int(p[0][3:])] = (v[3] + v[4], sum(v))  # (idle + iowait, total)
        return out
    allowed = os.sched_getaffinity(0)
    a = snap()
    time.sleep(secs)
    b = snap()
    idle = {c: (b[c][0] - a[c][0]) / max(1, b[c][1] - a[c][1]) for c in b if c in a and c in allowed}
    topo = lambda c: (read_text(CPU % c + "topology/physical_package_id"), read_text(CPU % c + "topology/core_id"))  # noqa: E731
    picked, cores, pkg = [], set(), None
    for c in sorted(idle, key=lambda c: (-round(idle[c], 2), c)):
        p, core = topo(c)
        if pkg is None:
            pkg = p
        if p != pkg or (p, core) in cores:
            continue
        picked.append(c)
        cores.add((p, core))
        if len(picked) == k:
            break
    return sorted(picked)


def configure(t, workers, cpus, boost):
    if t.kind == "passthru":
        flags = [f for f in BASE_PASSTHRU if f != "--boost"] + (["--boost"] if boost else [])
        flags[flags.index("--threads") + 1] = str(workers)
        common.PASSTHRU_FLAGS = flags
        t.extra_flags = []
    else:
        t.extra_flags = ["--threads", str(workers)] + ([] if boost else ["--no-boost"])
    t.prefix = ["taskset", "-c", ",".join(str(c) for c in cpus)] if cpus else []


def io(t, d, read_phase=False, **kw):
    cmd = [RWBENCH, "io", "--dir", d]  # noqa: F405
    for k, v in kw.items():
        cmd += ["--" + k.replace("_", "-"), str(v)]
    sampler = FreqSampler(t.pid)
    c0 = t.daemon_cpu()
    sampler.start()
    try:
        r = run_json(cmd, timeout=900)  # noqa: F405
    finally:
        freq = sampler.finish()
    c1 = t.daemon_cpu()
    r["daemon_cpu_secs"] = (c1 - c0) if c0 is not None and c1 is not None else None
    r["freq"] = freq
    if read_phase and t.kind == "rewind":
        # 读之前刚重新挂载过：守护进程的计数器只包含这一个阶段
        try:
            st, _ = t.api("stats")
            r["handler_read"] = (st.get("perf") or {}).get("read")
            r["handler"] = {k: v for k, v in (st.get("perf") or {}).items() if k in ("read", "write", "fsync", "commit", "flush")}
            r["chunk_cache"] = st.get("cache")
        except Exception as e:  # noqa
            r["handler_error"] = str(e)[-200:]
    return r


def run_one(t, label, workers, cpus, boost, rep, sink, args):
    configure(t, workers, cpus, boost)
    t.reset()
    one, par = t.path + "/one", t.path + "/par"
    n = args.par
    w1 = io(t, one, rw="seqwrite", bs="1M", size=args.size, threads=1, pattern="text", fsync="end", name="f", seed=rep + 101)
    wp = io(t, par, rw="seqwrite", bs="1M", size=args.par_size, threads=n, pattern="text", fsync="end", name="p", seed=rep + 201)
    t.remount()
    r1 = io(t, one, read_phase=True, rw="seqread", bs="1M", size=args.size, threads=1, name="f")
    t.remount()
    q1 = io(t, one, read_phase=True, rw="randread", bs="4k", size=args.size, threads=1, ops=args.miss_ops, name="f", seed=rep + 301)
    t.remount()
    rp = io(t, par, read_phase=True, rw="seqread", bs="1M", size=args.par_size, threads=n, name="p")
    t.remount()
    qp = io(t, par, read_phase=True, rw="randread", bs="4k", size=args.par_size, threads=n, ops=args.par_miss_ops, name="p", seed=rep + 401)
    # 最后（它会改动文件）：每次写都 fdatasync 的 4 KiB 随机写 —— 数据库式的负载，同样是“单路、每个请求都要算”
    sw = io(t, one, read_phase=True, rw="randwrite", bs="4k", size=args.size, threads=1, runtime=args.sync_runtime, name="f", pattern="text", fsync="each", seed=rep + 501)
    if rep >= 0:
        base = dict(test="threads", config=label, workers=workers, pinned_cpus=cpus or None, boost=boost, rep=rep, **t.describe())
        sink.put(**row(base, w1, op="seqwrite", streams=1))
        sink.put(**row(base, wp, op="seqwrite", streams=n))
        sink.put(**row(base, r1, op="seqread", streams=1, cache="remount"))
        sink.put(**row(base, q1, op="randread", streams=1, cache="miss"))
        sink.put(**row(base, rp, op="seqread", streams=n, cache="remount"))
        sink.put(**row(base, qp, op="randread", streams=n, cache="miss"))
        sink.put(**row(base, sw, op="randwrite", streams=1, fsync_mode="each"))
    mhz = lambda r: r["freq"].get("mean_mhz", 0)  # noqa: E731
    log(f"threads rep={rep} {label:8s} {t.name:15s} read x1 {r1['mib_per_sec']:6.0f} MiB/s @{mhz(r1):4d} MHz  rand x1 {q1['iops']:7.0f} IOPS @{mhz(q1):4d}"  # noqa: F405
        f"  read x{n} {rp['mib_per_sec']:6.0f} MiB/s @{mhz(rp):4d}  rand x{n} {qp['iops']:7.0f} IOPS @{mhz(qp):4d}"
        f"  write x1 {w1['mib_per_sec']:5.0f}  x{n} {wp['mib_per_sec']:5.0f} MiB/s  sync-write {sw['iops']:6.0f} IOPS @{mhz(sw):4d}"
        + (f"  handler {(r1.get('handler_read') or {}).get('mean_us', 0):.0f} us/req" if t.kind == "rewind" else ""))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--targets", default="passthru-tmpfs,rewind-tmpfs")
    ap.add_argument("--workers", default="1,2,4,8,16", help="事件循环线程数（调度提示开）")
    ap.add_argument("--plain-workers", default="1,2,4,8,16", help="事件循环线程数（调度提示关）")
    ap.add_argument("--pinned", default="8:2", help="对照：W 个线程（提示关）绑在 K 个核上，写作 W:K；空字符串表示不做")
    ap.add_argument("--reps", type=int, default=3)
    ap.add_argument("--size", default="512M", help="单路测试的文件大小")
    ap.add_argument("--par", type=int, default=8, help="并发测试的路数")
    ap.add_argument("--par-size", default="256M", help="并发测试每一路的文件大小")
    ap.add_argument("--miss-ops", type=int, default=8192, help="单路随机读的次数（≤ 文件页数的 1/16）")
    ap.add_argument("--par-miss-ops", type=int, default=4096, help="并发随机读每一路的次数")
    ap.add_argument("--sync-runtime", type=float, default=3.0, help="同步随机写的时长（秒）")
    ap.add_argument("--out", default="threads")
    ap.add_argument("--fresh", action="store_true")
    args = ap.parse_args()
    names = parse_targets(args.targets, "")  # noqa: F405
    configs = [(f"b{w}", int(w), None, True) for w in args.workers.split(",") if w]
    configs += [(f"p{w}", int(w), None, False) for w in args.plain_workers.split(",") if w]
    if args.pinned:
        w, k = (int(x) for x in args.pinned.split(":"))
        cpus = quiet_cpus(k)
        if len(cpus) == k:
            configs.append((f"p{w}@{k}cpu", w, cpus, False))
        else:
            log("cannot pick", k, "quiet cpus; skipping the pinned control")  # noqa: F405
    sink = Sink(args.out, fresh=args.fresh)  # noqa: F405
    sink.put(test="_meta", machine=machine_info(), args=vars(args), passthru_flags=BASE_PASSTHRU, rewind_flags=REWIND_FLAGS,  # noqa: F405
             cpufreq=cpufreq_info(), configs=[{"config": c, "workers": w, "pinned_cpus": p, "boost": b} for c, w, p, b in configs])
    targets = [Target(n).setup() for n in names]  # noqa: F405
    try:
        for rep in range(-1, args.reps):  # rep = -1 是预热
            order = list(configs)
            random.Random(7000 + rep).shuffle(order)
            for label, workers, cpus, boost in order:
                for t in targets:
                    try:
                        run_one(t, label, workers, cpus, boost, rep, sink, args)
                    except Exception as e:  # noqa
                        log(f"!!! {label} on {t.name} failed: {str(e)[-300:]}")  # noqa: F405
                        sink.put(test="threads-error", config=label, workers=workers, boost=boost, rep=rep, error=str(e)[-1000:], **t.describe())
                        try:
                            t.kill_daemon()
                        except Exception:  # noqa
                            pass
    finally:
        common.PASSTHRU_FLAGS = list(BASE_PASSTHRU)
        for t in targets:
            t.extra_flags, t.prefix = [], []
            try:
                t.destroy()
            except Exception as e:  # noqa
                log("destroy failed:", t.name, e)  # noqa: F405
    sink.put(test="_cpufreq_after", cpufreq=cpufreq_info())
    sink.close()
    log("done ->", sink.path)  # noqa: F405


if __name__ == "__main__":
    main()

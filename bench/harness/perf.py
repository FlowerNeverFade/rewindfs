#!/usr/bin/env python3
"""性能评测：顺序读写吞吐、随机读写 IOPS、元数据操作、并发伸缩。

用法（在服务器上）：
    source bench/env.sh
    python3 bench/harness/perf.py --targets tmpfs,passthru-tmpfs,rewind-tmpfs --reps 5 --fresh
    python3 bench/harness/perf.py --targets ext4-nvme,passthru-nvme,rewind-nvme --reps 5

方法学要点（细节见 bench/README.md）：
  * 每个配置先做 1 次不计入结果的预热，再重复 --reps 次；汇总时报告中位数与四分位距。
  * 同一个配置在各被测对象之间**轮流**执行，配置的先后顺序每轮打乱（种子固定）：
    共用机器上的负载波动均匀地落到每个对象头上。
  * 每个测量从一个**干净的被测对象**开始（原生：清空目录；FUSE：清空后备目录 / 数据目录并重新挂载）。
    RewindFS 会保留历史，不清空的话后面的测量会背着前面写入的几十 GiB 历史；
    “历史增长对性能的影响”另有专门的测试（timetravel.py）。
  * 写吞吐一律把 fsync 和 close 算进去。
  * 透传对照组与 RewindFS 的内核侧选项完全一致：open 返回 FOPEN_KEEP_CACHE、属性 / 目录项缓存 60 s、
    不开 writeback cache。于是“刚写完 / 刚访问过”的数据与属性都在内核缓存里，访问它们不经过守护进程。
    所以读与 stat 都区分缓存状态：
      reopen / cached —— 刚写完（或刚访问过）再访问：命中内核缓存，量到的是内核本身；
      remount         —— 重新挂载后第一次访问：每个请求都要到守护进程走一趟（RewindFS 还要重放日志、块缓存是空的）；
      cold            —— remount + 把后备文件逐出页缓存（fsync + fadvise(DONTNEED)，用 mincore 验证；仅磁盘组）。
    原生文件系统没有“重新挂载”这一档，也没有权限丢弃 dentry / inode 缓存：它的 stat 永远是热的。
"""
import argparse
import os
import random
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import *  # noqa


def daemon_delta(t, fn):
    """运行 fn()，同时量出守护进程在此期间消耗的 CPU 秒数。"""
    c0 = t.daemon_cpu()
    r = fn()
    c1 = t.daemon_cpu()
    if c0 is not None and c1 is not None:
        r["daemon_cpu_secs"] = c1 - c0
    return r


def io(t, d, **kw):
    cmd = [RWBENCH, "io", "--dir", d]
    for k, v in kw.items():
        if v is True:
            cmd.append("--" + k.replace("_", "-"))
        elif v is not None and v is not False:
            cmd += ["--" + k.replace("_", "-"), str(v)]
    return daemon_delta(t, lambda: run_json(cmd, timeout=7200))


def meta(t, d, files, per_dir, fsize, phases, threads=1):
    return daemon_delta(t, lambda: run_json([RWBENCH, "meta", "--dir", d, "--files", str(files), "--per-dir", str(per_dir), "--fsize", str(fsize),
                                             "--threads", str(threads), "--phases", phases], timeout=7200))


def row(base, r, **extra):
    """把工具输出与配置标签合并成一条结果：工具输出在前，配置标签覆盖同名字段。"""
    out = dict(r)
    out.pop("lat_us_samples", None)
    if "bs" in out:
        out["bs_bytes"] = out.pop("bs")
    out.update(base)
    out.update(extra)
    return out


def rewind_extras(t):
    """RewindFS 独有的观测：去重 / 压缩统计、守护进程内部各类操作的耗时分布、内存占用。"""
    if t.kind != "rewind":
        return {}
    try:
        s, _ = t.api("stats")
    except Exception as e:  # noqa
        return {"rewind_stats_error": str(e)[-200:]}
    keep = ("head_seq", "versions_total", "logical_live_bytes", "logical_history_bytes", "unique_bytes", "stored_bytes", "chunks",
            "dedup_ratio", "compression_ratio", "journal_bytes", "cache", "perf")
    return {"rewind_stats": {k: s.get(k) for k in keep}, "daemon_mem": t.daemon_mem()}


def suite_seq(targets, sink, args):
    """顺序写 / 顺序读：三种块大小 × 两种数据（不可压缩 / 可压缩）。"""
    size = args.size
    configs = [(bs, pat) for pat in args.patterns.split(",") for bs in args.bs.split(",")]
    for rep in range(-1, args.reps):  # rep = -1 是预热
        order = list(configs)
        random.Random(1000 + rep).shuffle(order)
        for bs, pat in order:
            for t in targets:
                t.reset()
                d = t.path + "/seq"
                w = io(t, d, rw="seqwrite", bs=bs, size=size, threads=1, pattern=pat, fsync="end", seed=1000 + rep)
                extras = rewind_extras(t)
                r_reopen = io(t, d, rw="seqread", bs=bs, size=size, threads=1)
                r_remount = r_cold = ev = None
                mount_secs = None
                if t.kind != "native":
                    t.remount()
                    mount_secs = getattr(t, "mount_secs", None)
                    r_remount = io(t, d, rw="seqread", bs=bs, size=size, threads=1)
                if t.backend == "nvme":
                    ev = t.remount(evict=True)
                    r_cold = io(t, d, rw="seqread", bs=bs, size=size, threads=1)
                if rep >= 0:
                    base = dict(test="seq", bs=bs, pattern=pat, size=size, rep=rep, **t.describe())
                    sink.put(**row(base, w, op="seqwrite", **extras))
                    sink.put(**row(base, r_reopen, op="seqread", cache="reopen"))
                    if r_remount:
                        sink.put(**row(base, r_remount, op="seqread", cache="remount", mount_secs=mount_secs))
                    if r_cold:
                        sink.put(**row(base, r_cold, op="seqread", cache="cold", evict=ev))
                log(f"seq rep={rep} bs={bs:4s} {pat:6s} {t.name:15s} write {w['mib_per_sec']:8.1f} MiB/s  read(reopen) {r_reopen['mib_per_sec']:8.1f}"
                    + (f"  read(remount) {r_remount['mib_per_sec']:8.1f}" if r_remount else "")
                    + (f"  read(cold) {r_cold['mib_per_sec']:8.1f}" if r_cold else ""))


def suite_rand(targets, sink, args):
    """4 KiB 随机读 / 随机写。

      miss —— FUSE 对象先重新挂载（磁盘组再把后备文件逐出页缓存），然后只做少量随机读
              （读次数 ≤ 文件页数的 1/16，绝大多数读都是第一次碰那一页）：每次读都到文件系统走一趟；
      hit  —— 先把整个文件顺序读一遍让页缓存就位，再做随机读：请求到不了文件系统，量到的是内核页缓存本身，
              三个被测对象应当相同（健全性检查）。
    """
    size, rt = args.rand_size, args.runtime
    for rep in range(-1, args.reps):
        for t in targets:
            t.reset()
            d = t.path + "/rand"
            io(t, d, rw="seqwrite", bs="1M", size=size, threads=1, pattern="text", fsync="end", name="r")
            base = dict(test="rand", bs="4k", size=size, rep=rep, runtime=rt, **t.describe())
            ev = None
            if t.kind != "native":
                ev = t.remount(evict=(t.backend == "nvme"))
            rr_miss = io(t, d, rw="randread", bs="4k", size=size, threads=1, ops=args.miss_ops, name="r", seed=rep + 10,
                         evict=(t.backend == "nvme" and t.kind == "native"))
            rr_hit = io(t, d, rw="randread", bs="4k", size=size, threads=1, runtime=rt, name="r", seed=rep + 11, prefault=True)
            rw_end = io(t, d, rw="randwrite", bs="4k", size=size, threads=1, runtime=rt, name="r", pattern="text", fsync="end", seed=rep + 20)
            extras = rewind_extras(t)
            # 每次写都 fdatasync：“每个 4K 写都要落盘”的同步写 IOPS（内存组上 fsync 不碰介质，量到的是纯软件路径）
            rw_sync = io(t, d, rw="randwrite", bs="4k", size=size, threads=1, runtime=min(rt, 3), name="r", pattern="text", fsync="each", seed=rep + 30)
            if rep >= 0:
                sink.put(**row(base, rr_miss, op="randread", cache="miss", evict=ev))
                sink.put(**row(base, rr_hit, op="randread", cache="hit"))
                sink.put(**row(base, rw_end, op="randwrite", fsync_mode="end", **extras))
                sink.put(**row(base, rw_sync, op="randwrite", fsync_mode="each"))
            log(f"rand rep={rep} {t.name:15s} randread miss {rr_miss['iops']:9.0f} IOPS (p50 {rr_miss['lat']['p50_us']:.0f} us, p99 {rr_miss['lat']['p99_us']:.0f} us)"
                f"  hit {rr_hit['iops']:9.0f}  randwrite {rw_end['iops']:9.0f} IOPS  sync-write {rw_sync['iops']:8.0f} IOPS")


def suite_meta(targets, sink, args):
    """小文件元数据操作。

    每组配置的流程：create → （FUSE：重新挂载）→ stat / readdir / read（首次访问，每个请求都到守护进程）
    → stat / readdir / read（再来一遍：属性与数据已在内核缓存里）→ rename / unlink。
    另有“每个目录只放一个文件”的配置专测 mkdir / rmdir。
    """
    configs = [("empty", args.files, 1000, 0), ("small4k", args.files, 1000, 4096)]
    for label, files, per_dir, fsize in configs:
        rd = "stat,readdir" + (",read" if fsize else "")
        for rep in range(-1, args.reps):
            for t in targets:
                t.reset()
                d = f"{t.path}/meta"
                r1 = meta(t, d, files, per_dir, fsize, "mkdir,create")
                extras = rewind_extras(t)
                if t.kind != "native":
                    t.remount()
                r2 = meta(t, d, files, per_dir, fsize, rd)
                r3 = meta(t, d, files, per_dir, fsize, rd)
                r4 = meta(t, d, files, per_dir, fsize, "rename,unlink,rmdir")
                if rep >= 0:
                    def put(r, keep, cache=None, **extra):
                        for ph in r["phases"]:
                            if ph["phase"] in keep:
                                sink.put(test="meta", config=label, op=ph["phase"], cache=cache, fsize=fsize, files=files, per_dir=per_dir, threads=1, rep=rep,
                                         ops=ph["ops"], ops_per_sec=ph["ops_per_sec"], secs=ph["secs"], lat=ph["lat"], errors=ph["errors"],
                                         daemon_cpu_secs=r.get("daemon_cpu_secs"), **t.describe(), **extra)
                    put(r1, ("create",), **extras)
                    put(r2, rd.split(","), cache="remount" if t.kind != "native" else "cached")
                    put(r3, rd.split(","), cache="cached")
                    put(r4, ("rename", "unlink"))
                f = lambda r, name: next(p["ops_per_sec"] for p in r["phases"] if p["phase"] == name)  # noqa
                log(f"meta rep={rep} {label:8s} {t.name:15s} create {f(r1, 'create'):8.0f}/s  stat first {f(r2, 'stat'):8.0f}/s cached {f(r3, 'stat'):9.0f}/s"
                    f"  readdir {f(r2, 'readdir'):9.0f}/s  rename {f(r4, 'rename'):7.0f}/s  unlink {f(r4, 'unlink'):7.0f}/s")
    for rep in range(-1, args.reps):
        for t in targets:
            t.reset()
            r = meta(t, f"{t.path}/meta", args.dirs, 1, 0, "mkdir,create,unlink,rmdir")
            if rep >= 0:
                for ph in r["phases"]:
                    if ph["phase"] in ("mkdir", "rmdir"):
                        sink.put(test="meta", config="dirs", op=ph["phase"], fsize=0, files=args.dirs, per_dir=1, threads=1, rep=rep, ops=ph["ops"],
                                 ops_per_sec=ph["ops_per_sec"], secs=ph["secs"], lat=ph["lat"], errors=ph["errors"], **t.describe())
            log(f"meta rep={rep} dirs     {t.name:15s} " + "  ".join(f"{p['phase']} {p['ops_per_sec']:.0f}/s" for p in r["phases"] if p["phase"] in ("mkdir", "rmdir")))


def suite_scale(targets, sink, args):
    """并发伸缩：1 / 4 / 16 / 32 个线程，每个线程读写自己的文件。读都是“重新挂载后首次访问”的口径。"""
    ths = [int(x) for x in args.scale_threads.split(",") if int(x) <= MAX_THREADS]
    size = args.scale_size
    for rep in range(-1, args.reps):
        for t in targets:
            t.reset()
            d = t.path + "/scale"
            io(t, d, rw="seqwrite", bs="1M", size=size, threads=max(ths), pattern="text", fsync="end", name="s")
            for n in ths:
                base = dict(test="scale", threads_n=n, rep=rep, **t.describe())
                if t.kind != "native":
                    t.remount()
                sr = io(t, d, rw="seqread", bs="1M", size=size, threads=n, name="s")
                if t.kind != "native":
                    t.remount()
                rr = io(t, d, rw="randread", bs="4k", size=size, threads=n, ops=args.scale_miss_ops, name="s", seed=rep)
                sw = io(t, d + "-w", rw="seqwrite", bs="1M", size=size, threads=n, pattern="text", fsync="end", name=f"w{n}", seed=rep * 100 + n)
                m = meta(t, f"{t.path}/scale-meta-{n}", args.scale_files, 1000, 4096, "mkdir,create,stat,unlink,rmdir", threads=n)
                if rep >= 0:
                    sink.put(**row(base, sr, op="seqread", cache="remount", bs="1M"))
                    sink.put(**row(base, rr, op="randread", cache="miss", bs="4k"))
                    sink.put(**row(base, sw, op="seqwrite", bs="1M", pattern="text"))
                    for ph in m["phases"]:
                        if ph["phase"] in ("create", "unlink"):
                            sink.put(op="meta-" + ph["phase"], ops_per_sec=ph["ops_per_sec"], secs=ph["secs"], lat=ph["lat"], errors=ph["errors"],
                                     daemon_cpu_secs=m.get("daemon_cpu_secs"), **base)
                cr = next(p for p in m["phases"] if p["phase"] == "create")
                log(f"scale rep={rep} n={n:2d} {t.name:15s} seqread {sr['mib_per_sec']:8.0f} MiB/s  randread {rr['iops']:9.0f} IOPS  seqwrite {sw['mib_per_sec']:8.0f} MiB/s  create {cr['ops_per_sec']:8.0f}/s")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--targets", default="tmpfs,passthru-tmpfs")
    ap.add_argument("--suite", default="seq,rand,meta,scale")
    ap.add_argument("--reps", type=int, default=5)
    ap.add_argument("--size", default="1G", help="顺序读写的文件大小")
    ap.add_argument("--bs", default="4k,128k,1M")
    ap.add_argument("--patterns", default="random,text")
    ap.add_argument("--rand-size", default="1G")
    ap.add_argument("--runtime", type=float, default=5.0)
    ap.add_argument("--files", type=int, default=20000)
    ap.add_argument("--dirs", type=int, default=3000)
    ap.add_argument("--miss-ops", type=int, default=16000, help="miss 口径随机读的读次数（应 ≤ 文件页数的 1/16）")
    ap.add_argument("--scale-miss-ops", type=int, default=2000, help="并发伸缩测试里每个线程的随机读次数")
    ap.add_argument("--scale-threads", default="1,4,16,32")
    ap.add_argument("--scale-size", default="128M")
    ap.add_argument("--scale-files", type=int, default=4000)
    ap.add_argument("--out", default="perf")
    ap.add_argument("--fresh", action="store_true", help="先把旧的原始结果改名备份")
    args = ap.parse_args()
    names = parse_targets(args.targets, "")
    sink = Sink(args.out, fresh=args.fresh)
    sink.put(test="_meta", machine=machine_info(), args=vars(args), passthru_flags=PASSTHRU_FLAGS, rewind_flags=REWIND_FLAGS)
    targets = [Target(n).setup() for n in names]
    try:
        for s in args.suite.split(","):
            log(f"=== suite {s} on {names} ===")
            {"seq": suite_seq, "rand": suite_rand, "meta": suite_meta, "scale": suite_scale}[s](targets, sink, args)
    finally:
        for t in targets:
            try:
                t.destroy()
            except Exception as e:
                log("destroy failed:", t.name, e)
    sink.close()
    log("done ->", sink.path)


if __name__ == "__main__":
    main()

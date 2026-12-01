#!/usr/bin/env python3
"""时间旅行与资源开销：不同规模的目录树上，打标签 / 看历史 / restore / undo / diff 各要多久，守护进程占多少内存。

对每个规模 N（默认 1 千、1 万、10 万个 4 KiB 的文本文件），在一个全新的 rewind-tmpfs 挂载点上：

  build        建出目录树；记录守护进程的常驻内存、数据目录占用、日志大小
  tag          打一个标签（“快照”）：因为每个时刻本来就都在，打标签只是给一个 seq 起名字，应当与 N 无关
  history      遍历历史视图 .rewind/at/<标签>/ 与遍历当前目录树的耗时对比
  restore-all  rm -rf 整棵树之后，restore 回标签那一刻：耗时、恢复的文件数、新写入的数据字节数（应为 0）
  undo         一个独立的进程改写其中 10% 的文件，然后 undo --actor 撤销它：耗时
  diff         改写之后、撤销之前，与标签那一刻做 diff：耗时
  restore-one  只恢复一个文件
  remount      正常卸载（写检查点）再挂载；以及 kill -9 之后重放日志的挂载耗时
  每一步之后都用目录树摘要（rwbench tree）核对结果与基准一致。

用法：python3 bench/harness/timetravel.py [--sizes 1000,10000,100000] [--reps 3] [--fresh]
结果：results/raw/timetravel.jsonl
"""
import argparse
import os
import subprocess
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import *  # noqa


def digest(path):
    return run_json([RWBENCH, "tree", path, "--exclude", ".rewind"], timeout=7200)


def count_files(path):
    t0 = time.perf_counter()
    rc, out, _ = sh(f"find {shlex.quote(path)} -type f | wc -l", timeout=7200)
    return int(out.strip() or 0), time.perf_counter() - t0


def stats(t):
    s = t.api("stats")[0]
    return {k: s.get(k) for k in ("head_seq", "files_live", "dirs_live", "versions_total", "logical_live_bytes", "logical_history_bytes",
                                  "unique_bytes", "stored_bytes", "journal_bytes", "chunks")}


def one_size(sink, n, reps):
    t = Target("rewind-tmpfs", tag=f"rewind-tmpfs-timetravel-{n}").setup(fresh=True)
    base = dict(files=n, **t.describe())
    try:
        tree = t.mnt + "/tree"
        t0 = time.perf_counter()
        run_json([RWBENCH, "meta", "--dir", tree, "--files", str(n), "--per-dir", "1000", "--fsize", "4096", "--phases", "mkdir,create", "--keep"], timeout=7200)
        build = time.perf_counter() - t0
        t.api("daemon.flush")
        ref = digest(tree)
        s0 = stats(t)
        sink.put(test="build", secs=build, files_per_sec=n / build, daemon_mem=t.daemon_mem(), store=t.store_usage(), stats=s0, tree_digest=ref["digest"], **base)
        log(f"N={n:6d} build {build:6.1f}s  rss {t.daemon_mem().get('rss_kb', 0) / 1024:.0f} MiB  store {t.store_usage()['apparent'] / 2**20:.0f} MiB  journal {s0['journal_bytes'] / 2**20:.1f} MiB")

        # 打标签
        tag_ms = []
        for i in range(max(reps, 5)):
            _, dt = t.api("tag", {"name": f"probe-{i}"})
            tag_ms.append(dt * 1000)
        t.api("tag", {"name": "base"})
        sink.put(test="tag", ms=tag_ms, **base)

        # 遍历：当前目录树 vs 历史视图（各做两遍，第二遍是内核缓存热的情况）
        live = [count_files(tree) for _ in range(2)]
        hist = [count_files(f"{t.mnt}/.rewind/at/base/tree") for _ in range(2)]
        sink.put(test="history-walk", live_secs=[x[1] for x in live], history_secs=[x[1] for x in hist], live_count=live[0][0], history_count=hist[0][0], **base)

        for rep in range(reps):
            # 删光再恢复
            rm_secs = timed(["rm", "-rf", tree], timeout=7200)[0]
            before = stats(t)
            r, dt = t.api("restore", {"path": "/tree", "at": "base"})
            after = stats(t)
            got = digest(tree)
            sink.put(test="restore-all", rep=rep, secs=dt, rm_secs=rm_secs, restored_files=r["summary"]["files"], restored_dirs=r["summary"]["dirs"],
                     files_per_sec=r["summary"]["files"] / dt if dt > 0 else None,
                     new_unique_bytes=after["unique_bytes"] - before["unique_bytes"], new_stored_bytes=after["stored_bytes"] - before["stored_bytes"],
                     journal_bytes_added=after["journal_bytes"] - before["journal_bytes"], equal_to_base=got["digest"] == ref["digest"], **base)
            log(f"N={n:6d} rep={rep} rm -rf {rm_secs:6.2f}s  restore-all {dt * 1000:8.1f} ms ({r['summary']['files'] / dt:9.0f} files/s)  new bytes {after['unique_bytes'] - before['unique_bytes']}  equal={got['digest'] == ref['digest']}")

            # 一个独立的进程改写 10% 的文件 → diff → undo
            p = subprocess.run([RWBENCH, "overwrite", "--dir", tree, "--order", "random", "--seed", str(rep + 1), "--limit", str(max(1, n // 10))],
                               stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, start_new_session=True, timeout=7200)
            ow = json.loads([l for l in p.stdout.splitlines() if l.startswith("{")][-1])
            t.api("daemon.flush")
            d, diff_dt = t.api("diff", {"from": "base", "path": "/tree", "limit": 100000})
            actors = t.api("actors")[0]["actors"]
            # 起子进程干活的是 rwbench 的工作进程：撤销它们共同的父进程（整棵子树）
            aid = next((a["id"] for a in actors if a["pid"] == ow["pid"]), None)
            if aid is None:
                aid = next(a["parent"] for a in actors if a["pid"] in ow["pids"])
            u, undo_dt = t.api("undo", {"actor": aid})
            got = digest(tree)
            sink.put(test="undo", rep=rep, secs=undo_dt, modified_files=ow["files_ok"], undone_ops=u["undone_ops"], skipped_ops=u.get("skipped_ops"),
                     changes=len(u["changes"]), conflicts=len(u["conflicts"]), files_per_sec=ow["files_ok"] / undo_dt if undo_dt > 0 else None,
                     equal_to_base=got["digest"] == ref["digest"], **base)
            sink.put(test="diff", rep=rep, secs=diff_dt, changes=len(d["changes"]), modified_files=ow["files_ok"], **base)
            log(f"N={n:6d} rep={rep} modify {ow['files_ok']} files  diff {diff_dt * 1000:8.1f} ms  undo {undo_dt * 1000:8.1f} ms  equal={got['digest'] == ref['digest']}")

            # 只恢复一个文件
            rc, out, _ = sh(f"find {shlex.quote(tree)} -type f | head -1")
            one = out.strip()
            with open(one, "w") as f:
                f.write("changed\n")
            _, one_dt = t.api("restore", {"path": "/" + os.path.relpath(one, t.mnt), "at": "base"})
            sink.put(test="restore-one", rep=rep, secs=one_dt, **base)

        s1 = stats(t)
        sink.put(test="after-rounds", daemon_mem=t.daemon_mem(), store=t.store_usage(), stats=s1, **base)

        # 正常卸载（写检查点）→ 挂载
        t0 = time.perf_counter()
        t.umount()
        umount_secs = time.perf_counter() - t0
        t.mount()
        clean_mount = t.mount_secs
        ok1 = digest(tree)["digest"] == ref["digest"]
        # 再做一批改动，然后 kill -9：下次挂载要重放日志
        run_json([RWBENCH, "meta", "--dir", t.mnt + "/more", "--files", str(max(1000, n // 10)), "--per-dir", "1000", "--fsize", "4096", "--phases", "mkdir,create", "--keep"], timeout=7200)
        t.api("sync")
        jb = stats(t)["journal_bytes"]
        t.kill_daemon()
        t.mount()
        crash_mount = t.mount_secs
        ok2 = digest(tree)["digest"] == ref["digest"]
        sink.put(test="remount", umount_secs=umount_secs, mount_after_clean_umount_secs=clean_mount, mount_after_kill9_secs=crash_mount,
                 journal_bytes_replayed=jb, tree_intact_after_clean=ok1, tree_intact_after_kill9=ok2, daemon_mem=t.daemon_mem(), **base)
        log(f"N={n:6d} umount {umount_secs:.2f}s  mount(clean) {clean_mount:.2f}s  mount(after kill -9, {jb / 2**20:.1f} MiB journal) {crash_mount:.2f}s  intact={ok1 and ok2}")
    finally:
        t.destroy()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--sizes", default="1000,10000,100000")
    ap.add_argument("--reps", type=int, default=3)
    ap.add_argument("--out", default="timetravel")
    ap.add_argument("--fresh", action="store_true")
    args = ap.parse_args()
    sink = Sink(args.out, fresh=args.fresh)
    sink.put(test="_meta", machine=machine_info(), args=vars(args))
    for n in [int(x) for x in args.sizes.split(",") if x]:
        one_size(sink, n, args.reps)
    sink.close()
    log("done ->", sink.path)


if __name__ == "__main__":
    main()

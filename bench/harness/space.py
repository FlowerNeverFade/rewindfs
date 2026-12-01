#!/usr/bin/env python3
"""空间效率的实测（挂载之后、经过真实的 FUSE 路径）：把若干组“同一批文件的多个版本”依次写进挂载点，
每写完一个版本读一次守护进程的统计，得到 逻辑字节数 / 去重后 / 压缩后落盘 三个量随版本数的变化。

与 space_offline.py（离线、用内核的分块器直接算）用的是同一批语料，两边的 FastCDC 结果应当吻合 ——
这同时是一次交叉验证：实际写入路径（写缓冲、增量重分块、按区切分）没有让去重效果打折扣。

  linux        Linux 6.6.1 … 6.6.5 源码树：每个版本整棵树 cp -a 覆盖到同一个目录（约 8 万个文件 / 1.4 GB）
  linux-tar    同样五个版本的 tar 包，依次覆盖同一个文件（单个 1.4 GB 的大文件，内容在包里的偏移整体漂移）
  tokio        tokio crate 的若干历史版本，依次覆盖同一个目录
  edits-text / edits-random   64 MiB 大文件的 5 次编辑（原地改写 / 插入 / 删除 / 追加 / 头部插入）

用法：python3 bench/harness/space.py [--only linux,linux-tar,tokio,edits-text,edits-random] [--fresh]
结果：results/raw/space.jsonl
"""
import argparse
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import *  # noqa

EX = EVAL + "/corpus/ex"
KEYS = ("head_seq", "files_live", "versions_total", "logical_live_bytes", "logical_history_bytes", "unique_bytes", "stored_bytes",
        "chunks", "dedup_ratio", "compression_ratio", "overall_ratio", "journal_bytes")


def versions_of(corpus):
    if corpus == "linux":
        return [(v, f"{EX}/linux/{v}", "tree") for v in sorted(os.listdir(f"{EX}/linux"))]
    if corpus == "linux-tar":
        return [(os.path.basename(p), p, "file") for p in sorted(os.path.join(f"{EX}/linux-tar", n) for n in os.listdir(f"{EX}/linux-tar"))]
    if corpus == "tokio":
        key = lambda v: [int(x) for x in v.split(".")]  # noqa
        return [(v, f"{EX}/tokio/{v}", "tree") for v in sorted(os.listdir(f"{EX}/tokio"), key=key)]
    d = f"{EX}/{corpus}"
    return [(n, f"{d}/{n}", "file") for n in sorted(os.listdir(d))]


def one(sink, corpus):
    t = Target("rewind-tmpfs", tag=f"rewind-tmpfs-space-{corpus}").setup(fresh=True)
    try:
        dst = t.mnt + "/data"
        os.makedirs(dst)
        src_bytes = 0
        for i, (name, src, kind) in enumerate(versions_of(corpus)):
            t0 = time.perf_counter()
            if kind == "tree":
                sh(f"cp -a {shlex.quote(src)}/. {shlex.quote(dst)}/", timeout=7200)
                src_bytes += du_bytes(src)["apparent"]
            else:
                sh(["cp", src, dst + "/the-file"], timeout=7200)
                src_bytes += os.path.getsize(src)
            t.api("daemon.flush")
            secs = time.perf_counter() - t0
            s = t.api("stats")[0]
            row = {k: s.get(k) for k in KEYS}
            st = t.store_usage()
            sink.put(test="live", corpus=corpus, version_index=i + 1, version=name, secs=secs, source_bytes_so_far=src_bytes,
                     store_apparent_bytes=st["apparent"], store_allocated_bytes=st["allocated"], daemon_mem=t.daemon_mem(), **row, **t.describe())
            log(f"{corpus:12s} v{i + 1} {name:22s} {secs:6.1f}s  logical {s['logical_history_bytes'] / 2**30:6.2f} GiB  unique {s['unique_bytes'] / 2**30:6.3f}  "
                f"stored {s['stored_bytes'] / 2**30:6.3f}  on-disk {st['apparent'] / 2**30:6.3f} GiB  dedup ×{s['dedup_ratio']:.2f} lz4 ×{s['compression_ratio']:.2f} overall ×{s['overall_ratio']:.2f}")
        # 历史占了多少、现在回收掉会还回来多少（dry run，不真的删）
        gc = t.api("gc", {"keep_ms": 0, "dry_run": True}, check=False)[0]
        sink.put(test="live-gc-dry-run", corpus=corpus, result=gc, **t.describe())
    finally:
        t.destroy()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--only", default="linux,linux-tar,tokio,edits-text,edits-random")
    ap.add_argument("--out", default="space")
    ap.add_argument("--fresh", action="store_true")
    args = ap.parse_args()
    sink = Sink(args.out, fresh=args.fresh)
    sink.put(test="_meta", machine=machine_info(), args=vars(args))
    for corpus in args.only.split(","):
        one(sink, corpus)
    sink.close()
    log("done ->", sink.path)


if __name__ == "__main__":
    main()

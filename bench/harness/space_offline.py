#!/usr/bin/env python3
"""空间效率的离线分析（不需要挂载；M1 之后即可运行）。

用内核自己的分块器对三组语料各算一遍“要存多少”，比较 FastCDC 与定长分块、文件级去重：

  linux   Linux 6.6.1 … 6.6.5 五个连续补丁版本的源码树（每版约 8 万个文件）
  tar     同样五个版本，但每个版本是一个未压缩的 tar 包（一个 1.4 GB 的大文件；版本之间内容在包里的偏移整体漂移）
  tokio   tokio crate 的 20 个历史版本
  edits   合成的大文件编辑序列（原地改写 / 插入 / 删除 / 追加 / 头部插入），文本与随机数据各一份

结果：results/raw/space-offline.jsonl。挂载之后的实测（space.py）会与这里的 fastcdc 一行对照。

用法：python3 bench/harness/space_offline.py [--only linux,tar,tokio,edits]
"""
import argparse
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import *  # noqa

RWCORE = os.environ.get("RWBENCH_CORE", EVAL + "/bin/rwbench-core")
DL = EVAL + "/corpus/dl"
EX = EVAL + "/corpus/ex"


def extract_linux(versions):
    """解包内核源码树到 $EVAL/corpus/ex/linux/<版本>/（已解过则跳过）。只解包、不执行其中任何东西。"""
    out = []
    for v in versions:
        d = f"{EX}/linux/{v}"
        if not os.path.isdir(d):
            os.makedirs(d + ".part", exist_ok=True)
            sh(["tar", "xJf", f"{DL}/linux/linux-{v}.tar.xz", "-C", d + ".part", "--strip-components=1", "--no-same-owner"], timeout=1800)
            os.rename(d + ".part", d)
        out.append(d)
    return out


def tar_linux(versions):
    out = []
    os.makedirs(f"{EX}/linux-tar", exist_ok=True)
    for v in versions:
        f = f"{EX}/linux-tar/linux-{v}.tar"
        if not os.path.exists(f):
            sh(f"xz -dc {DL}/linux/linux-{v}.tar.xz > {f}.part && mv {f}.part {f}", timeout=1800)
        out.append(f)
    return out


def extract_tokio():
    out = []
    with open(f"{DL}/tokio/versions.txt") as fh:
        vers = [l.split()[0] for l in fh if l.strip()]
    for v in vers:
        d = f"{EX}/tokio/{v}"
        if not os.path.isdir(d):
            os.makedirs(d + ".part", exist_ok=True)
            sh(["tar", "xzf", f"{DL}/tokio/tokio-{v}.crate", "-C", d + ".part", "--strip-components=1", "--no-same-owner"])
            os.rename(d + ".part", d)
        out.append(d)
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--only", default="linux,tar,tokio,edits")
    ap.add_argument("--linux-versions", default="6.6.1,6.6.2,6.6.3,6.6.4,6.6.5")
    ap.add_argument("--out", default="space-offline")
    args = ap.parse_args()
    sink = Sink(args.out, fresh=True)
    sink.put(test="_meta", machine=machine_info(), args=vars(args))
    lv = args.linux_versions.split(",")
    for what in args.only.split(","):
        if what == "linux":
            vs = extract_linux(lv)
            r = run_json([RWCORE, "chunks", "--label", "linux-src-tree", "--versions", ",".join(vs)], timeout=7200)
            sink.put(test="chunks", corpus="linux", description="Linux 6.6.1–6.6.5 源码树（5 个连续补丁版本）", **r)
        elif what == "tar":
            vs = tar_linux(lv)
            r = run_json([RWCORE, "chunks", "--label", "linux-tar", "--versions", ",".join(vs), "--methods", "fastcdc,fastcdc-noregion,fixed4k,fixed16k,fixed64k,wholefile"], timeout=7200)
            sink.put(test="chunks", corpus="linux-tar", description="同样 5 个版本，各打成一个未压缩 tar（单个 1.4 GB 大文件）", **r)
        elif what == "tokio":
            vs = extract_tokio()
            r = run_json([RWCORE, "chunks", "--label", "tokio", "--versions", ",".join(vs)], timeout=3600)
            sink.put(test="chunks", corpus="tokio", description="tokio crate 的 20 个历史版本", **r)
        elif what == "edits":
            for pat in ("text", "random"):
                d = f"{EX}/edits-{pat}"
                rm_rf(d)
                mk = run_json([RWBENCH, "mkversions", "--out", d, "--size", "64M", "--pattern", pat, "--seed", "1"])
                vs = [f"{d}/v{i}.bin" for i in range(6)]
                r = run_json([RWCORE, "chunks", "--label", f"edits-{pat}", "--versions", ",".join(vs), "--methods", "fastcdc,fastcdc-noregion,fixed4k,fixed16k,fixed64k,wholefile"], timeout=3600)
                sink.put(test="chunks", corpus=f"edits-{pat}", description=f"64 MiB {pat} 大文件的 5 次编辑", edits=mk["versions"], **r)
        for m in r["methods"]:
            log(f"{what:6s} {m['method']:17s} logical {m['logical_bytes']/2**30:7.2f} GiB  unique {m['unique_bytes']/2**30:7.3f} GiB  stored {m['stored_bytes']/2**30:7.3f} GiB"
                f"  dedup ×{m['dedup_ratio']:.2f}  lz4 ×{m['compression_ratio']:.2f}  overall ×{m['overall_ratio']:.2f}  ({m['secs']:.0f}s)")
    log("done ->", sink.path)


if __name__ == "__main__":
    main()

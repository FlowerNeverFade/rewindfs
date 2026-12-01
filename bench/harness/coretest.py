#!/usr/bin/env python3
"""内核库层面的独立测试战役：多个种子并行跑 `rwbench coretest`（差分 / 历史 / restore / 重启 / 掉电 / 按操作者撤销）。

不需要挂载（不经过 FUSE），所以 M1（内核库可用）之后就能跑；也用来在内核更新后做回归。

用法：python3 bench/harness/coretest.py [--seeds 16] [--ops 6000] [--crash-rounds 150] [--undo-rounds 30] [--jobs 8]
结果：results/raw/coretest.jsonl（每个种子一行），失败用例的完整输出在 results/coretest-failures/。
"""
import argparse
import concurrent.futures as cf
import json
import os
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import *  # noqa

RWCORE = os.environ.get("RWBENCH_CORE", EVAL + "/bin/rwbench-core")


def one(seed, args, backend):
    ref = f"{WORK}/coretest/ref-{backend}-{seed}"
    store = f"{WORK}/coretest/store-{seed}"
    rm_rf(ref)
    rm_rf(store)
    cmd = [RWCORE, "coretest", "--reference", ref, "--seed", str(seed), "--ops", str(args.ops),
           "--crash-rounds", str(args.crash_rounds if backend == "mem" else 0),
           "--undo-rounds", str(args.undo_rounds if backend == "mem" else 0), "--backend", backend]
    if backend == "dir":
        cmd += ["--store", store]
    p = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    rm_rf(ref)
    rm_rf(store)
    try:
        d = json.loads(p.stdout.strip().splitlines()[-1])
    except (ValueError, IndexError):
        return {"seed": seed, "backend": backend, "pass": False, "crashed": True, "rc": p.returncode, "stderr": p.stderr[-3000:]}
    d["backend"] = backend
    d["rc"] = p.returncode
    return d


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--seeds", type=int, default=16)
    ap.add_argument("--first-seed", type=int, default=1)
    ap.add_argument("--ops", type=int, default=6000)
    ap.add_argument("--crash-rounds", type=int, default=150)
    ap.add_argument("--undo-rounds", type=int, default=30)
    ap.add_argument("--dir-seeds", type=int, default=4, help="其中多少个种子额外用磁盘目录后端（DirBackend，放在 tmpfs 上）再跑一遍")
    ap.add_argument("--jobs", type=int, default=8)
    ap.add_argument("--out", default="coretest")
    args = ap.parse_args()
    sink = Sink(args.out, fresh=True)
    sink.put(test="_meta", machine=machine_info(), args=vars(args), kernel_version=open(EVAL + "/src/KERNEL_VERSION").read().strip() if os.path.exists(EVAL + "/src/KERNEL_VERSION") else None)
    os.makedirs(f"{WORK}/coretest", exist_ok=True)
    faildir = RESULTS + "/coretest-failures"
    rm_rf(faildir)
    jobs = [(s, "mem") for s in range(args.first_seed, args.first_seed + args.seeds)]
    jobs += [(s, "dir") for s in range(args.first_seed, args.first_seed + args.dir_seeds)]
    npass = 0
    with cf.ThreadPoolExecutor(max_workers=min(args.jobs, MAX_THREADS)) as ex:
        futs = {ex.submit(one, s, args, b): (s, b) for s, b in jobs}
        for f in cf.as_completed(futs):
            s, b = futs[f]
            d = f.result()
            row = {"test": "coretest", "seed": s, "backend": b, "pass": d.get("pass", False), "crashed": d.get("crashed", False)}
            for part in d.get("parts", []):
                slim = {k: v for k, v in part.items() if k not in ("by_kind", "result_mismatch_samples")}
                row[part["mode"]] = slim
                if part["mode"] == "diff":
                    row["by_kind"] = part.get("by_kind")
                    row["result_mismatch_samples"] = part.get("result_mismatch_samples", [])[:10]
            sink.put(**row)
            npass += bool(d.get("pass"))
            if not d.get("pass"):
                os.makedirs(faildir, exist_ok=True)
                with open(f"{faildir}/seed-{s}-{b}.json", "w") as fo:
                    json.dump(d, fo, ensure_ascii=False, indent=1)
            log(f"coretest seed={s} backend={b} pass={d.get('pass')}" + ("  CRASHED" if d.get("crashed") else ""))
    rm_rf(f"{WORK}/coretest")
    log(f"done: {npass}/{len(jobs)} passed -> {sink.path}")


if __name__ == "__main__":
    main()

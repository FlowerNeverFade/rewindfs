#!/usr/bin/env python3
"""功能正确性（挂载之后、经过真实的 FUSE 路径）：差分测试 + 历史视图 + restore + 按进程撤销。

  difftest   同一随机操作序列同时作用于 RewindFS 挂载点与 tmpfs 参考目录，每一步比较；
             每一步记下 head_seq 与参考目录的状态，最后检查 <mnt>/.rewind/at/@<seq>/ 里的“过去”；
             每隔若干步 restore 到一个随机的过去时刻并校验。
  undotest   两个真实进程交错操作同一个工程，undo --actor 只撤回其中一个。

几种变体：默认 / 每次写入都 fsync / 带 renameat2 标志 / 带“属主自己都无权访问”的权限位。
失败的种子会用 --minimize 重跑一遍，得到最小复现序列（存到 results/correctness-failures/）。

用法：python3 bench/harness/correctness.py [--target rewind-tmpfs] [--seeds 12] [--ops 2000] [--undo-seeds 10]
结果：results/raw/correctness.jsonl
"""
import argparse
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import *  # noqa

KEEP = ("pass", "seed", "ops_executed", "stopped_early", "light_checks", "full_checks", "result_mismatches", "result_mismatch_samples",
        "tree_failures", "unsupported_ops", "known_deviations", "reference_resyncs", "tester_cache_crosscheck_failures", "api", "api_errors", "seq",
        "history", "restore", "by_kind", "secs")


def run_difftest(t, sink, ref, seed, ops, variant, extra, faildir):
    sub, rf = f"{t.path}/dt-{variant}-{seed}", f"{ref}/dt-{variant}-{seed}"
    cmd = [RWBENCH, "difftest", "--subject", sub, "--reference", rf, "--mnt", t.mnt, "--ops", str(ops), "--seed", str(seed),
           "--quiet", "--restore-every", "150", "--at-verify", "300"] + extra
    r = run_json(cmd, check=False, timeout=7200)
    row = {k: r.get(k) for k in KEEP}
    if isinstance(row.get("restore"), dict):
        row["restore"] = {k: v for k, v in row["restore"].items() if k != "details"} | {"failed_details": [d for d in r["restore"].get("details", []) if not d.get("ok")][:5]}
    sink.put(test="difftest", variant=variant, **t.describe(), **row)
    h, rs = r.get("history") or {}, r.get("restore") or {}
    log(f"difftest {variant:12s} seed={seed:3d} pass={r['pass']} ops={r['ops_executed']} mismatches={r['result_mismatches']} tree_fail={len(r['tree_failures'])}"
        f" history {h.get('passed')}/{h.get('checked')} (w-bits {h.get('passed_only_after_ignoring_write_permission_bits')}) restore {rs.get('ok')}/{(rs.get('ok') or 0) + (rs.get('failed') or 0)}"
        f" stale {rs.get('correct_only_after_waiting_500ms')} dry-run bad {rs.get('dry_run_bad')} known={sum((r.get('known_deviations') or {}).values())} unsupported={list((r.get('unsupported_ops') or {}).keys())}")
    if not r["pass"] and (r["tree_failures"] or r["result_mismatches"]):
        # 重跑一遍并自动最小化（不带 API 检查，只找最小的差分复现）
        os.makedirs(faildir, exist_ok=True)
        m = run_json([RWBENCH, "difftest", "--subject", sub + "-min", "--reference", rf + "-min", "--ops", str(ops), "--seed", str(seed),
                      "--quiet", "--minimize", "--max-failures", "1"] + [x for x in extra if x != "--mnt"], check=False, timeout=7200)
        with open(f"{faildir}/difftest-{variant}-{seed}.json", "w") as f:
            json.dump({"full_run": r, "minimized_run": m}, f, ensure_ascii=False, indent=1)
        mini = m.get("minimized") or {}
        sink.put(test="difftest-minimized", variant=variant, seed=seed, **t.describe(), reproduces=not m.get("pass", True),
                 minimized_ops=mini.get("ops"), trials=mini.get("trials"),
                 first_failure=(m.get("tree_failures") or m.get("result_mismatch_samples") or [None])[0])
    return r["pass"]


def run_undotest(t, sink, ref, seed, ops, overlap):
    sub, rf = f"{t.path}/ut-{int(overlap)}-{seed}", f"{ref}/ut-{int(overlap)}-{seed}"
    cmd = [RWBENCH, "undotest", "--mnt", t.mnt, "--subject", sub, "--reference", rf, "--ops", str(ops), "--seed", str(seed)] + (["--overlap"] if overlap else [])
    r = run_json(cmd, check=False, timeout=3600)
    sink.put(**dict(r, test="undotest", **t.describe()))
    u = r.get("undo") or {}
    log(f"undotest overlap={int(overlap)} seed={seed:3d} pass={r['pass']} ops A/B={r.get('ops_a')}/{r.get('ops_b')} undone={u.get('undone_ops')} conflicts={u.get('conflicts')}"
        f" after_undo_ok={r.get('after_undo_equals_only_b')} redo_ok={(r.get('redo_by_restore') or {}).get('ok')} shared={json.dumps({k: v for k, v in (r.get('shared') or {}).items() if k != 'samples'})[:420]}")
    return r["pass"]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--target", default="rewind-tmpfs")
    ap.add_argument("--seeds", type=int, default=12)
    ap.add_argument("--ops", type=int, default=2000)
    ap.add_argument("--undo-seeds", type=int, default=10)
    ap.add_argument("--undo-ops", type=int, default=300)
    ap.add_argument("--variants", default="default,fsync,rename-flags,perm")
    ap.add_argument("--out", default="correctness")
    ap.add_argument("--fresh", action="store_true")
    args = ap.parse_args()
    sink = Sink(args.out, fresh=args.fresh)
    sink.put(test="_meta", machine=machine_info(), args=vars(args))
    ref = f"{WORK}/correctness-ref"
    rm_rf(ref)
    os.makedirs(ref)
    faildir = RESULTS + "/correctness-failures"
    variants = {"default": [], "fsync": ["--fsync-writes"], "rename-flags": ["--rename-flags"], "perm": ["--perm-ops"]}
    t = Target(args.target).setup()
    ok = total = 0
    try:
        for v in args.variants.split(","):
            if v not in variants:
                continue
            n = args.seeds if v == "default" else max(2, args.seeds // 4)
            base = {"default": 1, "fsync": 301, "rename-flags": 401, "perm": 501}[v]
            for seed in range(base, base + n):
                total += 1
                ok += run_difftest(t, sink, ref, seed, args.ops, v, variants[v], faildir)
        for seed in range(1, args.undo_seeds + 1):
            total += 2
            ok += run_undotest(t, sink, ref, seed, args.undo_ops, False)
            ok += run_undotest(t, sink, ref, 1000 + seed, args.undo_ops, True)
        # 收尾：在线 fsck + 卸载后离线 fsck
        if t.kind == "rewind":
            online = sh([REWIND, "fsck", "--mount", t.mnt, "--json"], check=False, timeout=3600)
            stats, _ = t.api("stats", check=False)
            store = t.store
            t.umount()
            offline = sh([REWIND, "fsck", store, "--json"], check=False, timeout=3600)
            sink.put(test="fsck-after-correctness", online_rc=online[0], online_out=online[1][-2000:], offline_rc=offline[0],
                     offline_out=offline[1][-2000:], stats=stats, **t.describe())
            log(f"fsck online rc={online[0]} offline rc={offline[0]} head_seq={stats.get('head_seq')} versions={stats.get('versions_total')}")
    finally:
        try:
            t.destroy()
        except Exception as e:
            log("destroy failed:", e)
        rm_rf(ref)
    sink.close()
    log(f"done: {ok}/{total} passed -> {sink.path}")


if __name__ == "__main__":
    main()

#!/usr/bin/env python3
"""测试工具的自检：在把差分测试器、崩溃校验器对准 RewindFS 之前，先证明它们自己是对的。

做法：拿“纯 FUSE 透传”当被测对象。透传把每个请求原样交给 tmpfs，所以

  * 差分测试（透传挂载点 vs tmpfs 参考目录）应当**零差异** —— 任何差异都只能来自测试器
    自己的毛病（或者透传层的毛病，两者都得在评测 RewindFS 之前排除）；
  * 崩溃校验器在“没有任何崩溃”的情况下应当报告零违规；
  * 反过来，给它一个**确实有缺陷**的对象，它必须能报出来：这里关掉透传层的
    `default_permissions`（权限检查交给一个根本不做检查的用户态进程），打开权限位操作，
    测试器应当发现差异并把复现序列缩减到很短 —— 用来确认测试器“真的在看”。

用法：python3 bench/harness/selfcheck.py [--seeds 12] [--ops 2000]
"""
import argparse
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import common  # noqa
from common import *  # noqa


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--seeds", type=int, default=12)
    ap.add_argument("--ops", type=int, default=2000)
    ap.add_argument("--out", default="selfcheck")
    args = ap.parse_args()
    sink = Sink(args.out, fresh=True)
    sink.put(test="_meta", machine=machine_info(), args=vars(args))
    ref = f"{WORK}/selfcheck-ref"
    rm_rf(ref)
    os.makedirs(ref)

    # 1) 正确的对象：应当零差异
    t = Target("passthru-tmpfs", tag="selfcheck").setup()
    try:
        for seed in range(1, args.seeds + 1):
            r = run_json([RWBENCH, "difftest", "--subject", f"{t.path}/dt-{seed}", "--reference", f"{ref}/dt-{seed}",
                          "--ops", str(args.ops), "--seed", str(seed), "--quiet"], check=False, timeout=3600)
            r.pop("result_mismatch_samples", None)
            sink.put(test="difftest-passthru", seed=seed, mode="default", **{k: r[k] for k in (
                "pass", "ops_executed", "light_checks", "full_checks", "result_mismatches", "tree_failures", "unsupported_ops",
                "tester_cache_crosscheck_failures", "by_kind", "secs")})
            log(f"difftest seed={seed} pass={r['pass']} ops={r['ops_executed']} secs={r['secs']:.1f}")
        # renameat2 的 NOREPLACE / EXCHANGE 也应当与 tmpfs 一致
        for seed in range(101, 101 + max(2, args.seeds // 4)):
            r = run_json([RWBENCH, "difftest", "--subject", f"{t.path}/dr-{seed}", "--reference", f"{ref}/dr-{seed}",
                          "--ops", str(args.ops), "--seed", str(seed), "--quiet", "--rename-flags"], check=False, timeout=3600)
            sink.put(test="difftest-passthru", seed=seed, mode="rename-flags", **{k: r[k] for k in (
                "pass", "ops_executed", "result_mismatches", "tree_failures", "unsupported_ops", "secs")})
            log(f"difftest(rename-flags) seed={seed} pass={r['pass']}")
        # 2) 崩溃校验器：没有崩溃 → 零违规
        clog = f"{WORK}/selfcheck-crash.log"
        if os.path.exists(clog):
            os.unlink(clog)
        ld = run_json([RWBENCH, "crashload", "--dir", f"{t.path}/crash", "--log", clog, "--threads", "4", "--files", "30",
                       "--runtime", "5", "--seed", "9", "--size-max", "2M"])
        ck = run_json([RWBENCH, "crashcheck", "--dir", f"{t.path}/crash", "--log", clog, "--seed", "9", "--size-max", "2M"], check=False)
        sink.put(test="crashcheck-nocrash", load=ld, check=ck)
        log(f"crashcheck (no crash): pass={ck['pass']} classes={ck['classes']}")
    finally:
        t.destroy()

    # 3) 有缺陷的对象：不做权限检查的透传。测试器必须发现差异。
    saved = list(common.PASSTHRU_FLAGS)
    common.PASSTHRU_FLAGS[:] = [f for f in saved if f != "--default-permissions"]
    t = Target("passthru-tmpfs", tag="selfcheck-noperm").setup()
    try:
        for seed in (201, 202, 203):
            r = run_json([RWBENCH, "difftest", "--subject", f"{t.path}/dp-{seed}", "--reference", f"{ref}/dp-{seed}",
                          "--ops", str(args.ops), "--seed", str(seed), "--quiet", "--perm-ops", "--minimize", "--max-failures", "1"],
                         check=False, timeout=3600)
            first = (r.get("tree_failures") or [{}])[0]
            mini = r.get("minimized") or {}
            sink.put(test="difftest-defect-injection", seed=seed, defect="no default_permissions (permission bits not enforced)",
                     detected=not r["pass"], ops_until_detected=r["ops_executed"], first_failure=first,
                     minimized_len=len(mini.get("ops", [])) if mini else None, minimized_ops=mini.get("ops"), minimize_trials=mini.get("trials"))
            log(f"defect injection seed={seed}: detected={not r['pass']} after {r['ops_executed']} ops, minimized to {len(mini.get('ops', [])) if mini else '?'} ops")
    finally:
        common.PASSTHRU_FLAGS[:] = saved
        t.destroy()
        rm_rf(ref)
    sink.close()
    log("done ->", sink.path)


if __name__ == "__main__":
    main()

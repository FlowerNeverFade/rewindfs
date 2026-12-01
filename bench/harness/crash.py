#!/usr/bin/env python3
"""崩溃一致性：负载进行中让守护进程异常终止 / 让存储“掉电”，重新挂载后校验。

两种故障模型：

  kill       负载进行中对守护进程发 SIGKILL。进程没了，但它已经 write() 出去的数据还在宿主机的页缓存里，
             不会丢。检验的是：崩溃恢复（日志重放）是否正确、是否出现半个事务、历史是否自洽。
  powerloss  真正检验 fsync 的故障模型。把 RewindFS 的数据目录放在一块“会掉电的盘”上
             （rwbench passthru --powerloss：没有 fsync 过的数据在掉电时随机丢失 / 截断，各文件相互独立），
             掉电后所有 I/O 报 EIO。一个从不 fsync 的存储引擎能通过 kill 测试，但通不过这个。

每一轮：挂载 → 启动带确认日志的写入负载（rwbench crashload）→ 等它就绪 → 再随机等 0.3–3 s → 注入故障 →
卸载残留的挂载点 → 离线 fsck → 重新挂载（计时）→ 校验：

  1. rwbench crashcheck：对照负载自己记的确认日志——已 fsync 的版本必须在（或被更新的版本取代）；
     用“写临时文件 + rename”更新的文件不允许出现半截内容；不允许出现对不上任何版本的内容。
  2. 在线 rewind fsck（元数据一致性 + 逐块校验数据）。
  3. 历史自洽：<mnt>/.rewind/at/@<head>/ 必须与当前的树逐项一致；随机抽几个更早的 seq，整棵树必须读得出来。

同一个数据目录连续经历多轮崩溃（历史越积越多），不是每轮都从空的开始。

用法：python3 bench/harness/crash.py [--mode kill,powerloss] [--rounds 30] [--backend tmpfs|nvme] [--gc-prob 0.3]
结果：results/raw/crash.jsonl
"""
import argparse
import json
import os
import random
import signal
import subprocess
import sys
import threading
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import *  # noqa


class Stack:
    """一套被测环境：RewindFS 挂载点 + （powerloss 模式下）它底下那块会掉电的盘。"""

    def __init__(self, mode, backend, tag):
        base = WORK if backend == "tmpfs" else NVME + "/work"
        self.mode = mode
        self.root = f"{base}/crash-{tag}"
        self.mnt = f"{WORK}/mnt-crash-{tag}"
        self.plmnt = f"{WORK}/mnt-crash-{tag}-disk"
        self.plback = self.root + "/disk"
        self.store = (self.plmnt + "/store") if mode == "powerloss" else (self.root + "/store")
        self.rewind = self.pl = None
        self.pl_report = self.root + "/powerloss-report.json"
        self.log = open(f"{EVAL}/logs/crash-{tag}.log", "ab")

    def reset(self):
        self.stop_all()
        rm_rf(self.root)
        for d in (self.root, self.mnt, self.plmnt, self.plback):
            os.makedirs(d, exist_ok=True)

    def start_disk(self, seed):
        if self.mode != "powerloss":
            os.makedirs(self.store, exist_ok=True)
            return
        if os.path.exists(self.pl_report):
            os.unlink(self.pl_report)
        self.pl = subprocess.Popen([RWBENCH, "passthru", self.plback, self.plmnt, "--threads", "4", "--default-permissions",
                                    "--powerloss", "--pl-seed", str(seed), "--pl-report", self.pl_report],
                                   stdout=self.log, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL)
        t0 = time.time()
        while not is_mounted(self.plmnt):
            if self.pl.poll() is not None or time.time() - t0 > 30:
                raise RuntimeError("powerloss disk failed to mount")
            time.sleep(0.02)
        os.makedirs(self.store, exist_ok=True)

    def start_rewind(self):
        # 挂载点底下的那个目录必须是空的：负载只应当写进被测文件系统。有东西就记下来并清掉
        # （M2.5 的第一轮评测里，旧版负载生成器在挂载点卸载之后往这里写过文件）。
        self.leftover = sorted(os.listdir(self.mnt))[:20] if os.path.isdir(self.mnt) and not is_mounted(self.mnt) else []
        for name in self.leftover:
            rm_rf(os.path.join(self.mnt, name))
        port = free_port()
        t0 = time.perf_counter()
        self.rewind = subprocess.Popen([REWIND, "mount", self.store, self.mnt, "--http", f"127.0.0.1:{port}", "-f", "--guard", "off"],
                                       stdout=self.log, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL)
        while not is_mounted(self.mnt):
            if self.rewind.poll() is not None:
                raise RuntimeError(f"rewind exited during mount (rc={self.rewind.returncode})")
            if time.perf_counter() - t0 > 300:
                raise RuntimeError("rewind mount timeout")
            time.sleep(0.005)
        return time.perf_counter() - t0

    def crash(self):
        """注入故障。返回 powerloss 层的报告（kill 模式为 None）。"""
        report = None
        if self.mode == "powerloss":
            self.pl.send_signal(signal.SIGUSR1)          # 拔电源
            t0 = time.time()
            while not os.path.exists(self.pl_report) and time.time() - t0 < 30:
                time.sleep(0.005)
            time.sleep(0.05)
            try:
                with open(self.pl_report) as f:
                    report = json.load(f)
            except (OSError, ValueError):
                report = {"error": "no powerloss report"}
        self.rewind.send_signal(signal.SIGKILL)
        self.rewind.wait()
        self.rewind = None
        unmount(self.mnt)
        if self.mode == "powerloss":
            unmount(self.plmnt)
            try:
                self.pl.wait(timeout=30)
            except subprocess.TimeoutExpired:
                self.pl.kill()
            self.pl = None
        return report

    def stop_all(self):
        if self.rewind is not None and self.rewind.poll() is None:
            rewind_umount(self.mnt, self.rewind, timeout=300)
        unmount(self.mnt)
        if self.rewind is not None:
            try:
                self.rewind.wait(timeout=30)
            except subprocess.TimeoutExpired:
                self.rewind.kill()
            self.rewind = None
        unmount(self.plmnt)
        if self.pl is not None:
            try:
                self.pl.wait(timeout=30)
            except subprocess.TimeoutExpired:
                self.pl.kill()
            self.pl = None

    def api(self, method, params=None):
        rc, out, err = sh([RWBENCH, "api", "--mnt", self.mnt, method, json.dumps(params or {})], check=False, timeout=600)
        try:
            return json.loads(out.strip().splitlines()[-1])
        except (ValueError, IndexError):
            return {"error": {"code": "NOOUTPUT", "message": (out + err)[-300:]}}


def verify(st, seed, size_max, rng):
    """重新挂载之后的全部校验。"""
    out = {}
    ck = run_json([RWBENCH, "crashcheck", "--dir", st.mnt + "/crash", "--log", st.root + "/ack.log", "--seed", str(seed), "--size-max", size_max], check=False, timeout=1800)
    out["check"] = {k: ck.get(k) for k in ("files_tracked", "acknowledged_files", "classes", "violations", "violation_samples", "pass")}
    rc, o, e = sh([REWIND, "fsck", "--mount", st.mnt, "--no-color"], check=False, timeout=1800)
    out["fsck_online_rc"] = rc
    out["fsck_online_tail"] = (o + e).strip().splitlines()[-2:]
    info = st.api("info")
    head, horizon = info.get("head_seq", 0), info.get("horizon_seq", 0)
    out["head_seq"], out["horizon_seq"] = head, horizon
    stats = st.api("stats")
    out["stats"] = {k: stats.get(k) for k in ("versions_total", "ops_total", "files_live", "logical_history_bytes", "unique_bytes", "stored_bytes", "journal_bytes", "chunks")}
    # 历史自洽：@head 的视图 == 当前的树
    if os.path.isdir(st.mnt + "/crash"):
        cmp = run_json([RWBENCH, "treecmp", f"{st.mnt}/.rewind/at/@{head}/crash", st.mnt + "/crash", "--ignore-write-bits", "--nlink"], check=False, timeout=1800)
        out["history_at_head_equals_live"] = cmp.get("equal")
        out["history_at_head_diffs"] = (cmp.get("diffs") or [])[:4] + (cmp.get("errors_a") or [])[:2]
        # 抽查更早的时刻：整棵树必须读得出来（每个被引用的数据块都在）
        errs = 0
        seqs = sorted({rng.randint(max(horizon, 1), head) for _ in range(5)}) if head > max(horizon, 1) else []
        for s in seqs:
            t = run_json([RWBENCH, "tree", f"{st.mnt}/.rewind/at/@{s}"], check=False, timeout=1800)
            errs += len(t.get("errors") or [])
        out["past_views_checked"], out["past_view_read_errors"] = len(seqs), errs
    ok = bool(ck.get("pass")) and rc == 0 and out.get("history_at_head_equals_live", True) and out.get("past_view_read_errors", 0) == 0
    out["ok"] = ok
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--mode", default="kill,powerloss")
    ap.add_argument("--rounds", type=int, default=30)
    ap.add_argument("--backend", default="tmpfs")
    ap.add_argument("--threads", type=int, default=4)
    ap.add_argument("--files", type=int, default=30)
    ap.add_argument("--size-max", default="3M")
    ap.add_argument("--gc-prob", type=float, default=0.25, help="其中多大比例的回合在负载进行中并发地做历史回收（gc + 检查点）")
    ap.add_argument("--seed", type=int, default=1)
    ap.add_argument("--out", default="crash")
    ap.add_argument("--fresh", action="store_true")
    args = ap.parse_args()
    sink = Sink(args.out, fresh=args.fresh)
    sink.put(test="_meta", machine=machine_info(), args=vars(args))
    for mode in args.mode.split(","):
        rng = random.Random(args.seed * 1000 + {"kill": 1, "powerloss": 2}[mode])
        st = Stack(mode, args.backend, f"{mode}-{args.backend}")
        st.reset()
        seed = args.seed * 7919 + (1 if mode == "kill" else 2)
        ok_rounds = 0
        try:
            for rnd in range(args.rounds):
                st.start_disk(seed * 100 + rnd)
                offline = None
                if rnd > 0:
                    # 上一轮崩溃之后、重新挂载之前：离线检查
                    rc, o, e = sh([REWIND, "fsck", st.store, "--no-color"], check=False, timeout=1800)
                    offline = {"rc": rc, "tail": (o + e).strip().splitlines()[-2:]}
                mount_secs = st.start_rewind()
                row = dict(test="crash", mode=mode, backend=args.backend, round=rnd, mount_secs=mount_secs, fsck_offline=offline,
                           mountpoint_leftover=st.leftover)
                if rnd > 0:
                    row["verify"] = verify(st, seed, args.size_max, rng)
                    ok_rounds += row["verify"]["ok"]
                # 新一轮负载
                ready = st.root + "/load.ready"
                if os.path.exists(ready):
                    os.unlink(ready)
                load = subprocess.Popen([RWBENCH, "crashload", "--dir", st.mnt + "/crash", "--log", st.root + "/ack.log", "--threads", str(args.threads),
                                         "--files", str(args.files), "--seed", str(seed), "--size-max", args.size_max,
                                         "--mount", st.mnt, "--ready-file", ready],
                                        stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
                # 等负载真正开始工作（各线程的目录已经在被测文件系统上打开）再开始倒计时：
                # “随机等 0.3–3 秒”指的是负载已经运行了这么久，而不是负载进程启动了这么久。
                t_ready = time.time()
                while not os.path.exists(ready) and load.poll() is None and time.time() - t_ready < 60:
                    time.sleep(0.002)
                load_ready = os.path.exists(ready)
                ready_secs = time.time() - t_ready
                with_gc = rng.random() < args.gc_prob and rnd > 0
                stop_gc = threading.Event()
                gc_calls = []

                def gc_loop():
                    while not stop_gc.wait(0.25):
                        info = st.api("info")
                        h = info.get("head_seq")
                        if h and h > 60:
                            r = st.api("gc", {"keep_seq": h - 40})
                            gc_calls.append("error" not in r)
                gt = threading.Thread(target=gc_loop, daemon=True)
                if with_gc:
                    gt.start()
                delay = rng.uniform(0.3, 3.0)
                time.sleep(delay)
                report = st.crash()
                stop_gc.set()
                timed_out = False
                try:
                    lo, le = load.communicate(timeout=60)
                except subprocess.TimeoutExpired:
                    timed_out = True       # 不应该发生：文件系统没了，负载应当自己停下来
                    load.kill()
                    lo, le = load.communicate()
                try:
                    ld = json.loads(lo.strip().splitlines()[-1])
                except (ValueError, IndexError):
                    ld = {"error": le[-300:]}
                row.update(delay_secs=delay, with_gc=with_gc, gc_calls=len(gc_calls), load={k: ld.get(k) for k in ("ops", "acknowledged", "stopped_by", "secs", "error")},
                           load_ready=load_ready, load_ready_secs=ready_secs, load_timed_out=timed_out,
                           powerloss={k: report.get(k) for k in ("files_tracked", "writes_seen", "fsyncs_seen", "unsynced_bytes_dropped", "overwritten_bytes_reverted", "error")} if report else None)
                sink.put(**row)
                v = row.get("verify") or {}
                log(f"crash {mode:9s} round {rnd:3d}: mount {mount_secs*1000:6.0f} ms  verify_ok={v.get('ok')} classes={(v.get('check') or {}).get('classes')} head={v.get('head_seq')}"
                    f" | load ops={ld.get('ops')} acked={ld.get('acknowledged')} gc={with_gc}" + (f" dropped={report.get('unsynced_bytes_dropped')}B" if report else ""))
            # 最后一轮崩溃之后也要验证
            st.start_disk(seed * 100 + args.rounds)
            rc, o, e = sh([REWIND, "fsck", st.store, "--no-color"], check=False, timeout=1800)
            mount_secs = st.start_rewind()
            v = verify(st, seed, args.size_max, rng)
            ok_rounds += v["ok"]
            sink.put(test="crash", mode=mode, backend=args.backend, round=args.rounds, final=True, mount_secs=mount_secs,
                     fsck_offline={"rc": rc, "tail": (o + e).strip().splitlines()[-2:]}, verify=v)
            log(f"crash {mode}: {ok_rounds}/{args.rounds} recoveries verified OK")
        finally:
            st.stop_all()
            rm_rf(st.root)
            rm_rf(st.mnt)
            rm_rf(st.plmnt)
    sink.close()
    log("done ->", sink.path)


if __name__ == "__main__":
    main()

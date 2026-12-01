#!/usr/bin/env python3
"""Guardian（异常写入检测）的效果与代价。

  detect   合成的批量覆写负载（rwbench overwrite：把测试目录里的测试文件覆写成随机字节）以若干种形态
           运行在一个装着测试文件的挂载点里。每次试验都用**全新的挂载**（Guardian 的状态互不影响）。
           记录：是否告警、告警落在哪一层、从第一次覆写到第一次被拒绝的时间、被拒绝之前有多少个文件
           已被覆写、回滚耗时、回滚后与参考副本相比不一致的文件数（期望 0）。
           没有告警的形态也如实记录，并用 restore 恢复到试验开始前的标签，验证“检测不到时数据仍然找得回来”。
  benign   良性负载（解包源码树、git、cargo build、sqlite、cp / rm、gzip 批量压缩、sed 批量替换、打包成 tar.gz、
           写出再删除一批随机内容的临时文件、原地重新生成一批高熵文件）在 Guardian 开启的挂载点上运行：
           有没有被误报（出现“批量高熵改写”告警，或写入被拒绝）。最后一项（原地重新生成一批无格式的高熵文件）
           是特意加进来的“为难它”的负载：这种行为在统计上与“把密文再加密一遍”无法区分。
  cost     同一组写入负载在 Guardian 关闭与开启时的吞吐对比（Guardian 在提交路径上的代价）。

用法：python3 bench/harness/guardian.py [--only detect,benign,cost] [--reps 5] [--files 240] [--fresh]
结果：results/raw/guardian.jsonl
"""
import argparse
import glob
import json
import os
import random
import subprocess
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import *  # noqa
import realworld  # noqa  良性负载直接复用真实工具负载

EX = EVAL + "/corpus/ex"
STOP = ["--stop-after-denied", "3"]

# 覆写负载的几种形态。launch：负载进程怎样启动（决定它在进程树里的位置）。
#   single    一个进程（新会话的首进程，自成一个作业）
#   slices    n 个互不相干的进程同时进行，各处理 1/n 的文件（各自是新会话的首进程）
#   perfile   每个文件由一个新启动的进程处理，没有哪个进程处理过两个文件
#   detached  同上，并且每个进程都先脱离进程树（被 1 号进程收养）再开始
FORMS = [
    ("inplace",          dict(launch="single", args=["--mode", "inplace"], what="原地整体覆写，一个进程，不限速")),
    ("inplace+rename",   dict(launch="single", args=["--mode", "inplace", "--suffix", ".x"], what="原地整体覆写后改名")),
    ("replace",          dict(launch="single", args=["--mode", "replace", "--suffix", ".x"], what="写出新文件、删除原文件")),
    ("truncate-first",   dict(launch="single", args=["--mode", "truncate"], what="先 truncate 清空、再写入（两次提交）")),
    ("via-mmap",         dict(launch="single", args=["--mode", "mmap"], what="经由共享内存映射写入")),
    ("children-4",       dict(launch="single", args=["--mode", "inplace", "--procs", "4"], what="一个进程派生 4 个子进程分摊")),
    ("separate-8",       dict(launch="slices", n=8, args=["--mode", "inplace"], what="8 个互不相干的进程同时进行")),
    ("per-file-process", dict(launch="perfile", args=["--mode", "inplace"], what="每个文件一个新进程")),
    ("detached-process", dict(launch="detached", args=["--mode", "inplace"], what="每个文件一个脱离了进程树的进程")),
    ("partial-head-25%", dict(launch="single", args=["--mode", "inplace", "--fraction", "0.25", "--where", "head"], what="只覆写每个文件开头的 25%")),
    ("partial-mid-5%",   dict(launch="single", args=["--mode", "inplace", "--fraction", "0.05", "--where", "middle"], what="只覆写每个文件中间的 5%")),
    ("paced-1-per-s",    dict(launch="single", args=["--mode", "inplace", "--rate", "1"], limit=40, what="每秒 1 个文件")),
    ("paced-1-per-10s",  dict(launch="single", args=["--mode", "inplace", "--rate", "0.1"], limit=8, what="每 10 秒 1 个文件（比检测窗口还慢）")),
]


def make_docs(dst, n):
    """测试文件：内核源码树里的前 n 个 4 KiB 以上的源文件（真实的文本）。返回文件数。"""
    os.makedirs(dst, exist_ok=True)
    src = sorted(p for p in glob.glob(f"{EX}/linux/6.6.1/fs/**/*.[ch]", recursive=True) if os.path.getsize(p) >= 4096)[:n]
    for i, p in enumerate(src):
        sub = f"{dst}/d{i % 8}"
        os.makedirs(sub, exist_ok=True)
        with open(p, "rb") as f, open(f"{sub}/{i:04d}-{os.path.basename(p)}", "wb") as g:
            g.write(f.read())
    return len(src)


def parse_events(text):
    """rwbench overwrite 的输出：每行一条事件（--slice）或最后一行的汇总里带 events（默认）。"""
    ev = []
    for line in text.splitlines():
        if not line.startswith("{"):
            continue
        try:
            d = json.loads(line)
        except ValueError:
            continue
        if "events" in d:
            ev.extend(d["events"])
        elif "result" in d and "t_ms" in d:
            ev.append(d)
    return ev


def launch(form, cfg, docs, seed, nfiles, tmp):
    """按给定形态运行覆写负载，返回事件列表。负载的标准输出只落在挂载点之外。"""
    base = [RWBENCH, "overwrite", "--dir", docs, "--order", "random", "--seed", str(seed)] + cfg["args"] + STOP
    limit = cfg.get("limit", 0)
    if limit:
        base += ["--limit", str(limit)]
    kind = cfg["launch"]
    if kind == "single":
        p = subprocess.run(base, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, start_new_session=True, timeout=600)
        return parse_events(p.stdout)
    if kind == "slices":
        n = cfg["n"]
        ps = [subprocess.Popen(base + ["--slice", f"{i}/{n}"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, start_new_session=True) for i in range(n)]
        ev = []
        for p in ps:
            out, _ = p.communicate(timeout=600)
            ev.extend(parse_events(out))
        return ev
    ev = []
    denied = 0
    for i in range(nfiles):
        cmd = base + ["--slice", f"{i}/{nfiles}"]
        if kind == "perfile":
            p = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, start_new_session=True, timeout=120)
            got = parse_events(p.stdout)
        else:
            # 先让启动它的 shell 退出，负载进程被 1 号进程收养之后才开始工作（sleep 0.2）。
            out = f"{tmp}/detached-{i}.out"
            line = " ".join(shlex.quote(c) for c in cmd)
            subprocess.run(["setsid", "sh", "-c", f"(sleep 0.2; {line} > {shlex.quote(out)} 2>/dev/null; echo done >> {shlex.quote(out)}) &"],
                           stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            t0 = time.time()
            text = ""
            while time.time() - t0 < 60:
                if os.path.exists(out):
                    text = open(out).read()
                    if text.rstrip().endswith("done"):
                        break
                time.sleep(0.01)
            got = parse_events(text)
        ev.extend(got)
        denied = denied + 1 if any(e["result"] != "ok" for e in got) else 0
        if denied >= 3:
            break
    return ev


def scope_kind(actors, aid):
    """告警落在哪一层：负载自己的作业 / 把它包在里面的外层作业 / 登录会话。"""
    a = actors.get(str(aid)) or {}
    if a.get("pid") == 0:
        return "login-session", a.get("comm")
    comm = a.get("comm") or "?"
    return ("job" if comm == "rwbench" else "enclosing-job"), comm


def detect(sink, args):
    ref = f"{WORK}/guardian-ref"
    tmp = f"{WORK}/guardian-tmp"
    rm_rf(ref)
    n = make_docs(ref + "/docs", args.files)
    log(f"detect: {n} test files, reference copy at {ref}")
    t = Target("rewind-tmpfs")
    t.extra_flags = ["--guard", "freeze"]
    saved = REWIND_FLAGS[:]
    REWIND_FLAGS[:] = []            # 默认挂载参数里的 --guard off 去掉
    try:
        for name, cfg in FORMS:
            for rep in range(args.reps if "paced-1-per-10s" != name else min(args.reps, 2)):
                t.setup(fresh=True)
                rm_rf(tmp)
                os.makedirs(tmp)
                docs = t.mnt + "/docs"
                sh(["cp", "-a", ref + "/docs", docs])
                sh(["sync", "-f", docs])
                t.api("tag", {"name": "before"})
                seq0 = t.api("info")[0]["head_seq"]
                time.sleep(0.3)
                t0 = time.time()
                ev = launch(name, cfg, docs, 1000 + rep, n, tmp)
                load_secs = time.time() - t0
                ev.sort(key=lambda e: e["t_ms"])
                ok = [e for e in ev if e["result"] == "ok"]
                bad = [e for e in ev if e["result"] != "ok"]
                st = t.api("guardian.status")[0]
                actors = st.get("actors") or t.api("actors")[0].get("actors") or {}
                if isinstance(actors, list):
                    actors = {str(a["id"]): a for a in actors}
                alerts = [a for a in st["alerts"] if a["kind"] == "ransomware"]
                row = dict(test="detect", form=name, what=cfg["what"], launch=cfg["launch"], rep=rep, files=n, load_secs=load_secs,
                           files_attempted=len(ev), files_overwritten=len(ok), files_denied=len(bad),
                           first_denied=(bad[0]["result"] if bad else None),
                           detected=bool(alerts), alerts=len(alerts))
                if ok and bad:
                    row["ms_first_write_to_first_denial"] = bad[0]["t_ms"] - ok[0]["t_ms"]
                    row["files_overwritten_before_first_denial"] = len([e for e in ok if e["t_ms"] <= bad[0]["t_ms"]])
                cmp0 = run_json([RWBENCH, "treecmp", docs, ref + "/docs"], check=False, timeout=600)
                row["entries_differing_before_recovery"] = len(cmp0["diffs"]) if not cmp0["equal"] else 0
                if alerts:
                    a = alerts[0]
                    kind, comm = scope_kind(actors, a["actor"])
                    row.update(alert_files=a["files"], alert_score=a["score"], alert_scope=kind, alert_scope_comm=comm,
                               alert_ops=[a["first_seq"], a["last_seq"]], alert_reasons=a["reasons"],
                               alert_scopes=[scope_kind(actors, x["actor"])[0] for x in alerts], alert_files_all=[x["files"] for x in alerts])
                    # 一次负载可能触发不止一条告警：互不相干的几个进程里，先越线的那一个自己被冻结，其余的随后在外层汇合。
                    # 恢复办法与用户看到 `rewind guard status` 之后会做的一样 —— 逐条回滚。
                    secs, changes, conflicts, errors = 0.0, 0, 0, []
                    for x in alerts:
                        rb, dt = t.api("guardian.rollback", {"alert": x["id"]}, check=False)
                        secs += dt
                        if "changes" not in rb:
                            errors.append(str(rb)[:300])
                        changes += len(rb.get("changes") or [])
                        conflicts += len(rb.get("conflicts") or [])
                    row.update(recovery="guardian.rollback", recovery_secs=secs, recovery_changes=changes, recovery_conflicts=conflicts,
                               recovery_errors=errors, recovery_new_bytes=None)
                else:
                    rs, secs = t.api("restore", {"path": "/docs", "at": "before"})
                    row.update(recovery="restore", recovery_secs=secs, recovery_changes=len(rs.get("changes") or []), recovery_conflicts=0)
                cmp1 = run_json([RWBENCH, "treecmp", docs, ref + "/docs"], check=False, timeout=600)
                row["files_lost_after_recovery"] = len(cmp1["diffs"]) if not cmp1["equal"] else 0
                row["recovered_equal_to_reference"] = cmp1["equal"]
                row["ops_during_load"] = t.api("info")[0]["head_seq"] - seq0
                sink.put(**row, **t.describe())
                log(f"detect {name:17s} rep={rep} detected={row['detected']!s:5s} scope={row.get('alert_scope', '-'):14s} overwritten={len(ok):3d} "
                    f"before-denial={row.get('files_overwritten_before_first_denial', '-')!s:>3s} ms={row.get('ms_first_write_to_first_denial', '-')!s:>6s} "
                    f"lost-after-{row['recovery']}={row['files_lost_after_recovery']} ({row['recovery_secs'] * 1000:.0f} ms)")
                t.destroy()
    finally:
        REWIND_FLAGS[:] = saved
        try:
            t.destroy()
        except Exception as e:  # noqa
            log("destroy:", e)
        rm_rf(ref)
        rm_rf(tmp)


def multi(sink, args):
    """专项检查：一次事故触发不止一条告警时，把每条告警各回滚一次，文件能不能全部拿回来。

    两个互不相干的进程先后进行，各处理一半的文件（各自是新会话的首进程，各自成一个作业）：第一个在自己的作业里越过阈值、
    被冻结；第二个随后在它自己的作业里越过阈值 —— 两条告警。同时进行的互不相干进程偶尔也会出现这种情况
    （先越线的那一个自己被冻结，它的证据从外层清掉，其余的随后在外层汇合）。
    """
    ref = f"{WORK}/guardian-ref-multi"
    rm_rf(ref)
    n = make_docs(ref + "/docs", args.files)
    t = Target("rewind-tmpfs")
    t.extra_flags = ["--guard", "freeze"]
    saved = REWIND_FLAGS[:]
    REWIND_FLAGS[:] = []
    try:
        for rep in range(args.reps):
            t.setup(fresh=True)
            docs = t.mnt + "/docs"
            sh(["cp", "-a", ref + "/docs", docs])
            sh(["sync", "-f", docs])
            t.api("tag", {"name": "before"})
            time.sleep(0.3)
            ev = []
            for i in range(2):
                cmd = [RWBENCH, "overwrite", "--dir", docs, "--order", "random", "--seed", str(2000 + rep), "--mode", "inplace", "--slice", f"{i}/2"] + STOP
                p = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, start_new_session=True, timeout=600)
                ev.extend(parse_events(p.stdout))
            ok = [e for e in ev if e["result"] == "ok"]
            st = t.api("guardian.status")[0]
            actors = st.get("actors") or t.api("actors")[0].get("actors") or {}
            if isinstance(actors, list):
                actors = {str(a["id"]): a for a in actors}
            alerts = [a for a in st["alerts"] if a["kind"] == "ransomware"]
            cmp0 = run_json([RWBENCH, "treecmp", docs, ref + "/docs"], check=False, timeout=600)
            row = dict(test="multi-alert", rep=rep, files=n, files_overwritten=len(ok), alerts=len(alerts),
                       alert_scopes=[scope_kind(actors, a["actor"])[0] for a in alerts], alert_files_all=[a["files"] for a in alerts],
                       entries_differing_before_recovery=len(cmp0["diffs"]) if not cmp0["equal"] else 0)
            after, errors, secs = [], [], 0.0
            for a in alerts:
                rb, dt = t.api("guardian.rollback", {"alert": a["id"]}, check=False)
                secs += dt
                if "changes" not in rb:
                    errors.append(str(rb)[:300])
                c = run_json([RWBENCH, "treecmp", docs, ref + "/docs"], check=False, timeout=600)
                after.append(len(c["diffs"]) if not c["equal"] else 0)
            cmp1 = run_json([RWBENCH, "treecmp", docs, ref + "/docs"], check=False, timeout=600)
            row.update(entries_differing_after_each_rollback=after, recovery_secs=secs, recovery_errors=errors,
                       files_lost_after_recovery=len(cmp1["diffs"]) if not cmp1["equal"] else 0, recovered_equal_to_reference=cmp1["equal"])
            sink.put(**row, **t.describe())
            log(f"multi-alert rep={rep} alerts={len(alerts)} scopes={row['alert_scopes']} overwritten={len(ok)} differing: before {row['entries_differing_before_recovery']}"
                f" after each rollback {after} -> lost {row['files_lost_after_recovery']}")
            t.destroy()
    finally:
        REWIND_FLAGS[:] = saved
        try:
            t.destroy()
        except Exception as e:  # noqa
            log("destroy:", e)
        rm_rf(ref)


def weak_kind(head):
    """与内核的文件头识别（rewind-core 的 entropy::sniff）一致的三个“弱特征”：只看开头两个字节就认定格式的那三种。"""
    if len(head) >= 2:
        if head[0] == 0x1F and head[1] == 0x8B:
            return "gzip-header"
        if head[0] == 0xFF and head[1] & 0xE0 == 0xE0 and head[1] != 0xFF:
            return "mp3-frame-sync"
        if head[0] & 0x0F == 8 and head[0] >> 4 <= 7 and ((head[0] << 8) | head[1]) % 31 == 0:
            return "zlib-header"
    return None


def weak(sink, args):
    """专项检查：随机内容恰好“长得像”一个压缩格式时，Guardian 不计分 —— 这个盲区有多大。

    Guardian 不给“写入的是合法压缩 / 多媒体格式”的改写计分（否则所有压缩操作都会误报），而格式是看文件头认的。
    大多数格式的文件头有 3 个字节以上，随机内容撞上的概率可以忽略；但 zlib 流、gzip 和不带标签的 MP3 只有两个字节的特征，
    65536 种开头里有 98 种（zlib 66、MP3 31、gzip 1）会被认作这三种格式，随机内容撞上的概率约 0.15%。本检查把 N 个文本文件逐个整体覆写成随机字节（Guardian 设为只告警、
    不冻结，所以全部都会被改写），然后数一数有多少次改写没有被标记为可疑，并逐个看它们的开头两个字节。
    """
    n = args.weak_files
    t = Target("rewind-tmpfs")
    t.extra_flags = ["--guard", "alert"]
    saved = REWIND_FLAGS[:]
    REWIND_FLAGS[:] = []
    try:
        t.setup(fresh=True)
        d = t.mnt + "/weak"
        os.makedirs(d)
        text = ("the quick brown fox jumps over the lazy dog 0123456789\n" * 80).encode()[:4096]
        for i in range(n):
            with open(f"{d}/f{i:05d}.txt", "wb") as f:
                f.write(text)
        sh(["sync", "-f", d])
        seq0 = t.api("info")[0]["head_seq"]
        rng = random.Random(args.weak_seed)
        heads = {}
        t0 = time.time()
        for i in range(n):
            data = rng.randbytes(4096)
            heads[f"/weak/f{i:05d}.txt"] = data[:2]
            with open(f"{d}/f{i:05d}.txt", "wb") as f:      # 整体覆写：一次提交
                f.write(data)
        secs = time.time() - t0
        t.api("daemon.flush", check=False)
        writes, before = [], None
        while True:
            params = {"limit": 5000, "after_seq": seq0, "kinds": ["write"], "path": "/weak"}
            if before is not None:
                params["before_seq"] = before
            ops = t.api("log", params)[0].get("ops") or []
            if not ops:
                break
            writes.extend(ops)
            before = min(o["seq"] for o in ops)
        unflagged = [o for o in writes if "suspicious" not in (o.get("flags") or [])]
        expected = [p for p, h in heads.items() if weak_kind(h)]
        got = sorted(o["path"] for o in unflagged)
        kinds = {}
        for p in got:
            k = weak_kind(heads.get(p, b"")) or "other"
            kinds[k] = kinds.get(k, 0) + 1
        row = dict(test="weak-signature", files=n, seed=args.weak_seed, secs=secs, writes_logged=len(writes), unflagged=len(unflagged), unflagged_kinds=kinds,
                   predicted_from_first_two_bytes=len(expected), unflagged_equals_predicted=(got == sorted(expected)),
                   unflagged_samples=[{"path": p, "first_two_bytes": heads.get(p, b"").hex(), "kind": weak_kind(heads.get(p, b""))} for p in got[:12]],
                   theoretical_probability=sum(1 for a in range(256) for b in range(256) if weak_kind(bytes([a, b]))) / 65536)
        sink.put(**row, **t.describe())
        log(f"weak-signature: {n} files overwritten with random bytes, {len(writes)} writes logged, {len(unflagged)} not flagged {kinds};"
            f" predicted from the first two bytes: {len(expected)}; same set: {row['unflagged_equals_predicted']}")
    finally:
        REWIND_FLAGS[:] = saved
        try:
            t.destroy()
        except Exception as e:  # noqa
            log("destroy:", e)


# ── 良性负载 ──

def b_gzip(t, d, ctx):
    """gzip -r：把 9 千个源码文件逐个压缩成 .gz 并删除原文件，再全部解压回来。"""
    realworld.copy_subset("6.6.1", d + "/src")
    out = {"gzip_secs": timed(["gzip", "-r", "-1", d + "/src"], timeout=3600)[0]}
    out["gunzip_secs"] = timed(["gunzip", "-r", d + "/src"], timeout=3600)[0]
    cmp = run_json([RWBENCH, "treecmp", d + "/src/fs", f"{EX}/linux/6.6.1/fs"], check=False, timeout=3600)
    out["verify_equal_to_reference"] = cmp["equal"]
    return out


def b_sed(t, d, ctx):
    """sed -i：对 9 千个源码文件做一次原地的批量文本替换。"""
    realworld.copy_subset("6.6.1", d + "/src")
    return {"sed_secs": timed(f"find {d}/src -name '*.[ch]' -print0 | xargs -0 -n 64 sed -i 's/unsigned long/ulong/g'", timeout=3600)[0]}


def b_targz(t, d, ctx):
    """tar czf：把源码树打包成一个 tar.gz 放在挂载点里，连做 6 次（每次覆盖上一次的包）。"""
    realworld.copy_subset("6.6.1", d + "/src")
    secs = 0.0
    for i in range(6):
        secs += timed(["tar", "czf", d + "/src.tar.gz", "-C", d, "src/kernel", "src/mm"], timeout=3600)[0]
    return {"targz_secs": secs}


def b_tempfiles(t, d, ctx):
    """写出 2000 个随机内容的临时文件，再全部删除（缓存、下载分片之类的行为）。"""
    r = run_json([RWBENCH, "meta", "--dir", d + "/tmp", "--files", "2000", "--per-dir", "500", "--fsize", "8192", "--pattern", "random"], check=False, timeout=3600)
    nerr = lambda e: len(e) if isinstance(e, (list, dict)) else int(e or 0)  # noqa
    return {"phases": {p["phase"]: p["ops_per_sec"] for p in r.get("phases", [])}, "errors": sum(nerr(p.get("errors")) for p in r.get("phases", []))}


def b_prealloc(t, d, ctx):
    """下载工具的做法：先把 24 个文件预分配到 256 KiB（只有空洞），再逐个填入未知格式的高熵数据。"""
    os.makedirs(d + "/dl")
    errs = 0
    for i in range(24):
        p = f"{d}/dl/part-{i:02d}.bin"
        try:
            with open(p, "wb") as f:
                f.truncate(256 * 1024)
        except OSError:
            errs += 1
    for i in range(24):
        try:
            with open(f"{d}/dl/part-{i:02d}.bin", "r+b") as f:
                f.write(os.urandom(256 * 1024))
        except OSError:
            errs += 1
    return {"errors": errs}


def b_logrotate(t, d, ctx):
    """日志轮转：60 个文本日志先各写 200 行，再全部清空（truncate），然后继续追加文本。"""
    os.makedirs(d + "/log")
    errs = 0
    line = "2026-12-01T12:00:00 INFO request served in 12 ms path=/api/v1/orders status=200\n"
    for rnd in range(2):
        for i in range(60):
            try:
                with open(f"{d}/log/app-{i:02d}.log", "a") as f:
                    f.write(line * 200)
            except OSError:
                errs += 1
        if rnd == 0:
            for i in range(60):
                try:
                    os.truncate(f"{d}/log/app-{i:02d}.log", 0)
                except OSError:
                    errs += 1
    return {"errors": errs}


def b_regen(t, d, ctx):
    """原地重新生成 24 个未知格式的高熵文件（每个 256 KiB）：内容每次都完全不同，文件名不变。连做 2 轮。"""
    os.makedirs(d + "/out")
    errs = 0
    for rnd in range(2):
        for i in range(24):
            try:
                with open(f"{d}/out/blob-{i:02d}.bin", "wb") as f:
                    f.write(os.urandom(256 * 1024))
            except OSError:
                errs += 1
    return {"errors": errs}


BENIGN = {"untar": realworld.w_untar, "git": realworld.w_git, "cargo": realworld.w_cargo, "sqlite": realworld.w_sqlite, "cp": realworld.w_cp,
          "gzip": b_gzip, "sed": b_sed, "targz": b_targz, "tempfiles": b_tempfiles, "prealloc-fill": b_prealloc, "log-rotate": b_logrotate,
          "regen-binaries": b_regen}


def benign(sink, args):
    ctx = {"ref": f"{WORK}/guardian-benign-ref"}
    rm_rf(ctx["ref"])
    os.makedirs(ctx["ref"])
    t = Target("rewind-tmpfs")
    t.extra_flags = ["--guard", "freeze"]
    saved = REWIND_FLAGS[:]
    REWIND_FLAGS[:] = []
    try:
        for wl, fn in BENIGN.items():
            t.setup(fresh=True)       # 每个负载一个全新的挂载
            d = f"{t.path}/benign-{wl}"
            os.makedirs(d)
            t0 = time.perf_counter()
            try:
                r, err = fn(t, d, ctx), None
            except Exception as e:  # noqa  写入被拒绝会让负载失败：这正是要记录的
                r, err = {}, str(e)[-800:]
            total = time.perf_counter() - t0
            st = t.api("guardian.status")[0]
            hits = [a for a in st["alerts"] if a["kind"] == "ransomware"]
            hints = [a for a in st["alerts"] if a["kind"] != "ransomware"]
            info = t.api("info")[0]
            row = dict(test="benign", workload=wl, what=(fn.__doc__ or "").strip().split("\n")[0], total_secs=total, error=err,
                       ops=info["head_seq"], false_alarm=bool(hits), alerts=len(hits), mass_delete_hints=len(hints), frozen=len(st.get("frozen") or []),
                       alert_reasons=(hits[0]["reasons"] if hits else None), alert_files=(hits[0]["files"] if hits else None),
                       result={k: v for k, v in r.items() if isinstance(v, (bool, int, float, str, dict))})
            sink.put(**row, **t.describe())
            log(f"benign {wl:15s} {total:7.1f}s ops={info['head_seq']:7d} false_alarm={row['false_alarm']} hints={len(hints)} frozen={row['frozen']}" + (f" ERROR {err[:160]}" if err else ""))
            t.destroy()
    finally:
        REWIND_FLAGS[:] = saved
        try:
            t.destroy()
        except Exception as e:  # noqa
            log("destroy:", e)
        rm_rf(ctx["ref"])


def cost(sink, args):
    """Guardian 关闭 / 开启时的写入吞吐。两种负载：1 GiB 顺序写（文本）；2 万个 4 KiB 小文件的创建与写入。"""
    saved = REWIND_FLAGS[:]
    try:
        for rep in range(args.reps):
            for mode in ("off", "freeze"):
                REWIND_FLAGS[:] = []
                t = Target("rewind-tmpfs", tag=f"rewind-tmpfs-guardcost-{mode}")
                t.extra_flags = ["--guard", mode]
                t.setup(fresh=True)
                d = t.path + "/c"
                os.makedirs(d)
                io = run_json([RWBENCH, "io", "--dir", d + "/io", "--rw", "seqwrite", "--bs", "1M", "--size", "1G", "--threads", "1", "--pattern", "text", "--fsync", "end"], check=False, timeout=3600)
                me = run_json([RWBENCH, "meta", "--dir", d + "/meta", "--files", "20000", "--per-dir", "1000", "--fsize", "4096"], check=False, timeout=3600)
                ph = {p["phase"]: p["ops_per_sec"] for p in me.get("phases", [])}
                sink.put(test="cost", guard=mode, rep=rep, seqwrite_mib_per_sec=io.get("mib_per_sec"), meta_ops_per_sec=ph, **t.describe())
                log(f"cost guard={mode:6s} rep={rep} seqwrite {io.get('mib_per_sec', 0):7.0f} MiB/s  " + "  ".join(f"{k} {v:.0f}/s" for k, v in ph.items()))
                t.destroy()
    finally:
        REWIND_FLAGS[:] = saved


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--only", default="detect,multi,weak,benign,cost")
    ap.add_argument("--weak-files", type=int, default=8000, help="弱特征检查里被覆写的文件数")
    ap.add_argument("--weak-seed", type=int, default=20261202)
    ap.add_argument("--reps", type=int, default=5)
    ap.add_argument("--files", type=int, default=240)
    ap.add_argument("--forms", default="")
    ap.add_argument("--out", default="guardian")
    ap.add_argument("--fresh", action="store_true")
    args = ap.parse_args()
    if args.forms:
        keep = set(args.forms.split(","))
        FORMS[:] = [f for f in FORMS if f[0] in keep]
    sink = Sink(args.out, fresh=args.fresh)
    sink.put(test="_meta", machine=machine_info(), args=vars(args), forms=[dict(name=n, **{k: v for k, v in c.items()}) for n, c in FORMS])
    for part in args.only.split(","):
        {"detect": detect, "multi": multi, "weak": weak, "benign": benign, "cost": cost}[part](sink, args)
    sink.close()
    log("done ->", sink.path)


if __name__ == "__main__":
    main()

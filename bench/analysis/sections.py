#!/usr/bin/env python3
"""summary.json 里性能之外的各节：正确性、崩溃一致性、真实工具负载、空间、时间旅行、Guardian、资源、要点。

每一节是一个函数：读 results/raw/<suite>.jsonl，返回一个字典（没有数据时返回 None）。字典里的 `_doc`
说明各字段的含义与口径；`_version` 是这些数字对应的内核版本（原始记录 _meta 里的 VERSION 第一行）。
"""
import json
import os
import statistics
from collections import defaultdict


def load(raw, name):
    path = os.path.join(raw, name + ".jsonl")
    if not os.path.exists(path):
        return []
    with open(path, encoding="utf-8") as f:
        return [json.loads(line) for line in f if line.strip()]


def version_of(rows):
    for r in rows:
        if r.get("test") == "_meta":
            v = (r.get("machine") or {}).get("rewind_version_file") or ""
            return v.splitlines()[0] if v else None
    return None


def q(xs, p):
    xs = sorted(x for x in xs if x is not None)
    if not xs:
        return None
    pos = (len(xs) - 1) * p
    lo = int(pos)
    hi = min(lo + 1, len(xs) - 1)
    return xs[lo] + (xs[hi] - xs[lo]) * (pos - lo)


def r4(v):
    return None if v is None else float(f"{v:.4g}")


def stat(xs):
    xs = [x for x in xs if x is not None]
    if not xs:
        return None
    return {"n": len(xs), "median": r4(statistics.median(xs)), "q1": r4(q(xs, 0.25)), "q3": r4(q(xs, 0.75)), "min": r4(min(xs)), "max": r4(max(xs))}


def med(xs):
    xs = [x for x in xs if x is not None]
    return r4(statistics.median(xs)) if xs else None


# ───────────────────────────── 正确性 ─────────────────────────────

def correctness(raw):
    rows = load(raw, "correctness")
    dt = [r for r in rows if r.get("test") == "difftest"]
    ut = [r for r in rows if r.get("test") == "undotest"]
    if not dt and not ut:
        return None
    out = {"_version": version_of(rows), "_doc": {
        "difftest": "差分测试（经过真实的 FUSE 挂载）：同一随机操作序列同时作用于 RewindFS 挂载点与 tmpfs 参考目录，逐步比较每个系统调用的结果与整棵目录树；"
                    "history = 抽查 .rewind/at/@<seq>/ 历史视图与当时参考目录的快照是否一致；restore = 恢复到随机的过去时刻后是否与当时一致。",
        "undotest": "按进程撤销（三个真实进程：准备者、A、B）：撤销 A 之后的目录树与“只执行 B”的参考目录比较。disjoint = A、B 各改各的文件；overlap = 两者交错修改同一批文件。",
        "undotest.overlap.files_with_leftover_but_unreported": "重叠模式下，A 的修改有残留、却没有被报告为冲突的文件数（M2.3 之前这是缺陷 #2；应为 0）",
    }}
    if dt:
        by = defaultdict(list)
        for r in dt:
            by[r["variant"]].append(r)
        hist = lambda rs, k: sum((r.get("history") or {}).get(k) or 0 for r in rs)  # noqa
        rest = lambda rs, k: sum((r.get("restore") or {}).get(k) or 0 for r in rs)  # noqa
        tot = lambda rs: {  # noqa
            "runs": len(rs), "runs_passed": sum(1 for r in rs if r.get("pass")), "operations": sum(r.get("ops_executed") or 0 for r in rs),
            "per_step_checks": sum(r.get("light_checks") or 0 for r in rs), "full_tree_comparisons": sum(r.get("full_checks") or 0 for r in rs),
            "result_mismatches": sum(r.get("result_mismatches") or 0 for r in rs), "tree_differences": sum(len(r.get("tree_failures") or []) for r in rs),
            "history_views_checked": hist(rs, "checked"), "history_views_failed": hist(rs, "failed"),
            "history_views_passed_only_ignoring_write_bits": hist(rs, "passed_only_after_ignoring_write_permission_bits"),
            "restores_checked": rest(rs, "ok") + rest(rs, "failed"), "restores_failed": rest(rs, "failed"),
            "restores_correct_only_after_waiting": rest(rs, "correct_only_after_waiting_500ms"), "restore_dry_runs_wrong": rest(rs, "dry_run_bad"),
            "known_deviations": sorted({k for r in rs for k in (r.get("known_deviations") or {})}),
            "unsupported_operations": sorted({k for r in rs for k in (r.get("unsupported_ops") or {})}),
        }
        out["difftest"] = dict(tot(dt), variants={v: tot(rs) for v, rs in sorted(by.items())})
    if ut:
        def agg(rs):
            sh = [r.get("shared") or {} for r in rs]
            return {
                "runs": len(rs), "runs_passed": sum(1 for r in rs if r.get("pass")),
                "after_undo_equals_only_b": sum(1 for r in rs if r.get("after_undo_equals_only_b")),
                "redo_by_restore_ok": sum(1 for r in rs if (r.get("redo_by_restore") or {}).get("ok")),
                "undone_ops": sum((r.get("undo") or {}).get("undone_ops") or 0 for r in rs),
                "conflicts_reported": sum((r.get("undo") or {}).get("conflicts") or 0 for r in rs),
                "files_touched_by_both": sum(s.get("also_modified_by_b_after_a") or 0 for s in sh),
                "b_work_lost": sum(s.get("b_work_lost") or 0 for s in sh),
                "files_with_leftover_but_unreported": sum(s.get("not_reported") or 0 for s in sh),
                "undo_secs_median": med([(r.get("undo") or {}).get("secs") for r in rs]),
            }
        out["undotest"] = {"disjoint": agg([r for r in ut if not r.get("overlap")]), "overlap": agg([r for r in ut if r.get("overlap")])}
    fs = [r for r in rows if r.get("test") == "fsck-after-correctness"]
    if fs:
        out["fsck_after"] = {"online_ok": fs[-1].get("online_rc") == 0, "offline_ok": fs[-1].get("offline_rc") == 0,
                             "summary": (fs[-1].get("online_out") or "").strip().splitlines()[0] if fs[-1].get("online_out") else None}
    ex = [r for r in rows if r.get("test") == "_daemon_unexpected_exits"]
    out["daemon_unexpected_exits"] = ex[-1].get("count") if ex else None
    return out


def coretest(raw):
    rows = load(raw, "coretest")
    ct = [r for r in rows if r.get("test") == "coretest"]
    if not ct:
        return None
    g = lambda r, a, b: ((r.get(a) or {}).get(b) or 0)  # noqa
    sub = lambda r, a, b, c: (((r.get(a) or {}).get(b) or {}).get(c) or 0)  # noqa
    return {
        "_version": version_of(rows),
        "_doc": "内核库层面的独立测试战役（不经过 FUSE；评测工具直接链接 rewind-core，用自己的伪随机操作序列和参考实现）："
                "差分 + 历史视图 + restore + 重新打开；任意写入点掉电后恢复；按操作者撤销；检查点与回收。",
        "seeds": len(ct), "seeds_passed": sum(1 for r in ct if r.get("pass")),
        "diff_operations": sum(g(r, "diff", "ops") for r in ct), "diff_result_mismatches": sum(g(r, "diff", "result_mismatches") for r in ct),
        "history_checkpoints_verified": sum(sub(r, "diff", "history", "ok") for r in ct), "history_checkpoints_failed": sum(sub(r, "diff", "history", "failed") for r in ct),
        "restores_ok": sum(sub(r, "diff", "restore", "ok") for r in ct), "restores_failed": sum(sub(r, "diff", "restore", "failed") for r in ct),
        "reopens_ok": sum(sub(r, "diff", "reopen", "ok") for r in ct), "checkpoints_ok": sum(sub(r, "diff", "checkpoint", "ok") for r in ct),
        "gc_runs_ok": sum(sub(r, "diff", "gc", "ok") for r in ct), "gc_failed": sum(sub(r, "diff", "gc", "failed") for r in ct),
        "power_loss_points": sum(g(r, "crash", "crash_points") for r in ct), "power_loss_ok": sum(g(r, "crash", "ok") for r in ct),
        "power_loss_lost_acknowledged": sum(g(r, "crash", "lost_acknowledged") for r in ct),
        "power_loss_not_a_prefix": sum(g(r, "crash", "not_a_consistent_prefix") for r in ct),
        "power_loss_cannot_reopen": sum(g(r, "crash", "cannot_reopen") for r in ct),
        "undo_rounds": sum(g(r, "undo", "rounds") for r in ct), "undo_rounds_ok": sum(g(r, "undo", "ok") for r in ct),
    }


# ───────────────────────────── 崩溃一致性 ─────────────────────────────

def crash(raw):
    rows = load(raw, "crash")
    cr = [r for r in rows if r.get("test") == "crash"]
    if not cr:
        return None
    def agg(rs):
        ver = [(r.get("verify") or {}) for r in rs]
        chk = [(v.get("check") or {}) for v in ver]
        classes = defaultdict(int)
        for c in chk:
            for k, n in (c.get("classes") or {}).items():
                classes[k] += n
        return {
            "rounds": len(rs), "rounds_checked": sum(1 for r in rs if r.get("verify")), "rounds_ok": sum(1 for v in ver if v.get("ok")),
            # 负载自己的统计：做了多少次写入 / 删除，其中多少次的 fsync 成功返回并记入了确认日志
            "load_operations": sum((r.get("load") or {}).get("ops") or 0 for r in rs),
            "load_acknowledged": sum((r.get("load") or {}).get("acknowledged") or 0 for r in rs),
            # 评测工具自身的健全性：文件系统没了之后负载应当自己停下（不该被脚本超时杀掉），挂载点底下的目录应当一直是空的
            "loads_killed_by_harness": sum(1 for r in rs if "load" in r and ((r.get("load") or {}).get("ops") is None or r.get("load_timed_out"))),
            "rounds_with_files_under_mountpoint": sum(1 for r in rs if r.get("mountpoint_leftover")),
            "acknowledged_files_checked": sum(c.get("acknowledged_files") or 0 for c in chk),
            "violations": sum(c.get("violations") or 0 for c in chk),
            "file_states": dict(sorted(classes.items())),
            "fsck_offline_ok": sum(1 for r in rs if (r.get("fsck_offline") or {}).get("rc") == 0),
            "history_at_head_equals_live": sum(1 for v in ver if v.get("history_at_head_equals_live")),
            "past_views_checked": sum(v.get("past_views_checked") or 0 for v in ver), "past_view_read_errors": sum(v.get("past_view_read_errors") or 0 for v in ver),
            "mount_after_crash_ms": stat([(r.get("mount_secs") or 0) * 1000 for r in rs]),
        }
    by = defaultdict(list)
    for r in cr:
        by[r.get("mode") + ("+gc" if r.get("with_gc") else "")].append(r)
    return {
        "_version": version_of(rows),
        "_doc": {
            "what": "挂载之后的崩溃测试：负载进程不断写文件并在每次 fsync 成功后记一笔“已确认”，中途对守护进程 kill -9（或模拟整机掉电：把数据目录回退到最后一次 fsync 时的样子），"
                    "重新挂载后检查每个已确认的文件。",
            "file_states": "durable = 内容就是最后一次确认的版本；newer = 比确认的更新（确认之后又写成功了一次）；absent_ok = 文件从未被确认过，不存在是允许的；"
                           "partial 等其它类别见 crash.jsonl。violations = 违反“已确认的数据不丢、不出现从未写过的内容”的文件数（应为 0）。",
            "load": "load_operations / load_acknowledged = 负载进程自己统计的操作数与已确认（fsync 成功）的次数；loads_killed_by_harness = 文件系统消失后负载没有自己停下、"
                    "被脚本超时杀掉的回合数（应为 0）；rounds_with_files_under_mountpoint = 挂载前发现挂载点底下的目录里有文件的回合数（应为 0）。",
        },
        "total": agg(cr), "by_mode": {k: agg(v) for k, v in sorted(by.items())},
    }


# ───────────────────────────── 真实工具负载 ─────────────────────────────

def realworld(raw):
    rows = load(raw, "realworld")
    rw = [r for r in rows if r.get("test") == "realworld"]
    if not rw:
        return None
    by = defaultdict(list)
    for r in rw:
        by[(r["workload"], r["target"])].append(r)
    wl = {}
    for (w, target), rs in sorted(by.items()):
        steps = sorted({k for r in rs for k in r if k.endswith("_secs") and k not in ("total_secs", "daemon_cpu_secs")})
        checks = sorted({k for r in rs for k, v in r.items() if isinstance(v, bool) and (k.startswith("verify") or k.endswith("_ok") or k.endswith("_clean") or k.endswith("_integrity"))})
        wl.setdefault(w, {})[target] = {
            "kind": rs[0]["kind"], "n": len(rs), "errors": sum(1 for r in rs if r.get("error")),
            "total_secs": stat([r.get("total_secs") for r in rs]),
            "steps_secs": {k[:-5]: med([r.get(k) for r in rs]) for k in steps},
            "checks": {k: all(r.get(k) for r in rs) for k in checks},
            "daemon_cpu_secs": med([r.get("daemon_cpu_secs") for r in rs]),
            "daemon_rss_mb": med([((r.get("daemon_mem") or {}).get("rss_kb") or 0) / 1024 or None for r in rs]),
        }
    ratios = {}
    for w, ts in wl.items():
        nat = next((v for v in ts.values() if v["kind"] == "native"), None)
        pas = next((v for v in ts.values() if v["kind"] == "passthru"), None)
        rew = next((v for v in ts.values() if v["kind"] == "rewind"), None)
        if nat and rew:
            n, r = nat["total_secs"]["median"], rew["total_secs"]["median"]
            p = pas and pas["total_secs"]["median"]
            ratios[w] = {"native_secs": n, "passthru_secs": p, "rewind_secs": r, "rewind_over_native": r4(r / n), "passthru_over_native": p and r4(p / n),
                         "rewind_over_passthru": p and r4(r / p)}
    cc = [r for r in rows if r.get("test") == "realworld-crosscheck"]
    # 守护进程的常驻内存：同一个守护进程按顺序跑完全部负载，历史一直留着，所以 RewindFS 的数一路增长
    mem = {}
    for kind in ("passthru", "rewind"):
        rs = sorted([r for r in rw if r.get("kind") == kind and (r.get("daemon_mem") or {}).get("rss_kb")], key=lambda r: r.get("ts") or 0)
        if rs:
            v = [r["daemon_mem"]["rss_kb"] / 1024 for r in rs]
            mem[kind] = {"runs": len(v), "first_mb": r4(v[0]), "last_mb": r4(v[-1]), "min_mb": r4(min(v)), "max_mb": r4(max(v))}
    rs = [r["rewind_delta"] for r in rw if r.get("kind") == "rewind" and r.get("rewind_delta")]
    if rs and "rewind" in mem:
        mem["rewind"]["history"] = {"operations": sum(d.get("head_seq") or 0 for d in rs), "versions": sum(d.get("versions_total") or 0 for d in rs),
                                    "logical_bytes": sum(d.get("logical_history_bytes") or 0 for d in rs), "journal_bytes": sum(d.get("journal_bytes") or 0 for d in rs)}
    if mem:
        mem["_doc"] = ("这一轮里守护进程的常驻内存（每次负载结束时读 /proc/<pid>/status 的 VmRSS，单位 MiB）。每类对象只有一个守护进程，按顺序跑完全部负载、各 n 次，"
                       "RewindFS 的历史一直留着，所以它的数随着运行一路增长：first / last 是按执行顺序的第一次与最后一次。"
                       "history 是各次负载本身累计产生的操作数、版本数、逻辑字节数与日志字节数（每次负载前后清理目录的删除不算在内）。"
                       "其中包含块缓存（默认上限 512 MiB）。")
    return {
        "_version": version_of(rows),
        "_doc": "真实工具在三类对象上各跑 n 次（墙上时间，取中位数），同时是兼容性测试：untar = 解包 Linux 6.6.1 源码树（约 8 万个文件）并与参考解包逐项比较、再打包读遍、find、rm -rf；"
                "git = 建库、两次提交、来回 checkout、repack、fsck；cargo = 编译一个 48 个模块的 Rust 工程并运行；sqlite = 两种日志模式下的批量插入 / 更新 / 删除与完整性检查；cp = cp -a、grep、rm -rf。"
                "checks 里的每一项都必须为 true；crosscheck = git 提交哈希、程序输出、sqlite 查询结果在三类对象上是否完全相同。",
        "workloads": wl, "ratios": ratios, **({"daemon_memory": mem} if mem else {}),
        "all_checks_pass": all(all(t["checks"].values()) and t["errors"] == 0 for ts in wl.values() for t in ts.values()),
        "crosscheck_consistent": cc[-1].get("consistent") if cc else None,
    }


# ───────────────────────────── 空间 ─────────────────────────────

def space(raw):
    off = [r for r in load(raw, "space-offline") if r.get("test") == "chunks"]
    live = [r for r in load(raw, "space") if r.get("test") == "live"]
    if not off and not live:
        return None
    out = {"_version": version_of(load(raw, "space")) or version_of(load(raw, "space-offline")), "_doc": {
        "offline": "离线分析：用内核自己的分块器对同一批语料的若干个版本各算一遍。methods：fastcdc = RewindFS 实际使用的方案（4 MiB 定长区 + 区内 FastCDC 4K/16K/64K）；"
                   "fastcdc-noregion = 不分区的 FastCDC；fixed4k/16k/64k = 定长分块；wholefile = 只做文件级去重。"
                   "logical = 所有版本的字节数之和；unique = 去重后；stored = 再经 LZ4 压缩并加上每块 46 字节的记录头。",
        "live": "挂载之后的实测：把同一批语料的各个版本依次写进挂载点（目录树用 cp -a 整棵覆盖，大文件用 cp 覆盖同一个文件），每写完一个版本读一次守护进程的统计；"
                "final 是写完最后一个版本时的值，growth 是逐版本的变化。store_bytes = 数据目录实际占用（含日志与索引）。",
        "ratios": "dedup = logical / unique；compression = unique / stored；overall = logical / stored",
    }}
    if off:
        out["offline"] = {}
        for r in off:
            ms = {}
            for m in r.get("methods") or []:
                ms[m["method"]] = {k: m.get(k) for k in ("logical_bytes", "unique_bytes", "stored_bytes", "chunks", "unique_chunks", "dedup_ratio", "compression_ratio", "overall_ratio", "avg_unique_chunk_bytes") if k in m}
            out["offline"][r["corpus"]] = {"description": r.get("description"), "versions": len(r.get("versions") or []), "methods": ms}
    if live:
        out["live"] = {}
        by = defaultdict(list)
        for r in live:
            by[r["corpus"]].append(r)
        for c, rs in by.items():
            rs.sort(key=lambda r: r["version_index"])
            last = rs[-1]
            keys = ("logical_history_bytes", "unique_bytes", "stored_bytes", "dedup_ratio", "compression_ratio", "overall_ratio", "versions_total", "files_live", "chunks", "journal_bytes")
            out["live"][c] = {
                "versions": len(rs),
                "final": dict({k: last.get(k) for k in keys}, source_bytes=last.get("source_bytes_so_far"), store_bytes=last.get("store_apparent_bytes"),
                              daemon_rss_mb=r4(((last.get("daemon_mem") or {}).get("rss_kb") or 0) / 1024) or None,
                              store_over_source=r4(last["store_apparent_bytes"] / last["source_bytes_so_far"]) if last.get("source_bytes_so_far") else None,
                              write_secs_total=r4(sum(r["secs"] for r in rs))),
                "growth": [{"version": r["version"], "logical_history_bytes": r.get("logical_history_bytes"), "unique_bytes": r.get("unique_bytes"),
                            "stored_bytes": r.get("stored_bytes"), "store_bytes": r.get("store_apparent_bytes"), "secs": r4(r["secs"])} for r in rs],
            }
            # 与离线分析的 fastcdc 一行对照
            o = (out.get("offline") or {}).get(c, {}).get("methods", {}).get("fastcdc")
            if o and last.get("unique_bytes"):
                out["live"][c]["vs_offline_fastcdc"] = {"offline_unique_bytes": o.get("unique_bytes"), "live_unique_bytes": last["unique_bytes"],
                                                        "live_over_offline": r4(last["unique_bytes"] / o["unique_bytes"]) if o.get("unique_bytes") else None}
    return out


# ───────────────────────────── 时间旅行与资源 ─────────────────────────────

def timetravel(raw):
    rows = load(raw, "timetravel")
    tt = [r for r in rows if r.get("test") not in (None, "_meta", "_daemon_unexpected_exits")]
    if not tt:
        return None
    by = defaultdict(lambda: defaultdict(list))
    for r in tt:
        by[r["files"]][r["test"]].append(r)
    sizes = {}
    for n, tests in sorted(by.items()):
        d = {}
        b = (tests.get("build") or [None])[0]
        if b:
            d["build"] = {"secs": r4(b["secs"]), "files_per_sec": r4(b["files_per_sec"]), "daemon_rss_mb": r4((b["daemon_mem"].get("rss_kb") or 0) / 1024),
                          "store_bytes": b["store"]["apparent"], "journal_bytes": b["stats"].get("journal_bytes"), "versions": b["stats"].get("versions_total")}
        if tests.get("tag"):
            d["tag_ms"] = stat([x for r in tests["tag"] for x in r["ms"]])
        if tests.get("history-walk"):
            h = tests["history-walk"][0]
            d["walk"] = {"live_first_secs": r4(h["live_secs"][0]), "live_second_secs": r4(h["live_secs"][1]), "history_first_secs": r4(h["history_secs"][0]),
                         "history_second_secs": r4(h["history_secs"][1]), "counts_equal": h["live_count"] == h["history_count"], "files": h["live_count"]}
        if tests.get("restore-all"):
            rs = tests["restore-all"]
            d["restore_all"] = {"ms": stat([r["secs"] * 1000 for r in rs]), "files_per_sec": med([r["files_per_sec"] for r in rs]),
                                "restored_files": rs[0]["restored_files"], "new_data_bytes": max(r["new_unique_bytes"] for r in rs),
                                "journal_bytes_added": med([r["journal_bytes_added"] for r in rs]), "all_equal_to_base": all(r["equal_to_base"] for r in rs),
                                "rm_rf_secs": med([r["rm_secs"] for r in rs])}
        if tests.get("undo"):
            rs = tests["undo"]
            d["undo"] = {"ms": stat([r["secs"] * 1000 for r in rs]), "modified_files": rs[0]["modified_files"], "files_per_sec": med([r["files_per_sec"] for r in rs]),
                         "conflicts": max(r["conflicts"] for r in rs), "all_equal_to_base": all(r["equal_to_base"] for r in rs)}
        if tests.get("diff"):
            rs = tests["diff"]
            d["diff"] = {"ms": stat([r["secs"] * 1000 for r in rs]), "changes": rs[0]["changes"]}
        if tests.get("restore-one"):
            d["restore_one_ms"] = stat([r["secs"] * 1000 for r in tests["restore-one"]])
        if tests.get("after-rounds"):
            a = tests["after-rounds"][0]
            d["after_rounds"] = {"daemon_rss_mb": r4((a["daemon_mem"].get("rss_kb") or 0) / 1024), "versions": a["stats"].get("versions_total"),
                                 "journal_bytes": a["stats"].get("journal_bytes"), "store_bytes": a["store"]["apparent"]}
        if tests.get("remount"):
            m = tests["remount"][0]
            d["remount"] = {"umount_secs": r4(m["umount_secs"]), "mount_after_clean_umount_secs": r4(m["mount_after_clean_umount_secs"]),
                            "mount_after_kill9_secs": r4(m["mount_after_kill9_secs"]), "journal_bytes_replayed": m["journal_bytes_replayed"],
                            "intact": bool(m["tree_intact_after_clean"] and m["tree_intact_after_kill9"])}
        sizes[str(n)] = d
    return {
        "_version": version_of(rows),
        "_doc": {
            "what": "每个规模 N：全新的 rewind-tmpfs 挂载点上建 N 个 4 KiB 的文本文件（每 1000 个一个目录），然后逐项计时。API 调用的耗时含一次命令行客户端进程的启动（约 3 ms）。",
            "tag_ms": "打一个标签（“快照”）的耗时：只是给当前 seq 起个名字，应当与 N 无关",
            "restore_all": "rm -rf 整棵树之后 restore 回标签那一刻；new_data_bytes = 恢复过程新写入的数据块字节数（恢复只引用已有的块，应为 0）",
            "undo": "一个独立的进程把其中 10% 的文件整体覆写，然后 undo --actor 撤销它",
            "walk": "遍历（find -type f | wc -l）当前目录树与历史视图各两遍：first 是内核缓存冷的，second 是热的",
            "remount": "正常卸载会写检查点，下次挂载直接读检查点；kill -9 之后的挂载要先读检查点再重放日志",
        },
        "sizes": sizes,
    }


def resources(raw, tt):
    """守护进程的内存与元数据开销（由时间旅行测试的记录推出），以及 Guardian 在提交路径上的代价。"""
    if not tt:
        return None
    rows = []
    for n, d in tt["sizes"].items():
        b, a = d.get("build"), d.get("after_rounds")
        if not b:
            continue
        rows.append({"files": int(n), "daemon_rss_mb_after_build": b["daemon_rss_mb"], "journal_bytes_after_build": b["journal_bytes"],
                     "journal_bytes_per_file": r4(b["journal_bytes"] / int(n)) if b.get("journal_bytes") else None,
                     "daemon_rss_mb_after_rounds": a and a["daemon_rss_mb"], "versions_after_rounds": a and a["versions"]})
    rows.sort(key=lambda r: r["files"])
    per_file = None
    if len(rows) >= 2:
        lo, hi = rows[0], rows[-1]
        per_file = r4((hi["daemon_rss_mb_after_build"] - lo["daemon_rss_mb_after_build"]) * 1024 * 1024 / (hi["files"] - lo["files"]))
    return {"_doc": "元数据全部常驻内存：rss_bytes_per_file 是按最小与最大两个规模之差估算的“每多一个文件（含它的版本、目录项、块缓存里的内容）多占多少内存”。"
                    "块缓存默认上限 512 MiB（--cache-mb），所以这是上界而非纯元数据开销。",
            "by_files": rows, "rss_bytes_per_file": per_file}


# ───────────────────────────── Guardian ─────────────────────────────

def guardian(raw):
    rows = load(raw, "guardian")
    det = [r for r in rows if r.get("test") == "detect"]
    ben = [r for r in rows if r.get("test") == "benign"]
    cost = [r for r in rows if r.get("test") == "cost"]
    if not det and not ben and not cost:
        return None
    out = {"_version": version_of(rows), "_doc": {
        "detect": "合成的批量覆写负载（把测试目录里的测试文件覆写成随机字节）以若干种形态运行，每次试验用全新的挂载。"
                  "files_overwritten_before_denial = 第一次写入被拒绝（EROFS）之前已经被覆写的文件数；ms_to_denial = 从第一次覆写到第一次被拒绝的时间；"
                  "alert_scope = 第一条告警落在哪一层（job = 负载自己的作业，enclosing-job = 启动这些进程的外层作业，login-session = 登录会话）；各次试验不一致时是一个列表，"
                  "alert_scope_counts 给出每一层各有几次；alerts_max = 一次试验里最多出现几条告警，trials_with_several_alerts = 出现不止一条告警的试验数；"
                  "files_lost_after_recovery = 把所有告警逐条回滚（告警时）或 restore（未告警时）之后与参考副本仍不一致的文件数，应为 0。",
        "benign": "良性负载在 Guardian 开启（freeze）的挂载点上运行。false_alarm = 出现了“批量高熵改写”告警；mass_delete_hints = 只提示、不冻结的“批量删除”提示数。",
        "cost": "同一组写入负载在 Guardian 关闭与开启时的吞吐（中位数）及其比值",
    }}
    if det:
        forms = []
        order = []
        by = defaultdict(list)
        for r in det:
            if r["form"] not in by:
                order.append(r["form"])
            by[r["form"]].append(r)
        for f in order:
            rs = by[f]
            scopes = sorted({r.get("alert_scope") for r in rs if r.get("alert_scope")})
            counts = defaultdict(int)
            for r in rs:
                if r.get("alert_scope"):
                    counts[r["alert_scope"]] += 1
            forms.append({
                "form": f, "what": rs[0].get("what"), "launch": rs[0].get("launch"), "trials": len(rs), "detected": sum(1 for r in rs if r["detected"]),
                "files_available": rs[0]["files"],
                "files_overwritten": stat([r["files_overwritten"] for r in rs]),
                "files_overwritten_before_denial": stat([r.get("files_overwritten_before_first_denial") for r in rs]),
                "ms_to_denial": stat([r.get("ms_first_write_to_first_denial") for r in rs]),
                "alert_scope": scopes[0] if len(scopes) == 1 else scopes, "alert_scope_counts": dict(counts),
                "alerts_max": max((r.get("alerts") or 0) for r in rs), "trials_with_several_alerts": sum(1 for r in rs if (r.get("alerts") or 0) > 1),
                "recovery_errors": sum(len(r.get("recovery_errors") or []) for r in rs),
                "recovery": sorted({r["recovery"] for r in rs}), "recovery_ms": stat([r["recovery_secs"] * 1000 for r in rs]),
                "files_lost_after_recovery": max(r["files_lost_after_recovery"] for r in rs),
            })
        out["detect"] = {
            "forms": forms, "forms_total": len(forms),
            "forms_always_detected": sum(1 for f in forms if f["detected"] == f["trials"]),
            "forms_never_detected": [f["form"] for f in forms if f["detected"] == 0],
            "trials_total": len(det), "trials_detected": sum(1 for r in det if r["detected"]),
            "max_files_lost_after_recovery": max(r["files_lost_after_recovery"] for r in det),
            "max_files_overwritten_before_denial_when_detected": max((r.get("files_overwritten_before_first_denial") or 0) for r in det if r["detected"]) if any(r["detected"] for r in det) else None,
        }
    mu = [r for r in rows if r.get("test") == "multi-alert"]
    if mu:
        out["multi_alert"] = {
            "_doc": "专项检查：两个互不相干的进程先后各改写一批文件，各自触发一条告警；把每条告警各回滚一次之后与参考副本比较。"
                    "differing_after_each_rollback = 每回滚一条之后还不一致的文件数（最后一个应为 0）。",
            "trials": len(mu), "alerts": stat([r["alerts"] for r in mu]), "files_overwritten": stat([r["files_overwritten"] for r in mu]),
            "differing_before_recovery": stat([r["entries_differing_before_recovery"] for r in mu]),
            "differing_after_each_rollback": [r.get("entries_differing_after_each_rollback") for r in mu],
            "alert_scopes": sorted({x for r in mu for x in (r.get("alert_scopes") or [])}),
            "recovery_errors": sum(len(r.get("recovery_errors") or []) for r in mu),
            "max_files_lost_after_recovery": max(r["files_lost_after_recovery"] for r in mu),
        }
    wk = [r for r in rows if r.get("test") == "weak-signature"]
    if wk:
        w = wk[-1]
        out["weak_signature"] = {
            "_doc": "专项检查：把 files 个文本文件逐个整体覆写成随机字节（Guardian 只告警、不冻结），统计没有被标记为可疑的改写。"
                    "predicted_from_first_two_bytes = 按“开头两个字节像 zlib 头或 MP3 帧同步”预测的个数；unflagged_equals_predicted = 实际没被标记的与预测的是否是同一批文件。",
            "files": w["files"], "writes_logged": w["writes_logged"], "unflagged": w["unflagged"], "unflagged_kinds": w["unflagged_kinds"],
            "predicted_from_first_two_bytes": w["predicted_from_first_two_bytes"], "unflagged_equals_predicted": w["unflagged_equals_predicted"],
            "unflagged_fraction": r4(w["unflagged"] / w["files"]) if w["files"] else None, "theoretical_probability": r4(w["theoretical_probability"]),
            "samples": w.get("unflagged_samples"),
        }
    if ben:
        out["benign"] = {
            "workloads": [{"workload": r["workload"], "what": r.get("what"), "ops": r.get("ops"), "secs": r4(r.get("total_secs")), "false_alarm": r["false_alarm"],
                           "mass_delete_hints": r.get("mass_delete_hints"), "frozen": r.get("frozen"), "error": r.get("error"),
                           "alert_reasons": r.get("alert_reasons"), "alert_files": r.get("alert_files")} for r in ben],
            "total": len(ben), "false_alarms": [r["workload"] for r in ben if r["false_alarm"]],
            "operations_total": sum(r.get("ops") or 0 for r in ben),
        }
    if cost:
        m = lambda mode, f: med([f(r) for r in cost if r["guard"] == mode])  # noqa
        d = {}
        d["seqwrite_mib_per_sec"] = {"off": m("off", lambda r: r.get("seqwrite_mib_per_sec")), "freeze": m("freeze", lambda r: r.get("seqwrite_mib_per_sec"))}
        phases = sorted({k for r in cost for k in (r.get("meta_ops_per_sec") or {})})
        for p in phases:
            d[f"meta_{p}_ops_per_sec"] = {"off": m("off", lambda r: (r.get("meta_ops_per_sec") or {}).get(p)), "freeze": m("freeze", lambda r: (r.get("meta_ops_per_sec") or {}).get(p))}
        for v in d.values():
            if v["off"] and v["freeze"]:
                v["freeze_over_off"] = r4(v["freeze"] / v["off"])
        d["n"] = len([r for r in cost if r["guard"] == "off"])
        out["cost"] = d
    return out


# ───────────────────────────── 线程数与调频 ─────────────────────────────

THREAD_OPS = ("seqwrite_1", "seqwrite_par", "seqread_1", "randread_1", "seqread_par", "randread_par", "randwrite_1")


def threads(raw):
    rows = load(raw, "threads")
    th = [r for r in rows if r.get("test") == "threads"]
    if not th:
        return None
    meta = next((r for r in rows if r.get("test") == "_meta"), {})
    order = [c["config"] for c in meta.get("configs") or []] or sorted({r["config"] for r in th})
    cfg = {c["config"]: c for c in meta.get("configs") or []}
    by = defaultdict(list)
    for r in th:
        by[(r["kind"], r["config"], f"{r['op']}_{'1' if r['streams'] == 1 else 'par'}")].append(r)
    kinds = {}
    for kind in ("passthru", "rewind"):
        per = {}
        for c in order:
            d = {}
            for k in THREAD_OPS:
                rs = by.get((kind, c, k))
                if not rs:
                    continue
                rand = k.startswith("rand")
                e = {"value": stat([r["iops"] if rand else r["mib_per_sec"] for r in rs]), "unit": "IOPS" if rand else "MiB/s",
                     "freq_mhz": med([(r.get("freq") or {}).get("mean_mhz") for r in rs]),
                     "cores_seen": med([(r.get("freq") or {}).get("cores_seen") for r in rs]),
                     "daemon_cpu_secs": med([r.get("daemon_cpu_secs") for r in rs])}
                if rand:
                    e["p50_us"] = med([(r.get("lat") or {}).get("p50_us") for r in rs])
                h = [((r.get("handler") or {}).get("read") or r.get("handler_read") or {}).get("mean_us") for r in rs]
                if k != "randwrite_1" and any(h):
                    e["handler_read_mean_us"] = med(h)
                hf = [((r.get("handler") or {}).get("fsync") or {}).get("mean_us") for r in rs]
                if k == "randwrite_1" and any(hf):
                    e["handler_fsync_mean_us"] = med(hf)
                d[k] = e
            if d:
                c_ = cfg.get(c) or {}
                per[c] = dict(d, workers=c_.get("workers"), pinned_cpus=c_.get("pinned_cpus"), boost=c_.get("boost"))
        if per:
            kinds[kind] = per

    def val(kind, c, k, field="value"):
        e = ((kinds.get(kind) or {}).get(c) or {}).get(k) or {}
        v = e.get(field)
        return v.get("median") if isinstance(v, dict) else v

    findings = {}
    pinned = next((c for c in order if "@" in c), None)
    for kind, per in kinds.items():
        if "b8" not in per or "p8" not in per:
            continue
        f = {"default_config": "b8", "plain_config": "p8", "hint": {}}
        # 默认线程数（8）下，调度提示开 ÷ 关
        for k in THREAD_OPS:
            on, off = val(kind, "b8", k), val(kind, "p8", k)
            if on and off:
                f["hint"][k] = {"off": off, "on": on, "ratio": r4(on / off)}
        f["freq_mhz_single_read"] = {"off": val(kind, "p8", "seqread_1", "freq_mhz"), "on": val(kind, "b8", "seqread_1", "freq_mhz")}
        if kind == "rewind":
            f["handler_read_mean_us_single_read"] = {"off": val(kind, "p8", "seqread_1", "handler_read_mean_us"), "on": val(kind, "b8", "seqread_1", "handler_read_mean_us")}
            f["handler_fsync_mean_us"] = {"off": val(kind, "p8", "randwrite_1", "handler_fsync_mean_us"), "on": val(kind, "b8", "randwrite_1", "handler_fsync_mean_us")}
        # 提示关的时候，线程数本身的影响（M2.4 及以前的行为）
        plain = [c for c in per if c.startswith("p") and "@" not in c]
        if plain:
            best = max(plain, key=lambda c: val(kind, c, "seqread_1") or 0)
            f["plain_best_single_stream"] = {"config": best, "workers": per[best]["workers"], "seqread_1": val(kind, best, "seqread_1"),
                                             "randread_par": val(kind, best, "randread_par"), "freq_mhz_single_read": val(kind, best, "seqread_1", "freq_mhz")}
        # 提示开的时候，线程数还有没有影响（没有解决的部分）
        boosted = [c for c in per if c.startswith("b")]
        if boosted:
            best = max(boosted, key=lambda c: val(kind, c, "seqread_1") or 0)
            f["boosted_best_single_stream"] = {"config": best, "workers": per[best]["workers"], "seqread_1": val(kind, best, "seqread_1"),
                                               "randread_par": val(kind, best, "randread_par"), "freq_mhz_single_read": val(kind, best, "seqread_1", "freq_mhz")}
        if pinned and pinned in per:
            f["pinned_control"] = {"config": pinned, "cpus": len(per[pinned].get("pinned_cpus") or []), "seqread_1": val(kind, pinned, "seqread_1"),
                                   "randread_1": val(kind, pinned, "randread_1"), "randwrite_1": val(kind, pinned, "randwrite_1"),
                                   "freq_mhz_single_read": val(kind, pinned, "seqread_1", "freq_mhz"),
                                   "handler_read_mean_us_single_read": val(kind, pinned, "seqread_1", "handler_read_mean_us")}
        findings[kind] = f
    errors = [r for r in rows if r.get("test") == "threads-error"]
    return {
        "_version": version_of(rows),
        "_doc": {
            "what": "FUSE 事件循环线程数 × 调度提示（守护进程对自己的线程设置 uclamp.min）对单路与并发负载的影响；内存组，其余挂载参数与性能评测相同。"
                    "config：bN = N 个线程、提示开（M2.5 起的默认行为）；pN = N 个线程、提示关（M2.4 及以前的行为）；pN@Kcpu = 提示关，守护进程用 taskset 绑在 K 个核上（对照）。"
                    "seqread / randread 都是“重新挂载后首次访问”的口径；_1 = 单路，_par = 8 路并发（每路各自的文件）；randwrite_1 = 单路 4 KiB 随机写、每次写都 fdatasync。",
            "freq_mhz": "测量期间每 5 ms 采样一次：守护进程里处于运行态的线程所在核心的 scaling_cur_freq 的平均值（各次重复取中位数）",
            "handler_read_mean_us": "RewindFS 守护进程内部 read 处理函数的平均耗时（每个 FUSE READ 请求；同样的工作量，耗时随核心频率变化）",
            "findings": "hint = 默认的 8 个线程下，提示开（on）与关（off）的对比，ratio = on ÷ off；plain_best_single_stream / boosted_best_single_stream = "
                        "提示关 / 开时单路冷读最快的线程数；pinned_control = 绑核对照",
        },
        "cpufreq": meta.get("cpufreq"), "order": [c for c in order if any(c in per for per in kinds.values())],
        "passthru": kinds.get("passthru"), "rewind": kinds.get("rewind"), "findings": findings, "errors": len(errors),
    }


# ───────────────────────────── 评测工具自检 ─────────────────────────────

def selfcheck(raw):
    rows = load(raw, "selfcheck")
    dp = [r for r in rows if r.get("test") == "difftest-passthru"]
    di = [r for r in rows if r.get("test") == "difftest-defect-injection"]
    if not dp and not di:
        return None
    return {
        "_version": version_of(rows),
        "_doc": "评测工具自己的检查。passthru = 差分测试器对着“什么都不做的透传文件系统”跑：它与 tmpfs 应当零差异，有差异就是测试器自己的问题；"
                "defect_injection = 故意让被测对象带一个已知的缺陷（不让内核检查权限位），测试器必须把它找出来。",
        "passthru_runs": len(dp), "passthru_runs_passed": sum(1 for r in dp if r.get("pass")),
        "passthru_operations": sum(r.get("ops_executed") or 0 for r in dp),
        "defect_injection_runs": len(di), "defect_injection_detected": sum(1 for r in di if r.get("detected")),
        "defect_injection_ops_until_detected": stat([r.get("ops_until_detected") for r in di]),
        "defects_injected": sorted({r.get("defect") for r in di if r.get("defect")}),
    }


# ───────────────────────────── 微基准 ─────────────────────────────

def micro(raw):
    path = os.path.join(raw, "micro.json")
    if not os.path.exists(path) or os.path.getsize(path) == 0:
        return None
    with open(path, encoding="utf-8") as f:
        d = json.load(f)
    return {"_doc": "内核库的单线程微基准（不经过 FUSE）：写入流水线各阶段的吞吐。原始输出见 raw/micro.json。",
            "core_version": d.get("core_version"), "size": d.get("size"), "reps": d.get("reps"), "rows": d.get("rows")}


# ───────────────────────────── 修复前后对照 ─────────────────────────────

def fixes(results, s):
    """修复前后对照：同一个复现脚本或同一项测试，分别跑在修复之前的那个版本与当前版本上。

    before 取自存档的原始记录（results/defects/），after 取自本次汇总的各节（#1 的 after 也在 results/defects/ 里，
    用同一个复现脚本在当前版本上重测）。s 是已经装好各节的 summary。
    """
    dd = os.path.join(results, "defects")

    def short(v):
        return v.split()[0] if v else None

    items = []
    stale = load(dd, "restore-stale-read")
    b = next((e for e in stale if e.get("which") == "before"), None)
    a = next((e for e in reversed(stale) if e.get("which") == "after"), None)       # 重测过就取最后一次
    if a and b:
        # 最早的两条记录没有记下版本，只有二进制的校验和：3322… 是从 M2.1 的源码包重新构建的，417b… 是 M2.4 的发布二进制
        known = {"3322470791349a38ab840ac8954e33afd0e543ffb59268a15fcae842ad5c46aa": "M2.1", "417b024e056108d78bba4e76bdd154642d2c83f58abd40715236e5d1bde83f7b": "M2.4"}

        def pick(e):
            r = e["result"]
            return {"version": short(e.get("version")) or known.get(e.get("binary_sha256")), "binary_sha256": e.get("binary_sha256"), "reads": r["reads"], "stale_reads": r["stale_content"],
                    "rounds": r["iterations"], "rounds_with_stale_reads": r["rounds_with_any_problem"]}
        items.append({"id": "1", "fixed_in": "M2.2", "what": "restore 一返回就把刚恢复的文件全部读一遍", "script": "bench/harness/repro/restore_stale_read.py",
                      "before": pick(b), "after": pick(a)})

    uo_rows = load(dd, "undo-overlap-m2.1")
    uo = [e for e in uo_rows if e.get("test") == "undotest" and e.get("overlap")]
    cor = s.get("correctness") or {}
    cur = (cor.get("undotest") or {}).get("overlap")
    if uo and cur:
        def sm(k):
            return sum((e.get("shared") or {}).get(k) or 0 for e in uo)
        items.append({"id": "2", "fixed_in": "M2.3", "what": "两个进程交错修改同一批文件，撤销其中一个", "script": "bench/harness/correctness.py（重叠模式）",
                      "before": {"version": short(version_of(uo_rows)), "seeds": len(uo), "files_with_leftover": sm("residue_of_a_remaining"),
                                 "files_with_leftover_but_unreported": sm("not_reported")},
                      "after": {"version": short(cor.get("_version")), "seeds": cur["runs"], "files_with_leftover_but_unreported": cur["files_with_leftover_but_unreported"],
                                "conflicts_reported": cur["conflicts_reported"]}})

    oc_rows = load(dd, "crash-m2.3")
    oc = [e for e in oc_rows if e.get("test") == "crash" and e.get("round")]
    crash_now = s.get("crash")
    if oc and crash_now:
        bad = [e for e in oc if not (e.get("verify") or {}).get("ok")]
        t = crash_now["total"]
        items.append({"id": "5", "fixed_in": "M2.4", "what": "负载进行中并发回收，然后 kill -9 / 掉电", "script": "bench/harness/crash.py",
                      "before": {"version": short(version_of(oc_rows)), "rounds": len(oc), "rounds_failed": len(bad),
                                 "violations": sum(((e.get("verify") or {}).get("check") or {}).get("violations") or 0 for e in bad)},
                      "after": {"version": short(crash_now.get("_version")), "rounds": t["rounds_checked"], "rounds_ok": t["rounds_ok"],
                                "rounds_failed": t["rounds_checked"] - t["rounds_ok"], "violations": t["violations"]}})

    pv = s.get("previous_version") or {}
    picks = [("单路顺序读（重新挂载后首次读，1 MiB 块）", "perf.seq", dict(op="seqread", bs="1M", pattern="text", cache="remount"), "MiB/s"),
             ("4 KiB 随机读（未命中页缓存）", "perf.rand", dict(op="randread", cache="miss"), "次/秒"),
             ("4 KiB 同步随机写", "perf.rand", dict(op="randwrite", fsync="each"), "次/秒"),
             ("创建 4 KiB 文件", "perf.meta", dict(op="create", config="small4k"), "次/秒")]
    ms = []
    for name, group, lab, unit in picks:
        for m in pv.get("metrics") or []:
            if m["group"] == group and m["labels"].get("kind") == "rewind" and m["labels"].get("backend") == "tmpfs" and all(m["labels"].get(k) == v for k, v in lab.items()):
                ms.append({"what": name, "unit": unit, "metric": m["id"], "before": m["before"], "after": m["after"], "ratio": m["ratio"]})
                break
    if ms:
        items.append({"id": "6", "fixed_in": "M2.5", "what": "性能评测的同一批项目（内存组，RewindFS）", "script": "bench/harness/perf.py",
                      "before": {"version": short(pv.get("version"))}, "after": {"version": short((s.get("section_versions") or {}).get("perf"))}, "metrics": ms})

    gb_rows = load(os.path.join(dd, "guardian-before", "raw"), "guardian")
    gb = [e for e in gb_rows if e.get("test") == "detect"]
    g = s.get("guardian") or {}
    now = {f["form"]: f for f in (g.get("detect") or {}).get("forms") or []}
    for form, fixed in (("per-file-process", "M2.3"), ("detached-process", "M2.3"), ("separate-8", "M2.3"), ("truncate-first", "M2.4")):
        rs = [e for e in gb if e.get("form") == form]
        f = now.get(form)
        if not rs or not f:
            continue
        alerts = [e.get("alerts") or 0 for e in rs]
        st = f.get("files_overwritten_before_denial")
        items.append({"id": "guardian:" + form, "fixed_in": fixed, "what": "Guardian：" + f["what"], "script": "bench/harness/guardian.py",
                      "before": {"version": short(version_of(gb_rows)), "trials": len(rs), "detected": sum(1 for e in rs if e.get("detected")),
                                 "alerts_per_trial_min": min(alerts), "alerts_per_trial_max": max(alerts),
                                 "files_overwritten_max": max(e.get("files_overwritten") or 0 for e in rs)},
                      "after": {"version": short(g.get("_version")), "trials": f["trials"], "detected": f["detected"], "alerts_max": f.get("alerts_max"),
                                "files_overwritten_before_denial_median": st["median"] if st else None,
                                "files_lost_after_recovery": f["files_lost_after_recovery"]}})
    if not items:
        return None
    return {
        "_doc": "修复前后对照：同一个复现脚本或同一项测试，分别跑在修复之前的那个版本（before）与当前版本（after）上。id 是报告第 7 节的缺陷编号，"
                "guardian:<形态> 是 Guardian 评测里的一种形态；fixed_in 是修复它的版本；version 是测量所用的内核版本（早期存档没有记下版本的为 null）。"
                "#1：reads 次读里有 stale_reads 次读到恢复之前的内容。#2：files_with_leftover_but_unreported = 撤销之后仍留有被撤销者的修改、却没有报告为冲突的文件数。"
                "#5：violations = 重启之后内容不对或丢失的“已确认”文件数。#6：metrics 里是同一项性能指标的中位数，ratio = after ÷ before。"
                "Guardian 各项的 before 是用“只回滚第一条告警”的旧脚本测的，所以只取告警条数与被改写的文件数，不取“恢复后丢失”。"
                "原始记录在 results/defects/，复现办法见 bench/defects.sh。",
        "items": items,
    }


# ───────────────────────────── 要点 ─────────────────────────────

def headline(s):
    """给 PPT / 视频 / 摘要用的少数几个数（每个都能在上面的各节里找到出处）。"""
    h = {"_doc": "每一项都指向 summary.json 里的出处（source），引用时请一并核对口径"}

    def put(key, value, unit, source, note=None):
        if value is not None:
            h[key] = {"value": value, "unit": unit, "source": source, **({"note": note} if note else {})}
    tt = (s.get("timetravel") or {}).get("sizes") or {}
    big = max(tt, key=int) if tt else None
    if big and tt[big].get("restore_all"):
        r = tt[big]["restore_all"]
        put("restore_files", r["restored_files"], "files", f"timetravel.sizes.{big}.restore_all")
        put("restore_ms", r["ms"]["median"], "ms", f"timetravel.sizes.{big}.restore_all.ms.median")
        put("restore_new_data_bytes", r["new_data_bytes"], "bytes", f"timetravel.sizes.{big}.restore_all.new_data_bytes")
    if big and tt[big].get("tag_ms"):
        put("tag_ms", tt[big]["tag_ms"]["median"], "ms", f"timetravel.sizes.{big}.tag_ms.median", "与文件数无关")
    g = (s.get("guardian") or {}).get("detect")
    if g:
        put("guardian_forms_detected", g["forms_always_detected"], f"of {g['forms_total']} forms", "guardian.detect.forms_always_detected")
        put("guardian_max_files_before_denial", g["max_files_overwritten_before_denial_when_detected"], "files", "guardian.detect.max_files_overwritten_before_denial_when_detected")
        put("guardian_files_lost", g["max_files_lost_after_recovery"], "files", "guardian.detect.max_files_lost_after_recovery")
    b = (s.get("guardian") or {}).get("benign")
    if b:
        put("guardian_false_alarms", len(b["false_alarms"]), f"of {b['total']} benign workloads", "guardian.benign.false_alarms")
    sp = ((s.get("space") or {}).get("live") or {}).get("linux")
    if sp:
        put("linux5_overall_ratio", sp["final"]["overall_ratio"], "×", "space.live.linux.final.overall_ratio",
            "Linux 6.6.1–6.6.5 五个版本的源码树整棵覆盖写入；分母只算压缩后的数据块，连同日志与索引的口径见 linux5_store_over_source")
        put("linux5_dedup_ratio", sp["final"]["dedup_ratio"], "×", "space.live.linux.final.dedup_ratio")
        put("linux5_store_over_source", sp["final"].get("store_over_source"), "fraction", "space.live.linux.final.store_over_source",
            "数据目录的全部占用（数据块 + 日志 + 索引）÷ 写入的源数据")
    rw = (s.get("realworld") or {}).get("ratios") or {}
    for w_ in ("cargo", "git", "untar", "sqlite", "cp"):
        if w_ in rw:
            put(f"realworld_{w_}_vs_native", rw[w_].get("rewind_over_native"), "×", f"realworld.ratios.{w_}.rewind_over_native", "墙上时间 ÷ 原生内存盘")
            put(f"realworld_{w_}_vs_passthru", rw[w_].get("rewind_over_passthru"), "×", f"realworld.ratios.{w_}.rewind_over_passthru", "墙上时间 ÷ 什么都不做的 FUSE 透传文件系统")
    hint = (((s.get("threads") or {}).get("findings") or {}).get("rewind") or {}).get("hint") or {}
    for k_, name in (("seqread_1", "freq_hint_single_read"), ("randwrite_1", "freq_hint_sync_write"), ("randread_par", "freq_hint_parallel_read")):
        if k_ in hint:
            put(f"{name}_before", hint[k_]["off"], "MiB/s" if k_.startswith("seq") else "ops/s", f"threads.findings.rewind.hint.{k_}.off", "调度提示关（M2.4 及以前的行为），8 个线程")
            put(f"{name}_after", hint[k_]["on"], "MiB/s" if k_.startswith("seq") else "ops/s", f"threads.findings.rewind.hint.{k_}.on", "调度提示开（M2.5 起默认），8 个线程")
    c = s.get("correctness") or {}
    if c.get("difftest"):
        put("difftest_operations", c["difftest"]["operations"], "ops", "correctness.difftest.operations")
        put("difftest_mismatches", c["difftest"]["result_mismatches"] + c["difftest"]["tree_differences"], "", "correctness.difftest")
    k = s.get("coretest") or {}
    if k:
        put("power_loss_points", k["power_loss_points"], "points", "coretest.power_loss_points")
        put("power_loss_violations", k["power_loss_points"] - k["power_loss_ok"], "", "coretest")
    cr = (s.get("crash") or {}).get("total")
    if cr:
        put("crash_rounds", cr["rounds_checked"], "rounds", "crash.total.rounds_checked", "做了核对的回合数（每种故障模型的第 0 轮只建立基线）")
        put("crash_violations", cr["violations"], "", "crash.total.violations")
    return h

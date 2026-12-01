#!/usr/bin/env python3
"""把原始结果（results/raw/*.jsonl）汇总成 results/summary.json —— 全作品唯一的数字来源。

只用标准库。每个指标给出：重复次数 n、中位数、四分位距 [q1, q3]、最小 / 最大值，
以及测量期间的系统负载（机器是共用的）。schema 见 bench/README.md。

用法：python bench/analysis/summarize.py [--results bench/results] [--perf perf]
"""
import argparse
import csv
import glob
import json
import os
import statistics
import time
from collections import defaultdict

HERE = os.path.dirname(os.path.abspath(__file__))
BENCH = os.path.dirname(HERE)
import sys  # noqa: E402
sys.path.insert(0, HERE)
import sections  # noqa: E402
SCHEMA = "rewindfs-bench-summary/1"


def load(path):
    rows = []
    if not os.path.exists(path):
        return rows
    with open(path, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if line:
                rows.append(json.loads(line))
    return rows


def quantile(xs, q):
    """线性插值分位数（与 numpy.percentile 默认方法一致）。"""
    xs = sorted(xs)
    if not xs:
        return None
    if len(xs) == 1:
        return xs[0]
    pos = (len(xs) - 1) * q
    lo = int(pos)
    hi = min(lo + 1, len(xs) - 1)
    return xs[lo] + (xs[hi] - xs[lo]) * (pos - lo)


def stat(xs, digits=4):
    xs = [x for x in xs if x is not None]
    if not xs:
        return None

    def r(v):
        return None if v is None else float(f"{v:.{digits}g}") if abs(v) < 1e15 else v
    return {"n": len(xs), "median": r(statistics.median(xs)), "q1": r(quantile(xs, 0.25)), "q3": r(quantile(xs, 0.75)),
            "min": r(min(xs)), "max": r(max(xs))}


KIND = {"tmpfs": "native", "ext4-nvme": "native", "passthru-tmpfs": "passthru", "passthru-nvme": "passthru",
        "rewind-tmpfs": "rewind", "rewind-nvme": "rewind"}


def perf_metrics(rows):
    """性能类原始记录 → 指标列表。"""
    groups = defaultdict(list)
    for r in rows:
        if r.get("test") in (None, "_meta") or r.get("errors") or "op" not in r or "target" not in r:
            continue
        if r["test"] == "scale" and r.get("cache"):
            # 并发伸缩测试的读口径：后备数据在页缓存里；FUSE 对象每次重新 open 后都要回到守护进程。
            r = dict(r, cache="warm-backing")
        key = (r["test"], r["op"], r["target"], r.get("bs"), r.get("pattern") if r["op"] in ("seqwrite",) or r["test"] == "seq" else None,
               r.get("cache"), r.get("fsync_mode"), r.get("threads_n"), r.get("config"))
        groups[key].append(r)
    out = []
    for key, rs in sorted(groups.items(), key=lambda kv: tuple("" if x is None else str(x) for x in kv[0])):
        test, op, target, bs, pattern, cache, fsync_mode, threads_n, config = key
        if "mib_per_sec" in rs[0] and op in ("seqwrite", "seqread"):
            field, unit = "mib_per_sec", "MiB/s"
        elif "iops" in rs[0] and op in ("randread", "randwrite"):
            field, unit = "iops", "IOPS"
        else:
            field, unit = "ops_per_sec", "ops/s"
        parts = ["perf", test, op, config, bs, pattern, cache, fsync_mode and "fsync-" + fsync_mode, threads_n and f"t{threads_n}", target]
        m = {
            "id": ".".join(str(p) for p in parts if p),
            "group": f"perf.{test}",
            "labels": {k: v for k, v in dict(op=op, target=target, kind=KIND.get(target), backend=rs[0].get("backend"), bs=bs,
                                             pattern=pattern, cache=cache, fsync=fsync_mode, threads=threads_n or rs[0].get("threads"),
                                             config=config).items() if v is not None},
            "unit": unit,
        }
        m.update(stat([r.get(field) for r in rs]))
        lat = [r["lat"] for r in rs if isinstance(r.get("lat"), dict) and r["lat"].get("n")]
        if lat:
            m["latency_us"] = {"p50": stat([x["p50_us"] for x in lat])["median"], "p99": stat([x["p99_us"] for x in lat])["median"],
                               "p999": stat([x.get("p999_us") for x in lat])["median"]}
        cpu = [r.get("daemon_cpu_secs") for r in rs if r.get("daemon_cpu_secs") is not None]
        if cpu and KIND.get(target) != "native":
            m["daemon_cpu_secs"] = stat(cpu)["median"]
        m["loadavg1"] = stat([r["loadavg"][0] for r in rs if r.get("loadavg")])["median"]
        ev = [r["evict"]["resident_frac_after"] for r in rs if isinstance(r.get("evict"), dict)]
        if ev:
            m["page_cache_resident_after_evict"] = max(ev)
        out.append(m)
    return out


def derive_ratios(metrics):
    """同一配置下 透传 / 原生、RewindFS / 原生、RewindFS / 透传 的中位数之比。"""
    by = {}
    for m in metrics:
        lab = dict(m["labels"])
        kind, backend = lab.pop("kind", None), lab.get("backend")
        lab.pop("target", None)
        by[(m["group"], json.dumps(lab, sort_keys=True), kind)] = m
    out = []
    seen = set()
    for (group, labkey, kind), m in by.items():
        if (group, labkey) in seen:
            continue
        seen.add((group, labkey))
        trio = {k: by.get((group, labkey, k)) for k in ("native", "passthru", "rewind")}
        if not trio["native"]:
            continue
        lab = json.loads(labkey)
        d = {"group": group, "labels": lab, "unit": trio["native"]["unit"],
             "native": trio["native"]["median"],
             "passthru": trio["passthru"] and trio["passthru"]["median"],
             "rewind": trio["rewind"] and trio["rewind"]["median"]}
        n = d["native"]
        if n and d["passthru"]:
            d["passthru_over_native"] = round(d["passthru"] / n, 4)
        if n and d["rewind"]:
            d["rewind_over_native"] = round(d["rewind"] / n, 4)
        if d["passthru"] and d["rewind"]:
            d["rewind_over_passthru"] = round(d["rewind"] / d["passthru"], 4)
        out.append(d)
    return out


def previous_version(results, metrics):
    """上一个内核版本上量过的同一批性能指标（原始记录存档在 results/defects/perf-m2.4.jsonl），与当前版本逐项配对。

    用途：缺陷 #6（守护进程的线程被按负载调频拖慢）的修复前后对照。两次测量用的是同一套脚本、同一台机器；
    区别是内核版本，以及当前版本的透传对照组也加了同样的调度提示。
    """
    path = os.path.join(results, "defects", "perf-m2.4.jsonl")
    rows = load(path)
    if not rows:
        return None
    ver = next(((r.get("machine") or {}).get("rewind_version_file") for r in rows if r.get("test") == "_meta"), None)
    old = {m["id"]: m for m in perf_metrics(rows)}
    cur = {m["id"]: m for m in metrics}
    pairs = []
    for mid, m in cur.items():
        o = old.get(mid)
        if not o or not o.get("median") or not m.get("median") or m["labels"].get("kind") == "native":
            continue
        pairs.append({"id": mid, "group": m["group"], "labels": m["labels"], "unit": m["unit"], "before": o["median"], "after": m["median"],
                      "ratio": round(m["median"] / o["median"], 4)})
    return {"_doc": "同一批性能指标在上一个版本上的中位数（before）与当前版本（after）；ratio = after ÷ before。原生文件系统不经过守护进程，不列。"
                    "原始记录：results/defects/perf-m2.4.jsonl。",
            "version": ver.splitlines()[0] if ver else None, "metrics": pairs}


def write_csv(path, metrics):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    cols = ["id", "group", "op", "target", "kind", "backend", "bs", "pattern", "cache", "fsync", "threads", "config",
            "unit", "n", "median", "q1", "q3", "min", "max", "lat_p50_us", "lat_p99_us", "daemon_cpu_secs", "loadavg1"]
    with open(path, "w", newline="", encoding="utf-8-sig") as f:
        w = csv.writer(f)
        w.writerow(cols)
        for m in metrics:
            lab = m["labels"]
            w.writerow([m["id"], m["group"]] + [lab.get(k, "") for k in cols[2:12]] +
                       [m["unit"], m["n"], m["median"], m["q1"], m["q3"], m["min"], m["max"],
                        (m.get("latency_us") or {}).get("p50", ""), (m.get("latency_us") or {}).get("p99", ""),
                        m.get("daemon_cpu_secs", ""), m.get("loadavg1", "")])


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--results", default=os.path.join(BENCH, "results"))
    ap.add_argument("--perf", default="perf", help="逗号分隔的原始文件名（不含 .jsonl），后面的覆盖前面的同名指标")
    ap.add_argument("--status", default=None, help="强制指定 status（默认：各节齐全且版本一致时为 complete）")
    ap.add_argument("--note", default=None, help="写进 status_note 的说明")
    args = ap.parse_args()
    raw = os.path.join(args.results, "raw")

    machine, run_args, perf_rows = None, {}, []
    for name in args.perf.split(","):
        rows = load(os.path.join(raw, name + ".jsonl"))
        for r in rows:
            if r.get("test") == "_meta":
                machine = r.get("machine") or machine
                run_args[name] = r.get("args")
        perf_rows += rows
    metrics = perf_metrics(perf_rows)
    has_rewind = any(m["labels"].get("kind") == "rewind" for m in metrics)

    # 性能之外的各节（见 sections.py）。每节带着自己的内核版本：只有全部出自同一个版本，才标 complete。
    extra = {}
    for name, fn in (("correctness", sections.correctness), ("coretest", sections.coretest), ("crash", sections.crash),
                     ("realworld", sections.realworld), ("space", sections.space), ("timetravel", sections.timetravel),
                     ("guardian", sections.guardian), ("threads", sections.threads), ("selfcheck", sections.selfcheck), ("micro", sections.micro)):
        sec = fn(raw)
        if sec is not None:
            extra[name] = sec
    res = sections.resources(raw, extra.get("timetravel"))
    if res:
        extra["resources"] = res
    perf_version = ((machine or {}).get("rewind_version_file") or "").splitlines()[0] if machine else None
    if machine is None:
        # 没有性能数据时，机器信息取自任意一份原始记录的 _meta
        for name in ("correctness", "guardian", "timetravel", "crash", "space"):
            for r in sections.load(raw, name):
                if r.get("test") == "_meta" and r.get("machine"):
                    machine = r["machine"]
                    break
            if machine:
                break
    versions = {"perf": perf_version if has_rewind else None, **{k: v.get("_version") for k, v in extra.items() if isinstance(v, dict) and "_version" in v}}
    distinct = sorted({v for v in versions.values() if v})
    required = ("correctness", "crash", "realworld", "space", "timetravel", "guardian")
    missing = [k for k in required if k not in extra] + ([] if has_rewind else ["perf"])
    if args.status:
        status = args.status
    elif not has_rewind and not extra:
        status = "phase1-controls-only"
    elif missing or len(distinct) > 1:
        status = "partial"
    else:
        status = "complete"
    note = args.note
    if note is None:
        if status == "phase1-controls-only":
            note = ("阶段一：只有对照组（原生文件系统与纯 FUSE 透传）的数字，用于验证评测流水线。RewindFS 的数字要等内核发布（M2）后才有；"
                    "在 status 变为 complete 之前，请不要把这里的数字写进交付物。")
        elif status == "partial":
            note = "尚不完整：" + ("缺 " + "、".join(missing) + "；" if missing else "") + ("各节出自不同的内核版本：" + " | ".join(distinct) if len(distinct) > 1 else "") + "。请勿引用。"

    summary = {
        "schema": SCHEMA,
        "status": status,
        "status_note": note,
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "rewind_version": (machine or {}).get("rewind_version_file") or (distinct[0] if distinct else None),
        "section_versions": versions,
        "machine": machine,
        "method": {
            "repetitions": "每个配置预热 1 次（不计入），再重复 n 次；n 见各指标",
            "statistic": "median（中位数）",
            "spread": "IQR：[q1, q3] 为第 25 / 75 百分位（线性插值）",
            "interleaving": "同一配置在各被测对象之间轮流执行，机器负载的波动均摊到每个对象",
            "write_throughput": "写吞吐计入 open + write 循环 + fsync + close 的全部时间",
            "cache_states": {
                "reopen": "写完后重新 open 再读（原生：页缓存热；FUSE：open 会使该文件的页缓存失效，除非设置 keep_cache）",
                "remount": "重新挂载后的第一次读（FUSE 层页缓存与守护进程缓存全部丢弃）",
                "cold": "remount + 对后备文件 fsync + posix_fadvise(DONTNEED)（无 root，无法 drop_caches；驱逐效果用 mincore 实测）",
                "miss": "随机读：读次数 ≤ 文件页数的 1/16，几乎每次都未命中页缓存",
                "hit": "随机读：先顺序读一遍让页缓存就位，量到的是内核页缓存本身",
                "warm-backing": "并发伸缩测试的读口径：后备数据在页缓存里（不测存储介质）；FUSE 对象重新 open 后每次读都要回到守护进程",
            },
            "load_note": "多人共用的机器，测量期间的 1 分钟平均负载记录在每个指标的 loadavg1 里",
            "run_args": run_args,
        },
        "metrics": metrics,
        "ratios": derive_ratios(metrics),
    }
    summary.update(extra)
    prev = previous_version(args.results, metrics)
    if prev and has_rewind:
        summary["previous_version"] = prev
    fx = sections.fixes(args.results, summary)
    if fx:
        summary["fixes"] = fx
    summary["headline"] = sections.headline(summary)
    out = os.path.join(args.results, "summary.json")
    with open(out, "w", encoding="utf-8", newline="\n") as f:
        json.dump(summary, f, ensure_ascii=False, indent=1)
    write_csv(os.path.join(args.results, "tables", "perf.csv"), metrics)
    print(f"{out}: {len(metrics)} metrics, sections: {', '.join(extra) or '-'}, status={summary['status']}")
    if note:
        print("note:", note)


if __name__ == "__main__":
    main()

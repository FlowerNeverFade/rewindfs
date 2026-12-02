#!/usr/bin/env python3
"""由 results/summary.json 生成全部评测图表（figures/<图名>.<light|dark>.<svg|png>）。

图名是稳定的（别的交付物直接按文件名引用）；每张图同时写出它的数据表 figures/data/<图名>.csv。
缺数据的系列自动跳过：阶段一只有对照组时照样能出图，RewindFS 的数据到位后重跑即可。

用法：python bench/analysis/plots.py [--only perf-seq-tmpfs,...] [--summary path]
"""
import argparse
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import theme as T  # noqa: E402
from theme import plt  # noqa: E402

KINDS = ["native", "passthru", "rewind"]
BACKEND_NAME = {"tmpfs": "内存盘 tmpfs", "nvme": "NVMe 上的 ext4"}
NATIVE_NAME = {"tmpfs": "tmpfs", "nvme": "ext4"}


class Data:
    def __init__(self, path):
        with open(path, encoding="utf-8") as f:
            self.s = json.load(f)
        self.metrics = self.s.get("metrics", [])

    def find(self, group, **labels):
        out = []
        for m in self.metrics:
            if m["group"] != group:
                continue
            lab = m["labels"]
            if all(lab.get(k) == v for k, v in labels.items()):
                out.append(m)
        return out

    def one(self, group, **labels):
        r = self.find(group, **labels)
        return r[0] if r else None

    def kinds_present(self, group, backend):
        return [k for k in KINDS if self.find(group, kind=k, backend=backend)]

    @property
    def footer(self):
        m = self.s.get("machine") or {}
        cpu = (m.get("cpu_model") or "?").replace("Intel(R) Xeon(R) ", "Xeon ").replace(" CPU", "").split(" @")[0]
        kern = (m.get("kernel") or "?").split("-")[0]
        ver = ""
        if any(x["labels"].get("kind") == "rewind" for x in self.metrics):
            ver = " · RewindFS " + (self.s.get("rewind_version") or "").split()[0]
        return f"实测：2 × {cpu} · Linux {kern}{ver} · 柱 / 点 = 中位数，细线 = 四分位距 · 数据见 bench/results/summary.json"


def series_entries(t, kinds, backend, kind="bar"):
    names = {"native": f"原生（{NATIVE_NAME[backend]}）", "passthru": "纯 FUSE 透传", "rewind": "RewindFS"}
    return [(t[k], names[k], kind) for k in kinds]


def grouped_bars(ax, t, groups, kinds, values, spreads=None, labels=True, unit_fmt=T.fmt_num, ymax=None, bar_px=22, gap_px=2):
    """分组柱：groups = 横轴类别；values[(group, kind)] = 数值。先定坐标范围，再画柱（圆角按像素算）。"""
    top = max([v for v in values.values() if v is not None] + [1e-9])
    ax.set_xlim(-0.6, len(groups) - 0.4)
    ax.set_ylim(0, ymax or top * 1.16)
    ax.set_xticks(range(len(groups)))
    ax.set_xticklabels(groups)
    ax.figure.canvas.draw()
    dx, _ = T._px(ax, 1.0)
    scale = ax.figure.dpi / 100.0
    w = min(bar_px * scale * dx, 0.8 / max(len(kinds), 1) - gap_px * scale * dx)
    step = w + gap_px * scale * dx
    for gi, g in enumerate(groups):
        present = [k for k in kinds if values.get((g, k)) is not None]
        for si, k in enumerate(present):
            x = gi + (si - (len(present) - 1) / 2) * step
            v = values[(g, k)]
            T.bar(ax, x, v, w, t[k])
            if spreads and spreads.get((g, k)):
                T.whisker(ax, x, *spreads[(g, k)], t)
            if labels:
                hi = spreads[(g, k)][1] if spreads and spreads.get((g, k)) else v
                ax.annotate(unit_fmt(v), (x, max(v, hi)), xytext=(0, 3), textcoords="offset points", ha="center", va="bottom",
                            fontsize=8.2, color=t["text1"])


def fig_perf_seq(d, mode, backend):
    """顺序读写吞吐：三个面板（写不可压缩数据 / 写可压缩数据 / 读），横轴 = 块大小。"""
    t = T.apply(mode)
    kinds = d.kinds_present("perf.seq", backend)
    if not kinds:
        return None
    panels = [("seqwrite", {"pattern": "random"}, "顺序写 · 不可压缩数据"),
              ("seqwrite", {"pattern": "text"}, "顺序写 · 可压缩数据（文本）"),
              ("seqread", {"pattern": "text", "cache": "remount" if backend == "tmpfs" else "cold"},
               "顺序读 · " + ("重新挂载后首次读" if backend == "tmpfs" else "冷缓存"))]
    bss = ["4k", "128k", "1M"]
    fig, axes = plt.subplots(1, 3, figsize=(11.2, 5.0))
    T.margins(fig, 0.78, 0.2, 1.72, 0.92, wspace=0.26)
    table = []
    for ax, (op, lab, title) in zip(axes, panels):
        vals, spr = {}, {}
        for bs in bss:
            for k in kinds:
                lab2 = dict(lab)
                if op == "seqread" and k == "native":
                    # 原生文件系统没有“重新挂载”这一档：tmpfs 永远在内存里，取 reopen；ext4 取 cold。
                    lab2["cache"] = "reopen" if backend == "tmpfs" else "cold"
                m = d.one("perf.seq", op=op, kind=k, backend=backend, bs=bs, **lab2)
                if m:
                    vals[(bs, k)] = m["median"]
                    spr[(bs, k)] = (m["q1"], m["q3"])
                    table.append([title, bs, k, m["median"], m["q1"], m["q3"], m["n"], "MiB/s"])
        T.style_axis(ax, t)
        grouped_bars(ax, t, bss, kinds, vals, spr)
        ax.set_title(title, loc="left", fontsize=10.5, color=t["text0"], pad=10)
        ax.set_xlabel("每次读写的块大小", fontsize=9.5)
        ax.yaxis.set_major_formatter(plt.FuncFormatter(lambda v, _: T.fmt_num(v) if v else "0"))
    axes[0].set_ylabel("吞吐（MiB/s）", fontsize=9.5)
    T.frame(fig, t, f"顺序读写吞吐 · {BACKEND_NAME[backend]}",
            "1 GiB 文件、单线程。写吞吐计入 fsync 与 close；读之前丢弃 FUSE 层缓存" + ("并把后备文件逐出页缓存" if backend == "nvme" else "") + "。柱 = 中位数，细线 = 四分位距。",
            series_entries(t, kinds, backend), d.footer)
    return T.save(fig, f"perf-seq-{backend}", mode, table, ["panel", "bs", "kind", "median", "q1", "q3", "n", "unit"])


def fig_perf_rand(d, mode, backend):
    """4 KiB 随机读写：每次都落到文件系统上的随机读（miss）、随机写、（磁盘组）同步随机写。"""
    t = T.apply(mode)
    kinds = d.kinds_present("perf.rand", backend)
    if not kinds:
        return None
    panels = [("randread", {"cache": "miss"}, "随机读（每次都未命中页缓存）"),
              ("randwrite", {"fsync": "end"}, "随机写（结束时 fsync 一次）")]
    if backend == "nvme":
        panels.append(("randwrite", {"fsync": "each"}, "同步随机写（每次写都 fdatasync）"))
    fig, axes = plt.subplots(1, len(panels), figsize=(3.7 * len(panels) + 0.6, 4.7))
    T.margins(fig, 0.82, 0.2, 1.72, 0.55, wspace=0.34)
    table = []
    for ax, (op, lab, title) in zip(axes, panels):
        vals, spr = {}, {}
        for k in kinds:
            m = d.one("perf.rand", op=op, kind=k, backend=backend, **lab)
            if m:
                vals[("", k)] = m["median"]
                spr[("", k)] = (m["q1"], m["q3"])
                lat = m.get("latency_us") or {}
                table.append([title, k, m["median"], m["q1"], m["q3"], m["n"], "IOPS", lat.get("p50"), lat.get("p99")])
        T.style_axis(ax, t)
        grouped_bars(ax, t, [""], kinds, vals, spr, bar_px=24)
        ax.set_title(title, loc="left", fontsize=10.5, color=t["text0"], pad=10)
        ax.yaxis.set_major_formatter(plt.FuncFormatter(lambda v, _: T.fmt_num(v) if v else "0"))
    axes[0].set_ylabel("每秒操作数（IOPS）", fontsize=9.5)
    T.frame(fig, t, f"4 KiB 随机读写 · {BACKEND_NAME[backend]}", "1 GiB 文件、单线程。柱 = 中位数，细线 = 四分位距。", series_entries(t, kinds, backend), d.footer)
    return T.save(fig, f"perf-rand-{backend}", mode, table, ["panel", "kind", "median", "q1", "q3", "n", "unit", "lat_p50_us", "lat_p99_us"])


META_OPS = [("small4k", "create", "创建 4 KiB 文件"), ("small4k", "read", "读 4 KiB 文件"), ("empty", "create", "创建空文件"),
            ("empty", "stat", "stat"), ("empty", "readdir", "readdir（每个目录项）"), ("empty", "rename", "rename"),
            ("empty", "unlink", "unlink"), ("dirs", "mkdir", "mkdir"), ("dirs", "rmdir", "rmdir")]


def fig_perf_meta(d, mode, backend):
    """元数据操作：以原生文件系统为 100%，画出透传与 RewindFS 各达到它的百分之几（一根轴）。"""
    t = T.apply(mode)
    kinds = [k for k in d.kinds_present("perf.meta", backend) if k != "native"]
    if not kinds:
        return None
    rows = []
    for cfg, op, name in META_OPS:
        nat = d.one("perf.meta", config=cfg, op=op, kind="native", backend=backend)
        if not nat:
            continue
        row = {"name": name, "native": nat["median"], "cfg": cfg, "op": op}
        for k in kinds:
            m = d.one("perf.meta", config=cfg, op=op, kind=k, backend=backend)
            row[k] = m and m["median"]
            row[k + "_iqr"] = m and (m["q1"], m["q3"])
        rows.append(row)
    fig, ax = plt.subplots(figsize=(9.2, 0.50 * len(rows) + 2.35))
    T.margins(fig, 2.35, 1.45, 1.38, 0.95)
    T.style_axis(ax, t, grid="x")
    ax.set_ylim(len(rows) - 0.5, -0.5)
    xmax = max([100.0 * (r[k] or 0) / r["native"] for r in rows for k in kinds] + [10])
    ax.set_xlim(0, min(110, xmax * 1.22))
    ax.set_yticks(range(len(rows)))
    ax.set_yticklabels([f"{r['name']}\n原生 {T.fmt_num(r['native'])}/s" for r in rows], fontsize=9.2)
    ax.xaxis.set_major_formatter(plt.FuncFormatter(lambda v, _: f"{v:.0f}%"))
    ax.set_xlabel(f"相对原生 {NATIVE_NAME[backend]} 的速度（原生 = 100%）", fontsize=9.5)
    fig.canvas.draw()
    _, dy = T._px(ax, 1.0)
    scale = fig.dpi / 100.0
    h = min(15 * scale * dy, 0.36)
    step = h + 2 * scale * dy
    table = []
    for i, r in enumerate(rows):
        present = [k for k in kinds if r.get(k)]
        for si, k in enumerate(present):
            y = i + (si - (len(present) - 1) / 2) * step
            pct = 100.0 * r[k] / r["native"]
            T.bar(ax, y, pct, h, t[k], horizontal=True)
            ax.annotate(f"{pct:.1f}%  ·  {T.fmt_num(r[k])}/s", (pct, y), xytext=(5, 0), textcoords="offset points", ha="left", va="center",
                        fontsize=8.4, color=t["text1"])
            table.append([r["name"], k, r[k], r["native"], round(pct, 2)])
    T.frame(fig, t, f"元数据操作 · {BACKEND_NAME[backend]}",
            "单线程、每项 2 万次操作（mkdir / rmdir 为 3 千次）。数值越接近 100% 越好。" + ("" if len(kinds) > 1 else "（紫色 = 纯 FUSE 透传）"),
            series_entries(t, kinds, backend) if len(kinds) > 1 else None, d.footer)
    return T.save(fig, f"perf-meta-{backend}", mode, table, ["op", "kind", "ops_per_sec", "native_ops_per_sec", "pct_of_native"])


def fig_perf_scale(d, mode, backend):
    """并发伸缩：线程数 1 → 32，四个面板各一个指标（各用自己的纵轴，绝不共用双轴）。"""
    t = T.apply(mode)
    kinds = d.kinds_present("perf.scale", backend)
    if not kinds:
        return None
    panels = [("seqread", "顺序读（MiB/s）"), ("seqwrite", "顺序写（MiB/s）"), ("randread", "4 KiB 随机读（IOPS）"), ("meta-create", "创建 4 KiB 文件（次/秒）")]
    ths = sorted({m["labels"]["threads"] for m in d.find("perf.scale", backend=backend)})
    fig, axes = plt.subplots(1, 4, figsize=(12.6, 4.9))
    T.margins(fig, 0.62, 0.62, 1.72, 0.92, wspace=0.46)
    table = []
    for ax, (op, title) in zip(axes, panels):
        T.style_axis(ax, t)
        ends = []
        ax.margins(x=0.02)
        top = 0
        for k in kinds:
            ys = []
            for n in ths:
                m = d.one("perf.scale", op=op, kind=k, backend=backend, threads=n)
                ys.append(m and m["median"])
                if m:
                    table.append([title, k, n, m["median"], m["q1"], m["q3"], m["n"]])
            pts = [(i, y) for i, y in enumerate(ys) if y is not None]
            if not pts:
                continue
            ax.plot([p[0] for p in pts], [p[1] for p in pts], color=t[k], linewidth=2.0, zorder=4)
            for x, y in pts:
                T.dot(ax, x, y, t[k], t, size=7.5)
            ends.append((pts[-1][1], k))
            top = max(top, max(p[1] for p in pts))
        ax.set_xlim(-0.3, len(ths) - 0.7)
        ax.set_ylim(0, top * 1.12 if top else 1)
        ax.set_xticks(range(len(ths)))
        ax.set_xticklabels([str(n) for n in ths])
        ax.set_xlabel("并发线程数", fontsize=9.5)
        ax.set_title(title, loc="left", fontsize=10.5, color=t["text0"], pad=10)
        ax.yaxis.set_major_formatter(plt.FuncFormatter(lambda v, _: T.fmt_num(v) if v else "0"))
        # 线尾直接标注末端数值（三条线在右端分得开；标注互相避让）
        ends.sort()
        last_y = None
        for y, k in ends:
            yy = y
            if last_y is not None and top and (yy - last_y) < top * 0.055:
                yy = last_y + top * 0.055
            ax.annotate(T.fmt_num(y), (len(ths) - 1, yy), xytext=(8, 0), textcoords="offset points", ha="left", va="center",
                        fontsize=8.4, color=t["text1"], annotation_clip=False)
            last_y = yy
    T.frame(fig, t, f"并发伸缩 · {BACKEND_NAME[backend]}", "每个线程读写自己的文件。随机读：FUSE 对象每次都要问守护进程，后备数据在页缓存里。",
            series_entries(t, kinds, backend, "line"), d.footer)
    return T.save(fig, f"perf-scale-{backend}", mode, table, ["panel", "kind", "threads", "median", "q1", "q3", "n"])


OVERVIEW = [("顺序写 1M（文本）", "perf.seq", dict(op="seqwrite", bs="1M", pattern="text")),
            ("顺序读 1M", "perf.seq", dict(op="seqread", bs="1M", pattern="text")),
            ("随机读 4K（未命中）", "perf.rand", dict(op="randread", cache="miss")),
            ("随机写 4K", "perf.rand", dict(op="randwrite", fsync="end")),
            ("创建 4 KiB 文件", "perf.meta", dict(op="create", config="small4k")),
            ("读 4 KiB 文件", "perf.meta", dict(op="read", config="small4k")),
            ("stat", "perf.meta", dict(op="stat", config="empty")),
            ("rename", "perf.meta", dict(op="rename", config="empty")),
            ("unlink", "perf.meta", dict(op="unlink", config="empty"))]


def fig_perf_overview(d, mode, backend="tmpfs"):
    """开销分解：相对原生慢了多少倍？第一段是 FUSE 机制本身，第二段才是 RewindFS 自己的工作。"""
    t = T.apply(mode)
    rows = []
    for name, group, lab in OVERVIEW:
        def get(kind):
            lab2 = dict(lab)
            if lab.get("op") == "seqread":
                lab2["cache"] = ("reopen" if backend == "tmpfs" else "cold") if kind == "native" else ("remount" if backend == "tmpfs" else "cold")
            m = d.one(group, kind=kind, backend=backend, **lab2)
            return m and m["median"]
        nat, pas, rew = get("native"), get("passthru"), get("rewind")
        if nat and pas:
            rows.append((name, nat, pas, rew))
    if not rows:
        return None
    has_rewind = any(r[3] for r in rows)
    fig, ax = plt.subplots(figsize=(9.6, 0.46 * len(rows) + 2.4))
    T.margins(fig, 2.1, 0.7, 1.38, 0.95)
    T.style_axis(ax, t, grid="x")
    ax.set_xscale("log")
    ax.set_ylim(len(rows) - 0.5, -0.5)
    worst = max(max(r[1] / r[2], (r[1] / r[3]) if r[3] else 1) for r in rows)
    ax.set_xlim(0.8, max(worst * 1.9, 4))
    ax.set_yticks(range(len(rows)))
    ax.set_yticklabels([r[0] for r in rows], fontsize=9.6)
    ticks = [x for x in (1, 2, 5, 10, 20, 50, 100, 200, 500, 1000) if x <= ax.get_xlim()[1]]
    ax.set_xticks(ticks)
    ax.set_xticklabels([f"{x}×" for x in ticks])
    ax.minorticks_off()
    ax.set_xlabel("相对原生文件系统的减速倍数（对数刻度；1× = 与原生一样快）", fontsize=9.5)
    table = []
    for i, (name, nat, pas, rew) in enumerate(rows):
        sp, sr = nat / pas, (nat / rew) if rew else None
        ax.plot([1, sp], [i, i], color=t["passthru"], linewidth=2.0, zorder=3, solid_capstyle="butt")
        # RewindFS 比透传还快的行（它的读缓存 / 目录缓存起了作用）：没有“额外的代价”可画，橙点落在紫线上，数字标在下方
        faster = bool(sr) and sr < sp * 0.97
        if sr and not faster:
            ax.plot([sp, sr], [i, i], color=t["rewind"], linewidth=2.0, zorder=3, solid_capstyle="butt")
        T.dot(ax, 1, i, t["native"], t, size=7.5)
        T.dot(ax, sp, i, t["passthru"], t)
        if sr:
            T.dot(ax, sr, i, t["rewind"], t)
            if faster:
                ax.annotate(f"{sr:.1f}×", (sr, i), xytext=(0, -8), textcoords="offset points", ha="center", va="top", fontsize=8.6, color=t["text1"])
            else:
                ax.annotate(f"{sr:.1f}×", (sr, i), xytext=(8, 0), textcoords="offset points", ha="left", va="center", fontsize=8.6, color=t["text1"])
            ax.annotate(f"{sp:.1f}×", (sp, i), xytext=(0, 7), textcoords="offset points", ha="center", va="bottom", fontsize=8.0, color=t["text2"])
        else:
            ax.annotate(f"{sp:.1f}×", (sp, i), xytext=(8, 0), textcoords="offset points", ha="left", va="center", fontsize=8.6, color=t["text1"])
        table.append([name, nat, pas, rew, round(sp, 3), sr and round(sr, 3)])
    names = {"native": f"原生（{NATIVE_NAME[backend]}）= 1×", "passthru": "纯 FUSE 透传：FUSE 机制本身的代价", "rewind": "RewindFS：再加上版本化的代价"}
    ents = [(t[k], names[k], "dot") for k in (["native", "passthru"] + (["rewind"] if has_rewind else []))]
    T.frame(fig, t, "开销去哪了：FUSE 机制 vs RewindFS 自己的工作" if has_rewind else "FUSE 机制本身的开销（对照组）",
            f"{BACKEND_NAME[backend]}、单线程。点越靠左越好；紫色线段 = 进出用户态的固定开销" + ("，橙色线段 = 分块 / 哈希 / 压缩 / 日志。" if has_rewind else "。"),
            ents, d.footer)
    return T.save(fig, f"perf-overview-{backend}", mode, table, ["op", "native", "passthru", "rewind", "passthru_slowdown", "rewind_slowdown"])


FIGS = {
    "perf-seq-tmpfs": lambda d, m: fig_perf_seq(d, m, "tmpfs"),
    "perf-seq-nvme": lambda d, m: fig_perf_seq(d, m, "nvme"),
    "perf-rand-tmpfs": lambda d, m: fig_perf_rand(d, m, "tmpfs"),
    "perf-rand-nvme": lambda d, m: fig_perf_rand(d, m, "nvme"),
    "perf-meta-tmpfs": lambda d, m: fig_perf_meta(d, m, "tmpfs"),
    "perf-meta-nvme": lambda d, m: fig_perf_meta(d, m, "nvme"),
    "perf-scale-tmpfs": lambda d, m: fig_perf_scale(d, m, "tmpfs"),
    "perf-scale-nvme": lambda d, m: fig_perf_scale(d, m, "nvme"),
    "perf-overview-tmpfs": lambda d, m: fig_perf_overview(d, m, "tmpfs"),
    "perf-overview-nvme": lambda d, m: fig_perf_overview(d, m, "nvme"),
}
import plots_extra  # noqa: E402  性能之外的图：空间、时间旅行、资源、Guardian、真实工具负载
FIGS.update(plots_extra.FIGS)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--summary", default=os.path.join(T.BENCH, "results", "summary.json"))
    ap.add_argument("--only", default="")
    args = ap.parse_args()
    d = Data(args.summary)
    only = [x for x in args.only.split(",") if x]
    made = []
    for name, fn in FIGS.items():
        if only and name not in only:
            continue
        for mode in ("light", "dark"):
            if fn(d, mode):
                made.append(f"{name}.{mode}")
    print("figures:", ", ".join(made) if made else "(none — no data)")


if __name__ == "__main__":
    main()

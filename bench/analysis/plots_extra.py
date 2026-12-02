#!/usr/bin/env python3
"""性能之外的评测图表：空间、时间旅行、资源、Guardian、真实工具负载。由 plots.py 调用（同一套主题与保存方式）。

配色沿用 theme.py：橙 = RewindFS（主角），紫 / 青 = 另外两个身份色，灰 = 基线 / 陪衬，绿 / 红 / 黄只表示状态
（完好 / 违规 / 警告，并且总是配着文字）。图上的文字一律用文字色，不用系列色。
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import theme as T  # noqa: E402
from theme import plt  # noqa: E402

GIB = 2 ** 30


def _ver(d, section):
    v = (d.s.get(section) or {}).get("_version") or d.s.get("rewind_version") or ""
    return v.split()[0] if v else "?"


def _footer(d, section, extra=""):
    m = d.s.get("machine") or {}
    cpu = (m.get("cpu_model") or "?").replace("Intel(R) Xeon(R) ", "Xeon ").replace(" CPU", "").split(" @")[0]
    kern = (m.get("kernel") or "?").split("-")[0]
    return f"实测：2 × {cpu} · Linux {kern} · RewindFS {_ver(d, section)}{extra} · 数据见 bench/results/summary.json"


def _hbar_rows(ax, t, rows, color_of, xmax, fmt, bar_px=16, label_dx=6):
    """一组横向柱：rows = [(名字, 数值, 须线(lo, hi) 或 None)]，自上而下。先定坐标范围再画（圆角按像素算）。"""
    n = len(rows)
    ax.set_ylim(n - 0.5, -0.5)
    ax.set_xlim(0, xmax)
    ax.set_yticks(range(n))
    ax.set_yticklabels([r[0] for r in rows], fontsize=9.6)
    ax.figure.canvas.draw()
    _, dy = T._px(ax, 1.0)
    h = bar_px * ax.figure.dpi / 100.0 * dy
    for i, (name, v, spread) in enumerate(rows):
        if v is None:
            continue
        T.bar(ax, i, v, h, color_of(i), horizontal=True)
        if spread:
            T.whisker(ax, i, spread[0], spread[1], t, horizontal=True)
        tip = max(v, spread[1]) if spread else v
        ax.annotate(fmt(v), (tip, i), xytext=(label_dx, 0), textcoords="offset points", ha="left", va="center", fontsize=8.8, color=t["text1"],
                    bbox=dict(boxstyle="square,pad=0.12", facecolor=t["surface"], edgecolor="none"), zorder=7)


# ───────────────────────────── 空间 ─────────────────────────────

SPACE_METHODS = [("wholefile", "文件级\n去重"), ("fixed64k", "定长\n64K"), ("fixed16k", "定长\n16K"), ("fixed4k", "定长\n4K"), ("fastcdc", "FastCDC\n(RewindFS)")]
SPACE_CORPORA = [("linux", "Linux 源码树 × 5 个版本", "8 万个小文件，版本间少量文件有改动"),
                 ("linux-tar", "同样 5 个版本，各打成一个 tar", "一个 1.4 GB 的大文件，内容整体漂移"),
                 ("tokio", "tokio 的 20 个历史版本", "几百个源文件，跨度两年"),
                 ("edits-text", "64 MiB 文本文件的 5 次编辑", "原地改写 / 插入 / 删除 / 追加 / 头部插入")]


def fig_space_methods(d, mode):
    """同一批数据的多个版本，实际要存多少：FastCDC 对比定长分块与文件级去重（倍数越高越省）。"""
    off = (d.s.get("space") or {}).get("offline")
    if not off:
        return None
    t = T.apply(mode)
    corpora = [c for c in SPACE_CORPORA if c[0] in off]
    fig, axes = plt.subplots(1, len(corpora), figsize=(3.15 * len(corpora) + 0.6, 4.9))
    axes = [axes] if len(corpora) == 1 else list(axes)
    T.margins(fig, 0.62, 0.25, 1.62, 1.18, wspace=0.3)
    table = []
    for ax, (cid, title, sub) in zip(axes, corpora):
        ms = off[cid]["methods"]
        methods = [(k, name) for k, name in SPACE_METHODS if k in ms]
        vals = [ms[k]["overall_ratio"] for k, _ in methods]
        T.style_axis(ax, t)
        ax.set_xlim(-0.6, len(methods) - 0.4)
        ax.set_ylim(0, max(vals) * 1.17)
        ax.set_xticks(range(len(methods)))
        ax.set_xticklabels([name for _, name in methods], fontsize=8.2)
        fig.canvas.draw()
        dx, _ = T._px(ax, 1.0)
        w = 22 * fig.dpi / 100.0 * dx
        for i, ((k, name), v) in enumerate(zip(methods, vals)):
            T.bar(ax, i, v, w, t["rewind"] if k == "fastcdc" else t["native"])
            ax.annotate(f"{v:.1f}×", (i, v), xytext=(0, 3), textcoords="offset points", ha="center", va="bottom", fontsize=8.6, color=t["text1"])
            m = ms[k]
            table.append([cid, k, m["logical_bytes"], m["unique_bytes"], m["stored_bytes"], round(m["dedup_ratio"], 3), round(m["compression_ratio"], 3), round(m["overall_ratio"], 3)])
        ax.set_title(title, loc="left", fontsize=10.2, color=t["text0"], pad=22)
        ax.text(0, 1.035, sub, transform=ax.transAxes, fontsize=8.4, color=t["text2"], ha="left", va="bottom")
        ax.yaxis.set_major_formatter(plt.FuncFormatter(lambda v, _: f"{v:.0f}×" if v else "0"))
    axes[0].set_ylabel("逻辑字节数 ÷ 实际落盘字节数", fontsize=9.5)
    T.frame(fig, t, "每次保存都留一个版本，实际多占多少空间",
            "同一批数据的所有版本依次存入，去重 + LZ4 之后的总倍数（越高越省）。橙色 = RewindFS 实际使用的分块方式。",
            None, _footer(d, "space", " · 离线分析，分块器即内核所用"))
    return T.save(fig, "space-methods", mode, table, ["corpus", "method", "logical_bytes", "unique_bytes", "stored_bytes", "dedup_ratio", "compression_ratio", "overall_ratio"])


def fig_space_growth(d, mode):
    """挂载之后的实测：一个版本接一个版本写进去，逻辑大小线性增长，实际占用几乎不动。"""
    live = (d.s.get("space") or {}).get("live")
    if not live:
        return None
    t = T.apply(mode)
    panels = [(c, title) for c, title in (("linux", "Linux 源码树（每个版本整棵覆盖写入）"), ("linux-tar", "tar 包（每个版本覆盖同一个大文件）")) if c in live]
    if not panels:
        return None
    fig, axes = plt.subplots(1, len(panels), figsize=(5.4 * len(panels) + 0.4, 4.7))
    axes = [axes] if len(panels) == 1 else list(axes)
    T.margins(fig, 0.72, 1.25, 1.72, 0.92, wspace=0.42)
    series = [("logical_history_bytes", "native", "写入的逻辑字节数"), ("unique_bytes", "passthru", "去重之后"), ("store_bytes", "rewind", "数据目录实际占用")]
    table = []
    for ax, (c, title) in zip(axes, panels):
        g = live[c]["growth"]
        xs = list(range(1, len(g) + 1))
        T.style_axis(ax, t)
        top = max(p["logical_history_bytes"] for p in g) / GIB
        ends = []
        for key, color, _name in series:
            ys = [p[key] / GIB for p in g]
            ax.plot(xs, ys, color=t[color], linewidth=2.0, zorder=4)
            for x, y in zip(xs, ys):
                T.dot(ax, x, y, t[color], t, size=7.5)
            ends.append((ys[-1], f"{ys[-1]:.2f} GiB"))
        for p in g:
            table.append([c, p["version"], p["logical_history_bytes"], p["unique_bytes"], p["stored_bytes"], p["store_bytes"], p["secs"]])
        ax.set_xlim(0.7, len(g) + 0.3)
        ax.set_ylim(0, top * 1.1)
        ax.set_xticks(xs)
        ax.set_xticklabels([f"第 {x} 版" for x in xs])
        ax.set_title(title, loc="left", fontsize=10.5, color=t["text0"], pad=10)
        ax.yaxis.set_major_formatter(plt.FuncFormatter(lambda v, _: f"{v:.0f}" if v else "0"))
        ends.sort()
        last = None
        for y, text in ends:
            yy = y if last is None or y - last >= top * 0.06 else last + top * 0.06
            ax.annotate(text, (len(g), yy), xytext=(9, 0), textcoords="offset points", ha="left", va="center", fontsize=8.6, color=t["text1"], annotation_clip=False)
            last = yy
    axes[0].set_ylabel("累计字节数（GiB）", fontsize=9.5)
    fin = live[panels[0][0]]["final"]
    T.frame(fig, t, "一版接一版写进去：逻辑大小在涨，磁盘占用几乎不动",
            f"挂载后实测。{panels[0][1].split('（')[0]}写完 {live[panels[0][0]]['versions']} 个版本：逻辑 {fin['logical_history_bytes'] / GIB:.2f} GiB，"
            f"数据目录 {fin['store_bytes'] / GIB:.2f} GiB（去重 {fin['dedup_ratio']:.1f}× · LZ4 {fin['compression_ratio']:.1f}×）。",
            [(t[c], n, "line") for _k, c, n in series], _footer(d, "space"))
    return T.save(fig, "space-growth", mode, table, ["corpus", "version", "logical_history_bytes", "unique_bytes", "stored_bytes", "store_bytes", "write_secs"])


# ───────────────────────────── 时间旅行与资源 ─────────────────────────────

def fig_timetravel_scale(d, mode):
    """restore / undo / diff / 打标签的耗时随文件数的变化（双对数）。"""
    sizes = (d.s.get("timetravel") or {}).get("sizes")
    if not sizes:
        return None
    t = T.apply(mode)
    ns = sorted(int(k) for k in sizes)
    series = [("restore_all", "rewind", "恢复整棵树（rm -rf 之后）", lambda s: s["restore_all"]["ms"]),
              ("undo", "passthru", "撤销一个进程改过的 10% 的文件", lambda s: s["undo"]["ms"]),
              ("diff", "history", "与过去某一刻做 diff", lambda s: s["diff"]["ms"]),
              ("tag", "native", "打一个标签（“快照”）", lambda s: s["tag_ms"])]
    fig, ax = plt.subplots(figsize=(9.4, 4.7))
    T.margins(fig, 0.82, 3.35, 1.18, 0.92)
    T.style_axis(ax, t, grid="both")
    ax.set_xscale("log")
    ax.set_yscale("log")
    table = []
    ends = []
    lo, hi = 1e9, 0
    for key, color, name, get in series:
        pts = []
        for n in ns:
            try:
                st = get(sizes[str(n)])
            except (KeyError, TypeError):
                st = None
            if st:
                pts.append((n, st["median"], st["q1"], st["q3"]))
                table.append([key, n, st["median"], st["q1"], st["q3"], st["n"]])
        if not pts:
            continue
        ax.plot([p[0] for p in pts], [p[1] for p in pts], color=t[color], linewidth=2.0, zorder=4)
        for n, y, q1, q3 in pts:
            T.dot(ax, n, y, t[color], t, size=8)
        ends.append((pts[-1][1], name))
        lo, hi = min(lo, min(p[1] for p in pts)), max(hi, max(p[1] for p in pts))
    ax.set_xlim(ns[0] * 0.7, ns[-1] * 1.45)
    ax.set_ylim(lo * 0.55, hi * 2.2)
    ax.set_xticks(ns)
    ax.set_xticklabels([f"{n:,}" for n in ns])
    ax.minorticks_off()
    yt = [y for y in (1, 3, 10, 30, 100, 300, 1000, 3000, 10000) if lo * 0.55 <= y <= hi * 2.2]
    ax.set_yticks(yt)
    ax.set_yticklabels([f"{y:,} ms" if y < 1000 else f"{y / 1000:g} s" for y in yt])
    ax.set_xlabel("目录树里的文件数（每个 4 KiB；对数刻度）", fontsize=9.5)
    # 线尾直接标名字和数值（对数轴上按比例避让）
    ends.sort()
    last = None
    for y, name in ends:
        yy = y if last is None or y / last >= 1.75 else last * 1.75
        value = f"{y / 1000:.1f} s" if y >= 1000 else (f"{y:,.0f} ms" if y >= 10 else f"{y:.1f} ms")
        ax.annotate(f"{name} · {value}", (ns[-1], yy), xytext=(11, 0), textcoords="offset points", ha="left", va="center", fontsize=8.6, color=t["text1"],
                    annotation_clip=False)
        last = yy
    big = sizes[str(ns[-1])].get("restore_all") or {}
    T.frame(fig, t, "回到过去要多久",
            f"恢复 {big.get('restored_files', 0):,} 个文件约 {big.get('ms', {}).get('median', 0) / 1000:.1f} 秒，新写入的数据 {big.get('new_data_bytes', 0)} 字节：恢复只是让目录项重新指向已有的版本。各点为中位数。"
            if big else None, None, _footer(d, "timetravel", " · 点 = 中位数（含客户端启动约 3 ms）"))
    return T.save(fig, "timetravel-scale", mode, table, ["operation", "files", "median_ms", "q1_ms", "q3_ms", "n"])


def fig_resources_scale(d, mode):
    """守护进程的常驻内存、日志大小、挂载耗时随文件数的变化：三个小面板，各用各的纵轴。"""
    sizes = (d.s.get("timetravel") or {}).get("sizes")
    if not sizes:
        return None
    t = T.apply(mode)
    ns = sorted(int(k) for k in sizes)
    panels = [("守护进程常驻内存（MiB）", lambda s: s["build"]["daemon_rss_mb"], lambda v: f"{v:,.0f}"),
              ("事务日志大小（MiB）", lambda s: s["build"]["journal_bytes"] / 2 ** 20, lambda v: f"{v:.1f}"),
              ("kill -9 之后重新挂载（秒）", lambda s: s["remount"]["mount_after_kill9_secs"], lambda v: f"{v:.2f}")]
    fig, axes = plt.subplots(1, 3, figsize=(10.6, 4.3))
    T.margins(fig, 0.62, 0.5, 1.5, 0.92, wspace=0.4)
    table = []
    for ax, (title, get, fmt) in zip(axes, panels):
        ys = []
        for n in ns:
            try:
                ys.append(get(sizes[str(n)]))
            except (KeyError, TypeError):
                ys.append(None)
        pts = [(i, y) for i, y in enumerate(ys) if y is not None]
        T.style_axis(ax, t, grid="both")
        ax.set_xscale("log")
        ax.set_yscale("log")
        if pts:
            ax.plot([ns[p[0]] for p in pts], [p[1] for p in pts], color=t["rewind"], linewidth=2.0, zorder=4)
            for i, y in pts:
                T.dot(ax, ns[i], y, t["rewind"], t, size=8)
                ax.annotate(fmt(y), (ns[i], y), xytext=(-2, 9), textcoords="offset points", ha="right", va="bottom", fontsize=8.6, color=t["text1"])
                table.append([title, ns[i], y])
            lo, hi = min(p[1] for p in pts), max(p[1] for p in pts)
            ax.set_ylim(lo / 2.2, hi * 2.4)
        ax.set_xlim(ns[0] * 0.5, ns[-1] * 1.6)
        ax.set_xticks(ns)
        ax.set_xticklabels([f"{n:,}" for n in ns])
        ax.minorticks_off()
        ax.set_xlabel("文件数（对数刻度）", fontsize=9.5)
        ax.set_title(title, loc="left", fontsize=10.3, color=t["text0"], pad=10)
        ax.yaxis.set_major_formatter(plt.FuncFormatter(lambda v, _: f"{v:g}"))
    res = d.s.get("resources") or {}
    sub = "元数据全部常驻内存，这是设计上的取舍。"
    if res.get("rss_bytes_per_file"):
        sub += f"按最小与最大规模之差估算，每多一个 4 KiB 的文件约多占 {res['rss_bytes_per_file'] / 1024:.1f} KiB 内存（含块缓存里的内容）。"
    T.frame(fig, t, "它自己要多少资源", sub, None, _footer(d, "timetravel"))
    return T.save(fig, "resources-scale", mode, table, ["panel", "files", "value"])


# ───────────────────────────── Guardian ─────────────────────────────

SCOPE_NAME = {"job": "这条命令", "enclosing-job": "外层的脚本 / shell", "login-session": "整个登录会话"}


def fig_guardian_detect(d, mode):
    """各种改写形态下，Guardian 在几个文件之后把写入拦住；拦不住的如实标出。"""
    det = (d.s.get("guardian") or {}).get("detect")
    if not det:
        return None
    t = T.apply(mode)
    forms = det["forms"]
    rows, table = [], []
    for f in forms:
        ok = f["detected"] == f["trials"]
        st = f["files_overwritten_before_denial"] if ok else f["files_overwritten"]
        rows.append((f["what"], st and st["median"], (st["min"], st["max"]) if st and st["min"] != st["max"] else None))
        table.append([f["form"], f["what"], f["trials"], f["detected"], st and st["median"], st and st["min"], st and st["max"],
                      (f.get("ms_to_denial") or {}).get("median"), f.get("alert_scope") if isinstance(f.get("alert_scope"), str) else "", f["files_lost_after_recovery"]])
    fig, ax = plt.subplots(figsize=(11.6, 0.41 * len(rows) + 2.6))
    T.margins(fig, 3.35, 4.45, 1.72, 0.95)
    T.style_axis(ax, t, grid="x")
    ax.xaxis.set_major_locator(plt.MaxNLocator(integer=True, nbins=8))
    xmax = max(r[2][1] if r[2] else (r[1] or 0) for r in rows) * 1.12
    detected = [f["detected"] == f["trials"] for f in forms]
    _hbar_rows(ax, t, rows, lambda i: t["rewind"] if detected[i] else t["native"], xmax, lambda v: f"{v:g} 个")
    ax.set_xlabel("写入被拦住（或负载结束）之前，已经被改写的文件数", fontsize=9.5)
    ax.axvline(5, color=t["text2"], linewidth=1.0, zorder=2)
    ax.annotate("至少 5 个不同的文件才触发", (5, -0.5), xytext=(4, 9), textcoords="offset points", ha="left", va="bottom", fontsize=8.2, color=t["text2"], annotation_clip=False)
    # 右侧两列文字：告警落在哪一层、最终丢失
    for i, f in enumerate(forms):
        scope = f.get("alert_scope")
        if detected[i]:
            ms = (f.get("ms_to_denial") or {}).get("median")
            when = "" if ms is None else (f" · {ms:,.0f} ms" if ms < 1000 else f" · {ms / 1000:.1f} s")
            if not isinstance(scope, str):      # 各次试验落在不同的层：取次数最多的那一层
                cnt = f.get("alert_scope_counts") or {}
                scope = max(cnt, key=cnt.get) if cnt else None
            left = f"● 拦住：冻结{SCOPE_NAME.get(scope, '?')}{when}"
            color = t["good"]
        else:
            left = "▲ 没有触发告警"
            color = t["warn"]
        ax.annotate(left[0], (1.02, i), xycoords=("axes fraction", "data"), ha="left", va="center", fontsize=9, color=color, annotation_clip=False)
        ax.annotate(left[1:], (1.045, i), xycoords=("axes fraction", "data"), ha="left", va="center", fontsize=8.6, color=t["text1"], annotation_clip=False)
        ax.annotate(f"恢复后丢失 {f['files_lost_after_recovery']}", (1.78, i), xycoords=("axes fraction", "data"), ha="left", va="center", fontsize=8.6,
                    color=t["text1"], annotation_clip=False)
    never = det["forms_never_detected"]
    T.frame(fig, t, "批量覆写在几个文件之后被拦住",
            f"合成负载把 {forms[0]['files_available']} 个测试文件覆写成随机字节，{det['forms_total']} 种形态各做若干次，每次用全新的挂载。"
            f"{det['forms_always_detected']} 种每次都被拦住；" + (f"{len(never)} 种没有触发（灰色），但全部可以事后恢复。" if never else "没有漏掉的。"),
            [(t["rewind"], "被拦住之前已改写的文件数（中位数，细线 = 最小–最大）", "bar"), (t["native"], "没有触发告警：负载改写了它想改的全部文件", "bar")],
            _footer(d, "guardian"))
    return T.save(fig, "guardian-detect", mode, table,
                  ["form", "description", "trials", "detected", "files_median", "files_min", "files_max", "ms_to_denial_median", "alert_scope", "files_lost_after_recovery"])


BENIGN_NAMES = {
    "untar": "解包内核源码树（8 万个文件）、打包、find、rm -rf",
    "git": "git：建库、两次提交、来回 checkout、repack",
    "cargo": "cargo build（48 个模块的工程）",
    "sqlite": "sqlite：两种日志模式下的批量事务",
    "cp": "cp -a、grep、rm -rf（9 千个文件）",
    "gzip": "gzip -r：逐个压缩并删除原文件，再全部解压",
    "sed": "sed -i：9 千个文件的批量原地替换",
    "targz": "tar czf：反复覆盖同一个压缩包",
    "tempfiles": "写出 2000 个随机内容的临时文件，再删除",
    "prealloc-fill": "先预分配、再填入高熵数据（下载工具的做法）",
    "log-rotate": "清空 60 个日志文件后继续追加",
    "regen-binaries": "原地重新生成 24 个无格式的高熵文件，连做 2 轮",
}


def fig_guardian_benign(d, mode):
    """良性负载有没有被误报：一张状态清单（每行：负载、经过文件系统的变更操作数、结论）。"""
    ben = (d.s.get("guardian") or {}).get("benign")
    if not ben:
        return None
    t = T.apply(mode)
    ws = ben["workloads"]
    fig, ax = plt.subplots(figsize=(9.6, 0.36 * len(ws) + 2.25))
    T.margins(fig, 0.42, 0.3, 1.38, 0.5)
    ax.set_axis_off()
    ax.set_xlim(0, 1)
    ax.set_ylim(len(ws) - 0.4, -1.0)
    for x, name, ha in [(0.0, "负载", "left"), (0.59, "变更操作数", "right"), (0.635, "结论", "left")]:
        ax.text(x, -0.75, name, fontsize=8.8, color=t["text2"], ha=ha, va="center")
    ax.plot([0, 1], [-0.42, -0.42], color=t["axis"], linewidth=0.8)
    table = []
    for i, w in enumerate(ws):
        ax.text(0.0, i, BENIGN_NAMES.get(w["workload"], w["what"] or w["workload"]), fontsize=9.2, color=t["text0"], ha="left", va="center")
        ax.text(0.59, i, f"{w['ops']:,}" if w.get("ops") is not None else "–", fontsize=9.2, color=t["text1"], ha="right", va="center")
        if w["false_alarm"]:
            mark, color, text = "✕", t["bad"], "误报" + (f"：第 {w['alert_files']} 个文件处被冻结" if w.get("alert_files") else "：被判为批量高熵改写")
        else:
            mark, color, text = "●", t["good"], "未告警" + ("（有一条“批量删除”提示，不冻结）" if w.get("mass_delete_hints") else "")
        ax.text(0.635, i, mark, fontsize=9.5, color=color, ha="left", va="center")
        ax.text(0.66, i, text, fontsize=9.0, color=t["text1"], ha="left", va="center")
        table.append([w["workload"], BENIGN_NAMES.get(w["workload"], w["what"]), w.get("ops"), w["false_alarm"], w.get("mass_delete_hints"), w.get("error") or ""])
    fa = ben["false_alarms"]
    T.frame(fig, t, "正常使用会不会被误伤",
            f"{ben['total']} 种良性负载在开启 Guardian 的挂载点上各跑一遍（共 {ben['operations_total']:,} 次变更操作）：" +
            (f"{len(fa)} 种被误报，其余 {ben['total'] - len(fa)} 种未告警。" if fa else "没有一种被误报。"),
            None, _footer(d, "guardian"))
    return T.save(fig, "guardian-benign", mode, table, ["workload", "description", "ops", "false_alarm", "mass_delete_hints", "error"])


# ───────────────────────────── 真实工具负载 ─────────────────────────────

REAL_NAMES = {"untar": "解包内核源码\n（8 万个文件）", "git": "git 提交 / 切换", "cargo": "cargo build", "sqlite": "sqlite 事务", "cp": "cp -a / grep / rm -rf"}


def fig_realworld(d, mode):
    """真实工具的墙上时间：相对原生文件系统的倍数（1× = 一样快）。"""
    rw = d.s.get("realworld")
    if not rw or not rw.get("ratios"):
        return None
    t = T.apply(mode)
    order = [w for w in REAL_NAMES if w in rw["ratios"]]
    kinds = ["native", "passthru", "rewind"]
    fig, ax = plt.subplots(figsize=(10.4, 5.1))
    T.margins(fig, 0.78, 0.3, 1.72, 1.3)
    T.style_axis(ax, t)
    vals, table = {}, []
    for w in order:
        r = rw["ratios"][w]
        vals[(w, "native")] = 1.0
        vals[(w, "passthru")] = r.get("passthru_over_native")
        vals[(w, "rewind")] = r.get("rewind_over_native")
        table.append([w, r["native_secs"], r.get("passthru_secs"), r["rewind_secs"], r.get("passthru_over_native"), r.get("rewind_over_native")])
    top = max(v for v in vals.values() if v)
    ax.set_xlim(-0.6, len(order) - 0.4)
    ax.set_ylim(0, top * 1.18)
    ax.set_xticks(range(len(order)))
    ax.set_xticklabels([REAL_NAMES[w] for w in order], fontsize=9.2)
    fig.canvas.draw()
    dx, _ = T._px(ax, 1.0)
    scale = fig.dpi / 100.0
    w_bar, gap = 22 * scale * dx, 2 * scale * dx
    for gi, w in enumerate(order):
        present = [k for k in kinds if vals.get((w, k))]
        for si, k in enumerate(present):
            x = gi + (si - (len(present) - 1) / 2) * (w_bar + gap)
            v = vals[(w, k)]
            T.bar(ax, x, v, w_bar, t[k])
            # 有选择地标注：RewindFS 总是标；透传只在与 RewindFS 拉开距离时标（否则两个数字叠在一起），其余见下方的秒数
            far = (vals.get((w, "rewind")) or 0) - v >= top * 0.07
            if k == "rewind" or (k == "passthru" and far):
                ax.annotate(f"{v:.1f}×", (x, v), xytext=(0, 3), textcoords="offset points", ha="center", va="bottom", fontsize=8.6, color=t["text1"])
        secs = rw["ratios"][w]
        parts = [f"{secs['native_secs']:.1f}"] + ([f"{secs['passthru_secs']:.1f}"] if secs.get("passthru_secs") else []) + [f"{secs['rewind_secs']:.1f}"]
        ax.annotate(" / ".join(parts) + " 秒", (gi, 0), xytext=(0, -46), textcoords="offset points", ha="center", va="top", fontsize=8.4, color=t["text2"],
                    annotation_clip=False)
    ax.set_xlabel("每组下方的三个数：原生 / 纯 FUSE 透传 / RewindFS 的墙上时间（中位数）", fontsize=8.8, labelpad=34)
    ax.yaxis.set_major_formatter(plt.FuncFormatter(lambda v, _: f"{v:g}×"))
    ax.set_ylabel("墙上时间 ÷ 原生文件系统", fontsize=9.5)
    names = {"native": "原生（tmpfs）= 1×", "passthru": "纯 FUSE 透传", "rewind": "RewindFS"}
    T.frame(fig, t, "真实工具跑起来慢多少",
            "每个负载在三类对象上各跑若干次，取墙上时间的中位数；结果的正确性逐项核对（目录树、git 提交哈希、程序输出、sqlite 查询）。",
            [(t[k], names[k], "bar") for k in kinds], _footer(d, "realworld"))
    return T.save(fig, "realworld-overview", mode, table, ["workload", "native_secs", "passthru_secs", "rewind_secs", "passthru_over_native", "rewind_over_native"])


# ───────────────────────────── 线程数与调频 ─────────────────────────────

def fig_threads(d, mode):
    """调度提示开 / 关 × 事件循环线程数：三个小面板（工作线程所在核心的频率、单路顺序读、8 路随机读），各用各的纵轴。

    只画 RewindFS：实线 = 提示开（M2.5 起的默认行为），灰线 = 提示关（M2.4 及以前），◇ = 提示关、8 个线程绑在 2 个核上的对照。
    透传对照组的数字在报告的表里（它每个请求只做一次内存拷贝，对频率不敏感）。
    """
    th = d.s.get("threads")
    rw = (th or {}).get("rewind")
    if not rw:
        return None
    t = T.apply(mode)
    order = th["order"]
    on = [c for c in order if c.startswith("b") and c in rw]
    off = [c for c in order if c.startswith("p") and "@" not in c and c in rw]
    ctrl = [c for c in order if "@" in c and c in rw]
    if not on or not off:
        return None
    workers = sorted({rw[c]["workers"] for c in on + off})
    xpos = {w: float(i) for i, w in enumerate(workers)}
    xc = len(workers) + 0.3
    panels = [("单路读期间，工作线程所在核心的频率（MHz）", "seqread_1", "freq_mhz", 1.0),
              ("单路顺序读（MiB/s）", "seqread_1", "value", 1.0),
              ("8 路 4 KiB 随机读（千次/秒）", "randread_par", "value", 1e-3)]

    def get(c, op, field, scale):
        e = (rw.get(c) or {}).get(op) or {}
        v = e.get(field)
        v = v.get("median") if isinstance(v, dict) else v
        return None if v is None else v * scale

    fig, axes = plt.subplots(1, 3, figsize=(12.4, 4.7))
    T.margins(fig, 0.62, 0.5, 1.62, 1.0, wspace=0.3)
    table = []
    series = [("on", on, t["rewind"], "调度提示开"), ("off", off, t["native"], "调度提示关")]
    for ax, (title, op, field, scale) in zip(axes, panels):
        T.style_axis(ax, t)
        vals = [v for c in on + off + ctrl for v in [get(c, op, field, scale)] if v is not None]
        top = max(vals) if vals else 1
        ax.set_ylim(0, top * 1.2)
        ax.set_xlim(-0.5, (xc if ctrl else len(workers) - 1) + 0.6)
        ends = {}
        for key, cs, color, _name in series:
            pts = [(xpos[rw[c]["workers"]], get(c, op, field, scale), rw[c]["workers"]) for c in cs]
            pts = [q for q in pts if q[1] is not None]
            ax.plot([q[0] for q in pts], [q[1] for q in pts], color=color, linewidth=2.0, zorder=4 if key == "on" else 3)
            for x_, y, _w in pts:
                T.dot(ax, x_, y, color, t, size=8)
            ends[key] = {w: y for _x, y, w in pts}
        for c in ctrl:
            y = get(c, op, field, scale)
            if y is not None:
                ax.plot([xc], [y], marker="D", markersize=7.5, markerfacecolor=t["surface"], markeredgecolor=t["native"], markeredgewidth=2.0, linestyle="none", zorder=6)
                ax.annotate(f"{y:,.0f}", (xc, y), xytext=(0, 9), textcoords="offset points", ha="center", va="bottom", fontsize=8.5, color=t["text1"],
                            bbox=dict(boxstyle="square,pad=0.1", facecolor=t["surface"], edgecolor="none"), zorder=7)
        # 有选择地标数值：默认线程数（8）处的两个点，上方的标在上面、下方的标在下面
        w0 = 8 if 8 in xpos else workers[-1]
        a_, b_ = ends["on"].get(w0), ends["off"].get(w0)
        for y, other in ((a_, b_), (b_, a_)):
            if y is None:
                continue
            up = other is None or y >= other
            ax.annotate(f"{y:,.0f}", (xpos[w0], y), xytext=(0, 8 if up else -9), textcoords="offset points", ha="center", va="bottom" if up else "top", fontsize=8.5,
                        color=t["text1"], bbox=dict(boxstyle="square,pad=0.1", facecolor=t["surface"], edgecolor="none"), zorder=7)
        for key, cs, _color, _name in series:
            for c in cs:
                table.append([title, key, c, rw[c]["workers"], get(c, op, field, 1.0)])
        for c in ctrl:
            table.append([title, "off, pinned", c, rw[c]["workers"], get(c, op, field, 1.0)])
        ticks = [xpos[w] for w in workers] + ([xc] if ctrl else [])
        labels = [f"{w}\n（默认）" if w == 8 else str(w) for w in workers] + ([f"{rw[ctrl[0]]['workers']} ◇\n绑在 {len(rw[ctrl[0]].get('pinned_cpus') or [])} 个核上"] if ctrl else [])
        ax.set_xticks(ticks)
        ax.set_xticklabels(labels, fontsize=9.0)
        ax.set_xlabel("事件循环线程数", fontsize=9.3)
        ax.set_title(title, loc="left", fontsize=10.3, color=t["text0"], pad=10)
        ax.yaxis.set_major_formatter(plt.FuncFormatter(lambda v, _: f"{v:,.0f}"))
    f = ((th.get("findings") or {}).get("rewind") or {})
    h = (f.get("hint") or {}).get("seqread_1")
    fq = f.get("freq_mhz_single_read") or {}
    sub = "RewindFS，内存组，重新挂载后首次访问。"
    if h and fq.get("on") and fq.get("off"):
        sub += f"默认的 8 个线程下，加上调度提示：核心频率 {fq['off']:,.0f} → {fq['on']:,.0f} MHz，单路顺序读 {h['off']:,.0f} → {h['on']:,.0f} MiB/s。"
    gov = "、".join((th.get("cpufreq") or {}).get("governors") or {}) or "?"
    T.frame(fig, t, "同样的代码，跑在多高的频率上", sub,
            [(t["rewind"], "调度提示开（M2.5 起默认）", "line"), (t["native"], "调度提示关（M2.4 及以前）", "line")],
            _footer(d, "threads", f" · 调频策略 {gov} · 点 = 中位数，◇ = 对照（提示关，线程数不变，只限制核数）"))
    return T.save(fig, "threads-tradeoff", mode, table, ["panel", "hint", "config", "workers", "value"])


FIGS = {
    "threads-tradeoff": fig_threads,
    "space-methods": fig_space_methods,
    "space-growth": fig_space_growth,
    "timetravel-scale": fig_timetravel_scale,
    "resources-scale": fig_resources_scale,
    "guardian-detect": fig_guardian_detect,
    "guardian-benign": fig_guardian_benign,
    "realworld-overview": fig_realworld,
}

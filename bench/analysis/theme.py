"""评测图表的统一主题：配色、字体、标记规格、保存规则。

配色来自 docs/BRAND.md，并按 dataviz 方法做了两件事（细节与校验输出见 bench/README.md）：

1. **语义不变**：橙 = RewindFS / 现在，青 = 过去 / 历史，绿 = 完好 / 恢复，红 = 违规 / 攻击，
   黄 = 修改 / 警告，紫 = 进程（这里用于“纯 FUSE 透传”这个用户态进程对照组）。
   原生文件系统是“背景基线”，用退后的中性灰（强调型配色：一个强调色 + 灰）。
2. **深色主题的标记色做了明度吸附**：BRAND 深色主题的强调色是给界面文字 / 按钮用的，
   OKLCH 明度在 0.68–0.86，直接画成大面积的柱和线会发光、彼此难分；按 dataviz 的明度带
   （深色 0.48–0.67）把明度收进带内、**色相与色度不变**（analysis/snap_palette.py）。
   浅色主题的品牌色本来就在带内（0.43–0.77），原样使用。

校验（dataviz 的 validate_palette.js，对着各自的图表底色）：
  三方对比 灰 / 紫 / 橙：两两 CVD ΔE ≥ 12.9（深）/ 14.5（浅），常规视觉 ΔE ≥ 17.2，对底色对比度 ≥ 3:1
  历史 / 现在 青 / 橙：CVD ΔE 19.4 / 19.8
  四系列 橙 / 青 / 紫 / 绿（按此顺序相邻）：最差相邻 CVD ΔE 9.9 / 16.0
  绿 ↔ 红 在红绿色弱下只有 ΔE 3.6 / 5.6 —— 所以凡是同时出现绿和红的图，一律配文字标签，
  不靠颜色单独表达“完好 / 违规”。
"""
import csv
import os

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402
from matplotlib.patches import PathPatch  # noqa: E402
from matplotlib.path import Path  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
BENCH = os.path.dirname(HERE)
FIGDIR = os.path.join(BENCH, "figures")

THEMES = {
    "dark": {
        "surface": "#111729",      # BRAND --bg-1：图表自带“卡片”底色，叠在 --bg-0 的页面上就是一张面板
        "text0": "#EEF2FF", "text1": "#A9B4D0", "text2": "#6B789C",
        "grid": "#222B45", "axis": "#2A3350",
        "native": "#5F6C8F", "passthru": "#9080F2", "rewind": "#E96626",
        "history": "#07A6B8", "good": "#0BAF73", "bad": "#FA4866", "warn": "#BC8A04",
        "rewind_wash": "#E9662622",
    },
    "light": {
        "surface": "#FFFFFF",
        "text0": "#111827", "text1": "#4B5563", "text2": "#6B7280",
        "grid": "#E8EBF2", "axis": "#D5DAE5",
        "native": "#5B6475", "passthru": "#6D5AE6", "rewind": "#E85D1F",
        "history": "#0E9FB5", "good": "#12A66A", "bad": "#E11D48", "warn": "#D99A00",
        "rewind_wash": "#E85D1F22",
    },
}

# 被测对象 → (颜色角色, 图例名)
SERIES = {
    "native": ("native", "原生文件系统"),
    "passthru": ("passthru", "纯 FUSE 透传"),
    "rewind": ("rewind", "RewindFS"),
}
KIND_OF = {"tmpfs": "native", "ext4-nvme": "native", "passthru-tmpfs": "passthru", "passthru-nvme": "passthru",
           "rewind-tmpfs": "rewind", "rewind-nvme": "rewind"}

FONT_SANS = ["Microsoft YaHei", "Noto Sans SC", "Segoe UI", "DejaVu Sans"]
FONT_MONO = ["Cascadia Code", "Consolas", "DejaVu Sans Mono"]


def apply(mode):
    """设置 matplotlib 全局样式，返回该模式的颜色表。"""
    t = THEMES[mode]
    plt.rcParams.update({
        "font.family": FONT_SANS, "font.size": 10.5,
        "axes.unicode_minus": False,
        "text.color": t["text0"], "axes.labelcolor": t["text1"],
        "xtick.color": t["text2"], "ytick.color": t["text2"],
        "xtick.labelcolor": t["text1"], "ytick.labelcolor": t["text1"],
        "xtick.labelsize": 9.5, "ytick.labelsize": 9.5,
        "axes.edgecolor": t["axis"], "axes.linewidth": 0.8,
        "axes.facecolor": t["surface"], "figure.facecolor": t["surface"], "savefig.facecolor": t["surface"],
        "axes.grid": False, "grid.color": t["grid"], "grid.linewidth": 0.8, "grid.linestyle": "-",
        "axes.spines.top": False, "axes.spines.right": False,
        "xtick.major.size": 0, "ytick.major.size": 0, "xtick.major.pad": 6, "ytick.major.pad": 6,
        "legend.frameon": False, "legend.fontsize": 9.5,
        "lines.linewidth": 2.0, "lines.solid_capstyle": "round", "lines.solid_joinstyle": "round",
        "svg.fonttype": "path",        # 文字转成路径：任何地方打开都一样，不依赖字体
        "figure.dpi": 100, "savefig.dpi": 200,
    })
    return t


def style_axis(ax, t, grid="y"):
    """退后的坐标轴：只留一条基线，网格是实线细线。"""
    ax.set_axisbelow(True)
    for side in ("top", "right"):
        ax.spines[side].set_visible(False)
    if grid == "y":
        ax.yaxis.grid(True)
        ax.spines["left"].set_visible(False)
    elif grid == "x":
        ax.xaxis.grid(True)
        ax.spines["bottom"].set_visible(False)
    elif grid == "both":
        ax.yaxis.grid(True)
        ax.xaxis.grid(True)


def _px(ax, n=1.0):
    """n 个设备像素在数据坐标系里的 (dx, dy)。"""
    inv = ax.transData.inverted()
    p0 = inv.transform((0, 0))
    p1 = inv.transform((n, n))
    return abs(p1[0] - p0[0]), abs(p1[1] - p0[1])


def bar(ax, x, h, w, color, base=0.0, horizontal=False, radius_px=4.0, zorder=3):
    """一根柱：数据端 4px 圆角、基线端直角（dataviz 的柱规格）。

    必须在坐标范围确定之后调用（圆角半径按像素换算成数据坐标）。
    """
    if h is None or h != h:
        return None
    ax.figure.canvas.draw_idle()
    dx, dy = _px(ax, radius_px * ax.figure.dpi / 100.0)
    if horizontal:
        y0, y1 = x - w / 2, x + w / 2
        x0, x1 = base, base + h
        r_x, r_y = min(dx, abs(h)), min(dy, w / 2)
        sgn = 1 if h >= 0 else -1
        verts = [(x0, y0), (x1 - sgn * r_x, y0), (x1, y0), (x1, y0 + r_y), (x1, y1 - r_y), (x1, y1), (x1 - sgn * r_x, y1), (x0, y1), (x0, y0)]
        codes = [Path.MOVETO, Path.LINETO, Path.CURVE3, Path.CURVE3, Path.LINETO, Path.CURVE3, Path.CURVE3, Path.LINETO, Path.CLOSEPOLY]
    else:
        x0, x1 = x - w / 2, x + w / 2
        y0, y1 = base, base + h
        r_x, r_y = min(dx, w / 2), min(dy, abs(h))
        sgn = 1 if h >= 0 else -1
        verts = [(x0, y0), (x0, y1 - sgn * r_y), (x0, y1), (x0 + r_x, y1), (x1 - r_x, y1), (x1, y1), (x1, y1 - sgn * r_y), (x1, y0), (x0, y0)]
        codes = [Path.MOVETO, Path.LINETO, Path.CURVE3, Path.CURVE3, Path.LINETO, Path.CURVE3, Path.CURVE3, Path.LINETO, Path.CLOSEPOLY]
    p = PathPatch(Path(verts, codes), facecolor=color, edgecolor="none", linewidth=0, zorder=zorder)
    ax.add_patch(p)
    return p


def whisker(ax, x, lo, hi, t, horizontal=False):
    """四分位距：一条细线（文字次级色），不加横帽。"""
    if lo is None or hi is None or lo == hi:
        return
    if horizontal:
        ax.plot([lo, hi], [x, x], color=t["text1"], linewidth=1.1, zorder=5, solid_capstyle="butt")
    else:
        ax.plot([x, x], [lo, hi], color=t["text1"], linewidth=1.1, zorder=5, solid_capstyle="butt")


def dot(ax, x, y, color, t, size=8.5, zorder=6):
    """圆点标记：≥ 8px，带 2px 的底色描边环（与线或别的点重叠时仍然可辨）。"""
    ax.plot([x], [y], marker="o", markersize=size, markerfacecolor=color, markeredgecolor=t["surface"], markeredgewidth=1.6,
            linestyle="none", zorder=zorder)


def legend(ax_or_fig, t, entries, loc="upper left", ncol=None, **kw):
    """图例：色块 + 文字（文字用文字色，不用系列色）。entries = [(颜色, 名字, 'bar'|'line'|'dot')]。"""
    from matplotlib.lines import Line2D
    from matplotlib.patches import Patch
    handles = []
    for color, name, kind in entries:
        if kind == "bar":
            handles.append(Patch(facecolor=color, edgecolor="none", label=name))
        elif kind == "line":
            handles.append(Line2D([0], [0], color=color, linewidth=2.2, marker="o", markersize=6.5, markerfacecolor=color,
                                  markeredgecolor=t["surface"], markeredgewidth=1.2, label=name))
        else:
            handles.append(Line2D([0], [0], color="none", marker="o", markersize=8, markerfacecolor=color,
                                  markeredgecolor=t["surface"], markeredgewidth=1.4, label=name))
    leg = ax_or_fig.legend(handles=handles, loc=loc, ncol=ncol or len(handles), handlelength=1.2, handleheight=0.9,
                           columnspacing=1.6, handletextpad=0.5, borderaxespad=0.0, labelcolor=t["text1"], **kw)
    return leg


# ── 版式：标题区与页脚的位置一律按英寸算，图的高度怎么变都不会挤在一起 ──
HEAD_TITLE, HEAD_SUB, HEAD_LEGEND = 0.34, 0.68, 1.02   # 距上边缘（英寸）
LEFT_IN = 0.42


def frame(fig, t, title, subtitle=None, legend_entries=None, footer=None):
    """左对齐的标题 + 说明性副标题 + 图例。返回图例下方的可用上边界（英寸）。

    图里不印“数据来源 / 测试机 / 版本”这类页脚小字（footer 参数保留只为兼容调用处，不再绘制）：
    出处与测试条件写在评测报告的正文里。
    """
    w, h = fig.get_size_inches()
    x = LEFT_IN / w
    fig.text(x, 1 - HEAD_TITLE / h, title, fontsize=14.5, fontweight="bold", color=t["text0"], ha="left", va="center")
    used = HEAD_TITLE + 0.2
    if subtitle:
        fig.text(x, 1 - HEAD_SUB / h, subtitle, fontsize=9.8, color=t["text1"], ha="left", va="center")
        used = HEAD_SUB + 0.18
    if legend_entries:
        y = HEAD_LEGEND if subtitle else HEAD_SUB
        legend(fig, t, legend_entries, loc="center left", bbox_to_anchor=(x, 1 - y / h))
        used = y + 0.2
    return used


def margins(fig, left, right, top, bottom, wspace=None, hspace=None):
    """按英寸设置绘图区四周的留白。"""
    w, h = fig.get_size_inches()
    kw = {}
    if wspace is not None:
        kw["wspace"] = wspace
    if hspace is not None:
        kw["hspace"] = hspace
    fig.subplots_adjust(left=left / w, right=1 - right / w, top=1 - top / h, bottom=bottom / h, **kw)


def fmt_num(v, digits=3):
    """紧凑的数字：1284 → 1,284；12900 → 12.9K；4.2e6 → 4.2M。"""
    if v is None or v != v:
        return "–"
    a = abs(v)
    if a >= 1e9:
        return f"{v / 1e9:.{max(0, digits - 2)}f}G".replace(".0G", "G")
    if a >= 1e6:
        return f"{v / 1e6:.1f}M".replace(".0M", "M")
    if a >= 1e4:
        return f"{v / 1e3:.1f}K".replace(".0K", "K")
    if a >= 99.95:      # 99.96 不要写成 “100.0”
        return f"{v:,.0f}"
    if a >= 9.995:
        return f"{v:.1f}"
    return f"{v:.2f}"


FOOT_STRIP_IN = 0.20       # 原页脚所占的高度（英寸）


def save(fig, fig_id, mode, table=None, header=None):
    """保存为 <id>.<mode>.svg / .png；浅色模式下顺带写出该图的数据表（figures/data/<id>.csv）。"""
    os.makedirs(FIGDIR, exist_ok=True)
    base = os.path.join(FIGDIR, f"{fig_id}.{mode}")
    # 各图的下边距原先给页脚留了位置；页脚不画了，把那一条裁掉
    from matplotlib.transforms import Bbox
    w, h = fig.get_size_inches()
    box = Bbox.from_extents(0, FOOT_STRIP_IN, w, h)
    fig.savefig(base + ".svg", bbox_inches=box)
    fig.savefig(base + ".png", dpi=200, bbox_inches=box)
    plt.close(fig)
    if table is not None and mode == "light":
        os.makedirs(os.path.join(FIGDIR, "data"), exist_ok=True)
        with open(os.path.join(FIGDIR, "data", fig_id + ".csv"), "w", newline="", encoding="utf-8-sig") as f:
            w = csv.writer(f)
            if header:
                w.writerow(header)
            w.writerows(table)
    return base

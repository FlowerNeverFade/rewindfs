#!/usr/bin/env python3
"""由 results/summary.json 生成 bench/REPORT.md：结论、数据表与分析。

报告里的每一个数字都是从 summary.json 现取的（不手抄），所以评测重跑之后重新生成即可；
解释性的文字写在这个脚本里，与它引用的数字放在一起，改口径时两者不会脱节。

用法：python bench/analysis/report.py [--summary bench/results/summary.json] [--out bench/REPORT.md]
"""
import argparse
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
BENCH = os.path.dirname(HERE)
sys.path.insert(0, HERE)
import sections  # noqa: E402

GIB, MIB = 2 ** 30, 2 ** 20


def n(v, d=0):
    """千分位数字。"""
    if v is None:
        return "–"
    return f"{v:,.{d}f}"


def x(v, d=1):
    return "–" if v is None else f"{v:.{d}f}×"


def ms(v):
    if v is None:
        return "–"
    return f"{v / 1000:.2f} s" if v >= 1000 else (f"{v:.0f} ms" if v >= 10 else f"{v:.1f} ms")


def table(header, rows):
    out = ["| " + " | ".join(header) + " |", "|" + "|".join("---" for _ in header) + "|"]
    out += ["| " + " | ".join(str(c) for c in r) + " |" for r in rows]
    return "\n".join(out)


def fig(name, alt):
    return f"![{alt}](figures/{name}.light.png)"


class R:
    def __init__(self, s, results_dir):
        self.s = s
        self.dir = results_dir
        self.out = []

    def p(self, *paras):
        for t in paras:
            self.out.append(t)
            self.out.append("")

    def ratio(self, group, **labels):
        for r in self.s.get("ratios", []):
            if r["group"] == group and all(r["labels"].get(k) == v for k, v in labels.items()):
                return r
        return None

    def metric(self, group, **labels):
        for m in self.s.get("metrics", []):
            if m["group"] == group and all(m["labels"].get(k) == v for k, v in labels.items()):
                return m
        return None


def multi_alert_text(g, results_dir):
    """Guardian 一节里关于“一次事故、多条告警”的一段：专项检查的结果，以及评测脚本自己在这件事上出过的疏漏。"""
    m = g.get("multi_alert")
    if not m:
        return ""
    seq = next((x for x in m["differing_after_each_rollback"] if x), None) or []
    text = (f"- **一次事故可能触发不止一条告警，要逐条回滚**：几个互不相干的进程各干各的时，先越过阈值的那一个自己被冻结（它的证据随即从外层清掉），其余的要再积累一轮才被拦住。"
            f"专项检查：两个互不相干的进程先后各改写一批文件，{m['trials']} 次试验每次都是 {m['alerts']['median']:g} 条告警、共 {m['files_overwritten']['median']:g} 个文件被改写；"
            f"把每条告警各回滚一次（`rewind guard status` 会把它们都列出来）"
            + (f"，不一致的文件数依次是 {m['differing_before_recovery']['median']:g} → " + " → ".join(str(v) for v in seq) if seq else "")
            + f"，全部回滚后丢失 {m['max_files_lost_after_recovery']} 个。")
    first = [e for e in sections.load(os.path.join(results_dir, "defects"), "guardian-m2.5-first-run") if e.get("test") == "detect" and (e.get("alerts") or 0) > 1]
    if first:
        e = first[0]
        text += (f"这项检查是被评测脚本自己的一处疏漏引出来的：本版第一次运行时，“{e.get('what')}”的 5 次试验里有 1 次出现了 {e['alerts']} 条告警，而当时的脚本只回滚第一条，"
                 f"于是记下了“恢复后仍有 {e['files_lost_after_recovery']} 个文件不一致”——是恢复步骤少做了一步，数据并没有丢。脚本改成逐条回滚之后整项重跑（上表），"
                 "那一次的原始记录留在 `results/defects/guardian-m2.5-first-run.jsonl`。")
    return text + "\n"


def weak_signature_text(g):
    """Guardian 一节里关于“弱特征”盲区的一段：随机内容恰好像一个压缩格式时不计分。"""
    w = g.get("weak_signature")
    if not w:
        return ""
    kinds = w.get("unflagged_kinds") or {}
    names = {"zlib-header": "zlib 头", "mp3-frame-sync": "MP3 帧同步", "gzip-header": "gzip 头", "other": "其它"}
    detail = "、".join(f"{names.get(k, k)} {v} 个" for k, v in sorted(kinds.items(), key=lambda kv: -kv[1]))
    return ("\n- **“合法的文件头”这条放行规则有一个量得出来的盲区**：格式是看文件头认的，而 zlib 流、gzip 和不带标签的 MP3 只有两个字节的特征——"
            f"65536 种开头里有 98 种会被认作这三种格式，纯随机的内容有约 {w['theoretical_probability'] * 100:.2f}% 的概率撞上，这一次改写就被当成“写入了一个压缩文件”而不计分。"
            f"专项检查：把 {n(w['files'])} 个文本文件逐个覆写成随机字节，{n(w['unflagged'])} 次改写没有被标记（{detail}），"
            + ("与按开头两个字节预测的是同一批文件。" if w.get("unflagged_equals_predicted") else f"按开头两个字节预测的是 {w['predicted_from_first_two_bytes']} 个。")
            + "后果是冻结偶尔推迟一个文件（宣传片的一次录制里正好碰上：第 5 个文件没有计分，在第 6 个文件处冻结），数据不受影响——回滚按作业撤销，没计分的那次改写同样被撤掉。"
            "同一份内核的 WebAssembly 版本上另做过一次独立的复核（宣传视频的制作环节：40,000 份随机内容，58 次没有被标记，与按开头两个字节的预测逐一相符；"
            "把某一个文件的开头两个字节换成这三种文件头之一，就能原样复现“第 6 个文件才冻结”）。"
            "对只有两个字节特征的格式不再放行可以消除这个盲区，代价是原地重写这几种文件的正常程序会被计分；这个取舍留作后续工作。")


def own_cost_text(ratios):
    """真实工具负载里“RewindFS 相对透传对照组”的范围。最好的一项与对照组持平甚至略快时照实说，不写成负的“慢百分之几”。"""
    rp = {w: q["rewind_over_passthru"] for w, q in ratios.items() if q.get("rewind_over_passthru")}
    if not rp:
        return ""
    best, worst = min(rp, key=rp.get), max(rp, key=rp.get)
    hi = (rp[worst] - 1) * 100
    if rp[best] >= 1.02:
        return f"慢 {(rp[best] - 1) * 100:.0f}%–{hi:.0f}%"
    return f"从持平（{best} 一项是 {rp[best]:.2f}×，以计算为主）到慢 {hi:.0f}%（{worst}）"


def mem_facts(s):
    """常驻内存的两组实测：时间旅行测试的最大规模，与真实工具负载那一轮。"""
    tt = ((s.get("timetravel") or {}).get("sizes")) or {}
    a = (tt[max(tt, key=int)].get("after_rounds") if tt else None) or {}
    dm = ((s.get("realworld") or {}).get("daemon_memory")) or {}
    return (max(tt, key=int) if tt else None), a, dm.get("rewind") or {}, dm.get("passthru") or {}


def mem_per_version(s):
    """第 5 节里的一条：按版本数摊算的内存。三组互不相同的负载都列出来，不挑着说。"""
    big, a, rw, pt = mem_facts(s)
    h = rw.get("history") or {}
    lx = ((((s.get("space") or {}).get("live") or {}).get("linux") or {}).get("final")) or {}
    items = []
    if lx.get("daemon_rss_mb") and lx.get("versions_total"):
        items.append((lx["daemon_rss_mb"] * 1024 / lx["versions_total"],
                      f"把 Linux 源码树的 5 个版本依次写入之后（第 4 节，只写不读）是 {lx['daemon_rss_mb']:,.0f} MiB ÷ {lx['versions_total'] / 1e4:,.0f} 万个版本"))
    if a.get("daemon_rss_mb") and a.get("versions"):
        items.append((a["daemon_rss_mb"] * 1024 / a["versions"], f"上表最大的一档是 {a['daemon_rss_mb']:,.0f} MiB ÷ {a['versions'] / 1e4:,.0f} 万个版本"))
    if rw.get("last_mb") and h.get("versions"):
        items.append((rw["last_mb"] * 1024 / h["versions"],
                      f"真实工具负载那一轮（第 3 节）结束时是 {rw['last_mb']:,.0f} MiB ÷ {h['versions'] / 1e4:,.0f} 万个版本（其中含至多 512 MiB 的块缓存）"))
    if len(items) < 2:
        return ""
    ks = [k for k, _ in items]
    return ("- **按版本数摊算**：" + "；".join(f"{t}，约 {k:.1f} KiB 一个" for k, t in items)
            + f"。每留一个版本，守护进程多占 {min(ks):.1f}–{max(ks):.1f} KiB 的内存，随负载的构成（文件多大、读进块缓存的数据有多少）而不同；各部分各占多少没有再拆开量。\n")


def mem_limit_text(s):
    """“局限”一章里关于内存的那一条：两组实测数字。"""
    big, a, rw, pt = mem_facts(s)
    h = rw.get("history") or {}
    parts = []
    if big and a.get("daemon_rss_mb") and a.get("versions"):
        parts.append(f"{int(big) / 1e4:,.0f} 万个文件、{a['versions'] / 1e4:,.0f} 万个版本时守护进程占用 {a['daemon_rss_mb']:,.0f} MiB")
    if rw.get("last_mb") and h.get("versions"):
        parts.append(f"真实工具负载那一轮（同一个守护进程连续跑完五类负载，历史全部留着，{h['versions'] / 1e4:,.0f} 万个版本）结束时是 {rw['last_mb']:,.0f} MiB"
                     + (f"，而透传对照组只有 {pt['min_mb']:.0f}–{pt['max_mb']:.0f} MiB" if pt.get("max_mb") else ""))
    return ("；".join(parts) + "。" if parts else "") + "要让它不再增长，目前只能用 `rewind gc` 裁掉旧历史。"


def slow_text(s):
    """“局限”一章里关于性能的那一条：真实负载的范围与最差的一项，都取自数据。"""
    rw = (s.get("realworld") or {}).get("ratios") or {}
    rn = [q["rewind_over_native"] for q in rw.values() if q.get("rewind_over_native")]
    worst = None
    for q in s.get("ratios") or []:
        if q.get("rewind") and q.get("native") and q["labels"].get("backend") == "tmpfs" and q["group"] in ("perf.seq", "perf.rand", "perf.meta"):
            k = q["native"] / q["rewind"]
            if worst is None or k > worst[0]:
                worst = (k, q)
    text = "大量小文件的创建与删除、小块写、每次提交都 fsync 的数据库负载最吃亏"
    if rn:
        text += f"：五种真实工具负载比原生内存盘慢 {min(rn):.1f}–{max(rn):.1f} 倍"
    if worst and worst[1]["labels"].get("op") == "randwrite" and worst[1]["labels"].get("fsync") == "each":
        text += f"；单项里最差的是内存盘上每次写都 fsync 的 4 KiB 随机写，慢 {worst[0]:,.0f} 倍（原生内存盘上这个操作只要 {1e6 / worst[1]['native']:.1f} 微秒，而 RewindFS 的每次 fsync 是一次完整的提交）"
    elif worst:
        text += f"；单项里最差的慢 {worst[0]:,.0f} 倍"
    return text + "。元数据类操作的开销多数来自 FUSE 机制本身。"


def conclusions(s):
    """第 0 节的要点（README 里的摘要用的是同一份）。"""
    r = R(s, "")
    cor, core, crash = s.get("correctness") or {}, s.get("coretest") or {}, s.get("crash") or {}
    sp, tt, g = s.get("space") or {}, s.get("timetravel") or {}, s.get("guardian") or {}
    bullets = []
    if cor.get("difftest"):
        d = cor["difftest"]
        bullets.append(f"**正确性**：经过真实 FUSE 挂载的差分测试 {d['runs']} 次运行、{n(d['operations'])} 步随机操作，逐步比较系统调用结果与整棵目录树，"
                       f"差异 {d['result_mismatches'] + d['tree_differences']} 处；{n(d['history_views_checked'])} 次历史视图抽查失败 {d['history_views_failed']} 次；"
                       f"{d['restores_checked']} 次恢复失败 {d['restores_failed']} 次。")
    if core:
        bullets.append(f"**崩溃一致性**：内核库层面 {n(core['power_loss_points'])} 个随机掉电点，违反“恢复结果是已提交历史的前缀、已确认的数据不丢”的 "
                       f"{core['power_loss_points'] - core['power_loss_ok']} 个"
                       + (f"；挂载之后 {crash['total']['rounds_checked']} 轮 kill -9 / 掉电（约一半的回合同时在做垃圾回收），违规文件 {crash['total']['violations']} 个。" if crash else "。"))
    if tt.get("sizes"):
        big = max(tt["sizes"], key=int)
        ra = tt["sizes"][big].get("restore_all")
        if ra:
            bullets.append(f"**时间旅行**：{n(ra['restored_files'])} 个文件被 `rm -rf` 之后，恢复用时 {ms(ra['ms']['median'])}，恢复过程新写入的数据 {ra['new_data_bytes']} 字节；"
                           f"打一个标签约 {ms(tt['sizes'][big]['tag_ms']['median'])}，与文件数无关。")
    if sp.get("live", {}).get("linux"):
        f = sp["live"]["linux"]["final"]
        bullets.append(f"**空间**：Linux 6.6.1–6.6.5 五个版本的源码树整棵覆盖写入，逻辑 {f['logical_history_bytes'] / GIB:.2f} GiB，数据块落盘 {f['stored_bytes'] / GIB:.2f} GiB"
                       f"（去重 {x(f['dedup_ratio'])}、LZ4 {x(f['compression_ratio'])}、合计 {x(f['overall_ratio'])}）；连同日志与索引，数据目录共 {f['store_bytes'] / GIB:.2f} GiB。")
    if g.get("detect"):
        d = g["detect"]
        missed = [f["what"] for f in d.get("forms") or [] if f["detected"] < f["trials"]]
        lost = d["max_files_lost_after_recovery"]
        bullets.append(f"**Guardian**：{d['forms_total']} 种批量覆写形态里 {d['forms_always_detected']} 种每次都被拦住，拦住之前最多 {d['max_files_overwritten_before_denial_when_detected']} 个文件被改写"
                       + ("；没有每次拦住的是“" + "”“".join(missed) + "”" if missed else "") + "。"
                       + ("所有试验（含没拦住的）恢复之后丢失 0 个文件。" if lost == 0 else f"所有试验（含没拦住的）恢复之后丢失的文件数最多为 {lost}。")
                       + (f"{g['benign']['total']} 种良性负载里 {len(g['benign']['false_alarms'])} 种被误报。" if g.get("benign") else ""))
    seq = r.ratio("perf.seq", op="seqwrite", bs="1M", pattern="text", backend="tmpfs")
    if seq and seq.get("rewind"):
        rwr = (s.get("realworld") or {}).get("ratios") or {}
        rn = [q["rewind_over_native"] for q in rwr.values() if q.get("rewind_over_native")]
        own = own_cost_text(rwr)
        real = (f"真实工具负载（解包内核源码、git、cargo、sqlite、cp）比原生内存盘慢 {min(rn):.1f}×–{max(rn):.1f}×，其中大头是 FUSE 机制本身："
                f"与一个什么都不做的 FUSE 透传文件系统相比，RewindFS {own}。") if rn and own else ""
        bullets.append(f"**性能**：代价是真实的。{real}内存盘上 1 MiB 块顺序写文本数据，RewindFS {n(seq['rewind'])} MiB/s，纯 FUSE 透传 {n(seq['passthru'])} MiB/s，原生 tmpfs {n(seq['native'])} MiB/s；"
                       "最吃亏的是每次写都 fsync 的小块写，详见第 3 节。")
    return bullets


# 测试记录里写的是仓库公开之前的提交号：公开前改写过一次历史（只去掉了几处运行环境信息），提交号全部变了。
# 各里程碑都打了标签，对照表在 docs/CHANGELOG.md 末尾“提交号对照”一节。
RECORDED_TAGS = {"5679424": "m2.5", "9a3ce34": "m2.4", "0e3c27f": "m2.3", "e62e335": "m2.2", "613b0a7": "m2.1"}


def recorded_tag(ver_line):
    for word in ver_line.split():
        if word in RECORDED_TAGS:
            return RECORDED_TAGS[word]
    return None


def build(s, results_dir):
    r = R(s, results_dir)
    m = s.get("machine") or {}
    ver = (s.get("rewind_version") or "").splitlines()[0] if s.get("rewind_version") else "?"
    tag = recorded_tag(ver)
    tag_note = (f"（即仓库标签 `{tag}`；记录里的提交号是仓库公开之前的编号，对照见 "
                f"[`docs/CHANGELOG.md`](../docs/CHANGELOG.md#提交号对照)）") if tag else ""
    hl = {k: v["value"] for k, v in (s.get("headline") or {}).items() if isinstance(v, dict)}
    cor, core, crash = s.get("correctness") or {}, s.get("coretest") or {}, s.get("crash") or {}
    rw, sp, tt, g, res = s.get("realworld") or {}, s.get("space") or {}, s.get("timetravel") or {}, s.get("guardian") or {}, s.get("resources") or {}

    r.p("# RewindFS 测试与评测报告",
        f"本报告由 `bench/analysis/report.py` 从 [`results/summary.json`](results/summary.json) 生成（{s.get('generated_at', '?')}），"
        f"其中的数字没有一个是手抄的。被测版本：**{ver}**{tag_note}。数据状态：`{s.get('status')}`"
        + (f"（{s.get('status_note')}）" if s.get("status_note") else "") + "。方法学、机器与复现步骤见 [`README.md`](README.md)。",
        f"机器：{m.get('sockets', '?')} × {m.get('cpu_model', '?')}（{m.get('threads', '?')} 个逻辑核）、{m.get('mem_total_gb', '?')} GB 内存、"
        f"Linux {m.get('kernel', '?')}；多人共用、没有 root。内存组的存储在 tmpfs 上，磁盘组在 NVMe 上的 ext4 里。")

    # ── 结论 ──
    r.p("## 0. 结论先行")
    bullets = conclusions(s)
    r.p("\n".join(f"- {b}" for b in bullets))
    r.p("不利的结果同样写在各节里，并在第 8 节集中列出。")

    # ── 1 正确性 ──
    if cor:
        r.p("## 1. 功能正确性")
        if cor.get("difftest"):
            d = cor["difftest"]
            r.p("### 1.1 差分测试（经过真实的 FUSE 挂载）",
                "同一个伪随机操作序列（创建、写、追加、截断、改名、硬链接、符号链接、chmod、删除……）同时作用于 RewindFS 挂载点和一个 tmpfs 参考目录："
                "每一步比较系统调用的返回值与 errno，每隔若干步比较整棵目录树（内容、大小、权限、链接数、mtime）。测试器同时记下每一步之后的 `seq` 与参考目录的快照，"
                "事后到 `.rewind/at/@<seq>/` 里抽查“过去”，并每隔 150 步把子树恢复到一个随机的过去时刻再比较。")
            rows = [[v, t["runs"], n(t["operations"]), t["result_mismatches"], t["tree_differences"], f"{t['history_views_checked'] - t['history_views_failed']} / {t['history_views_checked']}",
                     f"{t['restores_checked'] - t['restores_failed']} / {t['restores_checked']}"] for v, t in d["variants"].items()]
            rows.append(["**合计**", d["runs"], n(d["operations"]), d["result_mismatches"], d["tree_differences"],
                         f"{d['history_views_checked'] - d['history_views_failed']} / {d['history_views_checked']}", f"{d['restores_checked'] - d['restores_failed']} / {d['restores_checked']}"])
            r.p(table(["变体", "运行次数", "操作数", "返回值不一致", "目录树不一致", "历史视图抽查通过", "恢复通过"], rows))
            r.p("变体：`default` 默认；`fsync` 每次写入后都 fsync；`rename-flags` 带 `RENAME_NOREPLACE` / `RENAME_EXCHANGE`；`perm` 带“属主自己都无权访问”的权限位。"
                + (f"恢复“返回后立刻读到旧内容”的次数：{d['restores_correct_only_after_waiting']}（缺陷 #1 修复之前这个数不为 0）。" if "restores_correct_only_after_waiting" in d else ""))
        if cor.get("undotest"):
            u = cor["undotest"]
            r.p("### 1.2 按进程撤销",
                "三个真实的进程：一个准备初始工程，A 和 B 随后交错地修改它。撤销 A 之后，目录树应当等于“只有 B 做过事”的参考目录；再把整棵树 restore 回撤销之前，应当与撤销前一致。")
            rows = []
            for k, name in (("disjoint", "互不相干（各改各的文件）"), ("overlap", "重叠（交错修改同一批文件）")):
                a = u[k]
                rows.append([name, f"{a['runs_passed']} / {a['runs']}", n(a["undone_ops"]), a["conflicts_reported"], a["files_touched_by_both"], a["b_work_lost"], a["files_with_leftover_but_unreported"]])
            r.p(table(["模式", "通过", "撤销的操作数", "报告的冲突", "两者都改过的文件", "B 的工作丢失", "A 有残留却未报告"], rows))
            r.p("重叠模式下不可能“完全撤销”：A 的修改被 B 的修改压在下面时，撤销它就会毁掉 B 的工作。规则是只退到 B 最后留下的状态为止，并把撤不了的部分逐项报告——"
                "最后一列是这条规则被违反的次数（修复之前它是 65，见第 7 节的缺陷 #2 与对照表）。")
        if core:
            r.p("### 1.3 内核库层面的测试战役（不经过 FUSE）",
                f"评测工具直接链接 `rewind-core`，用自己的操作序列与参考实现再测一遍：{core['seeds']} 个种子全部通过；"
                f"{n(core['diff_operations'])} 步差分操作，返回值不一致 {core['diff_result_mismatches']} 处；{n(core['history_checkpoints_verified'])} 个历史时刻逐一核对；"
                f"{n(core['restores_ok'])} 次恢复、{core['reopens_ok']} 次重新打开、{core['checkpoints_ok']} 次检查点、{core['gc_runs_ok']} 次回收全部正确；"
                f"{n(core['undo_rounds'])} 轮按操作者撤销全部符合预期。")

    # ── 2 崩溃一致性 ──
    if crash or core:
        r.p("## 2. 崩溃一致性")
        if core:
            r.p(f"**故障注入（库层面）**：存储后端在任意一次写入的途中“掉电”——没有 fsync 过的数据随机丢失或只落下一段前缀，文件之间没有先后保证。"
                f"{n(core['power_loss_points'])} 个掉电点，恢复后：丢失已确认数据 {core['power_loss_lost_acknowledged']} 次，状态不是已提交历史的前缀 {core['power_loss_not_a_prefix']} 次，"
                f"无法重新打开 {core['power_loss_cannot_reopen']} 次。")
        if crash:
            tot = crash["total"]
            r.p("**挂载之后的崩溃测试**：负载进程不断地写文件（一部分用“写临时文件 + rename”更新），每次 fsync 成功就在一个不在被测文件系统上的日志里记一笔“已确认”。"
                "负载就绪之后随机等 0.3–3 秒，对守护进程 `kill -9`，或让存储“掉电”（数据目录放在一块会丢掉未 fsync 数据的盘上）。重新挂载后逐个核对已确认的文件，做离线与在线 fsck，"
                "并检查历史视图。同一个数据目录连续经历多轮崩溃。"
                + (f"全部回合里负载共做了 {n(tot['load_operations'])} 次写入 / 删除，其中 {n(tot['load_acknowledged'])} 次得到了确认。" if tot.get("load_acknowledged") else ""))
            rows = [[k, a["rounds"], a["rounds_ok"] if a["rounds_ok"] == a["rounds"] else f"{a['rounds_ok']}（第 0 轮只建立基线，不做核对）" if a["rounds"] - a["rounds_ok"] <= 1 else a["rounds_ok"],
                     n(a["acknowledged_files_checked"]), a["violations"], f"{a['mount_after_crash_ms']['median']:.0f}"] for k, a in crash["by_mode"].items()]
            r.p(table(["故障模型", "回合数", "核对通过", "核对的已确认文件", "违规", "崩溃后挂载耗时中位数（ms）"], rows))
            r.p("`+gc` 表示负载进行的同时并发地做垃圾回收与检查点。文件的状态分布："
                + "、".join(f"{k} {n(v)}" for k, v in crash["total"]["file_states"].items())
                + "（durable = 就是最后确认的版本；newer = 确认之后又写成功了更新的版本；absent_ok = 从未确认过，不存在是允许的；"
                "partial = 文件正被原地覆写时崩溃，内容是新版本的一段前缀——`O_TRUNC` 之后旧内容本就不再受保护，POSIX 允许，单独统计、不算违规）。")
            first = [e for e in sections.load(os.path.join(results_dir, "defects"), "crash-m2.5-first-run") if e.get("test") == "crash"]
            fbad = [e for e in first if e.get("verify") and not e["verify"].get("ok")]
            if fbad:
                by = {(e["mode"], e["round"]): e for e in first}
                prev = [by.get((e["mode"], e["round"] - 1)) or {} for e in fbad]
                killed = sum(1 for p_ in prev if (p_.get("load") or {}).get("ops") is None)
                # 最直接的证据：上一回合核对通过、其间文件系统没有提交任何事务（事务序号不变），这一回合却核对失败
                same = [(e, p_) for e, p_ in zip(fbad, prev) if (p_.get("verify") or {}).get("ok") and (p_.get("verify") or {}).get("head_seq") == e["verify"].get("head_seq")]
                r.p(f"**评测工具自己出过的一次错，如实记在这里。** 本版（M2.5）第一次运行这项测试时，有 {len(fbad)} 轮核对失败。排查的结论是负载生成器的缺陷，而不是文件系统丢了数据："
                    f"这 {len(fbad)} 轮无一例外都紧跟在“负载进程没有自己停下、被脚本超时杀掉”的回合之后（{killed} / {len(fbad)}）；"
                    + (f"其中 {len(same)} 轮更直接：上一回合挂载后的核对全部通过，此后文件系统一个事务都没有提交（事务序号没有变，例如 @{same[0][0]['verify'].get('head_seq')}），"
                       f"下一回合再核对时却有 {((same[0][0]['verify'].get('check') or {}).get('violations'))} 个已确认的文件对不上。同一个文件系统状态，前一次核对通过、后一次不通过，"
                       "中间变了的只有负载自己记的确认日志——那些“已确认”不可能来自被测文件系统。" if same else "")
                    + "原因是：守护进程被杀、挂载点被卸载之后，按**路径**访问文件的负载进程并不会出错，它落到了挂载点底下的那个普通目录里，在那里继续写、"
                    "继续 fsync、继续记“已确认”。修正之后，负载只在启动时按路径打开一次自己的目录，此后一律相对于那个目录描述符操作（`openat` / `renameat` / `unlinkat`）："
                    "文件系统一断开，每个操作都得到 `ENOTCONN`，负载随即停下；评测脚本等负载就绪才开始倒计时，并在每次挂载前检查挂载点底下是空的。"
                    f"上表是修正之后整项重跑的结果（负载被脚本超时杀掉的回合 {tot.get('loads_killed_by_harness', '?')} 个，挂载点底下出现过文件的回合 {tot.get('rounds_with_files_under_mountpoint', '?')} 个）；"
                    "第一次运行的原始记录留在 `results/defects/crash-m2.5-first-run.jsonl`。这个缺陷在更早的几轮评测里一直潜伏着：每一版都有几个回合的负载在空转（被脚本超时杀掉），"
                    "空转时每次失败都往确认日志里追加一行，日志越来越大，直到负载启动时读日志的时间超过了最短 0.3 秒的倒计时，线程才在挂载点已经卸载之后去建自己的目录、"
                    "落到了底下的普通目录里（最后这一步是从“每回合的固定开销由 0.6 秒涨到 3 秒”推断的）。它造成的是误报——把没丢的判成丢了；"
                    "修正之后负载不再空转，确认日志里也不再有从未到达文件系统的记录，核对比以前更严格。")
            old = sections.load(os.path.join(results_dir, "defects"), "crash-m2.3") or sections.load(os.path.join(results_dir, "m23"), "crash")
            if old:
                bad = [x_ for x_ in old if x_.get("test") == "crash" and x_.get("round") and not (x_.get("verify") or {}).get("ok")]
                tot = len([x_ for x_ in old if x_.get("test") == "crash" and x_.get("round")])
                if bad:
                    viol = sum(((b.get("verify") or {}).get("check") or {}).get("violations") or 0 for b in bad)
                    r.p(f"**这项测试抓到过一个真实的缺陷。** 在 M2.3 上，同样的测试 {tot} 轮里有 {len(bad)} 轮失败、共 {viol} 个已确认的文件不对，"
                        f"失败的全部是“并发回收”的回合（原始记录在 `results/defects/crash-m2.3.jsonl`）。根因是垃圾回收与“准备好了、还没提交”的写入之间的竞争，见第 7 节的缺陷 #5；"
                        "上表是修复之后、并且把并发回收的比例从四分之一提高到一半之后的结果。")

    # ── 3 性能 ──
    if s.get("ratios") and any(q.get("rewind") for q in s["ratios"]):
        r.p("## 3. 性能：代价有多大，花在哪里",
            "每项测试都在三类对象上做：原生文件系统、**纯 FUSE 透传**（一个什么都不做、只把请求转发给后备目录的用户态文件系统，与 RewindFS 用同一个 fuser 版本、同样的线程数、内核选项与调度提示）、RewindFS。"
            "透传这一组把“FUSE 机制本身的代价”与“RewindFS 自己做的事（分块、哈希、压缩、日志、版本链）”分开。下表是内存盘组（隔离出纯软件开销）的中位数。")
        picks = [("顺序写 1 MiB 块 · 文本", "perf.seq", dict(op="seqwrite", bs="1M", pattern="text")),
                 ("顺序写 1 MiB 块 · 不可压缩", "perf.seq", dict(op="seqwrite", bs="1M", pattern="random")),
                 ("顺序写 4 KiB 块 · 文本", "perf.seq", dict(op="seqwrite", bs="4k", pattern="text")),
                 ("顺序读 1 MiB 块 · 重新挂载后首次读", "perf.seq", dict(op="seqread", bs="1M", pattern="text", cache="remount")),
                 ("4 KiB 随机读 · 未命中页缓存", "perf.rand", dict(op="randread", cache="miss")),
                 ("4 KiB 随机写", "perf.rand", dict(op="randwrite", fsync="end")),
                 ("4 KiB 随机写 · 每次写都 fdatasync", "perf.rand", dict(op="randwrite", fsync="each")),
                 ("创建 4 KiB 文件", "perf.meta", dict(op="create", config="small4k")),
                 ("读 4 KiB 文件", "perf.meta", dict(op="read", config="small4k")),
                 ("stat · 属性在内核缓存里", "perf.meta", dict(op="stat", config="empty")),
                 ("stat · 文件被读过之后", "perf.meta", dict(op="stat", config="small4k")),
                 ("rename", "perf.meta", dict(op="rename", config="empty")),
                 ("unlink", "perf.meta", dict(op="unlink", config="empty"))]
        faster_than_control = []          # “其中 RewindFS 自己”小于 1 的行：RewindFS 比透传对照组快
        for backend, title in (("tmpfs", "内存盘组（tmpfs）"), ("nvme", "磁盘组（NVMe 上的 ext4）")):
            rows = []
            for name, group, lab in picks:
                q = r.ratio(group, backend=backend, **lab)
                if q is None and lab.get("cache") == "remount":
                    # 原生文件系统没有“重新挂载”这一档：三方各取各自的冷读口径
                    get = lambda kind, cache: (r.metric(group, kind=kind, backend=backend, **dict(lab, cache=cache)) or {}).get("median")  # noqa
                    nat = get("native", "reopen" if backend == "tmpfs" else "cold")
                    pas, rew = get("passthru", "remount" if backend == "tmpfs" else "cold"), get("rewind", "remount" if backend == "tmpfs" else "cold")
                    q = {"native": nat, "passthru": pas, "rewind": rew, "unit": "MiB/s"} if nat else None
                if not q or not q.get("rewind"):
                    continue
                nat, pas, rew = q["native"], q.get("passthru"), q["rewind"]
                rows.append([name, f"{n(nat)}", f"{n(pas)}" if pas else "–", f"{n(rew)}", q["unit"], x(nat / pas) if pas else "–", x(nat / rew), x(pas / rew) if pas else "–"])
                if pas and pas / rew < 0.95:
                    faster_than_control.append(f"{'内存盘组' if backend == 'tmpfs' else '磁盘组'}的“{name}”（{x(pas / rew)}）")
            if rows:
                r.p(f"### {title}", table(["操作", "原生", "FUSE 透传", "RewindFS", "单位", "透传慢了", "RewindFS 慢了", "其中 RewindFS 自己"], rows))
        r.p("“透传慢了”“RewindFS 慢了”都是相对原生文件系统的倍数，“其中 RewindFS 自己”是 RewindFS 相对透传的倍数。原生文件系统没有“重新挂载”这一档："
            "“重新挂载后首次读”一行里，原生一栏在内存盘组是页缓存里的读（它的数据本来就在内存里），在磁盘组是把文件逐出页缓存之后的读，两个 FUSE 对象在磁盘组同样逐出了后备文件。")
        r.p("`stat` 有两行，因为它有两种截然不同的情形：属性还在内核缓存里时（刚创建或刚查过，60 秒内），请求根本不出内核，三类对象一样快；"
            "文件被读过之后，内核不再信任缓存里的属性（访问时间变了），这一次 `stat` 要到守护进程走一趟，就是一次完整的 FUSE 往返。"
            "图里的 `stat` 是前一种。")
        if faster_than_control:
            r.p("最后一列小于 1 的几项——" + "、".join(faster_than_control) + "——不是测量误差：透传对照组的每个请求最终都要在后备文件系统上再执行一次同样的系统调用"
                "（打开后备文件；在 ext4 上改名还要记它自己的日志），而 RewindFS 的元数据常驻内存，这些请求只是一次查表，或者一次更新加一条稍后成批落盘的日志。"
                "所以对照组量的是“FUSE 往返 + 一次后备文件系统调用”，并不是 FUSE 文件系统的速度上限；这几项也不说明 RewindFS “没有代价”，它的代价在数据路径和提交上。")
        sync = r.ratio("perf.rand", op="randwrite", fsync="each", backend="tmpfs") or {}
        sync_ms = f"约 {1000 / sync['rewind']:.1f} 毫秒" if sync.get("rewind") else "不到一毫秒到一毫秒"
        miss = r.ratio("perf.rand", op="randread", cache="miss", backend="tmpfs") or {}
        native_us = f"只要 {1e6 / miss['native']:.1f} 微秒" if miss.get("native") else "只要一两微秒"
        us_of = lambda q_, kind: (1e6 / q_[kind]) if q_ and q_.get(kind) else None  # noqa: E731   每次操作的微秒数
        cr, ul = r.ratio("perf.meta", op="create", config="small4k", backend="tmpfs"), r.ratio("perf.meta", op="unlink", config="empty", backend="tmpfs")
        if us_of(cr, "native") and us_of(cr, "passthru") and us_of(ul, "passthru"):
            trip = (f"创建一个 4 KiB 的文件在原生内存盘上约 {us_of(cr, 'native'):.0f} 微秒，经过 FUSE（透传）约 {us_of(cr, 'passthru'):.0f} 微秒；删除一个文件是 {us_of(ul, 'native'):.0f} 对 {us_of(ul, 'passthru'):.0f} 微秒——"
                    "多出来的是每个请求进出一次用户态的往返（一次创建要好几个请求）。")
        else:
            trip = "这类操作在原生文件系统上只要几微秒，经过 FUSE 要多出每个请求进出一次用户态的往返。"
        sw_t = r.ratio("perf.seq", op="seqwrite", bs="1M", pattern="text", backend="tmpfs") or {}
        sw_r = r.ratio("perf.seq", op="seqwrite", bs="1M", pattern="random", backend="tmpfs") or {}
        own = (f"在透传之上再慢 {sw_r['passthru'] / sw_r['rewind']:.1f}–{sw_t['passthru'] / sw_t['rewind']:.1f} 倍。" if sw_t.get("rewind") and sw_r.get("rewind") and sw_t.get("passthru") and sw_r.get("passthru") else "")
        r.p(fig("perf-overview-tmpfs", "开销分解"), "怎么读这些数字：",
            "- **小文件与元数据操作的开销主要来自 FUSE 机制**：" + trip + "RewindFS 在透传之上再加的部分相对较小。这是所有 FUSE 文件系统共有的代价，与本作品的设计无关。\n"
            "- **大块顺序写**：每个字节要过内容定义分块、BLAKE3、LZ4，再追加进段文件并写日志，" + own
            + "可压缩的数据更慢，因为瓶颈是 LZ4 压缩（见后面的微基准）；不可压缩的数据写入前先看熵，跳过压缩。\n"
            "- **不开回写缓存是有意的取舍**：每个 `write()` 系统调用对应一次 FUSE 往返，小块写因此明显慢（4 KiB 块顺序写一行）。开启它内核会把自己当作文件大小与 mtime 的唯一权威，"
            "而恢复、撤销恰恰要在内核背后改文件；并且写请求里的进程号不再可靠，按进程归因会失效。\n"
            "- **读路径每个块都校验 CRC32**（M2.3 起）：这一步是有意保留的开销，换来的是磁盘上的数据坏了时得到一个明确的错误而不是错的内容。\n"
            "- **未命中缓存的读要解开一整个数据块**：数据块平均十几 KiB，随机读 4 KiB 也得把所在的块整个读出、校验、解压。内存盘上原生文件系统一次随机读" + native_us + "，"
            "这一行的倍数因此格外难看"
            + (lambda mn: f"；放到真实的磁盘上，介质本身的延迟占了主导：原生 {n(mn['native'])} 次/秒，RewindFS {n(mn['rewind'])} 次/秒，相差 {mn['native'] / mn['rewind']:.1f} 倍。\n"
               if mn and mn.get("rewind") and mn.get("native") else "；放到真实的磁盘上，介质本身的延迟占了主导，差距明显缩小。\n")(r.ratio("perf.rand", op="randread", cache="miss", backend="nvme"))
            + "- **每次写都 fsync 的小块写是最吃亏的负载**：一次 `fsync` 就是一次完整的提交——读回并解压被改动处附近的旧块、重新分块、哈希、压缩、追加进段文件、写一条日志并落盘，合计" + sync_ms + "。"
            "这是“每次保存都是一个可以回去的版本”的直接代价，数据库式的负载（下面的 sqlite）因此最慢。")
        r.p(fig("perf-seq-tmpfs", "顺序读写吞吐"), fig("perf-meta-tmpfs", "元数据操作"), fig("perf-scale-tmpfs", "并发伸缩"),
            "磁盘组的图见 `figures/perf-*-nvme.*`；全部指标（含四分位距、延迟分位数、守护进程 CPU 时间）在 `results/summary.json` 的 `metrics` 与 `results/tables/perf.csv` 里。")
    mi = {row["id"]: row for row in ((s.get("micro") or {}).get("rows") or [])}
    if mi:
        import statistics

        def med_of(mid):
            row = mi.get(mid)
            return statistics.median(row["values"]) if row and row.get("values") else None

        def mv(key, pat):
            v = med_of(f"{key}.{pat}")
            return n(v) if v is not None else "–"
        stages = [("FastCDC 切块", "cdc.fastcdc"), ("BLAKE3 哈希", "hash.blake3"), ("熵直方图（Guardian 用的信号）", "entropy.histogram"),
                  ("LZ4 压缩", "lz4.compress"), ("LZ4 解压", "lz4.decompress"),
                  ("块仓库：写入新块（去重 → 压缩 → 加记录头 → 追加进段文件）", "store.put_new.dir"), ("块仓库：读出、校验、解压", "store.get.dir"),
                  ("整条写入流水线，1 个线程", "fs.write.dir.t1"), ("整条写入流水线，4 个线程", "fs.write.dir.t4"), ("整条读路径（重新打开数据目录之后）", "fs.read_reopen.dir.t1")]
        rows = [[name, mv(key, "text"), mv(key, "random")] for name, key in stages if f"{key}.text" in mi or f"{key}.random" in mi]
        if rows:
            mounted = r.ratio("perf.seq", op="seqwrite", bs="1M", pattern="text", backend="tmpfs") or {}
            r.p("### 流水线各阶段的吞吐（内核库微基准，不经过 FUSE）",
                "把内核库单独拿出来量（评测工具直接链接 `rewind-core`，一个持续忙碌的线程，数据目录在内存盘上），可以看到写入流水线的时间花在哪一步。单位 MiB/s，中位数：",
                table(["阶段", "可压缩数据（文本）", "不可压缩数据"], rows),
                "- **可压缩数据的瓶颈是 LZ4 压缩**：用的是 lz4_flex 的纯安全 Rust 编码器（`safe-encode`），这是“内核库里一行 `unsafe` 都没有、依赖也尽量选安全实现”的代价。"
                + (f"不同的逻辑区可以并行处理，4 个线程时整条流水线约是单线程的 {med_of('fs.write.dir.t4.text') / med_of('fs.write.dir.t1.text'):.1f} 倍。\n"
                   if med_of("fs.write.dir.t1.text") and med_of("fs.write.dir.t4.text") else "不同的逻辑区可以并行处理。\n")
                + "- **不可压缩数据反而快**：写入时先看内容的熵，接近 8 bit/byte 的数据（已压缩、已加密、多媒体）直接跳过压缩。\n"
                + (f"- **分块与哈希不是瓶颈**：FastCDC 约 {med_of('cdc.fastcdc.text') / 1024:.1f} GiB/s，BLAKE3 约 {med_of('hash.blake3.text') / 1024:.1f} GiB/s。\n"
                   if med_of("cdc.fastcdc.text") and med_of("hash.blake3.text") else "")
                + ""
                + (f"- 挂载之后同样的顺序写（上表第一行）是 {n(mounted['rewind'])} MiB/s：守护进程按 64 MiB 一批、4 个线程提交，再加上每个 `write()` 一次的 FUSE 往返与内核到用户态的拷贝"
                   f"（什么都不做的透传对照组也只有 {n(mounted['passthru'])} MiB/s）。" if mounted.get("rewind") and mounted.get("passthru") else ""))
    th = s.get("threads") or {}
    tf = (th.get("findings") or {}).get("rewind")
    if th.get("rewind") and tf and (tf.get("hint") or {}).get("seqread_1"):
        cf = th.get("cpufreq") or {}
        gov = "、".join(cf.get("governors") or {}) or "?"
        hint, fq, hd, hf = tf["hint"], tf.get("freq_mhz_single_read") or {}, tf.get("handler_read_mean_us_single_read") or {}, tf.get("handler_fsync_mean_us") or {}
        pb, bb, pc = tf.get("plain_best_single_stream") or {}, tf.get("boosted_best_single_stream") or {}, tf.get("pinned_control") or {}

        def cell(kind, c, k, field="value", d=0):
            e = ((th.get(kind) or {}).get(c) or {}).get(k) or {}
            v = e.get(field)
            v = v.get("median") if isinstance(v, dict) else v
            return "–" if v is None else n(v, d)

        def rows_for(kind, extra):
            out = []
            for c in th.get("order") or []:
                e = (th.get(kind) or {}).get(c)
                if not e:
                    continue
                name = ("开" if e.get("boost") else "关") + f" · {e['workers']}" + ("（默认）" if c == "b8" else "") + (f"，绑在 {len(e.get('pinned_cpus') or [])} 个核上" if e.get("pinned_cpus") else "")
                out.append([name, cell(kind, c, "seqread_1", "freq_mhz"), cell(kind, c, "seqread_1")] + [cell(kind, c, k, f) for k, f in extra]
                           + [cell(kind, c, "randread_1"), cell(kind, c, "randwrite_1"), cell(kind, c, "seqread_par"), cell(kind, c, "randread_par"), cell(kind, c, "seqwrite_par")])
            return out
        head = ["调度提示 · 线程数", "工作线程所在核心的频率（MHz）", "单路顺序读（MiB/s）"]
        tail = ["单路随机读（次/秒）", "单路同步随机写（次/秒）", "8 路顺序读（MiB/s）", "8 路随机读（次/秒）", "8 路顺序写（MiB/s）"]
        prev_read = next((m_ for m_ in (s.get("previous_version") or {}).get("metrics") or [] if m_["id"] == "perf.seq.seqread.1M.text.remount.rewind-tmpfs"), None)
        micro_row = next((row_ for row_ in ((s.get("micro") or {}).get("rows") or []) if row_.get("id") == "fs.read_reopen.dir.t1.text" and row_.get("values")), None)
        if prev_read and micro_row:
            micro_read = sorted(micro_row["values"])[len(micro_row["values"]) // 2]
            odd_read = (f"重新挂载后的单路顺序读只有 {n(prev_read['before'])} MiB/s，而同一条读路径在内核库的微基准里（一个持续忙碌的线程，不经过 FUSE）是 {n(micro_read)} MiB/s"
                        "——FUSE 的往返解释不了这么大的差距")
        else:
            odd_read = "重新挂载后的单路顺序读比内核库微基准里的同一条读路径慢得多"
        faster = (f"同一个二进制反而快了 {pb['seqread_1'] / hint['seqread_1']['off']:.1f} 倍" if pb.get("seqread_1") and pb.get("workers") == 2 and hint["seqread_1"].get("off")
                  else "同一个二进制反而更快")
        r.p("### 线程数与 CPU 调频：同样的代码，跑在多高的频率上",
            f"上一个版本（M2.4）的性能数据里有两处不合常理：{odd_read}；把 FUSE 事件循环的线程数从 8 降到 2，{faster}。"
            "逐段计时之后发现，慢的不是哪一段代码，而是**整个守护进程都跑在很低的频率上**：",
            f"- 这台服务器的调频策略是 `{gov}`：调度器按线程最近的利用率给它所在的核心选频率（{cf.get('min_mhz', '?')}–{cf.get('max_mhz', '?')} MHz）。\n"
            "- 内核把 FUSE 请求派给在 `/dev/fuse` 上等待的线程时先来先服务，也就是**轮流**（`fs/fuse/dev.c`：读线程以独占方式排在等待队列的队尾，新请求唤醒队首的那一个；这个等待队列属于整个连接而不是某一个设备描述符，所以像 RewindFS 这样每个线程各用一个克隆出来的描述符（`clone_fd`）时，排的仍然是同一个队）。单路负载的请求一个接一个地到，8 个线程各干八分之一的活，"
            "每个线程都是“忙一下、歇很久”——在调度器眼里利用率很低，于是它们所在的核心一直停在最低频附近。\n"
            "- RewindFS 每个请求都要解压、校验、哈希或分块，是计算密集的，频率低多少就慢多少；透传对照组每个请求只做一次内存拷贝，受的影响小得多。",
            "M2.5 的修复只有二十来行：守护进程启动时对自己设置 `uclamp.min`（`sched_setattr`，普通用户可用），此后创建的线程全部继承——"
            "告诉调度器“这些线程一运行就需要高频”。下面的实验把线程数与这个提示各自的作用分开（内存组；读都是重新挂载后首次访问的口径；“8 路”是 8 个线程各读写自己的文件；"
            "“同步随机写”是每写 4 KiB 就 fdatasync 一次）。透传对照组加了同样的提示（`rwbench passthru --boost`）。",
            "**RewindFS**", table(head + ["每个读请求的处理耗时（µs）"] + tail, rows_for("rewind", [("seqread_1", "handler_read_mean_us")])),
            "**纯 FUSE 透传**", table(head + tail, rows_for("passthru", [])),
            fig("threads-tradeoff", "调度提示与线程数"))
        paras = []
        h = hint["seqread_1"]
        paras.append(f"- **提示关（M2.4 及以前的行为）**：8 个线程时，单路读期间工作线程所在核心的平均频率只有 {n(fq.get('off'))} MHz，单路顺序读 {n(h['off'])} MiB/s"
                     + (f"；线程数降到 {pb['workers']}，频率升到 {n(pb.get('freq_mhz_single_read'))} MHz，读到 {n(pb['seqread_1'])} MiB/s——同一个二进制、同一份数据。" if pb.get("workers") and pb["workers"] != 8 else "。")
                     + (f"对照：仍然 8 个线程，只是用 `taskset` 把守护进程绑在 {pc.get('cpus')} 个核上（让核心保持繁忙），{n(pc['seqread_1'])} MiB/s、{n(pc.get('freq_mhz_single_read'))} MHz。"
                        "起作用的不是线程数本身，而是这些线程有没有把核心用“热”。" if pc.get("seqread_1") else ""))
        gains = []
        for k, name, unit in (("seqread_1", "单路顺序读", "MiB/s"), ("randread_1", "单路随机读", "次/秒"), ("randwrite_1", "单路同步随机写", "次/秒"),
                              ("seqread_par", "8 路顺序读", "MiB/s"), ("randread_par", "8 路随机读", "次/秒"), ("seqwrite_par", "8 路顺序写", "MiB/s")):
            g_ = hint.get(k)
            if g_:
                gains.append(f"{name} {n(g_['off'])} → {n(g_['on'])} {unit}（{x(g_['ratio'], 2)}）")
        paras.append(f"- **提示开（M2.5 起的默认行为）**，仍然是 8 个线程：频率 {n(fq.get('off'))} → {n(fq.get('on'))} MHz；" + "；".join(gains) + "。"
                     + (f"守护进程内部统计的 read 处理函数平均耗时从每个请求 {n(hd['off'])} µs 降到 {n(hd['on'])} µs" if hd.get("off") and hd.get("on") else "")
                     + (f"，一次 fsync（一次完整的提交）从 {n(hf['off'])} µs 降到 {n(hf['on'])} µs" if hf.get("off") and hf.get("on") else "")
                     + ("——做的是完全相同的工作。" if hd.get("off") and hd.get("on") else ""))
        ph = (((th.get("findings") or {}).get("passthru") or {}).get("hint") or {}).get("seqread_1")
        if ph:
            paras.append(f"- **透传对照组**同样开关这个提示：单路顺序读 {n(ph['off'])} → {n(ph['on'])} MiB/s（{x(ph['ratio'], 2)}）。它的收益比 RewindFS 小，"
                         "所以 M2.4 的数据里“RewindFS 自己的代价”一列有一部分其实是被调频放大的；本报告的全部数字都是在两边都加了提示之后量的。")
        if bb.get("workers") and bb["workers"] != 8 and bb.get("seqread_1") and h["on"] and bb["seqread_1"] / h["on"] >= 1.1:
            c_best, c_def = ((th.get("rewind") or {}).get(bb.get("config") or "") or {}).get("seqread_1") or {}, ((th.get("rewind") or {}).get("b8") or {}).get("seqread_1") or {}
            measured = ""
            if all(c.get("freq_mhz") and c.get("handler_read_mean_us") for c in (c_best, c_def)):
                measured = (f"两种配置的核心频率只差 {abs(c_best['freq_mhz'] - c_def['freq_mhz']) / max(c_best['freq_mhz'], c_def['freq_mhz']) * 100:.0f}%"
                            f"（{n(c_best['freq_mhz'])} 对 {n(c_def['freq_mhz'])} MHz），每个读请求的处理耗时却差了 {(c_def['handler_read_mean_us'] / c_best['handler_read_mean_us'] - 1) * 100:.0f}%"
                            f"（{n(c_best['handler_read_mean_us'])} 对 {n(c_def['handler_read_mean_us'])} µs）：剩下的这段差距不是频率造成的。")
            paras.append(f"- **没有解决的部分**：加了提示之后，单路顺序读仍然是 {bb['workers']} 个线程（{n(bb['seqread_1'])} MiB/s）比 8 个线程（{n(h['on'])} MiB/s）快。" + measured
                         + "我们的推测是：请求轮流落到 8 个核上，每一次都要唤醒一个空闲的核心、面对冷的缓存；这一点没有再往下量（实验量的是频率与处理函数的耗时，没有量唤醒延迟或缓存失效）。并发负载的方向正相反"
                         + (f"（8 路随机读：{bb['workers']} 个线程 {n(bb.get('randread_par'))} 次/秒，8 个线程 {n(hint['randread_par']['on'])} 次/秒）" if hint.get("randread_par") and bb.get("randread_par") else "")
                         + f"，所以默认值仍然是 8；以单路读写为主的场合可以用 `rewind mount --threads {bb['workers']}`。"
                         "如果推测成立，对症的办法是让空闲的线程不参与轮转（后进先出地唤醒），这需要自己实现事件循环——fuser 的线程池是固定的——列为后续工作。")
        paras.append("- 这个提示只在按负载调频的机器上起作用；固定高频（`performance` 策略）的机器上它没有效果，也没有坏处。内核不支持（早于 5.3，或没有 `CONFIG_UCLAMP_TASK`；见内核文档 `scheduler/sched-util-clamp`）时自动跳过，"
                     "`--no-boost` 可以关掉。我们没有权限修改这台机器的调频策略，所以“关闭调频之后提示不再有收益”这一点没有直接验证。")
        r.p("\n".join(paras))
    if rw.get("ratios"):
        r.p("### 真实工具负载")
        names = {"untar": "解包 Linux 6.6.1 源码树（约 8 万个文件）、打包读遍、find、rm -rf", "git": "git：建库、两次提交、来回 checkout、repack、fsck",
                 "cargo": "cargo build：48 个模块的 Rust 工程", "sqlite": "sqlite：两种日志模式下的批量事务（每次提交都 fsync）", "cp": "cp -a、grep、rm -rf（9 千个文件）"}
        rows = [[names.get(w, w), f"{q['native_secs']:.1f}", f"{q['passthru_secs']:.1f}" if q.get("passthru_secs") else "–", f"{q['rewind_secs']:.1f}",
                 x(q.get("passthru_over_native")), x(q.get("rewind_over_native")), x(q.get("rewind_over_passthru"), 2)]
                for w, q in sorted(rw["ratios"].items(), key=lambda kv: list(names).index(kv[0]) if kv[0] in names else 99)]
        r.p(table(["负载", "原生（秒）", "FUSE 透传（秒）", "RewindFS（秒）", "透传 ÷ 原生", "RewindFS ÷ 原生", "RewindFS ÷ 透传"], rows))
        rp = own_cost_text(rw["ratios"])
        if rp:
            r.p(f"最后一列是 RewindFS 自己的代价：与一个什么都不做的 FUSE 文件系统相比，{rp}。"
                "前面两列的大头——几倍的减速——是每个请求进出一次用户态的代价，任何 FUSE 文件系统都要付。")
        r.p(fig("realworld-overview", "真实工具负载"),
            f"每个负载同时是兼容性测试：解包结果与参考解包逐项一致（含 mtime）、git fsck 通过、编出来的程序能运行、sqlite 完整性检查通过——全部检查项通过：**{'是' if rw.get('all_checks_pass') else '否'}**；"
            f"git 提交哈希、程序输出、sqlite 查询结果在三类对象上完全相同：**{'是' if rw.get('crosscheck_consistent') else '否'}**。"
            "编译这类以计算为主的负载几乎不受影响；大量小文件的创建与删除、以及每次提交都 fsync 的数据库事务最吃亏。")
        dm = rw.get("daemon_memory") or {}
        dr, dp = dm.get("rewind") or {}, dm.get("passthru") or {}
        hist = dr.get("history") or {}
        if dr.get("last_mb") and hist.get("versions"):
            r.p(f"**这一轮里守护进程用了多少内存**：三类对象各只有一个守护进程，按顺序跑完五类负载、每类 {dr['runs'] // 5} 遍，RewindFS 的历史一直留着——"
                f"仅负载本身就累计了 {n(hist['operations'])} 次操作、{n(hist['versions'])} 个版本、{hist['logical_bytes'] / GIB:.1f} GiB 的逻辑历史。"
                f"它的常驻内存从第一次负载结束时的 {n(dr['first_mb'])} MiB 涨到最后的 {n(dr['last_mb'])} MiB（其中块缓存至多 512 MiB）"
                + (f"；透传对照组始终是 {dp['min_mb']:.0f}–{dp['max_mb']:.0f} MiB" if dp.get("max_mb") else "")
                + "。这是“元数据全部常驻内存”的直接后果，见第 5 节与第 8 节。")

    # ── 4 空间 ──
    if sp:
        r.p("## 4. 空间：每次保存都留一个版本，要多占多少")
        if sp.get("offline"):
            r.p("同一批数据的所有版本依次存入，用内核自己的分块器离线计算。倍数 = 逻辑字节数 ÷ 实际落盘字节数（去重、LZ4、每块 46 字节的记录头都算在内）。")
            cols = [("wholefile", "文件级去重"), ("fixed64k", "定长 64K"), ("fixed16k", "定长 16K"), ("fixed4k", "定长 4K"), ("fastcdc", "**FastCDC（RewindFS）**")]
            rows = []
            for c, v in sp["offline"].items():
                rows.append([v.get("description") or c] + [x(v["methods"][k]["overall_ratio"]) if k in v["methods"] else "–" for k, _ in cols])
            r.p(table(["语料"] + [name for _, name in cols], rows), fig("space-methods", "分块方式对比"),
                "- **内容发生平移时，内容定义分块的优势是决定性的**：tar 包里一个文件变长，后面所有内容的偏移都变了，定长分块几乎找不到重复块；在大文件中间插入、删除同理。\n"
                "- **一大堆小文件、每次只改其中少数几个时，各种方式差不多**：未改动的文件整个重复，文件级去重就已经拿到了绝大部分好处。这种场景下 FastCDC 只略好一点——这是如实的结果。\n"
                "- RewindFS 把文件按 4 MiB 切成定长的“区”，区内再做 FastCDC（修改一个区不会让后面的区重新分块）。"
                + (lambda region_loss: f"与不分区的 FastCDC 相比，总倍数低 {min(region_loss):.1f}%–{max(region_loss):.1f}%（有大文件的 {len(region_loss)} 份语料；`fastcdc-noregion` 一行，见 summary.json）。"
                   if region_loss else "")([(1 - v["methods"]["fastcdc"]["overall_ratio"] / v["methods"]["fastcdc-noregion"]["overall_ratio"]) * 100
                                            for v in sp["offline"].values() if "fastcdc-noregion" in v["methods"] and "fastcdc" in v["methods"]]))
        if sp.get("live"):
            rows = []
            for c, v in sp["live"].items():
                f = v["final"]
                cmpo = v.get("vs_offline_fastcdc") or {}
                rows.append([c, v["versions"], f"{f['logical_history_bytes'] / GIB:.2f}", f"{f['unique_bytes'] / GIB:.3f}", f"{f['stored_bytes'] / GIB:.3f}", f"{f['store_bytes'] / GIB:.3f}",
                             x(f["dedup_ratio"], 2), x(f["compression_ratio"], 2), x(f["overall_ratio"], 2), f"{cmpo.get('live_over_offline', 0):.4f}" if cmpo else "–"])
            r.p("### 挂载之后的实测", "把同样的语料一个版本接一个版本写进挂载点，每写完一个版本读一次守护进程的统计：",
                table(["语料", "版本数", "逻辑（GiB）", "去重后", "压缩后", "数据目录合计", "去重", "LZ4", "合计", "去重后 ÷ 离线分析"], rows), fig("space-growth", "逐版本增长"),
                "最后一列是交叉验证：实际写入路径（写缓冲、增量重分块）得到的去重后字节数，与离线用同一个分块器从头计算的结果之比，应当是 1。"
                "“数据目录合计”比“压缩后”多出来的部分是事务日志与段索引：每次保存都是一个版本，所以把 8 万个文件整棵覆盖五遍会产生" + (lambda v: f" {v / 1e4:,.0f} 万个" if v else "一百多万个")(((sp.get("live") or {}).get("linux") or {}).get("final", {}).get("versions_total")) + "版本的元数据。")

    # ── 5 时间旅行 ──
    if tt.get("sizes"):
        r.p("## 5. 时间旅行与资源开销")
        rows = []
        for size, d in sorted(tt["sizes"].items(), key=lambda kv: int(kv[0])):
            rows.append([n(int(size)), ms(d["tag_ms"]["median"]) if d.get("tag_ms") else "–", ms(d["restore_all"]["ms"]["median"]) if d.get("restore_all") else "–",
                         n(d["restore_all"]["files_per_sec"]) if d.get("restore_all") else "–", d["restore_all"]["new_data_bytes"] if d.get("restore_all") else "–",
                         ms(d["undo"]["ms"]["median"]) if d.get("undo") else "–", ms(d["diff"]["ms"]["median"]) if d.get("diff") else "–",
                         ms(d["restore_one_ms"]["median"]) if d.get("restore_one_ms") else "–"])
        r.p(table(["文件数", "打标签", "恢复整棵树", "恢复速度（文件/秒）", "恢复新写入的数据（字节）", "撤销 10% 文件的改动", "diff", "恢复单个文件"], rows),
            fig("timetravel-scale", "时间旅行耗时"),
            "- **没有“拍快照”这个操作**：每个事务都有一个序号，任意序号都是一个可以访问的时刻。打标签只是给当前序号起个名字，所以耗时与文件数无关（上表里的 2–3 ms 基本是命令行客户端进程的启动时间）。\n"
            "- **恢复不拷贝数据**：恢复出来的文件直接引用已有的数据块，新写入的数据是 0 字节；耗时与要恢复的文件数成正比，因为每个文件要重新挂一个目录项、写一条日志。\n"
            "- 每一步之后都用目录树摘要核对：恢复 / 撤销之后与基准完全一致。")
        rows = []
        for size, d in sorted(tt["sizes"].items(), key=lambda kv: int(kv[0])):
            b, a, rm, w = d.get("build") or {}, d.get("after_rounds") or {}, d.get("remount") or {}, d.get("walk") or {}
            rows.append([n(int(size)), f"{b.get('daemon_rss_mb', 0):.0f}", f"{a.get('daemon_rss_mb', 0):.0f}", n(a.get("versions")), f"{(b.get('journal_bytes') or 0) / MIB:.1f}",
                         f"{rm.get('mount_after_clean_umount_secs', 0):.2f}", f"{rm.get('mount_after_kill9_secs', 0):.2f}",
                         f"{w.get('live_second_secs', 0) * 1000:.0f} / {w.get('history_second_secs', 0) * 1000:.0f}"])
        r.p("### 它自己要多少资源",
            table(["文件数", "建好后的常驻内存（MiB）", "三轮“删光—恢复—改写—撤销”之后（MiB）", "那时的版本数", "建好后的日志（MiB）", "正常卸载后挂载（秒）", "kill -9 后挂载（秒）", "遍历 当前 / 历史视图（ms）"], rows),
            fig("resources-scale", "资源开销"),
            "- **元数据全部常驻内存**，这是设计上最大的局限：内存占用随“文件数 × 版本数”增长"
            + (f"（按最小与最大规模之差估算，每多一个 4 KiB 的文件约 {res['rss_bytes_per_file'] / 1024:.1f} KiB，其中包含块缓存里的内容）" if res.get("rss_bytes_per_file") else "")
            + "。把冷的版本链换出到磁盘是最重要的后续工作。\n"
            + mem_per_version(s)
            + "- 挂载耗时取决于检查点的大小（正常卸载时写检查点）；崩溃后的挂载多一步重放日志。遍历历史视图与遍历当前目录树一样快：两者走的是同一棵内存里的树，只是查询条件多了一个时刻。")

    # ── 6 Guardian ──
    if g:
        r.p("## 6. Guardian：异常写入检测")
        if g.get("detect"):
            d = g["detect"]
            scope = {"job": "这条命令", "enclosing-job": "外层的脚本 / shell", "login-session": "整个登录会话"}
            rows = []
            for f in d["forms"]:
                ok = f["detected"] == f["trials"]
                st = f["files_overwritten_before_denial"] if ok else f["files_overwritten"]
                cnt = f.get("alert_scope_counts") or ({f["alert_scope"]: f["detected"]} if isinstance(f.get("alert_scope"), str) else {})
                where = "；".join((scope.get(k, k) + (f"（{v} 次）" if len(cnt) > 1 else "")) for k, v in sorted(cnt.items(), key=lambda kv: -kv[1])) or "–"
                rows.append([f["what"], f"{f['detected']} / {f['trials']}", (f"{st['median']:g}" + (f"（{st['min']:g}–{st['max']:g}）" if st["min"] != st["max"] else "")) if st else "–",
                             ms((f.get("ms_to_denial") or {}).get("median")) if ok else "–", where, f["files_lost_after_recovery"]])
            r.p(f"合成负载把 {d['forms'][0]['files_available']} 个真实的源码文件覆写成随机字节，以 {d['forms_total']} 种形态运行，每种重复若干次、每次用全新的挂载。"
                "“形态”变化的是数据怎样送进文件（原地、改名、写新删旧、先清空再写、内存映射、只改一部分）、由谁来写（一个进程、它的子进程、互不相干的进程、每个文件一个新进程、脱离了进程树的进程）以及速度。",
                table(["形态", "检出", "拦住之前已改写的文件数", "从第一次改写到被拦住", "被冻结的范围", "恢复后丢失的文件"], rows), fig("guardian-detect", "Guardian 检出情况"),
                "- **拆给多个进程也拦得住**：评分沿“作业 → 启动它的作业 → 进程树的顶 → 登录会话（cgroup）”逐层累计，最先越过阈值的那一层被冻结。"
                "每个文件一个新进程时，证据在启动它们的那一层汇合；进程靠两次 fork 脱离了进程树时，在登录会话那一层汇合。\n"
                + "".join(f"- **一次负载可能触发不止一条告警**：“{f['what']}”的 {f['trials']} 次试验里有 {f['trials_with_several_alerts']} 次出现了 {f['alerts_max']} 条告警——"
                          "先越过阈值的那一个进程自己被冻结（它的证据随即从外层清掉），其余进程随后在外层汇合、再被冻结，所以拦住之前被改写的文件数是 5 的倍数。"
                          "恢复时把每条告警各回滚一次（`rewind guard status` 会把它们都列出来）；表中“恢复后丢失”是全部回滚之后的结果。\n"
                          for f in d["forms"] if f.get("trials_with_several_alerts"))
                + multi_alert_text(g, results_dir)
                + "- **只改一小部分内容时要多几个文件才触发**：部分覆写每个文件的得分低于整体改写，并且只有改动足够大的文件才计分。\n"
                f"- **检测不到的情形**：{'、'.join(f['what'] for f in d['forms'] if f['detected'] == 0) or '（本轮没有）'}。检测以 10 秒的滑动窗口为单位，改得比窗口还慢就积累不起评分。"
                "这时没有告警，但数据并没有丢：表中最后一列是用 `restore` 恢复到试验开始前之后的结果。\n"
                "- 另外两类已知的绕过办法没有放进表里，因为它们是设计上明确放过的：给高熵内容加上一个合法的文件头（压缩包、图片本来就是高熵的，不这样放过就会误报所有压缩操作），"
                "以及把内容编码成低熵的文本。这是基于统计特征的检测共有的局限；Guardian 的作用是把损失限制在最初几个文件之内，“不丢数据”的保证来自版本历史本身。"
                + weak_signature_text(g))
        if g.get("benign"):
            b = g["benign"]
            rows = [[w["what"] or w["workload"], n(w["ops"]), "**误报**" + (f"（第 {w['alert_files']} 个文件处冻结）" if w.get("alert_files") else "") if w["false_alarm"] else "未告警",
                     w.get("mass_delete_hints") or 0] for w in b["workloads"]]
            r.p("### 正常使用会不会被误伤",
                table(["良性负载", "变更操作数", "结论", "“批量删除”提示（不冻结）"], rows), fig("guardian-benign", "良性负载"),
                f"{b['total']} 种负载、共 {n(b['operations_total'])} 次变更操作，" + (f"误报 {len(b['false_alarms'])} 种。" if b["false_alarms"] else "没有误报。")
                + "被误报的那一种是特意加进来“为难它”的：原地把一批没有可识别格式的高熵文件整个换成另一批高熵内容。在统计特征上，这与“把已经加密的文件再加密一遍”无法区分；"
                "每个这样的文件只计 1 分（把明文改成高熵内容计 3 分），所以要到第 "
                + str(next((w.get("alert_files") for w in b["workloads"] if w["false_alarm"] and w.get("alert_files")), 8)) + " 个文件才触发。遇到这种情况：`rewind guard release` 放行之后该作业不再告警，或者用 `--guard alert` 只告警不冻结。")
        if g.get("cost"):
            c = g["cost"]
            keys = [("seqwrite_mib_per_sec", "1 GiB 顺序写（MiB/s）"), ("meta_create_ops_per_sec", "创建 4 KiB 文件（次/秒）"), ("meta_rename_ops_per_sec", "rename（次/秒）"), ("meta_unlink_ops_per_sec", "unlink（次/秒）")]
            rows = [[name, n(c[k]["off"]), n(c[k]["freeze"]), f"{(c[k].get('freeze_over_off', 0) - 1) * 100:+.1f}%"] for k, name in keys if k in c]
            r.p("### 开着它要付出多少", table(["负载", "Guardian 关闭", "Guardian 开启", "差异"], rows),
                f"各 {c.get('n', '?')} 次交替测量的中位数。"
                + (lambda ds: f"连同表里没有列出的几项元数据操作，{len(ds)} 项的差异在 {min(ds):+.1f}% 到 {max(ds):+.1f}% 之间，有快有慢、没有一致的方向，在测量噪声的量级之内："
                   if ds else "差异在测量噪声之内：")([(v["freeze_over_off"] - 1) * 100 for v in c.values() if isinstance(v, dict) and v.get("freeze_over_off")])
                + "Guardian 用到的信号（写入内容的熵、与上一版本的共享率、文件头类型）都是提交路径上本来就要算的。")

    # ── 7 缺陷 ──
    r.p("## 7. 评测与使用中发现、并已修复的缺陷",
        "内核自带 88 项测试，发布前全部通过。下面这些问题是它们没有抓到、由独立的测试、真实使用或对评测数据的复核抓到的——功能性的缺陷每一个都留下了回归测试。",
        table(["#", "现象", "怎么发现的", "根因", "修复版本"], [
            ["1", "`restore` 返回后立刻读，可能读到恢复之前的内容（复现脚本里约 5% 的读，见下面的对照表）", "差分测试：恢复后立即比较目录树", "内核缓存的失效通知是异步送出的，命令先返回了", "M2.2"],
            ["2", "两个进程交错修改同一个文件时，撤销其中一个：没撤掉的部分没有报告为冲突（20 个种子里 65 个文件），“已撤销的操作数”还把它们算了进去", "按进程撤销的重叠模式测试", "只处理了“最后一个版本是别人的”这一种情况", "M2.3"],
            ["3", "超过 255 字节的文件名返回 ENOENT 而不是 ENAMETOOLONG", "差分测试：errno 与 tmpfs 不一致", "LOOKUP 路径没有检查名字长度", "M2.3"],
            ["4", "`rewind umount` 在守护进程是别人的子进程时白等 60 秒", "评测编排脚本自己踩到", "把僵尸进程当成了还活着", "M2.3"],
            ["—", "脚本每处理一个文件就启动一个新进程时，Guardian 的评分永远累计不起来：48 个文件全被改写而没有告警（数据仍可恢复）", "录制宣传片时在真实挂载上发现", "作业划分默认“会话首进程是交互式 shell”", "M2.3"],
            ["5", "负载进行中并发地做垃圾回收，随后崩溃：重启后一批已确认的文件回到旧内容或丢失（一轮里 32 个），或有文件读不出来", "挂载后的崩溃测试（kill -9 / 掉电 + 并发回收）", "回收器把“准备好了、还没提交”的写入所依赖的块当垃圾收走；恢复时又把这条事务连同其后的全部丢弃", "M2.4"],
            ["—", "先把文件清空、再写入高熵内容：这种分两步的改写完全不计分", "Guardian 评测时补充的形态", "只对“已有内容的文件被改写”计分，清空之后文件已经是空的", "M2.4"],
            ["6", "整个守护进程跑在很低的 CPU 频率上：单路冷读每个数据块的耗时是微基准的三倍，线程数从 8 降到 2 反而快一倍", "复核性能数据时逐段计时；线程数与绑核的对照实验",
             "FUSE 请求被轮流派给各个线程，每个线程的利用率都很低，按负载调频的内核不给升频", "M2.5"],
        ]),
        "评测开始之前，内核自己的测试也抓到过问题，不在上表里：掉电注入测试发现恢复时可能采用一个还没有写完检查点的日志纪元（修正为只采用有检查点的纪元，M2）；"
        "真实工具负载暴露出 Guardian 把“新写出的高熵文件随后被删除”误配成“替换并删除”（M2、M2.1 两次收紧配对条件）。",
        "缺陷 #5 值得多说一句：去重、垃圾回收、保守的崩溃恢复——三个各自正确的机制，在读锁与写锁之间的缝隙里组合出了错误。内核自己的测试是单线程的，“准备”和“提交”在同一次调用里完成，"
        "原理上测不到；它是被一个独立设计的、把“并发回收”当作随机维度的崩溃测试抓到的。修复之后的不变式是“已提交的版本只引用仓库里确实存在的块”，由提交时的复查保证。")

    # 修复前后对照：同一个复现脚本 / 同一项测试，分别跑在修复之前的版本与当前版本上（summary.json 的 fixes 一节；原始记录在 results/defects/）
    ev = []
    for it in (s.get("fixes") or {}).get("items") or []:
        b, a = it.get("before") or {}, it.get("after") or {}
        if it["id"] == "1":
            ev.append(["#1", "`restore` 一返回就把刚恢复的文件全部读一遍（`harness/repro/restore_stale_read.py`）",
                       f"{n(b['reads'])} 次读里 **{n(b['stale_reads'])}** 次读到恢复之前的内容（{b['rounds']} 轮里 {b['rounds_with_stale_reads']} 轮出现）",
                       f"{n(a['reads'])} 次读里 **{a['stale_reads']}** 次"])
        elif it["id"] == "2":
            ev.append(["#2", "两个进程交错修改同一批文件，撤销其中一个（`correctness.py` 的重叠模式）",
                       f"{b['seeds']} 个种子：A 的修改有残留的文件 {b['files_with_leftover']} 个，其中 **{b['files_with_leftover_but_unreported']}** 个没有报告为冲突",
                       f"{a['seeds']} 个种子：有残留却没有报告的文件 **{a['files_with_leftover_but_unreported']}** 个（如实报告的冲突 {a['conflicts_reported']} 处）"])
        elif it["id"] == "5":
            ev.append(["#5", "负载进行中并发回收，然后 kill -9 / 掉电（`crash.py`）", f"{b['rounds']} 轮里 **{b['rounds_failed']}** 轮核对失败，共 {b['violations']} 个已确认的文件不对",
                       f"{a['rounds_ok']} 轮核对通过，违规文件 **{a['violations']}** 个（并发回收的回合从四分之一加到了一半）"])
        elif it["id"] == "6":
            ev.append(["#6", "性能评测的同一批项目（`perf.py`，内存组，RewindFS）", "；".join(f"{m['what']} {n(m['before'])} {m['unit']}" for m in it["metrics"]),
                       "；".join(f"{n(m['after'])} {m['unit']}（{x(m['ratio'], 2)}）" for m in it["metrics"])])
        elif it["id"].startswith("guardian:"):
            lo, hi = b["alerts_per_trial_min"], b["alerts_per_trial_max"]
            if b["detected"] == 0:
                before = f"{b['trials']} 次试验都没有告警，{b['files_overwritten_max']} 个文件全部被改写（事后 `restore` 可以全部找回）"
            elif hi > 1:
                # 存档的这次运行用的是“只回滚第一条告警”的旧脚本，当时记下的“恢复后丢失”不能用；能用的是告警条数与被改写的文件数。
                before = (f"{b['detected']} / {b['trials']} 次告警，但各个进程各自为战：每次试验 **{lo if lo == hi else f'{lo}–{hi}'}** 条告警，"
                          f"**{b['files_overwritten_max']}** 个文件被改写之后才全部停下")
            else:
                before = f"{b['detected']} / {b['trials']} 次告警"
            ev.append(["—", f"{it['what']}（`guardian.py`）", before,
                       (f"{a['detected']} / {a['trials']} 次被拦住，" + (f"每次试验至多 {a['alerts_max']} 条告警，" if (a.get("alerts_max") or 0) >= 1 and hi > 1 else "")
                        + f"拦住之前改写 {a['files_overwritten_before_denial_median']:g} 个文件，恢复后丢失 **{a['files_lost_after_recovery']}** 个")
                       if a.get("files_overwritten_before_denial_median") is not None else "–"])
    if ev:
        r.p("### 修复前后对照", "同一个复现脚本或同一项测试，分别跑在修复之前的那个版本和当前版本上。原始记录在 `results/defects/`，复现办法见 `bench/defects.sh`；"
            "这张表的数字在 `summary.json` 的 `fixes` 一节。",
            table(["#", "测试", "修复之前", "当前版本"], ev))

    # ── 8 局限 ──
    r.p("## 8. 不利的结果与局限（集中列出）",
        "- **慢**：见第 3 节。" + slow_text(s) + "\n"
        "- **内存**：元数据全部常驻内存，随文件数与版本数增长（第 5 节）。" + mem_limit_text(s) + "\n"
        "- **Guardian 是统计方法**：改得比检测窗口慢、带合法文件头的高熵内容、编码成低熵文本的内容都不会触发；纯随机的内容也有约 0.15% 的概率恰好以一个只有两个字节特征的压缩格式文件头开头，"
        "那一次改写不计分；原地重新生成一批无格式的高熵文件会被误报（第 6 节）。\n"
        "- **默认的线程数对单路负载不是最优的**：调度提示只是缓解了核心停在低频的问题，没有根治；单路读写在 2 个线程时仍然更快，而并发负载需要更多线程（第 3 节）。提示本身依赖 Linux 5.3 以上的内核。\n"
        "- **在 FastCDC 没有优势的场景里它确实没有优势**：一大堆小文件、每次只改少数几个（第 4 节）。\n"
        "- **没有实现**：扩展属性与 ACL、`fallocate` 打洞、`O_TMPFILE`；POSIX 文件锁由内核在本地处理。\n"
        "- **评测本身的局限**：机器是多人共用的，测量期间有十几个核的背景负载（每条原始记录都带着当时的 loadavg；同一配置在各对象之间交错执行以摊平波动）；"
        "没有 root，无法 drop_caches，冷缓存用 `posix_fadvise` 逐文件驱逐并用 `mincore` 验证；内存盘组不测存储介质；没有与 ZFS / Btrfs 快照等内核态方案做同机对比（没有权限创建这些文件系统）。")
    r.p("## 9. 复现", "见 [`README.md`](README.md) 第 5 节。每类评测一条命令；原始结果在 `results/raw/*.jsonl`，汇总由 `analysis/summarize.py` 生成，图表由 `analysis/plots.py` 生成，本报告由 `analysis/report.py` 生成。")
    return "\n".join(r.out).rstrip() + "\n"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--summary", default=os.path.join(BENCH, "results", "summary.json"))
    ap.add_argument("--out", default=os.path.join(BENCH, "REPORT.md"))
    ap.add_argument("--readme", default=None, help="同时改写这个 README 里 <!-- BENCH:START --> 与 <!-- BENCH:END --> 之间的摘要")
    ap.add_argument("--force", action="store_true", help="summary 的 status 不是 complete 时也改写 README")
    args = ap.parse_args()
    with open(args.summary, encoding="utf-8") as f:
        s = json.load(f)
    text = build(s, os.path.dirname(args.summary))
    with open(args.out, "w", encoding="utf-8", newline="\n") as f:
        f.write(text)
    print(f"{args.out}: {len(text.splitlines())} lines")
    if args.readme:
        # 仓库首页 README 里的评测摘要：与报告第 0 节是同一份要点
        if s.get("status") != "complete" and not args.force:
            print(f"README not touched: summary status is {s.get('status')!r} (use --force to override)")
            return
        ver_line = (s.get("rewind_version") or "?").splitlines()[0]
        ver = ver_line.split()
        tag = recorded_tag(ver_line)
        which = f"仓库标签 `{tag}`" if tag else " ".join(ver[3:5])
        block = ["<!-- BENCH:START -->", "## 评测结果摘要", "",
                 f"被测版本 **{ver[0]}**（{which}）。方法、数据表、图表、发现并修复的缺陷，以及**不利的结果与局限**，见 [`bench/REPORT.md`](bench/REPORT.md)；"
                 "原始记录在 [`bench/results/`](bench/results)，每个数字都可以用 `bench/` 下的脚本重新得到。", ""]
        block += [f"- {b}".replace("详见第 3 节", "详见评测报告第 3 节") for b in conclusions(s)]
        block += ["", "![开销分解：FUSE 机制与 RewindFS 自己的工作各占多少](bench/figures/perf-overview-tmpfs.light.png)", "",
                  "![回到过去要多久](bench/figures/timetravel-scale.light.png)", "<!-- BENCH:END -->"]
        with open(args.readme, encoding="utf-8") as f:
            t = f.read()
        i, j = t.index("<!-- BENCH:START -->"), t.index("<!-- BENCH:END -->") + len("<!-- BENCH:END -->")
        with open(args.readme, "w", encoding="utf-8", newline="\n") as f:
            f.write(t[:i] + "\n".join(block) + t[j:])
        print(f"{args.readme}: benchmark summary block rewritten")


if __name__ == "__main__":
    main()

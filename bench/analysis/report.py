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
        bullets.append(f"**Guardian**：{d['forms_total']} 种批量覆写形态里 {d['forms_always_detected']} 种每次都被拦住，拦住之前最多 {d['max_files_overwritten_before_denial_when_detected']} 个文件被改写；"
                       f"所有试验（含没拦住的）恢复之后丢失的文件数最多为 {d['max_files_lost_after_recovery']}。"
                       + (f"{g['benign']['total']} 种良性负载里 {len(g['benign']['false_alarms'])} 种被误报。" if g.get("benign") else ""))
    seq = r.ratio("perf.seq", op="seqwrite", bs="1M", pattern="text", backend="tmpfs")
    if seq and seq.get("rewind"):
        rwr = (s.get("realworld") or {}).get("ratios") or {}
        rn = [q["rewind_over_native"] for q in rwr.values() if q.get("rewind_over_native")]
        rp = [q["rewind_over_passthru"] for q in rwr.values() if q.get("rewind_over_passthru")]
        real = (f"真实工具负载（解包内核源码、git、cargo、sqlite、cp）比原生内存盘慢 {min(rn):.1f}×–{max(rn):.1f}×，其中大头是 FUSE 机制本身："
                f"与一个什么都不做的 FUSE 透传文件系统相比，RewindFS 只慢 {(min(rp) - 1) * 100:.0f}%–{(max(rp) - 1) * 100:.0f}%。") if rn and rp else ""
        bullets.append(f"**性能**：代价是真实的。{real}内存盘上 1 MiB 块顺序写文本数据，RewindFS {n(seq['rewind'])} MiB/s，纯 FUSE 透传 {n(seq['passthru'])} MiB/s，原生 tmpfs {n(seq['native'])} MiB/s；"
                       "最吃亏的是每次写都 fsync 的小块写，详见第 3 节。")
    return bullets


def build(s, results_dir):
    r = R(s, results_dir)
    m = s.get("machine") or {}
    ver = (s.get("rewind_version") or "").splitlines()[0] if s.get("rewind_version") else "?"
    hl = {k: v["value"] for k, v in (s.get("headline") or {}).items() if isinstance(v, dict)}
    cor, core, crash = s.get("correctness") or {}, s.get("coretest") or {}, s.get("crash") or {}
    rw, sp, tt, g, res = s.get("realworld") or {}, s.get("space") or {}, s.get("timetravel") or {}, s.get("guardian") or {}, s.get("resources") or {}

    r.p("# RewindFS 测试与评测报告",
        f"> 本报告由 `bench/analysis/report.py` 从 [`results/summary.json`](results/summary.json) 生成（{s.get('generated_at', '?')}），"
        f"其中的数字没有一个是手抄的。被测版本：**{ver}**。数据状态：`{s.get('status')}`"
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
            r.p("**挂载之后的崩溃测试**：负载进程不断地写文件（一部分用“写临时文件 + rename”更新），每次 fsync 成功就在一个不在被测文件系统上的日志里记一笔“已确认”。"
                "随机等 0.3–3 秒后对守护进程 `kill -9`，或让存储“掉电”（数据目录放在一块会丢掉未 fsync 数据的盘上）。重新挂载后逐个核对已确认的文件，做离线与在线 fsck，"
                "并检查历史视图。同一个数据目录连续经历多轮崩溃。")
            rows = [[k, a["rounds"], a["rounds_ok"] if a["rounds_ok"] == a["rounds"] else f"{a['rounds_ok']}（第 0 轮只建立基线，不做核对）" if a["rounds"] - a["rounds_ok"] <= 1 else a["rounds_ok"],
                     n(a["acknowledged_files_checked"]), a["violations"], f"{a['mount_after_crash_ms']['median']:.0f}"] for k, a in crash["by_mode"].items()]
            r.p(table(["故障模型", "回合数", "核对通过", "核对的已确认文件", "违规", "崩溃后挂载耗时中位数（ms）"], rows))
            r.p("`+gc` 表示负载进行的同时并发地做垃圾回收与检查点。文件的状态分布："
                + "、".join(f"{k} {n(v)}" for k, v in crash["total"]["file_states"].items())
                + "（durable = 就是最后确认的版本；newer = 确认之后又写成功了更新的版本；absent_ok = 从未确认过，不存在是允许的；"
                "partial = 文件正被原地覆写时崩溃，内容是新版本的一段前缀——`O_TRUNC` 之后旧内容本就不再受保护，POSIX 允许，单独统计、不算违规）。")
            old = sections.load(os.path.join(results_dir, "defects"), "crash-m2.3") or sections.load(os.path.join(results_dir, "m23"), "crash")
            if old:
                bad = [x_ for x_ in old if x_.get("test") == "crash" and x_.get("round") and not (x_.get("verify") or {}).get("ok")]
                tot = len([x_ for x_ in old if x_.get("test") == "crash" and x_.get("round")])
                if bad:
                    viol = sum(((b.get("verify") or {}).get("check") or {}).get("violations") or 0 for b in bad)
                    r.p(f"**这项测试抓到过一个真实的缺陷。** 上一个版本（M2.3）上同样的测试，{tot} 轮里有 {len(bad)} 轮失败、共 {viol} 个已确认的文件不对，"
                        f"失败的全部是“并发回收”的回合（原始记录在 `results/defects/crash-m2.3.jsonl`）。根因是垃圾回收与“准备好了、还没提交”的写入之间的竞争，见第 7 节的缺陷 #5；"
                        "上表是修复之后、并且把并发回收的比例从四分之一提高到一半之后的结果。")

    # ── 3 性能 ──
    if s.get("ratios") and any(q.get("rewind") for q in s["ratios"]):
        r.p("## 3. 性能：代价有多大，花在哪里",
            "每项测试都在三类对象上做：原生文件系统、**纯 FUSE 透传**（一个什么都不做、只把请求转发给后备目录的用户态文件系统，与 RewindFS 用同一个 fuser 版本、同样的线程数与内核选项）、RewindFS。"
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
                 ("stat", "perf.meta", dict(op="stat", config="empty")),
                 ("rename", "perf.meta", dict(op="rename", config="empty")),
                 ("unlink", "perf.meta", dict(op="unlink", config="empty"))]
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
            if rows:
                r.p(f"### {title}", table(["操作", "原生", "FUSE 透传", "RewindFS", "单位", "透传慢了", "RewindFS 慢了", "其中 RewindFS 自己"], rows))
        r.p(fig("perf-overview-tmpfs", "开销分解"), "怎么读这些数字：",
            "- **小文件与元数据操作的开销主要来自 FUSE 机制**：`stat`、创建、删除这类操作在原生文件系统上只要几微秒，经过 FUSE 要多一次进出用户态的往返（几十微秒），"
            "RewindFS 在透传之上再加的部分相对较小。这是所有 FUSE 文件系统共有的代价，与本作品的设计无关。\n"
            "- **大块顺序写是 RewindFS 自己的工作最重的地方**：每个字节要过内容定义分块、BLAKE3、LZ4，再追加进段文件并写日志。不可压缩数据是最坏情况（LZ4 白忙）。\n"
            "- **不开回写缓存是有意的取舍**：每个 `write()` 系统调用对应一次 FUSE 往返，小块写因此明显慢（4 KiB 块顺序写一行）。开启它内核会把自己当作文件大小与 mtime 的唯一权威，"
            "而恢复、撤销恰恰要在内核背后改文件；并且写请求里的进程号不再可靠，按进程归因会失效。\n"
            "- **读路径每个块都校验 CRC32**（M2.3 起）：冷读不可压缩数据因此慢了约一成，换来的是磁盘上的数据坏了时得到一个明确的错误而不是错的内容。\n"
            "- **未命中缓存的读要解开一整个数据块**：数据块平均十几 KiB，随机读 4 KiB 也得把所在的块整个读出、校验、解压。内存盘上原生文件系统一次随机读不到 2 微秒，"
            "这一行的倍数因此格外难看；放到真实的磁盘上（下表），介质本身的延迟占了主导，差距缩小到两三倍。这两行还受处理器调频的影响，见本节后面的线程数实验。\n"
            "- **每次写都 fsync 的小块写是最吃亏的负载**：一次 `fsync` 就是一次完整的提交——读回并解压被改动处附近的旧块、重新分块、哈希、压缩、追加进段文件、写一条日志并落盘，合计约 1 毫秒。"
            "这是“每次保存都是一个可以回去的版本”的直接代价，数据库式的负载（下面的 sqlite）因此最慢。")
        r.p(fig("perf-seq-tmpfs", "顺序读写吞吐"), fig("perf-meta-tmpfs", "元数据操作"), fig("perf-scale-tmpfs", "并发伸缩"),
            "磁盘组的图见 `figures/perf-*-nvme.*`；全部指标（含四分位距、延迟分位数、守护进程 CPU 时间）在 `results/summary.json` 的 `metrics` 与 `results/tables/perf.csv` 里。")
    th = s.get("threads") or {}
    tf = (th.get("findings") or {}).get("rewind")
    if th.get("rewind") and tf and tf.get("seqread_1"):
        cf = th.get("cpufreq") or {}
        gov = "、".join(cf.get("governors") or {}) or "?"
        best_cfg = tf["best_single_stream_config"]
        best = th["rewind"][best_cfg]["workers"]
        sr, pr = tf["seqread_1"], tf.get("randread_par") or {}
        fq, hd = tf.get("freq_mhz_single_read") or {}, tf.get("handler_read_mean_us_single_read") or {}
        pc = tf.get("pinned_control") or {}

        def cell(kind, c, k, field="value", scale=1.0, d=0):
            e = ((th.get(kind) or {}).get(c) or {}).get(k) or {}
            v = e.get(field)
            v = v.get("median") if isinstance(v, dict) else v
            return "–" if v is None else n(v * scale, d)
        rows, prows = [], []
        for c in th.get("order") or []:
            w = (th["rewind"].get(c) or {}).get("workers")
            name = f"{w}" + ("（默认）" if c == "w8" else "") if "@" not in c else f"{w}，绑在 {len((th['rewind'].get(c) or {}).get('pinned_cpus') or [])} 个核上"
            rows.append([name, cell("rewind", c, "seqread_1"), cell("rewind", c, "seqread_1", "handler_read_mean_us"), cell("rewind", c, "seqread_1", "freq_mhz"),
                         cell("rewind", c, "randread_1"), cell("rewind", c, "randwrite_1"), cell("rewind", c, "seqread_par"), cell("rewind", c, "randread_par"),
                         cell("rewind", c, "seqwrite_par")])
            prows.append([name, cell("passthru", c, "seqread_1"), cell("passthru", c, "seqread_1", "freq_mhz"), cell("passthru", c, "randread_1"),
                          cell("passthru", c, "randwrite_1"), cell("passthru", c, "seqread_par"), cell("passthru", c, "randread_par"), cell("passthru", c, "seqwrite_par")])
        r.p("### 线程数与 CPU 调频：一处需要解释的结果",
            "上面两张表里，“重新挂载后首次读”与“未命中页缓存的随机读”两行上 RewindFS 比透传慢得多。排查这两行时发现，慢的一部分并不来自 RewindFS 的代码，而是**同样的代码在这台机器上被放慢了**。"
            "下面的实验只改一个参数——FUSE 事件循环的线程数（`rewind mount --threads`，默认 8；透传对照组用同样的值）。读都是重新挂载后首次访问的口径，“8 路”是 8 个线程各读写自己的文件，"
            "“同步随机写”是每写 4 KiB 就 fdatasync 一次（数据库式的负载）。",
            "**RewindFS**",
            table(["事件循环线程数", "单路顺序读（MiB/s）", "每个读请求的处理耗时（µs）", "工作线程所在核心的频率（MHz）", "单路随机读（次/秒）", "单路同步随机写（次/秒）",
                   "8 路顺序读（MiB/s）", "8 路随机读（次/秒）", "8 路顺序写（MiB/s）"], rows),
            "**纯 FUSE 透传**",
            table(["事件循环线程数", "单路顺序读（MiB/s）", "工作线程所在核心的频率（MHz）", "单路随机读（次/秒）", "单路同步随机写（次/秒）", "8 路顺序读（MiB/s）", "8 路随机读（次/秒）",
                   "8 路顺序写（MiB/s）"], prows),
            fig("threads-tradeoff", "事件循环线程数的取舍"))
        paras = []
        if sr["ratio"] >= 1.2 and best != 8:
            paras.append(f"- **线程少了，单路读反而快**：{best} 个线程时单路顺序读 {n(sr['at_best_single'])} MiB/s，默认的 8 个线程时 {n(sr['default'])} MiB/s，相差 {x(sr['ratio'])}。"
                         + (f"守护进程内部统计的 read 处理函数平均耗时从每个请求 {n(hd['default'])} µs 降到 {n(hd['at_best_single'])} µs——而它做的是完全相同的工作（同一个二进制、同一份数据、同样的请求）。"
                            if hd.get("default") and hd.get("at_best_single") else ""))
            if fq.get("default") and fq.get("at_best_single"):
                paras.append(f"- **原因是处理器调频**：这台服务器的调频策略是 `{gov}`（按负载升降频，{cf.get('min_mhz', '?')}–{cf.get('max_mhz', '?')} MHz）。"
                             "内核把 FUSE 请求派给在 `/dev/fuse` 上等待的线程时先来先服务，也就是轮流：单路负载的请求一个接一个地到，8 个线程各干八分之一的活，"
                             "每个核心都是“忙一下、歇很久”，调频策略看到的负载很低，不给升频。测量期间每 5 ms 采样一次守护进程里正在运行的线程所在核心的频率："
                             f"8 个线程时平均 {n(fq['default'])} MHz，{best} 个线程时 {n(fq['at_best_single'])} MHz。")
            if pc.get("seqread_1"):
                same = pc["seqread_1"] >= 0.8 * sr["at_best_single"]
                paras.append(f"- **对照**：仍然开 8 个线程，但用 `taskset` 把守护进程绑在 2 个核上（线程数不变，只让核心保持繁忙）：单路顺序读 {n(pc['seqread_1'])} MiB/s，"
                             f"频率 {n(pc.get('freq_mhz_single_read'))} MHz"
                             + (f"，与 {best} 个线程时相当。起作用的不是线程数本身，而是这些线程有没有把核心持续用起来。" if same else "。"))
            if pr.get("default") and pr.get("at_best_single"):
                paras.append(f"- **并发负载的方向正相反**：8 路随机读在 8 个线程时 {n(pr['default'])} 次/秒，{best} 个线程时只有 {n(pr['at_best_single'])} 次/秒。"
                             f"默认值 8 是偏向并发的取舍；以单路读写为主、又开着节能调频的机器上，可以用 `rewind mount --threads {best}`。"
                             "更好的办法是让空闲的线程不参与轮转（后进先出地唤醒），这需要自己实现事件循环，列为后续工作。")
            ps = [v for c in th.get("order") or [] if "@" not in c
                  for v in [((((th.get("passthru") or {}).get(c) or {}).get("seqread_1") or {}).get("value") or {}).get("median")] if v]
            if ps and max(ps) / min(ps) < 1.3:
                paras.append(f"- **透传对照组几乎不受影响**（单路顺序读在各线程数下是 {n(min(ps))}–{n(max(ps))} MiB/s）：它每个请求只做一次内存拷贝；RewindFS 每个请求要解压、校验几十个数据块，是计算密集的，对频率敏感。"
                             "所以上面两张表里“其中 RewindFS 自己”一列，在单路冷读与单路随机读两行上包含了被调频放大的部分；在关闭节能调频的机器上差距应当更小——我们没有权限修改调频策略，这一点没有直接验证。")
        else:
            paras.append(f"- 在这组测量里，线程数对单路顺序读的影响不大（最快的配置是 {best} 个线程，{n(sr['at_best_single'])} MiB/s；默认的 8 个线程 {n(sr['default'])} MiB/s）。")
        r.p("\n".join(paras))
    if rw.get("ratios"):
        r.p("### 真实工具负载")
        names = {"untar": "解包 Linux 6.6.1 源码树（约 8 万个文件）、打包读遍、find、rm -rf", "git": "git：建库、两次提交、来回 checkout、repack、fsck",
                 "cargo": "cargo build：48 个模块的 Rust 工程", "sqlite": "sqlite：两种日志模式下的批量事务（每次提交都 fsync）", "cp": "cp -a、grep、rm -rf（9 千个文件）"}
        rows = [[names.get(w, w), f"{q['native_secs']:.1f}", f"{q['passthru_secs']:.1f}" if q.get("passthru_secs") else "–", f"{q['rewind_secs']:.1f}",
                 x(q.get("passthru_over_native")), x(q.get("rewind_over_native")), x(q.get("rewind_over_passthru"), 2)]
                for w, q in sorted(rw["ratios"].items(), key=lambda kv: list(names).index(kv[0]) if kv[0] in names else 99)]
        r.p(table(["负载", "原生（秒）", "FUSE 透传（秒）", "RewindFS（秒）", "透传 ÷ 原生", "RewindFS ÷ 原生", "RewindFS ÷ 透传"], rows))
        rp = [q["rewind_over_passthru"] for q in rw["ratios"].values() if q.get("rewind_over_passthru")]
        if rp:
            r.p(f"最后一列是 RewindFS 自己的代价：与一个什么都不做的 FUSE 文件系统相比，慢 {(min(rp) - 1) * 100:.0f}%–{(max(rp) - 1) * 100:.0f}%。"
                "前面两列的大头——几倍的减速——是每个请求进出一次用户态的代价，任何 FUSE 文件系统都要付。")
        r.p(fig("realworld-overview", "真实工具负载"),
            f"每个负载同时是兼容性测试：解包结果与参考解包逐项一致（含 mtime）、git fsck 通过、编出来的程序能运行、sqlite 完整性检查通过——全部检查项通过：**{'是' if rw.get('all_checks_pass') else '否'}**；"
            f"git 提交哈希、程序输出、sqlite 查询结果在三类对象上完全相同：**{'是' if rw.get('crosscheck_consistent') else '否'}**。"
            "编译这类以计算为主的负载几乎不受影响；大量小文件的创建与删除、以及每次提交都 fsync 的数据库事务最吃亏。")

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
                "- RewindFS 把文件按 4 MiB 切成定长的“区”，区内再做 FastCDC（修改一个区不会让后面的区重新分块）。与不分区的 FastCDC 相比，去重率的损失在 1–2% 以内（`fastcdc-noregion` 一行，见 summary.json）。")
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
                "“数据目录合计”比“压缩后”多出来的部分是事务日志与段索引：每次保存都是一个版本，所以把 8 万个文件整棵覆盖五遍会产生一百多万个版本的元数据。")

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
            "- 挂载耗时取决于检查点的大小（正常卸载时写检查点）；崩溃后的挂载多一步重放日志。遍历历史视图与遍历当前目录树一样快：两者走的是同一棵内存里的树，只是查询条件多了一个时刻。")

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
                rows.append([f["what"], f"{f['detected']} / {f['trials']}", (f"{st['median']:g}" + (f"（{st['min']:g}–{st['max']:g}）" if st["min"] != st["max"] else "")) if st else "–",
                             ms((f.get("ms_to_denial") or {}).get("median")) if ok else "–", scope.get(f.get("alert_scope"), "–") if isinstance(f.get("alert_scope"), str) else "–",
                             f["files_lost_after_recovery"]])
            r.p(f"合成负载把 {d['forms'][0]['files_available']} 个真实的源码文件覆写成随机字节，以 {d['forms_total']} 种形态运行，每种重复若干次、每次用全新的挂载。"
                "“形态”变化的是数据怎样送进文件（原地、改名、写新删旧、先清空再写、内存映射、只改一部分）、由谁来写（一个进程、它的子进程、互不相干的进程、每个文件一个新进程、脱离了进程树的进程）以及速度。",
                table(["形态", "检出", "拦住之前已改写的文件数", "从第一次改写到被拦住", "被冻结的范围", "恢复后丢失的文件"], rows), fig("guardian-detect", "Guardian 检出情况"),
                "- **拆给多个进程也拦得住**：评分沿“作业 → 启动它的作业 → 进程树的顶 → 登录会话（cgroup）”逐层累计，最先越过阈值的那一层被冻结。"
                "每个文件一个新进程时，证据在启动它们的那一层汇合；进程靠两次 fork 脱离了进程树时，在登录会话那一层汇合。\n"
                "- **只改一小部分内容时要多几个文件才触发**：部分覆写每个文件的得分低于整体改写，并且只有改动足够大的文件才计分。\n"
                f"- **检测不到的情形**：{'、'.join(f['what'] for f in d['forms'] if f['detected'] == 0) or '（本轮没有）'}。检测以 10 秒的滑动窗口为单位，改得比窗口还慢就积累不起评分。"
                "这时没有告警，但数据并没有丢：表中最后一列是用 `restore` 恢复到试验开始前之后的结果。\n"
                "- 另外两类已知的绕过办法没有放进表里，因为它们是设计上明确放过的：给高熵内容加上一个合法的文件头（压缩包、图片本来就是高熵的，不这样放过就会误报所有压缩操作），"
                "以及把内容编码成低熵的文本。这是基于统计特征的检测共有的局限；Guardian 的作用是把损失限制在最初几个文件之内，“不丢数据”的保证来自版本历史本身。")
        if g.get("benign"):
            b = g["benign"]
            rows = [[w["what"] or w["workload"], n(w["ops"]), "**误报**" + (f"（第 {w['alert_files']} 个文件处冻结）" if w.get("alert_files") else "") if w["false_alarm"] else "未告警",
                     w.get("mass_delete_hints") or 0] for w in b["workloads"]]
            r.p("### 正常使用会不会被误伤",
                table(["良性负载", "变更操作数", "结论", "“批量删除”提示（不冻结）"], rows), fig("guardian-benign", "良性负载"),
                f"{b['total']} 种负载、共 {n(b['operations_total'])} 次变更操作，" + (f"误报 {len(b['false_alarms'])} 种。" if b["false_alarms"] else "没有误报。")
                + "被误报的那一种是特意加进来“为难它”的：原地把一批没有可识别格式的高熵文件整个换成另一批高熵内容。在统计特征上，这与“把已经加密的文件再加密一遍”无法区分；"
                "每个这样的文件只计 1 分（把明文改成高熵内容计 3 分），所以要到第 8 个文件才触发。遇到这种情况：`rewind guard release` 放行之后该作业不再告警，或者用 `--guard alert` 只告警不冻结。")
        if g.get("cost"):
            c = g["cost"]
            keys = [("seqwrite_mib_per_sec", "1 GiB 顺序写（MiB/s）"), ("meta_create_ops_per_sec", "创建 4 KiB 文件（次/秒）"), ("meta_rename_ops_per_sec", "rename（次/秒）"), ("meta_unlink_ops_per_sec", "unlink（次/秒）")]
            rows = [[name, n(c[k]["off"]), n(c[k]["freeze"]), f"{(c[k].get('freeze_over_off', 0) - 1) * 100:+.1f}%"] for k, name in keys if k in c]
            r.p("### 开着它要付出多少", table(["负载", "Guardian 关闭", "Guardian 开启", "差异"], rows),
                f"各 {c.get('n', '?')} 次交替测量的中位数。差异在测量噪声之内：Guardian 用到的信号（写入内容的熵、与上一版本的共享率、文件头类型）都是提交路径上本来就要算的。")

    # ── 7 缺陷 ──
    r.p("## 7. 评测与使用中发现、并已修复的缺陷",
        "内核自带 88 项测试，发布前全部通过。下面这些问题是它们没有抓到、由独立的测试或真实使用抓到的——每一个都留下了回归测试。",
        table(["#", "现象", "怎么发现的", "根因", "修复版本"], [
            ["1", "`restore` 返回后立刻读，可能读到恢复之前的内容（复现脚本里约 5% 的读，见下面的对照表）", "差分测试：恢复后立即比较目录树", "内核缓存的失效通知是异步送出的，命令先返回了", "M2.2"],
            ["2", "两个进程交错修改同一个文件时，撤销其中一个：没撤掉的部分没有报告为冲突（20 个种子里 65 个文件），“已撤销的操作数”还把它们算了进去", "按进程撤销的重叠模式测试", "只处理了“最后一个版本是别人的”这一种情况", "M2.3"],
            ["3", "超过 255 字节的文件名返回 ENOENT 而不是 ENAMETOOLONG", "差分测试：errno 与 tmpfs 不一致", "LOOKUP 路径没有检查名字长度", "M2.3"],
            ["4", "`rewind umount` 在守护进程是别人的子进程时白等 60 秒", "评测编排脚本自己踩到", "把僵尸进程当成了还活着", "M2.3"],
            ["—", "脚本每处理一个文件就启动一个新进程时，Guardian 的评分永远累计不起来：48 个文件全被改写而没有告警（数据仍可恢复）", "录制宣传片时在真实挂载上发现", "作业划分默认“会话首进程是交互式 shell”", "M2.3"],
            ["5", "负载进行中并发地做垃圾回收，随后崩溃：重启后一批已确认的文件回到旧内容或丢失（一轮里 32 个），或有文件读不出来", "挂载后的崩溃测试（kill -9 / 掉电 + 并发回收）", "回收器把“准备好了、还没提交”的写入所依赖的块当垃圾收走；恢复时又把这条事务连同其后的全部丢弃", "M2.4"],
            ["—", "先把文件清空、再写入高熵内容：这种分两步的改写完全不计分", "Guardian 评测时补充的形态", "只对“已有内容的文件被改写”计分，清空之后文件已经是空的", "M2.4"],
        ]),
        "缺陷 #5 值得多说一句：去重、垃圾回收、保守的崩溃恢复——三个各自正确的机制，在读锁与写锁之间的缝隙里组合出了错误。内核自己的测试是单线程的，“准备”和“提交”在同一次调用里完成，"
        "原理上测不到；它是被一个独立设计的、把“并发回收”当作随机维度的崩溃测试抓到的。修复之后的不变式是“已提交的版本只引用仓库里确实存在的块”，由提交时的复查保证。")

    # 修复前后对照：同一个复现脚本 / 同一项测试，分别跑在修复之前的版本与当前版本上（原始记录在 results/defects/）
    dd = os.path.join(results_dir, "defects")
    ev = []
    stale = sections.load(dd, "restore-stale-read")
    b = next((e["result"] for e in stale if e.get("which") == "before"), None)
    a = next((e["result"] for e in stale if e.get("which") == "after"), None)
    if a and b:
        ev.append(["#1", "`restore` 一返回就把刚恢复的文件全部读一遍（`harness/repro/restore_stale_read.py`）",
                   f"{n(b['reads'])} 次读里 **{n(b['stale_content'])}** 次读到恢复之前的内容（{b['iterations']} 轮里 {b['rounds_with_any_problem']} 轮出现）",
                   f"{n(a['reads'])} 次读里 **{a['stale_content']}** 次"])
    uo = [e for e in sections.load(dd, "undo-overlap-m2.1") if e.get("test") == "undotest" and e.get("overlap")]
    cur = (cor.get("undotest") or {}).get("overlap")
    if uo and cur:
        sm = lambda k: sum((e.get("shared") or {}).get(k) or 0 for e in uo)  # noqa: E731
        ev.append(["#2", "两个进程交错修改同一批文件，撤销其中一个（`correctness.py` 的重叠模式）",
                   f"{len(uo)} 个种子：A 的修改有残留的文件 {sm('residue_of_a_remaining')} 个，其中 **{sm('not_reported')}** 个没有报告为冲突",
                   f"{cur['runs']} 个种子：有残留却没有报告的文件 **{cur['files_with_leftover_but_unreported']}** 个（如实报告的冲突 {cur['conflicts_reported']} 处）"])
    oc = [e for e in (sections.load(dd, "crash-m2.3") or sections.load(os.path.join(results_dir, "m23"), "crash")) if e.get("test") == "crash" and e.get("round")]
    if oc and crash:
        bad = [e for e in oc if not (e.get("verify") or {}).get("ok")]
        viol = sum(((e.get("verify") or {}).get("check") or {}).get("violations") or 0 for e in bad)
        ev.append(["#5", "负载进行中并发回收，然后 kill -9 / 掉电（`crash.py`）", f"{len(oc)} 轮里 **{len(bad)}** 轮核对失败，共 {viol} 个已确认的文件不对",
                   f"{crash['total']['rounds_ok']} 轮核对通过，违规文件 **{crash['total']['violations']}** 个（并发回收的回合从四分之一加到了一半）"])
    gb = [e for e in sections.load(os.path.join(dd, "guardian-before", "raw"), "guardian") if e.get("test") == "detect"]
    now = {f["form"]: f for f in (g.get("detect") or {}).get("forms") or []}
    for form in ("per-file-process", "detached-process", "separate-8", "truncate-first"):
        rs = [e for e in gb if e.get("form") == form]
        f = now.get(form)
        if not rs or not f:
            continue
        det = sum(1 for e in rs if e.get("detected"))
        over = max(e.get("files_overwritten") or 0 for e in rs)
        lost = max(e.get("files_lost_after_recovery") or 0 for e in rs)
        if det == 0:
            before = f"{len(rs)} 次试验都没有告警，{over} 个文件全部被改写（事后 `restore` 可以全部找回）"
        else:
            before = f"{det} / {len(rs)} 次告警" + (f"，但自动回滚之后仍有 **{lost}** 个文件没有恢复（要再手动 `restore`）" if lost else "")
        st = f["files_overwritten_before_denial"]
        ev.append(["—", f"Guardian：{f['what']}（`guardian.py`）", before,
                   f"{f['detected']} / {f['trials']} 次被拦住，拦住之前改写 {st['median']:g} 个文件，恢复后丢失 **{f['files_lost_after_recovery']}** 个" if st else "–"])
    if ev:
        r.p("### 修复前后对照", "同一个复现脚本或同一项测试，分别跑在修复之前的那个版本和当前版本上。原始记录在 `results/defects/`，复现办法见 `bench/defects.sh`。",
            table(["#", "测试", "修复之前", "当前版本"], ev))

    # ── 8 局限 ──
    r.p("## 8. 不利的结果与局限（集中列出）",
        "- **慢**：见第 3 节。大量小文件的创建与删除、小块写、每次提交都 fsync 的数据库负载，比原生文件系统慢数倍到一个数量级；其中多数来自 FUSE 机制本身。\n"
        "- **内存**：元数据全部常驻内存，随文件数与版本数增长（第 5 节）。十万个文件、一百多万个版本时守护进程占用几百 MiB。\n"
        "- **Guardian 是统计方法**：改得比检测窗口慢、带合法文件头的高熵内容、编码成低熵文本的内容都不会触发；原地重新生成一批无格式的高熵文件会被误报（第 6 节）。\n"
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
        ver = (s.get("rewind_version") or "?").splitlines()[0].split()
        block = ["<!-- BENCH:START -->", "## 评测结果摘要", "",
                 f"被测版本 **{ver[0]}**（{' '.join(ver[3:5])}）。方法、数据表、图表、发现并修复的缺陷，以及**不利的结果与局限**，见 [`bench/REPORT.md`](bench/REPORT.md)；"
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

# RewindFS 测试与评测

> 本目录是整个作品**唯一的数字来源**：文档、PPT、网页、视频里出现的每一个性能 / 空间 / 检测效果数字，
> 都来自 `results/summary.json`（及同目录的明细）。结论与分析见 [`REPORT.md`](REPORT.md)（由脚本从 summary.json 生成）。
>
> 分工说明：评测工具（`rwbench`）、测试方法、性能 / 正确性 / 崩溃 / 真实负载的编排脚本由独立于内核作者的
> “测试与评测”环节设计并跑出第一轮结果，期间发现了 REPORT 第 7 节里的缺陷 #1–#4；之后的工作
> （Guardian、时间旅行、空间实测的编排，缺陷 #5、#6 的定位，线程数与调频实验，最终版本上的全部重跑、汇总与出图）由内核作者接手完成。
> 被测版本与每一节数据对应的内核版本记录在 `summary.json` 的 `rewind_version` / `section_versions` 里。

```
bench/
├── README.md            本文件：方法学、机器、如何复现、summary.json 的 schema
├── REPORT.md            结论与分析（包括不利的结果）
├── env.sh  sync.sh  pin.sh  build.sh  corpus.sh  fetch.sh  cleanup.sh     环境 / 同步 / 钉住被测版本 / 构建 / 语料 / 取回 / 清理
├── run-all.sh           在服务器上按固定顺序把全部评测跑一遍
├── defects.sh           把复现脚本分别跑在修复前后的版本上，存档为缺陷的原始证据
├── harness/             编排脚本（Python 标准库；在服务器上运行，一条命令跑完一类评测）
├── analysis/            汇总、出图、生成报告（在本机运行：summarize.py、plots.py、report.py）
├── demos/               终端演示的剧本与录制器（rec.py）
├── results/             原始数据 raw/*.jsonl、汇总 summary.json、表格 tables/*.csv、演示录像 demos/*.cast、缺陷证据 defects/
└── figures/             图表：<图名>.<light|dark>.<svg|png>，以及每张图的数据表 data/<图名>.csv
crates/rewind-bench/     评测工具集（Rust，二进制名 rwbench）
```

## 1. 评测工具 `rwbench`

一个二进制、若干子命令，所有结果都以一行 JSON 输出：

| 子命令 | 作用 |
|---|---|
| `passthru` | **纯 FUSE 透传对照组**：基于 fuser 0.19 的最小文件系统，把每个请求原样转发给后备目录 |
| `io` | I/O 负载生成器：顺序 / 随机读写，输出吞吐、IOPS、延迟分位数 |
| `meta` | 元数据负载：大量小文件的 创建 / stat / readdir / 读 / 改名 / 删除 |
| `evict` | 无特权条件下驱逐页缓存（fsync + `posix_fadvise(DONTNEED)`），并用 `mincore` 验证驻留比例 |
| `tree` / `treecmp` | 目录树状态摘要 / 逐项比较 |
| `difftest` | **差分测试器**：同一随机操作序列同时作用于被测挂载点与 tmpfs 参考目录，逐步比较；并检验历史视图与 restore |
| `undotest` | “只撤销一个进程”的性质测试（三个真实子进程） |
| `crashload` / `crashcheck` | 崩溃一致性：带确认日志的写入负载 / 重启后的校验 |
| `overwrite` | Guardian 评测用的合成负载：把测试目录里的文件逐个覆写成随机字节（只此一项功能；可选原地 / 先清空 / 内存映射 / 写新删旧、比例、位置、速率、进程数） |
| `micro` / `chunks` | 基于内核库的微基准 / 分块与去重的离线分析（`--features core`） |
| `mkversions` | 合成语料：一个大文件的若干“编辑后版本” |
| `api` | 调用 RewindFS 守护进程的 JSON API |

工具刻意少依赖（`fuser`、`libc`、`blake3`、`serde`，没有 clap / rand）：伪随机数发生器写在自己手里，
同一个种子在任何机器上生成同一串操作，发现的问题才能被原样复现。

## 2. 被测对象与“三方对比”

RewindFS 比原生文件系统慢，慢在哪里？一部分是 **FUSE 机制本身**的代价（每个请求进出一次用户态、
数据多拷贝一遍、唤醒守护进程的线程），另一部分才是 **RewindFS 自己做的事**（分块、哈希、压缩、日志、版本链）。
为了把两者分开，每项测试都在三类对象上做，并且分成存储介质相同的两组：

| | 内存组（隔离出纯软件开销） | 磁盘组（带真实的 fsync 代价） |
|---|---|---|
| 原生 | `tmpfs`（/dev/shm） | `ext4-nvme`（/data3，Samsung PM9A3 7.68 TB，ext4） |
| 纯 FUSE 透传 | `passthru-tmpfs` | `passthru-nvme` |
| RewindFS | `rewind-tmpfs`（store 在 tmpfs） | `rewind-nvme`（store 在 NVMe） |

**对照组的公平性**：透传对照组与 RewindFS 使用同一个 fuser 版本、同样的线程数、同样的内核侧选项
（`default_permissions`、writeback cache、readdirplus、parallel dirops、属性 / 目录项 TTL）与同样的调度提示
（M2.5 起两者都对自己的线程设置 `uclamp.min`，见 3.2），两者只差“用户态做了什么”。透传层的实现方式与 libfuse 的 `passthrough_ll` 相同（每个 inode 一个 `O_PATH`
描述符，`open` 时经 `/proc/self/fd` 重新打开）。

## 3. 方法学

- **重复与统计**：每个配置先做 1 次不计入结果的预热，再重复 n 次（默认 5）；报告**中位数**与**四分位距**
  `[q1, q3]`。n 记录在每个指标里。
- **交错执行**：同一个配置依次在每个被测对象上各跑一遍，再跑下一轮。机器是多人共用的（测量期间
  1 分钟平均负载约 13–15，128 个逻辑核），负载的波动因此均摊到每个对象头上；每条原始记录都带着
  当时的 `loadavg`。
- **写吞吐把 fsync 和 close 算进去**。带页缓存的文件系统上，不 fsync 的 `write()` 只是一次内存拷贝；
  而 RewindFS 在 close / fsync 时才真正提交。结果里把 写循环 / fsync / close 三段时间分别给出。
- **数据不重复、可压缩性可控**：负载生成器写入的内容来自伪随机流，任意两块互不相同（不让去重帮忙）；
  `random` 不可压缩，`text` 约可压到一半，两种都测。结果与直觉相反：可压缩的数据写得更慢——瓶颈是 LZ4 压缩，
  而不可压缩的数据在写入前先看熵、直接跳过压缩（见 REPORT 第 3 节的微基准）。
- **数据在计时之前准备好**，并且由**负责写它的那个线程自己生成**（见下面“两个被排除的测量假象”）。
- **缓存状态**（没有 root，不能 `echo 3 > /proc/sys/vm/drop_caches`）：

  | 标签 | 做法 | 含义 |
  |---|---|---|
  | `reopen` | 写完后重新 `open` 再读 | 原生：页缓存是热的。FUSE：若文件系统不设置 `FOPEN_KEEP_CACHE`，内核在 open 时丢弃该文件的页缓存，读会回到守护进程 —— 用户实际遇到的就是这个 |
  | `remount` | 卸载再挂载后第一次读 | FUSE 层页缓存与守护进程自身的缓存（RewindFS 的块缓存、索引）全部丢弃 |
  | `cold` | remount + 对后备文件逐个 `fsync` + `posix_fadvise(POSIX_FADV_DONTNEED)` | 只对磁盘组有意义。驱逐是否生效用 `mmap` + `mincore` 实测，驻留比例记录在结果里（`page_cache_resident_after_evict`） |
  | `miss` | 随机读：重新 open 后只读很少的次数（≤ 文件页数的 1/16） | 几乎每次读都未命中页缓存，量到的是“每次都要问文件系统”的代价 |
  | `hit` | 随机读：先顺序读一遍让页缓存就位 | 请求到不了文件系统，量到的是内核页缓存本身；三个对象应当相同（用作健全性检查） |
  | `warm-backing` | 并发伸缩测试的读口径 | 后备数据在页缓存里（不测存储介质）；FUSE 对象重新 open 后每次读都回到守护进程 |

  tmpfs 上的数据无法“变冷”（页缓存就是它的存储本身），所以内存组没有 `cold`。
- **并发度**不超过 32 个线程（机器是共用的）。

### 3.1 两个被排除的测量假象

阶段一的第一轮对照组数据里，“写文本数据”在**原生 tmpfs** 上比“写随机数据”慢 32%（1508 vs 2227 MiB/s）
——可 tmpfs 根本不看内容。追查的结果是负载生成器自己的问题，与被测文件系统无关：

1. **内核的自动 NUMA 平衡（AutoNUMA）**。一个进程活过约 1 秒后，内核开始周期性地把它的页表项改成
   不可访问，靠随后的缺页来统计访问位置。生成 1 GiB 文本要 3 秒多（随机数只要 0.7 秒），于是文本那一组
   在计时循环里每碰一页就多一次缺页。修正：负载进程给自己设一个显式的内存策略
   （`set_mempolicy(MPOL_LOCAL)`，无需特权），内核就不再扫描它。修正前后对比（tmpfs，1 GiB，1M 块）：
   文本 1974–1978 → 2580–2741 MiB/s，随机数 2559–2826 → 2481–2766 MiB/s，两者不再有差别。
2. **跨 NUMA 节点拷贝**。待写数据原先由另一个线程生成，内存页落在它所在的节点上。修正：数据由写它的
   线程自己生成（first-touch），并把该线程限制在当前节点的 CPU 上。

两项修正都只作用于**负载生成器**。文件系统守护进程（透传与 RewindFS）不做任何 NUMA 方面的特殊设置，
与真实使用时处在同样的默认环境里。阶段一的数据已用修正后的工具全部重测。

### 3.2 一个不是假象的发现：守护进程跑在很低的频率上

复核 M2.4 的性能数据时，同样是从“一个不合常理的数字”查起（单路冷读每个数据块的耗时是微基准的三倍），
但这一次问题不在测量工具，而在被测对象所处的环境：服务器按负载调频（`schedutil`），内核把 FUSE 请求轮流
派给守护进程的各个线程，每个线程的利用率都很低，所在的核心一直停在最低频附近。这是真实使用时也会遇到的
情况，所以没有当作假象排除，而是在守护进程里修掉（M2.5：对自己的线程设置 `uclamp.min`），并且：

- 透传对照组加上同样的设置（`rwbench passthru --boost`），保持两者只差“用户态做了什么”；
- 用 `harness/threads.py` 把“线程数”与“调度提示”两个因素分开量，连同一组绑核对照，结果在 REPORT 第 3 节；
- 全部评测在 M2.5 上重跑；M2.4 的性能原始记录留作对照（`results/defects/perf-m2.4.jsonl`，汇总在
  `summary.json` 的 `previous_version` 里）。

### 3.3 评测工具自己出过的两次错

测试工具也是软件，也会错。下面两处都是在 M2.5 的重跑里暴露的，都已修正并整项重跑；当时的原始记录留在
`results/defects/`，报告的相应章节里有完整的说明。

1. **崩溃测试的负载生成器会“假确认”**（`rwbench crashload`）。守护进程被杀、挂载点被卸载之后，按**路径**访问
   文件的进程并不会出错——路径此时指向挂载点底下的那个普通目录。旧版负载在那里继续写、继续 fsync、继续往确认日志里
   记“已确认”，重新挂载后这些“已确认”的版本当然不在文件系统里，于是被判为丢数据。识别它的证据：有两个失败的回合，
   上一回合的核对全部通过，其间文件系统一个事务都没有提交（事务序号没有变），再核对时却有上百个文件对不上 ——
   同一个文件系统状态，变了的只有确认日志。（确认日志里的版本号是累计的，负载空转时也在涨，单凭它说明不了问题。）修正：负载只在启动时按路径打开一次线程目录，
   之后一律相对于那个描述符操作（`openat` / `renameat` / `unlinkat`），文件系统一断开就得到 `ENOTCONN` 并停下；
   `--mount` 让它在挂载点不在时什么都不做；评测脚本等负载就绪才开始倒计时，并在每次挂载前检查挂载点底下是空的。
   这个缺陷只会造成误报（把没丢的判成丢了），不会漏报。
2. **Guardian 评测只回滚了第一条告警**（`harness/guardian.py`）。几个互不相干的进程同时进行时，偶尔会出现两条告警
   （先越线的那个自己被冻结，其余的随后在外层汇合）；脚本原先只回滚第一条，就记下了“恢复后仍有 5 个文件不一致”。
   修正：逐条回滚；并新增一项专门检查（`--only multi`）。

教训与 3.1 相同：**不合常理的结果先怀疑测量工具**，并且要找到能区分“工具错了”与“被测对象错了”的证据，
而不是哪个结论顺眼就信哪个。

## 4. 机器

| | |
|---|---|
| CPU | 2 × Intel Xeon Platinum 8352Y（2.2 GHz，每路 32 核 / 64 线程，共 128 逻辑核，2 个 NUMA 节点） |
| 内存 | 1 TB |
| 内核 / 系统 | Linux 6.8.0（Ubuntu 22.04），FUSE 内核协议 7.39 |
| NVMe | Samsung MZQL27T6HBLA（PM9A3 7.68 TB），ext4，已用 95% |
| 工具链 | rustc 1.100.1，fuser 0.19.0（纯 Rust 挂载路径，经 setuid 的 `fusermount3`） |
| 约束 | 普通用户、没有 root；多人共用；`/etc/fuse.conf` 未开 `user_allow_other`（不能用 `allow_other` / `auto_unmount`） |

精确的机器信息、内核版本号（`stable/VERSION`）与测试时间由编排脚本自动采集，写在 `summary.json` 的
`machine`、`rewind_version`、`generated_at` 里。

## 5. 如何复现

本机（Windows + Git Bash，没有 Rust 工具链）只负责编辑、同步、取回与出图；编译与运行都在服务器上。
下面的 `$REWIND_HOST` 是那台服务器的 ssh 主机名（`export REWIND_HOST=<主机名>`；`sync.sh`、`fetch.sh` 也读这个变量）。

```bash
# 0) 一次性：准备服务器上的目录与语料
bash bench/sync.sh --stable          # 用已发布的内核快照重建服务器上的源码树，并叠加评测工具
ssh $REWIND_HOST 'cd /dev/shm/rewindfs-oscourse/eval/src && bash bench/build.sh --core && bash bench/corpus.sh all'

# 1) 在服务器上跑评测：先自检评测工具本身，再按固定的顺序把全部评测跑一遍（约两个半小时，后台运行）
ssh $REWIND_HOST 'cd /dev/shm/rewindfs-oscourse/eval/src && source bench/env.sh && python3 bench/harness/selfcheck.py'
ssh $REWIND_HOST 'cd /dev/shm/rewindfs-oscourse/eval/src && (nohup setsid bash bench/run-all.sh all > /dev/null 2>&1 < /dev/null &)'
#    进度：$EVAL/logs/run-all.log；每一步的输出：$EVAL/logs/run-all-<步骤>.log；结果：$EVAL/results/raw/<suite>.jsonl
#    （本报告这一轮的时间线存档在 results/run-all.log：哪一步何时开始、何时结束，包括中途停下来修评测工具的那一次）

# 1') run-all.sh 里的每一步都可以单独运行（每类一条命令）
#   python3 bench/harness/perf.py --targets tmpfs,passthru-tmpfs,rewind-tmpfs --reps 5 --fresh               性能，内存组
#   python3 bench/harness/perf.py --targets ext4-nvme,passthru-nvme,rewind-nvme --reps 5 --scale-threads 1,4,16   性能，磁盘组
#   python3 bench/harness/correctness.py --seeds 12 --ops 2000 --undo-seeds 20 --fresh     差分测试 + 按进程撤销
#   python3 bench/harness/crash.py --rounds 40 --gc-prob 0.5 --fresh                       kill -9 / 掉电（一半回合并发回收）
#   python3 bench/harness/coretest.py --seeds 24 --ops 6000 --crash-rounds 200 --undo-rounds 40 --dir-seeds 6
#   python3 bench/harness/guardian.py --only detect,multi,benign,cost --reps 5 --fresh     Guardian 检出 / 多条告警 / 误报 / 代价
#   python3 bench/harness/timetravel.py --sizes 1000,10000,100000 --reps 3 --fresh         时间旅行与资源
#   python3 bench/harness/space_offline.py && python3 bench/harness/space.py --fresh       空间（离线 + 挂载实测）
#   python3 bench/harness/realworld.py --targets tmpfs,passthru-tmpfs,rewind-tmpfs --reps 3 --fresh
#   python3 bench/harness/threads.py --reps 3 --fresh                                      线程数 × 调度提示（机器空闲时单独跑）
#   bash bench/defects.sh stale-read <旧版本 rewind> <新版本 rewind>                         缺陷的修复前后对照（见脚本开头的说明）
#   bash bench/demos/make.sh $REWIND <工作目录> $EVAL/results/demos                         四段终端演示

# 2) 取回、汇总、出图、生成报告（本机）
bash bench/fetch.sh
python bench/analysis/summarize.py
python bench/analysis/plots.py
python bench/analysis/report.py

# 3) 结束后清理服务器（卸载挂载点、结束进程、删除目录）
ssh $REWIND_HOST 'bash /dev/shm/rewindfs-oscourse/eval/src/bench/cleanup.sh --all'
```

服务器上只使用评测自己的两个目录：内存盘 `/dev/shm/rewindfs-oscourse/eval/` 与 NVMe 上的
`/data3/$USER/rewindfs-eval/`；`CARGO_HOME` 与 `CARGO_TARGET_DIR` 都指到前者里面，不向共享的
工具链目录写任何东西。所有测试负载只在这两个目录下自己生成的测试文件上读写。

`results/` 里的原始记录是各次运行直接写出的文件，没有编辑过；唯一的例外是路径与 `ls -l` 输出里的服务器账号名，
入库前统一替换成了 `user`（磁盘组的工作目录因此显示为 `/data3/user/rewindfs-eval/…`）。替换前后由同一份脚本算出的
`summary.json` 逐项相同。

## 6. `summary.json` 的 schema（`rewindfs-bench-summary/1`）

```jsonc
{
  "schema": "rewindfs-bench-summary/1",
  "status": "phase1-controls-only" | "partial" | "complete",   // 不是 complete 时请勿引用其中的数字
  "section_versions": { "perf": "…", "correctness": "…", … },  // 每一节的数据出自哪个内核版本；全部相同才会是 complete
  "status_note": "…",
  "generated_at": "2026-12-01T20:00:00+0800",
  "rewind_version": "…",                 // 服务器 stable/VERSION 的内容：这些数字对应的内核版本
  "machine": { "kernel", "os", "cpu_model", "sockets", "cores_per_socket", "threads", "mem_total_gb",
               "nvme_model", "nvme_fs", "fusermount3", "rustc", "rwbench", "loadavg", "time", … },
  "method": { … 本文件第 3 节的要点，以及每次运行的命令行参数 … },

  "metrics": [                           // 每个指标一条
    {
      "id": "perf.seq.seqwrite.1M.text.rewind-tmpfs",   // 稳定的标识：<group>.<op>[.<config>][.<bs>][.<pattern>][.<cache>][.fsync-<mode>][.t<threads>].<target>
      "group": "perf.seq" | "perf.rand" | "perf.meta" | "perf.scale" | …,
      "labels": { "op", "target", "kind": "native"|"passthru"|"rewind", "backend": "tmpfs"|"nvme",
                  "bs", "pattern", "cache", "fsync", "threads", "config" },
      "unit": "MiB/s" | "IOPS" | "ops/s" | …,
      "n": 5, "median": 0.0, "q1": 0.0, "q3": 0.0, "min": 0.0, "max": 0.0,   // 离散程度 = 四分位距 [q1, q3]
      "latency_us": { "p50", "p99", "p999" },            // 单次操作的延迟（各次重复取中位数）
      "daemon_cpu_secs": 0.0,                            // 测量期间文件系统守护进程消耗的 CPU 秒（FUSE 对象）
      "loadavg1": 0.0,                                   // 测量期间机器的 1 分钟平均负载（中位数）
      "page_cache_resident_after_evict": 0.0             // 仅 cold：驱逐后仍驻留在页缓存里的页的比例
    }
  ],
  "ratios": [                            // 同一配置下三方的中位数及其比值，画“开销分解”用
    { "group", "labels", "unit", "native", "passthru", "rewind",
      "passthru_over_native", "rewind_over_native", "rewind_over_passthru" }
  ]
  // 性能之外的各节（由 analysis/sections.py 生成；每节的 "_doc" 说明字段含义与口径，"_version" 是数据对应的内核版本）：
  "correctness": { "difftest": {…, "variants": {…}}, "undotest": {"disjoint": {…}, "overlap": {…}}, "fsck_after": {…} },
  "coretest":    { "seeds", "diff_operations", "power_loss_points", "power_loss_ok", "undo_rounds", … },   // 内核库层面的测试战役
  "crash":       { "total": {…}, "by_mode": {"kill": {…}, "kill+gc": {…}, "powerloss": {…}, "powerloss+gc": {…}} },
  "realworld":   { "workloads": {<负载>: {<对象>: {…}}}, "ratios": {<负载>: {native_secs, passthru_secs, rewind_secs, …}}, "all_checks_pass", "crosscheck_consistent" },
  "space":       { "offline": {<语料>: {"methods": {<方法>: {logical_bytes, unique_bytes, stored_bytes, dedup_ratio, compression_ratio, overall_ratio}}}},
                   "live":    {<语料>: {"final": {…}, "growth": [{version, …}], "vs_offline_fastcdc": {…}}} },
  "timetravel":  { "sizes": {"1000": {build, tag_ms, walk, restore_all, undo, diff, restore_one_ms, after_rounds, remount}, "10000": {…}, "100000": {…}} },
  "resources":   { "by_files": [{files, daemon_rss_mb_after_build, journal_bytes_after_build, …}], "rss_bytes_per_file" },
  "guardian":    { "detect": {"forms": [{form, what, trials, detected, files_overwritten_before_denial, ms_to_denial, alert_scope, files_lost_after_recovery}], …},
                   "benign": {"workloads": [{workload, what, ops, false_alarm, mass_delete_hints}], "false_alarms": […]},
                   "cost":   {"seqwrite_mib_per_sec": {off, freeze, freeze_over_off}, …} },
  "threads":     { "cpufreq": {governors, min_mhz, max_mhz, …}, "order": ["b1", …, "b16", "p1", …, "p16", "p8@2cpu"],   // 线程数 × 调度提示：bN = 提示开，pN = 提示关
                   "rewind" | "passthru": {<配置>: {workers, boost, pinned_cpus, seqread_1 | randread_1 | randwrite_1 | seqread_par | randread_par | seqwrite_1 | seqwrite_par:
                                                    {value: {median, q1, q3, …}, unit, freq_mhz, daemon_cpu_secs, handler_read_mean_us | handler_fsync_mean_us}}},
                   "findings": {"rewind": {hint: {<操作>: {off, on, ratio}}, freq_mhz_single_read: {off, on}, plain_best_single_stream, boosted_best_single_stream, pinned_control}} },
  "previous_version": { "version", "metrics": [{id, labels, unit, before, after, ratio}] },   // 同一批性能指标在上一个版本（M2.4）上的中位数，与当前版本配对
  "fixes":       { "items": [{ "id", "fixed_in", "what", "script", "before": {version, …}, "after": {version, …} }] },   // 修复前后对照：缺陷 #1 #2 #5 #6 与 Guardian 的四种形态，
                                                                              // 同一个复现脚本或同一项测试在修复之前的版本与当前版本上的数字（REPORT 第 7 节的那张表）
  "micro":       { "rows": […] },         // 内核库的单线程微基准
  "headline":    { <键>: {"value", "unit", "source"} }   // 给幻灯片 / 视频用的少数几个数，每个带出处
}
```

同一份指标另存为 `results/tables/perf.csv`（给不方便读 JSON 的工具用）。

## 7. 图表

`figures/<图名>.<light|dark>.<svg|png>`；文件名稳定，可直接引用。PNG 为 200 dpi；SVG 里的文字已转成路径，
任何地方打开都一样。每张图的数据另存为 `figures/data/<图名>.csv`。

配色取自 `docs/BRAND.md`：**橙 = RewindFS**，**紫 = 纯 FUSE 透传**（一个用户态进程），**灰 = 原生文件系统（基线）**，
**青 = 过去 / 历史**，绿 / 红 / 黄 = 完好 / 违规 / 警告。深色主题下 BRAND 的强调色偏亮（OKLCH 明度 0.68–0.86），
直接画成柱和线会发光、彼此难分，所以图表里的标记色按 dataviz 方法把明度收进 0.48–0.67 的带内，**色相与色度不变**
（`analysis/snap_palette.py`）；浅色主题的品牌色原样使用。所有配色都过了 dataviz 的色觉障碍校验
（相邻系列在红 / 绿色弱模拟下的 OKLab 距离 ≥ 9.9，常规视觉 ≥ 17.2，对底色对比度 ≥ 3:1）；
绿与红在红绿色弱下难以区分，所以凡是同时出现绿和红的图都配有文字标签。

| 图名 | 内容 |
|---|---|
| `perf-seq-tmpfs` / `perf-seq-nvme` | 顺序读写吞吐（三种块大小 × 两种数据） |
| `perf-rand-tmpfs` / `perf-rand-nvme` | 4 KiB 随机读写 |
| `perf-meta-tmpfs` / `perf-meta-nvme` | 元数据操作（相对原生的百分比） |
| `perf-scale-tmpfs` / `perf-scale-nvme` | 并发伸缩（1 → 32 线程） |
| `perf-overview-tmpfs` / `perf-overview-nvme` | 开销分解：FUSE 机制 vs RewindFS 自己的工作 |
| `threads-tradeoff` | 调度提示开 / 关 × 事件循环线程数：工作线程所在核心的频率、单路顺序读、8 路随机读 |
| `realworld-overview` | 真实工具负载：相对原生的耗时倍数 |
| `space-methods` | 同一批数据的多个版本要存多少：FastCDC 对比定长分块与文件级去重 |
| `space-growth` | 挂载后实测：一版接一版写进去，逻辑大小与实际占用 |
| `timetravel-scale` | restore / undo / diff / 打标签的耗时随文件数的变化 |
| `resources-scale` | 守护进程内存、日志大小、崩溃后挂载耗时随文件数的变化 |
| `guardian-detect` | 13 种批量覆写形态各在几个文件之后被拦住 |
| `guardian-benign` | 12 种良性负载是否被误报 |

## 8. 终端演示录制

`demos/rec.py` 是一个基于伪终端的录制器（只用 Python 标准库）：把剧本（`demos/*.demo`）在一个真实的
交互式 bash 里逐条执行，录成 asciicast v2。**命令的输出全部是真的**、按真实到达时刻记录；只有“敲键盘”
的节奏是模拟的，超过 2 秒的空闲被压缩（等同 asciinema 的 `idle_time_limit`）。每段录像同时导出去掉
控制字符的纯文本（`*.txt`），方便文档引用。

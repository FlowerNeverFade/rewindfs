<p align="center">
  <img src="assets/brand/png/lockup-cn-light-1200.png" alt="RewindFS 溯时文件系统" width="520">
</p>

<p align="center"><b>给文件系统一颗后悔药</b><br>
每一次保存都是一个版本，每一次事故都能倒带。<br>
<i>The filesystem with an undo button — a versioning, auditing, self-defending FUSE filesystem in Rust.</i></p>

---

人会手滑 `rm -rf`，脚本会写错路径，AI 编程 Agent 会一口气改坏整个项目，勒索软件会把文件全部加密。
普通文件系统只保存“现在”，事故发生后回不到过去；备份是定时的、事后的、粗粒度的，也不知道是谁干的。

**RewindFS** 是一个基于 Rust 与 FUSE（[`fuser`](https://github.com/cberner/fuser)，由 `fuse-rs` fork 而来的社区延续分支）的用户态文件系统。它让文件系统自己记住：

| | |
|---|---|
| **可倒带** | 每次保存自动成为一个版本。任意文件、目录、整棵树都能回到任意时刻——“快照”不需要做，因为每个时刻本来就在。 |
| **可追责** | 每个操作都记到发起它的进程（以及它所在的进程树）。可以只撤销某一个进程做过的事，别人同时做的修改原样保留。 |
| **自防御** | Guardian 模块实时观察写入行为：短时间内把一批已有文件整体改写成高熵内容，就告警并熔断该进程树的写权限，随后一键回滚。 |
| **不费空间** | 内容定义分块（FastCDC）+ 内容寻址去重（BLAKE3）+ LZ4 压缩：版本之间只存差异，恢复只复制引用、不复制数据。 |

本仓库是操作系统课程小组作业“Rust 与 FUSE 文件系统的融合：基于 fuse-rs 的用户空间文件系统应用案例”的全部代码。

## 使用示例

下面是**真实挂载上的真实终端输出**（完整记录见 [`docs/demo-transcript.txt`](docs/demo-transcript.txt)）。

**① 手滑删光，倒带回来**

```console
$ rm -rf project
$ ls
notes
$ ls .rewind/at/demo-start/project/          # 过去就在这里，用普通的 ls / cat / cp 就能看
Cargo.toml  README.md  data  docs  src
$ rewind restore project --at demo-start
  + /project/
  + /project/Cargo.toml  66 B
  + /project/README.md  100 B
  …
✔ restored project to @24: 7 file(s), 4 dir(s), 76.3 KiB — as transaction @36 (no data was copied)
```

**② 自动化脚本改坏了项目：只撤销它做的，人的修改保留**

```console
$ rewind run --name agent -- cleanup-agent.sh          # 把一条命令当作“可撤销的会话”来运行
rewind: session «agent» finished at @42: 6 operation(s)
$ echo "- [ ] check what the agent did" >> notes/todo.md   # 人同时也在干活
$ rewind log -n 7
    @37 05:24:53  bash[1070755]  write    /project/src/main.rs  119 B → 28 B  +28 B new  shared 0%  H=3.90
    @38 05:24:53  rm[1070756]    unlink   /project/docs/design.md  59 B
    @39 05:24:53  rm[1070756]    rmdir    /project/docs
    @40 05:24:53  mv[1070757]    rename   /project/README.md  → /project/README.bak
    @41 05:24:53  bash[1070755]  create   /project/scratch.tmp
    @42 05:24:53  bash[1070755]  write    /project/scratch.tmp  0 B → 4 B  +4 B new  H=2.00
    @43 05:24:53  bash[1070634]  write    /notes/todo.md  49 B → 80 B  +80 B new  shared 0%  H=3.68
$ rewind undo --actor agent
  ~ /project/src/main.rs  28 B → 119 B
  - /project/scratch.tmp  4 B
  → /project/README.bak → /project/README.md  100 B
  + /project/docs/
  + /project/docs/design.md  59 B
✔ undid 6 operation(s): 5 change(s) reverted as transaction @44
$ tail -1 notes/todo.md                                # 人写的那一行还在
- [ ] check what the agent did
```

**③ 批量高熵改写被熔断，一键回滚，丢失文件 0**

```console
$ rewind run --name bulk-job -- overwrite-everything.sh
write refused after 5 file(s): Read-only file system
$ rewind guard status
  ⚠ alert #1  2026-12-02 05:24:54  actor 11  score 15.0  5 file(s)  ops @45..@49  [ACTIVE]
      · 5 个已有文件被高熵内容整体改写（与旧版本平均共享 0%）
      · 其中 5 个文件原本是文本或已知格式，改写后无法识别类型
      · 10 秒窗口内评分 15.0，超过阈值 8.0
$ rewind guard rollback 1
✔ undid 5 operation(s): 5 change(s) reverted as transaction @50
$ head -1 project/README.md
# acme-ledger
```

把同样的事拆给许多进程、每个进程只改一个文件，也躲不过去 —— 证据沿进程树逐层向外累计：

```console
$ setsid -w one-process-per-file.sh                    # 每个文件一个新进程
write refused after 5 file(s): Read-only file system
$ rewind guard status | grep -A 3 ACTIVE
  ⚠ alert #2  2026-12-02 05:24:54  actor 25  score 15.0  5 file(s)  ops @51..@55  [ACTIVE]
      · 5 个已有文件被高熵内容整体改写（与旧版本平均共享 0%）
      · 其中 5 个文件原本是文本或已知格式，改写后无法识别类型
      · 10 秒窗口内评分 15.0，超过阈值 8.0
$ rewind guard rollback 2
✔ undid 5 operation(s): 5 change(s) reverted as transaction @56
```

以上输出取自 [`docs/demo-transcript.txt`](docs/demo-transcript.txt)，由 [`scripts/demo.sh`](scripts/demo.sh) 在真实挂载点上生成，可以自己重跑（摘录时 `…` 表示省略，`ls` 的多行输出并成了一行，命令后面的 `#` 注释是加的）。

不想装任何东西也能体验：用浏览器打开 [`web/dist/index.html`](web/dist/index.html)（单文件、可离线）。
页面里跑的不是动画，而是**同一份 Rust 内核编译成的 WebAssembly**。

## 快速开始

需要 Linux（内核带 FUSE）、`fusermount3`（Debian / Ubuntu：`apt install fuse3`）和 Rust 1.85+。不需要 root，也不需要 libfuse 开发包。

```bash
git clone https://github.com/FlowerNeverFade/rewindfs && cd rewindfs
cargo build --release -p rewind-fuse            # 产物：target/release/rewind

mkdir -p ~/rewind-store ~/work
./target/release/rewind mount ~/rewind-store ~/work     # 挂载并转入后台，打印仪表盘地址
cd ~/work
echo hello > a.txt && echo world >> a.txt
rewind versions a.txt                           # 两次保存，两个版本
cat .rewind/at/@2/a.txt                         # 第 2 号操作之后的样子
rewind status                                   # 容量、去重率、压缩率
rewind umount ~/work
```

展示网页里的内核是同一份代码编译成的 WebAssembly：`bash scripts/build-wasm.sh`
（即 `cargo build -p rewind-wasm --target wasm32-unknown-unknown --profile wasm`，产物约 0.7 MiB、0 个导入），然后在 `web/` 下 `npm run build` 得到单文件的 `web/dist/index.html`。

不想装 Rust 也可以：`bash scripts/release.sh` 会构建一个静态链接（musl）的 `rewind`，约 2.4 MB，拷到任何装有 fuse3 的 x86-64 Linux 上就能运行。

常用命令（`rewind help` 有完整清单，时刻可以写成 `5m`、`@1042`、`16:30`、`2026-12-01T16:00:00` 或标签名）：

```text
rewind log [path] [--actor X] [--since 10m] [--follow]     谁、何时、做了什么
rewind versions <file>                                     一个文件的全部版本
rewind diff <when> [<when2>] [path]                        两个时刻之间改了什么
rewind restore <path> --at <when> [--dry-run]              把文件 / 目录 / 整棵树倒带
rewind undo --actor <pid | id:N | 名字> [--dry-run]        只撤销某个进程（树）做的事
rewind run [--name N] -- <command…>                        把一条命令当作可撤销的会话来运行
rewind guard [status | rollback <id> | release <id>]       Guardian 的告警、回滚与放行
rewind gc --keep 7d                                        只保留最近一段时间的历史
```

## 工作原理

<p align="center"><img src="assets/figures/arch-overview.png" alt="总体架构" width="820"></p>

- **FUSE 适配层**（[`crates/rewind-fuse`](crates/rewind-fuse/src)）实现 `fuser::Filesystem`。fuser 的方法签名是 `&self`，并要求实现者 `Send + Sync`：多个事件循环线程同时进来，哪些状态被共享、靠什么保护，必须在类型里写清楚，数据竞争在编译期就被排除；每个请求的 `Reply` 对象按值消费，“恰好应答一次”由所有权保证。
- **内核引擎**（[`crates/rewind-core`](crates/rewind-core/src)）与操作系统无关：`#![forbid(unsafe_code)]`，不依赖 FUSE、不读系统时钟、不知道“进程”是什么。所以同一份代码既挂载成真实的文件系统，也编译成 WebAssembly 跑在浏览器里，还直接跑在性质测试与故障注入测试里。

| 机制 | 说明 | 源码 |
|---|---|---|
| MVCC 元数据 | 每个 inode 一条版本链，目录项带 `[born, died)` 生存区间。回到时刻 *S* 只是把“取最新”换成“取 seq ≤ S 的最后一个”，所以快照是 O(1) 的——根本不用做。 | [`state.rs`](crates/rewind-core/src/state.rs) |
| 写入流水线 | 写缓冲 → 4 MiB 逻辑区 → FastCDC 切块 → BLAKE3 → 去重 → LZ4 → 追加进段文件。耗时的部分在读锁下并行，真正互斥的提交只是一次元数据更新加一条日志。 | [`wbuf.rs`](crates/rewind-core/src/wbuf.rs) [`cdc.rs`](crates/rewind-core/src/cdc.rs) [`fs.rs`](crates/rewind-core/src/fs.rs) |
| 增量重分块 | 改文件中间的 100 字节，只重算附近几个块，结果与“从头完整分块”逐块相同（有随机测试证明）。 | [`wbuf.rs`](crates/rewind-core/src/wbuf.rs) |
| 内容寻址块仓库 | 只追加的段文件 + CRC + 内存索引 + CLOCK 缓存 + 日志结构式的段清理。 | [`chunkstore.rs`](crates/rewind-core/src/chunkstore.rs) |
| 事务日志 | 每个操作是一个带全局序号的事务；崩溃后重放，恢复出的状态一定是已提交历史的一个前缀。 | [`journal.rs`](crates/rewind-core/src/journal.rs) [`gc.rs`](crates/rewind-core/src/gc.rs) |
| 时间旅行 | diff 是两个时刻视角的归并遍历；restore / undo 只让新版本引用旧块，恢复 1 GB 和 1 KB 一样快；undo 遇到别人后来改过的对象就报告冲突并跳过。 | [`timetravel.rs`](crates/rewind-core/src/timetravel.rs) |
| Guardian | 写入内容的熵、与上一版本的共享率、文件类型是否丢失、涉及文件数与速率 → 评分 → 熔断。评分沿“作业 → 启动它的作业 → 进程树的顶 → 登录会话（cgroup）”逐层累计，把一次批量改写拆给许多进程、甚至让它们脱离进程树也躲不过去；回滚只撤销做了那些事的作业。 | [`guardian.rs`](crates/rewind-core/src/guardian.rs) |
| 进程归因 | 处理请求时读 `/proc/<pid>`，沿父进程链登记成进程树；登录 shell 直接启动的每条命令是一个“作业”。 | [`shared.rs`](crates/rewind-fuse/src/shared.rs) |

设计规格与接口契约见 [`docs/SPEC.md`](docs/SPEC.md)；每一版改了什么、为什么改，见 [`docs/CHANGELOG.md`](docs/CHANGELOG.md)；更多原理图在 [`assets/figures/`](assets/figures)。

## 测试

```bash
cargo test -p rewind-core            # 内核：88 项，约 10 秒
cargo test -p rewind-fuse            # 适配层：进程归因、调度提示
bash scripts/check.sh                # 格式 → clippy → 内核与适配层测试 → release 构建 → 真实挂载冒烟测试（57 项）
bash scripts/workload.sh target/release/rewind /tmp/rw-wl ~/.cargo/registry/src/*/   # git / sqlite / cargo / tar / 并发写 / 1 GiB 读写
```

| 类别 | 做法 |
|---|---|
| 基于模型的测试 | 随机操作序列同时作用于内核与一个“路径 → 内容”的参考模型；不仅比较“现在”，还比较**历史上的每一个时刻**。 |
| 恢复与撤销 | 把任意子树恢复到任意时刻，该路径之下与当时完全一致、之外丝毫不动；两个操作者交错操作后撤销其中一个：互不相干时结果与“只有另一个人做过事”逐字节相同，改到同一个文件时绝不拼出历史上不存在的状态，撤不了的部分逐项报告。 |
| 数据损坏 | 翻转段文件里的任意一个字节：读到的要么是原来的内容、要么是 `EIO`，绝不是错的数据；损坏只影响它所在的那一个块；相同内容再次写入即自愈。 |
| 故障注入 | 模拟任意一次写入途中掉电（未 fsync 的数据可能只落下一部分，文件之间没有先后保证），在 240 个随机掉电点上验证：恢复结果是已提交历史的前缀、已 fsync 的数据不丢、历史完好、恢复后可继续使用。 |
| 并发压力 | 十几个进程同时随机读写、改名、删除，同时不停地做恢复、打标签和垃圾回收；每次回收之后立刻做一致性检查。 |
| 真实挂载 | 基本操作、三个核心场景、Guardian 在四种启动方式下（单个作业、每个文件一个进程的脚本、在交互式 shell 里敲的循环、每个文件一个脱离了进程树的后台进程）都能熔断并回滚、卸载后离线 fsck 与重新挂载；git、sqlite、cargo、一万个文件的源码树、并发写。 |
| 独立评测 | [`crates/rewind-bench`](crates/rewind-bench) 与 [`bench/`](bench)：与 tmpfs 的差分测试、崩溃测试、性能与空间评测，方法与结果见 [`bench/README.md`](bench/README.md)。 |

<!-- BENCH:START -->
## 评测结果摘要

被测版本 **M2.5**（仓库标签 `m2.5`）。方法、数据表、图表、发现并修复的缺陷，以及**不利的结果与局限**，见 [`bench/REPORT.md`](bench/REPORT.md)；原始记录在 [`bench/results/`](bench/results)，每个数字都可以用 `bench/` 下的脚本重新得到。

- **正确性**：经过真实 FUSE 挂载的差分测试 21 次运行、42,000 步随机操作，逐步比较系统调用结果与整棵目录树，差异 0 处；6,300 次历史视图抽查失败 0 次；273 次恢复失败 0 次。
- **崩溃一致性**：内核库层面 4,800 个随机掉电点，违反“恢复结果是已提交历史的前缀、已确认的数据不丢”的 0 个；挂载之后 80 轮 kill -9 / 掉电（约一半的回合同时在做垃圾回收），违规文件 0 个。
- **时间旅行**：100,000 个文件被 `rm -rf` 之后，恢复用时 1.48 s，恢复过程新写入的数据 0 字节；打一个标签约 2.5 ms，与文件数无关。
- **空间**：Linux 6.6.1–6.6.5 五个版本的源码树整棵覆盖写入，逻辑 6.30 GiB，数据块落盘 0.43 GiB（去重 5.3×、LZ4 2.8×、合计 14.8×）；连同日志与索引，数据目录共 0.58 GiB。
- **Guardian**：13 种批量覆写形态里 12 种每次都被拦住，拦住之前最多 20 个文件被改写；没有每次拦住的是“每 10 秒 1 个文件（比检测窗口还慢）”。所有试验（含没拦住的）恢复之后丢失 0 个文件。12 种良性负载里 1 种被误报。
- **性能**：代价是真实的。真实工具负载（解包内核源码、git、cargo、sqlite、cp）比原生内存盘慢 1.1×–6.9×，其中大头是 FUSE 机制本身：与一个什么都不做的 FUSE 透传文件系统相比，RewindFS 从持平（cargo 一项是 0.93×，以计算为主）到慢 60%（sqlite）。内存盘上 1 MiB 块顺序写文本数据，RewindFS 314 MiB/s，纯 FUSE 透传 596 MiB/s，原生 tmpfs 2,593 MiB/s；最吃亏的是每次写都 fsync 的小块写，详见评测报告第 3 节。

![开销分解：FUSE 机制与 RewindFS 自己的工作各占多少](bench/figures/perf-overview-tmpfs.light.png)

![回到过去要多久](bench/figures/timetravel-scale.light.png)
<!-- BENCH:END -->

## 设计取舍与局限

- **FUSE 的固有开销**：每个请求要在内核态与用户态之间往返一次并拷贝数据。对照组与量化结果见评测报告。
- **不开 writeback cache**：开启后内核把自己当作文件大小与 mtime 的唯一权威（Linux `fuse_get_cache_mask`），而倒带恰恰要在内核背后改文件；并且写请求里的 pid 不再是真正的写入进程。代价是每个 `write()` 一次往返，小块写入较慢。
- **元数据与块索引常驻内存**，由日志与检查点持久化；历史越长占用越大——实测每留一个版本，守护进程多占 0.4–1.0 KiB 的内存，随负载而不同（评测报告第 5 节），只能用 `rewind gc` 裁掉旧历史来控制。
- **线程数是并发与单路之间的取舍**：FUSE 把请求轮流派给各个线程，线程多则并发吞吐高，但单路读写反而不如 2 个线程快。守护进程用 `uclamp.min` 向调度器申请高频（Linux 5.3+），缓解了“每个线程都很闲、核心一直停在低频”的问题，没有根治；`--threads` 可调。
- **未实现**：扩展属性、POSIX ACL、`O_TMPFILE`、打洞与 `SEEK_HOLE`；文件锁由内核在本地处理。
- **Guardian 是统计方法**，会有误报与漏报：带合法压缩头的高熵内容不计分（纯随机的内容也有约 0.15% 的概率碰巧以一个两字节的压缩格式文件头开头），慢速或只改一小部分的破坏可能检测不到；在交互式 shell 里直接敲的循环触发时，熔断的是这个 shell（放行或换一个终端即可继续）。它的作用是把损失限制在最初几个文件之内；“不丢数据”的保证来自版本历史本身。
- 只观察经过本挂载点的操作；数据目录本身需要用常规手段保护。

## 仓库结构

```text
crates/rewind-core/    内核引擎：纯 Rust、无 unsafe、可编译到 wasm32
crates/rewind-fuse/    fuser 适配层 + 守护进程 + HTTP API + 命令行（二进制名 rewind）
crates/rewind-wasm/    内核的 WebAssembly 导出（C ABI，无 import）
crates/rewind-bench/   测试与评测工具集
web/                   展示网页 / 实时仪表盘（同一套前端，三种驱动：wasm / live / mock）
bench/                 评测脚本、原始数据、图表、终端演示录制
docs/                  设计规格、品牌规范、演示记录
assets/                品牌资产与原理图
scripts/               三个场景的可复现演示、冒烟测试、真实负载、压力测试、性能探针、一键检查
```

## 小组与分工

《操作系统》课程小组作业（计算机学院 · 计算机科学与技术（卓越）），小组 6 人：

| 成员 | 角色 | 负责的工作 |
|---|---|---|
| 屈浩龙 | 组长 · 项目统筹 | 组织选题讨论与需求分析；制定进度计划、协调分工；整理设计讨论记录；作业汇总与提交 |
| 杨皓云 | 技术负责人 · 核心开发 | 提出技术方案，完成总体架构与设计规格；`rewind-core` 内核的设计与实现（版本链与快照、内容定义分块与去重压缩、事务日志与崩溃恢复、时间旅行、Guardian 异常写入检测、垃圾回收）；`rewind-fuse` 守护进程、`rewind` 命令行与 HTTP 接口；WebAssembly 内核及其在展示网页中的接入；测试体系（模型测试、故障注入、差分测试、掉电与崩溃一致性测试）；全部性能评测、数据与图表；评测中发现的缺陷的定位与修复（M2.1–M2.5 五轮迭代）；真实挂载演示与终端录屏；说明文档的设计、实现、测试与评测部分；讲解 PPT 的技术内容与答辩技术问答；代码仓库维护与发布包 |
| 向宸德 | 展示网页 | 展示网页的界面设计与前端实现 |
| 李殊涵 | 说明文档 | 说明文档其余章节的撰写、全文统稿与排版；原理图绘制；参考文献整理 |
| 申雨雪 | 讲解 PPT · 主讲 | 讲解 PPT 的制作与讲稿；课堂讲解与答辩主讲 |
| 闻静涵 | 宣传视频 · 视觉设计 | 宣传视频与预告片的剪辑与配音；品牌视觉；海报与命令速查卡 |

## 相关工作与致谢

版本化文件系统并不是新想法：Elephant（SOSP '99）、ext3cow、NILFS2 在内核里做过连续版本；Wayback（USENIX ATC '04）
在 FUSE 上实现了“每次写入一个版本”；ShieldFS（ACSAC '16）提出检测到加密行为后自动回滚；
近年的 YoloFS（SOSP '26）、ContextFS / AgentVFS、AgentFS 则面向 AI Agent 提供检查点与审计。
RewindFS 把这些思路放进一个纯用户态的 Rust 实现里：对所有进程持续、自动地版本化，
加上内容寻址去重、进程级归因与撤销，以及基于行为的熔断。

感谢 [fuser](https://github.com/cberner/fuser) / [fuse-rs](https://github.com/zargony/fuse-rs)、
FastCDC（Xia 等，USENIX ATC '16）、[BLAKE3](https://github.com/BLAKE3-team/BLAKE3) 与 [lz4_flex](https://github.com/PSeitz/lz4_flex)。

## 许可

MIT，见 [`LICENSE`](LICENSE)。

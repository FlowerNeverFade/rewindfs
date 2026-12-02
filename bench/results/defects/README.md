# results/defects/ —— 缺陷的原始证据

评测报告第 7 节“修复前后对照”一表的出处。每个文件是当时那一次运行的原始记录，没有改动过（唯一的例外：路径里的服务器账号名统一替换成了 `user`）；汇总后的数字在
`../summary.json` 的 `fixes` 与 `previous_version` 两节（由 `analysis/sections.py` 的 `fixes()` 和
`analysis/summarize.py` 的 `previous_version()` 计算）。

| 文件 | 是什么 | 测的是哪个版本 |
|---|---|---|
| `restore-stale-read.jsonl` | 缺陷 #1 的复现脚本 `harness/repro/restore_stale_read.py` 的输出。`which = before` 是修复之前，`after` 是修复之后（重测过的取最后一条） | before：M2.1（从 M2.1 的源码包重新构建）；after：M2.4 与 M2.5 各一次 |
| `undo-overlap-m2.1.jsonl` | 缺陷 #2：按进程撤销的重叠模式测试，20 个种子 | M2.1 |
| `crash-m2.3.jsonl` | 缺陷 #5：挂载后的崩溃测试，80 轮，其中 2 轮核对失败 | M2.3 |
| `perf-m2.4.jsonl` | 缺陷 #6：修复之前那一版的全部性能原始记录，与当前版本逐项配对 | M2.4 |
| `freq-hint-external-m2.4.log` | 缺陷 #6 的旁证：不改代码，从外部给 M2.4 的守护进程设置 `uclamp.min`，同一批读写就快了 | M2.4 |
| `guardian-before/raw/guardian.jsonl` | Guardian 的五种形态各 3 次。注意：这次运行用的是“只回滚第一条告警”的旧脚本，记录里的 `files_lost_after_recovery` 不能用（见下） | M2.2 |
| `guardian-m2.5-first-run.jsonl` | 评测工具自己的缺陷之一：脚本只回滚第一条告警，于是在一次试验触发两条告警时记下了“恢复后丢失 5 个文件” | M2.5 |
| `crash-m2.5-first-run.jsonl`、`.log` | 评测工具自己的缺陷之二：负载生成器在守护进程被杀掉之后继续往挂载点下面的目录里写，并把这些写入记成了“已确认” | M2.5 |

后两项不是被测对象的缺陷，而是测它的工具的缺陷；发现经过与修正见 `bench/README.md` 第 3.3 节和报告第 2、6 节。
修正之后在同一个版本上重跑的结果是 `../raw/guardian.jsonl` 与 `../raw/crash.jsonl`。

复现：`bench/defects.sh`（需要旧版本的二进制：检出对应里程碑的标签 `m2.1` … `m2.5` 再构建）。
这些记录里写的提交号是仓库公开之前的编号，与标签的对照见 [`docs/CHANGELOG.md`](../../../docs/CHANGELOG.md#提交号对照)。

# RewindFS 设计规格（团队内部契约）

> 本文件是各并行工作流（内核实现 / 展示网页 / 文档 / PPT / 视频）之间的**唯一契约**。
> 第 4 节的 JSON API 是 Rust 内核与前端之间的接口：内核保证按此实现，前端按此开发（可先用 mock）。
> 视觉规范见 `docs/BRAND.md`。

## 1. 一句话

RewindFS 是一个基于 Rust + FUSE（`fuser` 0.19，由 `fuse-rs` fork 而来、持续维护的社区延续分支）的用户态文件系统：
**每次保存自动成为一个版本（写时复制 + 内容定义分块去重 + 压缩），每个操作记到发起进程，
异常行为实时熔断，任意文件 / 目录 / 某进程的全部改动都能倒带。**

## 2. 仓库布局与目录归属

```
rewindfs/
├── Cargo.toml                 # workspace
├── crates/
│   ├── rewind-core/           # 纯 Rust 内核，无 OS 依赖，#![forbid(unsafe_code)]，可编译到 wasm32
│   ├── rewind-fuse/           # fuser 适配层 + 守护进程 + HTTP API + CLI（二进制名 rewind）
│   ├── rewind-wasm/           # 内核的 WebAssembly 导出（浏览器演示用）
│   └── rewind-bench/          # 测试与评测工具集（负载生成、FUSE 透传对照组、差分测试）
├── web/                       # 展示网页 + 实时仪表盘（同一套前端，两种驱动）
├── bench/                     # 评测脚本与结果（results/*.json|csv，图表）
├── docs/                      # SPEC / BRAND / 设计文档
├── scripts/                   # 一键演示、开发脚本
└── assets/                    # 品牌资产、插图（各交付物共用）
```

**写入归属（并行会话必须遵守，避免互相覆盖）：**

| 目录 | 归属会话（简称） |
|---|---|
| `crates/rewind-core/**`, `crates/rewind-fuse/**`, `crates/rewind-wasm/**`, `Cargo.toml`, `Cargo.lock`, `scripts/**`, `docs/**` | 主会话 `main`（内核作者 + 总协调） |
| `crates/rewind-bench/**`, `bench/**` | 测试与评测 `bench` |
| `web/**`, `assets/brand/**`, `<工作区>\_work\web\**` | 展示网页 `web` |
| `assets/figures/**`, `<工作区>\_work\doc\**` | 说明文档 `doc` |
| `<工作区>\_work\ppt\**` | 讲解 PPT `ppt` |
| `<工作区>\_work\video\**` | 宣传视频 `video` |
| `<工作区>\_work\research\**`, `<工作区>\_work\tools\**` | 主会话（调研结果与公用小工具；其它会话只读 / 只调用） |
| `<工作区>\交付物\**` | 仅主会话在最后汇总 |

别人的目录一律只读；需要别人目录里的改动时，发消息给主会话转达。
git 只由主会话提交；其它会话**不要执行任何 git 命令**。协作细则见第 8 节。

## 3. 架构总览

```
 用户进程 (bash / vim / cargo / AI Agent / 勒索软件 …)
      │  open/read/write/unlink/rename …（系统调用）
┌─────▼──────────────────────────────── 内核态 ────────────────────────────────┐
│  VFS ──► fuse.ko ──► 请求队列 ──► /dev/fuse  ◄── 页缓存 / dentry 缓存          │
└─────┬─────────────────────────────────────────────────────────────▲──────────┘
      │ FUSE 协议 (ABI 7.x)：LOOKUP/GETATTR/READ/WRITE/…             │ NOTIFY_INVAL_*
┌─────▼──────────────────────────────── 用户态 ──────────────────────┴─────────┐
│ rewind-fuse  fuser::Filesystem 适配（N 个事件循环线程，&self + 内部可变性）    │
│   · ino/句柄映射 · 进程归因(/proc/<pid>) · 虚拟目录 /.rewind · 内核缓存失效通知 │
│   · HTTP API + 仪表盘 · CLI                                                    │
├──────────────────────────────────────────────────────────────────────────────┤
│ rewind-core（纯 Rust，无 unsafe，可编译为 WebAssembly）                        │
│   ① 命名空间 + MVCC 元数据   每个 inode 一条版本链；目录项带 [born, died) 区间 │
│   ② 写缓冲 + 提交            脏区间 → 4 MiB 逻辑区 → FastCDC → BLAKE3 → LZ4     │
│   ③ 内容寻址块仓库           追加写段文件 + 内存索引 + CRC + LRU 缓存 + 段清理   │
│   ④ 事务日志 (WAL)           每个操作 = 一个带全局序号 seq 的事务，重放即恢复    │
│   ⑤ 时间旅行                 任意 seq 的只读视图 / diff / restore / 按进程 undo │
│   ⑥ Guardian                 熵 + 相似度 + 速率 → 评分 → 告警 / 冻结 / 回滚     │
│   ⑦ JSON API                 CLI、HTTP、WASM 共用同一个分发器                   │
└──────────────────────────────────────────────────────────────────────────────┘
      │ Backend trait（MemBackend：测试 / 浏览器；DirBackend：磁盘目录）
      ▼
  store/  chunks-000001.seg (+ .idx 旁路索引) …   数据段：只追加，记录 = 46 字节头 + 负载
          journal-<epoch:06>.log                    事务日志（WAL）
          checkpoint-<epoch:06>.ckpt                检查点（元数据全量快照；与同 epoch 的日志配对）
          LOCK  endpoint  daemon.log                挂载期间的排他锁、守护进程地址与令牌、日志
```

关键概念（前端展示时请使用这些术语）：

- **seq**：全局单调递增的操作序号。每个变更操作（创建、提交写入、删除、重命名、改属性、恢复…）占一个 seq。`seq = 0` 是空文件系统。**“时间点”在系统内部就是一个 seq**，墙上时间只是它的标签。
- **版本（version）**：某个 inode 在某个 seq 之后的完整状态（属性 + 内容的块列表）。文件每次“提交”（close / fsync / 缓冲超限 / 空闲超时）产生一个版本。
- **Actor**：发起操作的进程（pid + 启动时间 + comm + cmdline + 父 Actor）。Actor 之间构成进程树。
- **块（chunk）**：FastCDC 切出的变长数据块（默认 min 4 KiB / avg 16 KiB / max 64 KiB），以 BLAKE3 哈希为地址；相同内容只存一份。
- **区（region）**：文件按 4 MiB 定长切成逻辑区，每个区独立做 CDC；版本之间未修改的区直接共享。
- **Guardian**：行为检测与熔断模块。

## 4. JSON API（内核 ⇄ 前端 / CLI 的契约）

统一调用形式：`call(method: string, params: object) → result: object`。

- 守护进程（实时模式）：`POST /api`，请求体 `{"method": "...", "params": {...}}`，
  请求头 `Authorization: Bearer <token>`；成功返回 `{"ok": true, "result": {...}}`，
  失败返回 `{"ok": false, "error": {"code": "ENOENT", "message": "..."}}`（HTTP 状态码仍为 200）。
- WebAssembly（演示模式）：见第 5 节，同样的 `{"method","params"}` JSON 进、同样的响应 JSON 出。

### 4.1 公共类型

```ts
type Seq  = number;                 // 全局操作序号
type When = number | string;        // number = seq；string 见下
// When 字符串语法："@123"(seq) | "30s" "5m" "2h" "1d"(相对现在往前) | ISO 时间 "2026-12-01T16:00:00"
//                 | "HH:MM[:SS]"(今天) | 标签名 | "now"/"head"
// 所有带 at/from/to 的结果都会返回解析后的 seq。

interface Attr {
  ino: number;
  kind: "file" | "dir" | "symlink" | "other";
  size: number;            // 字节
  mode: number;            // 权限位（十进制整数，如 420 = 0o644）
  uid: number; gid: number; nlink: number;
  mtime_ms: number; ctime_ms: number;
  versions: number;        // 该 inode 的版本数
}

interface Actor {
  id: number;              // Actor 编号（0 = 系统 / 未知）
  pid: number; comm: string; exe: string; cmdline: string;
  parent: number | null;   // 父 Actor id
  label: string | null;    // `rewind run --name` 起的会话名
  start_ms: number;
  frozen: boolean;
  ops: number;             // 该 Actor 自己的变更操作数
  bytes_written: number;
  score: number;           // 当前 Guardian 评分（0 = 正常）
}

type OpKind = "create" | "mkdir" | "symlink" | "link" | "write" | "truncate" | "setattr"
            | "xattr" | "unlink" | "rmdir" | "rename" | "restore" | "undo" | "tag" | "gc";

interface Op {
  seq: Seq; time_ms: number; actor: number; kind: OpKind;
  ino: number;
  path: string;            // 操作发生时的绝对路径（以 "/" 开头）
  path2?: string;          // rename 的目标路径；restore/undo 的说明
  size_before: number; size_after: number;
  bytes: number;           // write：本次提交写入的逻辑字节数
  new_bytes: number;       // write：去重后真正新增的唯一字节数
  entropy?: number;        // write：新内容的香农熵（0–8 bit/byte）
  shared?: number;         // write：与上一版本共享的内容比例（0–1）
  flags: string[];         // 子集：["partial","suspicious","denied","by-restore"]
}

interface Change {         // diff / restore / undo 共用
  path: string;
  change: "added" | "deleted" | "modified" | "renamed" | "type";
  kind: "file" | "dir" | "symlink" | "other";
  from_path?: string;      // renamed
  size_from: number; size_to: number;
}
```

### 4.2 只读查询

| method | params | result |
|---|---|---|
| `info` | `{}` | `{name:"RewindFS", version, mode:"live"\|"wasm", now_ms, head_seq, mountpoint?:string, store?:string, config:{region_size, chunk_min, chunk_avg, chunk_max, codec:"lz4", guard_mode}}` |
| `stats` | `{}` | 见 4.2.1 |
| `resolve` | `{when}` | `{seq, time_ms}` |
| `stat` | `{path, at?}` | `{exists:boolean, seq, path, attr?:Attr, target?:string(符号链接)}` |
| `tree` | `{path, at?, compare?:When}` | `{seq, path, entries:[{name, attr:Attr, status?:"added"\|"modified"\|"deleted"\|"same"}]}`；给了 `compare` 时，`status` 表示 `at` 相对 `compare` 的差异，并且会把 `compare` 中有而 `at` 中没有的条目以 `status:"deleted"` 列出 |
| `read` | `{path, at?, offset?=0, length?=65536}`（length ≤ 1 MiB） | `{seq, size, offset, length, binary:boolean, text?:string, base64?:string, eof:boolean}`；内容是合法 UTF-8 时给 `text`，否则给 `base64` |
| `versions` | `{path}` 或 `{ino}` | `{ino, path, versions:[{seq, time_ms, actor, kind:OpKind, size, entropy?, chunks:number, new_bytes:number, exists:boolean}]}`（按 seq 升序；`exists=false` 表示该版本处于已删除状态） |
| `chunks` | `{path, at?}` | `{seq, size, regions:number, chunks:[{offset, len, hash:string(16 位十六进制前缀), stored_len, shared:boolean}]}`；`shared` = 该块也出现在上一版本中 |
| `log` | `{limit?=200, before_seq?, after_seq?, path?(前缀过滤), actor?, tree?:boolean(含子进程), kinds?:OpKind[]}` | `{head_seq, ops:Op[](按 seq 降序), actors:{[id]:Actor}}` |
| `events` | `{since_seq, limit?=500}` | `{head_seq, ops:Op[](按 seq 升序, seq>since_seq), actors:{[id]:Actor}, alerts:Alert[](全部未结束的 + 最近结束的), frozen:number[]}` —— 前端轮询用 |
| `timeline` | `{buckets?=120, from_seq?, to_seq?}` | `{from_seq, to_seq, from_ms, to_ms, buckets:[{seq_start, seq_end, t_ms, ops, writes, deletes, bytes, suspicious}]}` |
| `diff` | `{from:When, to?:When="head", path?="/" , limit?=2000}` | `{from_seq, to_seq, changes:Change[], summary:{added, deleted, modified, renamed, bytes_delta}, truncated:boolean}` |
| `actors` | `{}` | `{actors:Actor[], roots:number[]}` |
| `tags` | `{}` | `{tags:[{name, seq, time_ms}]}` |
| `guardian.status` | `{}` | `{mode:"off"\|"alert"\|"freeze"\|"rollback", config:GuardConfig, alerts:Alert[], frozen:number[]}` |

#### 4.2.1 `stats` 结果

```ts
{
  head_seq: Seq,
  inodes_live: number, files_live: number, dirs_live: number,
  versions_total: number, ops_total: number, actors_total: number,
  logical_live_bytes: number,      // 当前可见文件大小之和
  logical_history_bytes: number,   // 所有版本大小之和（“如果每个版本都整份保存”）
  unique_bytes: number,            // 去重后唯一块的原始字节数
  stored_bytes: number,            // 压缩后实际落盘字节数
  chunks: number,
  dedup_ratio: number,             // logical_history_bytes / unique_bytes
  compression_ratio: number,       // unique_bytes / stored_bytes
  overall_ratio: number,           // logical_history_bytes / stored_bytes
  journal_bytes: number,
  cache: {hits: number, misses: number, bytes: number},
  chunk_size_hist: number[],       // 16 个桶：[0,4K) [4K,8K) … 每 4 KiB 一档，最后一档为 ≥60K
  perf?: {[op: string]: {count: number, p50_us: number, p99_us: number}}   // 仅 live 模式
}
```

#### 4.2.2 Guardian 类型

```ts
interface GuardConfig {
  window_ms: number;        // 滑动窗口，默认 10000
  threshold: number;        // 触发阈值（评分），默认 8
  min_files: number;        // 至少涉及多少个不同文件，默认 5
  entropy_high: number;     // 视为“像密文”的熵，默认 7.2
  entropy_low: number;      // 视为“像明文”的上限，默认 6.5
  mass_delete: number;      // 窗口内删除数达到即告警，默认 200
}
interface Alert {
  id: number; time_ms: number;
  kind: "ransomware" | "mass_delete";
  actor: number;            // 被判定的 Actor（子树的根）
  score: number; files: number;
  first_seq: Seq; last_seq: Seq;
  sample_paths: string[];   // 最多 8 条
  reasons: string[];        // 人类可读的判定理由，如 "12 个文件被高熵内容整体覆写（共享率 0%）"
  state: "active" | "released" | "rolled_back";
}
```

### 4.3 变更类

| method | params | result |
|---|---|---|
| `restore` | `{path, at:When, dry_run?:boolean}` | `{seq:Seq\|null, at_seq, changes:Change[], summary:{files, dirs, deleted, bytes}}` —— 把 `path`（文件或整棵子树）恢复到 `at` 时刻的状态；恢复本身是一个新事务（可再被撤销） |
| `undo` | `{actor:number, tree?:boolean=true, since?:When, until?:When, dry_run?:boolean}` | `{seq:Seq\|null, undone_ops:number, skipped_ops:number, changes:Change[], conflicts:[{path, reason}]}` —— 只撤销指定 Actor（及其子进程）的改动；撤销不了的部分逐项列在 `conflicts` 里（语义见 §4.6 “撤销的语义”） |
| `tag` | `{name}` | `{name, seq, time_ms}` |
| `guardian.release` | `{alert:number}` 或 `{actor:number}` | `{ok:true}` —— 放行（解冻） |
| `guardian.rollback` | `{alert:number}` | 同 `undo` 的结果 |
| `guardian.config` | `Partial<GuardConfig> & {mode?}` | `{mode, config:GuardConfig}` |
| `gc` | `{keep_ms?:number, keep_seq?:Seq, dry_run?:boolean}` | `{pruned_versions, pruned_ops, freed_bytes, segments_rewritten, horizon_seq}` |

### 4.4 演示 / 仿真专用（`fs.*`、`sim.*`）

WASM 模式下始终可用；实时模式下默认拒绝（`EPERM`），因为真实系统里文件操作走 FUSE 而不是 API。

| method | params | result |
|---|---|---|
| `sim.reset` | `{seed?:"empty"\|"project"}` | `{head_seq}` —— 重建一个空文件系统；`project` 会预置一个示例工程（见 5.3） |
| `sim.clock` | `{now_ms?:number, advance_ms?:number}` | `{now_ms}` —— WASM 没有系统时钟，由宿主设置/推进模拟时间；之后的操作都以它为时间戳 |
| `sim.actor` | `{comm, cmdline?, parent?:number, pid?:number, label?:string}` | `{id, pid}` —— 注册一个模拟进程 |
| `fs.mkdir` | `{path, parents?:boolean, actor?}` | `{seq, attr}` |
| `fs.write` | `{path, text?:string, base64?:string, append?:boolean, offset?:number, truncate?:boolean=true, actor?}` | `{seq, attr, op:Op}` —— 写入并立即提交（等价于 open+write+close）；`truncate` 默认 true 表示整体替换，给了 `offset` 或 `append` 时为局部写 |
| `fs.rm` | `{path, recursive?:boolean, actor?}` | `{seq, removed:number}` |
| `fs.mv` | `{from, to, actor?}` | `{seq}` |
| `fs.chmod` | `{path, mode, actor?}` | `{seq, attr}` |
| `fs.symlink` | `{path, target, actor?}` | `{seq, attr}` |

被冻结的 Actor 调用任何变更方法都会失败：`{code:"EROFS", message:"actor frozen by guardian (alert #N)"}`。

### 4.5 错误码

`ENOENT` `EEXIST` `ENOTDIR` `EISDIR` `ENOTEMPTY` `EINVAL` `EROFS` `EPERM` `ENOSPC` `EIO` `ESTALE`（历史已被 GC）`ENAMETOOLONG`。

### 4.6 实现补充（以内核实际行为为准，M1 定稿）

内核实现过程中对第 4 节做了以下**向后兼容的补充**（没有删改任何已有字段）：

| 位置 | 补充 |
|---|---|
| `info` | 结果多一个 `horizon_seq`：早于它的历史已被 GC 回收，访问会得到 `ESTALE` |
| `Actor` | 多一个 `root: number` —— 所属“作业”的根。Guardian 以作业为基本单位评分与熔断；`score` 是这个作业当前窗口内的评分，`frozen` 表示它现在不能写（它自己的作业或外层的某个作业被熔断，M2.3 起） |
| `undo` 的返回值 | 多一个 `skipped_ops: number`（M2.3 起）—— 至少有一处效果没能撤销的操作数；`undone_ops` 是其余的。两者之和是该 Actor 在范围内的操作总数；`skipped_ops > 0` 当且仅当 `conflicts` 非空 |
| `versions` | 结果多 `kind`（inode 类型）与 `actors`（涉及的操作者表，同 `log`）；`path` 已不存在时，会回到操作日志里最后一次出现该路径的 inode，因此可以直接查询已删除文件的版本 |
| `chunks` | 结果多 `total_chunks` 与 `truncated`（最多返回 4096 个块） |
| `timeline` | 可选参数 `by: "time" \| "seq"`（默认 `"time"`：按墙上时间等分；`"seq"`：每个桶的操作数相同）。空桶的 `seq_start = seq_end + 1` |
| `restore` / `tag` / `fs.*` | 都接受可选的 `actor`（缺省为环境的默认操作者） |
| `gc` | 结果多 `pruned_inodes` 与 `dry_run` |
| `sim.reset` | 可选参数 `chunk: {min, avg, max}`；结果多 `actor`（“当前用户”的操作者编号，之后 `fs.*` 缺省以它的身份执行） |
| `sim.actor` | 可选参数 `exe`。作业归属模拟“在交互式 shell 里敲命令”：父进程是顶层 shell（没有父进程的操作者）时，新操作者自成一个作业；否则并入父进程所在的作业 |
| `fs.mv` | 目标是已存在的目录时移动到它里面（同 `mv` 命令）；结果多 `to`（最终路径） |
| `fs.write` | `text` 与 `base64` 都缺省时写入空内容（相当于 `touch` + 截断） |

新增方法：

| method | params | result |
|---|---|---|
| `cdc.split`（只读，纯函数） | `{text?\|base64?, fixed?:number, min?, avg?, max?}` | `{size, chunks:[{offset, len, hash}]}` —— 对一段数据做分块而不触碰文件系统。给了 `fixed` 就按定长切，否则按内容定义分块（参数缺省取当前文件系统的配置）。“定长 vs 内容定义”的互动演示用它 |
| `fsck`（只读） | `{data?:boolean}` | `{ok, inodes, versions, chunks_checked, errors:string[]}` —— 元数据一致性检查；`data=true` 时逐块校验 CRC 并重算 BLAKE3 |
| `actor.label` | `{actor, label}` | `{ok:true}` —— 给操作者起会话名（`rewind run --name`） |
| `checkpoint` / `sync` | `{}` | `{ok:true}` |

行为说明（前端做场景演示时会用到）：

- **撤销的语义**（M2.3 起，评测会话的缺陷报告 #2）：对每个对象**只退到“别人最后留下的状态”为止**。
  现在的内容是该 Actor 写的 → 回退到它这一串连续改动开始之前的版本；是别人写的 → 不动。无论哪种情况，
  该 Actor 更早的改动如果还压在别人的版本下面（A→B→A 交错修改同一个文件），这部分撤销不了，逐项报告在
  `conflicts` 里并计入 `skipped_ops`。撤销之后的每个对象要么保持现状、要么是历史上真实出现过的某个状态，
  不会拼出从未存在过的内容。该 Actor 创建、但别人在里面留下了自己工作的文件会被保留（同样报告）。
  名字同理：被该 Actor 移走、之后又被别人挪到别处的文件留在别人放的地方（不会在原处多出一个硬链接）。
  别人一次**明确指定了权限位或属主**的 `chmod` / `chown` 也算“别人留下的状态”，哪怕它没有改变任何值（M2.4 起）——
  它之所以没变，可能正是因为该 Actor 先把它改成了那个值；撤销时越过它就等于替别人反悔。只改时间戳的操作（`touch`）不算。
  “压在下面的改动”只有留下了痕迹才报告：别人后来把它改回了原样，或者别人删掉了它创建的临时文件，都不算冲突。
- **Guardian 按范围累计**（M2.3 起）：同一个观测值在“操作者所在的作业 → 启动这个作业的作业 → …… → 进程树的顶”
  这条链上各记一次，由小到大逐层判定，最先越过阈值的那一层得到告警并被熔断（`Alert.actor` 就是那一层的根）。
  所以把一次批量改写拆给许多进程（每个文件一个进程）躲不过去：证据会在启动它们的那个脚本 / shell 上汇合。
  某一层触发后，这批证据从更外层的窗口里拿掉；已有告警的范围内的后续活动都记在那条告警上；
  用户放行（`guardian.release`）一个范围等于为它里面的一切担保。`guardian.rollback` 撤销的是**做了被标记操作的
  那些作业**（连同各自的进程子树）自“第一个可疑操作之前一个检测窗口”以来的改动，而不是被判定的整个范围：
  告警落在一个 shell 或一次登录上时，其中无关命令的工作不会被带走；告警落在单个作业上时两者是一回事。
- **补救措施不受熔断限制**（M2.3 起）：`restore` / `undo` / `guardian.rollback` / `tag` 只能经由控制接口
  （命令行、仪表盘、API）发起，文件接口上发不出这些操作，所以它们不做熔断检查 —— 被熔断的 shell 自己也能执行回滚。
  仿真模式下尤其重要：那里发起回滚的“当前操作者”可能正是被熔断的那个 shell。普通的 `fs.*` 写入仍然返回 `EROFS`。
- **分两步的改写与预分配**（M2.4 起）：先 `truncate` 把一个有内容的文件清空、随后往里面写入高熵内容，按一次整体改写计分
  （清空这一步本身不计分；此前这种写法完全不计分）。反过来，往一个只有空洞、从未写过内容的文件里填数据
  （下载工具先预分配再填充）不算“改写已有文件”。
- **熔断发生在提交之后**：触发告警的那次写入本身会成功，被冻结的是该作业**之后**的所有变更
  （`EROFS`，消息形如 `actor frozen by guardian (alert #N)`）。默认配置下（阈值 8、至少 5 个文件），
  “整体覆写成高熵内容”每个文件计 3 分（外加改名 0.5 分），因此在第 5 个文件处熔断。
- **`guardian.rollback` 之后作业仍处于冻结状态**（告警状态变为 `rolled_back`），需要 `guardian.release` 才能恢复写入。
- **“批量删除”只提示、不冻结**（`kind: "mass_delete"`，`state` 直接是 `released`）：`rm -rf` 是正常操作，而且删掉的都找得回来。
- 带有合法容器头部（gzip / zip / png …）的高熵内容不计分 —— 避免把“批量压缩”误判。
  **已知的盲区**：格式是看文件头认的，而 zlib 流、gzip 和不带标签的 MP3 帧只有两个字节的特征。65536 种两字节开头里有
  98 种会被认作这三种格式，所以纯随机的内容有约 0.15% 的概率“碰巧带着合法的文件头”，那一次改写不计分，冻结推迟一个文件
  （数据不受影响：回滚按作业撤销）。量化见 `bench/REPORT.md` 第 6 节；对只有两个字节特征的格式不再放行可以消除它，
  代价是原地重写这几种文件的正常程序会被计分，这个取舍留作后续工作。
- `restore` / `undo` 只复制引用、不复制数据：对应操作的 `new_bytes` 恒为 0。
- 未提交的写缓冲对 API 不可见：真实挂载时，API 看到的是已提交（close / fsync / 超时之后）的状态。
- 演示（WASM）使用较小的分块参数 **256 B / 1 KiB / 4 KiB**，这样几 KB 的示例文件也能看到多个数据块；
  真实挂载的默认值是 4 KiB / 16 KiB / 64 KiB。页面上显示的参数请取自 `info.config`。

## 5. WebAssembly 接口（浏览器演示）

产物：`web/public/rewind_core.wasm`（由主会话构建后放入；约 0.7 MiB，0 个导入）。无 wasm-bindgen，纯 C ABI：

```ts
// 导出函数
rw_alloc(len: number): number                    // 在线性内存里分配 len 字节，返回指针
rw_free(ptr: number, len: number): void
rw_call(ptr: number, len: number): bigint        // 入参：UTF-8 JSON {"method","params"} 的 (ptr,len)
                                                 // 返回：(resp_ptr << 32n) | resp_len ，响应是 UTF-8 JSON
                                                 // 读完后调用 rw_free(resp_ptr, resp_len)
// 无任何 import（不需要传 importObject）
```

参考封装（前端可直接用）：

```js
export async function loadRewind(bytes /* ArrayBuffer */) {
  const { instance } = await WebAssembly.instantiate(bytes, {});
  const ex = instance.exports, enc = new TextEncoder(), dec = new TextDecoder();
  return function call(method, params = {}) {
    const req = enc.encode(JSON.stringify({ method, params }));
    const p = ex.rw_alloc(req.length);
    new Uint8Array(ex.memory.buffer, p, req.length).set(req);
    const packed = ex.rw_call(p, req.length);          // BigInt
    ex.rw_free(p, req.length);
    const rp = Number(packed >> 32n), rl = Number(packed & 0xffffffffn);
    const text = dec.decode(new Uint8Array(ex.memory.buffer, rp, rl));
    ex.rw_free(rp, rl);
    const resp = JSON.parse(text);
    if (!resp.ok) { const e = new Error(resp.error.message); e.code = resp.error.code; throw e; }
    return resp.result;
  };
}
```

要点：

- 每次调用后 `memory.buffer` 可能因增长而失效，务必在调用之后重新取 `ex.memory.buffer`。
- 为了支持 `file://` 双击离线打开，构建时把 `.wasm` 以 base64 内联进最终的单文件 HTML。
- 在主会话交付真实 `.wasm` 之前，前端用一个实现了第 4 节同一接口的 **JS mock 驱动**开发；
  真实驱动与 mock 驱动实现同一个 `call(method, params)` 接口，可用 URL 参数 `?driver=mock|wasm|live` 切换。

### 5.3 `sim.reset {seed:"project"}` 预置内容

一个小型示例工程，根目录 `/`，初始 Actor 为 `alice`（`bash`，pid 1000）：

```
/project/README.md  /project/Cargo.toml  /project/src/{main.rs,lib.rs,config.rs,db.rs,auth.rs}
/project/tests/{basic.rs,auth.rs}  /project/docs/{design.md,api.md}  /project/data/{users.csv,orders.csv,report.txt}
/project/.env  /notes/todo.md  /notes/meeting-2026-11-28.md  /photos/{readme.txt}
```

约 18 个文件、60–80 KB 文本，带若干历史版本（预置 10 分钟的“正常工作”历史：若干次编辑提交），
以便一打开页面时间轴上就有内容。

## 6. 命令行（供文档 / PPT / 视频 / 网页里的终端演示引用）

以实现为准（`rewind help` 打印的就是这份清单；M2 定稿）：

```
rewind mount <store> <mountpoint> [选项]      # 挂载（默认转入后台；成功后打印挂载点、仪表盘地址）
    --http <addr>        仪表盘 / API 监听地址（默认 127.0.0.1:0，自动选端口）
    --threads <n>        FUSE 事件循环线程数（默认等于核数，但不少于 2、不多于 8）
    --guard <mode>       off | alert | freeze（默认）| rollback
    --dashboard <file>   仪表盘页面（默认取可执行文件旁的 dashboard.html）
    --commit-idle <ms>   写入停顿多久后自动提交为一个版本（默认 2000）
    --cache-mb <n>       数据块缓存大小（默认 512）
    --no-compress        不压缩
    --auto-inval         申请 FUSE_AUTO_INVAL_DATA（默认不开；用于对比实验，见 6.1）
    --no-boost           不向调度器申请高频（默认申请，见 6.1；M2.5 起）
    -f, --foreground     前台运行
rewind umount <mountpoint>                    # 提交、落盘、卸载，并等守护进程退出

# 以下命令在挂载点内执行（或用 --mount <dir> 指定挂载点）
rewind status                                 # 容量、去重率、压缩率、版本数
rewind log [path] [-n 30] [--actor X] [--since <when>] [--follow]
rewind versions <file>                        # 一个文件的全部版本（已删除的文件也可以查）
rewind diff <when> [<when2>] [path]           # 两个时刻之间改了什么
rewind cat <file> --at <when>                 # 读取旧版本（也可直接读 <mnt>/.rewind/at/<when>/<file>）
rewind restore <path> --at <when> [--dry-run]
rewind undo --actor <X> [--since <when>] [--dry-run] [--no-tree]   # 只撤销某个进程（树）做的事
rewind run [--name NAME] -- <command…>        # 把一条命令（如 AI Agent）作为“可撤销会话”运行，结束后打印改动清单
rewind actors                                 # 进程视角：谁改了什么（进程树）
rewind guard [status | release <id> | rollback <id> | mode <mode>]
rewind tag [<name>]                           # 给现在打标签 / 列出标签
rewind gc --keep <duration> [--dry-run]       # 只保留最近一段时间的历史，例如 --keep 7d
rewind fsck [--quick]                         # 在线完整性检查；rewind fsck <store> 为离线检查（需先卸载）
rewind dashboard                              # 打印仪表盘地址

<when>   ：5m 30s 2h 1d | @1042 | 2026-12-01T16:00:00 | 16:30 | <标签名> | now
--actor  ：<pid> | id:<编号> | <会话名或命令名>
通用选项 ：--mount <dir>  --json（输出原始 JSON）  --no-color  --color
```

挂载点内的“时间机器目录”（用普通 `ls` / `cat` / `diff` / `cp` 就能访问历史，无需专用工具）。
`.rewind` 不出现在根目录的列表里（“隐身但可达”），这样 `cp -r`、`tar`、`find` 不会一头扎进历史：

```
<mnt>/.rewind/at/5m/…            五分钟前的整棵树（只读）
<mnt>/.rewind/at/@1042/…         第 1042 号操作之后的整棵树
<mnt>/.rewind/at/2026-12-01T16:00:00/…
<mnt>/.rewind/at/<标签名>/…      打过标签的时刻（ls .rewind/at/ 只列出标签）
<mnt>/.rewind/status   <mnt>/.rewind/log   <mnt>/.rewind/README
<mnt>/.rewind/endpoint           一行文本：`http://127.0.0.1:<端口> token=<32 位十六进制>`（仅属主可读）
```

### 6.1 守护进程的行为（评测与文档请以此为准）

- **与内核协商的选项**：`default_permissions`、`noatime`；`FUSE_ATOMIC_O_TRUNC`、`FUSE_PARALLEL_DIROPS`、
  `FUSE_DO_READDIRPLUS` + `FUSE_READDIRPLUS_AUTO`、`FUSE_CACHE_SYMLINKS`；
  `max_write` = `max_readahead` = 1 MiB，`max_background` = 64；每个线程一个克隆的 `/dev/fuse` 描述符（`clone_fd`）。
  打开文件时返回 `FOPEN_KEEP_CACHE`；目录项与属性的缓存时间 60 s（历史视图 300 s）。
- **向调度器申请高频**（M2.5 起，默认开，`--no-boost` 关闭）：内核把请求派给在 `/dev/fuse` 上等待的线程时
  先来先服务，也就是轮流；守护进程的每个线程因此都是“忙一下、歇很久”。在按负载调频的机器上（`schedutil`），
  调度器按线程的历史利用率给核心选频率，这样的线程所在的核心一直停在最低频，解压、校验、哈希、分块这些计算
  被放慢两三倍。守护进程启动时对自己设置 `uclamp.min = 1024`（`sched_setattr`，Linux 5.3+ 且内核带
  `CONFIG_UCLAMP_TASK`，普通用户可用），此后创建的线程全部继承。内核不支持时自动跳过；不用 `schedutil` 的机器上
  它没有效果也没有坏处。`rewind status --json` 的 `info.freq_hint` 报告 `on` / `off` / `unavailable`。
- **事件循环线程数**（`--threads`，默认等于核数，但不少于 2、不多于 8）是并发与单路之间的取舍：线程多，并发负载的吞吐高；
  单路负载下线程少反而快（请求集中在少数几个线程上，核心更“热”）。默认值偏向并发；以单路读写为主时可以调小。
  量化结果与对照实验见 `bench/REPORT.md` 第 3 节“线程数与 CPU 调频”。让空闲线程不参与轮转需要自己实现事件循环
  （fuser 的线程池是固定的），列为后续工作。
- **页缓存只靠显式失效，不开 `FUSE_AUTO_INVAL_DATA`**（M2.1 起；`--auto-inval` 可以打开它做对比实验）：
  开启后，内核在 `write()` 时自己更新的 mtime 与用户态随后报告的 mtime 取自不同的时钟读数，几乎必然不相等，
  于是刚写进页缓存的数据会在下一次 `getattr` 时被整个丢弃、再经 FUSE 读一遍（Linux `fuse_change_attributes`）。
  我们对所有绕过内核的修改（restore、undo、Guardian 回滚、被拒绝的提交）都显式发送
  `FUSE_NOTIFY_INVAL_INODE` / `INVAL_ENTRY`，因此不需要内核去“猜”。实测（1 GiB，/dev/shm）：写完立刻读回，
  0.25 s（页缓存命中，零次 FUSE_READ）对 1.5 s（开启 auto-inval）。另外，提交后文件的 mtime 保持为
  “最后一次写入的时间”，不会在提交时跳变。
- **恢复类操作“返回即可见”**（M2.2 起）：`restore` / `undo` / `guardian.rollback` 的 API（以及对应的命令）
  要等内核把本次事务的失效通知全部处理完才应答。此前通知是异步送出的，调用返回后的几毫秒内仍可能读到恢复前的
  页缓存，或在被挪回原处的目录上得到一次 `ESTALE`（评测的缺陷报告 #1：10,000 次读里约 5%–9% 读到旧内容，各次运行不同；
  存档的那次对照是 491 次对 0 次，见 `bench/REPORT.md` 第 7 节）。
  做法：通知线程的队列里放一个带回执的“栅栏”，API 线程在不持有任何锁的情况下等回执。代价是恢复一千个文件
  多等约 15 ms。在 FUSE 请求处理线程里产生的失效（Guardian 的自动回滚、被拒绝的提交）仍然异步发送 ——
  在那里等待会与内核持有的目录锁形成死锁。
- **历史视图如实报告当时的权限位**（M2.2 起，之前会去掉写权限位）：`cp -a` 出来的副本权限正确；
  往 `.rewind/at/…` 里写、建、删、改名一律得到 `EROFS`。已删除但仍被打开的文件 `fstat` 报告 `st_nlink = 0`。
- **不开 writeback cache**（有意为之）：开启后内核把自己当作文件大小与 mtime 的唯一权威，而 restore / undo
  恰恰要在内核背后改文件；并且 WRITE 请求里的 pid 不再是真正的写入进程，进程级归因会失效。
  代价是每个 `write()` 系统调用对应一次 FUSE 往返，小块写入较慢。
- **不实现扩展属性**（返回 `ENOSYS`，内核此后不再询问）：否则每次 `write` 之前内核都要多发一次
  `getxattr("security.capability")`。其它未实现：POSIX 文件锁交给内核本地处理；`fallocate` 只支持扩展文件；
  `O_TMPFILE`、`copy_file_range`、`lseek(SEEK_HOLE/DATA)` 走内核的回退路径。
- **什么时候产生一个版本**：`close()` 时同步提交（提交失败会通过 `close()` 的返回值报告）；`fsync()` 时提交并落盘；
  写入停顿超过 `--commit-idle`（默认 2 s）时由后台线程提交；单个文件的未提交数据超过 64 MiB、或持续写入超过
  30 s 时先提交一个中间版本（操作日志里带 `partial` 标志）。只做了 `O_TRUNC` 还没写数据的句柄（如 shell 的 `> file`）
  延后到 `release` 或下一次写入时提交。需要“立刻看到全部已写入的数据”时，调用 API `daemon.flush`（返回 `head_seq`）。
- **持久性**：`fsync` / `fsyncdir` 同步落盘（先数据段、后日志）；除此之外后台线程每秒做一次组提交。
  崩溃后恢复出的状态一定是已提交历史的一个前缀，已 `fsync` 的数据不丢。
- **进程归因**：处理变更请求时读取 `/proc/<pid>`（进程号、启动时间、父进程、会话、命令行），沿父进程链登记成进程树；
  沿**真实的父进程链**向上追溯（跨越会话边界，`setsid` / `nohup` 出去的子任务仍在同一棵树上），直到一个
  交互式 shell、一个会话管理进程（sshd、systemd、cron、tmux 服务端……）或属于另一个用户的进程为止。
  **作业**（M2.3 起的规则）：下面四种进程各自成为一个作业，其余并入父进程所在的作业 ——
  ① 在交互式 shell 里直接敲出的命令；② 新会话的首进程（`setsid`、ssh 远程命令、cron 任务）；
  ③ 上面没有可登记的父进程的进程；④ `rewind run` 启动的会话。
  “交互式 shell”的判据：命令名是 shell、有控制终端、标准输入是终端、命令行里没有 `-c` 也没有脚本文件，
  并且是 exec 出来的（子 shell 和管道里的循环是“一条命令”，不是“一个 shell”）。
  M2.2 及以前的规则是“会话首进程直接启动的每条命令是一个作业”，它默认会话首进程是交互式 shell；
  当一个脚本自己就是会话首进程（`ssh host ./x.sh`、`setsid`、`script -c`、cron）并且逐文件派生子进程时，
  每个子进程各成一个作业，评分永远累计不起来（video 会话在真实挂载上发现的漏检）。
  进程在登记之后才 `exec`（shell 先打开重定向的目标、再 exec 命令）的，随后的请求里会把名字更新为真正的程序。
  **登录会话**（M2.3 起）：每棵进程树的顶再往上挂一层它所在的 cgroup（systemd 系统上一次登录是一个
  `session-N.scope`，一个服务是一个 `xxx.service`；根 cgroup 不算）。这一层在操作者列表里是一个没有进程号的条目
  （`pid = 0`，`comm` 是 cgroup 的最后一段，`cmdline` 是完整路径），自成一个作业，是范围链的最外层。
  进程靠两次 fork 被 1 号进程收养后脱离了原来的进程树，却离不开自己的 cgroup，所以仍然在这一层被累计。
  Guardian 的评分与熔断以作业为基本单位并沿作业链向外累计（§4.6），`undo --actor` 的默认范围是进程子树。
  只读操作不登记操作者。
- **仅实时模式提供的 API**：`daemon.flush {}` → `{ok, head_seq}`；`actor.adopt {pid, label?}` → `{id}`
  （把一个正在运行的进程登记为操作者并设为作业的根，`rewind run` 用它）。
- 数据目录同一时间只能被一个进程打开（`LOCK` 文件上的排他锁）。
- **数据完整性**（M2.3 起）：块仓库每次从盘上读出一条记录都校验 CRC32 和记录头里的哈希，校验不过返回 `EIO`，
  绝不把损坏的数据当作文件内容交出去。损坏不扩散：扫描活动段时，段中间的坏记录被跳过（向后重新同步到下一条
  内容与哈希相符的记录），只有最后一条完好记录之后的部分才当作崩溃留下的撕裂尾部截掉，已封存的段从不截断；
  读到坏块时把它从内存索引里拿掉，相同内容再次写入时重新存一份（引用同一哈希的旧版本随之恢复可读），
  而不是被去重到坏块上；段清理原样搬运记录，不重算校验值。`rewind fsck` 逐块重算 BLAKE3。
  代价（主会话在 /dev/shm 上的粗测，各 3 次，重新挂载以清空块缓存）：冷读 1 GiB 不可压缩数据 1.23 s → 1.40 s（约 +14%），
  冷读 0.5 GiB 可压缩文本 0.93 s → 0.99 s（约 +5%）；写入与命中缓存的读取不受影响。正式数字以评测会话的结果为准。
- **回收与写入的并发**（M2.4 起，评测的崩溃测试发现的缺陷）：不变式是“已提交的版本只引用仓库里确实存在的块”。
  写入分两步——准备（只读锁：分块、去重、把新块写进仓库）与提交（写锁：一条日志）——两步之间不持锁。此前如果恰好在
  这段时间里做了一次垃圾回收，提交可能引用一个刚被回收的块：要么是去重时认定“已有”、当时只被将要裁掉的历史引用的块，
  要么是这次写入自己刚写下、还没有任何版本引用的新块。后果是那个文件读不出来（`EIO`）；如果随后崩溃，恢复时重放到
  这条事务会把它连同之后的全部事务丢掉（实测：8 轮“kill -9 + 并发回收”里有 1 轮，32 个已确认的文件回到旧内容或丢失）。
  现在块仓库维护一个“回收代数”，提交时发现代数变了就逐块确认，缺了就让调用方重新准备（缺的块被当作新块重写）。
- **重放时遇到缺块**（M2.4 起）：日志里的事务引用了仓库里没有的块，有两种可能——掉电时块没来得及落盘（这条事务从未被确认，
  从这里起全部丢弃，恢复结果是已提交历史的前缀），或者块落过盘、后来在活动段中间坏掉了（打开时被跳过）。
  后一种是介质损坏：照常重放，只有引用了坏块的那个文件版本读不出来，它之后的事务一条不少。
  局限：坏的恰好是活动段的最后一条记录时，与“写到一半掉电”无法区分，按前一种处理。
- 长度超过 255 字节的文件名在 LOOKUP 阶段就返回 `ENAMETOOLONG`（M2.3 起，此前是 `ENOENT`）。
- `rewind umount` 等守护进程退出时，把僵尸进程视为已退出（M2.3 起；守护进程以 `-f` 作为别的程序的子进程运行、
  父进程迟迟不回收时，此前会白等 60 秒）。

## 7. 评测口径（文档 / PPT / 网页 / 视频引用同一份数据）

所有数字来自 `bench/results/*.json`，由主会话在服务器（128 核 / 1 TB 内存 / NVMe，Ubuntu 22.04，Linux 6.8）上实测产生：

- **功能正确性**：单元测试、性质测试（与参考模型逐操作比对）、差分测试（对同一随机操作序列比较 RewindFS 挂载点与 tmpfs 的结果）、真实负载（git / cargo build / tar / sqlite）。
- **崩溃一致性**：故障注入（任意写入点断电）+ `kill -9` 后重新挂载校验。
- **性能**：顺序读写吞吐、随机读写、元数据操作（create/stat/unlink）、真实负载耗时；对比 原生文件系统 / 纯 FUSE 透传 / RewindFS。
- **空间**：多版本源码树与大文件修改场景下的去重率、压缩率；定长分块 vs FastCDC 的对比。
- **时间旅行**：快照为 O(1)（无显式快照操作）；不同规模下 restore / undo 的耗时。
- **Guardian（异常写入检测）**：用合成负载（在沙箱测试目录里把测试文件批量覆写成随机字节）检验告警时延、冻结前受影响的文件数，以及回滚后的最终丢失文件数（应为 0）；用良性负载（编译、解压、git、gzip）检验误报情况；如实报告检测不到的情形。

## 8. 并行协作约定

### 8.1 共享产物：谁产出、放哪里、谁在用

| 产物 | 位置 | 产出方 | 使用方 |
|---|---|---|---|
| 品牌资产（logo / 字标 / favicon） | `rewindfs/assets/brand/` | web | doc / ppt / video |
| 原理图、架构图（SVG 源 + PNG，浅色与深色两套） | `rewindfs/assets/figures/` | doc | ppt / video / web |
| 网页界面截图（1920×1080） | `<工作区>\_work\web\shots\` | web | doc / ppt / video |
| 评测数据（**唯一数字来源**） | `rewindfs/bench/results/summary.json` 及同目录明细 | bench | web / doc / ppt / video |
| 评测图表（浅色与深色两套） | `rewindfs/bench/figures/` | bench | doc / ppt / video |
| 真实终端演示录制（asciicast v2，`*.cast`） | `rewindfs/bench/results/demos/` | bench | web / doc / ppt / video |
| 背景调研（带来源的事实） | `<工作区>\_work\research\background.md` | main | 全部 |
| Office 渲染工具（docx / pptx → PDF → PNG） | `<工作区>\_work\tools\office2pdf.py` | main | doc / ppt |
| 内核发布版（二进制 + 源码快照） | 服务器 `/dev/shm/rewindfs-oscourse/stable/` | main | bench / video |
| 浏览器内核 | `rewindfs/web/public/rewind_core.wasm` | main | web |

产出方把东西放到位后，在给主会话的汇报里写明；主会话负责转告使用方。

### 8.2 里程碑（由主会话用消息通知）

| 代号 | 含义 | 之后谁可以做什么 |
|---|---|---|
| **M1** | `rewind-core` 可编译、单元测试通过、内核 API 稳定 | doc 写代码走读章节；bench 写基于内核库的微基准 |
| **M2** | `stable/bin/rewind` 发布，可挂载，CLI 与 HTTP API 可用 | bench 跑全套评测并录制真实演示 |
| **M3** | `web/public/rewind_core.wasm` 到位 | web 切换到真实内核 |
| **M4** | `bench/results/summary.json` 出炉（由 bench 宣布） | web / doc / ppt / video 替换全部 `TODO(bench)` |
| **M5** | 各交付物初版齐备 | 主会话验收，汇总到 `<工作区>\交付物\` |

里程碑到来之前，各会话先做不依赖它的部分（结构、版式、流水线、对照组、占位），不要停下来等。

### 8.3 服务器使用规则

- 只有 `bench-host` 可用：`ssh -o BatchMode=yes bench-host '…'`。Ubuntu 22.04，Linux 6.8，128 核 / 1 TB 内存，
  普通用户、**没有 sudo**。访问不了 github.com / crates.io，只能走清华 TUNA 与 rsproxy.cn 镜像
  （`apt-get download <包>` 可用，再 `dpkg -x` 解到自己目录）。**这是多人共用的机器**，别人的任务在跑。
- 磁盘几乎全满，统一用内存盘。总目录 `/dev/shm/rewindfs-oscourse/`（**占的是内存**，全体合计 ≤ 60 GB）：

  ```
  /dev/shm/rewindfs-oscourse/
  ├── env.sh  rustup/  cargo/   共享 Rust 工具链（1.100），只读使用：source /dev/shm/rewindfs-oscourse/env.sh
  ├── src/  target/             主会话专用
  ├── stable/                   主会话发布：bin/rewind、src.tar.gz、VERSION（只读）
  ├── eval/                     bench 会话专用
  └── video/                    video 会话专用（如需）
  ```

  需要真实磁盘（NVMe）做对比时用 `/data3/$USER/rewindfs-eval/`（bench 专用，≤ 30 GB）。
- 各会话构建时必须把 `CARGO_TARGET_DIR` 指到自己的子目录（`env.sh` 默认指向主会话的 `target/`）。
- 需要一个真实的挂载来取终端输出、联调仪表盘或录屏时，用主会话提供的 `scripts/live-demo.sh`
  （`up <名字> [端口]` / `sh <名字> '<命令>'` / `down <名字>`）：它只使用 `/dev/shm/rewindfs-oscourse/<名字>/live/`，
  `down` 时整个删掉。端口各用各的：web 17878、ppt 17879、video 17880、doc 17881。
- 本机与服务器的时钟相差约 35 秒：同步文件时不要保留时间戳（`scripts/sync.sh` 已改为按内容同步），
  否则 cargo 可能误判源码没变而沿用旧的构建产物。
- 机器没有开 `user_allow_other`：挂载不能用 `allow_other` / `allow_root` / `auto_unmount`。
  挂载点必须自己 `fusermount3 -u <挂载点>` 卸载；进程被杀后残留的死挂载同样要卸载。
- **用完即清**：结束前卸载自己的全部挂载点、杀掉自己起的进程、`rm -rf` 自己的子目录，并在汇报里写明已清理。
  不要碰别人的目录、别人的进程，也不要改家目录下的任何配置。
- 压测并发度 ≤ 32 线程；不要长时间占满 CPU / 内存。

### 8.4 数字与事实

- **关于 fuse-rs 与 fuser 的说法**：题目写的是 fuse-rs（zargony/fuse-rs，crates.io 上的 `fuse`）。我们用的 `fuser` 是从它 fork 出来、
  持续维护的**社区延续分支**（其 README 原话：“originally forked from the `fuse` crate with the intention of continuing development”）。
  原仓库并未声明弃用或指向 fuser，所以**不要写“官方继任”**，统一写“社区延续分支 / 继任分支”。
- **相关工作要如实对比**：与我们最接近的有 Wayback（USENIX ATC'04，FUSE 上的写级版本化）、YoloFS（SOSP'26，内核模块）、
  ContextFS / AgentVFS（FUSE + blake3 内容寻址 + 审计）、ShieldFS（ACSAC'16，检测后回滚）。定位与差别见 `background.md` 第 6 节的对比表，
  不要宣称“首个 / 唯一”。

- 性能、空间、检测效果等**一切数字**只来自 `bench/results/`（或自己实测且可复现并写明方法）。
  暂缺的一律写 `TODO(bench)`，并在汇报里集中列出，等 M4 后替换。不得编造，不得“估计”。
- 真实事件、论文结论、第三方数据只用 `_work/research/background.md` 里带来源的条目，并保留出处。
- 对作品的局限如实书写（例如 FUSE 的用户态切换开销、未实现的 POSIX 特性）。

### 8.5 汇报

- 到里程碑或遇到阻塞时给主会话发消息：做了什么、产物路径、怎么验证的、已知问题、需要谁配合。
- 契约（本文件、BRAND.md）有疑问或想改：先按最合理的理解继续做，同时把建议发给主会话；
  改动以主会话在本文件落笔为准。

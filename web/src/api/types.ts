/**
 * RewindFS JSON API 的 TypeScript 类型 —— 与 `docs/SPEC.md` 第 4 节逐项对应。
 * 这是内核与前端之间的契约；本文件只做“转写”，不自行发明字段。
 * （个别 mock 驱动独有的扩展用 `/** 扩展 *​/` 标出，并已在 README 里列为待确认项。）
 */

export type Seq = number;
/** number = seq；string = "@123" | "30s" "5m" "2h" "1d" | ISO 时间 | "HH:MM[:SS]" | 标签名 | "now"/"head" */
export type When = number | string;

export type NodeKind = 'file' | 'dir' | 'symlink' | 'other';

export interface Attr {
  ino: number;
  kind: NodeKind;
  size: number;
  mode: number;
  uid: number;
  gid: number;
  nlink: number;
  mtime_ms: number;
  ctime_ms: number;
  versions: number;
}

export interface Actor {
  id: number;
  pid: number;
  comm: string;
  exe: string;
  cmdline: string;
  parent: number | null;
  /**
   * 所属“作业”的根（SPEC 4.6）。Guardian 以作业为基本单位评分与熔断，并沿“作业 → 启动它的作业 → …”向外累计（M2.3 起）：
   * `score` 是这个作业自己那一层窗口里的评分 —— 外层的作业在里层触发之前会带着同一批证据的评分；
   * `frozen` 表示它现在不能写（它自己的作业或外层的某个作业被熔断）。JS 模拟内核的旧数据里可能没有 root。
   */
  root?: number;
  label: string | null;
  start_ms: number;
  frozen: boolean;
  ops: number;
  bytes_written: number;
  score: number;
}

export type OpKind =
  | 'create' | 'mkdir' | 'symlink' | 'link' | 'write' | 'truncate' | 'setattr'
  | 'xattr' | 'unlink' | 'rmdir' | 'rename' | 'restore' | 'undo' | 'tag' | 'gc';

export type OpFlag = 'partial' | 'suspicious' | 'denied' | 'by-restore';

export interface Op {
  seq: Seq;
  time_ms: number;
  actor: number;
  kind: OpKind;
  ino: number;
  path: string;
  path2?: string;
  size_before: number;
  size_after: number;
  bytes: number;
  new_bytes: number;
  entropy?: number;
  shared?: number;
  flags: OpFlag[] | string[];
}

export interface Change {
  path: string;
  change: 'added' | 'deleted' | 'modified' | 'renamed' | 'type';
  kind: NodeKind;
  from_path?: string;
  size_from: number;
  size_to: number;
}

export type GuardMode = 'off' | 'alert' | 'freeze' | 'rollback';

export interface GuardConfig {
  window_ms: number;
  threshold: number;
  min_files: number;
  entropy_high: number;
  entropy_low: number;
  mass_delete: number;
}

export interface Alert {
  id: number;
  time_ms: number;
  kind: 'ransomware' | 'mass_delete';
  actor: number;
  score: number;
  files: number;
  first_seq: Seq;
  last_seq: Seq;
  sample_paths: string[];
  reasons: string[];
  state: 'active' | 'released' | 'rolled_back';
}

export interface FsConfig {
  region_size: number;
  chunk_min: number;
  chunk_avg: number;
  chunk_max: number;
  codec: 'lz4' | string;
  guard_mode: GuardMode;
}

export interface Info {
  name: string;
  version: string;
  mode: 'live' | 'wasm' | 'mock';
  now_ms: number;
  head_seq: Seq;
  /** 早于它的历史已被 GC 回收（SPEC 4.6） */
  horizon_seq?: Seq;
  mountpoint?: string;
  store?: string;
  /** 以下三项仅实时模式：守护进程的监听地址、已运行秒数、进程号（SPEC 6.1） */
  endpoint?: string;
  uptime_s?: number;
  pid?: number;
  config: FsConfig;
}

export interface Stats {
  head_seq: Seq;
  inodes_live: number;
  files_live: number;
  dirs_live: number;
  versions_total: number;
  ops_total: number;
  actors_total: number;
  logical_live_bytes: number;
  logical_history_bytes: number;
  unique_bytes: number;
  stored_bytes: number;
  chunks: number;
  dedup_ratio: number;
  compression_ratio: number;
  overall_ratio: number;
  journal_bytes: number;
  cache: { hits: number; misses: number; bytes: number };
  chunk_size_hist: number[];
  /** 仅实时模式：守护进程处理每种 FUSE 请求的耗时（自挂载以来累计）。`mean_us` 是真实守护进程多给的字段 */
  perf?: Record<string, PerfStat>;
}

export interface PerfStat {
  count: number;
  mean_us?: number;
  p50_us: number;
  p99_us: number;
}

export type EntryStatus = 'added' | 'modified' | 'deleted' | 'same';

export interface TreeEntry {
  name: string;
  attr: Attr;
  status?: EntryStatus;
}

export interface VersionInfo {
  seq: Seq;
  time_ms: number;
  actor: number;
  kind: OpKind;
  size: number;
  entropy?: number;
  chunks: number;
  new_bytes: number;
  exists: boolean;
}

export interface ChunkInfo {
  offset: number;
  len: number;
  hash: string;
  stored_len: number;
  shared: boolean;
}

export interface TimelineBucket {
  seq_start: Seq;
  seq_end: Seq;
  t_ms: number;
  ops: number;
  writes: number;
  deletes: number;
  bytes: number;
  suspicious: number;
}

export interface DiffSummary {
  added: number;
  deleted: number;
  modified: number;
  renamed: number;
  bytes_delta: number;
}

export interface UndoResult {
  seq: Seq | null;
  undone_ops: number;
  /**
   * 至少有一处效果没能撤销的操作数（M2.3 起，SPEC 4.6）：该 Actor 更早的改动压在别人的版本下面时撤销不了。
   * `undone_ops + skipped_ops` = 该 Actor 在范围内的操作总数；`skipped_ops > 0` 当且仅当 `conflicts` 非空。
   */
  skipped_ops?: number;
  changes: Change[];
  conflicts: { path: string; reason: string }[];
}

export interface RestoreResult {
  seq: Seq | null;
  at_seq: Seq;
  changes: Change[];
  summary: { files: number; dirs: number; deleted: number; bytes: number };
}

export type ActorMap = Record<string, Actor>;

/** 方法名 → [参数, 结果]。`call()` 的类型由此推导。 */
export interface Api {
  // ---- 4.2 只读查询
  info: [{}, Info];
  stats: [{}, Stats];
  resolve: [{ when: When }, { seq: Seq; time_ms: number }];
  stat: [{ path: string; at?: When }, { exists: boolean; seq: Seq; path: string; attr?: Attr; target?: string }];
  tree: [{ path: string; at?: When; compare?: When }, { seq: Seq; path: string; entries: TreeEntry[] }];
  read: [
    { path: string; at?: When; offset?: number; length?: number },
    { seq: Seq; size: number; offset: number; length: number; binary: boolean; text?: string; base64?: string; eof: boolean },
  ];
  versions: [
    { path: string } | { ino: number },
    { ino: number; path: string; versions: VersionInfo[]; kind?: NodeKind; actors?: ActorMap },
  ];
  chunks: [
    { path: string; at?: When },
    { seq: Seq; size: number; regions: number; chunks: ChunkInfo[]; total_chunks?: number; truncated?: boolean },
  ];
  log: [
    { limit?: number; before_seq?: Seq; after_seq?: Seq; path?: string; actor?: number; tree?: boolean; kinds?: OpKind[] },
    { head_seq: Seq; ops: Op[]; actors: ActorMap },
  ];
  events: [
    { since_seq: Seq; limit?: number },
    { head_seq: Seq; ops: Op[]; actors: ActorMap; alerts: Alert[]; frozen: number[] },
  ];
  timeline: [
    /** by 缺省 "time"（按墙上时间等分）；"seq" = 每个桶的操作数相同。空桶的 seq_start = seq_end + 1 */
    { buckets?: number; from_seq?: Seq; to_seq?: Seq; by?: 'time' | 'seq' },
    { from_seq: Seq; to_seq: Seq; from_ms: number; to_ms: number; buckets: TimelineBucket[] },
  ];
  diff: [
    { from: When; to?: When; path?: string; limit?: number },
    { from_seq: Seq; to_seq: Seq; changes: Change[]; summary: DiffSummary; truncated: boolean },
  ];
  actors: [{}, { actors: Actor[]; roots: number[] }];
  tags: [{}, { tags: { name: string; seq: Seq; time_ms: number }[] }];
  'guardian.status': [{}, { mode: GuardMode; config: GuardConfig; alerts: Alert[]; frozen: number[] }];
  /** 纯函数：对一段数据分块，不触碰文件系统。给了 fixed 就按定长切，否则按内容定义分块（参数缺省取当前配置） */
  'cdc.split': [
    { text?: string; base64?: string; fixed?: number; min?: number; avg?: number; max?: number },
    { size: number; chunks: { offset: number; len: number; hash: string }[] },
  ];
  /** 一致性自检；data=true 时逐块校验 CRC 并重算 BLAKE3 */
  fsck: [{ data?: boolean }, { ok: boolean; inodes: number; versions: number; chunks_checked: number; errors: string[] }];

  // ---- 4.3 变更类
  restore: [{ path: string; at: When; dry_run?: boolean; actor?: number }, RestoreResult];
  undo: [{ actor: number; tree?: boolean; since?: When; until?: When; dry_run?: boolean }, UndoResult];
  tag: [{ name: string; actor?: number }, { name: string; seq: Seq; time_ms: number }];
  'guardian.release': [{ alert: number } | { actor: number }, { ok: true }];
  'guardian.rollback': [{ alert: number }, UndoResult];
  'guardian.config': [Partial<GuardConfig> & { mode?: GuardMode }, { mode: GuardMode; config: GuardConfig }];
  gc: [
    { keep_ms?: number; keep_seq?: Seq; dry_run?: boolean },
    {
      pruned_versions: number; pruned_ops: number; freed_bytes: number; segments_rewritten: number; horizon_seq: Seq;
      pruned_inodes?: number; dry_run?: boolean;
    },
  ];
  /** 给操作者起会话名（rewind run --name） */
  'actor.label': [{ actor: number; label: string }, { ok: true }];
  checkpoint: [{}, { ok: true }];
  sync: [{}, { ok: true }];
  /** 仅实时模式（SPEC 6.1）：把所有未提交的写缓冲提交并落盘 */
  'daemon.flush': [{}, { ok: true; head_seq: Seq }];

  // ---- 4.4 演示 / 仿真专用
  /** chunk：覆盖分块参数（SPEC 4.6）。结果里的 actor =“当前用户”的操作者编号（alice 的 shell） */
  'sim.reset': [
    { seed?: 'empty' | 'project'; chunk?: { min: number; avg: number; max: number } },
    { head_seq: Seq; actor?: number },
  ];
  'sim.clock': [{ now_ms?: number; advance_ms?: number }, { now_ms: number }];
  'sim.actor': [
    { comm: string; cmdline?: string; exe?: string; parent?: number; pid?: number; label?: string },
    { id: number; pid: number },
  ];
  'fs.mkdir': [{ path: string; parents?: boolean; actor?: number }, { seq: Seq; attr: Attr }];
  'fs.write': [
    { path: string; text?: string; base64?: string; append?: boolean; offset?: number; truncate?: boolean; actor?: number },
    { seq: Seq; attr: Attr; op: Op },
  ];
  'fs.rm': [{ path: string; recursive?: boolean; actor?: number }, { seq: Seq; removed: number }];
  /** 目标是已存在的目录时移动到它里面（同 mv 命令）；结果的 to = 最终路径 */
  'fs.mv': [{ from: string; to: string; actor?: number }, { seq: Seq; to?: string }];
  'fs.chmod': [{ path: string; mode: number; actor?: number }, { seq: Seq; attr: Attr }];
  'fs.symlink': [{ path: string; target: string; actor?: number }, { seq: Seq; attr: Attr }];
}

export type Method = keyof Api;
export type Params<M extends Method> = Api[M][0];
export type Result<M extends Method> = Api[M][1];

export type ErrCode =
  | 'ENOENT' | 'EEXIST' | 'ENOTDIR' | 'EISDIR' | 'ENOTEMPTY' | 'EINVAL' | 'EROFS'
  | 'EPERM' | 'ENOSPC' | 'EIO' | 'ESTALE' | 'ENAMETOOLONG';

/** 所有驱动抛出的错误都带 `code`（SPEC 4.5 的错误码；网络 / 加载失败用 EIO）。 */
export class RewindError extends Error {
  code: ErrCode | string;
  constructor(code: ErrCode | string, message?: string) {
    super(message || code);
    this.name = 'RewindError';
    this.code = code;
  }
}

export type DriverKind = 'mock' | 'wasm' | 'live';

export interface Driver {
  readonly kind: DriverKind;
  /** 人类可读的来源说明，显示在页面角落 */
  readonly label: string;
  /** 是否支持 `fs.*` / `sim.*`（live 模式下为 false：真实操作来自 FUSE） */
  readonly canSimulate: boolean;
  call<M extends Method>(method: M, params: Params<M>): Promise<Result<M>>;
}

/** 变更类方法：调用成功后前端需要重新同步状态。 */
export const MUTATING: ReadonlySet<string> = new Set([
  'restore', 'undo', 'tag', 'gc', 'actor.label',
  'guardian.release', 'guardian.rollback', 'guardian.config',
  'sim.reset', 'sim.clock', 'sim.actor',
  'fs.mkdir', 'fs.write', 'fs.rm', 'fs.mv', 'fs.chmod', 'fs.symlink',
]);

/**
 * “实测证据”图表区的数据契约（schema 3）。
 *
 * 数据文件：`src/data/results.json`，由 `scripts/convert-results.mjs` 从 `bench/results/summary.json` 转换而来，不要手填。
 * 图表完全由数据驱动：增删语料 / 写法 / 负载只需要重新转换，不需要改组件。
 *
 * 一组数据有三种状态
 *   · 有数据：画图。
 *   · 在等数据（键名列在顶层的 `pending` 里）：评测汇总里对应的节还没有定稿，页面显示“等待数据 · TODO(bench)”，不放任何数字。
 *   · 没有数据也不在 `pending` 里：显示“这组数据没有测”。
 *
 * 填写规则
 *   · 顶层 `placeholder: true` 表示“全是示例数据”（只在预览版式时出现）：页面会出现醒目的 `示例数据 · TODO(bench)` 标记，
 *     结论句里的数字位置显示为 TODO(bench)。某一组里写 `"placeholder": false / true` 会覆盖顶层的值。
 *   · 顶层 `provisional`（一段说明）表示“这些是真实的测量，但还会被整体替换”（比如内核升了版本、评测正在重跑）：
 *     数字照常显示，页面顶部和每张图上都带“临时数据 · TODO(bench)”标记，并原样写出这段说明。
 *   · 没测的值写 null；页面遇到 null 就不画那个标记，表格里显示 “—”。
 *   · 单位写在字段名里（`*_ms`、`*_bytes`、`*_secs`）；不要把单位拼进数字。
 *   · 比率（去重率、压缩率）一律由页面从字节数算，转换脚本不做推算。
 */
import raw from './results.json';

/** 参与对比的文件系统。`id` 在各组的 `values` 里作为键。 */
export interface BenchSystem {
  /** 约定：`native`（原生文件系统，基线）、`passthrough`（纯 FUSE 透传）、`rewindfs`（本作品） */
  id: string;
  /** 图例里的全称，如 “原生文件系统” */
  label: string;
  /** 柱子下方的短名，如 “原生”；缺省用 label */
  short?: string;
  /** 补充说明，如 “ext4” */
  detail?: string;
}

/** 一行对比：同一个负载在各文件系统上的测量值。吞吐与真实负载两组共用。 */
export interface ComparisonRow {
  id: string;
  /** 负载名，如 “顺序读”“cargo build” */
  label: string;
  /** 补充说明，如 “1 MiB 块，单线程” */
  detail?: string;
  /** 单位，如 "MiB/s"、"ops/s"、"s" —— 每一行可以不同（各画各的刻度，绝不共用一条轴） */
  unit: string;
  /** 系统 id → 数值；没测写 null */
  values: Record<string, number | null>;
}

export interface GroupMeta {
  /** 一句话写清怎么测的（工具、参数、数据规模），显示在图下方 */
  note?: string;
  /** 自己写的结论句；不写则由数据自动生成 */
  headline?: string;
  /** 覆盖顶层 placeholder */
  placeholder?: boolean;
}

/** 一个统计量：中位数与最小、最大值。 */
export interface Stat3 {
  median: number | null;
  min: number | null;
  max: number | null;
}

// ------------------------------------------------------------------ 正确性与崩溃一致性
/** 账本里的一个计数：如 “历史视图抽查 6,300 次”“通过 21 / 21 次”。 */
export interface CheckCount {
  label: string;
  value: number | null;
  /** 总数：给了就写成 “value / of” */
  of?: number | null;
  /** 量词，如 “次”“个”“轮”“处” */
  unit?: string;
}
/** 一项测试：做了多大规模、核对了什么、发现了多少处不一致。 */
export interface CheckRow {
  id: string;
  /** 测试名，如 “差分测试” */
  label: string;
  /** 怎么测的（一两句话） */
  detail?: string;
  /** 规模：这一行最主要的那个数，如 42,000 步 */
  scale: { value: number | null; unit: string };
  /** 做了哪些核对 */
  counts: CheckCount[];
  /** 各类不一致各有多少（应当全为 0）；页面把它们加起来作为这一行的结论 */
  failures: CheckCount[];
}
export interface ChecksGroup extends GroupMeta {
  rows: CheckRow[];
}

// ------------------------------------------------------------------ 修复前后对照
/** 一项对照的一边（修复之前 / 当前版本）。 */
export interface FixSide {
  /** 这次测量所用的内核版本，如 “M2.1”；早期存档没有记下的为 null */
  version: string | null;
  /** 最要紧的那个数（越小越好的计数），如 491；性能类的条目没有 */
  value: number | null;
  /** 这个数数的是什么，如 “次读到恢复之前的内容” */
  unit: string;
  /** 补充，如 “10000 次读，10 轮里 9 轮出现” */
  detail?: string;
}
/** 同一个复现脚本 / 同一项测试，分别跑在修复之前的版本与当前版本上。 */
export interface FixItem {
  id: string;
  /** 缺陷编号或类别，如 “#1”“Guardian” */
  tag: string;
  /** 修复它的版本 */
  fixed_in: string;
  /** 测的是什么 */
  what: string;
  before: FixSide;
  after: FixSide;
  /** 性能类的修复：同一批指标的中位数（越高越好） */
  metrics?: { what: string; unit: string; before: number | null; after: number | null }[];
}
export interface FixesGroup extends GroupMeta {
  items: FixItem[];
}

// ------------------------------------------------------------------ 时间旅行
/** 一个规模点：挂载点里有 `files` 个文件时，各种“回到过去”的操作要多久（毫秒，中位数）。 */
export interface TimeTravelRow {
  /** 文件数 N */
  files: number;
  /** 打一个标签 */
  tag_ms: number | null;
  /** rm -rf 整棵树之后恢复回标签那一刻 */
  restore_ms: number | null;
  /** 恢复过程新写入的数据块字节数（恢复只引用已有的块，应为 0） */
  restore_new_data_bytes: number | null;
  /** 恢复速度（文件 / 秒） */
  restore_files_per_sec: number | null;
  /** 撤销一个进程的全部改动 */
  undo_ms: number | null;
  /** 那个进程改了多少个文件 */
  undo_files: number | null;
  /** 列出两个时刻之间的差异 */
  diff_ms: number | null;
  /** 差异有多少处 */
  diff_changes: number | null;
  /** 恢复单个文件 */
  restore_one_ms: number | null;
}
export interface TimeTravelGroup extends GroupMeta {
  rows: TimeTravelRow[];
}

// ------------------------------------------------------------------ 资源开销
export interface ResourceRow {
  files: number;
  /** 建好这些文件之后的版本数 */
  versions_after_build: number | null;
  /** 建好之后守护进程的常驻内存（MiB） */
  rss_mb_after_build: number | null;
  /** 建好之后事务日志的大小（字节） */
  journal_bytes_after_build: number | null;
  /** 几轮“删光—恢复—改写—撤销”之后的常驻内存（MiB） */
  rss_mb_after_rounds: number | null;
  /** 那时的版本数 */
  versions_after_rounds: number | null;
  /** 正常卸载之后重新挂载（秒） */
  mount_clean_secs: number | null;
  /** kill -9 之后重新挂载（秒） */
  mount_kill9_secs: number | null;
  /** 遍历当前目录树（秒；第二遍，内核缓存已热） */
  walk_live_warm_secs: number | null;
  /** 遍历历史视图（秒；第二遍，内核缓存已热） */
  walk_history_warm_secs: number | null;
}
export interface ResourcesGroup extends GroupMeta {
  rows: ResourceRow[];
  /** 评测汇总里给出的估算：每多一个文件多占多少字节内存（含块缓存里的内容，是上界） */
  rss_bytes_per_file: number | null;
}

// ------------------------------------------------------------------ 空间
/** 一种分块 / 去重方式。 */
export interface SpaceMethod {
  /** 如 `wholefile`、`fixed4k`、`fastcdc` */
  id: string;
  label: string;
  /** RewindFS 实际使用的那一种：图上用品牌色突出 */
  focus?: boolean;
  /** 只进表格、不画进图里（如不分区的 FastCDC：它是参照，不是备选方案） */
  table_only?: boolean;
}
/** 某种方式在某份语料上的结果。 */
export interface SpaceCell {
  /** 去重后的字节数 */
  unique_bytes: number | null;
  /** 再经 LZ4 压缩、加上每块的记录头之后实际落盘的字节数 */
  stored_bytes: number | null;
}
export interface SpaceRow {
  id: string;
  /** 语料，如 “Linux 源码树” */
  label: string;
  /** 语料的形态：`tree`（一棵目录树，文件多、每个都不大）或 `bigfile`（单个大文件）。图上按它分栏 */
  kind?: string;
  detail?: string;
  /** 一共存了几个版本 */
  versions: number | null;
  /** 逻辑大小：所有版本的字节数之和（每个版本整份保存要占的空间） */
  logical_bytes: number | null;
  /** 方式 id → 结果 */
  methods: Record<string, SpaceCell>;
}
export interface SpaceGroup extends GroupMeta {
  methods: SpaceMethod[];
  rows: SpaceRow[];
}

/** 挂载之后的实测：一个版本接一个版本写进去，每写完一个版本读一次统计。 */
export interface GrowthPoint {
  /** 这个版本的名字，如 “6.6.3” */
  version: string;
  /** 到这一版为止写入的逻辑字节数 */
  logical_bytes: number | null;
  /** 去重之后 */
  unique_bytes: number | null;
  /** 再经压缩之后（只算数据块） */
  stored_bytes: number | null;
  /** 数据目录实际占用（数据块 + 事务日志 + 索引） */
  store_bytes: number | null;
}
export interface GrowthRow {
  id: string;
  label: string;
  detail?: string;
  /** 画进图里（其余的只进表格） */
  chart?: boolean;
  points: GrowthPoint[];
  /** 写完最后一版时累计的版本数（每次保存都是一个版本） */
  versions_total: number | null;
  /** 当前目录树里的文件数 */
  files_live: number | null;
  /** 去重后的字节数 ÷ 离线分析算出的值（交叉验证，应为 1） */
  live_over_offline: number | null;
}
export interface GrowthGroup extends GroupMeta {
  rows: GrowthRow[];
}

// ------------------------------------------------------------------ Guardian
/** 一种批量改写的写法，以及 Guardian 对它的反应。 */
export interface GuardianForm {
  id: string;
  /** 短名，如 “原地整体覆写” */
  label: string;
  /** 这种写法具体做了什么 */
  detail?: string;
  /** 试验次数 */
  trials: number | null;
  /** 其中被拦住的次数 */
  detected: number | null;
  /** 测试目录里一共有多少个文件 */
  files_available: number | null;
  /** 第一次写入被拒绝之前已经被改写的文件数；一次都没拦住的写法为 null */
  files_before_denial: Stat3 | null;
  /** 试验结束时一共被改写的文件数 */
  files_overwritten: Stat3 | null;
  /** 从第一次改写到第一次被拒绝的时间（毫秒） */
  ms_to_denial: Stat3 | null;
  /**
   * 告警落在哪一层、各有几次试验：`job`（这条命令）、`enclosing-job`（启动它们的脚本 / shell）、`login-session`（登录会话）。
   * 通常只有一项；各次试验落在不同的层时有多项（按次数从多到少）。没有告警时为空。
   */
  alert_scopes: { scope: string; trials: number | null }[];
  /** 一次试验里最多出现几条告警（不止一条时要逐条回滚） */
  alerts_max: number | null;
  /** 用什么办法恢复：`guardian.rollback`（告警后回滚）或 `restore`（没有告警，事后恢复） */
  recovery: string[];
  /** 恢复之后仍与参考副本不一致的文件数（应为 0） */
  files_lost: number | null;
}
/** 一种正常的负载，以及它有没有被误判。 */
export interface GuardianBenign {
  id: string;
  /** 负载名，如 “untar” */
  label: string;
  detail?: string;
  /** 期间的变更操作数 */
  ops: number | null;
  /** 是否出现了“批量高熵改写”告警（误报） */
  false_alarm: boolean | null;
  /** 只提示、不冻结的“批量删除”提示数 */
  mass_delete_hints: number | null;
  /** 误报时：在第几个文件处被冻结 */
  alert_files: number | null;
  /** 误报时：Guardian 给出的理由 */
  alert_reasons: string[];
}
/** 专项检查：一次事故触发了不止一条告警时，把每条告警各回滚一次。 */
export interface GuardianMultiAlert {
  trials: number | null;
  /** 每次试验出现了几条告警 */
  alerts: Stat3 | null;
  /** 回滚之前与参考副本不一致的文件数 */
  differing_before: Stat3 | null;
  /** 每次试验：每回滚一条告警之后还不一致的文件数（最后一个应为 0） */
  after_each_rollback: (number | null)[][];
  /** 全部回滚之后仍不一致的文件数，各次试验里的最大值（应为 0） */
  files_lost_max: number | null;
}
/** 专项检查：两个字节特征的文件头（已知的盲区）在真实挂载上撞上了几次。 */
export interface GuardianWeakSignature {
  /** 被随机内容整体改写的文件数 */
  files: number | null;
  /** 其中没有被标记为可疑的改写 */
  unflagged: number | null;
  /** 按“开头两个字节像 zlib 头 / MP3 帧同步”预测的个数 */
  predicted: number | null;
  /** 实际没被标记的与预测的是不是同一批文件 */
  same_set: boolean;
  /** 各类文件头各几次，如 zlib-header: 8 */
  kinds: { kind: string; count: number | null }[];
}
/** Guardian 开与关：同一项负载的吞吐之比（开 ÷ 关）。页面只用比值，不用绝对吞吐。 */
export interface GuardianCost {
  id: string;
  label: string;
  on_over_off: number | null;
}
export interface GuardianGroup extends GroupMeta {
  forms: GuardianForm[];
  benign: GuardianBenign[];
  /** 全部良性负载的变更操作数之和 */
  benign_ops_total: number | null;
  /** Guardian 开与关的吞吐之比（各项负载一行） */
  cost: GuardianCost[];
  /** 上面每一项交替测量了几次 */
  cost_reps: number | null;
  /** 多条告警逐条回滚的专项检查（没做则为 null） */
  multi_alert: GuardianMultiAlert | null;
  /** 两字节文件头盲区的专项检查（没做则为 null） */
  weak_signature: GuardianWeakSignature | null;
}

// ------------------------------------------------------------------ 性能
/** 一组存储后端相同的被测对象（内存组 / 磁盘组）：同一批操作在原生、纯 FUSE 透传、RewindFS 上的吞吐。 */
export interface PerfBackend {
  /** 如 `tmpfs`、`nvme` */
  id: string;
  /** 如 “内存组” */
  label: string;
  /** 这一组的存储是什么、量到的是什么 */
  detail?: string;
  /** 每项操作一行；数值是吞吐，越高越好 */
  rows: ComparisonRow[];
}
/** 开销分解：相对原生慢多少倍，其中多少是 FUSE 机制本身。 */
export interface ThroughputGroup extends GroupMeta {
  backends: PerfBackend[];
}

/** 写入流水线的一行：一个阶段（或几个阶段合起来的一条路径）在几种数据上的吞吐。 */
export interface MicroRow {
  id: string;
  label: string;
  detail?: string;
  /** 流水线里单独的一个阶段（否则是合起来的路径） */
  stage?: boolean;
  unit: string;
  /** 数据种类 id → 吞吐的中位数 */
  values: Record<string, number | null>;
}
export interface MicroGroup extends GroupMeta {
  /** 数据种类，如 text / random */
  patterns: { id: string; label: string }[];
  rows: MicroRow[];
  /** 两种数据各能被 LZ4 压到多少（倍数）；没量到的不列 */
  lz4_ratio: { id: string; label: string; ratio: number }[];
}

/** 线程数 × 调度提示的对照实验里，某个线程数下的一个测量值。 */
export interface ThreadsPoint {
  /** FUSE 事件循环的线程数 */
  workers: number;
  value: number | null;
}
export interface ThreadsPanel {
  id: string;
  /** 量的是什么，如 “单路顺序读” */
  label: string;
  /** 如 "MHz"、"MiB/s"、"IOPS" */
  unit: string;
  /** 调度提示开（守护进程对自己的线程设置 uclamp.min） */
  on: ThreadsPoint[];
  /** 调度提示关 */
  off: ThreadsPoint[];
  /** 对照：提示关、线程数不变，只把守护进程绑在少数几个核上 */
  control: { workers: number | null; cpus: number | null; value: number | null } | null;
}
export interface ThreadsGroup extends GroupMeta {
  panels: ThreadsPanel[];
  /** 默认的线程数 */
  workers_default: number | null;
  /** 机器的调频策略，如 ["schedutil"] */
  governors: string[];
  /** 默认线程数下，提示关 → 开：核心频率（MHz）与单路顺序读的吞吐 */
  hint: { freq_mhz: { off: number | null; on: number | null }; seqread: { off: number | null; on: number | null; unit: string } } | null;
}
/**
 * 真实负载那一轮里守护进程的常驻内存。每类对象只有一个守护进程，按顺序跑完全部负载，每次负载结束时读一次。
 * RewindFS 的历史一直留着，所以它的数一路增长——这是一个不利的数字，页面照样写出来。
 */
export interface DaemonMemory {
  /** 每类对象一共跑了多少次负载（负载的种类 × 每种的遍数） */
  runs: number | null;
  /** RewindFS：按执行顺序，第一次与最后一次负载结束时的常驻内存（MiB） */
  rewindfs: { first_mb: number; last_mb: number };
  /** 透传对照组：全程的最小与最大（MiB） */
  passthrough: { min_mb: number; max_mb: number } | null;
  /** 这些负载本身累计留下的历史（每次负载前后清理目录的删除不算在内） */
  operations: number | null;
  versions: number | null;
  /** 上面的数里包含块缓存；它的默认上限（MiB） */
  cache_limit_mb: number | null;
}
/** 真实负载耗时：数值越低越好（unit 通常为 "s"）。 */
export interface WorkloadGroup extends GroupMeta {
  rows: ComparisonRow[];
  /** 每个负载的检查项全部通过，而且三类对象上的结果完全一致（页面据此写“同时是兼容性测试”那一句） */
  consistent: boolean;
  /** 这一轮里守护进程的常驻内存；评测汇总里没有这一项时为 null */
  daemon_memory: DaemonMemory | null;
}

/** 测试环境：每一项都是给人看的一小段文字，缺了就不显示。 */
export interface BenchEnvironment {
  cpu?: string;
  memory?: string;
  disk?: string;
  os?: string;
  kernel?: string;
  /** 被测的 RewindFS 版本 / commit（评测记录里的原样，提交号是仓库改写历史之前的） */
  rewindfs?: string;
  /** 那个提交在公开仓库里对应的标签，如 “m2.5”（见 docs/CHANGELOG.md 的“提交号对照”）；页面写在版本后面 */
  rewindfs_tag?: string;
  /** 原生文件系统是什么，如 “ext4” */
  native_fs?: string;
  /** 其它需要交代的条件（显示在“测试条件与原始数据”里） */
  notes?: string;
}

/** 各组在 results.json 里的键名。 */
export type GroupKey = 'checks' | 'fixes' | 'timetravel' | 'resources' | 'space' | 'growth' | 'guardian' | 'throughput' | 'micro' | 'workloads' | 'threads';

export interface Results {
  schema: 3;
  placeholder: boolean;
  /** 这些数字是真实的测量，但还会被整体替换：为什么（原样显示在页面上） */
  provisional?: string;
  /** ISO 8601 时间 */
  generated_at: string;
  /** 数据来源 */
  source: string;
  /** 还在等数据的组 */
  pending: GroupKey[];
  environment: BenchEnvironment;
  systems: BenchSystem[];
  checks: ChecksGroup | null;
  fixes: FixesGroup | null;
  timetravel: TimeTravelGroup | null;
  resources: ResourcesGroup | null;
  space: SpaceGroup | null;
  growth: GrowthGroup | null;
  guardian: GuardianGroup | null;
  throughput: ThroughputGroup | null;
  micro: MicroGroup | null;
  workloads: WorkloadGroup | null;
  threads: ThreadsGroup | null;
}

export const SYS_NATIVE = 'native';
export const SYS_PASSTHROUGH = 'passthrough';
export const SYS_REWIND = 'rewindfs';

const DEFAULT_SYSTEMS: BenchSystem[] = [
  { id: SYS_NATIVE, label: '原生文件系统', short: '原生' },
  { id: SYS_PASSTHROUGH, label: 'FUSE 透传', short: '透传' },
  { id: SYS_REWIND, label: 'RewindFS', short: 'RewindFS' },
];

const GROUP_KEYS: GroupKey[] = ['checks', 'fixes', 'timetravel', 'resources', 'space', 'growth', 'guardian', 'throughput', 'micro', 'workloads', 'threads'];

// ------------------------------------------------------------------ 读取与校验
type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v : undefined);
/** 有限数字，否则 null —— 图表遇到 null 就不画那个标记，表格里显示 “—”。 */
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const list = (v: unknown): Obj[] => (Array.isArray(v) ? v.filter(isObj) : []);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim() !== '') : []);
const meta = (o: Obj): GroupMeta => ({
  note: str(o.note),
  headline: str(o.headline),
  placeholder: typeof o.placeholder === 'boolean' ? o.placeholder : undefined,
});
const stat3 = (v: unknown): Stat3 | null => {
  if (!isObj(v)) return null;
  const s = { median: num(v.median), min: num(v.min), max: num(v.max) };
  return s.median == null && s.min == null && s.max == null ? null : s;
};
const counts = (v: unknown): CheckCount[] =>
  list(v).flatMap((c): CheckCount[] => {
    const label = str(c.label);
    return label ? [{ label, value: num(c.value), of: num(c.of), unit: str(c.unit) }] : [];
  });

function comparisonRows(v: unknown): ComparisonRow[] {
  return list(v).flatMap((r, i) => {
    const label = str(r.label);
    if (!label || !isObj(r.values)) return [];
    const values: Record<string, number | null> = {};
    for (const [k, x] of Object.entries(r.values)) values[k] = num(x);
    return [{ id: str(r.id) ?? `row-${i}`, label, detail: str(r.detail), unit: str(r.unit) ?? '', values }];
  });
}

/** 把任意 JSON 规整成 Results：字段缺了、类型不对都不会让页面崩，只会让对应的图显示“没有测”。 */
function daemonMemory(v: unknown): DaemonMemory | null {
  if (!isObj(v) || !isObj(v.rewindfs)) return null;
  const first = num(v.rewindfs.first_mb);
  const last = num(v.rewindfs.last_mb);
  if (first == null || last == null) return null;
  const p = isObj(v.passthrough) ? v.passthrough : null;
  const pMin = p ? num(p.min_mb) : null;
  const pMax = p ? num(p.max_mb) : null;
  return {
    runs: num(v.runs),
    rewindfs: { first_mb: first, last_mb: last },
    passthrough: pMin != null && pMax != null ? { min_mb: pMin, max_mb: pMax } : null,
    operations: num(v.operations),
    versions: num(v.versions),
    cache_limit_mb: num(v.cache_limit_mb),
  };
}

export function normalizeResults(input: unknown): Results {
  const o = isObj(input) ? input : {};
  const systems = list(o.systems).flatMap((s) => {
    const id = str(s.id);
    return id ? [{ id, label: str(s.label) ?? id, short: str(s.short), detail: str(s.detail) }] : [];
  });
  const group = <T>(key: GroupKey, build: (g: Obj) => T | null): T | null => (isObj(o[key]) ? build(o[key] as Obj) : null);
  const env = isObj(o.environment) ? o.environment : {};
  const res: Results = {
    schema: 3,
    // 缺省按“占位”处理：宁可多标一次示例数据，也不能把没确认的数字当真
    placeholder: o.placeholder !== false,
    provisional: str(o.provisional),
    generated_at: str(o.generated_at) ?? '',
    source: str(o.source) ?? 'bench/results/summary.json',
    pending: [],
    environment: {
      cpu: str(env.cpu),
      memory: str(env.memory),
      disk: str(env.disk),
      os: str(env.os),
      kernel: str(env.kernel),
      rewindfs: str(env.rewindfs),
      rewindfs_tag: str(env.rewindfs_tag),
      native_fs: str(env.native_fs),
      notes: str(env.notes),
    },
    systems: systems.length ? systems : DEFAULT_SYSTEMS,

    checks: group('checks', (g) => {
      const rows = list(g.rows).flatMap((r, i): CheckRow[] => {
        const label = str(r.label);
        if (!label) return [];
        const scale = isObj(r.scale) ? r.scale : {};
        return [
          {
            id: str(r.id) ?? `check-${i}`,
            label,
            detail: str(r.detail),
            scale: { value: num(scale.value), unit: str(scale.unit) ?? '' },
            counts: counts(r.counts),
            failures: counts(r.failures),
          },
        ];
      });
      return rows.length ? { ...meta(g), rows } : null;
    }),

    fixes: group('fixes', (g) => {
      const side = (v: unknown): FixSide => {
        const o2 = isObj(v) ? v : {};
        return { version: str(o2.version) ?? null, value: num(o2.value), unit: str(o2.unit) ?? '', detail: str(o2.detail) };
      };
      const items = list(g.items).flatMap((r, i): FixItem[] => {
        const what = str(r.what);
        if (!what) return [];
        const metrics = list(r.metrics).flatMap((x) => {
          const w = str(x.what);
          return w ? [{ what: w, unit: str(x.unit) ?? '', before: num(x.before), after: num(x.after) }] : [];
        });
        return [{ id: str(r.id) ?? `fix-${i}`, tag: str(r.tag) ?? '', fixed_in: str(r.fixed_in) ?? '', what, before: side(r.before), after: side(r.after), ...(metrics.length ? { metrics } : {}) }];
      });
      return items.length ? { ...meta(g), items } : null;
    }),

    timetravel: group('timetravel', (g) => {
      const rows = list(g.rows)
        .flatMap((r): TimeTravelRow[] => {
          const files = num(r.files);
          if (files == null || !(files > 0)) return [];
          return [
            {
              files,
              tag_ms: num(r.tag_ms),
              restore_ms: num(r.restore_ms),
              restore_new_data_bytes: num(r.restore_new_data_bytes),
              restore_files_per_sec: num(r.restore_files_per_sec),
              undo_ms: num(r.undo_ms),
              undo_files: num(r.undo_files),
              diff_ms: num(r.diff_ms),
              diff_changes: num(r.diff_changes),
              restore_one_ms: num(r.restore_one_ms),
            },
          ];
        })
        .sort((a, b) => a.files - b.files);
      return rows.length ? { ...meta(g), rows } : null;
    }),

    resources: group('resources', (g) => {
      const rows = list(g.rows)
        .flatMap((r): ResourceRow[] => {
          const files = num(r.files);
          if (files == null || !(files > 0)) return [];
          return [
            {
              files,
              versions_after_build: num(r.versions_after_build),
              rss_mb_after_build: num(r.rss_mb_after_build),
              journal_bytes_after_build: num(r.journal_bytes_after_build),
              rss_mb_after_rounds: num(r.rss_mb_after_rounds),
              versions_after_rounds: num(r.versions_after_rounds),
              mount_clean_secs: num(r.mount_clean_secs),
              mount_kill9_secs: num(r.mount_kill9_secs),
              walk_live_warm_secs: num(r.walk_live_warm_secs),
              walk_history_warm_secs: num(r.walk_history_warm_secs),
            },
          ];
        })
        .sort((a, b) => a.files - b.files);
      return rows.length ? { ...meta(g), rows, rss_bytes_per_file: num(g.rss_bytes_per_file) } : null;
    }),

    space: group('space', (g) => {
      const methods = list(g.methods).flatMap((m): SpaceMethod[] => {
        const id = str(m.id);
        return id ? [{ id, label: str(m.label) ?? id, focus: m.focus === true, table_only: m.table_only === true }] : [];
      });
      const rows = list(g.rows).flatMap((r, i): SpaceRow[] => {
        const label = str(r.label);
        if (!label || !isObj(r.methods)) return [];
        const cells: Record<string, SpaceCell> = {};
        for (const [k, c] of Object.entries(r.methods)) if (isObj(c)) cells[k] = { unique_bytes: num(c.unique_bytes), stored_bytes: num(c.stored_bytes) };
        return [{ id: str(r.id) ?? `corpus-${i}`, label, kind: str(r.kind), detail: str(r.detail), versions: num(r.versions), logical_bytes: num(r.logical_bytes), methods: cells }];
      });
      return rows.length && methods.length ? { ...meta(g), methods, rows } : null;
    }),

    growth: group('growth', (g) => {
      const rows = list(g.rows).flatMap((r, i): GrowthRow[] => {
        const label = str(r.label);
        const points = list(r.points).flatMap((p): GrowthPoint[] => {
          const version = str(p.version);
          return version
            ? [{ version, logical_bytes: num(p.logical_bytes), unique_bytes: num(p.unique_bytes), stored_bytes: num(p.stored_bytes), store_bytes: num(p.store_bytes) }]
            : [];
        });
        if (!label || !points.length) return [];
        return [
          {
            id: str(r.id) ?? `growth-${i}`,
            label,
            detail: str(r.detail),
            chart: r.chart === true,
            points,
            versions_total: num(r.versions_total),
            files_live: num(r.files_live),
            live_over_offline: num(r.live_over_offline),
          },
        ];
      });
      return rows.length ? { ...meta(g), rows } : null;
    }),

    guardian: group('guardian', (g) => {
      const forms = list(g.forms).flatMap((r, i): GuardianForm[] => {
        const label = str(r.label);
        if (!label) return [];
        return [
          {
            id: str(r.id) ?? `form-${i}`,
            label,
            detail: str(r.detail),
            trials: num(r.trials),
            detected: num(r.detected),
            files_available: num(r.files_available),
            files_before_denial: stat3(r.files_before_denial),
            files_overwritten: stat3(r.files_overwritten),
            ms_to_denial: stat3(r.ms_to_denial),
            alert_scopes: list(r.alert_scopes).flatMap((x) => {
              const scope = str(x.scope);
              return scope ? [{ scope, trials: num(x.trials) }] : [];
            }),
            alerts_max: num(r.alerts_max),
            recovery: strings(r.recovery),
            files_lost: num(r.files_lost),
          },
        ];
      });
      const benign = list(g.benign).flatMap((r, i): GuardianBenign[] => {
        const label = str(r.label);
        if (!label) return [];
        return [
          {
            id: str(r.id) ?? `benign-${i}`,
            label,
            detail: str(r.detail),
            ops: num(r.ops),
            false_alarm: typeof r.false_alarm === 'boolean' ? r.false_alarm : null,
            mass_delete_hints: num(r.mass_delete_hints),
            alert_files: num(r.alert_files),
            alert_reasons: strings(r.alert_reasons),
          },
        ];
      });
      const cost = list(g.cost).flatMap((c): GuardianCost[] => {
        const id = str(c.id);
        return id ? [{ id, label: str(c.label) ?? id, on_over_off: num(c.on_over_off) }] : [];
      });
      const ma = isObj(g.multi_alert) ? g.multi_alert : null;
      const multi_alert: GuardianMultiAlert | null = ma
        ? {
            trials: num(ma.trials),
            alerts: stat3(ma.alerts),
            differing_before: stat3(ma.differing_before),
            after_each_rollback: Array.isArray(ma.after_each_rollback) ? ma.after_each_rollback.filter(Array.isArray).map((seq) => (seq as unknown[]).map(num)) : [],
            files_lost_max: num(ma.files_lost_max),
          }
        : null;
      const ws = isObj(g.weak_signature) ? g.weak_signature : null;
      const weak_signature: GuardianWeakSignature | null = ws
        ? {
            files: num(ws.files),
            unflagged: num(ws.unflagged),
            predicted: num(ws.predicted),
            same_set: ws.same_set === true,
            kinds: list(ws.kinds).flatMap((x) => {
              const kind = str(x.kind);
              return kind ? [{ kind, count: num(x.count) }] : [];
            }),
          }
        : null;
      return forms.length || benign.length
        ? { ...meta(g), forms, benign, benign_ops_total: num(g.benign_ops_total), cost, cost_reps: num(g.cost_reps), multi_alert, weak_signature }
        : null;
    }),

    throughput: group('throughput', (g) => {
      const backends = list(g.backends).flatMap((b, i): PerfBackend[] => {
        const rows = comparisonRows(b.rows);
        const id = str(b.id) ?? `backend-${i}`;
        return rows.length ? [{ id, label: str(b.label) ?? id, detail: str(b.detail), rows }] : [];
      });
      return backends.length ? { ...meta(g), backends } : null;
    }),
    micro: group('micro', (g) => {
      const patterns = list(g.patterns).flatMap((x) => {
        const id = str(x.id);
        return id ? [{ id, label: str(x.label) ?? id }] : [];
      });
      const rows = list(g.rows).flatMap((r, i): MicroRow[] => {
        const label = str(r.label);
        if (!label || !isObj(r.values)) return [];
        const values: Record<string, number | null> = {};
        for (const [k, x] of Object.entries(r.values)) values[k] = num(x);
        return [{ id: str(r.id) ?? `micro-${i}`, label, detail: str(r.detail), stage: r.stage === true, unit: str(r.unit) ?? '', values }];
      });
      const lz4_ratio = list(g.lz4_ratio).flatMap((q) => {
        const id = str(q.id);
        const ratio = num(q.ratio);
        return id && ratio != null ? [{ id, label: str(q.label) ?? id, ratio }] : [];
      });
      return rows.length && patterns.length ? { ...meta(g), patterns, rows, lz4_ratio } : null;
    }),
    workloads: group('workloads', (g) => {
      const rows = comparisonRows(g.rows);
      return rows.length ? { ...meta(g), rows, consistent: g.consistent === true, daemon_memory: daemonMemory(g.daemon_memory) } : null;
    }),
    threads: group('threads', (g) => {
      const points = (v: unknown): ThreadsPoint[] =>
        list(v)
          .flatMap((q): ThreadsPoint[] => {
            const workers = num(q.workers);
            return workers != null && workers > 0 ? [{ workers, value: num(q.value) }] : [];
          })
          .sort((a, b) => a.workers - b.workers);
      const panels = list(g.panels).flatMap((q, i): ThreadsPanel[] => {
        const label = str(q.label);
        const on = points(q.on);
        const off = points(q.off);
        if (!label || (!on.some((x) => x.value != null) && !off.some((x) => x.value != null))) return [];
        const c = isObj(q.control) ? q.control : null;
        return [{ id: str(q.id) ?? `panel-${i}`, label, unit: str(q.unit) ?? '', on, off, control: c ? { workers: num(c.workers), cpus: num(c.cpus), value: num(c.value) } : null }];
      });
      const h = isObj(g.hint) ? g.hint : null;
      const pair = (v: unknown) => (isObj(v) ? { off: num(v.off), on: num(v.on) } : { off: null, on: null });
      return panels.length
        ? {
            ...meta(g),
            panels,
            workers_default: num(g.workers_default),
            governors: strings(g.governors),
            hint: h ? { freq_mhz: pair(h.freq_mhz), seqread: { ...pair(h.seqread), unit: (isObj(h.seqread) ? str(h.seqread.unit) : undefined) ?? '' } } : null,
          }
        : null;
    }),
  };
  // 有数据的组不算“在等”：两边都写了时以数据为准
  res.pending = strings(o.pending).filter((k): k is GroupKey => (GROUP_KEYS as string[]).includes(k) && res[k as GroupKey] == null);
  return res;
}

export const results: Results = normalizeResults(raw);

/** 某一组是否仍是示例数据（组内的 placeholder 覆盖顶层）。 */
export function isPlaceholder(r: Results, group: GroupMeta | null): boolean {
  return group?.placeholder ?? r.placeholder;
}

// ------------------------------------------------------------------ 派生量
const div = (a: number | null | undefined, b: number | null | undefined): number | null =>
  a != null && b != null && b > 0 && a >= 0 ? a / b : null;

export interface SpaceRatios {
  /** 去重率 = 逻辑 ÷ 去重后 */
  dedup: number | null;
  /** 压缩率 = 去重后 ÷ 落盘 */
  compression: number | null;
  /** 合计 = 逻辑 ÷ 落盘 */
  overall: number | null;
}

/** 某种方式在某份语料上的三个倍数（定义同评测汇总的 space._doc.ratios）。 */
export function spaceRatios(row: SpaceRow, method: string): SpaceRatios {
  const c = row.methods[method];
  return {
    dedup: div(row.logical_bytes, c?.unique_bytes),
    compression: div(c?.unique_bytes, c?.stored_bytes),
    overall: div(row.logical_bytes, c?.stored_bytes),
  };
}

/** 账本一行里各类不一致的总数；一项计数都没有时为 null（不能把“没数据”当成 0）。 */
export function failureTotal(row: CheckRow): number | null {
  const vs = row.failures.map((f) => f.value).filter((v): v is number => v != null);
  return vs.length ? vs.reduce((n, v) => n + v, 0) : null;
}

/** a 相对 b 的比值（两者都有且 b > 0 时）。 */
export function relative(row: ComparisonRow, a: string, b: string): number | null {
  return div(row.values[a], row.values[b]);
}

export interface Overhead {
  /** 纯 FUSE 透传比原生慢多少倍（原生的吞吐 ÷ 透传的吞吐） */
  fuse: number | null;
  /** RewindFS 比原生慢多少倍 */
  total: number | null;
  /** RewindFS 比透传慢多少倍（小于 1 = 比透传还快） */
  own: number | null;
  /**
   * 每次操作多花的时间里，FUSE 机制本身占多少（0…1）。
   * 耗时 ∝ 1 ÷ 吞吐：FUSE 多花 1/透传 − 1/原生，RewindFS 自己再多花 1/RewindFS − 1/透传。
   * RewindFS 不比透传慢时记为 1（多花的全在 FUSE 上）；RewindFS 不比原生慢时为 null（没有“多花的时间”）。
   */
  fuseShare: number | null;
}

/** 一行三方对比（吞吐，越高越好）→ 开销分解。 */
export function overhead(row: ComparisonRow): Overhead {
  const n = row.values[SYS_NATIVE];
  const p = row.values[SYS_PASSTHROUGH];
  const r = row.values[SYS_REWIND];
  let fuseShare: number | null = null;
  if (n != null && p != null && r != null && n > 0 && p > 0 && r > 0) {
    const extra = 1 / r - 1 / n;
    if (extra > 0) fuseShare = Math.max(0, Math.min(1, (1 / p - 1 / n) / extra));
  }
  return { fuse: div(n, p), total: div(n, r), own: div(p, r), fuseShare };
}

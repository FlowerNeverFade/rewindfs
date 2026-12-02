// 把评测汇总（bench/results/summary.json，全作品唯一的数字来源）转换成“实测证据”图表读的
// src/data/results.json（契约见 src/data/results.ts）。数字只做搬运和取舍，不做任何推算：
// 比率、倍数一律留给页面从字节数去算。
//
// 用法：node scripts/convert-results.mjs [--summary <path>] [--out <path>] [--final <节,节,…>] [--provisional <说明>] [--allow-incomplete]
//   默认读 ../bench/results/summary.json，写 src/data/results.json。
//
//   哪些数字可以进页面
//     · summary.status 是 "complete"：全部。
//     · 否则只取 --final 列出的那些节（维护 summary 的人已经宣布定稿的节）；其余的节对应的图在页面上显示“等待数据”。
//       一个节即使被列为定稿，它的版本戳（section_versions / _version）也必须与 summary 当前的内核版本一致，否则不取。
//     · 两者都不满足时拒绝写入。--allow-incomplete 只用于把结果写到别处预览版式：全部照转，但输出标记为示例数据。
//     · --provisional <说明>：取到的数字是真实的测量，但已经知道它们还会被整体替换（比如内核升了版本、评测正在重跑）。
//       数字照常输出，页面上每张图都带“临时数据”标记并原样显示这段说明。status 是 complete 时不接受这个选项。
//   转换完会拿 summary.headline 里的几个数与转出来的结果逐项核对，对不上就不写。
//   各组图下方的测法说明里引用了几个测法参数（文件大小、记录头字节数……）：它们必须能在 summary 对应那一节的 _doc 里找到，
//   找不到同样不写——测法变了，说明文字就得跟着改。
//
// 页面上的各组取 summary 的哪一节（字段含义见 summary 里每一节的 _doc）：见 GROUP_SOURCES 与下面各段的注释。
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

/** 页面上的每一组依赖 summary 的哪些节：这些节全部定稿，这一组才输出。 */
export const GROUP_SOURCES = {
  checks: ['correctness', 'coretest', 'crash'],
  fixes: ['fixes'],
  timetravel: ['timetravel'],
  resources: ['resources', 'timetravel'],
  space: ['space'],
  growth: ['space'],
  guardian: ['guardian'],
  throughput: ['perf'],
  micro: ['micro'],
  workloads: ['realworld'],
  threads: ['threads'],
};
/** 各组的中文名（只用于命令行报告） */
const GROUP_NAMES = {
  checks: '正确性与崩溃一致性',
  fixes: '修复前后对照',
  timetravel: '时间旅行',
  resources: '资源开销',
  space: '分块方式对比',
  growth: '逐版本增长',
  guardian: 'Guardian',
  throughput: '开销分解',
  micro: '写入流水线各阶段',
  workloads: '真实负载耗时',
  threads: '线程数与调度提示',
};

/**
 * 性能总览取 summary.metrics 里的哪些指标：评测报告里“开销去哪了”那张图（bench/analysis/plots.py 的 OVERVIEW）的九行，
 * 外加报告第 3 节表里的“每次写都 fsync 的随机写”一行，页面与报告才对得上。
 * 每一行在三类对象（原生 / 纯 FUSE 透传 / RewindFS）上各取一条指标的中位数。
 */
export const PERF_OVERVIEW = [
  { id: 'seq_write', label: '顺序写', detail: '1 MiB 块，文本数据', group: 'perf.seq', labels: { op: 'seqwrite', bs: '1M', pattern: 'text' } },
  { id: 'seq_read', label: '顺序读', detail: '1 MiB 块', group: 'perf.seq', labels: { op: 'seqread', bs: '1M', pattern: 'text' }, cacheByKind: true },
  { id: 'rand_read', label: '随机读', detail: '4 KiB，页缓存未命中', group: 'perf.rand', labels: { op: 'randread', cache: 'miss' } },
  { id: 'rand_write', label: '随机写', detail: '4 KiB', group: 'perf.rand', labels: { op: 'randwrite', fsync: 'end' } },
  // 报告的总览图没有画这一行（它在报告第 3 节的表里）：每次写都 fsync，是 RewindFS 最吃亏的负载，页面上不藏它
  { id: 'rand_write_sync', label: '随机写，每次都 fsync', detail: '4 KiB', group: 'perf.rand', labels: { op: 'randwrite', fsync: 'each' } },
  { id: 'meta_create', label: '创建 4 KiB 文件', group: 'perf.meta', labels: { op: 'create', config: 'small4k' } },
  { id: 'meta_read', label: '读 4 KiB 文件', group: 'perf.meta', labels: { op: 'read', config: 'small4k' } },
  { id: 'meta_stat', label: 'stat', group: 'perf.meta', labels: { op: 'stat', config: 'empty' } },
  { id: 'meta_rename', label: 'rename', group: 'perf.meta', labels: { op: 'rename', config: 'empty' } },
  { id: 'meta_unlink', label: 'unlink', group: 'perf.meta', labels: { op: 'unlink', config: 'empty' } },
];
/**
 * 顺序读的缓存口径随对象而不同（同 plots.py）。内存盘上的数据没法“变冷”：原生取重新 open 之后读，FUSE 对象取重新挂载之后的第一次读；
 * 磁盘组三个对象都是冷缓存。口径写进这一行的说明里。
 */
const seqreadCache = (backend, kind) => (backend === 'tmpfs' ? (kind === 'native' ? 'reopen' : 'remount') : 'cold');
const seqreadDetail = (backend) => (backend === 'tmpfs' ? '原生：重新打开后读；FUSE：重新挂载后第一次读' : '冷缓存');
/** 存储后端相同的两组被测对象（bench/README.md 第 2 节） */
export const PERF_BACKENDS = [
  { id: 'tmpfs', label: '内存组', detail: '三类对象的存储都在内存盘（tmpfs）上：没有磁盘的影响，量到的是纯软件开销。' },
  { id: 'nvme', label: '磁盘组', detail: '存储在 NVMe 上的 ext4：带上真实的读盘与 fsync 的代价。' },
];
/**
 * micro 一节取哪几行（内核库的单线程微基准，不经过 FUSE）。`stage` = 流水线里单独的一个阶段；其余是几个阶段合起来的路径。
 * 每行在两种数据（text：约可压到一半；random：压不动）上各有一组重复测量，转换时取中位数。
 */
export const MICRO_ROWS = [
  { id: 'cdc', label: 'FastCDC 分块', row: 'cdc.fastcdc', stage: true },
  { id: 'hash', label: 'BLAKE3 哈希', row: 'hash.blake3', stage: true },
  { id: 'entropy', label: '熵估计', detail: 'Guardian 用', row: 'entropy.histogram', stage: true },
  { id: 'lz4', label: 'LZ4 压缩', row: 'lz4.compress', stage: true },
  { id: 'put', label: '存入块仓库', detail: '新块：压缩并落盘', row: 'store.put_new.dir' },
  { id: 'write1', label: '整条写入路径', detail: '1 个提交线程', row: 'fs.write.dir.t1' },
  { id: 'write4', label: '整条写入路径', detail: '4 个提交线程', row: 'fs.write.dir.t4' },
  { id: 'read', label: '整条读取路径', row: 'fs.read.dir.t1' },
];
export const MICRO_PATTERNS = [
  { id: 'text', label: '文本数据' },
  { id: 'random', label: '随机数据' },
];

/** threads 一节画哪三个量（同评测报告的 threads-tradeoff 一图） */
export const THREADS_PANELS = [
  { id: 'freq', label: '单路顺序读期间，工作线程所在核心的频率', op: 'seqread_1', field: 'freq_mhz', unit: 'MHz' },
  { id: 'seqread_1', label: '单路顺序读', op: 'seqread_1', field: 'value' },
  { id: 'randread_par', label: '8 路随机读', op: 'randread_par', field: 'value' },
];

/**
 * 空间：语料的显示名与类别（顺序即图上的顺序）。类别是语料本身的形态：
 * tree = 一棵目录树，文件多、每个都不大；bigfile = 单个大文件。说明文字用 summary 里的 description。
 */
export const SPACE_CORPORA = [
  ['linux', 'Linux 源码树', 'tree'],
  ['tokio', 'tokio crate 源码', 'tree'],
  ['linux-tar', '同样的 Linux 源码，打成 tar', 'bigfile'],
  ['edits-text', '文本大文件，反复编辑', 'bigfile'],
  ['edits-random', '随机数据大文件，反复编辑', 'bigfile'],
];
/** 空间：参与对比的分块方式（顺序即图上的顺序）。 */
export const SPACE_METHODS = [
  { id: 'wholefile', label: '文件级去重' },
  { id: 'fixed64k', label: '定长 64K' },
  { id: 'fixed16k', label: '定长 16K' },
  { id: 'fixed4k', label: '定长 4K' },
  { id: 'fastcdc', label: 'FastCDC', focus: true },
  // 不分区的 FastCDC 不是备选方案，而是“分区损失了多少”的参照：只进表格
  { id: 'fastcdc-noregion', label: 'FastCDC（不分区）', table_only: true },
];
/** 逐版本增长：哪些语料画进图里（其余只进表格），以及它们是怎么写进挂载点的。 */
export const GROWTH_CORPORA = [
  ['linux', 'Linux 源码树', '每个版本整棵覆盖写入', true],
  ['linux-tar', '同样的源码，打成 tar', '每个版本覆盖同一个大文件', true],
  ['tokio', 'tokio crate 源码', '每个版本整棵覆盖写入', false],
  ['edits-text', '文本大文件', '每次编辑后覆盖同一个文件', false],
  ['edits-random', '随机数据大文件', '每次编辑后覆盖同一个文件', false],
];

/** Guardian：各种写法的显示名。没列在这里的写法用 summary 里的 what 作标题。 */
export const GUARD_FORM_LABELS = {
  inplace: '原地整体覆写',
  'inplace+rename': '覆写后改名',
  replace: '写新文件、删原文件',
  'truncate-first': '先清空、再写入',
  'via-mmap': '经内存映射写入',
  'children-4': '4 个子进程分摊',
  'separate-8': '8 个互不相干的进程',
  'per-file-process': '每个文件一个新进程',
  'detached-process': '每个文件一个脱离进程树的进程',
  'partial-head-25%': '只覆写开头 25%',
  'partial-mid-5%': '只覆写中间 5%',
  'paced-1-per-s': '每秒 1 个文件',
  'paced-1-per-10s': '每 10 秒 1 个文件',
};
/** Guardian：良性负载的短名（具体做了什么用 summary 里的 what，显示在表格视图里）。没列在这里的负载用它的 id。 */
export const BENIGN_LABELS = {
  untar: '解包内核源码树',
  git: 'git：提交与 checkout',
  cargo: 'cargo build',
  sqlite: 'sqlite：批量事务',
  cp: 'cp -a 拷贝，再 rm -rf',
  gzip: 'gzip -r：逐个压缩再解压',
  sed: 'sed -i：批量原地替换',
  targz: 'tar czf：反复覆盖同一个包',
  tempfiles: '写出一批随机临时文件再删除',
  'prealloc-fill': '先预分配，再填入高熵数据',
  'log-rotate': '日志轮转：清空后继续追加',
  'regen-binaries': '原地重新生成一批高熵文件',
};
/** Guardian 开与关的吞吐对比：各项的显示名（页面只用比值，不用绝对吞吐） */
export const GUARD_COST_LABELS = {
  seqwrite_mib_per_sec: '顺序写',
  meta_create_ops_per_sec: 'create',
  meta_mkdir_ops_per_sec: 'mkdir',
  meta_read_ops_per_sec: '读小文件',
  meta_readdir_ops_per_sec: 'readdir',
  meta_rename_ops_per_sec: 'rename',
  meta_rmdir_ops_per_sec: 'rmdir',
  meta_stat_ops_per_sec: 'stat',
  meta_unlink_ops_per_sec: 'unlink',
};

/** 真实负载的显示名与顺序 */
export const WORKLOADS = [
  ['untar', '解包内核源码树', '约 8 万个文件；再读遍、find、rm -rf'],
  ['git', 'git', '建库、两次提交、来回 checkout、repack'],
  ['cargo', 'cargo build', '48 个模块的工程'],
  ['sqlite', 'sqlite', '两种日志模式下的批量事务'],
  ['cp', 'cp -a / grep / rm -rf'],
];

const SYSTEMS = [
  { id: 'native', label: '原生文件系统', short: '原生', detail: '对照基线' },
  { id: 'passthrough', label: 'FUSE 透传', short: '透传', detail: '只把请求原样转发给原生文件系统' },
  { id: 'rewindfs', label: 'RewindFS', short: 'RewindFS' },
];

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
/** 取一个统计量对象（{median, q1, q3, …}）的中位数；已经是数字就原样返回 */
const med = (v) => (v && typeof v === 'object' ? num(v.median) : num(v));
/** 统计量对象 → { median, min, max }；不是对象则为 null */
const stat3 = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? { median: num(v.median), min: num(v.min), max: num(v.max) } : null);
const isObj = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const firstLine = (v) => String(v ?? '').split('\n')[0].trim();
/** 一组重复测量的中位数（summary 的 micro 一节给的是各次重复的原始值）；没有数字时为 null */
const medianOf = (values) => {
  const xs = (Array.isArray(values) ? values : []).map(num).filter((v) => v != null).sort((a, b) => a - b);
  if (!xs.length) return null;
  return xs.length % 2 ? xs[(xs.length - 1) / 2] : (xs[xs.length / 2 - 1] + xs[xs.length / 2]) / 2;
};
/** 两个都是数字时相减，否则 null（“总数 − 通过数”这类最简单的差） */
const minus = (a, b) => (num(a) != null && num(b) != null ? a - b : null);
/** 都是数字时求和；一个数字都没有时为 null */
const sum = (...vs) => {
  const xs = vs.map(num).filter((v) => v != null);
  return xs.length ? xs.reduce((n, v) => n + v, 0) : null;
};

/** “M2.4  rewind 0.1.0  git 9a3ce34  built …” → “M2.4（rewind 0.1.0，git 9a3ce34）” */
export function versionLabel(v) {
  const line = firstLine(v);
  const m = /^(\S+)\s+rewind\s+(\S+)\s+git\s+(\S+)/.exec(line);
  return m ? `${m[1]}（rewind ${m[2]}，git ${m[3]}）` : line || undefined;
}

/**
 * 记录里的提交号 → 公开仓库里的标签。仓库在公开之前改写过一次历史，提交号全部变了：
 * 评测记录写的是改写之前的提交号，在仓库里查不到，对应的里程碑标签见仓库 docs/CHANGELOG.md 末尾的“提交号对照”。
 * 版本串本身照原样保留（results.json 的 environment.rewindfs 不变），标签另放在 environment.rewindfs_tag，由页面写在版本后面。
 */
export const REPO_TAGS = {
  '3d7ff1a': 'm1',
  ecb5745: 'm2',
  '613b0a7': 'm2.1',
  e62e335: 'm2.2',
  '0e3c27f': 'm2.3',
  '9a3ce34': 'm2.4',
  5679424: 'm2.5',
};

/** “M2.5  rewind 0.1.0  git 5679424  built …” → “m2.5”；不在对照表里的提交号 → undefined */
export function repoTag(v) {
  const m = /\bgit\s+([0-9a-f]{7,40})\b/.exec(firstLine(v));
  return m ? REPO_TAGS[m[1].slice(0, 7)] : undefined;
}
/** “Intel(R) Xeon(R) Platinum 8352Y CPU @ 2.20GHz” → “Intel Xeon Platinum 8352Y” */
const cpuName = (s) =>
  String(s ?? '')
    .replace(/\((R|TM)\)/gi, '')
    .replace(/\bCPU\b/g, '')
    .replace(/@.*$/, '')
    .replace(/\s+/g, ' ')
    .trim();

/**
 * summary（已解析的 JSON）→ { results, report, problems, complete, usable }。
 *   final       —— summary 的 status 不是 complete 时，哪些节已经定稿（节名数组）
 *   preview     —— 全部照转、输出标记为示例数据（只用于预览版式）
 *   provisional —— 一段说明：这些数字是真实的测量，但还会被整体替换（见文件头）
 * report 说明每一组取到了什么、缺什么；problems 是“不该写入”的问题（版本戳不符、与 headline 对不上）。
 */
export function convert(summary, { final = [], preview = false, provisional = '' } = {}) {
  const complete = summary.status === 'complete';
  const report = [];
  const problems = [];
  const current = firstLine(summary.rewind_version);
  const declared = new Set(final);

  // ---- 哪些节可以取
  const sectionVersion = (name) => summary.section_versions?.[name] ?? (isObj(summary[name]) ? summary[name]._version : undefined);
  const sectionOk = (name) => {
    if (preview) return true;
    if (!complete && !declared.has(name)) return false;
    const v = sectionVersion(name);
    if (v != null && current && firstLine(v) !== current) {
      problems.push(`“${name}”一节的版本戳是 ${firstLine(v).split(/\s{2,}/)[0]}，与当前内核（${current.split(/\s{2,}/)[0]}）不一致：没有取用`);
      return false;
    }
    return true;
  };
  const okCache = new Map();
  const ok = (name) => {
    if (!okCache.has(name)) okCache.set(name, sectionOk(name));
    return okCache.get(name);
  };
  const groupOk = (key) => GROUP_SOURCES[key].every(ok);

  const m = summary.machine ?? {};
  const cpu = cpuName(m.cpu_model);
  if (provisional && complete) problems.push('summary 的 status 已经是 complete：定稿的数据不能再标成“临时数据”（去掉 --provisional）');
  const results = {
    schema: 3,
    placeholder: preview || (!complete && declared.size === 0),
    ...(provisional && !complete ? { provisional: String(provisional) } : {}),
    generated_at: summary.generated_at ?? null,
    source: 'bench/results/summary.json',
    summary_status: summary.status ?? null,
    ...(complete || preview ? {} : { final_sections: [...declared].sort() }),
    pending: [],
    environment: {
      cpu: cpu ? `${m.sockets ? `${m.sockets} × ` : ''}${cpu}${m.threads ? `（${m.threads} 个逻辑核）` : ''}` : undefined,
      memory: m.mem_total_gb ? `${m.mem_total_gb} GB` : undefined,
      os: m.os,
      kernel: m.kernel ? `Linux ${m.kernel}` : undefined,
      rewindfs: versionLabel(summary.rewind_version),
      rewindfs_tag: repoTag(summary.rewind_version),
      notes:
        [
          [m.shared_machine ? '多人共用的机器' : null, m.root === false ? '没有 root 权限' : null].filter(Boolean).join('，'),
          summary.method?.statistic ? `每个配置重复若干次，取${/median/i.test(summary.method.statistic) ? '中位数' : summary.method.statistic}` : null,
        ]
          .filter(Boolean)
          .join('；') || undefined,
    },
    systems: SYSTEMS,
  };

  /** 把一节的 _doc（字符串，或若干条字符串）拼成一段文字 */
  const docText = (v) => (typeof v === 'string' ? v : isObj(v) ? Object.values(v).map(docText).join('\n') : '');
  /** 这一组的测法说明引用了这些参数：summary 那一节的 _doc 里必须找得到同样的写法 */
  const needDoc = (section, tokens, doc = summary[section]?._doc) => {
    const text = docText(doc);
    for (const t of tokens) {
      if (!text.includes(t)) problems.push(`“${section}”一节的说明（_doc）里找不到“${t}”：页面上的测法说明引用了它，请核对测法之后改 convert-results.mjs 里对应的说明文字`);
    }
  };
  /**
   * 块缓存的默认上限（MiB）。summary 里它只写在说明文字里（“块缓存默认上限 512 MiB”“块缓存（默认上限 512 MiB）”），
   * 从那句话里取：取不到算问题，不猜，也不在这里写死一个数。各处取到的记在 cacheLimits 里，最后核对它们是同一个数。
   */
  const cacheLimits = [];
  const cacheLimitMb = (section, doc) => {
    const hit = /块缓存[（(]?默认上限\s*(\d+)\s*MiB/.exec(docText(doc));
    if (!hit) {
      problems.push(`“${section}”的说明（_doc）里找不到“块缓存默认上限 N MiB”：页面上的说明引用了它，请核对之后改 convert-results.mjs 里对应的说明文字`);
      return null;
    }
    cacheLimits.push([section, Number(hit[1])]);
    return Number(hit[1]);
  };

  const emit = (key, build) => {
    if (!groupOk(key)) {
      results.pending.push(key);
      report.push(`${GROUP_NAMES[key]}：等待数据（${GROUP_SOURCES[key].filter((s) => !ok(s)).join('、')} 还没有定稿）`);
      return;
    }
    const g = build();
    if (g) results[key] = g;
  };

  // ---- 正确性与崩溃一致性 ← correctness.difftest / correctness.undotest / coretest / crash
  emit('checks', () => {
    const rows = [];
    const d = summary.correctness?.difftest;
    if (isObj(d)) {
      rows.push({
        id: 'difftest',
        label: '差分测试',
        detail: '经过真实的 FUSE 挂载：同一串随机操作同时作用于 RewindFS 挂载点和 tmpfs 参考目录，逐步比较每个系统调用的结果，并定期比较整棵目录树、抽查历史视图、恢复到随机的过去时刻。',
        scale: { value: num(d.operations), unit: '步随机操作' },
        counts: [
          { label: '运行通过', value: num(d.runs_passed), of: num(d.runs), unit: '次' },
          { label: '逐步比较系统调用结果', value: num(d.per_step_checks), unit: '次' },
          { label: '比较整棵目录树', value: num(d.full_tree_comparisons), unit: '次' },
          { label: '抽查历史视图', value: num(d.history_views_checked), unit: '次' },
          { label: '恢复到过去再比较', value: num(d.restores_checked), unit: '次' },
        ],
        failures: [
          { label: '系统调用结果不一致', value: num(d.result_mismatches), unit: '处' },
          { label: '目录树不一致', value: num(d.tree_differences), unit: '处' },
          { label: '历史视图不符', value: num(d.history_views_failed), unit: '次' },
          { label: '恢复结果不符', value: num(d.restores_failed), unit: '次' },
          { label: '恢复后要等一会儿才正确', value: num(d.restores_correct_only_after_waiting), unit: '次' },
          { label: '未通过的运行', value: minus(d.runs, d.runs_passed), unit: '次' },
        ],
      });
    } else report.push('正确性：summary.correctness.difftest 里没有数据');

    const u = summary.correctness?.undotest;
    if (isObj(u?.disjoint) && isObj(u?.overlap)) {
      const a = u.disjoint;
      const b = u.overlap;
      rows.push({
        id: 'undotest',
        label: '按进程撤销',
        detail: '三个真实的进程：一个准备工程，A 和 B 随后交错地修改它。撤销 A 之后，目录树应当等于“只有 B 做过事”的参考目录；两者交错修改同一批文件时，撤不掉的部分必须逐项报告。',
        scale: { value: sum(a.runs, b.runs), unit: '次运行' },
        counts: [
          { label: '各改各的文件：通过', value: num(a.runs_passed), of: num(a.runs), unit: '次' },
          { label: '交错修改同一批文件：通过', value: num(b.runs_passed), of: num(b.runs), unit: '次' },
          { label: '撤销的操作', value: sum(a.undone_ops, b.undone_ops), unit: '个' },
          { label: '两个进程都改过的文件', value: num(b.files_touched_by_both), unit: '个' },
          { label: '如实报告的冲突', value: num(b.conflicts_reported), unit: '处' },
        ],
        failures: [
          { label: '另一个进程的工作被撤掉', value: sum(a.b_work_lost, b.b_work_lost), unit: '处' },
          { label: '有残留却没有报告', value: sum(a.files_with_leftover_but_unreported, b.files_with_leftover_but_unreported), unit: '个文件' },
          { label: '未通过的运行', value: sum(minus(a.runs, a.runs_passed), minus(b.runs, b.runs_passed)), unit: '次' },
        ],
      });
    } else report.push('正确性：summary.correctness.undotest 里没有数据');

    const c = summary.coretest;
    if (isObj(c)) {
      rows.push({
        id: 'coretest',
        label: '内核库测试',
        detail: '不经过 FUSE：评测工具直接链接内核库，用自己的随机操作序列和参考实现再测一遍——差分、历史视图、恢复、重新打开、检查点、回收、按操作者撤销。',
        scale: { value: num(c.diff_operations), unit: '步随机操作' },
        counts: [
          { label: '种子通过', value: num(c.seeds_passed), of: num(c.seeds), unit: '个' },
          { label: '核对历史时刻', value: num(c.history_checkpoints_verified), unit: '个' },
          { label: '恢复', value: num(c.restores_ok), unit: '次' },
          { label: '重新打开', value: num(c.reopens_ok), unit: '次' },
          { label: '检查点', value: num(c.checkpoints_ok), unit: '次' },
          { label: '回收', value: num(c.gc_runs_ok), unit: '次' },
          { label: '按操作者撤销', value: num(c.undo_rounds_ok), of: num(c.undo_rounds), unit: '轮' },
        ],
        failures: [
          { label: '结果不一致', value: num(c.diff_result_mismatches), unit: '处' },
          { label: '历史时刻不符', value: num(c.history_checkpoints_failed), unit: '个' },
          { label: '恢复失败', value: num(c.restores_failed), unit: '次' },
          { label: '回收出错', value: num(c.gc_failed), unit: '次' },
          { label: '撤销不符合预期', value: minus(c.undo_rounds, c.undo_rounds_ok), unit: '轮' },
          { label: '未通过的种子', value: minus(c.seeds, c.seeds_passed), unit: '个' },
        ],
      });
      rows.push({
        id: 'powerloss',
        label: '掉电注入',
        detail: '内核库层面：存储后端在任意一次写入的途中“掉电”——没有 fsync 过的数据随机丢失或只落下一段前缀。恢复之后，已确认的数据不能丢，状态必须是已提交历史的一个前缀。',
        scale: { value: num(c.power_loss_points), unit: '个掉电点' },
        counts: [{ label: '恢复正确', value: num(c.power_loss_ok), of: num(c.power_loss_points), unit: '个' }],
        failures: [
          { label: '丢失已确认的数据', value: num(c.power_loss_lost_acknowledged), unit: '次' },
          { label: '状态不是已提交历史的前缀', value: num(c.power_loss_not_a_prefix), unit: '次' },
          { label: '无法重新打开', value: num(c.power_loss_cannot_reopen), unit: '次' },
        ],
      });
    } else report.push('正确性：summary.coretest 里没有数据');

    const t = summary.crash?.total;
    if (isObj(t)) {
      const modes = isObj(summary.crash.by_mode) ? summary.crash.by_mode : {};
      const withGc = Object.entries(modes).filter(([k]) => /\+gc$/.test(k));
      const states = isObj(t.file_states) ? t.file_states : {};
      // 针对测试本身的两类检查（M2.5 起）：负载在文件系统消失后没有停下、挂载点底下的目录里留下了文件，都会让“已确认”的记录不可信
      const selfChecks = num(t.loads_killed_by_harness) != null || num(t.rounds_with_files_under_mountpoint) != null;
      rows.push({
        id: 'crash',
        label: '挂载之后的崩溃',
        detail: `负载进程不断写文件，每次 fsync 成功就在别处记一笔“已确认”；中途对守护进程 kill -9，或模拟整机掉电。重新挂载后逐个核对已确认的文件。${
          num(states.partial) ? `另有 ${states.partial} 个文件停在“写到一半”：原地覆写途中崩溃，内容是新版本的一段前缀，POSIX 允许，单独统计、不算违规。` : ''
        }${selfChecks ? '还有两类检查针对测试本身：文件系统消失之后负载必须自己停下，挂载点底下的目录里也不能留下文件——否则“已确认”的记录就不可信。' : ''}`,
        scale: { value: num(t.rounds_checked), unit: '轮崩溃后核对' },
        counts: [
          { label: '核对通过', value: num(t.rounds_ok), of: num(t.rounds_checked), unit: '轮' },
          ...(minus(t.rounds, t.rounds_checked) ? [{ label: '只建立基线、不核对', value: minus(t.rounds, t.rounds_checked), unit: '轮' }] : []),
          ...(withGc.length ? [{ label: '同时在做垃圾回收', value: sum(...withGc.map(([, v]) => v?.rounds_checked)), unit: '轮' }] : []),
          ...(num(t.load_operations) != null ? [{ label: '负载做的文件操作', value: t.load_operations, unit: '次' }] : []),
          ...(num(t.load_acknowledged) != null ? [{ label: '其中 fsync 成功、记为已确认', value: t.load_acknowledged, unit: '次' }] : []),
          { label: '核对已确认的文件', value: num(t.acknowledged_files_checked), unit: '个' },
          { label: '离线 fsck 通过', value: num(t.fsck_offline_ok), of: num(t.rounds_checked), unit: '轮' },
          { label: '抽查历史视图', value: num(t.past_views_checked), unit: '次' },
        ],
        failures: [
          { label: '已确认的文件丢失或内容不对', value: num(t.violations), unit: '个' },
          { label: '历史视图读不出来', value: num(t.past_view_read_errors), unit: '次' },
          { label: '未通过的回合', value: minus(t.rounds_checked, t.rounds_ok), unit: '轮' },
          ...(num(t.loads_killed_by_harness) != null ? [{ label: '文件系统消失后负载没有自己停下', value: t.loads_killed_by_harness, unit: '轮' }] : []),
          ...(num(t.rounds_with_files_under_mountpoint) != null ? [{ label: '挂载点底下的目录里留下了文件', value: t.rounds_with_files_under_mountpoint, unit: '轮' }] : []),
        ],
      });
    } else report.push('正确性：summary.crash.total 里没有数据');

    if (!rows.length) return null;
    report.push(`正确性与崩溃一致性：${rows.length} 项测试`);
    return { rows };
  });

  // ---- 修复前后对照 ← fixes.items[]（同一个复现脚本 / 同一项测试，分别跑在修复之前的版本与当前版本上）
  emit('fixes', () => {
    const items = Array.isArray(summary.fixes?.items) ? summary.fixes.items : [];
    const out = [];
    const range = (lo, hi) => (lo === hi ? `${lo}` : `${lo}–${hi}`);
    for (const it of items) {
      const id = String(it?.id ?? '');
      const b = isObj(it.before) ? it.before : {};
      const a = isObj(it.after) ? it.after : {};
      const base = { id, tag: /^\d+$/.test(id) ? `#${id}` : id.startsWith('guardian:') ? 'Guardian' : id, fixed_in: String(it.fixed_in ?? ''), what: String(it.what ?? '').replace(/^Guardian[:：]\s*/, '') };
      const side = (src, value, unit, detail) => ({ version: typeof src.version === 'string' ? src.version : null, value: num(value), unit, ...(detail ? { detail } : {}) });
      if (id === '1') {
        out.push({
          ...base,
          before: side(b, b.stale_reads, '次读到恢复之前的内容', `${b.reads} 次读，${b.rounds} 轮里 ${b.rounds_with_stale_reads} 轮出现`),
          after: side(a, a.stale_reads, '次', `${a.reads} 次读`),
        });
      } else if (id === '2') {
        out.push({
          ...base,
          before: side(b, b.files_with_leftover_but_unreported, '个文件有残留却没有报告为冲突', `${b.seeds} 个种子，有残留的文件共 ${b.files_with_leftover} 个`),
          after: side(a, a.files_with_leftover_but_unreported, '个', `${a.seeds} 个种子，如实报告的冲突 ${a.conflicts_reported} 处`),
        });
      } else if (id === '5') {
        out.push({
          ...base,
          before: side(b, b.violations, '个已确认的文件丢失或内容不对', `${b.rounds} 轮里 ${b.rounds_failed} 轮核对失败`),
          after: side(a, a.violations, '个', `${a.rounds_ok} / ${a.rounds} 轮核对通过`),
        });
      } else if (Array.isArray(it.metrics)) {
        // 性能类的修复：同一批指标的中位数，修复之前 → 之后
        out.push({
          ...base,
          before: side(b, null, ''),
          after: side(a, null, ''),
          metrics: it.metrics.map((x) => ({ what: String(x.what ?? ''), unit: String(x.unit ?? ''), before: num(x.before), after: num(x.after) })),
        });
      } else if (id.startsWith('guardian:')) {
        const lo = num(b.alerts_per_trial_min);
        const hi = num(b.alerts_per_trial_max);
        // 修复之前的存档是用“只回滚第一条告警”的旧脚本测的：只取告警条数与被改写的文件数，不取“恢复后丢失”
        const scattered = hi != null && hi > 1;
        const beforeDetail =
          b.detected === 0
            ? `${b.trials} 次试验都没有告警（事后 restore 可以全部找回）`
            : scattered
              ? `${b.detected} / ${b.trials} 次告警，但各个进程各自为战：每次试验 ${range(lo, hi)} 条告警`
              : `${b.detected} / ${b.trials} 次告警`;
        out.push({
          ...base,
          before: side(b, b.files_overwritten_max, b.detected === 0 ? '个文件全部被改写' : scattered ? '个文件被改写之后才全部停下' : '个文件被改写', beforeDetail),
          after: side(
            a,
            a.files_overwritten_before_denial_median,
            '个文件处被拦住',
            `${a.detected} / ${a.trials} 次被拦住${hi != null && hi > 1 && num(a.alerts_max) != null ? `，每次试验至多 ${a.alerts_max} 条告警` : ''}，恢复后丢失 ${a.files_lost_after_recovery} 个`,
          ),
        });
      } else {
        report.push(`修复前后对照 · ${id}：不认识这种条目（未输出）`);
      }
    }
    if (!out.length) {
      report.push('修复前后对照：summary.fixes.items 里没有数据');
      return null;
    }
    needDoc('fixes', ['只回滚第一条告警', 'results/defects', 'bench/defects.sh']);
    report.push(`修复前后对照：${out.length} 项`);
    return {
      note: '同一个复现脚本或同一项测试，分别跑在修复之前的那个版本与当前版本上；方块里的版本号是那次测量所用的版本。Guardian 各项“修复之前”的存档是用“只回滚第一条告警”的旧脚本测的，所以只取告警条数与被改写的文件数。原始记录在 bench/results/defects/，复现办法见 bench/defects.sh。',
      items: out,
    };
  });

  // ---- 时间旅行 ← timetravel.sizes.<N>（各取中位数）
  emit('timetravel', () => {
    const sizes = isObj(summary.timetravel?.sizes) ? summary.timetravel.sizes : {};
    const rows = Object.entries(sizes)
      .map(([n, v]) => ({
        files: Number(n),
        tag_ms: med(v?.tag_ms),
        restore_ms: med(v?.restore_all?.ms),
        restore_new_data_bytes: num(v?.restore_all?.new_data_bytes),
        restore_files_per_sec: num(v?.restore_all?.files_per_sec),
        undo_ms: med(v?.undo?.ms),
        undo_files: num(v?.undo?.modified_files),
        diff_ms: med(v?.diff?.ms),
        diff_changes: num(v?.diff?.changes),
        restore_one_ms: med(v?.restore_one_ms),
      }))
      .filter((r) => Number.isFinite(r.files) && (r.restore_ms != null || r.undo_ms != null || r.tag_ms != null))
      .sort((a, b) => a.files - b.files);
    if (!rows.length) {
      report.push('时间旅行：summary.timetravel.sizes 里没有数据');
      return null;
    }
    report.push(`时间旅行：${rows.length} 个规模`);
    needDoc('timetravel', ['4 KiB', '约 3 ms']);
    // “其中百分之几的文件”从数据里算：各个规模的比例一致时才写具体的数
    const shares = [...new Set(rows.filter((r) => r.undo_files != null).map((r) => Math.round((r.undo_files / r.files) * 1000) / 10))];
    const share = shares.length === 1 ? `其中 ${shares[0]}% 的文件` : '其中一部分文件';
    return {
      note: `每个规模 N：全新的挂载点上建 N 个 4 KiB 的文本文件。恢复 = rm -rf 整棵树之后恢复回标签那一刻；撤销 = 一个独立的进程把${share}整体覆写之后按进程撤销；diff = 列出这些改动。各取中位数，耗时含一次命令行客户端进程的启动（约 3 ms）。`,
      rows,
    };
  });

  // ---- 资源开销 ← resources.by_files + timetravel.sizes.<N>.{build, remount, walk}
  emit('resources', () => {
    const by = Array.isArray(summary.resources?.by_files) ? summary.resources.by_files : [];
    const sizes = isObj(summary.timetravel?.sizes) ? summary.timetravel.sizes : {};
    const rows = by
      .filter((r) => num(r?.files) != null)
      .map((r) => {
        const s = sizes[String(r.files)] ?? {};
        return {
          files: r.files,
          versions_after_build: num(s.build?.versions),
          rss_mb_after_build: num(r.daemon_rss_mb_after_build),
          journal_bytes_after_build: num(r.journal_bytes_after_build),
          rss_mb_after_rounds: num(r.daemon_rss_mb_after_rounds),
          versions_after_rounds: num(r.versions_after_rounds),
          mount_clean_secs: num(s.remount?.mount_after_clean_umount_secs),
          mount_kill9_secs: num(s.remount?.mount_after_kill9_secs),
          // 遍历取第二遍（内核缓存已热），与评测报告里的那张表同一口径
          walk_live_warm_secs: num(s.walk?.live_second_secs),
          walk_history_warm_secs: num(s.walk?.history_second_secs),
        };
      })
      .sort((a, b) => a.files - b.files);
    if (!rows.length) {
      report.push('资源开销：summary.resources.by_files 里没有数据');
      return null;
    }
    report.push(`资源开销：${rows.length} 个规模`);
    const cacheMb = cacheLimitMb('resources', summary.resources?._doc);
    return {
      note: `与“时间旅行”是同一批挂载点。“几轮之后”指三轮“删光—恢复—改写—撤销”之后。每个文件的内存是按最小与最大两个规模之差估算的，包含块缓存里的内容${
        cacheMb != null ? `（块缓存默认上限 ${cacheMb} MiB）` : ''
      }，所以是上界而不是纯元数据开销。`,
      rows,
      rss_bytes_per_file: num(summary.resources?.rss_bytes_per_file),
    };
  });

  // ---- 分块方式对比 ← space.offline.<语料>.methods（离线分析：同一批语料、同一个分块器库）
  emit('space', () => {
    const off = isObj(summary.space?.offline) ? summary.space.offline : {};
    const rows = [];
    for (const [key, label, kind] of SPACE_CORPORA) {
      const c = off[key];
      if (!isObj(c?.methods)) continue;
      const methods = {};
      const logical = new Set();
      for (const { id } of SPACE_METHODS) {
        const x = c.methods[id];
        if (!isObj(x)) continue;
        methods[id] = { unique_bytes: num(x.unique_bytes), stored_bytes: num(x.stored_bytes) };
        if (num(x.logical_bytes) != null) logical.add(x.logical_bytes);
      }
      if (!methods.fastcdc) {
        report.push(`分块方式 · ${key}：缺 fastcdc，未输出`);
        continue;
      }
      if (logical.size > 1) problems.push(`分块方式 · ${key}：各方式的 logical_bytes 不相同（${[...logical].join(' / ')}）`);
      rows.push({
        id: key,
        label,
        kind,
        ...(c.description ? { detail: String(c.description) } : {}),
        versions: num(c.versions),
        logical_bytes: num(c.methods.fastcdc.logical_bytes),
        methods,
      });
    }
    for (const key of Object.keys(off)) if (!key.startsWith('_') && !SPACE_CORPORA.some(([k]) => k === key)) report.push(`分块方式 · ${key}：summary 里有，但 SPACE_CORPORA 里没有列它（未输出）`);
    if (!rows.length) {
      report.push('分块方式：summary.space.offline 里没有可用的语料');
      return null;
    }
    report.push(`分块方式：${rows.length} 份语料 × ${SPACE_METHODS.filter((x) => rows.some((r) => r.methods[x.id])).length} 种方式`);
    needDoc('space', ['4 MiB', '4K/16K/64K', '46 字节']);
    return {
      note: '离线分析：同一批数据的所有版本依次存入，用内核自己的分块器各算一遍。倍数 = 所有版本的字节数之和 ÷ 实际落盘的字节数（去重、LZ4、每块 46 字节的记录头都算在内）。FastCDC 是 RewindFS 实际使用的方案：文件先按 4 MiB 切成定长的区，区内再做内容定义分块（4K / 16K / 64K）。',
      methods: SPACE_METHODS.filter((x) => rows.some((r) => r.methods[x.id])),
      rows,
    };
  });

  // ---- 逐版本增长 ← space.live.<语料>（挂载之后的实测）
  emit('growth', () => {
    const live = isObj(summary.space?.live) ? summary.space.live : {};
    const rows = [];
    for (const [key, label, how, chart] of GROWTH_CORPORA) {
      const c = live[key];
      const growth = Array.isArray(c?.growth) ? c.growth : [];
      if (!growth.length) continue;
      rows.push({
        id: key,
        label,
        detail: how,
        ...(chart ? { chart: true } : {}),
        points: growth.map((p) => ({
          version: String(p.version),
          logical_bytes: num(p.logical_history_bytes),
          unique_bytes: num(p.unique_bytes),
          stored_bytes: num(p.stored_bytes),
          store_bytes: num(p.store_bytes),
        })),
        versions_total: num(c.final?.versions_total),
        files_live: num(c.final?.files_live),
        live_over_offline: num(c.vs_offline_fastcdc?.live_over_offline),
      });
    }
    if (!rows.length) {
      report.push('逐版本增长：summary.space.live 里没有数据');
      return null;
    }
    report.push(`逐版本增长：${rows.length} 份语料（${rows.filter((r) => r.chart).length} 份画进图里）`);
    return {
      note: '挂载之后的实测：把同一批语料一个版本接一个版本写进挂载点（目录树用 cp -a 整棵覆盖，大文件用 cp 覆盖同一个文件），每写完一个版本读一次守护进程的统计。“数据目录”是磁盘上的实际占用，除了数据块还包括事务日志与索引。',
      rows,
    };
  });

  // ---- Guardian ← guardian.detect.forms[] / guardian.benign.workloads[] / guardian.cost
  emit('guardian', () => {
    const g = summary.guardian ?? {};
    const forms = Array.isArray(g.detect?.forms) ? g.detect.forms : [];
    const benign = Array.isArray(g.benign?.workloads) ? g.benign.workloads : [];
    if (!forms.length && !benign.length) {
      report.push('Guardian：summary.guardian 里没有数据');
      return null;
    }
    const cost = isObj(g.cost)
      ? Object.entries(g.cost)
          .filter(([, v]) => isObj(v) && num(v.freeze_over_off) != null)
          .map(([k, v]) => ({ id: k, label: GUARD_COST_LABELS[k] ?? k, on_over_off: v.freeze_over_off }))
      : [];
    /** 告警落在哪一层、各有几次试验：优先用 alert_scope_counts（M2.5 起）；更早的数据只有 alert_scope（一个字符串，各次试验不一致时是列表） */
    const scopesOf = (f) => {
      if (isObj(f.alert_scope_counts))
        return Object.entries(f.alert_scope_counts)
          .filter(([, n]) => num(n) != null && n > 0)
          .map(([scope, n]) => ({ scope, trials: n }))
          .sort((a, b) => b.trials - a.trials);
      const list = typeof f.alert_scope === 'string' ? [f.alert_scope] : Array.isArray(f.alert_scope) ? f.alert_scope.map(String) : [];
      return list.map((scope) => ({ scope, trials: null }));
    };
    // 专项检查：一次事故触发两条告警，逐条回滚
    const ma = isObj(g.multi_alert) ? g.multi_alert : null;
    if (ma) needDoc('guardian.multi_alert', ['两个互不相干的进程', '各自触发一条告警', '每回滚一条之后还不一致的文件数'], ma._doc);
    report.push(
      `Guardian：${forms.length} 种写法（${forms.filter((f) => f.detected !== f.trials).length} 种不是每次都拦住），${benign.length} 种良性负载（${benign.filter((b) => b.false_alarm).length} 种误报）${ma ? `，多条告警逐条回滚的专项检查 ${num(ma.trials) ?? '?'} 次试验` : ''}`,
    );
    return {
      note: '合成负载把测试目录里的真实源码文件覆写成随机字节，以多种写法运行，每次试验用全新的挂载。“拦住之前改写的文件数”= 第一次写入被拒绝（EROFS）之前已经被改写的文件数；“恢复后丢失”= 把所有告警逐条回滚（有告警时）或 restore（没有告警时）之后仍与参考副本不一致的文件数。良性负载在 Guardian 开启（告警即冻结）的挂载点上运行。',
      forms: forms.map((f) => ({
        id: String(f.form),
        label: GUARD_FORM_LABELS[f.form] ?? String(f.what ?? f.form),
        ...(f.what ? { detail: String(f.what) } : {}),
        trials: num(f.trials),
        detected: num(f.detected),
        files_available: num(f.files_available),
        files_before_denial: stat3(f.files_overwritten_before_denial),
        files_overwritten: stat3(f.files_overwritten),
        ms_to_denial: stat3(f.ms_to_denial),
        alert_scopes: scopesOf(f),
        alerts_max: num(f.alerts_max),
        recovery: Array.isArray(f.recovery) ? f.recovery.map(String) : [],
        files_lost: num(f.files_lost_after_recovery),
      })),
      benign: benign.map((w) => ({
        id: String(w.workload),
        label: BENIGN_LABELS[w.workload] ?? String(w.workload),
        ...(w.what ? { detail: String(w.what) } : {}),
        ops: num(w.ops),
        false_alarm: typeof w.false_alarm === 'boolean' ? w.false_alarm : null,
        mass_delete_hints: num(w.mass_delete_hints),
        alert_files: num(w.alert_files),
        alert_reasons: Array.isArray(w.alert_reasons) ? w.alert_reasons.map(String) : [],
      })),
      benign_ops_total: num(g.benign?.operations_total),
      ...(cost.length ? { cost, cost_reps: num(g.cost.n) } : {}),
      ...(isObj(g.weak_signature)
        ? {
            weak_signature: {
              files: num(g.weak_signature.files),
              unflagged: num(g.weak_signature.unflagged),
              predicted: num(g.weak_signature.predicted_from_first_two_bytes),
              same_set: g.weak_signature.unflagged_equals_predicted === true,
              kinds: isObj(g.weak_signature.unflagged_kinds) ? Object.entries(g.weak_signature.unflagged_kinds).map(([kind, n]) => ({ kind, count: num(n) })) : [],
            },
          }
        : {}),
      ...(ma
        ? {
            multi_alert: {
              trials: num(ma.trials),
              alerts: stat3(ma.alerts),
              differing_before: stat3(ma.differing_before_recovery),
              after_each_rollback: Array.isArray(ma.differing_after_each_rollback) ? ma.differing_after_each_rollback.filter(Array.isArray).map((seq) => seq.map(num)) : [],
              files_lost_max: num(ma.max_files_lost_after_recovery),
            },
          }
        : {}),
    };
  });

  // ---- 开销分解 ← metrics[]（perf.seq / perf.rand / perf.meta），取哪些行见 PERF_OVERVIEW
  emit('throughput', () => {
    const metrics = Array.isArray(summary.metrics) ? summary.metrics : [];
    const backends = [];
    for (const b of PERF_BACKENDS) {
      const pick = (row, kind) => {
        const want = { ...row.labels, kind, backend: b.id, ...(row.cacheByKind ? { cache: seqreadCache(b.id, kind) } : {}) };
        const hits = metrics.filter((x) => x.group === row.group && Object.entries(want).every(([k, v]) => x.labels?.[k] === v));
        if (hits.length > 1) report.push(`开销分解 · ${b.label} · ${row.label}（${kind}）：有 ${hits.length} 条指标符合，取了第一条 ${hits[0].id}`);
        return hits[0];
      };
      const rows = [];
      for (const row of PERF_OVERVIEW) {
        const nat = pick(row, 'native');
        const pas = pick(row, 'passthru');
        const rew = pick(row, 'rewind');
        // 与报告的总览图同样的取舍：原生和透传都有才成一行
        if (num(nat?.median) == null || num(pas?.median) == null) {
          report.push(`开销分解 · ${b.label} · ${row.label}：summary.metrics 里没有原生或透传的指标（未输出）`);
          continue;
        }
        if (num(rew?.median) == null) report.push(`开销分解 · ${b.label} · ${row.label}：RewindFS 还没有数字`);
        const detail = [row.detail, row.cacheByKind ? seqreadDetail(b.id) : null].filter(Boolean).join('；');
        rows.push({
          id: row.id,
          label: row.label,
          ...(detail ? { detail } : {}),
          unit: String(nat.unit ?? ''),
          values: { native: num(nat.median), passthrough: num(pas.median), rewindfs: num(rew?.median) },
        });
      }
      if (rows.length) backends.push({ ...b, rows });
    }
    if (!backends.length) {
      report.push('开销分解：一行都没取到（summary.metrics 里没有 perf.* 的指标）');
      return null;
    }
    report.push(`开销分解：${backends.map((b) => `${b.label} ${b.rows.length} 行`).join('，')}`);
    if (m.nvme_model && backends.some((b) => b.id === 'nvme')) results.environment.disk = `${m.nvme_model}${m.nvme_fs ? `（${String(m.nvme_fs).split(/\s+/)[0]}）` : ''}`;
    return {
      note: `单线程；每项重复若干次，取中位数。${summary.method?.write_throughput ? `${summary.method.write_throughput}。` : ''}透传对照组与 RewindFS 用同一个 FUSE 库、同样的线程数、内核侧选项与调度提示，两者只差“用户态做了什么”。`,
      backends,
    };
  });

  // ---- 写入流水线各阶段 ← micro.rows[]（内核库的单线程微基准；每行各次重复取中位数）
  emit('micro', () => {
    const rows = Array.isArray(summary.micro?.rows) ? summary.micro.rows : [];
    const byId = new Map(rows.map((r) => [r.id, r]));
    const out = [];
    for (const q of MICRO_ROWS) {
      const values = {};
      let unit = '';
      for (const p of MICRO_PATTERNS) {
        const hit = byId.get(`${q.row}.${p.id}`);
        values[p.id] = medianOf(hit?.values);
        unit ||= String(hit?.unit ?? '');
      }
      if (Object.values(values).every((v) => v == null)) {
        report.push(`写入流水线 · ${q.label}：summary.micro 里没有 ${q.row}.*（未输出）`);
        continue;
      }
      out.push({ id: q.id, label: q.label, ...(q.detail ? { detail: q.detail } : {}), ...(q.stage ? { stage: true } : {}), unit, values });
    }
    if (!out.length) {
      report.push('写入流水线：summary.micro.rows 里没有数据');
      return null;
    }
    needDoc('micro', ['单线程', '不经过 FUSE']);
    const reps = Math.max(0, ...rows.filter((r) => MICRO_ROWS.some((q) => String(r.id).startsWith(q.row + '.'))).map((r) => (Array.isArray(r.values) ? r.values.length : 0)));
    // 两种数据各能压多少：取 summary 里量到的 LZ4 压缩率
    const ratio = MICRO_PATTERNS.map((p) => ({ id: p.id, label: p.label, ratio: medianOf(byId.get(`lz4.ratio.${p.id}`)?.values) })).filter((q) => q.ratio != null);
    report.push(`写入流水线：${out.length} 行 × ${MICRO_PATTERNS.length} 种数据`);
    return {
      note: `内核库的单线程微基准，不经过 FUSE。${num(summary.micro.size) ? `每项处理 ${summary.micro.size / (1024 * 1024)} MiB 数据，` : ''}${reps ? `重复 ${reps} 次，取中位数。` : ''}`,
      patterns: MICRO_PATTERNS,
      rows: out,
      // 两种数据各能压多少（结果，不是测法）：页面写在这一块的正文里
      lz4_ratio: ratio,
    };
  });

  // ---- 真实负载耗时 ← realworld.ratios.<负载>.{native,passthru,rewind}_secs
  emit('workloads', () => {
    const ratios = isObj(summary.realworld?.ratios) ? summary.realworld.ratios : {};
    const rows = [];
    for (const [key, label, detail] of WORKLOADS) {
      const r = ratios[key];
      if (!r) continue;
      rows.push({ id: key, label, ...(detail ? { detail } : {}), unit: 's', values: { native: num(r.native_secs), passthrough: num(r.passthru_secs), rewindfs: num(r.rewind_secs) } });
    }
    for (const key of Object.keys(ratios)) if (!WORKLOADS.some(([k]) => k === key)) report.push(`真实负载 · ${key}：summary 里有，但 WORKLOADS 里没有列它（未输出）`);
    if (!rows.length) {
      report.push('真实负载：summary.realworld.ratios 里没有数据');
      return null;
    }
    report.push(`真实负载：${rows.length} 行`);
    needDoc('realworld', ['约 8 万个文件', '两次提交', '48 个模块', '两种日志模式']);
    const rw = summary.realworld;
    const checked = rw.all_checks_pass === true && rw.crosscheck_consistent === true;
    if (rw.all_checks_pass === false || rw.crosscheck_consistent === false) problems.push('真实负载：summary.realworld 里有没通过的检查项（all_checks_pass / crosscheck_consistent 不是 true）');
    // 这一轮里守护进程的常驻内存 ← realworld.daemon_memory。不利的数字照样取：RewindFS 的历史一直留着，内存一路涨
    const dm = rw.daemon_memory;
    let daemonMemory = null;
    if (isObj(dm) && isObj(dm.rewind) && num(dm.rewind.first_mb) != null && num(dm.rewind.last_mb) != null) {
      // 页面上那段话的说法（每次负载结束时读一次、每类对象一个守护进程、历史留着、第一次与最后一次、版本数只算负载本身）都以这段说明为据
      needDoc('realworld.daemon_memory', ['每次负载结束时', '只有一个守护进程', '历史一直留着', '第一次与最后一次', '负载本身累计'], dm._doc);
      const pt = isObj(dm.passthru) && num(dm.passthru.min_mb) != null && num(dm.passthru.max_mb) != null ? { min_mb: num(dm.passthru.min_mb), max_mb: num(dm.passthru.max_mb) } : null;
      daemonMemory = {
        runs: num(dm.rewind.runs),
        rewindfs: { first_mb: num(dm.rewind.first_mb), last_mb: num(dm.rewind.last_mb) },
        passthrough: pt,
        operations: num(dm.rewind.history?.operations),
        versions: num(dm.rewind.history?.versions),
        cache_limit_mb: cacheLimitMb('realworld.daemon_memory', dm._doc),
      };
      report.push(`真实负载 · 这一轮里守护进程的常驻内存：RewindFS ${daemonMemory.rewindfs.first_mb} → ${daemonMemory.rewindfs.last_mb} MiB${pt ? `，透传 ${pt.min_mb}–${pt.max_mb} MiB` : ''}`);
    } else {
      report.push('真实负载：summary.realworld.daemon_memory 里没有数据（页面上不写守护进程内存那一段）');
    }
    return {
      note: '真实工具各跑若干次，取墙上时间的中位数；三个对象都在内存盘上（原生 tmpfs / FUSE 透传到 tmpfs / RewindFS 的数据目录在 tmpfs）。',
      rows,
      // 每个负载的检查项全部通过、三类对象上的结果完全一致：页面据此写“这同时是兼容性测试”那一句
      consistent: checked,
      ...(daemonMemory ? { daemon_memory: daemonMemory } : {}),
    };
  });

  // ---- 线程数 × 调度提示 ← threads.rewind.<配置>（bN = N 个线程、提示开；pN = 提示关；pN@Kcpu = 提示关并绑核的对照）
  emit('threads', () => {
    const th = summary.threads;
    const rw = th?.rewind;
    if (!isObj(rw)) {
      report.push('线程数与调度提示：summary.threads.rewind 里没有数据');
      return null;
    }
    const order = (Array.isArray(th.order) ? th.order : Object.keys(rw)).filter((c) => isObj(rw[c]));
    const on = order.filter((c) => /^b\d+$/.test(c));
    const off = order.filter((c) => /^p\d+$/.test(c));
    const ctrl = order.find((c) => c.includes('@'));
    const get = (c, op, field) => {
      const v = rw[c]?.[op]?.[field];
      return isObj(v) ? num(v.median) : num(v);
    };
    const points = (cs, q) => cs.filter((c) => num(rw[c].workers) != null).map((c) => ({ workers: rw[c].workers, value: get(c, q.op, q.field) }));
    const panels = THREADS_PANELS.map((q) => ({
      id: q.id,
      label: q.label,
      unit: q.unit ?? String([...on, ...off].map((c) => rw[c]?.[q.op]?.unit).find(Boolean) ?? ''),
      on: points(on, q),
      off: points(off, q),
      ...(ctrl ? { control: { workers: num(rw[ctrl].workers), cpus: Array.isArray(rw[ctrl].pinned_cpus) ? rw[ctrl].pinned_cpus.length : null, value: get(ctrl, q.op, q.field) } } : {}),
    })).filter((q) => [...q.on, ...q.off].some((x) => x.value != null));
    if (!panels.length || !on.length || !off.length) {
      report.push('线程数与调度提示：没有同时取到“提示开”和“提示关”两组配置');
      return null;
    }
    const f = isObj(th.findings?.rewind) ? th.findings.rewind : null;
    report.push(`线程数与调度提示：${panels.length} 个量 ×（提示开 ${on.length} 种线程数，提示关 ${off.length} 种${ctrl ? '，绑核对照 1 个' : ''}）`);
    needDoc('threads', ['8 路并发', '重新挂载后首次访问', '每 5 ms 采样一次', 'uclamp.min']);
    return {
      note: 'RewindFS，内存组，“重新挂载后首次访问”的口径；点是中位数。调度提示 = 守护进程对自己的线程设置 uclamp.min。频率是测量期间每 5 ms 采样一次，取守护进程里处于运行态的线程所在核心的平均值。',
      panels,
      workers_default: f?.default_config ? num(rw[f.default_config]?.workers) : null,
      governors: isObj(th.cpufreq?.governors) ? Object.keys(th.cpufreq.governors) : [],
      ...(f
        ? {
            hint: {
              freq_mhz: { off: num(f.freq_mhz_single_read?.off), on: num(f.freq_mhz_single_read?.on) },
              seqread: { off: num(f.hint?.seqread_1?.off), on: num(f.hint?.seqread_1?.on), unit: String(rw[f.default_config]?.seqread_1?.unit ?? 'MiB/s') },
            },
          }
        : {}),
    };
  });

  // ---- 块缓存的默认上限在各节的说明里应当是同一个数
  if (new Set(cacheLimits.map(([, v]) => v)).size > 1) {
    problems.push(`块缓存默认上限在各节的说明里写得不一样：${cacheLimits.map(([s, v]) => `${s} 写的是 ${v} MiB`).join('，')}`);
  }

  // ---- 与 summary.headline 逐项核对：防止取错字段
  const h = isObj(summary.headline) ? summary.headline : {};
  const hv = (k) => (isObj(h[k]) ? num(h[k].value) : null);
  const checks = [];
  const expect = (key, got, tol = 0) => {
    const want = hv(key);
    if (want == null || got == null) return;
    const same = tol ? Math.abs(got - want) <= tol : got === want;
    checks.push(same);
    if (!same) problems.push(`与 headline.${key} 对不上：headline 是 ${want}，转出来的是 ${got}`);
  };
  if (results.timetravel) {
    const top = results.timetravel.rows.find((r) => r.files === hv('restore_files'));
    expect('restore_ms', top?.restore_ms ?? null);
    expect('restore_new_data_bytes', top?.restore_new_data_bytes ?? null);
    expect('tag_ms', top?.tag_ms ?? null);
  }
  if (results.guardian) {
    const f = results.guardian.forms;
    expect('guardian_forms_detected', f.filter((x) => x.trials != null && x.detected === x.trials).length);
    expect('guardian_max_files_before_denial', Math.max(...f.map((x) => x.files_before_denial?.max ?? -Infinity)));
    expect('guardian_files_lost', Math.max(...f.map((x) => x.files_lost ?? -Infinity)));
    expect('guardian_false_alarms', results.guardian.benign.filter((b) => b.false_alarm).length);
  }
  if (results.growth) {
    const last = results.growth.rows.find((r) => r.id === 'linux')?.points.at(-1);
    if (last?.logical_bytes && last.stored_bytes) expect('linux5_overall_ratio', last.logical_bytes / last.stored_bytes, 0.001);
    if (last?.logical_bytes && last.unique_bytes) expect('linux5_dedup_ratio', last.logical_bytes / last.unique_bytes, 0.001);
  }
  if (results.checks) {
    const row = (id) => results.checks.rows.find((r) => r.id === id);
    const fails = (id) => {
      const vs = (row(id)?.failures ?? []).map((x) => x.value).filter((v) => v != null);
      return vs.length ? vs.reduce((n, v) => n + v, 0) : null;
    };
    expect('difftest_operations', row('difftest')?.scale.value ?? null);
    expect('difftest_mismatches', fails('difftest'));
    expect('power_loss_points', row('powerloss')?.scale.value ?? null);
    expect('power_loss_violations', fails('powerloss'));
    expect('crash_rounds', row('crash')?.scale.value ?? null);
    expect('crash_violations', row('crash')?.failures[0]?.value ?? null); // failures 的第一项就是 crash.total.violations
  }
  if (checks.length) report.push(`与 summary.headline 核对：${checks.filter(Boolean).length} / ${checks.length} 项一致`);

  const usable = Object.keys(GROUP_SOURCES).filter((k) => results[k]);
  return { results, report, problems, complete, usable };
}

// ------------------------------------------------------------------ 命令行
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const opt = (name, dflt) => (argv.includes(`--${name}`) ? argv[argv.indexOf(`--${name}`) + 1] : dflt);
  const src = resolve(opt('summary', resolve(here, '../../bench/results/summary.json')));
  const dflt = resolve(here, '../src/data/results.json');
  const out = resolve(opt('out', dflt));
  const preview = argv.includes('--allow-incomplete');
  const provisional = String(opt('provisional', '') ?? '').trim();
  const final = String(opt('final', ''))
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const summary = JSON.parse(readFileSync(src, 'utf8'));
  const { results, report, problems, complete, usable } = convert(summary, { final, preview, provisional });

  console.log(`summary：${src}\n  status = ${summary.status}，generated_at = ${summary.generated_at}`);
  if (!complete && final.length && !preview) console.log(`  按 --final 取用已定稿的节：${final.join('、')}`);
  if (complete && final.length) console.log('  status 已经是 complete：--final 不再起作用，全部取用');
  for (const line of report) console.log('  · ' + line);
  for (const line of problems) console.log('  ! ' + line);

  const refuse = (why) => {
    console.log(`\n没有写入：${why}`);
    process.exit(2);
  };
  if (preview) {
    if (out === dflt) refuse('预览（--allow-incomplete）的结果不能写进 src/data/results.json；请用 --out 指到别处。');
  } else {
    if (!complete && !final.length)
      refuse(
        `summary 的 status 是 "${summary.status}"，不是 "complete"。${summary.status_note ? `\n  ${summary.status_note}` : ''}\n` +
          '  已经定稿的节可以用 --final <节,节,…> 单独取用；只想预览版式，用 --allow-incomplete --out <别的路径>（输出标记为示例数据）。',
      );
    if (problems.length) refuse('上面带 ! 的问题要先解决。');
    if (!usable.length) refuse('没有一组数据可用。');
  }
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(results, null, 2) + '\n');
  console.log(`\n已写入 ${out}\n  有数据：${usable.join('、') || '（无）'}\n  等待数据：${results.pending.join('、') || '（无）'}\n  placeholder = ${results.placeholder}${results.provisional ? `\n  临时数据：${results.provisional}` : ''}`);
}

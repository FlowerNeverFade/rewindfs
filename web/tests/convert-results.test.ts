/**
 * 评测汇总 → 页面数据的转换（scripts/convert-results.mjs）。
 *
 * 这里用的 summary 是手写的测试夹具：结构照着 bench/results/summary.json（各节的 _doc 里有字段说明），
 * 数字是随手编的整数，只用来核对“哪个字段搬到了哪里”，不是任何实测结果。
 */
import { describe, expect, it } from 'vitest';
// @ts-expect-error —— 这是一个没有类型声明的 Node 脚本
import { convert, repoTag, versionLabel } from '../scripts/convert-results.mjs';
import { failureTotal, normalizeResults, overhead, spaceRatios, type ComparisonRow } from '../src/data/results';

const VER = 'T9.9  rewind 0.0.0  git abc1234  built 2000-01-01 00:00:00';
const OLD = 'T9.8  rewind 0.0.0  git 0000000  built 1999-12-31 00:00:00';
const stat = (median: number, min = median - 2, max = median + 2) => ({ n: 3, median, q1: median - 1, q3: median + 1, min, max });

/** 一条性能指标（summary.metrics 里的一项） */
const perf = (group: string, kind: string, backend: string, labels: Record<string, string>, unit: string, median: number) => ({
  id: `${group}.${Object.values(labels).join('.')}.${kind}-${backend}`,
  group,
  labels: { ...labels, kind, backend, target: `${kind}-${backend}`, threads: 1 },
  unit,
  n: 5,
  median,
});
/** threads 一节里的一种配置 */
const thr = (workers: number, freq: number, seq: number, rand: number) => ({
  workers,
  boost: true,
  pinned_cpus: null as number[] | null,
  seqread_1: { value: stat(seq), unit: 'MiB/s', freq_mhz: freq },
  randread_par: { value: stat(rand), unit: 'IOPS', freq_mhz: freq },
});

/** 除性能以外的各节（评测没有全部定稿时，先定稿的那一批） */
const NON_PERF = ['correctness', 'coretest', 'crash', 'space', 'timetravel', 'resources', 'guardian'];

function fixture(status: 'complete' | 'partial') {
  return {
    schema: 'rewindfs-bench-summary/1',
    status,
    status_note: status === 'partial' ? '尚不完整。请勿引用。' : undefined,
    generated_at: '2000-01-01T00:00:00+0800',
    rewind_version: `${VER}\nbinary: test`,
    section_versions: { perf: VER, correctness: VER, coretest: VER, crash: VER, realworld: VER, space: VER, timetravel: VER, guardian: VER } as Record<string, string>,
    machine: { cpu_model: 'Test(R) CPU(TM) X1 CPU @ 1.00GHz', sockets: '2', threads: 8, mem_total_gb: 16, os: 'TestOS', kernel: '1.2.3', nvme_model: 'TESTDISK', nvme_fs: 'ext4   rw', shared_machine: true, root: false },
    method: { statistic: 'median（中位数）', write_throughput: '写吞吐计入全部时间' },
    // 性能指标：每个对象一条（结构同 summary.metrics；只放了几行，够核对“取哪一条”）
    metrics: [
      perf('perf.seq', 'native', 'tmpfs', { op: 'seqwrite', bs: '1M', pattern: 'text' }, 'MiB/s', 2000),
      perf('perf.seq', 'passthru', 'tmpfs', { op: 'seqwrite', bs: '1M', pattern: 'text' }, 'MiB/s', 400),
      perf('perf.seq', 'rewind', 'tmpfs', { op: 'seqwrite', bs: '1M', pattern: 'text' }, 'MiB/s', 200),
      perf('perf.seq', 'rewind', 'tmpfs', { op: 'seqwrite', bs: '4k', pattern: 'text' }, 'MiB/s', 1), // 块大小不对：不能取到
      // 顺序读：内存组里原生取 reopen、FUSE 对象取 remount；下面各有一条“另一种缓存口径”的干扰项
      perf('perf.seq', 'native', 'tmpfs', { op: 'seqread', bs: '1M', pattern: 'text', cache: 'reopen' }, 'MiB/s', 5000),
      perf('perf.seq', 'passthru', 'tmpfs', { op: 'seqread', bs: '1M', pattern: 'text', cache: 'reopen' }, 'MiB/s', 7777),
      perf('perf.seq', 'passthru', 'tmpfs', { op: 'seqread', bs: '1M', pattern: 'text', cache: 'remount' }, 'MiB/s', 1000),
      perf('perf.seq', 'rewind', 'tmpfs', { op: 'seqread', bs: '1M', pattern: 'text', cache: 'reopen' }, 'MiB/s', 8888),
      perf('perf.seq', 'rewind', 'tmpfs', { op: 'seqread', bs: '1M', pattern: 'text', cache: 'remount' }, 'MiB/s', 500),
      // 磁盘组：三个对象都取 cold
      perf('perf.seq', 'native', 'nvme', { op: 'seqread', bs: '1M', pattern: 'text', cache: 'cold' }, 'MiB/s', 1000),
      perf('perf.seq', 'native', 'nvme', { op: 'seqread', bs: '1M', pattern: 'text', cache: 'reopen' }, 'MiB/s', 9999),
      perf('perf.seq', 'passthru', 'nvme', { op: 'seqread', bs: '1M', pattern: 'text', cache: 'cold' }, 'MiB/s', 800),
      perf('perf.seq', 'rewind', 'nvme', { op: 'seqread', bs: '1M', pattern: 'text', cache: 'cold' }, 'MiB/s', 600),
      // 随机写有两种口径：结束时 fsync 一次、每次写都 fsync —— 各成一行，不能混
      perf('perf.rand', 'native', 'tmpfs', { op: 'randwrite', bs: '4k', fsync: 'end' }, 'IOPS', 700000),
      perf('perf.rand', 'passthru', 'tmpfs', { op: 'randwrite', bs: '4k', fsync: 'end' }, 'IOPS', 50000),
      perf('perf.rand', 'rewind', 'tmpfs', { op: 'randwrite', bs: '4k', fsync: 'end' }, 'IOPS', 10000),
      perf('perf.rand', 'native', 'tmpfs', { op: 'randwrite', bs: '4k', fsync: 'each' }, 'IOPS', 600000),
      perf('perf.rand', 'passthru', 'tmpfs', { op: 'randwrite', bs: '4k', fsync: 'each' }, 'IOPS', 30000),
      perf('perf.rand', 'rewind', 'tmpfs', { op: 'randwrite', bs: '4k', fsync: 'each' }, 'IOPS', 2000),
      // stat：RewindFS 还没测
      perf('perf.meta', 'native', 'tmpfs', { op: 'stat', config: 'empty', cache: 'cached' }, 'ops/s', 9000),
      perf('perf.meta', 'passthru', 'tmpfs', { op: 'stat', config: 'empty', cache: 'cached' }, 'ops/s', 5000),
      // rename：只有原生，没有透传 → 不成一行
      perf('perf.meta', 'native', 'tmpfs', { op: 'rename', config: 'empty' }, 'ops/s', 100),
    ],
    ratios: [],
    correctness: {
      _version: VER,
      difftest: {
        runs: 4, runs_passed: 4, operations: 800, per_step_checks: 760, full_tree_comparisons: 40, result_mismatches: 0, tree_differences: 0,
        history_views_checked: 120, history_views_failed: 0, restores_checked: 8, restores_failed: 0, restores_correct_only_after_waiting: 0,
      },
      undotest: {
        disjoint: { runs: 3, runs_passed: 3, undone_ops: 30, conflicts_reported: 0, files_touched_by_both: 0, b_work_lost: 0, files_with_leftover_but_unreported: 0 },
        overlap: { runs: 2, runs_passed: 2, undone_ops: 20, conflicts_reported: 7, files_touched_by_both: 9, b_work_lost: 0, files_with_leftover_but_unreported: 0 },
      },
    },
    coretest: {
      _version: VER, seeds: 6, seeds_passed: 6, diff_operations: 6000, diff_result_mismatches: 0, history_checkpoints_verified: 77, history_checkpoints_failed: 0,
      restores_ok: 12, restores_failed: 0, reopens_ok: 9, checkpoints_ok: 4, gc_runs_ok: 3, gc_failed: 0,
      power_loss_points: 50, power_loss_ok: 50, power_loss_lost_acknowledged: 0, power_loss_not_a_prefix: 0, power_loss_cannot_reopen: 0, undo_rounds: 16, undo_rounds_ok: 16,
    },
    crash: {
      _version: VER,
      total: {
        rounds: 12, rounds_checked: 10, rounds_ok: 10, load_operations: 900, load_acknowledged: 800, loads_killed_by_harness: 0, rounds_with_files_under_mountpoint: 0,
        acknowledged_files_checked: 345, violations: 0, file_states: { durable: 300, newer: 40, absent_ok: 3, partial: 2 }, fsck_offline_ok: 10, past_views_checked: 21, past_view_read_errors: 0,
      } as Record<string, unknown>,
      by_mode: { kill: { rounds_checked: 2 }, 'kill+gc': { rounds_checked: 3 }, powerloss: { rounds_checked: 1 }, 'powerloss+gc': { rounds_checked: 4 } },
    },
    space: {
      _version: VER,
      _doc: { offline: '离线分析：fastcdc =（4 MiB 定长区 + 区内 FastCDC 4K/16K/64K）；stored = 再经 LZ4 压缩并加上每块 46 字节的记录头。' },
      offline: {
        linux: {
          description: '测试语料 A',
          versions: 5,
          methods: {
            fastcdc: { logical_bytes: 1000, unique_bytes: 200, stored_bytes: 100 },
            fixed4k: { logical_bytes: 1000, unique_bytes: 500, stored_bytes: 250 },
            wholefile: { logical_bytes: 1000, unique_bytes: 1000, stored_bytes: 500 },
            'fastcdc-noregion': { logical_bytes: 1000, unique_bytes: 190, stored_bytes: 80 },
          },
        },
        // 缺 fastcdc 的语料不输出
        tokio: { description: '测试语料 B', versions: 2, methods: { fixed4k: { logical_bytes: 10, unique_bytes: 5, stored_bytes: 2 } } },
        // 没有列在 SPACE_CORPORA 里的语料不输出，但要在报告里提一句
        'brand-new': { description: '新语料', versions: 1, methods: { fastcdc: { logical_bytes: 1, unique_bytes: 1, stored_bytes: 1 } } },
      },
      live: {
        linux: {
          versions: 2,
          final: { versions_total: 44, files_live: 11 },
          growth: [
            { version: 'v1', logical_history_bytes: 500, unique_bytes: 180, stored_bytes: 90, store_bytes: 120 },
            { version: 'v2', logical_history_bytes: 1000, unique_bytes: 200, stored_bytes: 100, store_bytes: 160 },
          ],
          vs_offline_fastcdc: { live_over_offline: 1 },
        },
        tokio: { versions: 1, final: { versions_total: 3, files_live: 2 }, growth: [{ version: 'a', logical_history_bytes: 10, unique_bytes: 5, stored_bytes: 2, store_bytes: 4 }] },
      },
    },
    timetravel: {
      _version: VER,
      _doc: { what: '每个规模 N：建 N 个 4 KiB 的文本文件。耗时含一次命令行客户端进程的启动（约 3 ms）。' },
      sizes: {
        '10000': {
          build: { versions: 30000 }, tag_ms: stat(3), walk: { live_first_secs: 0.9, live_second_secs: 0.5, history_first_secs: 0.8, history_second_secs: 0.6 },
          restore_all: { ms: stat(50), files_per_sec: 7000, new_data_bytes: 0 }, undo: { ms: stat(20), modified_files: 1000 }, diff: { ms: stat(9), changes: 1000 },
          restore_one_ms: stat(4), remount: { mount_after_clean_umount_secs: 0.2, mount_after_kill9_secs: 0.3 },
        },
        '1000': {
          build: { versions: 3000 }, tag_ms: stat(3), walk: { live_first_secs: 0.09, live_second_secs: 0.05, history_first_secs: 0.08, history_second_secs: 0.06 },
          restore_all: { ms: stat(5), files_per_sec: 6000, new_data_bytes: 0 }, undo: { ms: stat(2), modified_files: 100 }, diff: { ms: stat(1), changes: 100 },
          restore_one_ms: stat(4), remount: { mount_after_clean_umount_secs: 0.02, mount_after_kill9_secs: 0.03 },
        },
      },
    },
    resources: {
      _doc: '元数据全部常驻内存。块缓存默认上限 512 MiB（--cache-mb），所以这是上界。' as string,
      by_files: [
        { files: 1000, daemon_rss_mb_after_build: 8, journal_bytes_after_build: 2000, daemon_rss_mb_after_rounds: 16, versions_after_rounds: 12000 },
        { files: 10000, daemon_rss_mb_after_build: 24, journal_bytes_after_build: 20000, daemon_rss_mb_after_rounds: 100, versions_after_rounds: 120000 },
      ],
      rss_bytes_per_file: 1700,
    },
    guardian: {
      _version: VER,
      detect: {
        forms: [
          { form: 'inplace', what: '原地整体覆写，一个进程', trials: 5, detected: 5, files_available: 240, files_overwritten: stat(5, 5, 5), files_overwritten_before_denial: stat(5, 5, 5), ms_to_denial: stat(3), alert_scope: 'job', alert_scope_counts: { job: 5 }, alerts_max: 1, recovery: ['guardian.rollback'], files_lost_after_recovery: 0 },
          { form: 'paced-1-per-10s', what: '每 10 秒 1 个文件', trials: 2, detected: 0, files_available: 240, files_overwritten: stat(8, 8, 8), files_overwritten_before_denial: null, ms_to_denial: null, alert_scope: [], alert_scope_counts: {}, alerts_max: 0, recovery: ['restore'], files_lost_after_recovery: 0 },
          { form: 'some-new-form', what: '以后新增的写法', trials: 4, detected: 3, files_available: 10, files_overwritten: stat(6, 4, 9), files_overwritten_before_denial: stat(6, 4, 9), ms_to_denial: stat(9), alert_scope: ['job', 'enclosing-job'], alert_scope_counts: { job: 1, 'enclosing-job': 2 }, alerts_max: 2, recovery: ['guardian.rollback'], files_lost_after_recovery: 0 },
        ],
      },
      weak_signature: {
        _doc: '专项检查：把 files 个文本文件逐个整体覆写成随机字节，统计没有被标记为可疑的改写。',
        files: 8000,
        writes_logged: 8000,
        unflagged: 12,
        unflagged_kinds: { 'zlib-header': 7, 'mp3-frame-sync': 5 },
        predicted_from_first_two_bytes: 12,
        unflagged_equals_predicted: true,
      } as Record<string, unknown>,
      multi_alert: {
        _doc: '专项检查：两个互不相干的进程先后各改写一批文件，各自触发一条告警；把每条告警各回滚一次之后与参考副本比较。differing_after_each_rollback = 每回滚一条之后还不一致的文件数（最后一个应为 0）。',
        trials: 2,
        alerts: stat(2, 2, 2),
        files_overwritten: stat(10, 10, 10),
        differing_before_recovery: stat(10, 10, 10),
        differing_after_each_rollback: [[5, 0], [5, 0]],
        alert_scopes: ['job'],
        recovery_errors: 0,
        max_files_lost_after_recovery: 0,
      } as Record<string, unknown>,
      benign: {
        operations_total: 1292,
        workloads: [
          { workload: 'untar', what: '解包', ops: 1234, false_alarm: false, mass_delete_hints: 1, alert_reasons: null, alert_files: null },
          { workload: 'regen-binaries', what: '重新生成二进制', ops: 58, false_alarm: true, mass_delete_hints: 0, alert_reasons: ['理由一', '理由二'], alert_files: 8 },
        ],
      },
      cost: { seqwrite_mib_per_sec: { off: 100, freeze: 101, freeze_over_off: 1.01 }, meta_stat_ops_per_sec: { off: 200, freeze: 190, freeze_over_off: 0.95 }, n: 5 },
    },
    threads: {
      _version: VER,
      _doc: { what: '_par = 8 路并发；“重新挂载后首次访问”的口径；守护进程对自己的线程设置 uclamp.min', freq_mhz: '测量期间每 5 ms 采样一次' },
      cpufreq: { governors: { testgov: 8 } },
      order: ['b1', 'b8', 'p1', 'p8', 'p8@2cpu'],
      rewind: {
        b1: thr(1, 3000, 700, 20000),
        b8: thr(8, 2900, 740, 50000),
        p1: thr(1, 2500, 600, 15000),
        p8: thr(8, 1100, 360, 26000),
        'p8@2cpu': { ...thr(8, 2700, 640, 24000), pinned_cpus: [0, 1] },
      },
      findings: { rewind: { default_config: 'b8', plain_config: 'p8', hint: { seqread_1: { off: 360, on: 740, ratio: 2.056 } }, freq_mhz_single_read: { off: 1100, on: 2900 } } },
    },
    fixes: {
      _doc: '修复前后对照。Guardian 各项的 before 是用“只回滚第一条告警”的旧脚本测的。原始记录在 results/defects/，复现办法见 bench/defects.sh。',
      items: [
        { id: '1', fixed_in: 'T2', what: '恢复后立刻读', before: { version: 'T1', reads: 10000, stale_reads: 400, rounds: 10, rounds_with_stale_reads: 9 }, after: { version: 'T4', reads: 10000, stale_reads: 0, rounds: 10, rounds_with_stale_reads: 0 } },
        { id: '2', fixed_in: 'T3', what: '交错修改后撤销', before: { version: 'T1', seeds: 20, files_with_leftover: 120, files_with_leftover_but_unreported: 60 }, after: { version: 'T5', seeds: 20, files_with_leftover_but_unreported: 0, conflicts_reported: 190 } },
        { id: '5', fixed_in: 'T4', what: '并发回收后崩溃', before: { version: 'T3', rounds: 80, rounds_failed: 2, violations: 30 }, after: { version: 'T5', rounds: 80, rounds_ok: 80, rounds_failed: 0, violations: 0 } },
        { id: '6', fixed_in: 'T5', what: '性能评测的同一批项目', before: { version: 'T4' }, after: { version: 'T5' }, metrics: [{ what: '单路顺序读', unit: 'MiB/s', metric: 'perf.x', before: 300, after: 600, ratio: 2 }] },
        { id: 'guardian:per-file-process', fixed_in: 'T3', what: 'Guardian：每个文件一个新进程', before: { version: 'T2', trials: 3, detected: 0, alerts_per_trial_min: 0, alerts_per_trial_max: 0, files_overwritten_max: 240 }, after: { version: 'T5', trials: 5, detected: 5, alerts_max: 1, files_overwritten_before_denial_median: 5, files_lost_after_recovery: 0 } },
        { id: 'guardian:separate-8', fixed_in: 'T3', what: 'Guardian：8 个互不相干的进程', before: { version: 'T2', trials: 3, detected: 3, alerts_per_trial_min: 8, alerts_per_trial_max: 8, files_overwritten_max: 40 }, after: { version: 'T5', trials: 5, detected: 5, alerts_max: 1, files_overwritten_before_denial_median: 5, files_lost_after_recovery: 0 } },
        { id: 'something-new', fixed_in: 'T9', what: '以后新增的一种条目', before: {}, after: {} },
      ],
    },
    micro: {
      _doc: '内核库的单线程微基准（不经过 FUSE）：写入流水线各阶段的吞吐。',
      size: 268435456,
      reps: 5,
      rows: [
        { id: 'cdc.fastcdc.text', unit: 'MiB/s', values: [1500, 1600, 1700] },
        { id: 'cdc.fastcdc.random', unit: 'MiB/s', values: [1400, 1500] }, // 偶数个：取中间两个的平均
        { id: 'lz4.compress.text', unit: 'MiB/s', values: [310, 290, 300] },
        { id: 'lz4.compress.random', unit: 'MiB/s', values: [5000] },
        { id: 'lz4.ratio.text', unit: 'ratio', values: [1.75] },
        { id: 'lz4.ratio.random', unit: 'ratio', values: [1] },
        { id: 'fs.write.dir.t1.text', unit: 'MiB/s', values: [180, 190, 200] },
        { id: 'fs.write.mem.t1.text', unit: 'MiB/s', values: [9999] }, // 另一个后端：不取
      ],
    },
    realworld: {
      _version: VER,
      _doc: 'untar = 解包源码树（约 8 万个文件）；git = 建库、两次提交、来回 checkout；cargo = 编译一个 48 个模块的工程；sqlite = 两种日志模式下的批量事务；cp = cp -a、grep、rm -rf。',
      all_checks_pass: true as boolean,
      crosscheck_consistent: true as boolean,
      ratios: {
        cargo: { native_secs: 2, passthru_secs: 3, rewind_secs: 4 },
        untar: { native_secs: 10, passthru_secs: 60, rewind_secs: 80 },
        'brand-new': { native_secs: 1, passthru_secs: 1, rewind_secs: 1 },
      },
      daemon_memory: {
        _doc: '这一轮里守护进程的常驻内存（每次负载结束时读一次）。每类对象只有一个守护进程，按顺序跑完全部负载，RewindFS 的历史一直留着：first / last 是按执行顺序的第一次与最后一次。history 是各次负载本身累计产生的操作数与版本数。其中包含块缓存（默认上限 512 MiB）。' as string,
        passthru: { runs: 6, first_mb: 12.4, last_mb: 20.6, min_mb: 12.4, max_mb: 20.6 } as Record<string, number> | undefined,
        rewind: { runs: 6, first_mb: 300.2, last_mb: 900.7, min_mb: 300.2, max_mb: 900.7, history: { operations: 5000, versions: 7000, logical_bytes: 1e9, journal_bytes: 1e6 } },
      } as Record<string, unknown> | undefined,
    },
    // 与上面的数据一致的 headline：转换完会逐项核对
    headline: {
      restore_files: { value: 10000 },
      restore_ms: { value: 50 },
      restore_new_data_bytes: { value: 0 },
      tag_ms: { value: 3 },
      guardian_forms_detected: { value: 1 },
      guardian_max_files_before_denial: { value: 9 },
      guardian_files_lost: { value: 0 },
      guardian_false_alarms: { value: 1 },
      linux5_overall_ratio: { value: 10 },
      linux5_dedup_ratio: { value: 5 },
      difftest_operations: { value: 800 },
      difftest_mismatches: { value: 0 },
      power_loss_points: { value: 50 },
      power_loss_violations: { value: 0 },
      crash_rounds: { value: 10 },
      crash_violations: { value: 0 },
    },
  };
}

describe('convert-results：哪些节可以进页面', () => {
  it('status 不是 complete、也没有声明任何定稿的节：一组都不输出，全部在等', () => {
    const { results, complete, usable, problems } = convert(fixture('partial'));
    expect(complete).toBe(false);
    expect(usable).toEqual([]);
    expect(problems).toEqual([]);
    expect(results.pending).toEqual(['checks', 'fixes', 'timetravel', 'resources', 'space', 'growth', 'guardian', 'throughput', 'micro', 'workloads', 'threads']);
    const r = normalizeResults(results);
    expect([r.checks, r.fixes, r.timetravel, r.resources, r.space, r.growth, r.guardian, r.throughput, r.micro, r.workloads, r.threads].every((g) => g === null)).toBe(true);
  });

  it('按节定稿：声明了的节输出，其余的组列在 pending 里，页面不把它们当示例数据', () => {
    const { results, usable, problems, report } = convert(fixture('partial'), { final: NON_PERF });
    expect(problems).toEqual([]);
    expect(usable).toEqual(['checks', 'timetravel', 'resources', 'space', 'growth', 'guardian']);
    expect(results.pending).toEqual(['fixes', 'throughput', 'micro', 'workloads', 'threads']);
    expect(results.placeholder).toBe(false);
    expect(results.final_sections).toEqual([...NON_PERF].sort());
    // 没定稿的性能数字一个都不能漏进输出
    expect(results.throughput).toBeUndefined();
    expect(results.workloads).toBeUndefined();
    expect(results.threads).toBeUndefined();
    expect(JSON.stringify(results)).not.toContain('TESTDISK');
    expect(report.some((l: string) => l.includes('开销分解：等待数据') && l.includes('perf'))).toBe(true);
    const r = normalizeResults(results);
    expect(r.pending).toEqual(['fixes', 'throughput', 'micro', 'workloads', 'threads']);
    expect(r.placeholder).toBe(false);
    expect(r.provisional).toBeUndefined();
    // 修复前后对照要等全部定稿才放行：没有声明定稿时，一项都不能漏进输出
    expect(results.fixes).toBeUndefined();
    expect(JSON.stringify(results)).not.toContain('恢复后立刻读');
    // micro 单独声明定稿之后才输出
    const withMicro = convert(fixture('partial'), { final: [...NON_PERF, 'micro'] });
    expect(withMicro.usable).toContain('micro');
    expect(withMicro.results.pending).toEqual(['fixes', 'throughput', 'workloads', 'threads']);
  });

  it('声明定稿、但版本戳与当前内核不一致的节：不取用，并作为问题报告', () => {
    const s = fixture('partial');
    s.section_versions.guardian = OLD;
    const { results, problems } = convert(s, { final: NON_PERF });
    expect(results.guardian).toBeUndefined();
    expect(results.pending).toContain('guardian');
    expect(problems.some((p: string) => p.includes('guardian') && p.includes('T9.8'))).toBe(true);
    // status 已经是 complete 时同样要核对版本戳
    const c = fixture('complete');
    c.section_versions.realworld = OLD;
    const done = convert(c);
    expect(done.results.workloads).toBeUndefined();
    expect(done.problems.some((p: string) => p.includes('realworld'))).toBe(true);
  });

  it('测法说明里引用的参数在 summary 的 _doc 里找不到时报告问题（测法变了，说明得跟着改）', () => {
    const s = fixture('complete');
    s.timetravel._doc.what = '每个规模 N：建 N 个 8 KiB 的文本文件。耗时含一次命令行客户端进程的启动（约 3 ms）。';
    s.space._doc.offline = '离线分析：换了一种分区办法。';
    const { problems } = convert(s);
    expect(problems.some((p: string) => p.includes('timetravel') && p.includes('4 KiB'))).toBe(true);
    expect(problems.some((p: string) => p.includes('timetravel') && p.includes('约 3 ms'))).toBe(false);
    expect(problems.filter((p: string) => p.includes('“space”')).length).toBe(3);
    // 撤销涉及的文件比例从数据里算，各规模一致时才写具体的数
    expect(convert(fixture('complete')).results.timetravel.note).toContain('其中 10% 的文件');
    const t = fixture('complete');
    t.timetravel.sizes['1000'].undo.modified_files = 250;
    expect(convert(t).results.timetravel.note).toContain('其中一部分文件');
  });

  it('临时数据：数字照常输出，另带一段说明；status 已经是 complete 时不接受', () => {
    const why = '评测正在新版本上重跑';
    const { results, problems } = convert(fixture('partial'), { final: NON_PERF, provisional: why });
    expect(problems).toEqual([]);
    expect(results.provisional).toBe(why);
    const r = normalizeResults(results);
    expect(r.provisional).toBe(why);
    expect(r.placeholder).toBe(false); // 不是示例数据：结论句里的数字照常显示
    expect(r.checks).not.toBeNull();
    const done = convert(fixture('complete'), { provisional: why });
    expect(done.results.provisional).toBeUndefined();
    expect(done.problems.some((p: string) => p.includes('--provisional'))).toBe(true);
  });

  it('预览（--allow-incomplete）：全部照转，但标成示例数据', () => {
    const { results, usable } = convert(fixture('partial'), { preview: true });
    expect(usable).toHaveLength(11);
    expect(results.placeholder).toBe(true);
    expect(normalizeResults(results).placeholder).toBe(true);
  });

  it('与 summary.headline 对不上时报告问题（防止取错字段）', () => {
    const s = fixture('complete');
    s.headline.restore_ms.value = 51;
    s.headline.guardian_false_alarms.value = 0;
    const { problems } = convert(s);
    expect(problems.some((p: string) => p.includes('headline.restore_ms') && p.includes('51') && p.includes('50'))).toBe(true);
    expect(problems.some((p: string) => p.includes('headline.guardian_false_alarms'))).toBe(true);
    // 一致时没有问题，并在报告里写明核对了几项（headline 里的 restore_files 用来定位是哪个规模，不单独算一项）
    const ok = convert(fixture('complete'));
    expect(ok.problems).toEqual([]);
    expect(ok.report.some((l: string) => /与 summary\.headline 核对：15 \/ 15 项一致/.test(l))).toBe(true);
  });
});

describe('convert-results：各组取对了字段，页面的规整函数一行都不丢', () => {
  const { results, report, complete } = convert(fixture('complete'));
  const r = normalizeResults(results);

  it('环境', () => {
    expect(complete).toBe(true);
    expect(r.placeholder).toBe(false);
    expect(r.pending).toEqual([]);
    expect(r.environment).toMatchObject({
      cpu: '2 × Test X1（8 个逻辑核）',
      memory: '16 GB',
      os: 'TestOS',
      kernel: 'Linux 1.2.3',
      rewindfs: 'T9.9（rewind 0.0.0，git abc1234）',
      disk: 'TESTDISK（ext4）',
    });
    expect(r.environment.notes).toBe('多人共用的机器，没有 root 权限；每个配置重复若干次，取中位数');
    expect(versionLabel('随便一行')).toBe('随便一行');
    // 夹具里的提交号不在对照表里：不给标签
    expect(r.environment.rewindfs_tag).toBeUndefined();
  });

  it('环境：记录里的提交号对应公开仓库的哪个标签；版本串本身照原样保留', () => {
    expect(repoTag('M2.5  rewind 0.1.0  git 5679424  built 2026-12-02 03:10:35\nbinary: stable/bin/rewind')).toBe('m2.5');
    expect(repoTag('M2.4  rewind 0.1.0  git 9a3ce34  built 2026-12-02 01:00:00')).toBe('m2.4');
    expect(repoTag('M2.5  rewind 0.1.0  git 1234567  built 2026-12-02 03:10:35')).toBeUndefined();
    expect(repoTag('随便一行')).toBeUndefined();
    const s = fixture('complete');
    s.rewind_version = 'M2.5  rewind 0.1.0  git 5679424  built 2026-12-02 03:10:35\nbinary: stable/bin/rewind';
    const env = normalizeResults(convert(s).results).environment;
    expect(env.rewindfs).toBe('M2.5（rewind 0.1.0，git 5679424）');
    expect(env.rewindfs_tag).toBe('m2.5');
  });

  it('正确性与崩溃一致性：五项测试，规模、核对次数与各类不一致', () => {
    const rows = r.checks!.rows;
    expect(rows.map((x) => [x.id, x.scale.value, x.scale.unit])).toEqual([
      ['difftest', 800, '步随机操作'],
      ['undotest', 5, '次运行'],
      ['coretest', 6000, '步随机操作'],
      ['powerloss', 50, '个掉电点'],
      ['crash', 10, '轮崩溃后核对'], // 做了核对的回合数，不是总回合数
    ]);
    expect(rows.map(failureTotal)).toEqual([0, 0, 0, 0, 0]);
    const count = (id: string, label: string) => rows.find((x) => x.id === id)!.counts.find((c) => c.label === label);
    expect(count('difftest', '运行通过')).toMatchObject({ value: 4, of: 4 });
    expect(count('difftest', '抽查历史视图')).toMatchObject({ value: 120 });
    expect(count('undotest', '撤销的操作')).toMatchObject({ value: 50 });
    expect(count('undotest', '如实报告的冲突')).toMatchObject({ value: 7 });
    expect(count('crash', '只建立基线、不核对')).toMatchObject({ value: 2 });
    expect(count('crash', '同时在做垃圾回收')).toMatchObject({ value: 7 }); // kill+gc 3 + powerloss+gc 4
    expect(count('crash', '核对已确认的文件')).toMatchObject({ value: 345 });
    expect(count('crash', '负载做的文件操作')).toMatchObject({ value: 900 });
    expect(count('crash', '其中 fsync 成功、记为已确认')).toMatchObject({ value: 800 });
    const crash = rows.find((x) => x.id === 'crash')!;
    expect(crash.detail).toContain('另有 2 个文件停在“写到一半”');
    // 针对测试本身的两类检查也算在“发现的不一致”里（它们不为 0 时，“已确认”的记录不可信）
    expect(crash.failures.map((f) => f.label)).toEqual(['已确认的文件丢失或内容不对', '历史视图读不出来', '未通过的回合', '文件系统消失后负载没有自己停下', '挂载点底下的目录里留下了文件']);
    expect(crash.detail).toContain('针对测试本身');
  });

  it('崩溃测试：没有负载统计的旧数据照样能转；针对测试本身的检查不为 0 时如实计入，且不影响与 headline 的核对', () => {
    const old = fixture('complete');
    for (const k of ['load_operations', 'load_acknowledged', 'loads_killed_by_harness', 'rounds_with_files_under_mountpoint']) delete old.crash.total[k];
    const a = normalizeResults(convert(old).results).checks!.rows.find((x) => x.id === 'crash')!;
    expect(a.counts.some((c) => c.label.includes('负载'))).toBe(false);
    expect(a.failures).toHaveLength(3);
    expect(a.detail).not.toContain('针对测试本身');
    const bad = fixture('complete');
    bad.crash.total.loads_killed_by_harness = 2;
    const out = convert(bad);
    expect(out.problems).toEqual([]); // headline.crash_violations 对的是 crash.total.violations 这一项
    expect(failureTotal(normalizeResults(out.results).checks!.rows.find((x) => x.id === 'crash')!)).toBe(2);
  });

  it('不一致不为 0 时如实相加（“总数 − 通过数”也算）', () => {
    const s = fixture('complete');
    s.correctness.difftest.runs_passed = 3;
    s.correctness.difftest.tree_differences = 2;
    s.coretest.power_loss_lost_acknowledged = 1;
    s.headline.difftest_mismatches.value = 3;
    s.headline.power_loss_violations.value = 1;
    const out = convert(s);
    expect(out.problems).toEqual([]);
    const rows = normalizeResults(out.results).checks!.rows;
    expect(failureTotal(rows.find((x) => x.id === 'difftest')!)).toBe(3);
    expect(failureTotal(rows.find((x) => x.id === 'powerloss')!)).toBe(1);
  });

  it('时间旅行：各取中位数，按规模从小到大', () => {
    expect(r.timetravel!.rows).toEqual([
      { files: 1000, tag_ms: 3, restore_ms: 5, restore_new_data_bytes: 0, restore_files_per_sec: 6000, undo_ms: 2, undo_files: 100, diff_ms: 1, diff_changes: 100, restore_one_ms: 4 },
      { files: 10000, tag_ms: 3, restore_ms: 50, restore_new_data_bytes: 0, restore_files_per_sec: 7000, undo_ms: 20, undo_files: 1000, diff_ms: 9, diff_changes: 1000, restore_one_ms: 4 },
    ]);
  });

  it('资源开销：resources 与 timetravel 两节按文件数对齐；遍历取第二遍', () => {
    expect(r.resources!.rss_bytes_per_file).toBe(1700);
    expect(r.resources!.rows[1]).toEqual({
      files: 10000,
      versions_after_build: 30000,
      rss_mb_after_build: 24,
      journal_bytes_after_build: 20000,
      rss_mb_after_rounds: 100,
      versions_after_rounds: 120000,
      mount_clean_secs: 0.2,
      mount_kill9_secs: 0.3,
      walk_live_warm_secs: 0.5,
      walk_history_warm_secs: 0.6,
    });
  });

  it('资源开销：说明里的块缓存上限取自 summary 的说明文字，不写死在脚本里', () => {
    expect(results.resources.note).toContain('（块缓存默认上限 512 MiB）');
    // summary 的说明改了，页面的说明跟着改
    const other = fixture('complete');
    other.resources._doc = '元数据全部常驻内存。块缓存默认上限 384 MiB（--cache-mb），所以这是上界。';
    (other.realworld.daemon_memory as { _doc: string })._doc = (other.realworld.daemon_memory as { _doc: string })._doc.replace('512 MiB', '384 MiB');
    const moved = convert(other);
    expect(moved.problems).toEqual([]);
    expect(moved.results.resources.note).toContain('（块缓存默认上限 384 MiB）');
    expect(moved.results.workloads.daemon_memory.cache_limit_mb).toBe(384);
    // 说明里没有这句话：算问题，不猜一个数
    const gone = fixture('complete');
    gone.resources._doc = '元数据全部常驻内存。';
    const out = convert(gone);
    expect(out.problems.some((p: string) => p.includes('resources') && p.includes('块缓存默认上限'))).toBe(true);
    expect(out.results.resources.note).not.toContain('块缓存默认上限');
    // 两节的说明写得不一样：算问题
    const split = fixture('complete');
    split.resources._doc = '块缓存默认上限 256 MiB。';
    expect(convert(split).problems.some((p: string) => p.includes('写得不一样') && p.includes('256') && p.includes('512'))).toBe(true);
  });

  it('分块方式：每份语料带全部方式；比率由页面从字节数算', () => {
    const sp = r.space!;
    expect(sp.rows).toHaveLength(1); // 缺 fastcdc 的语料、没列入的语料都不输出
    expect(report.some((l: string) => l.includes('tokio') && l.includes('缺 fastcdc'))).toBe(true);
    expect(report.some((l: string) => l.includes('brand-new') && l.includes('SPACE_CORPORA'))).toBe(true);
    const row = sp.rows[0];
    expect(row).toMatchObject({ id: 'linux', kind: 'tree', detail: '测试语料 A', versions: 5, logical_bytes: 1000 });
    // 只输出语料里实际测过的方式，顺序固定；不分区的 FastCDC 只进表格
    expect(sp.methods.map((m) => [m.id, !!m.focus, !!m.table_only])).toEqual([
      ['wholefile', false, false],
      ['fixed4k', false, false],
      ['fastcdc', true, false],
      ['fastcdc-noregion', false, true],
    ]);
    expect(spaceRatios(row, 'fastcdc')).toEqual({ dedup: 5, compression: 2, overall: 10 });
    expect(spaceRatios(row, 'fixed4k')).toEqual({ dedup: 2, compression: 2, overall: 4 });
    expect(spaceRatios(row, 'wholefile')).toEqual({ dedup: 1, compression: 2, overall: 2 });
    expect(spaceRatios(row, 'fixed64k')).toEqual({ dedup: null, compression: null, overall: null }); // 没测的方式
  });

  it('各方式的逻辑大小不一致时报告问题', () => {
    const s = fixture('complete');
    s.space.offline.linux.methods.fixed4k.logical_bytes = 999;
    expect(convert(s).problems.some((p: string) => p.includes('logical_bytes'))).toBe(true);
  });

  it('逐版本增长：每个版本一个点', () => {
    const g = r.growth!;
    expect(g.rows.map((x) => [x.id, x.chart, x.points.length, x.versions_total, x.files_live, x.live_over_offline])).toEqual([
      ['linux', true, 2, 44, 11, 1],
      ['tokio', false, 1, 3, 2, null],
    ]);
    expect(g.rows[0].points[1]).toEqual({ version: 'v2', logical_bytes: 1000, unique_bytes: 200, stored_bytes: 100, store_bytes: 160 });
  });

  it('Guardian：每种写法一行；没拦住的、不是每次都拦住的照样列出', () => {
    const f = r.guardian!.forms;
    expect(f.map((x) => [x.id, x.label, x.detected, x.trials])).toEqual([
      ['inplace', '原地整体覆写', 5, 5],
      ['paced-1-per-10s', '每 10 秒 1 个文件', 0, 2],
      ['some-new-form', '以后新增的写法', 3, 4], // 没有预设显示名的写法用 summary 里的说明
    ]);
    expect(f[0]).toMatchObject({ detail: '原地整体覆写，一个进程', files_available: 240, files_before_denial: { median: 5, min: 5, max: 5 }, ms_to_denial: { median: 3 }, alert_scopes: [{ scope: 'job', trials: 5 }], alerts_max: 1, recovery: ['guardian.rollback'], files_lost: 0 });
    // 没拦住：没有“拦住之前”的数字、没有冻结范围；被改写的文件数在 files_overwritten 里
    expect(f[1]).toMatchObject({ files_before_denial: null, ms_to_denial: null, alert_scopes: [], alerts_max: 0, recovery: ['restore'], files_overwritten: { median: 8 }, files_lost: 0 });
    expect(f[2].files_before_denial).toEqual({ median: 6, min: 4, max: 9 });
    // 几次试验的告警落在不同的层：逐层列出，按次数从多到少；一次试验里出现过不止一条告警
    expect(f[2].alert_scopes).toEqual([{ scope: 'enclosing-job', trials: 2 }, { scope: 'job', trials: 1 }]);
    expect(f[2].alerts_max).toBe(2);
    expect(report.some((l: string) => l.includes('3 种写法（2 种不是每次都拦住）') && l.includes('1 种误报') && l.includes('专项检查 2 次试验'))).toBe(true);
  });

  it('Guardian：更早的数据只有 alert_scope（字符串或列表），没有次数', () => {
    const s = fixture('complete');
    for (const f of s.guardian.detect.forms as Record<string, unknown>[]) delete f.alert_scope_counts;
    const f = normalizeResults(convert(s).results).guardian!.forms;
    expect(f[0].alert_scopes).toEqual([{ scope: 'job', trials: null }]);
    expect(f[1].alert_scopes).toEqual([]);
    expect(f[2].alert_scopes).toEqual([{ scope: 'job', trials: null }, { scope: 'enclosing-job', trials: null }]);
  });

  it('Guardian：两字节文件头盲区的专项检查', () => {
    expect(r.guardian!.weak_signature).toEqual({
      files: 8000,
      unflagged: 12,
      predicted: 12,
      same_set: true,
      kinds: [
        { kind: 'zlib-header', count: 7 },
        { kind: 'mp3-frame-sync', count: 5 },
      ],
    });
    const none = fixture('complete') as Record<string, any>;
    delete none.guardian.weak_signature;
    expect(normalizeResults(convert(none).results).guardian!.weak_signature).toBeNull();
    // 预测的与实际的不是同一批文件：如实带出，页面就不说“一个不差”
    const off = fixture('complete');
    off.guardian.weak_signature.unflagged_equals_predicted = false;
    expect(normalizeResults(convert(off).results).guardian!.weak_signature!.same_set).toBe(false);
  });

  it('Guardian：多条告警逐条回滚的专项检查', () => {
    expect(r.guardian!.multi_alert).toEqual({
      trials: 2,
      alerts: { median: 2, min: 2, max: 2 },
      differing_before: { median: 10, min: 10, max: 10 },
      after_each_rollback: [[5, 0], [5, 0]],
      files_lost_max: 0,
    });
    // 没做这项检查：为 null
    const none = fixture('complete') as Record<string, any>;
    delete none.guardian.multi_alert;
    expect(normalizeResults(convert(none).results).guardian!.multi_alert).toBeNull();
    // 页面上那段说明引用的口径在 _doc 里找不到时报告问题
    const changed = fixture('complete');
    changed.guardian.multi_alert._doc = '换了做法';
    expect(convert(changed).problems.filter((p: string) => p.includes('guardian.multi_alert')).length).toBe(3);
  });

  it('Guardian：良性负载的误报、批量删除提示与理由；开关对比只带比值', () => {
    const g = r.guardian!;
    expect(g.benign_ops_total).toBe(1292);
    expect(g.benign[0]).toEqual({ id: 'untar', label: '解包内核源码树', detail: '解包', ops: 1234, false_alarm: false, mass_delete_hints: 1, alert_files: null, alert_reasons: [] });
    expect(g.benign[1]).toMatchObject({ id: 'regen-binaries', false_alarm: true, mass_delete_hints: 0, alert_files: 8, alert_reasons: ['理由一', '理由二'] });
    expect(g.cost).toEqual([
      { id: 'seqwrite_mib_per_sec', label: '顺序写', on_over_off: 1.01 },
      { id: 'meta_stat_ops_per_sec', label: 'stat', on_over_off: 0.95 },
    ]);
    expect(g.cost_reps).toBe(5);
    // 绝对吞吐属于性能数字，不随 Guardian 一组带出去
    expect(JSON.stringify(results.guardian)).not.toMatch(/"off"|"freeze"/);
  });

  it('开销分解：按 PERF_OVERVIEW 从 metrics 里取，每类对象一条；分内存组与磁盘组', () => {
    const tp = r.throughput!;
    const row = (backend: string, id: string) => tp.backends.find((b) => b.id === backend)!.rows.find((x) => x.id === id)!;
    expect(tp.backends.map((b) => [b.id, b.label, b.rows.map((x) => x.id)])).toEqual([
      ['tmpfs', '内存组', ['seq_write', 'seq_read', 'rand_write', 'rand_write_sync', 'meta_stat']],
      ['nvme', '磁盘组', ['seq_read']],
    ]);
    // “结束时 fsync 一次”与“每次写都 fsync”是两行，各取各的指标
    expect(row('tmpfs', 'rand_write').values).toEqual({ native: 700000, passthrough: 50000, rewindfs: 10000 });
    expect(row('tmpfs', 'rand_write_sync')).toMatchObject({ label: '随机写，每次都 fsync', values: { native: 600000, passthrough: 30000, rewindfs: 2000 } });
    expect(row('tmpfs', 'seq_write')).toMatchObject({ unit: 'MiB/s', values: { native: 2000, passthrough: 400, rewindfs: 200 } }); // 1 MiB 那一条，而不是 4k 那一条
    // 顺序读的缓存口径随对象而不同：内存组——原生 reopen、FUSE remount；磁盘组——都是 cold。口径写进这一行的说明
    expect(row('tmpfs', 'seq_read').values).toEqual({ native: 5000, passthrough: 1000, rewindfs: 500 });
    expect(row('tmpfs', 'seq_read').detail).toContain('重新挂载后第一次读');
    expect(row('nvme', 'seq_read').values).toEqual({ native: 1000, passthrough: 800, rewindfs: 600 });
    expect(row('nvme', 'seq_read').detail).toContain('冷缓存');
    // 没测的值是 null；原生或透传缺了就不成一行
    expect(row('tmpfs', 'meta_stat').values).toEqual({ native: 9000, passthrough: 5000, rewindfs: null });
    expect(report.some((l: string) => l.includes('stat') && l.includes('RewindFS 还没有数字'))).toBe(true);
    expect(report.some((l: string) => l.includes('内存组') && l.includes('rename') && l.includes('未输出'))).toBe(true);
    expect(results.throughput.note).toContain('写吞吐计入全部时间');
  });

  it('开销分解的算法：减速倍数，以及多花的时间里 FUSE 机制占多少', () => {
    const row = (native: number | null, passthrough: number | null, rewindfs: number | null): ComparisonRow => ({ id: 'x', label: 'x', unit: 'ops/s', values: { native, passthrough, rewindfs } });
    // 吞吐 100 / 20 / 10：每次操作耗时 0.01 / 0.05 / 0.1 → FUSE 多花 0.04，RewindFS 再多花 0.05
    const a = overhead(row(100, 20, 10));
    expect(a.fuse).toBe(5);
    expect(a.total).toBe(10);
    expect(a.own).toBe(2);
    expect(a.fuseShare).toBeCloseTo(0.04 / 0.09, 10);
    // RewindFS 比透传还快：多花的时间都算在 FUSE 机制上
    const b = overhead(row(100, 10, 20));
    expect(b.own).toBe(0.5);
    expect(b.fuseShare).toBe(1);
    // RewindFS 不比原生慢：没有“多花的时间”
    expect(overhead(row(100, 50, 100)).fuseShare).toBeNull();
    // RewindFS 没测
    expect(overhead(row(100, 50, null))).toEqual({ fuse: 2, total: null, own: null, fuseShare: null });
  });

  it('线程数 × 调度提示：三个量，各分提示开 / 关两组；绑核对照单独带出', () => {
    const th = r.threads!;
    expect(th.panels.map((p) => [p.id, p.unit])).toEqual([
      ['freq', 'MHz'],
      ['seqread_1', 'MiB/s'],
      ['randread_par', 'IOPS'],
    ]);
    expect(th.panels[0].on).toEqual([{ workers: 1, value: 3000 }, { workers: 8, value: 2900 }]);
    expect(th.panels[0].off).toEqual([{ workers: 1, value: 2500 }, { workers: 8, value: 1100 }]);
    expect(th.panels[1].on[1]).toEqual({ workers: 8, value: 740 }); // 取中位数
    expect(th.panels[2].control).toEqual({ workers: 8, cpus: 2, value: 24000 });
    expect(th.workers_default).toBe(8);
    expect(th.governors).toEqual(['testgov']);
    expect(th.hint).toEqual({ freq_mhz: { off: 1100, on: 2900 }, seqread: { off: 360, on: 740, unit: 'MiB/s' } });
    // 说明文字引用的口径在 _doc 里找不到时报告问题
    const s = fixture('complete');
    s.threads._doc.what = '换了口径';
    expect(convert(s).problems.filter((p: string) => p.includes('“threads”')).length).toBe(3);
  });

  it('修复前后对照：每项两边各取最要紧的那个数；Guardian 的“修复之前”只说告警条数与被改写的文件数', () => {
    const items = r.fixes!.items;
    expect(items.map((x) => [x.id, x.tag, x.fixed_in])).toEqual([
      ['1', '#1', 'T2'],
      ['2', '#2', 'T3'],
      ['5', '#5', 'T4'],
      ['6', '#6', 'T5'],
      ['guardian:per-file-process', 'Guardian', 'T3'],
      ['guardian:separate-8', 'Guardian', 'T3'],
    ]);
    expect(report.some((l: string) => l.includes('something-new') && l.includes('未输出'))).toBe(true);
    expect(items[0].before).toEqual({ version: 'T1', value: 400, unit: '次读到恢复之前的内容', detail: '10000 次读，10 轮里 9 轮出现' });
    expect(items[0].after).toMatchObject({ version: 'T4', value: 0 });
    expect(items[1].before).toMatchObject({ value: 60, detail: '20 个种子，有残留的文件共 120 个' });
    expect(items[1].after).toMatchObject({ value: 0, detail: '20 个种子，如实报告的冲突 190 处' });
    expect(items[2].before).toMatchObject({ value: 30, detail: '80 轮里 2 轮核对失败' });
    expect(items[2].after).toMatchObject({ value: 0, detail: '80 / 80 轮核对通过' });
    // 性能类的修复：没有“一个最要紧的数”，列出指标的之前与之后
    expect(items[3].before.value).toBeNull();
    expect(items[3].metrics).toEqual([{ what: '单路顺序读', unit: 'MiB/s', before: 300, after: 600 }]);
    // Guardian：名字去掉前缀；没有告警的写“全部被改写”，各自为战的写“之后才全部停下”——都不写“恢复后丢失”
    expect(items[4]).toMatchObject({ what: '每个文件一个新进程', before: { value: 240, unit: '个文件全部被改写', detail: '3 次试验都没有告警（事后 restore 可以全部找回）' } });
    expect(items[5].before).toEqual({ version: 'T2', value: 40, unit: '个文件被改写之后才全部停下', detail: '3 / 3 次告警，但各个进程各自为战：每次试验 8 条告警' });
    expect(items[5].after).toEqual({ version: 'T5', value: 5, unit: '个文件处被拦住', detail: '5 / 5 次被拦住，每次试验至多 1 条告警，恢复后丢失 0 个' });
    for (const it of items) expect(`${it.before.unit}${it.before.detail ?? ''}`).not.toMatch(/恢复后丢失/);
  });

  it('写入流水线：按 MICRO_ROWS 取行，各次重复取中位数；summary 里没有的行不输出', () => {
    const mc = r.micro!;
    expect(mc.patterns.map((p) => p.id)).toEqual(['text', 'random']);
    expect(mc.rows.map((x) => [x.id, !!x.stage, x.values])).toEqual([
      ['cdc', true, { text: 1600, random: 1450 }],
      ['lz4', true, { text: 300, random: 5000 }],
      ['write1', false, { text: 190, random: null }], // 取的是 dir 后端那一行，不是 mem 那一行
    ]);
    expect(report.some((l: string) => l.includes('BLAKE3') && l.includes('未输出'))).toBe(true);
    expect(results.micro.note).toContain('每项处理 256 MiB 数据');
    // 压缩率是结果，不是测法：作为数据交给页面（页面写在这一块的正文里），不拼进“怎么测的”
    expect(results.micro.note).not.toContain('压缩率');
    expect(r.micro!.lz4_ratio).toEqual([
      { id: 'text', label: '文本数据', ratio: 1.75 },
      { id: 'random', label: '随机数据', ratio: 1 },
    ]);
  });

  it('真实负载：按 WORKLOADS 的顺序；多出来的负载不输出，但在报告里提一句', () => {
    expect(r.workloads!.rows.map((x) => [x.id, x.unit, x.values.rewindfs])).toEqual([
      ['untar', 's', 80],
      ['cargo', 's', 4],
    ]);
    expect(report.some((l: string) => l.includes('brand-new') && l.includes('WORKLOADS'))).toBe(true);
    // 全部检查项通过时才标 consistent（页面据此在图下写“这同时是兼容性测试……三类对象完全一致”）；有没通过的检查项时报告问题
    expect(results.workloads.consistent).toBe(true);
    expect(r.workloads!.consistent).toBe(true);
    expect(results.workloads.note).not.toContain('完全一致'); // 结论不放在“怎么测的”里
    const bad = fixture('complete');
    bad.realworld.crosscheck_consistent = false;
    const out = convert(bad);
    expect(out.results.workloads.consistent).toBe(false);
    expect(normalizeResults(out.results).workloads!.consistent).toBe(false);
    expect(out.problems.some((p: string) => p.includes('真实负载'))).toBe(true);
  });

  it('真实负载：这一轮里守护进程的常驻内存照样取（不利的数字不藏）', () => {
    expect(r.workloads!.daemon_memory).toEqual({
      runs: 6,
      rewindfs: { first_mb: 300.2, last_mb: 900.7 },
      passthrough: { min_mb: 12.4, max_mb: 20.6 },
      operations: 5000,
      versions: 7000,
      cache_limit_mb: 512,
    });
    expect(report.some((l: string) => l.includes('守护进程的常驻内存') && l.includes('300.2') && l.includes('900.7'))).toBe(true);
    // 没有透传对照组的数：只是不写那半句
    const noPt = fixture('complete');
    (noPt.realworld.daemon_memory as Record<string, unknown>).passthru = undefined;
    const a = convert(noPt);
    expect(a.problems).toEqual([]);
    expect(normalizeResults(a.results).workloads!.daemon_memory!.passthrough).toBeNull();
    // 汇总里没有这一项（旧的汇总）：这一组照常输出，只是没有这一段；报告里提一句
    const old = fixture('complete');
    old.realworld.daemon_memory = undefined;
    const b = convert(old);
    expect(b.problems).toEqual([]);
    expect(b.results.workloads.daemon_memory).toBeUndefined();
    expect(normalizeResults(b.results).workloads!.daemon_memory).toBeNull();
    expect(b.report.some((l: string) => l.includes('daemon_memory') && l.includes('没有数据'))).toBe(true);
    // 测法变了（说明里找不到页面那段话依据的写法）：算问题
    const changed = fixture('complete');
    (changed.realworld.daemon_memory as { _doc: string })._doc = '守护进程的峰值内存。其中包含块缓存（默认上限 512 MiB）。';
    expect(convert(changed).problems.some((p: string) => p.includes('realworld.daemon_memory') && p.includes('历史一直留着'))).toBe(true);
  });

  it('summary 里没有的组不输出，也不算“在等”：页面显示“没有测”', () => {
    const s = fixture('complete') as Record<string, unknown>;
    delete s.space;
    delete s.guardian;
    delete s.threads;
    delete s.fixes;
    delete s.micro;
    s.metrics = [];
    const out = convert(s);
    const n = normalizeResults(out.results);
    expect([n.throughput, n.space, n.growth, n.guardian, n.threads, n.fixes, n.micro]).toEqual([null, null, null, null, null, null, null]);
    expect(n.pending).toEqual([]);
    expect(n.timetravel).not.toBeNull();
    expect(n.workloads).not.toBeNull();
  });
});

describe('normalizeResults：坏数据不让页面崩', () => {
  it('不是对象、字段类型不对：对应的组为 null', () => {
    const n = normalizeResults({ placeholder: false, pending: ['throughput', 'nonsense', 'checks'], checks: { rows: [{ label: 'x', scale: { value: 1, unit: 'u' }, counts: [], failures: [] }] }, space: 'oops', timetravel: { rows: [{ files: 'many' }] } });
    expect(n.space).toBeNull();
    expect(n.timetravel).toBeNull();
    expect(n.checks!.rows).toHaveLength(1);
    // pending 里：不认识的键丢掉；已经有数据的组不算在等
    expect(n.pending).toEqual(['throughput']);
    // 一项计数都没有：不能把“没数据”当成 0
    expect(failureTotal(n.checks!.rows[0])).toBeNull();
    expect(normalizeResults(null).placeholder).toBe(true);
  });
});

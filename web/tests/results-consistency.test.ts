/**
 * 仓库里的 src/data/results.json 必须就是转换脚本从 bench/results/summary.json 生成的那一份：
 * 手改过，或者评测汇总更新后忘了重新转换，这里就不过。
 * 另把“开销分解”的行与评测报告总览图的数据（bench/figures/data/perf-overview-*.csv）逐行比对：页面与报告取的是同一批数。
 *
 * 评测结果不在手边时（比如只拿到 web/ 这个目录）这些检查跳过。
 */
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
// @ts-expect-error —— 这是一个没有类型声明的 Node 脚本
import { convert } from '../scripts/convert-results.mjs';
import committed from '../src/data/results.json';
import { normalizeResults } from '../src/data/results';

const at = (rel: string) => fileURLToPath(new URL(rel, import.meta.url));
const SUMMARY = at('../../bench/results/summary.json');
const summary = existsSync(SUMMARY) ? JSON.parse(readFileSync(SUMMARY, 'utf8')) : null;
// 只有定稿的汇总才比对：没定稿时 results.json 是按节取用的，命令行选项不同，结果自然不同
const final = summary?.status === 'complete';

describe('仓库里的 results.json 与评测汇总一致', () => {
  (final ? it : it.skip)('把 summary.json 重新转换一遍，与仓库里的文件逐字段相同', () => {
    const { results, problems } = convert(summary);
    expect(problems).toEqual([]);
    // 转换结果里值为 undefined 的键写文件时会被丢掉：先过一遍 JSON 再比
    expect(JSON.parse(JSON.stringify(results))).toEqual(committed);
  });

  (final ? it : it.skip)('发布版的数据是全部定稿的：没有等待中的组，不是临时数据或示例数据', () => {
    const r = normalizeResults(committed);
    expect(r.placeholder).toBe(false);
    expect(r.provisional).toBeUndefined();
    expect(r.pending).toEqual([]);
    for (const key of ['checks', 'fixes', 'timetravel', 'resources', 'space', 'growth', 'guardian', 'throughput', 'micro', 'workloads', 'threads'] as const) {
      expect(r[key], key).not.toBeNull();
    }
  });

  for (const backend of ['tmpfs', 'nvme']) {
    const csvPath = at(`../../bench/figures/data/perf-overview-${backend}.csv`);
    (final && existsSync(csvPath) ? it : it.skip)(`开销分解（${backend}）与评测报告总览图的数据逐行相同`, () => {
      // CSV：op,native,passthru,rewind,…（第一行是表头，可能带 BOM）
      const csv = readFileSync(csvPath, 'utf8')
        .replace(/^\uFEFF/, '')
        .trim()
        .split(/\r?\n/)
        .slice(1)
        .map((line) => line.split(',').slice(1, 4).map(Number));
      // 页面比总览图多画一行“每次都 fsync 的随机写”（它在报告的表里，不在图里）
      const rows = normalizeResults(committed)
        .throughput!.backends.find((b) => b.id === backend)!
        .rows.filter((x) => x.id !== 'rand_write_sync');
      expect(rows.length).toBe(csv.length);
      rows.forEach((row, i) => {
        expect([row.values.native, row.values.passthrough, row.values.rewindfs], row.label).toEqual(csv[i]);
      });
    });
  }
});

/**
 * 逐版本增长：一个版本接一个版本写进挂载点，逻辑大小、去重之后、数据目录实际占用各自怎么涨。
 * 每份语料一张小图，共用同一条纵轴（斜率可以直接比）；横轴是版本的先后（第 1 版 … 第 N 版）。
 */
import type { GrowthGroup, GrowthRow } from '../../../data/results';
import { fmtBytes, fmtNum, fmtRatio } from '../../../lib/format';
import { LineChart, type LineSeries } from './LineChart';
import { DataTable } from './kit';

const GIB = 1024 ** 3;

export const GROWTH_COLORS = {
  logical: 'var(--ev-ctx-1)',
  unique: 'var(--cyan)',
  store: 'var(--primary)',
} as const;

export const GROWTH_LEGEND = [
  { label: '写入的逻辑大小', color: GROWTH_COLORS.logical, shape: 'line' as const, note: '每个版本整份保存要占的空间' },
  { label: '去重之后', color: GROWTH_COLORS.unique, shape: 'line' as const },
  { label: '数据目录实际占用', color: GROWTH_COLORS.store, shape: 'line' as const, note: '再经 LZ4，加上日志与索引' },
];

/** 画进图里的语料 */
export const chartRows = (g: GrowthGroup): GrowthRow[] => {
  const picked = g.rows.filter((r) => r.chart);
  return picked.length ? picked : g.rows.slice(0, 1);
};

function seriesOf(row: GrowthRow): LineSeries[] {
  const line = (id: string, label: string, color: string, pick: (i: number) => number | null): LineSeries => ({
    id,
    label,
    color,
    points: row.points.flatMap((_, i) => {
      const v = pick(i);
      return v != null && v > 0 ? [{ x: i + 1, y: v / GIB }] : [];
    }),
  });
  return [
    line('logical', '逻辑大小', GROWTH_COLORS.logical, (i) => row.points[i].logical_bytes),
    line('unique', '去重之后', GROWTH_COLORS.unique, (i) => row.points[i].unique_bytes),
    line('store', '数据目录', GROWTH_COLORS.store, (i) => row.points[i].store_bytes),
  ].filter((s) => s.points.length > 0);
}

export function GrowthCharts({ group }: { group: GrowthGroup }) {
  const rows = chartRows(group);
  // 几张小图共用纵轴：上限取到整 GiB
  const top = Math.max(0, ...rows.flatMap((r) => r.points.map((p) => p.logical_bytes ?? 0)));
  const yMax = Math.max(1, Math.ceil(top / GIB));
  return (
    <div class="ev-growth">
      {rows.map((r) => (
        <div class="ev-growth__pane" key={r.id}>
          <h4 class="ev-growth__name">
            {r.label}
            {r.detail && <span>{r.detail}</span>}
          </h4>
          <LineChart
            series={seriesOf(r)}
            xLabel="写进去的版本"
            hideXLabel
            yLabel="累计字节数"
            xTicks={r.points.map((_, i) => ({ value: i + 1, label: `第 ${i + 1} 版` }))}
            fmtX={(x) => `第 ${x} 版${r.points[x - 1] ? `（${r.points[x - 1].version}）` : ''}`}
            fmtY={(y) => fmtBytes(y * GIB)}
            fmtYTick={(y) => (y === 0 ? '0' : `${y} GiB`)}
            yMax={yMax}
            height={232}
          />
        </div>
      ))}
    </div>
  );
}

/** 表格视图：每份语料写完最后一版时的数字（包括没画进图里的那几份）。 */
export function GrowthTable({ group }: { group: GrowthGroup }) {
  const last = (r: GrowthRow) => r.points[r.points.length - 1];
  const bytes = (v: number | null | undefined) => (v != null ? fmtBytes(v) : '—');
  const ratio = (a: number | null | undefined, b: number | null | undefined) => (a != null && b != null && b > 0 ? fmtRatio(a / b) : '—');
  return (
    <DataTable<GrowthRow>
      caption="挂载之后的实测：写完最后一个版本时"
      rows={group.rows}
      cols={[
        { label: '语料', cell: (r) => r.label },
        { label: '写入的版本', num: true, cell: (r) => String(r.points.length) },
        { label: '逻辑大小', num: true, cell: (r) => bytes(last(r)?.logical_bytes) },
        { label: '去重之后', num: true, cell: (r) => bytes(last(r)?.unique_bytes) },
        { label: '再经 LZ4', num: true, cell: (r) => bytes(last(r)?.stored_bytes) },
        { label: '数据目录合计', num: true, cell: (r) => bytes(last(r)?.store_bytes) },
        { label: '逻辑 ÷ 数据目录', num: true, cell: (r) => ratio(last(r)?.logical_bytes, last(r)?.store_bytes) },
        { label: '累计版本数', num: true, cell: (r) => (r.versions_total != null ? fmtNum(r.versions_total) : '—') },
        { label: '去重后 ÷ 离线分析', num: true, cell: (r) => (r.live_over_offline != null ? r.live_over_offline.toFixed(4) : '—') },
      ]}
    />
  );
}

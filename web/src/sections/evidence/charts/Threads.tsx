/**
 * 线程数 × 调度提示的对照实验：每个量一张小折线图（各用各的纵轴，单位不同），
 * 横轴是 FUSE 事件循环的线程数，两条线分别是“调度提示开”和“调度提示关”。
 * 绑核对照（提示关、线程数不变，只把守护进程绑在少数几个核上）不画进图里，在表格视图里单独一行。
 */
import type { ThreadsGroup, ThreadsPanel } from '../../../data/results';
import { fmtCompact, fmtNum } from '../../../lib/format';
import { LineChart, type LineSeries } from './LineChart';
import { DataTable } from './kit';

export const THREADS_COLORS = {
  on: 'var(--primary)',
  off: 'var(--ev-ctx-1)',
} as const;

export const THREADS_LEGEND = [
  { label: '调度提示开', color: THREADS_COLORS.on, shape: 'line' as const, note: '现在的默认行为' },
  { label: '调度提示关', color: THREADS_COLORS.off, shape: 'line' as const, note: '此前的行为' },
];

/** 单位 → 读数的写法 */
function formatter(unit: string): { value: (v: number) => string; tick: (v: number) => string } {
  if (unit === 'IOPS') return { value: (v) => `${fmtCompact(v)} 次/秒`, tick: (v) => (v === 0 ? '0' : fmtCompact(v)) };
  return { value: (v) => `${fmtNum(v)} ${unit}`.trim(), tick: (v) => fmtNum(v) };
}
const unitLabel = (unit: string) => (unit === 'IOPS' ? '次/秒' : unit);

/** 这组实验里出现过的线程数（从小到大）。 */
export function workerCounts(group: ThreadsGroup): number[] {
  return [...new Set(group.panels.flatMap((p) => [...p.on, ...p.off].map((q) => q.workers)))].sort((a, b) => a - b);
}

export function ThreadsPanels({ group }: { group: ThreadsGroup }) {
  const workers = workerCounts(group);
  // 线程数是 1、2、4、8、16 这样的档位：按档位等距排开
  const xOf = (w: number) => workers.indexOf(w) + 1;
  const xTicks = workers.map((w, i) => ({ value: i + 1, label: w === group.default_workers ? `${w}（默认）` : String(w) }));
  const series = (p: ThreadsPanel): LineSeries[] =>
    [
      { id: 'on', label: '提示开', color: THREADS_COLORS.on, pts: p.on },
      { id: 'off', label: '提示关', color: THREADS_COLORS.off, pts: p.off },
    ]
      .map((s) => ({ id: s.id, label: s.label, color: s.color, points: s.pts.flatMap((q) => (q.value != null && q.value > 0 ? [{ x: xOf(q.workers), y: q.value }] : [])) }))
      .filter((s) => s.points.length > 0);
  return (
    <div class="ev-th">
      {group.panels.map((p, i) => {
        const f = formatter(p.unit);
        return (
          <div class="ev-th__pane" key={p.id}>
            <h4 class="ev-th__name">
              {p.label}
              {p.unit && <span>{unitLabel(p.unit)}</span>}
            </h4>
            <LineChart
              series={series(p)}
              xLabel="FUSE 事件循环的线程数"
              hideXLabel={i < group.panels.length - 1}
              yLabel={p.label}
              hideYLabel
              xTicks={xTicks}
              fmtX={(x) => `${workers[x - 1]} 个线程`}
              fmtY={f.value}
              fmtYTick={f.tick}
              forceLinear
              markX={group.default_workers != null && workers.includes(group.default_workers) ? xOf(group.default_workers) : undefined}
              height={i < group.panels.length - 1 ? 176 : 194}
            />
          </div>
        );
      })}
    </div>
  );
}

interface FlatRow {
  hint: string;
  workers: string;
  values: (number | null)[];
}

/** 表格视图：每种配置一行，每个量一列；绑核对照单独一行。 */
export function ThreadsTable({ group }: { group: ThreadsGroup }) {
  const workers = workerCounts(group);
  const at = (pts: { workers: number; value: number | null }[], w: number) => pts.find((q) => q.workers === w)?.value ?? null;
  const rows: FlatRow[] = [
    ...workers.map((w) => ({ hint: '开', workers: String(w), values: group.panels.map((p) => at(p.on, w)) })),
    ...workers.map((w) => ({ hint: '关', workers: String(w), values: group.panels.map((p) => at(p.off, w)) })),
  ].filter((r) => r.values.some((v) => v != null));
  const control = group.panels.find((p) => p.control)?.control;
  if (control) {
    rows.push({
      hint: `关（对照：守护进程绑在 ${control.cpus ?? '少数几'} 个核上）`,
      workers: control.workers != null ? String(control.workers) : '—',
      values: group.panels.map((p) => p.control?.value ?? null),
    });
  }
  return (
    <DataTable<FlatRow>
      caption="各种配置下的核心频率与吞吐（中位数）"
      rows={rows}
      cols={[
        { label: '调度提示', cell: (r) => r.hint },
        { label: '线程数', num: true, cell: (r) => r.workers },
        ...group.panels.map((p, i) => ({
          label: `${p.label}${p.unit ? `（${unitLabel(p.unit)}）` : ''}`,
          num: true,
          cell: (r: FlatRow) => (r.values[i] != null ? fmtNum(r.values[i] as number) : '—'),
        })),
      ]}
    />
  );
}

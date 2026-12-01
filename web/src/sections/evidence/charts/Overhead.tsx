/**
 * 开销分解：每项操作一行，横轴是“比原生慢多少倍”（对数轴；最左边的 1× = 与原生一样快）。
 *   紫色线段：从原生到纯 FUSE 透传 —— FUSE 机制本身的代价（每个请求进出一次用户态）；
 *   橙色线段：从透传到 RewindFS —— RewindFS 自己的工作（分块、哈希、压缩、日志、版本链）。
 * 对数轴上两条线段的长短不能直接相加比较，所以右边另有一栏，按“每次操作多花的时间”算出 FUSE 机制占多少。
 * 构图与评测报告里的 perf-overview 一图相同；这里多了悬停读数、表格视图和内存组 / 磁盘组的切换。
 */
import type { JSX } from 'preact';
import type { ComparisonRow } from '../../../data/results';
import { SYS_NATIVE, SYS_PASSTHROUGH, SYS_REWIND, overhead } from '../../../data/results';
import { fmtPct, fmtRatio } from '../../../lib/format';
import { DataTable, TipBody, rovingKeys, tipHandlers, useTip } from './kit';
import { fmtFull } from './scale';

export const OVERHEAD_COLORS = {
  fuse: 'var(--violet)',
  own: 'var(--primary)',
} as const;

export const OVERHEAD_LEGEND = [
  { label: 'FUSE 机制本身', color: OVERHEAD_COLORS.fuse, shape: 'line' as const, note: '原生 → 纯 FUSE 透传：每个请求进出一次用户态' },
  { label: 'RewindFS 自己的工作', color: OVERHEAD_COLORS.own, shape: 'line' as const, note: '透传 → RewindFS：分块、哈希、压缩、日志、版本链' },
];

const NICE = [0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000];

/** 对数横轴：从 1×（或更小，如果有比原生还快的）到刚好盖住最大值的一个“整”刻度。 */
export function slowdownAxis(values: number[]): { min: number; max: number; ticks: number[]; pos: (v: number) => number } {
  const vs = values.filter((v) => Number.isFinite(v) && v > 0);
  const lo = Math.min(1, ...vs);
  const hi = Math.max(2, ...vs);
  const min = lo >= 0.97 ? 1 : ([...NICE].reverse().find((t) => t <= lo) ?? NICE[0]);
  // 右边要给条端的数字留位置：上限取比最大值大一截的那个刻度
  const max = NICE.find((t) => t >= hi * 1.35) ?? hi * 2;
  const span = Math.log(max) - Math.log(min);
  return {
    min,
    max,
    ticks: NICE.filter((t) => t >= min && t <= max),
    pos: (v) => Math.max(0, Math.min(1, (Math.log(Math.max(v, min)) - Math.log(min)) / span)),
  };
}

const pct = (f: number) => `${f * 100}%`;
/** 倍数的写法：1.06× / 8.9× / 106× */
export const fmtTimes = (v: number) => (v < 9.995 ? `${v.toFixed(v < 1.995 ? 2 : 1)}×` : fmtRatio(v));
const times = fmtTimes;
/** “多花的时间里 FUSE 占多少”的写法 */
export function shareText(share: number | null, own: number | null): string {
  if (share == null) return '—';
  if (own != null && own <= 1) return '全部';
  return fmtPct(share);
}

export function OverheadChart({ rows }: { rows: ComparisonRow[] }) {
  const tip = useTip();
  const parts = rows.map((row) => ({ row, o: overhead(row) }));
  const axis = slowdownAxis(parts.flatMap(({ o }) => [o.fuse, o.total]).filter((v): v is number => v != null));
  let firstMark = true;
  return (
    <div class="ev-host ev-oh" ref={tip.hostRef} role="group" aria-label="各项操作相对原生文件系统的减速倍数，以及其中 FUSE 机制本身占多少" onKeyDown={rovingKeys}>
      <div class="ev-oh__head" aria-hidden="true">
        <span>操作</span>
        <span>比原生文件系统慢多少倍（对数轴；1× = 一样快）</span>
        <span>其中 FUSE 机制占</span>
      </div>
      <div class="ev-oh__axis" aria-hidden="true">
        <span class="ev-oh__plot">
          {axis.ticks.map((t) => (
            <em key={t} style={{ left: pct(axis.pos(t)) }}>
              {t === 1 ? '1× 原生' : `${t}×`}
            </em>
          ))}
        </span>
      </div>
      {parts.map(({ row, o }) => {
        const unit = row.unit ? ` ${row.unit}` : '';
        const val = (id: string) => (row.values[id] != null ? `${fmtFull(row.values[id])}${unit}` : '没测');
        if (o.fuse == null) {
          return (
            <div class="ev-oh__row" key={row.id}>
              <span class="ev-oh__name">
                <b>{row.label}</b>
                {row.detail && <small>{row.detail}</small>}
              </span>
              <span class="ev-oh__plot">
                <span class="ev-oh__na">没测</span>
              </span>
              <span class="ev-oh__share">—</span>
            </div>
          );
        }
        const isFirst = firstMark;
        firstMark = false;
        // RewindFS 的点明显落在透传左边才标出来（差 3% 以内是噪声，与评测报告的图同样的判定）
        const faster = o.own != null && o.own < 0.97;
        const end = Math.max(o.fuse, o.total ?? 0);
        const content = () => (
          <TipBody
            head={`${row.label}${row.detail ? `（${row.detail}）` : ''}`}
            rows={[
              { value: val(SYS_NATIVE), label: '原生文件系统' },
              { color: OVERHEAD_COLORS.fuse, shape: 'dot', value: val(SYS_PASSTHROUGH), label: `纯 FUSE 透传，比原生慢 ${times(o.fuse as number)}` },
              ...(o.total != null ? [{ color: OVERHEAD_COLORS.own, shape: 'dot' as const, value: val(SYS_REWIND), label: `RewindFS，比原生慢 ${times(o.total)}` }] : []),
            ]}
            foot={
              o.own == null
                ? 'RewindFS 这一项没测'
                : o.own <= 1
                  ? `RewindFS 在这一项上不比透传慢（吞吐是透传的 ${fmtPct(1 / o.own)}）：多花的时间都在 FUSE 机制上`
                  : `RewindFS 比透传慢 ${times(o.own)}；每次操作多花的时间里，FUSE 机制占 ${shareText(o.fuseShare, o.own)}`
            }
          />
        );
        const aria =
          `${row.label}${row.detail ? `（${row.detail}）` : ''}：原生 ${val(SYS_NATIVE)}，纯 FUSE 透传 ${val(SYS_PASSTHROUGH)}，比原生慢 ${times(o.fuse)}` +
          (o.total != null ? `；RewindFS ${val(SYS_REWIND)}，比原生慢 ${times(o.total)}；多花的时间里 FUSE 机制占 ${shareText(o.fuseShare, o.own)}` : '；RewindFS 没测');
        return (
          <div class="ev-oh__row" key={row.id} data-mark tabIndex={isFirst ? 0 : -1} role="img" aria-label={aria} {...tipHandlers(tip, content, '.ev-oh__plot')}>
            <span class="ev-oh__name">
              <b>{row.label}</b>
              {row.detail && <small>{row.detail}</small>}
            </span>
            <span class="ev-oh__plot">
              <span class="ev-oh__grid" aria-hidden="true">
                {axis.ticks.map((t) => (
                  <i key={t} data-ref={t === 1 ? '1' : undefined} style={{ left: pct(axis.pos(t)) }} />
                ))}
              </span>
              <i class="ev-oh__seg" data-k="fuse" style={{ left: pct(axis.pos(1)), width: pct(axis.pos(o.fuse) - axis.pos(1)) }} />
              {o.total != null && !faster && <i class="ev-oh__seg" data-k="own" style={{ left: pct(axis.pos(o.fuse)), width: pct(Math.max(0, axis.pos(o.total) - axis.pos(o.fuse))) }} />}
              <i class="ev-oh__dot" data-k="fuse" style={{ left: pct(axis.pos(o.fuse)) }} />
              {/* 点贴着左边缘时，小字不再居中在点上，免得伸出图外 */}
              <em class="ev-oh__fuse num" style={{ left: `max(${pct(axis.pos(o.fuse))}, 18px)` }}>
                {times(o.fuse)}
              </em>
              {o.total != null && <i class="ev-oh__dot" data-k="own" style={{ left: pct(axis.pos(o.total)) }} />}
              <span class="ev-oh__val" style={{ left: pct(axis.pos(end)) }}>
                {o.total != null ? (
                  <>
                    <b class="num">{times(o.total)}</b>
                    {faster && <small>不比透传慢</small>}
                  </>
                ) : (
                  <small>RewindFS 没测</small>
                )}
              </span>
            </span>
            <span class="ev-oh__share">
              {o.fuseShare != null ? (
                <>
                  <span class="ev-oh__bar" aria-hidden="true">
                    <i style={{ width: pct(o.fuseShare), '--c': OVERHEAD_COLORS.fuse } as JSX.CSSProperties} />
                    <i style={{ width: pct(1 - o.fuseShare), '--c': OVERHEAD_COLORS.own } as JSX.CSSProperties} />
                  </span>
                  <b class="num">{shareText(o.fuseShare, o.own)}</b>
                </>
              ) : (
                '—'
              )}
            </span>
          </div>
        );
      })}
      {tip.node}
    </div>
  );
}

/** 表格视图：三方的吞吐、两个减速倍数，以及多花的时间里 FUSE 占多少。 */
export function OverheadTable({ rows, caption }: { rows: ComparisonRow[]; caption: string }) {
  const v = (row: ComparisonRow, id: string) => fmtFull(row.values[id]);
  const x = (n: number | null) => (n != null ? times(n) : '—');
  return (
    <DataTable<ComparisonRow>
      caption={caption}
      rows={rows}
      cols={[
        { label: '操作', cell: (row) => (row.detail ? `${row.label}（${row.detail}）` : row.label) },
        { label: '单位', cell: (row) => row.unit || '—' },
        { label: '原生', num: true, cell: (row) => v(row, SYS_NATIVE) },
        { label: '纯 FUSE 透传', num: true, cell: (row) => v(row, SYS_PASSTHROUGH) },
        { label: 'RewindFS', num: true, cell: (row) => v(row, SYS_REWIND) },
        { label: '透传比原生慢', num: true, cell: (row) => x(overhead(row).fuse) },
        { label: 'RewindFS 比原生慢', num: true, cell: (row) => x(overhead(row).total) },
        { label: 'RewindFS 比透传慢', num: true, cell: (row) => x(overhead(row).own) },
        {
          label: '多花的时间里 FUSE 占',
          num: true,
          cell: (row) => {
            const o = overhead(row);
            return shareText(o.fuseShare, o.own);
          },
        },
      ]}
    />
  );
}

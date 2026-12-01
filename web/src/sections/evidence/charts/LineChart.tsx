/**
 * 折线图（内联 SVG）：2px 线、带表面色描环的端点、直接标注线尾、十字线吸附到最近的 X。
 * X / Y 跨度达到两个数量级时自动用对数轴（刻度落在 10 的整数次幂上）。
 * 横轴也可以是有序的几个类别（如“第 1 版 … 第 5 版”）：给 `xTicks`，点按类别等距排开。
 * 按真实像素布局（不缩放 viewBox），窄屏下文字大小不变。
 */
import { useState } from 'preact/hooks';
import { TipBody, useSize, useTip } from './kit';
import { autoScale, byteScale, countFormatter, fmtMsTick, linearTicks, type Scale } from './scale';
import { fmtBytes } from '../../../lib/format';

export interface LineSeries {
  id: string;
  label: string;
  /** CSS 颜色表达式 */
  color: string;
  points: { x: number; y: number }[];
}

export interface LineChartProps {
  series: LineSeries[];
  /** 横轴说明，如 “被恢复的文件数” */
  xLabel: string;
  /** 纵轴说明，如 “耗时” */
  yLabel: string;
  /** 提示里 X 的写法，如 (n) => `10,000 个文件` */
  fmtX: (x: number) => string;
  /** 提示与线尾标签里 Y 的写法 */
  fmtY: (y: number) => string;
  /** 横轴是计数还是字节数：决定刻度落在哪、怎么写 */
  xKind?: 'count' | 'bytes';
  /** 横轴是有序的几个类别：每个类别的 x 值与刻度上写的字。给了它，点就按类别等距排开 */
  xTicks?: { value: number; label: string }[];
  /** 刻度本身已经说清了横轴是什么（如“第 1 版”）：不再画横轴标题（无障碍名称里仍然用它） */
  hideXLabel?: boolean;
  /** 纵轴刻度的写法（缺省按时长写：1 ms / 1 s） */
  fmtYTick?: (y: number) => string;
  /** 纵轴固定从 0 到这个值（几张小图共用同一条纵轴时用）；不给则按数据自动定 */
  yMax?: number;
  /** 纵轴始终从 0 起的线性轴（哪怕数据跨了两个数量级） */
  forceLinear?: boolean;
  /** 在这个 x 上直接标出每条线的数值（结论句说的是这一点时用）；此时线尾只写名称，不再写最后一个点的值 */
  markX?: number;
  /** 图上方已经有标题说明了纵轴是什么：不再画纵轴标题 */
  hideYLabel?: boolean;
  height?: number;
}

export function LineChart({ series, xLabel, yLabel, fmtX, fmtY, xKind = 'count', xTicks, hideXLabel, fmtYTick = fmtMsTick, yMax, forceLinear, hideYLabel, markX, height = 300 }: LineChartProps) {
  const [box, size] = useSize<HTMLDivElement>();
  const tip = useTip();
  const [hover, setHover] = useState<number | null>(null);

  const xs = [...new Set(series.flatMap((s) => s.points.map((p) => p.x)))].sort((a, b) => a - b);
  const ys = series.flatMap((s) => s.points.map((p) => p.y));
  const ordinal = (): Scale => {
    const vs = (xTicks ?? []).map((t) => t.value);
    const lo = Math.min(...vs);
    const hi = Math.max(...vs);
    return { log: false, min: lo, max: hi, ticks: vs, pos: (v) => (hi > lo ? (v - lo) / (hi - lo) : 0.5) };
  };
  const xScale = xTicks?.length ? ordinal() : xKind === 'bytes' ? byteScale(xs) : autoScale(xs);
  const yScale: Scale = yMax && yMax > 0 ? { log: false, min: 0, max: yMax, ticks: linearTicks(yMax, 4), pos: (v) => v / yMax } : autoScale(ys, { headroom: true, forceLinear });
  const fmtXTick = xTicks?.length
    ? (v: number) => xTicks.find((t) => t.value === v)?.label ?? ''
    : xKind === 'bytes'
      ? (v: number) => (v === 0 ? '0' : fmtBytes(v, 0))
      : countFormatter(xScale.max);

  const w = size.w;
  const narrow = w < 480;
  // 类别轴两端的刻度文字居中在端点上，左右各多留一点，免得被裁掉
  const m = { top: hideYLabel ? 14 : 32, right: narrow ? (xTicks?.length ? 26 : 20) : 96, bottom: hideXLabel ? 28 : 46, left: 58 };
  const pw = Math.max(10, w - m.left - m.right);
  const ph = height - m.top - m.bottom;
  const px = (x: number) => m.left + xScale.pos(x) * pw;
  const py = (y: number) => m.top + (1 - yScale.pos(y)) * ph;

  // 线尾标签：两条线的终点太近时把标签上下错开，并用引线连回端点
  const ends = series
    .filter((s) => s.points.length)
    .map((s) => {
      const p = s.points[s.points.length - 1];
      return { s, x: px(p.x), y: py(p.y), ly: py(p.y), value: p.y };
    })
    .sort((a, b) => a.y - b.y);
  for (let i = 1; i < ends.length; i++) if (ends[i].ly - ends[i - 1].ly < 34) ends[i].ly = ends[i - 1].ly + 34;
  const overflow = ends.length ? ends[ends.length - 1].ly + 16 - (m.top + ph) : 0;
  if (overflow > 0) for (const e of ends) e.ly -= overflow;

  const showAt = (i: number) => {
    const x = xs[i];
    setHover(i);
    // 提示里的行按数值从高到低排，和图上的上下顺序一致
    const rows = series
      .flatMap((s) => {
        const p = s.points.find((q) => q.x === x);
        return p ? [{ color: s.color, shape: 'line' as const, value: fmtY(p.y), label: s.label, y: p.y }] : [];
      })
      .sort((a, b) => b.y - a.y);
    const top = rows.length ? Math.min(...rows.map((r) => py(r.y))) : m.top;
    tip.showAt(px(x), top - 4, <TipBody head={fmtX(x)} rows={rows} />);
  };
  const leave = () => {
    setHover(null);
    tip.hide();
  };
  const onMove = (e: PointerEvent) => {
    const host = box.current;
    if (!host || !xs.length) return;
    const x = e.clientX - host.getBoundingClientRect().left;
    let best = 0;
    for (let i = 1; i < xs.length; i++) if (Math.abs(px(xs[i]) - x) < Math.abs(px(xs[best]) - x)) best = i;
    if (best !== hover) showAt(best);
  };
  const onKey = (e: KeyboardEvent) => {
    if (!xs.length) return;
    const cur = hover ?? xs.length - 1;
    const next = e.key === 'ArrowRight' ? cur + 1 : e.key === 'ArrowLeft' ? cur - 1 : e.key === 'Home' ? 0 : e.key === 'End' ? xs.length - 1 : null;
    if (next == null) return;
    e.preventDefault();
    showAt(Math.max(0, Math.min(xs.length - 1, next)));
  };

  const summary = `${yLabel}随${xLabel}的变化：${series.map((s) => s.label).join('、')}。用左右方向键逐点读数。`;
  return (
    <div
      class="ev-host ev-line"
      ref={(el) => {
        box.current = el;
        tip.hostRef.current = el;
      }}
      style={{ height: `${height}px` }}
      tabIndex={0}
      role="img"
      aria-label={summary}
      onPointerMove={onMove}
      onPointerLeave={leave}
      onFocus={() => hover == null && xs.length && showAt(xs.length - 1)}
      onBlur={leave}
      onKeyDown={onKey}
    >
      {w > 0 && (
        <svg width={w} height={height} aria-hidden="true">
          {yScale.ticks.map((t) => (
            <g key={`y${t}`}>
              <line class="ev-gl" x1={m.left} x2={m.left + pw} y1={py(t)} y2={py(t)} />
              <text class="ev-tick" x={m.left - 10} y={py(t)} text-anchor="end" dominant-baseline="central">
                {fmtYTick(t)}
              </text>
            </g>
          ))}
          {xScale.ticks.map((t) => (
            <g key={`x${t}`}>
              <line class="ev-gl ev-gl--v" x1={px(t)} x2={px(t)} y1={m.top} y2={m.top + ph} />
              <text class="ev-tick" x={px(t)} y={m.top + ph + 18} text-anchor="middle">
                {fmtXTick(t)}
              </text>
            </g>
          ))}
          <line class="ev-axis" x1={m.left} x2={m.left + pw} y1={m.top + ph} y2={m.top + ph} />
          {!hideXLabel && (
            <text class="ev-axislabel" x={m.left + pw / 2} y={height - 6} text-anchor="middle">
              {xLabel}
              {xScale.log ? '（对数轴）' : ''}
            </text>
          )}
          {!hideYLabel && (
            <text class="ev-axislabel" x={m.left - 48} y={11} text-anchor="start">
              {yLabel}
              {yScale.log ? '（对数轴）' : ''}
            </text>
          )}

          {hover != null && <line class="ev-cross" x1={px(xs[hover])} x2={px(xs[hover])} y1={m.top} y2={m.top + ph} />}

          {series.map((s) => (
            <g key={s.id} style={{ color: s.color }}>
              <polyline class="ev-line__path" points={s.points.map((p) => `${px(p.x)},${py(p.y)}`).join(' ')} />
              {/* 每个点都是一次实测：全部画出来，读者才分得清哪里是测的、哪里是连线 */}
              {s.points.map((p) => (
                <circle key={p.x} class="ev-line__dot" cx={px(p.x)} cy={py(p.y)} r={hover != null && xs[hover] === p.x ? 5.5 : 4} />
              ))}
            </g>
          ))}

          {/* 在指定的 x 上直接标数值：这一点上最高的那条标在点的上方，其余标在下方 */}
          {markX != null &&
            series.map((s) => {
              const p = s.points.find((q) => q.x === markX);
              if (!p) return null;
              const top = series.every((o) => o === s || (o.points.find((q) => q.x === markX)?.y ?? -Infinity) <= p.y);
              return (
                <text key={`mark-${s.id}`} class="ev-marklabel" x={px(p.x)} y={py(p.y) + (top ? -10 : 19)} text-anchor="middle">
                  {fmtY(p.y)}
                </text>
              );
            })}

          {!narrow &&
            ends.map((e) => (
              <g key={e.s.id}>
                {Math.abs(e.ly - e.y) > 3 && <line class="ev-leader" x1={e.x + 7} y1={e.y} x2={e.x + 14} y2={e.ly} />}
                <text class="ev-endlabel" x={e.x + 16} y={markX != null ? e.ly + 4 : e.ly - 7}>
                  {e.s.label}
                </text>
                {markX == null && (
                  <text class="ev-endvalue" x={e.x + 16} y={e.ly + 9}>
                    {fmtY(e.value)}
                  </text>
                )}
              </g>
            ))}
        </svg>
      )}
      {tip.node}
    </div>
  );
}

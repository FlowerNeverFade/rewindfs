/**
 * FUSE 请求时延面板（仅实时模式）：守护进程处理每一种 FUSE 请求花了多久。
 *
 * 画法：一行一种请求，横轴是对数刻度的耗时；橙色圆点是中位数（p50），向右延伸到 p99 的细线表示尾部有多长。
 * 一行就是一行表格 —— 次数、p50、p99 都直接写出数字，不需要图例。按请求次数从多到少排。
 * 数字来自守护进程的 `stats.perf`（自挂载以来累计），页面不做任何估算。
 */
import './latency.css';
import type { Session } from '../../core/session';
import { fmtNum } from '../../lib/format';
import { cx } from '../../ui';
import { OP_HINT, STAGES, fmtUs, fuseRate, type PerfRow } from './perf';

const DECADES = [0.1, 1, 10, 100, 1_000, 10_000, 100_000, 1_000_000, 10_000_000];
const tickLabel = (us: number) => (us < 1 ? `${us} µs` : us < 1000 ? `${us} µs` : us < 1_000_000 ? `${us / 1000} ms` : `${us / 1_000_000} s`);

/** 横轴范围：覆盖全部 p50–p99 的整数量级，至少三个量级（数据少的时候刻度不乱跳）。 */
function domain(rows: PerfRow[]): [number, number] {
  let lo = Infinity;
  let hi = 0;
  for (const r of rows) {
    if (r.p50_us > 0) lo = Math.min(lo, r.p50_us);
    hi = Math.max(hi, r.p99_us, r.p50_us);
  }
  if (!Number.isFinite(lo) || hi <= 0) return [1, 1000];
  let a = Math.floor(Math.log10(lo));
  let b = Math.ceil(Math.log10(hi) + 1e-9);
  if (b - a < 3) b = a + 3;
  a = Math.max(-1, a);
  return [10 ** a, 10 ** Math.min(7, Math.max(b, a + 3))];
}

function Row({ r, pos }: { r: PerfRow; pos: (us: number) => number }) {
  const x50 = pos(r.p50_us);
  const x99 = pos(Math.max(r.p99_us, r.p50_us));
  const hint = STAGES[r.op] ?? OP_HINT[r.op] ?? '';
  const tip = `${r.op}${hint ? `：${hint}` : ''}\n${fmtNum(r.count)} 次 · p50 ${fmtUs(r.p50_us)} · p99 ${fmtUs(r.p99_us)}${r.mean_us != null ? ` · 平均 ${fmtUs(r.mean_us)}` : ''}`;
  return (
    <tr class={cx('pg-lat__row', r.stage && 'is-stage')} data-active={r.rate > 0 ? '1' : undefined} title={tip}>
      <th scope="row" class="pg-lat__op">
        <i aria-hidden="true" />
        {r.op}
      </th>
      <td class="pg-lat__n num">{fmtNum(r.count)}</td>
      <td class="pg-lat__plot" aria-hidden="true">
        <span class="pg-lat__range" style={{ left: `${x50}%`, width: `${Math.max(0, x99 - x50)}%` }} />
        <span class="pg-lat__p99" style={{ left: `${x99}%` }} />
        <span class="pg-lat__p50" style={{ left: `${x50}%` }} />
      </td>
      <td class="pg-lat__v num">{fmtUs(r.p50_us)}</td>
      <td class="pg-lat__v num">{fmtUs(r.p99_us)}</td>
    </tr>
  );
}

export function LatencyPane({ session }: { session: Session }) {
  const { rows } = fuseRate(session).value;
  if (!rows.length) {
    return (
      <div class="pg-lat">
        <div class="empty">守护进程还没有处理过 FUSE 请求。到挂载点里 ls 一下试试。</div>
      </div>
    );
  }
  const [lo, hi] = domain(rows);
  const span = Math.log10(hi) - Math.log10(lo);
  const pos = (us: number) => Math.min(100, Math.max(0, ((Math.log10(Math.max(us, lo)) - Math.log10(lo)) / span) * 100));
  const ticks = DECADES.filter((d) => d >= lo && d <= hi);
  const ops = rows.filter((r) => !r.stage);
  const stages = rows.filter((r) => r.stage);
  // 网格线画在整张表后面：用同一组百分比位置
  const grid = `linear-gradient(to right, ${ticks
    .map((t) => {
      const p = pos(t);
      return `transparent calc(${p}% - 0.5px), var(--line-soft) calc(${p}% - 0.5px), var(--line-soft) calc(${p}% + 0.5px), transparent calc(${p}% + 0.5px)`;
    })
    .join(', ')})`;

  return (
    <div class="pg-lat">
      {/* 标题放在表格外面：<caption> 一旦改成 flex 就不再横跨整张表 */}
      <div class="pg-lat__cap">
        <span>守护进程处理每种 FUSE 请求的耗时，自挂载以来累计</span>
        <span class="pg-lat__key" aria-hidden="true">
          <i class="pg-lat__p50" />
          中位数 p50
          <i class="pg-lat__keyline" />
          <i class="pg-lat__p99" />
          p99
        </span>
      </div>
      {/* 这些数是什么：读这张表必需的一句，放在表的上面，用面板的正文字号（不做成面板底部的小字） */}
      <p class="pg-lat__what">这是处理函数的耗时，不含请求在内核与用户态之间来回的时间，所以不是应用看到的端到端时延——端到端的对比见“实测证据”。</p>
      <table class="pg-lat__table" style={{ '--lat-grid': grid }}>
        <caption class="sr-only">守护进程处理每种 FUSE 请求的耗时：次数、中位数（p50）与 99 分位（p99）</caption>
        <thead>
          <tr>
            <th scope="col">请求</th>
            <th scope="col" class="pg-lat__n">
              次数
            </th>
            <th scope="col" class="pg-lat__axis" aria-label="耗时（对数刻度）">
              {ticks.map((t) => (
                <span key={t} style={{ left: `${pos(t)}%` }}>
                  {tickLabel(t)}
                </span>
              ))}
            </th>
            <th scope="col" class="pg-lat__v">
              p50
            </th>
            <th scope="col" class="pg-lat__v">
              p99
            </th>
          </tr>
        </thead>
        <tbody>
          {ops.map((r) => (
            <Row key={r.op} r={r} pos={pos} />
          ))}
        </tbody>
        {stages.length > 0 && (
          <tbody class="pg-lat__stages">
            <tr class="pg-lat__sub">
              <th colSpan={5} scope="rowgroup">
                请求内部单独计时的阶段（时间已含在上面的请求里）
              </th>
            </tr>
            {stages.map((r) => (
              <Row key={r.op} r={r} pos={pos} />
            ))}
          </tbody>
        )}
      </table>
    </div>
  );
}

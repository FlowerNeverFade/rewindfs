/** 图表用的刻度与数字写法。一条轴 / 一组直接标签只用一种写法。 */

const trim = (s: string) => (s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s);

/** 完整写法：千分位，最多两位小数（提示与表格用）。 */
export function fmtFull(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return '—';
  return v.toLocaleString('en-US', { maximumFractionDigits: Math.abs(v) >= 100 ? 0 : 2 });
}

/**
 * 按“这一组里最大的数”决定写法：达到 10,000 就整组用紧凑写法（200K / 80K），否则整组写全（3,000 / 1,500）。
 */
export function valueFormatter(max: number): (v: number) => string {
  if (max >= 10_000) {
    const [div, suffix] = max >= 1e9 ? [1e9, 'G'] : max >= 1e6 ? [1e6, 'M'] : [1e3, 'K'];
    return (v) => {
      const x = v / div;
      return `${Math.abs(x) >= 100 ? x.toFixed(0) : Math.abs(x) >= 10 ? trim(x.toFixed(1)) : trim(x.toFixed(2))}${suffix}`;
    };
  }
  const digits = max >= 100 ? 0 : max >= 10 ? 1 : 2;
  return (v) => v.toLocaleString('en-US', { maximumFractionDigits: digits });
}

/** 取一个不小于 v 的“整”数：1 / 2 / 2.5 / 5 / 10 × 10^k。 */
export function niceMax(v: number): number {
  if (!(v > 0)) return 1;
  const k = Math.pow(10, Math.floor(Math.log10(v)));
  const m = v / k;
  const step = m <= 1 ? 1 : m <= 2 ? 2 : m <= 2.5 ? 2.5 : m <= 5 ? 5 : 10;
  return step * k;
}

/** 0 … max 之间的线性刻度（含两端），约 count 段。 */
export function linearTicks(max: number, count = 4): number[] {
  if (!(max > 0)) return [0];
  const raw = max / count;
  const k = Math.pow(10, Math.floor(Math.log10(raw)));
  const m = raw / k;
  const step = (m <= 1 ? 1 : m <= 2 ? 2 : m <= 2.5 ? 2.5 : m <= 5 ? 5 : 10) * k;
  const out: number[] = [];
  for (let t = 0; t <= max + step * 1e-9; t += step) out.push(Math.round(t / step) * step);
  return out;
}

export interface Scale {
  log: boolean;
  min: number;
  max: number;
  ticks: number[];
  /** 值 → 0…1 */
  pos(v: number): number;
}

/** 向上取到 1 / 2 / 5 × 10^k。 */
function snapUp(v: number): number {
  const k = Math.pow(10, Math.floor(Math.log10(v) + 1e-9));
  const m = v / k;
  return (m <= 1 + 1e-9 ? 1 : m <= 2 + 1e-9 ? 2 : m <= 5 + 1e-9 ? 5 : 10) * k;
}

/**
 * 给一列正数建刻度：跨度达到两个数量级就用对数轴（刻度落在 10 的整数次幂上），否则用从 0 起的线性轴。
 * `headroom`：对数轴的上端不必顶到下一个 10 的整数次幂，只留一点空（上限取 1 / 2 / 5 × 10^k），少浪费画幅。
 */
export function autoScale(values: number[], opts: { forceLinear?: boolean; headroom?: boolean } = {}): Scale {
  const vs = values.filter((v) => Number.isFinite(v) && v > 0);
  if (!vs.length) return { log: false, min: 0, max: 1, ticks: [0, 1], pos: () => 0 };
  const lo = Math.min(...vs);
  const hi = Math.max(...vs);
  if (!opts.forceLinear && hi / lo >= 100) {
    const a = Math.floor(Math.log10(lo) + 1e-9);
    const min = Math.pow(10, a);
    const max = opts.headroom ? snapUp(hi * 1.15) : Math.pow(10, Math.max(Math.ceil(Math.log10(hi) - 1e-9), a + 1));
    const ticks: number[] = [];
    for (let e = a; Math.pow(10, e) <= max * (1 + 1e-9); e++) ticks.push(Math.pow(10, e));
    const span = Math.log10(max) - Math.log10(min);
    return { log: true, min, max, ticks, pos: (v) => (Math.log10(Math.max(v, min)) - Math.log10(min)) / span };
  }
  const max = niceMax(hi);
  return { log: false, min: 0, max, ticks: linearTicks(max), pos: (v) => v / max };
}

/** 轴上的时长写法：1 ms / 100 ms / 1 s / 100 s / 30 min。 */
export function fmtMsTick(ms: number): string {
  if (ms === 0) return '0';
  if (ms < 1) return `${trim((ms * 1000).toFixed(0))} µs`;
  if (ms < 1000) return `${trim(ms.toFixed(ms < 10 ? 1 : 0))} ms`;
  const s = ms / 1000;
  if (s < 1000) return `${trim(s.toFixed(s < 10 ? 1 : 0))} s`;
  return `${trim((s / 60).toFixed(0))} min`;
}

/** 轴上的计数写法：100 / 1K / 10K / 1M（整条轴到过 10,000 就全部用紧凑写法）。 */
export function countFormatter(max: number): (v: number) => string {
  if (max < 10_000) return (v) => v.toLocaleString('en-US');
  return (v) => (v >= 1e9 ? `${trim((v / 1e9).toFixed(1))}G` : v >= 1e6 ? `${trim((v / 1e6).toFixed(1))}M` : v >= 1e3 ? `${trim((v / 1e3).toFixed(1))}K` : String(v));
}

/**
 * 字节数的对数轴：刻度落在 1 / 10 / 100 × 1024^k 上（1 KB、10 MB、1 GB…），读起来才是整的。
 * 跨度不到两个数量级时退回普通的线性轴。
 */
export function byteScale(values: number[]): Scale {
  const vs = values.filter((v) => Number.isFinite(v) && v > 0);
  if (!vs.length) return autoScale(vs);
  const lo = Math.min(...vs);
  const hi = Math.max(...vs);
  if (hi / lo < 100) return autoScale(vs, { forceLinear: true });
  const steps: number[] = [];
  for (let k = 0; k <= 6; k++) for (const m of [1, 10, 100]) steps.push(m * Math.pow(1024, k));
  const below = steps.filter((s) => s <= lo * (1 + 1e-9));
  const above = steps.filter((s) => s >= hi * (1 - 1e-9));
  const min = below.length ? below[below.length - 1] : lo;
  const max = above.length ? above[0] : hi;
  const span = Math.log(max) - Math.log(min);
  return {
    log: true,
    min,
    max,
    ticks: steps.filter((s) => s >= min && s <= max),
    pos: (v) => (Math.log(Math.max(v, min)) - Math.log(min)) / span,
  };
}

/** 一组比值的范围：返回 [最小, 最大]；没有可用的值时为 null。 */
export function extent(values: (number | null | undefined)[]): [number, number] | null {
  const vs = values.filter((v): v is number => v != null && Number.isFinite(v));
  return vs.length ? [Math.min(...vs), Math.max(...vs)] : null;
}

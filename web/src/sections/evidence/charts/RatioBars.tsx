/**
 * 相对基线的横条：每个负载一组，条长 = 耗时 ÷ 原生的耗时（原生 = 1×），条端写实测值。
 * 各负载的绝对耗时可能差一个数量级，统一成倍数后才能放在同一条轴上比。
 */
import type { JSX } from 'preact';
import type { BenchSystem, ComparisonRow } from '../../../data/results';
import { fmtRatio } from '../../../lib/format';
import { TipBody, rovingKeys, tipHandlers, useTip } from './kit';
import { fmtFull } from './scale';

export interface CompareProps {
  rows: ComparisonRow[];
  systems: BenchSystem[];
  /** 主角的系统 id */
  focus: string;
  /** 基线（原生）的系统 id */
  baseline: string;
}

/**
 * 系统 → 颜色：颜色跟着实体走。RewindFS 永远是品牌橙，纯 FUSE 透传是紫（与“开销分解”和评测报告的图一致），原生是中性灰。
 * 三色两两之间：红 / 绿色弱下 ΔE ≥ 20，正常视觉下 ≥ 22（validate_palette.js，--pairs all，底色 #0a0e1a）。
 */
export function sysColor(id: string, focus: string, baseline: string): string {
  return id === focus ? 'var(--primary)' : id === baseline ? 'var(--ev-ctx-2)' : 'var(--violet)';
}

const shortOf = (s: BenchSystem) => s.short ?? s.label;

interface Bar {
  sys: BenchSystem;
  value: number;
  /** 相对基线的倍数；该负载没有基线时为 null */
  ratio: number | null;
  /** 条长占轴长的比例 */
  frac: number;
}

export function RatioBars({ rows, systems, focus, baseline }: CompareProps) {
  const tip = useTip();
  const baseSys = systems.find((s) => s.id === baseline);

  // 轴的上限：最大倍数向上取到 0.5 的整数倍
  let maxRatio = 1;
  for (const row of rows) {
    const base = row.values[baseline];
    if (base == null || base <= 0) continue;
    for (const s of systems) {
      const v = row.values[s.id];
      if (v != null) maxRatio = Math.max(maxRatio, v / base);
    }
  }
  const axisMax = Math.max(1.5, Math.ceil(maxRatio * 2 - 1e-9) / 2);
  const step = axisMax <= 2 ? 0.5 : axisMax <= 6 ? 1 : Math.ceil(axisMax / 5);
  const ticks: number[] = [];
  for (let t = 0; t <= axisMax + 1e-9; t += step) ticks.push(Math.round(t * 100) / 100);

  const groups = rows.map((row) => {
    const base = row.values[baseline];
    const hasBase = base != null && base > 0;
    const present = systems.map((s) => row.values[s.id]).filter((v): v is number => v != null);
    const ownMax = present.length ? Math.max(...present) : 0;
    const bars: Bar[] = systems.flatMap((sys) => {
      const value = row.values[sys.id];
      if (value == null) return [];
      const ratio = hasBase ? value / (base as number) : null;
      return [{ sys, value, ratio, frac: ratio != null ? ratio / axisMax : ownMax > 0 ? value / ownMax : 0 }];
    });
    return { row, bars, hasBase };
  });

  let firstMark = true;
  return (
    <div class="ev-host ev-ratio" ref={tip.hostRef}>
      <div class="ev-ratio__axis" aria-hidden="true">
        <div class="ev-ratio__plot">
          {ticks.map((t) => (
            <span key={t} class="ev-ratio__tick" data-ref={t === 1 ? '1' : undefined} style={{ left: `${(t / axisMax) * 100}%` }}>
              {t === 0 ? '0' : t === 1 && baseSys ? `1× ${shortOf(baseSys)}` : `${t}×`}
            </span>
          ))}
        </div>
      </div>
      <div class="ev-ratio__rows" role="group" aria-label="各真实负载的耗时，相对原生的倍数" onKeyDown={rovingKeys}>
        <div class="ev-ratio__grid" aria-hidden="true">
          <div class="ev-ratio__plot">
            {ticks.map((t) => (
              <i key={t} data-ref={t === 1 ? '1' : undefined} data-zero={t === 0 ? '1' : undefined} style={{ left: `${(t / axisMax) * 100}%` }} />
            ))}
          </div>
        </div>
        {groups.map(({ row, bars, hasBase }) => (
          <div class="ev-ratio__group" key={row.id} role="group" aria-label={row.label}>
            <div class="ev-ratio__name">
              <b>{row.label}</b>
              {row.detail && <span>{row.detail}</span>}
              {!hasBase && <span>没有原生基线，按本组最大值画</span>}
            </div>
            <div class="ev-ratio__bars">
              {bars.map((b) => {
                const isFirst = firstMark;
                firstMark = false;
                const unit = row.unit ? ` ${row.unit}` : '';
                const content = () => (
                  <TipBody
                    head={row.label}
                    rows={bars.map((o) => ({
                      color: sysColor(o.sys.id, focus, baseline),
                      value: `${fmtFull(o.value)}${unit}`,
                      label: o.sys.label,
                      dim: o.sys.id !== b.sys.id,
                    }))}
                    foot={b.ratio != null && b.sys.id !== baseline && baseSys ? `${b.sys.label} 的耗时是${shortOf(baseSys)}的 ${fmtRatio(b.ratio)}` : undefined}
                  />
                );
                return (
                  <div
                    key={b.sys.id}
                    class="ev-ratio__row"
                    data-mark
                    tabIndex={isFirst ? 0 : -1}
                    role="img"
                    aria-label={`${row.label}，${b.sys.label}：${fmtFull(b.value)}${unit}${b.ratio != null && b.sys.id !== baseline ? `，是原生的 ${fmtRatio(b.ratio)}` : ''}`}
                    {...tipHandlers(tip, content, '.ev-hbar')}
                  >
                    <span class="ev-ratio__sys" data-focus={b.sys.id === focus ? '1' : undefined}>
                      {shortOf(b.sys)}
                    </span>
                    <div class="ev-ratio__track">
                      <i class="ev-hbar" style={{ '--f': b.frac, '--c': sysColor(b.sys.id, focus, baseline) } as JSX.CSSProperties} />
                      <span class="ev-hbar__val">
                        <b>
                          {fmtFull(b.value)}
                          {unit}
                        </b>
                        {b.ratio != null && b.sys.id !== baseline && <span>{fmtRatio(b.ratio)}</span>}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        ))}
      </div>
      {tip.node}
    </div>
  );
}

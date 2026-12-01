/**
 * 分块方式对比：每份语料一格，格里每种方式一条横条。
 * 条长 = 合计倍数（所有版本的字节数之和 ÷ 实际落盘的字节数）；所有格共用同一条横轴，格与格之间也能直接比。
 * RewindFS 实际使用的那一种用品牌橙，其余方式用中性灰——要看的是“橙色那条比别的长多少”。
 * 语料按形态分两栏（一棵目录树 / 单个大文件）：两栏的结论正好不一样，分开放一眼就能看出来。
 */
import type { JSX } from 'preact';
import type { SpaceGroup, SpaceMethod, SpaceRow } from '../../../data/results';
import { spaceRatios } from '../../../data/results';
import { fmtBytes, fmtRatio } from '../../../lib/format';
import { DataTable, TipBody, rovingKeys, tipHandlers, useTip, type Col } from './kit';

export const METHOD_COLORS = {
  focus: 'var(--primary)',
  other: 'var(--ev-ctx-1)',
} as const;

/** 横轴上限：向上取到 5 的整数倍（倍数的刻度落在 5×、10×、15× 上） */
function axisMax(v: number): number {
  if (!(v > 0)) return 5;
  const step = v <= 5 ? 1 : v <= 10 ? 2 : 5;
  return Math.ceil(v / step) * step;
}
function axisTicks(max: number): number[] {
  const step = max <= 5 ? 1 : max <= 10 ? 2 : 5;
  const out: number[] = [];
  for (let t = 0; t <= max + 1e-9; t += step) out.push(t);
  return out;
}

/** 语料的形态 → 栏标题 */
const KIND: Record<string, { title: string; sub: string }> = {
  tree: { title: '一棵目录树', sub: '文件多，每个都不大' },
  bigfile: { title: '单个大文件', sub: '版本之间内容有增有删' },
};

/** 按形态分栏，保持原来的先后顺序；没有标形态的语料归到同一栏、不加标题。 */
function columns(rows: SpaceRow[]): { kind: string; rows: SpaceRow[] }[] {
  const out: { kind: string; rows: SpaceRow[] }[] = [];
  for (const r of rows) {
    const kind = r.kind ?? '';
    const col = out.find((c) => c.kind === kind);
    if (col) col.rows.push(r);
    else out.push({ kind, rows: [r] });
  }
  return out;
}

/** 画进图里的方式（不含只进表格的参照项）。 */
export const chartMethods = (g: SpaceGroup): SpaceMethod[] => g.methods.filter((m) => !m.table_only);

/** 一份语料上“其余方式里最好的那一种”：用来和 RewindFS 的方式比。 */
export function bestOther(row: SpaceRow, methods: SpaceMethod[]): { method: SpaceMethod; overall: number } | null {
  let best: { method: SpaceMethod; overall: number } | null = null;
  for (const m of methods) {
    if (m.focus || m.table_only) continue;
    const v = spaceRatios(row, m.id).overall;
    if (v != null && (!best || v > best.overall)) best = { method: m, overall: v };
  }
  return best;
}

export function MethodBars({ group }: { group: SpaceGroup }) {
  const tip = useTip();
  const methods = chartMethods(group);
  const all = group.rows.flatMap((r) => methods.map((m) => spaceRatios(r, m.id).overall)).filter((v): v is number => v != null);
  const max = axisMax(Math.max(0, ...all));
  const ticks = axisTicks(max);
  let firstMark = true;
  return (
    <div class="ev-host ev-mb" ref={tip.hostRef} role="group" aria-label="各语料上各种分块方式的合计倍数" onKeyDown={rovingKeys}>
      {columns(group.rows).map((col) => (
        <div class="ev-mb__col" key={col.kind}>
          {KIND[col.kind] && (
            <div class="ev-mb__kind">
              {KIND[col.kind].title}
              <span>{KIND[col.kind].sub}</span>
            </div>
          )}
          {col.rows.map((r, ri) => (
        <div class="ev-mb__set" key={r.id} role="group" aria-label={r.label} title={r.detail}>
          <div class="ev-mb__name">
            <b>{r.label}</b>
            <span>
              {r.versions != null && `${r.versions} 个版本`}
              {r.versions != null && r.logical_bytes != null && '，'}
              {r.logical_bytes != null && `合计 ${fmtBytes(r.logical_bytes)}`}
            </span>
          </div>
          <div class="ev-mb__rows">
            <span class="ev-mb__grid" aria-hidden="true">
              {ticks.map((t) => (
                <i key={t} data-zero={t === 0 ? '1' : undefined} style={{ left: `${(t / max) * 100}%` }} />
              ))}
            </span>
            {methods.map((m) => {
              const q = spaceRatios(r, m.id);
              const cell = r.methods[m.id];
              const isFirst = firstMark && q.overall != null;
              if (isFirst) firstMark = false;
              if (q.overall == null) {
                return (
                  <div class="ev-mb__row" key={m.id}>
                    <span class="ev-mb__method">{m.label}</span>
                    <div class="ev-mb__track">
                      <span class="ev-mb__na">没测</span>
                    </div>
                  </div>
                );
              }
              const color = m.focus ? METHOD_COLORS.focus : METHOD_COLORS.other;
              const content = () => (
                <TipBody
                  head={`${r.label} · ${m.label}`}
                  rows={[
                    { color, shape: 'rect', value: fmtRatio(q.overall as number), label: '合计（逻辑大小 ÷ 落盘）' },
                    ...(q.dedup != null ? [{ value: fmtRatio(q.dedup), label: '其中去重', dim: true }] : []),
                    ...(q.compression != null ? [{ value: fmtRatio(q.compression), label: '其中 LZ4 压缩', dim: true }] : []),
                  ]}
                  foot={cell?.stored_bytes != null && r.logical_bytes != null ? `${fmtBytes(r.logical_bytes)} 落盘后是 ${fmtBytes(cell.stored_bytes)}` : undefined}
                />
              );
              return (
                <div
                  key={m.id}
                  class="ev-mb__row"
                  data-mark
                  tabIndex={isFirst ? 0 : -1}
                  role="img"
                  aria-label={`${r.label}，${m.label}：合计 ${fmtRatio(q.overall)}${q.dedup != null ? `，去重 ${fmtRatio(q.dedup)}` : ''}${q.compression != null ? `，压缩 ${fmtRatio(q.compression)}` : ''}`}
                  {...tipHandlers(tip, content, '.ev-hbar')}
                >
                  <span class="ev-mb__method" data-focus={m.focus ? '1' : undefined}>
                    {m.label}
                  </span>
                  <div class="ev-mb__track">
                    <i class="ev-hbar" style={{ '--f': Math.min(1, q.overall / max), '--c': color } as JSX.CSSProperties} />
                    <span class="ev-hbar__val" data-focus={m.focus ? '1' : undefined}>
                      <b>{fmtRatio(q.overall)}</b>
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
          {/* 横轴只在每一栏的最后一格下面写一次：所有格共用同一条轴 */}
          {ri === col.rows.length - 1 && (
            <div class="ev-mb__axis" aria-hidden="true">
              {ticks.map((t) => (
                <em key={t} style={{ left: `${(t / max) * 100}%` }}>
                  {t === 0 ? '0' : `${t}×`}
                </em>
              ))}
            </div>
          )}
        </div>
          ))}
        </div>
      ))}
      {tip.node}
    </div>
  );
}

/** 表格视图：先是“语料 × 方式”的合计倍数，再是 RewindFS 那一种方式的明细。 */
export function MethodTables({ group }: { group: SpaceGroup }) {
  const focus = group.methods.find((m) => m.focus) ?? group.methods[group.methods.length - 1];
  const ratio = (v: number | null) => (v != null ? fmtRatio(v) : '—');
  const bytes = (v: number | null | undefined) => (v != null ? fmtBytes(v) : '—');
  const pivot: Col<SpaceRow>[] = [
    { label: '语料', cell: (r) => r.label },
    ...group.methods.map((m): Col<SpaceRow> => ({ label: m.label, num: true, cell: (r) => ratio(spaceRatios(r, m.id).overall) })),
  ];
  return (
    <>
      <DataTable<SpaceRow> caption="各语料上各种方式的合计倍数（逻辑大小 ÷ 落盘；“—”表示这份语料没有测这种方式）" rows={group.rows} cols={pivot} />
      {focus && (
        <DataTable<SpaceRow>
          caption={`${focus.label}（RewindFS 实际使用的方式）的明细`}
          rows={group.rows}
          cols={[
            { label: '语料', cell: (r) => r.label },
            { label: '版本数', num: true, cell: (r) => (r.versions != null ? String(r.versions) : '—') },
            { label: '逻辑大小', num: true, cell: (r) => bytes(r.logical_bytes) },
            { label: '去重后', num: true, cell: (r) => bytes(r.methods[focus.id]?.unique_bytes) },
            { label: '落盘', num: true, cell: (r) => bytes(r.methods[focus.id]?.stored_bytes) },
            { label: '去重', num: true, cell: (r) => ratio(spaceRatios(r, focus.id).dedup) },
            { label: 'LZ4', num: true, cell: (r) => ratio(spaceRatios(r, focus.id).compression) },
            { label: '合计', num: true, cell: (r) => ratio(spaceRatios(r, focus.id).overall) },
          ]}
        />
      )}
    </>
  );
}

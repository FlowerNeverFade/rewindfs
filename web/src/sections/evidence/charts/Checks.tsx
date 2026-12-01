/**
 * 正确性账本：每项测试一行——做了多大规模、核对了什么、发现了多少处不一致。
 * 这里没有“图”：要读的是几个精确的计数和一列 0，账本比任何图表都直接。
 * 结论列的 0 是各类不一致加起来的总数；每一类各是多少在提示和表格视图里逐项列出。
 */
import type { CheckCount, CheckRow } from '../../../data/results';
import { failureTotal } from '../../../data/results';
import { fmtNum } from '../../../lib/format';
import { Ic } from '../../../ui';
import { DataTable, TipBody, rovingKeys, tipHandlers, useTip } from './kit';

/** “21 / 21 次”“6,300 次”“—” */
export function countText(c: CheckCount): string {
  if (c.value == null) return '—';
  return `${fmtNum(c.value)}${c.of != null ? ` / ${fmtNum(c.of)}` : ''}${c.unit ? ` ${c.unit}` : ''}`;
}

export function ChecksLedger({ rows }: { rows: CheckRow[] }) {
  const tip = useTip();
  return (
    <div class="ev-host ev-ck" ref={tip.hostRef} role="list" aria-label="各项测试的规模与结论" onKeyDown={rovingKeys}>
      <div class="ev-ck__head" aria-hidden="true">
        <span>测试</span>
        <span>规模</span>
        <span>做了哪些核对</span>
        <span>发现的不一致</span>
      </div>
      {rows.map((r, i) => {
        const total = failureTotal(r);
        const ok = total === 0;
        const content = () => (
          <TipBody
            head={`${r.label}：各类不一致`}
            rows={r.failures.map((f) => ({
              color: f.value === 0 ? 'var(--green)' : f.value == null ? 'var(--ev-ctx-2)' : 'var(--yellow)',
              shape: f.value === 0 ? ('ring' as const) : ('diamond' as const),
              value: f.value == null ? '—' : fmtNum(f.value),
              label: f.label,
            }))}
          />
        );
        const aria =
          `${r.label}：${r.scale.value != null ? `${fmtNum(r.scale.value)} ${r.scale.unit}` : '规模未知'}；` +
          r.counts.map((c) => `${c.label} ${countText(c)}`).join('，') +
          `；${total == null ? '结论未知' : `发现的不一致共 ${fmtNum(total)} 处`}`;
        return (
          <div class="ev-ck__row" key={r.id} role="listitem" data-mark tabIndex={i === 0 ? 0 : -1} aria-label={aria} {...tipHandlers(tip, content, '.ev-ck__verdict')}>
            <div class="ev-ck__name">
              <b>{r.label}</b>
              {r.detail && <p>{r.detail}</p>}
            </div>
            <div class="ev-ck__scale">
              <b class="num">{r.scale.value != null ? fmtNum(r.scale.value) : '—'}</b>
              <span>{r.scale.unit}</span>
            </div>
            <dl class="ev-ck__counts">
              {r.counts.map((c) => (
                <div key={c.label}>
                  <dt>{c.label}</dt>
                  <dd class="num">{countText(c)}</dd>
                </div>
              ))}
            </dl>
            <div class="ev-ck__verdict" data-s={total == null ? 'none' : ok ? 'ok' : 'warn'}>
              {total == null ? null : ok ? <Ic.CheckCircle size={18} /> : <Ic.Warn size={18} />}
              <b class="num">{total == null ? '—' : fmtNum(total)}</b>
              <span>{r.failures.length} 类检查合计</span>
            </div>
          </div>
        );
      })}
      {tip.node}
    </div>
  );
}

interface FlatRow {
  test: string;
  kind: '规模' | '核对' | '不一致';
  item: string;
  value: string;
}

/** 表格视图：把每项测试的每个计数摊开，一行一个数。 */
export function ChecksTable({ rows }: { rows: CheckRow[] }) {
  const flat: FlatRow[] = rows.flatMap((r) => [
    { test: r.label, kind: '规模' as const, item: r.scale.unit, value: r.scale.value != null ? fmtNum(r.scale.value) : '—' },
    ...r.counts.map((c) => ({ test: r.label, kind: '核对' as const, item: c.label, value: countText(c) })),
    ...r.failures.map((f) => ({ test: r.label, kind: '不一致' as const, item: f.label, value: f.value != null ? `${fmtNum(f.value)}${f.unit ? ` ${f.unit}` : ''}` : '—' })),
  ]);
  return (
    <DataTable<FlatRow>
      caption="各项测试的规模、核对次数与发现的不一致（逐项）"
      rows={flat}
      cols={[
        { label: '测试', cell: (x) => x.test },
        { label: '类别', cell: (x) => x.kind },
        { label: '项目', cell: (x) => x.item },
        { label: '数量', num: true, cell: (x) => x.value },
      ]}
    />
  );
}

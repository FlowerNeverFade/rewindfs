/**
 * “发现 → 修复 → 复测”证据带：每个问题一张紧凑的小卡片——同一个复现脚本或同一项测试，
 * 修复之前的版本上量到多少，当前版本上量到多少。不是图：要读的就是两个数和它们各自的版本。
 * 性能类的修复（没有“一个最要紧的数”）列出同一批指标的“之前 → 之后”。
 * 卡片里没有压在底部的小字：在哪个版本修的，是标题上方的一个标签；两边各自的说明用卡片的正文字号。
 */
import type { FixItem, FixSide } from '../../../data/results';
import { fmtNum, fmtRatio } from '../../../lib/format';
import { Ic } from '../../../ui';
import { DataTable } from './kit';
import { fmtFull } from './scale';

/** 说明文字里的大数加上千分位（“10000 次读” → “10,000 次读”） */
const pretty = (s: string) => s.replace(/\d{5,}/g, (d) => Number(d).toLocaleString('en-US'));

function Side({ side, kind }: { side: FixSide; kind: 'before' | 'after' }) {
  return (
    <div class="ev-fx__side" data-k={kind}>
      <span class="ev-fx__ver">
        {kind === 'before' ? '修复之前' : '当前版本'}
        {side.version && <em class="num">{side.version}</em>}
      </span>
      <span class="ev-fx__num">
        {kind === 'after' && side.value === 0 && <Ic.CheckCircle size={16} />}
        <b class="num">{side.value != null ? fmtNum(side.value) : '—'}</b>
        <span>{side.unit}</span>
      </span>
      {side.detail && <span class="ev-fx__detail">{pretty(side.detail)}</span>}
    </div>
  );
}

export function FixesStrip({ items }: { items: FixItem[] }) {
  return (
    <div class="ev-fx" role="list" aria-label="各个问题修复之前与当前版本的对照">
      {items.map((it) => (
        <article class="ev-fx__item" key={it.id} role="listitem">
          <header class="ev-fx__head">
            {(it.tag || it.fixed_in) && (
              <span class="ev-fx__tags">
                {it.tag && <span class="ev-fx__tag num">{it.tag}</span>}
                {it.fixed_in && <span class="ev-fx__tag ev-fx__tag--fixed num">修复于 {it.fixed_in}</span>}
              </span>
            )}
            <b>{it.what}</b>
          </header>
          {it.metrics ? (
            <>
              <div class="ev-fx__cols">
                <span>指标</span>
                <span class="ev-fx__ver">
                  修复之前{it.before.version && <em class="num">{it.before.version}</em>}
                  <Ic.ArrowRight size={12} />
                  当前版本{it.after.version && <em class="num">{it.after.version}</em>}
                </span>
              </div>
              <ul class="ev-fx__metrics">
                {it.metrics.map((m) => (
                  <li key={m.what}>
                    <span>{m.what}</span>
                    <span class="num">
                      {fmtFull(m.before)} <Ic.ArrowRight size={12} /> <b>{fmtFull(m.after)}</b> {m.unit}
                      {m.before != null && m.after != null && m.before > 0 && <em>{fmtRatio(m.after / m.before)}</em>}
                    </span>
                  </li>
                ))}
              </ul>
            </>
          ) : (
            <div class="ev-fx__pair">
              <Side side={it.before} kind="before" />
              <Ic.ArrowRight size={16} />
              <Side side={it.after} kind="after" />
            </div>
          )}
        </article>
      ))}
    </div>
  );
}

interface FlatRow {
  tag: string;
  what: string;
  before: string;
  after: string;
  fixed: string;
}

/** 表格视图：一行一项（性能类的修复一行一个指标）。 */
export function FixesTable({ items }: { items: FixItem[] }) {
  const side = (s: FixSide) => `${s.value != null ? `${fmtNum(s.value)} ${s.unit}` : '—'}${s.detail ? `（${pretty(s.detail)}）` : ''}${s.version ? ` · ${s.version}` : ''}`;
  const rows: FlatRow[] = items.flatMap((it) =>
    it.metrics
      ? it.metrics.map((m) => ({
          tag: it.tag,
          what: `${it.what}：${m.what}`,
          before: `${fmtFull(m.before)} ${m.unit}${it.before.version ? ` · ${it.before.version}` : ''}`,
          after: `${fmtFull(m.after)} ${m.unit}${it.after.version ? ` · ${it.after.version}` : ''}`,
          fixed: it.fixed_in,
        }))
      : [{ tag: it.tag, what: it.what, before: side(it.before), after: side(it.after), fixed: it.fixed_in }],
  );
  return (
    <DataTable<FlatRow>
      class="ev-fx__table"
      caption="同一个复现脚本或同一项测试：修复之前的版本与当前版本"
      rows={rows}
      cols={[
        { label: '编号', cell: (r) => r.tag },
        { label: '测的是什么', cell: (r) => r.what },
        { label: '修复之前', cell: (r) => r.before },
        { label: '当前版本', cell: (r) => r.after },
        { label: '修复于', cell: (r) => r.fixed || '—' },
      ]}
    />
  );
}

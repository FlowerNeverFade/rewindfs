/**
 * 图表套件的公共件：分区框（Region）、图例、提示、表格视图、结论句里的数字位。
 * 不依赖任何图表库 —— 条形用 HTML/CSS 画（天然自适应、可聚焦），折线用内联 SVG。
 * 约定（dataviz）：文字只用文字色，颜色只出现在标记上；每张图都有图例、悬停 / 聚焦提示和表格视图。
 */
import type { ComponentChildren, JSX, RefObject } from 'preact';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { Ic, Seg, TodoFlag, cx } from '../../../ui';

// ------------------------------------------------------------------ 分区框
export type LegendShape = 'rect' | 'line' | 'dot' | 'diamond' | 'ring';

export interface LegendItem {
  label: string;
  /** CSS 颜色表达式，如 'var(--primary)' */
  color: string;
  shape?: LegendShape;
  /** 名称后的补充说明 */
  note?: string;
}

export function Swatch({ color, shape = 'rect' }: { color: string; shape?: LegendShape }) {
  return <i class="ev-sw" data-shape={shape} style={{ '--c': color } as JSX.CSSProperties} aria-hidden="true" />;
}

export function Legend({ items, class: cls }: { items: LegendItem[]; class?: string }) {
  return (
    <ul class={cx('ev-legend', cls)} aria-label="图例">
      {items.map((it) => (
        <li key={it.label}>
          <Swatch color={it.color} shape={it.shape} />
          <span>{it.label}</span>
          {it.note && <span class="ev-legend__note">{it.note}</span>}
        </li>
      ))}
    </ul>
  );
}

export interface RegionProps {
  id: string;
  /** 在 12 栏网格里占几栏 */
  span: 12 | 7 | 5;
  /** 这张图的主题（没有数据时当标题用，也是无障碍名称） */
  topic: string;
  /** 结论句 */
  title: ComponentChildren;
  /** 这张图画的是什么、怎么读 */
  sub?: ComponentChildren;
  /** 仍是示例数据 → 显示醒目标记 */
  placeholder: boolean;
  /** 数据是真的、但还会被替换（临时数据）→ 显示这个标记（示例数据的标记优先） */
  flag?: string;
  legend?: LegendItem[];
  /** 这张图是怎么量的（测试条件、口径、原始记录在哪）：不常驻在页面上，点标题旁的“怎么测的”才展开 */
  note?: string;
  chart: ComponentChildren;
  /** 表格视图；不给就没有“图表 / 表格”切换（这一块本身就是表格时） */
  table?: ComponentChildren;
  /** 这一组没有数据 */
  missing?: boolean;
  /** 这一组在等数据：评测汇总里对应的节还没有定稿。此时 `wait` 说明这里将来放什么 */
  pending?: boolean;
  wait?: ComponentChildren;
  /** 主图：标题更大 */
  lead?: boolean;
}

export function Region({ id, span, topic, title, sub, placeholder, flag, legend, note, chart, table, missing, pending, wait, lead }: RegionProps) {
  const [view, setView] = useState<'chart' | 'table'>('chart');
  const [how, setHow] = useState(false);
  const howId = `${id}-how`;
  if (!__FINAL_BUILD__ && pending) {
    return (
      <figure class={cx('ev-region', `ev-region--${span}`, 'ev-region--wait')} id={id} aria-label={`${topic}（等待数据）`}>
        <header class="ev-region__head">
          <div class="ev-region__text">
            <h3 class="ev-region__title">{topic}</h3>
          </div>
        </header>
        <div class="ev-wait">
          <TodoFlag>等待数据 · TODO(bench)</TodoFlag>
          {wait && <p>{wait}</p>}
        </div>
      </figure>
    );
  }
  return (
    <figure class={cx('ev-region', `ev-region--${span}`, lead && 'ev-region--lead')} id={id} aria-label={topic}>
      <header class="ev-region__head">
        <div class="ev-region__text">
          <h3 class="ev-region__title">{missing ? topic : title}</h3>
          {!missing && sub && <p class="ev-region__sub">{sub}</p>}
        </div>
        {!missing && (table != null || note) && (
          <div class="ev-region__tools">
            {table != null && (
              <Seg
                label={`${topic}：查看方式`}
                value={view}
                onChange={setView}
                options={[
                  {
                    value: 'chart',
                    label: (
                      <span class="ev-segl">
                        <Ic.Chart size={13} />
                        图表
                      </span>
                    ),
                  },
                  {
                    value: 'table',
                    label: (
                      <span class="ev-segl">
                        <Ic.Table size={13} />
                        表格
                      </span>
                    ),
                  },
                ]}
              />
            )}
            {note && (
              <button type="button" class="ev-how" aria-expanded={how} aria-controls={howId} onClick={() => setHow(!how)}>
                <Ic.Info size={13} />
                怎么测的
              </button>
            )}
          </div>
        )}
      </header>
      {missing ? (
        <div class="ev-missing">
          <Ic.Timer size={20} />
          <p>这组数据没有测。</p>
        </div>
      ) : (
        <>
          {(placeholder || flag || (view === 'chart' && legend && legend.length > 0)) && (
            <div class="ev-region__bar">
              {__FINAL_BUILD__ ? null : placeholder ? <TodoFlag>示例数据 · TODO(bench)</TodoFlag> : flag ? <TodoFlag>{flag}</TodoFlag> : null}
              {view === 'chart' && legend && legend.length > 0 && <Legend items={legend} />}
            </div>
          )}
          <div class="ev-region__body" data-view={view}>
            {view === 'chart' || table == null ? chart : table}
          </div>
          {/* 只在点开之后才渲染：默认状态下页面上（和页面文字里）没有这段说明 */}
          {note && how && <Method id={howId} text={note} />}
        </>
      )}
    </figure>
  );
}

/** 点开“怎么测的”之后的那一段（正文字号）。以 “TODO(xxx)：” 开头的说明本身就是待办，前缀用占位样式标出。 */
function Method({ id, text }: { id: string; text: string }) {
  const m = /^(TODO\([\w-]+\))[:：]\s*([\s\S]*)$/.exec(text);
  return (
    <p class="ev-region__how" id={id}>
      <b>怎么测的：</b>
      {m ? (
        <>
          <span class="ev-slot ev-slot--note">{m[1]}</span>
          {m[2]}
        </>
      ) : (
        text
      )}
    </p>
  );
}

/** 结论句里的数字位：示例数据阶段显示为 TODO(bench)，真实数据到位后显示算出来的值。 */
export function Slot({ ph, children }: { ph: boolean; children: ComponentChildren }) {
  if (!__FINAL_BUILD__ && ph) {
    return (
      <span class="ev-slot" title="示例数据阶段不下结论：等待 bench/results/ 的实测结果">
        TODO(bench)
      </span>
    );
  }
  return <span class="ev-fig">{children ?? '—'}</span>;
}

// ------------------------------------------------------------------ 提示
export interface TipRow {
  /** 标记的颜色；不给则不画色键 */
  color?: string;
  shape?: LegendShape;
  /** 数值（醒目） */
  value: string;
  /** 名称（次要） */
  label: string;
  /** 不是指针所在的那个系列：弱化显示 */
  dim?: boolean;
}

/** 提示内容：数值在前、名称在后。 */
export function TipBody({ head, rows, foot }: { head?: string; rows: TipRow[]; foot?: string }) {
  return (
    <>
      {head && <div class="ev-tip__head">{head}</div>}
      {rows.map((r, i) => (
        <div class="ev-tip__row" key={i} data-dim={r.dim ? '1' : undefined}>
          {r.color && <Swatch color={r.color} shape={r.shape ?? 'line'} />}
          <b>{r.value}</b>
          <span>{r.label}</span>
        </div>
      ))}
      {foot && <div class="ev-tip__foot">{foot}</div>}
    </>
  );
}

export interface TipApi {
  /** 提示的定位容器：加在图表最外层 */
  hostRef: RefObject<HTMLDivElement>;
  /** 把提示放在某个标记上方 */
  show(anchor: Element, content: ComponentChildren): void;
  /** 把提示放在容器内的某个坐标上方 */
  showAt(x: number, y: number, content: ComponentChildren): void;
  hide(): void;
  /** 渲染在容器内的提示元素 */
  node: JSX.Element | null;
}

export function useTip(): TipApi {
  const hostRef = useRef<HTMLDivElement>(null);
  const el = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<{ x: number; y: number; content: ComponentChildren } | null>(null);

  const showAt = useCallback((x: number, y: number, content: ComponentChildren) => setState({ x, y, content }), []);
  const show = useCallback((anchor: Element, content: ComponentChildren) => {
    const host = hostRef.current;
    if (!host) return;
    const hr = host.getBoundingClientRect();
    const r = anchor.getBoundingClientRect();
    setState({ x: r.left + r.width / 2 - hr.left, y: r.top - hr.top, content });
  }, []);
  const hide = useCallback(() => setState(null), []);

  // 量出提示自身的大小后再定位：水平方向夹在容器内，上方放不下就翻到下方
  useLayoutEffect(() => {
    const tip = el.current;
    const host = hostRef.current;
    if (!tip || !host || !state) return;
    const w = tip.offsetWidth;
    const h = tip.offsetHeight;
    const left = Math.max(2, Math.min(host.clientWidth - w - 2, state.x - w / 2));
    const above = state.y - h - 10;
    const roomAbove = host.getBoundingClientRect().top + above;
    tip.style.left = `${left}px`;
    tip.style.top = `${roomAbove < 8 ? state.y + 18 : above}px`;
    tip.style.visibility = 'visible';
  }, [state]);

  const node = state ? (
    <div class="ev-tip" ref={el} role="status" style={{ visibility: 'hidden' }}>
      {state.content}
    </div>
  ) : null;
  return { hostRef, show, showAt, hide, node };
}

/** 给一个标记接上悬停 + 聚焦提示（两者内容相同）。anchor 缺省为标记自身。 */
export function tipHandlers(tip: TipApi, content: () => ComponentChildren, anchorSel?: string) {
  const open = (e: Event) => {
    const t = e.currentTarget as HTMLElement;
    tip.show((anchorSel && t.querySelector(anchorSel)) || t, content());
  };
  return { onPointerEnter: open, onFocus: open, onPointerLeave: tip.hide, onBlur: tip.hide };
}

/**
 * 图内的方向键导航：整张图只占一个 Tab 位，方向键在标记之间移动。
 * 用法：容器 onKeyDown={rovingKeys}，标记加 data-mark 与 tabIndex（第一个 0，其余 -1）。
 */
export function rovingKeys(e: KeyboardEvent) {
  const dir =
    e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : e.key === 'Home' ? -Infinity : e.key === 'End' ? Infinity : 0;
  if (dir === 0) return;
  const marks = Array.from((e.currentTarget as HTMLElement).querySelectorAll<HTMLElement>('[data-mark]'));
  const i = marks.indexOf(document.activeElement as HTMLElement);
  if (i < 0) return;
  const j = Math.max(0, Math.min(marks.length - 1, dir === -Infinity ? 0 : dir === Infinity ? marks.length - 1 : i + dir));
  e.preventDefault();
  if (j === i) return;
  marks[i].tabIndex = -1;
  marks[j].tabIndex = 0;
  marks[j].focus();
}

// ------------------------------------------------------------------ 表格视图
export interface Col<R> {
  label: string;
  /** 数字列：右对齐、等宽数字 */
  num?: boolean;
  cell: (row: R) => ComponentChildren;
}

/** 表格视图：图的无障碍等价物，所有数值都能在这里读到。 */
export function DataTable<R>({ caption, cols, rows, class: cls }: { caption: string; cols: Col<R>[]; rows: R[]; class?: string }) {
  return (
    <div class="ev-tablewrap">
      <table class={cx('ev-table', cls)}>
        <caption>{caption}</caption>
        <thead>
          <tr>
            {/* 第一列是行标题，始终左对齐（哪怕内容是数字） */}
            {cols.map((c, j) => (
              <th key={c.label} scope="col" data-num={c.num && j > 0 ? '1' : undefined}>
                {c.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              {cols.map((c, j) =>
                j === 0 ? (
                  <th key={c.label} scope="row">
                    {c.cell(r)}
                  </th>
                ) : (
                  <td key={c.label} data-num={c.num ? '1' : undefined}>
                    {c.cell(r)}
                  </td>
                ),
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ------------------------------------------------------------------ 尺寸
/** 量出元素的像素尺寸（SVG 图表按真实像素布局，文字才不会被缩放）。 */
export function useSize<T extends HTMLElement>(): [RefObject<T>, { w: number; h: number }] {
  const ref = useRef<T>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const read = () => {
      const w = Math.round(el.clientWidth);
      const h = Math.round(el.clientHeight);
      setSize((s) => (s.w === w && s.h === h ? s : { w, h }));
    };
    read();
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, size];
}

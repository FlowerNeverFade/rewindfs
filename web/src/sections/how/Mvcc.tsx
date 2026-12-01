/**
 * MVCC 小模型：目录项的 [born, died) 生存区间 + 每个 inode 的版本链。
 * 纯前端、自包含（不依赖内核），用来说明“看任意时刻 = 拿一个 seq 去过滤”。
 *
 * 模型与内核的做法一致，只是极度简化：单层目录、每个文件只记大小；
 * 每个操作占一个 seq；恢复（restore）也是一个新事务，而不是抹掉历史。
 * 文案里跨行的中文写成字符串，避免 JSX 在换行处补空格。
 */
import './mvcc.css';
import type { JSX } from 'preact';
import { useRef, useState } from 'preact/hooks';
import { fmtBytes } from '../../lib/format';
import { Btn, Ic } from '../../ui';
import { Stage, StageNote } from './shared';

// ------------------------------------------------------------------ 模型
interface Dirent {
  id: number;
  name: string;
  ino: number;
  born: number;
  /** null = 至今仍然存活（内核里是哨兵值 SEQ_LIVE） */
  died: number | null;
}
type How = 'create' | 'write' | 'unlink' | 'restore';
interface Version {
  seq: number;
  size: number;
  exists: boolean;
  how: How;
}
interface Model {
  head: number;
  dirents: Dirent[];
  versions: Record<number, Version[]>;
  nextIno: number;
  nextId: number;
}

/** 示意模型只留这么多个 seq 的位置 */
const MAX_SEQ = 20;
/** 版本链每行的高度（px），与 mvcc.css 的 --mv-vrow 一致 */
const VROW = 24;
const NAME_POOL = ['todo.md', 'auth.rs', 'config.rs', 'api.md', 'db.rs', 'report.txt', 'users.csv', 'lib.rs', 'Cargo.toml', 'README.md'];

const sizeFor = (ino: number, seq: number) => 320 + ((ino * 7919 + seq * 104729) % 1900);
const isLive = (d: Dirent) => d.died == null;
const liveOf = (m: Model, ino: number) => m.dirents.find((d) => d.ino === ino && isLive(d));
/** 这就是全部的“时间旅行”：born ≤ n < died */
const visibleAt = (m: Model, n: number) => m.dirents.filter((d) => d.born <= n && (d.died == null || n < d.died));
function versionAt(m: Model, ino: number, n: number): Version | undefined {
  let hit: Version | undefined;
  for (const v of m.versions[ino] ?? []) if (v.seq <= n) hit = v;
  return hit;
}

const empty = (): Model => ({ head: 0, dirents: [], versions: {}, nextIno: 2, nextId: 1 });

function create(m: Model, name: string): Model {
  const seq = m.head + 1;
  const ino = m.nextIno;
  return {
    head: seq,
    nextIno: ino + 1,
    nextId: m.nextId + 1,
    dirents: [...m.dirents, { id: m.nextId, name, ino, born: seq, died: null }],
    versions: { ...m.versions, [ino]: [{ seq, size: sizeFor(ino, seq), exists: true, how: 'create' }] },
  };
}

function write(m: Model, ino: number): Model {
  if (!liveOf(m, ino)) return m;
  const seq = m.head + 1;
  return { ...m, head: seq, versions: { ...m.versions, [ino]: [...m.versions[ino], { seq, size: sizeFor(ino, seq), exists: true, how: 'write' }] } };
}

/** 改名 = 旧目录项的区间在这里结束，新目录项从这里开始；inode 没变，所以版本链不动。 */
function rename(m: Model, ino: number, name: string): Model {
  const cur = liveOf(m, ino);
  if (!cur) return m;
  const seq = m.head + 1;
  return {
    ...m,
    head: seq,
    nextId: m.nextId + 1,
    dirents: [...m.dirents.map((d) => (d === cur ? { ...d, died: seq } : d)), { id: m.nextId, name, ino, born: seq, died: null }],
  };
}

function unlink(m: Model, ino: number): Model {
  const cur = liveOf(m, ino);
  if (!cur) return m;
  const seq = m.head + 1;
  return {
    ...m,
    head: seq,
    dirents: m.dirents.map((d) => (d === cur ? { ...d, died: seq } : d)),
    versions: { ...m.versions, [ino]: [...m.versions[ino], { seq, size: 0, exists: false, how: 'unlink' }] },
  };
}

/** 把目录恢复成 seq = t 时的样子。恢复本身占一个新的 seq，之前的历史一条都不动。 */
function restore(m: Model, t: number): Model {
  const seq = m.head + 1;
  const then = visibleAt(m, t);
  const now = visibleAt(m, m.head);
  const key = (d: Dirent) => `${d.ino}/${d.name}`;
  const thenKeys = new Set(then.map(key));
  const nowKeys = new Set(now.map(key));
  const thenInos = new Set(then.map((d) => d.ino));
  let nextId = m.nextId;
  let changed = false;
  const dirents = m.dirents.map((d) => {
    if (isLive(d) && !thenKeys.has(key(d))) {
      changed = true;
      return { ...d, died: seq };
    }
    return d;
  });
  for (const d of then) {
    if (nowKeys.has(key(d))) continue;
    dirents.push({ id: nextId++, name: d.name, ino: d.ino, born: seq, died: null });
    changed = true;
  }
  const versions = { ...m.versions };
  for (const ino of thenInos) {
    const vt = versionAt(m, ino, t)!;
    const vh = versionAt(m, ino, m.head)!;
    if (vt !== vh) {
      versions[ino] = [...versions[ino], { seq, size: vt.size, exists: true, how: 'restore' }];
      changed = true;
    }
  }
  for (const d of now) {
    // 现在有、当时还没有的文件：恢复之后不再可见
    if (!thenInos.has(d.ino) && versionAt(m, d.ino, m.head)!.exists) {
      versions[d.ino] = [...versions[d.ino], { seq, size: 0, exists: false, how: 'restore' }];
    }
  }
  return changed ? { head: seq, dirents, versions, nextIno: m.nextIno, nextId } : m;
}

/** 开场自带的 8 个操作：新建、修改、改名、删除各出现至少一次。 */
function seed(): Model {
  let m = empty();
  m = create(m, 'main.rs'); //      seq 1  ino 2
  m = create(m, 'notes.txt'); //    seq 2  ino 3
  m = write(m, 2); //               seq 3
  m = create(m, 'draft.md'); //     seq 4  ino 4
  m = write(m, 2); //               seq 5
  m = rename(m, 4, 'design.md'); // seq 6
  m = unlink(m, 3); //              seq 7
  m = write(m, 4); //               seq 8
  return m;
}

function freshName(m: Model): string {
  const taken = new Set(m.dirents.filter(isLive).map((d) => d.name));
  return NAME_POOL.find((n) => !taken.has(n)) ?? `file-${m.nextIno}.txt`;
}

function renamed(m: Model, name: string): string {
  const taken = new Set(m.dirents.filter(isLive).map((d) => d.name));
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  const base = stem.replace(/-\d+$/, '');
  for (let i = 2; ; i++) {
    const next = `${base}-${i}${ext}`;
    if (next !== name && !taken.has(next)) return next;
  }
}

const HOW_LABEL: Record<How, string> = { create: '新建', write: '修改', unlink: '删除', restore: '恢复' };
const howLabel = (v: Version) => (v.exists ? HOW_LABEL[v.how] : v.how === 'restore' ? '恢复时移除' : '删除');

// ------------------------------------------------------------------ 组件
const INITIAL = seed();
const INITIAL_VIEW = 5;

export function Mvcc() {
  const [model, setModel] = useState<Model>(INITIAL);
  /** 视图 seq；null = 跟随现在（head） */
  const [view, setView] = useState<number | null>(INITIAL_VIEW);
  const [selId, setSelId] = useState<number>(1);
  const axis = useRef<HTMLDivElement>(null);
  const dragging = useRef(false);
  const tapStart = useRef<number | null>(null);

  const head = model.head;
  const at = view == null ? head : Math.min(view, head);
  const isPast = at < head;
  const max = Math.max(12, head + 1);
  /** 横轴分成 max + 1 格，每个 seq 的刻度在自己那一格的中央 */
  const cells = max + 1;
  const x = (seq: number) => `${((seq + 0.5) / cells) * 100}%`;
  const w = (from: number, to: number) => `${((to - from) / cells) * 100}%`;

  const rows = [...model.dirents].sort((a, b) => a.born - b.born || a.id - b.id);
  const visible = visibleAt(model, at);
  const visIds = new Set(visible.map((d) => d.id));
  const sel = model.dirents.find((d) => d.id === selId) ?? rows[0];
  const selIno = sel?.ino ?? 0;
  const selLive = sel ? liveOf(model, selIno) : undefined;
  const chain = model.versions[selIno] ?? [];
  const inEffect = versionAt(model, selIno, at);
  const names = [...new Set(model.dirents.filter((d) => d.ino === selIno).map((d) => d.name))];
  const full = head >= MAX_SEQ;
  const layerState = (v: Version) => (v.seq > at ? 'future' : v === inEffect ? 'on' : 'past');

  const apply = (next: Model, select?: (m: Model) => number | undefined) => {
    if (next === model) return;
    setModel(next);
    setView(null);
    const id = select?.(next);
    if (id != null) setSelId(id);
  };
  const followIno = (ino: number) => (m: Model) => liveOf(m, ino)?.id;

  const setSeq = (n: number) => {
    const v = Math.max(0, Math.min(head, Math.round(n)));
    setView(v >= head ? null : v);
  };
  const seqFromPointer = (clientX: number) => {
    const r = axis.current!.getBoundingClientRect();
    return ((clientX - r.left) / r.width) * cells - 0.5;
  };
  const onDown = (e: JSX.TargetedPointerEvent<HTMLDivElement>) => {
    dragging.current = true;
    e.currentTarget.setPointerCapture(e.pointerId);
    setSeq(seqFromPointer(e.clientX));
  };
  const onMove = (e: JSX.TargetedPointerEvent<HTMLDivElement>) => {
    if (dragging.current) setSeq(seqFromPointer(e.clientX));
  };
  const onUp = () => {
    dragging.current = false;
  };
  // 表格区域：鼠标可以直接拖；触屏上这里留给横向滚动，轻点才移动游标
  const onTrackDown = (e: JSX.TargetedPointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'touch') {
      tapStart.current = e.clientX;
      return;
    }
    onDown(e);
  };
  const onTrackUp = (e: JSX.TargetedPointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'touch' && tapStart.current != null && Math.abs(e.clientX - tapStart.current) < 8) setSeq(seqFromPointer(e.clientX));
    tapStart.current = null;
    onUp();
  };
  const onKey = (e: KeyboardEvent) => {
    const step: Record<string, number> = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1, PageDown: -3, PageUp: 3 };
    if (e.key in step) setSeq(at + step[e.key]);
    else if (e.key === 'Home') setSeq(0);
    else if (e.key === 'End') setSeq(head);
    else return;
    e.preventDefault();
  };

  const listing = visible
    .map((d) => {
      const vs = model.versions[d.ino];
      const v = versionAt(model, d.ino, at)!;
      return { d, v, no: vs.indexOf(v) + 1 };
    })
    .sort((a, b) => (a.d.name < b.d.name ? -1 : 1));

  return (
    <Stage class="mv">
      <div class="mv-root" data-now={isPast ? undefined : '1'} style={{ '--mv-n': cells } as JSX.CSSProperties}>
        <div class="mv-bar-top">
          <div class="mv-actions">
            <Btn size="sm" disabled={full} onClick={() => apply(create(model, freshName(model)), (m) => m.dirents[m.dirents.length - 1].id)}>
              <Ic.Plus />
              新建文件
            </Btn>
            <Btn size="sm" disabled={full || !selLive} onClick={() => apply(write(model, selIno))}>
              <Ic.Pencil />
              修改
            </Btn>
            <Btn size="sm" disabled={full || !selLive} onClick={() => apply(rename(model, selIno, renamed(model, selLive!.name)), followIno(selIno))}>
              <Ic.Swap />
              改名
            </Btn>
            <Btn size="sm" disabled={full || !selLive} onClick={() => apply(unlink(model, selIno))}>
              <Ic.Trash />
              删除
            </Btn>
            <span class="mv-target">
              {sel ? (
                <>
                  {'作用于 '}
                  <b class="mono">{selLive?.name ?? sel.name}</b>
                  {selLive ? '，点表里的一行可以换' : '：它现在不在目录里。把游标拖回它还在的时刻，就可以恢复'}
                </>
              ) : (
                '目录是空的，先新建一个文件'
              )}
            </span>
          </div>
          <div class="mv-actions">
            {full && <span class="mv-full">示意模型只留了 {MAX_SEQ} 个 seq 的位置</span>}
            <Btn
              size="sm"
              variant="ghost"
              onClick={() => {
                setModel(INITIAL);
                setView(INITIAL_VIEW);
                setSelId(1);
              }}
            >
              <Ic.Reset />
              重置
            </Btn>
            <StageNote kind="sketch">示意</StageNote>
          </div>
        </div>

        <div class="mv-grid">
          <div class="mv-main">
            <div class="mv-scroll">
              <div class="mv-chart">
                {/* 表头 + seq 轴 */}
                <div class="mv-row mv-row--head">
                  <span class="mv-th">目录项</span>
                  <span class="mv-th mv-num">ino</span>
                  <span class="mv-th mv-num" data-hl="1">
                    born
                  </span>
                  <span class="mv-th mv-num" data-hl="1">
                    died
                  </span>
                  <div class="mv-axis" ref={axis} onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp}>
                    {Array.from({ length: max + 1 }, (_, i) => (
                      <span key={i} class="mv-tick num" data-head={i === head ? '1' : undefined} data-future={i > head ? '1' : undefined} style={{ left: x(i) }}>
                        {i}
                      </span>
                    ))}
                    <span class="mv-headmark" style={{ left: x(head) }}>
                      现在
                    </span>
                    <button
                      type="button"
                      class="mv-knob num"
                      role="slider"
                      aria-label="视图 seq"
                      aria-orientation="horizontal"
                      aria-valuemin={0}
                      aria-valuemax={head}
                      aria-valuenow={at}
                      aria-valuetext={isPast ? `seq ${at}` : `seq ${at}，现在`}
                      style={{ left: x(at) }}
                      onKeyDown={onKey}
                    >
                      {at}
                    </button>
                  </div>
                </div>

                {/* 目录项表：每个目录项一行，右边是它的生存区间 */}
                {rows.map((d) => (
                  <button
                    type="button"
                    key={d.id}
                    class="mv-row"
                    data-vis={visIds.has(d.id) ? '1' : undefined}
                    aria-pressed={d.id === sel?.id}
                    title={`${d.name}：[${d.born}, ${d.died ?? '∞'})`}
                    onClick={() => setSelId(d.id)}
                  >
                    <span class="mv-name mono">{d.name}</span>
                    <span class="mv-num mono">{d.ino}</span>
                    <span class="mv-num mono">{d.born}</span>
                    <span class="mv-num mono" data-inf={d.died == null ? '1' : undefined}>
                      {d.died ?? '∞'}
                    </span>
                    <span class="mv-track">
                      <i class="mv-ival" data-live={d.died == null ? '1' : undefined} style={{ left: x(d.born), width: w(d.born, d.died ?? max + 0.5) }} />
                      <i class="mv-dot" style={{ left: x(d.born) }} />
                      {d.died != null && <i class="mv-ring" style={{ left: x(d.died) }} />}
                    </span>
                  </button>
                ))}
                {rows.length === 0 && <div class="mv-none">还没有任何目录项。</div>}

                {/* 选中文件的版本链：左边一行一个版本，右边一层压一层 */}
                {sel && (
                  <div class="mv-chain">
                    <div class="mv-chain__head">
                      <b>版本链</b>
                      <span class="mono">ino {selIno}</span>
                      <span class="mv-chain__names mono">{names.join(' → ')}</span>
                    </div>
                    <div class="mv-chain__body">
                      {chain.map((v, i) => (
                        <div key={v.seq} class="mv-vrow" data-state={layerState(v)} data-gone={v.exists ? undefined : '1'}>
                          <span class="mono">v{i + 1}</span>
                          <span>{howLabel(v)}</span>
                          <span class="mv-vrow__meta mono">
                            {v.exists ? `${fmtBytes(v.size)} · ` : ''}
                            seq {v.seq}
                          </span>
                        </div>
                      ))}
                      <div class="mv-layers">
                        {chain.map((v, i) => (
                          <i
                            key={v.seq}
                            class="mv-layer"
                            data-state={layerState(v)}
                            data-gone={v.exists ? undefined : '1'}
                            style={{ left: x(v.seq), top: `${i * VROW + 4}px` }}
                          />
                        ))}
                      </div>
                    </div>
                  </div>
                )}

                {/* 贯穿全图的游标线；这一整块都可以拖 */}
                <div class="mv-cursor" aria-hidden="true" onPointerDown={onTrackDown} onPointerMove={onMove} onPointerUp={onTrackUp} onPointerCancel={onTrackUp}>
                  <i style={{ left: x(at) }} />
                </div>
              </div>
            </div>

            <div class="mv-caption">
              <span class="mv-keys">
                <span>
                  <i class="mv-dot" />
                  born：从这个 seq 起可见（含）
                </span>
                <span>
                  <i class="mv-ring" />
                  died：到这个 seq 为止（不含），∞ 表示至今还在
                </span>
              </span>
              <p>游标落在版本链的哪一层，那一刻读到的就是哪个版本。改名不产生新版本：变的是目录项，inode 没变。</p>
            </div>
          </div>

          {/* 那一刻的目录 */}
          <aside class="mv-side" aria-live="polite">
            <h4 class="mv-side__title">
              {isPast ? (
                <>
                  <span class="mono">seq = {at}</span> 时，目录里有 {listing.length} 项
                </>
              ) : (
                <>
                  现在（<span class="mono">seq = {at}</span>），目录里有 {listing.length} 项
                </>
              )}
            </h4>
            {listing.length ? (
              <ul class="mv-ls mono">
                {listing.map(({ d, v, no }) => (
                  <li key={d.id}>
                    <span class="mv-ls__name">{d.name}</span>
                    <span class="mv-ls__v">v{no}</span>
                    <span class="mv-ls__size num">{fmtBytes(v.size)}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p class="mv-ls mv-ls--empty">这一刻目录还是空的。</p>
            )}
            <ol class="mv-how">
              <li>
                {'拿 '}
                <b>{at}</b>
                {' 去过滤目录项：'}
                <span class="code">
                  born ≤ {at} &lt; died
                </span>
                {`。${rows.length} 项里留下 ${listing.length} 项。`}
              </li>
              <li>
                {'每个文件取 '}
                <span class="code">seq ≤ {at}</span>
                {' 的最后一个版本。'}
              </li>
            </ol>
            {isPast ? (
              <div class="mv-restore">
                <Btn size="sm" variant="primary" disabled={full} onClick={() => apply(restore(model, at), followIno(selIno))}>
                  <Ic.Rewind />
                  把目录恢复到 seq {at}
                </Btn>
                <p>
                  {'恢复不会删掉后面的历史，而是再往前写一个事务：'}
                  <span class="code">seq {head + 1}</span>
                  {'。所以恢复本身也可以再被撤销。'}
                </p>
              </div>
            ) : (
              <p class="mv-hint">拖动 seq 轴上的游标，或者聚焦它之后按 ← →，回到过去的任意一个 seq。</p>
            )}
          </aside>
        </div>

        {/* 点题 */}
        <div class="mv-point">
          <p class="mv-point__big">看任意时刻，就是拿一个整数去过滤。</p>
          <p class="mv-point__sub">没有“拍快照”这个操作，也不拷贝任何数据：记住一个 seq 就够了，所以它的代价是 O(1)。</p>
          <dl class="mv-point__facts">
            <div>
              <dt>要记住的东西</dt>
              <dd class="mono">seq = {at}</dd>
            </div>
            <div>
              <dt>过滤的目录项</dt>
              <dd class="num">
                {rows.length} 项 → {listing.length} 项
              </dd>
            </div>
            <div>
              <dt>拷贝的数据</dt>
              <dd class="num">0 字节</dd>
            </div>
          </dl>
        </div>
      </div>
    </Stage>
  );
}

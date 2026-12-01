/**
 * 时间轴 —— 全作品的第一视觉。
 *
 * 横轴是 seq（每个操作占一格，“时间点在系统内部就是一个 seq”）；按进程分轨道；
 * 新建 / 写入的刻度向上，删除向下，改名是基线上的点；顶部的青色热力带表示那一刻操作有多密。
 * 橙色游标可拖动：它左边是“过去”，右边相对所选时刻尚未发生（变暗）。
 * restore / undo 画成一条从“现在”跳回目标时刻的橙色逆时针弧线。
 *
 * 刻度画在 canvas 上（成千上万个操作也流畅）；游标、弧线、标签是 DOM / SVG，拖动时不重绘 canvas。
 */
import './timeline.css';
import { effect } from '@preact/signals';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { Actor, Op, Seq } from '../../api/types';
import { getConsole } from '../../core/console';
import type { Lane } from '../../core/lanes';
import type { Session } from '../../core/session';
import { basename, clamp, fmtAgo, fmtAgoShort, fmtBytes, fmtClock, kindClass, KIND_LABEL, type KindClass } from '../../lib/format';
import { Btn, Chip, Ic, Panel, Seg, cx, useConfirm } from '../../ui';
import { derive, isSpot, ui, useQuery } from './state';

const ARC_H = 34; // 顶部留给游标标签与倒带弧线
const HEAT_H = 4;
/** 基线在轨道高度的这个比例处：写入（向上）远多于删除（向下），上方多留些空间 */
const BASE = 0.6;
const DOTS_H = 15; // 底部：选中文件的版本点
const MIN_SLOTS = 56;

interface Geo {
  W: number;
  H: number;
  n: number;
  sw: number;
  left: number;
  lanesY: number;
  lanesH: number;
}

function geometry(W: number, H: number, n: number): Geo {
  const sw = W / Math.max(n, MIN_SLOTS);
  return { W, H, n, sw, left: W - n * sw, lanesY: ARC_H + HEAT_H + 5, lanesH: Math.max(20, H - ARC_H - HEAT_H - 5 - DOTS_H) };
}

/** 游标位于第 k 个操作之后（k = 0 表示窗口里所有操作之前）时的 x */
const xOfK = (g: Geo, k: number) => g.left + k * g.sw;

function kOfSeq(ops: Op[], seq: Seq): number {
  if (!ops.length || seq < ops[0].seq) return 0;
  const guess = seq - ops[0].seq;
  if (guess < ops.length && ops[guess].seq === seq) return guess + 1;
  let lo = 0;
  let hi = ops.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (ops[mid].seq <= seq) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

const seqOfK = (ops: Op[], k: number): Seq => (k <= 0 ? (ops[0]?.seq ?? 1) - 1 : ops[Math.min(k, ops.length) - 1].seq);

interface Palette {
  create: string;
  write: string;
  delete: string;
  rename: string;
  meta: string;
  rewind: string;
  tag: string;
  line: string;
  cyan: string;
  red: string;
  bg: string;
}

function readPalette(el: Element): Palette {
  const cs = getComputedStyle(el);
  const v = (name: string) => cs.getPropertyValue(name).trim();
  return {
    create: v('--green'), write: v('--yellow'), delete: v('--red'), rename: v('--text-1'), meta: v('--text-2'),
    rewind: v('--primary'), tag: v('--cyan'), line: v('--line'), cyan: v('--cyan'), red: v('--red'), bg: v('--bg-1'),
  };
}

const easeOut = (t: number) => 1 - (1 - t) ** 3;

interface DrawInput {
  ops: Op[];
  laneOf: (actor: number) => number;
  laneCount: number;
  selectedIno: number | null;
  born: Map<Seq, number>;
}

/** 画刻度。返回是否还有刻度处于“长出来”的动画中（需要继续重绘）。 */
function drawTape(ctx: CanvasRenderingContext2D, g: Geo, pal: Palette, input: DrawInput, dpr: number): boolean {
  const { ops, laneOf, laneCount, selectedIno, born } = input;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, g.W, g.H);
  const now = performance.now();
  let animating = false;
  const laneH = g.lanesH / laneCount;
  const up = laneH * BASE - 5;
  const down = laneH * (1 - BASE) - 4;
  const tw = clamp(g.sw - 2, 1, 3);

  // 轨道：相邻轨道之间一条发丝线，每条轨道一根基线
  ctx.fillStyle = pal.line;
  for (let l = 0; l < laneCount; l++) {
    ctx.globalAlpha = 1;
    ctx.fillRect(0, Math.round(g.lanesY + laneH * (l + BASE)), g.W, 1);
    if (l > 0) {
      ctx.globalAlpha = 0.45;
      ctx.fillRect(0, Math.round(g.lanesY + laneH * l), g.W, 1);
    }
  }
  ctx.globalAlpha = 1;

  // 热力带：以每个操作前后 1 秒内的操作数表示“密度”，单一色相、越密越亮
  let lo = 0;
  let hi = 0;
  for (let i = 0; i < ops.length; i++) {
    const t = ops[i].time_ms;
    while (ops[lo].time_ms < t - 1000) lo++;
    while (hi < ops.length && ops[hi].time_ms <= t + 1000) hi++;
    const density = hi - lo;
    ctx.globalAlpha = 0.12 + 0.78 * clamp(Math.log2(density) / 5, 0, 1);
    ctx.fillStyle = pal.cyan;
    const x = g.left + i * g.sw;
    ctx.fillRect(x, ARC_H, Math.ceil(g.sw) + 0.5, HEAT_H);
  }
  ctx.globalAlpha = 1;

  const round = (x: number, y: number, w: number, h: number, up: boolean) => {
    const r = Math.min(1.5, w / 2, h / 2);
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(x, y, w, h, up ? [r, r, 0, 0] : [0, 0, r, r]);
    else ctx.rect(x, y, w, h);
    ctx.fill();
  };

  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    const cx = g.left + (i + 0.5) * g.sw;
    const x = cx - tw / 2;
    let grow = 1;
    const b = born.get(op.seq);
    if (b != null) {
      const t = (now - b) / 260;
      if (t < 1) {
        grow = easeOut(Math.max(0.05, t));
        animating = true;
      } else born.delete(op.seq);
    }
    const k = kindClass(op.kind);
    if (k === 'rewind') {
      // restore / undo：贯穿所有轨道的橙色线
      ctx.fillStyle = pal.rewind;
      ctx.fillRect(cx - 1, ARC_H, 2, (HEAT_H + 5 + g.lanesH) * grow);
      continue;
    }
    if (k === 'tag') {
      ctx.fillStyle = pal.tag;
      ctx.beginPath();
      ctx.moveTo(cx - 4, g.lanesY);
      ctx.lineTo(cx + 4, g.lanesY);
      ctx.lineTo(cx, g.lanesY + 6);
      ctx.fill();
      continue;
    }
    const lane = Math.max(0, laneOf(op.actor));
    const base = Math.round(g.lanesY + laneH * (lane + BASE));
    const denied = op.flags.includes('denied');
    const suspicious = op.flags.includes('suspicious');
    if (denied) {
      // 被 Guardian 拒绝的操作：空心
      ctx.strokeStyle = pal.red;
      ctx.lineWidth = 1;
      const h = Math.min(up, 16);
      ctx.strokeRect(Math.round(cx - 1.5) + 0.5, base - h + 0.5, 3, h - 1);
      continue;
    }
    if (k === 'rename' || k === 'meta') {
      ctx.fillStyle = suspicious ? pal.red : k === 'rename' ? pal.rename : pal.meta;
      ctx.beginPath();
      ctx.arc(cx, base + 0.5, (k === 'rename' ? 2.3 : 1.6) * grow, 0, Math.PI * 2);
      ctx.fill();
      continue;
    }
    const scale = (bytes: number) => clamp(Math.log2(1 + bytes) / 15.5, 0, 1);
    if (k === 'delete') {
      const h = (Math.min(8, down) + Math.max(0, down - 8) * scale(op.size_before)) * grow;
      ctx.fillStyle = pal.delete;
      round(x, base + 1, tw, h, false);
    } else {
      const h = (k === 'create' ? Math.min(8, up) : 6 + (up - 6) * scale(op.bytes)) * grow;
      ctx.fillStyle = suspicious ? pal.red : k === 'create' ? pal.create : pal.write;
      round(x, base - h, tw, h, true);
      if (suspicious && tw >= 2) ctx.fillRect(x - 1, base - h - 3, tw + 2, 2);
    }
  }

  // 选中文件的版本点
  if (selectedIno != null) {
    const y = g.H - DOTS_H / 2;
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i];
      if (op.ino !== selectedIno || op.flags.includes('denied')) continue;
      const k = kindClass(op.kind);
      ctx.fillStyle = k === 'delete' ? pal.delete : k === 'create' ? pal.create : k === 'rename' ? pal.rename : op.flags.includes('suspicious') ? pal.red : pal.write;
      ctx.beginPath();
      ctx.arc(g.left + (i + 0.5) * g.sw, y, 2.6, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  return animating;
}

function opSummary(op: Op, actor: Actor | undefined): string {
  const who = !actor ? '?' : actor.id === 0 ? 'RewindFS' : `${actor.comm}[${actor.pid}]`;
  let tail = '';
  if (op.kind === 'write') tail = ` · +${fmtBytes(op.bytes)}${op.entropy != null ? ` · 熵 ${op.entropy.toFixed(1)}` : ''}`;
  if (op.kind === 'rename' && op.path2) tail = ` → ${basename(op.path2)}`;
  if (op.flags.includes('denied')) tail += ' · 已拒绝';
  else if (op.flags.includes('suspicious')) tail += ' · 可疑';
  return `${who} · ${KIND_LABEL[op.kind]} ${op.path}${tail}`;
}

const LEGEND: [KindClass, string][] = [
  ['create', '新建'],
  ['write', '写入'],
  ['delete', '删除'],
  ['rename', '改名'],
  ['rewind', '倒带'],
];

export function Timeline({ session }: { session: Session }) {
  const trackRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const headRef = useRef<HTMLDivElement>(null);
  const futureRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [hover, setHover] = useState<{ op: Op; x: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const born = useRef(new Map<Seq, number>());
  const seen = useRef<{ seq: Seq; epoch: number }>({ seq: -1, epoch: -1 });

  const allOps = session.ops.value;
  const zoom = ui.zoom.value;
  const ops = useMemo(() => (zoom && allOps.length > zoom ? allOps.slice(allOps.length - zoom) : allOps), [allOps, zoom]);
  const head = session.head.value;
  const at = session.at.value;
  const past = session.isPast.value;
  const now = session.now.value;
  const actors = session.actors.value;
  const { lanes, laneOf } = derive(session).lanes.value;
  const selected = session.selected.value;
  const marks = session.marks.value;
  const g = useMemo(() => geometry(size.w, size.h, ops.length), [size, ops.length]);

  // 尺寸
  useEffect(() => {
    const el = trackRef.current!;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    setSize({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, []);

  // 新到的操作：登记“出生时间”，刻度从基线长出来
  useEffect(() => {
    const epoch = session.epoch.value;
    const last = ops.length ? ops[ops.length - 1].seq : 0;
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (seen.current.epoch === epoch && seen.current.seq >= 0 && !reduce) {
      const t = performance.now();
      for (let i = ops.length - 1; i >= 0 && ops[i].seq > seen.current.seq; i--) born.current.set(ops[i].seq, t);
    } else born.current.clear();
    seen.current = { seq: last, epoch };
  }, [ops, session.epoch.value]);

  // 画 canvas
  useEffect(() => {
    const canvas = canvasRef.current!;
    if (!g.W || !g.H) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    if (canvas.width !== Math.round(g.W * dpr) || canvas.height !== Math.round(g.H * dpr)) {
      canvas.width = Math.round(g.W * dpr);
      canvas.height = Math.round(g.H * dpr);
    }
    const ctx = canvas.getContext('2d')!;
    const pal = readPalette(canvas);
    let raf = 0;
    const frame = () => {
      const more = drawTape(ctx, g, pal, { ops, laneOf, laneCount: lanes.length, selectedIno: selected?.ino ?? null, born: born.current }, dpr);
      if (more) raf = requestAnimationFrame(frame);
    };
    frame();
    return () => cancelAnimationFrame(raf);
  }, [g, ops, lanes.length, laneOf, selected?.ino]);

  // 游标位置：直接写 DOM，不触发组件重渲染
  useEffect(() => {
    return effect(() => {
      const seq = session.at.value;
      const x = xOfK(g, kOfSeq(ops, seq));
      if (headRef.current) {
        headRef.current.style.transform = `translateX(${x}px)`;
        headRef.current.dataset.side = x > g.W - 300 ? 'left' : 'right';
      }
      if (futureRef.current) futureRef.current.style.left = `${x}px`;
    });
  }, [g, ops, session]);

  // 拖动
  const seqAt = (clientX: number): Seq => {
    const rect = trackRef.current!.getBoundingClientRect();
    return seqOfK(ops, clamp(Math.round((clientX - rect.left - g.left) / g.sw), 0, ops.length));
  };
  const onPointerDown = (e: PointerEvent) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest('button')) return;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    setDragging(true);
    setHover(null);
    session.setView(seqAt(e.clientX));
  };
  const onPointerMove = (e: PointerEvent) => {
    if (dragging) {
      session.setView(seqAt(e.clientX));
      return;
    }
    const rect = trackRef.current!.getBoundingClientRect();
    const i = Math.floor((e.clientX - rect.left - g.left) / g.sw);
    const op = ops[i];
    setHover(op && e.clientY - rect.top > ARC_H ? { op, x: g.left + (i + 0.5) * g.sw } : null);
  };
  const endDrag = () => setDragging(false);

  const step = (delta: number) => session.setView(clamp(at + delta, seqOfK(ops, 0), head));
  const onKey = (e: KeyboardEvent) => {
    const big = e.shiftKey ? 10 : 1;
    if (e.key === 'ArrowLeft') step(-big);
    else if (e.key === 'ArrowRight') step(big);
    else if (e.key === 'Home') session.setView(seqOfK(ops, 0));
    else if (e.key === 'End') session.setView(null);
    else if (e.key === 'PageUp') step(-25);
    else if (e.key === 'PageDown') step(25);
    else return;
    e.preventDefault();
  };

  // 恢复到这一刻会发生什么（= 那时相对现在的差异）
  const preview = useQuery(
    async () => (past ? (await session.call('diff', { from: at, to: 'head' })).summary : null),
    [at, head, past],
  );
  // 实时模式下这一下改的是真实数据：先“上膛”，再点一次才执行
  const restoreHere = useConfirm(!session.sim, () => {
    const con = getConsole(session);
    void con.run(`rewind restore / --at @${at}`);
  });

  const atTime = session.timeOf(Math.max(at, seqOfK(ops, 0) + 1));
  const laneH = g.lanesH / lanes.length;
  const axis = useMemo(() => {
    if (!g.W || ops.length < 2) return [];
    const count = Math.max(2, Math.min(8, Math.floor(g.W / 190)));
    const out: { x: number; label: string }[] = [];
    for (let j = 0; j < count; j++) {
      const k = Math.round((j / count) * ops.length);
      const x = xOfK(g, k);
      if (x < 30) continue;
      const label = fmtAgoShort(ops[Math.max(0, k - 1)].time_ms, now);
      // 同一秒里挤着几十个操作时，相邻标签会相同：只留第一个
      if (out.length && out[out.length - 1].label === label) continue;
      out.push({ x, label });
    }
    return out;
  }, [g, ops, now]);

  return (
    <Panel
      id="pg-timeline"
      class="pg-tl"
      spot={isSpot('timeline')}
      tone={past ? 'past' : undefined}
      icon={<Ic.History />}
      title="时间轴"
      head={
        <div class="pg-tl__readout" aria-live="off">
          <span class="num">
            seq <b>{at}</b>
            <span class="faint"> / {head}</span>
          </span>
          {past ? (
            <>
              <span class="pg-tl__when">
                {fmtClock(atTime)}，{fmtAgo(atTime, now)}
              </span>
              {preview.data && (
                <span class="pg-tl__preview" title="把一切恢复到这一刻，会发生什么">
                  <Chip tone="green">找回 {preview.data.deleted}</Chip>
                  <Chip tone="yellow">改回 {preview.data.modified + preview.data.renamed}</Chip>
                  <Chip tone="red">移除 {preview.data.added}</Chip>
                </span>
              )}
            </>
          ) : (
            <span class="pg-tl__when pg-tl__when--now">现在</span>
          )}
        </div>
      }
      tools={
        <>
          <ul class="pg-tl__legend" aria-label="图例">
            {LEGEND.map(([k, label]) => (
              <li key={k} data-k={k}>
                <i />
                {label}
              </li>
            ))}
          </ul>
          <Seg
            label="显示范围"
            value={String(zoom)}
            onChange={(v) => (ui.zoom.value = +v)}
            options={[
              { value: '0', label: '全部' },
              { value: '120', label: '最近 120' },
              { value: '40', label: '最近 40' },
            ]}
          />
          {past && (
            <Btn size="sm" onClick={() => session.setView(null)}>
              <Ic.FastForward size={14} />
              回到现在
            </Btn>
          )}
        </>
      }
      bodyClass="pg-tl__body"
    >
      <div class="pg-tl__gutter" aria-hidden="true">
        {lanes.map((lane: Lane, i: number) => (
          <div key={lane.id} class="pg-tl__lane" data-tone={lane.tone} style={{ top: `${g.lanesY + laneH * (i + BASE)}px` }}>
            {lane.frozen && <Ic.Snowflake size={12} />}
            <span class="pg-tl__lane-name">{lane.label}</span>
            {/* 真实系统的进程号有七位，会把会话名挤没：有会话名时就不在这里写进程号了（操作流里有） */}
            {lane.pid != null && lane.id !== -1 && !(lane.named && !session.sim) && <span class="pg-tl__lane-pid">{lane.pid}</span>}
          </div>
        ))}
        {selected && (
          <div class="pg-tl__lane pg-tl__lane--file" style={{ top: `${g.H - DOTS_H / 2}px` }} title="选中文件的每个版本在时间轴上的位置">
            <span class="pg-tl__lane-name">{basename(selected.path)}</span>
          </div>
        )}
      </div>

      <div
        class={cx('pg-tl__track', dragging && 'is-dragging')}
        ref={trackRef}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onPointerLeave={() => setHover(null)}
      >
        <canvas ref={canvasRef} class="pg-tl__canvas" />
        <div class="pg-tl__future" ref={futureRef} />

        <svg class="pg-tl__arcs" width={g.W} height={ARC_H + 2} aria-hidden="true">
          {marks.map((m) => {
            const from = xOfK(g, kOfSeq(ops, m.seq)) - g.sw / 2;
            const target = m.kind === 'restore' ? m.at_seq : m.from_seq != null ? m.from_seq - 1 : undefined;
            if (target == null || from < g.left) return null;
            const to = Math.max(g.left + 3, xOfK(g, kOfSeq(ops, target)));
            const span = from - to;
            if (span < 6) return null;
            const lift = Math.min(ARC_H - 8, 10 + span * 0.12);
            const y = ARC_H;
            return (
              <g key={m.seq} class="pg-tl__arc">
                <path d={`M${from} ${y} C${from - span * 0.22} ${y - lift * 1.35} ${to + span * 0.22} ${y - lift * 1.35} ${to} ${y - 1}`} pathLength={1} />
                <polygon points={`${to},${y} ${to + 7},${y - 9} ${to - 2.5},${y - 9.5}`} />
              </g>
            );
          })}
        </svg>

        {hover && !dragging && (
          <div class="pg-tl__hover" style={{ left: `${hover.x}px` }} data-side={hover.x > g.W - 340 ? 'left' : 'right'}>
            <i />
            <div class="pg-tl__tip">
              <b class="num">
                @{hover.op.seq} · {fmtClock(hover.op.time_ms)}
              </b>
              <span>{opSummary(hover.op, actors[hover.op.actor])}</span>
            </div>
          </div>
        )}

        <div
          class={cx('pg-tl__head', past && 'is-past')}
          ref={headRef}
          role="slider"
          tabIndex={0}
          aria-label="时间游标"
          aria-orientation="horizontal"
          aria-valuemin={seqOfK(ops, 0)}
          aria-valuemax={head}
          aria-valuenow={at}
          aria-valuetext={past ? `seq ${at}，${fmtAgo(atTime, now)}` : `现在，seq ${head}`}
          onKeyDown={onKey}
        >
          <div class="pg-tl__flag">
            {past ? (
              <button type="button" class="pg-tl__restore" data-act="restore-here" data-armed={restoreHere.armed ? '1' : undefined} onClick={restoreHere.onClick}>
                <Ic.Rewind size={14} />
                {restoreHere.armed ? '再点一次：恢复真实数据' : '把一切恢复到这一刻'}
              </button>
            ) : (
              <span class="pg-tl__nowpill">现在</span>
            )}
          </div>
        </div>
      </div>

      <div class="pg-tl__axis" aria-hidden="true">
        {axis.map((a) => (
          <span key={a.x} style={{ left: `${a.x}px` }}>
            {a.label}
          </span>
        ))}
        <span class="pg-tl__axis-now" style={{ left: `${g.W}px` }}>
          现在
        </span>
      </div>
    </Panel>
  );
}

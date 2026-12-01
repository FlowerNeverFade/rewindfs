/**
 * “真机回放”：实测证据分区的最后一个子区块。
 *
 * 在服务器上录下的终端（asciicast v2，`bench/results/demos/*.cast`）在构建期内联进来
 * （vite.config.ts 的 rewindCastsInline → `virtual:rewind-casts`），这里用自带的终端模拟器（vt.ts）回放：
 * 不自动播放，滚出视口自动暂停，播完停在最后一帧；一份录制都没有时显示留位的空状态。
 * 终端的字号与尺寸全由 CSS 按 cols / rows 算出（见 replay.css），这里不做任何测量。
 */
import './replay.css';
import type { ComponentChildren, JSX } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { signal, useComputed, useSignal, type Signal } from '@preact/signals';
import { casts } from 'virtual:rewind-casts';
import { Btn, Chip, Ic, Panel, Seg, TodoFlag, cx } from '../../ui';
import { CastPlayback, firstFrameTime, parseCast, type Cast } from './cast';
import { BOLD, DEFAULT_COLOR, DIM, HIDDEN, INVERSE, ITALIC, STRIKE, UNDERLINE, rgbOf, type Cell, type Row } from './vt';

// ---------------------------------------------------------------- 数据

/** 文件名（不带扩展名）→ 列表里的标题；不在表里的用录制头里的 title，再没有就用文件名 */
const TITLES: Record<string, string> = {
  'demo1-slip': '手滑 rm -rf，再找回来',
  'demo2-agent': '只撤销 AI Agent 做的事',
  'demo3-ransom': '勒索加密被冻结并回滚',
  mount: '挂载与版本',
  selftest: '录制器自检',
};

/** 交付时应当有的几段：还没录的在列表里标成“待录制” */
const EXPECTED = ['demo1-slip', 'demo2-agent', 'demo3-ransom', 'mount'];

/**
 * 说明文字按录制内容如实写，按文件名判断：
 * 只有 demo* / mount 这几段是在真实挂载的 RewindFS 上录的，才用“真实挂载”的说法；
 * selftest 是录制器自检，在服务器的普通目录里录的，画面里没有 RewindFS —— 单独用黄色提示讲明
 * （发布版不内联它，见 vite.config.ts 的 CASTS_SKIP；这段逻辑只在开发时手工放进别的录制才用得上）。
 */
const isMounted = (name: string) => name === 'mount' || name.startsWith('demo');
const SELFTEST = 'selftest';

/** 空状态下终端画框的尺寸：与计划中的演示录制一致 */
const PLACEHOLDER_SIZE = { cols: 64, rows: 16 };

interface CastFile {
  name: string;
  text: string;
  bytes: number;
}

interface Recording {
  name: string;
  title: string;
  cast: Cast;
  /** 封面帧（第一帧非空画面）在播放时间轴上的时刻 */
  poster: number;
}

function load(files: CastFile[]): { recs: Recording[]; bad: string[] } {
  const recs: Recording[] = [];
  const bad: string[] = [];
  for (const f of files) {
    const cast = parseCast(f.text);
    if (!cast || cast.events.length === 0) {
      bad.push(f.name);
      continue;
    }
    recs.push({ name: f.name, title: TITLES[f.name] ?? cast.header.title ?? f.name, cast, poster: firstFrameTime(cast) });
  }
  return { recs, bad };
}

// ---------------------------------------------------------------- 小工具

type Rate = '1' | '2' | '4';
const RATES: { value: Rate; label: string }[] = [
  { value: '1', label: '1×' },
  { value: '2', label: '2×' },
  { value: '4', label: '4×' },
];

/** 进度条上 ← / → 每次跳的秒数 */
const SEEK_STEP = 5;
/** 一帧最多推进这么久（秒）：标签页切走再回来，不至于一下子跳过一大段 */
const MAX_FRAME = 0.25;
/** 终端窗口露在视口里的比例低于这个值，就当作滚出了视口（自动暂停） */
const OUT_OF_VIEW = 0.15;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** 秒 → m:ss */
function clock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** 总时长四舍五入到秒；当前时刻向下取整，播到头时与总时长一致 */
const clockTotal = (duration: number) => clock(Math.round(duration));
const clockNow = (t: number, duration: number) => (t >= duration ? clockTotal(duration) : clock(Math.min(t, Math.round(duration))));

/** 录制头里的 timestamp（Unix 秒）→ 本地时间 */
function recordedAt(ts: number): { iso: string; text: string } {
  const d = new Date(ts * 1000);
  return {
    iso: d.toISOString(),
    text: d.toLocaleString('zh-CN', { year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }),
  };
}

// ---------------------------------------------------------------- 画面：行 → DOM

/** 调色板下标 / 真彩色 → CSS 颜色；默认色返回 null（由 .rp-screen 的前景、背景决定） */
function cssColor(c: number): string | null {
  if (c === DEFAULT_COLOR) return null;
  if (c < 16) return `var(--rp-c${c})`; // ANSI 16 色映射到品牌色，见 replay.css
  const rgb = rgbOf(c);
  return rgb === null ? null : `#${rgb.toString(16).padStart(6, '0')}`; // 256 色与真彩色按原值
}

/** 0–15 号里映射到品牌色的那些：在深色主题上都是亮色 */
const themeLight = (c: number) => (c >= 1 && c <= 7) || (c >= 9 && c <= 15);

interface Look {
  cls: string | undefined;
  style: string | undefined;
}
const looks = new Map<string, Look | null>();

/** 一组属性对应的 class / style；全是默认值时返回 null（不必包 span） */
function lookOf(c: Cell): Look | null {
  if (c.fg === DEFAULT_COLOR && c.bg === DEFAULT_COLOR && c.attrs === 0) return null;
  const key = `${c.fg},${c.bg},${c.attrs}`;
  const hit = looks.get(key);
  if (hit !== undefined) return hit;

  let fg = cssColor(c.fg);
  let bg = cssColor(c.bg);
  let fgLight = c.fg === DEFAULT_COLOR || themeLight(c.fg);
  let bgLight = themeLight(c.bg);
  if (c.attrs & INVERSE) {
    const f = fg ?? 'var(--rp-fg)';
    fg = bg ?? 'var(--rp-bg)';
    bg = f;
    [fgLight, bgLight] = [bgLight, fgLight];
  }
  // 品牌色都偏亮：拿它当背景时，同样偏亮的前景（比如 ls 的“白字蓝底”“蓝字绿底”）会糊成一片，换成深色字。
  // 256 色与真彩色是录制里明确指定的原值，不动。
  if (bgLight && fgLight) fg = 'var(--rp-bg)';
  if (c.attrs & HIDDEN) fg = 'transparent';
  const cls = cx(
    bg !== null && 'rp-bg',
    !!(c.attrs & BOLD) && 'rp-b',
    !!(c.attrs & DIM) && 'rp-dim',
    !!(c.attrs & ITALIC) && 'rp-i',
    !!(c.attrs & UNDERLINE) && 'rp-u',
    !!(c.attrs & STRIKE) && 'rp-s',
  );
  const style = (fg !== null ? `color:${fg};` : '') + (bg !== null ? `background:${bg};` : '');
  const look: Look = { cls: cls || undefined, style: style || undefined };
  if (looks.size >= 4096) looks.clear(); // 真彩色渐变之类能造出很多种组合：别让缓存一直涨
  looks.set(key, look);
  return look;
}

/**
 * 制表符里常用的那些自己画（见 replay.css 的 .rp-box）：它们的字形来自回退字体，宽度、高度都对不上格子，
 * 横线会断成虚线、竖线在行间断开。值是四个方向的位：上 1、下 2、左 4、右 8；粗线、双线、圆角都按细线画。
 */
const BOX: Record<number, number> = {
  0x2500: 12, 0x2501: 12, 0x2502: 3, 0x2503: 3, 0x250c: 10, 0x250f: 10, 0x2510: 6, 0x2513: 6, 0x2514: 9, 0x2517: 9,
  0x2518: 5, 0x251b: 5, 0x251c: 11, 0x2523: 11, 0x2524: 7, 0x252b: 7, 0x252c: 14, 0x2533: 14, 0x2534: 13, 0x253b: 13,
  0x253c: 15, 0x254b: 15, 0x2550: 12, 0x2551: 3, 0x2554: 10, 0x2557: 6, 0x255a: 9, 0x255d: 5, 0x2560: 11, 0x2563: 7,
  0x2566: 14, 0x2569: 13, 0x256c: 15, 0x256d: 10, 0x256e: 6, 0x256f: 5, 0x2570: 9, 0x2574: 4, 0x2575: 1, 0x2576: 8, 0x2577: 2,
};
const BOX_CLASS = Array.from({ length: 16 }, (_, m) =>
  cx('rp-n rp-box', !!(m & 1) && 'rp-box-u', !!(m & 2) && 'rp-box-d', !!(m & 4) && 'rp-box-l', !!(m & 8) && 'rp-box-r'),
);

const eighths = (n: number) => `${n * 12.5}%`;

/**
 * 自己画的字符：制表符和方块元素（进度条、柱状小图常用）。返回定宽盒子的 class / style；
 * 不在此列的返回 null，照常显示字形。字符本身仍留在 DOM 里，复制出来的文本不变。
 * `x` 是它所在的列：制表符的笔画按列号定位，同一列上下几行的竖线才能严丝合缝。
 */
function drawn(cp: number, x: number): { cls: string; style?: string } | null {
  if (cp < 0x2500 || cp > 0x2595) return null;
  if (cp < 0x2580) {
    const m = BOX[cp];
    return m ? { cls: BOX_CLASS[m], style: `--c:${x}` } : null;
  }
  const blk = 'rp-n rp-blk';
  if (cp === 0x2588) return { cls: blk }; // 整格
  if (cp === 0x2580) return { cls: blk, style: '--bp:top;--bh:50%' }; // 上半格
  if (cp < 0x2588) return { cls: blk, style: `--bp:bottom;--bh:${eighths(cp - 0x2580)}` }; // 下 1/8 … 7/8
  if (cp < 0x2590) return { cls: blk, style: `--bp:left;--bw:${eighths(0x2590 - cp)}` }; // 左 7/8 … 1/8
  if (cp === 0x2590) return { cls: blk, style: '--bp:right;--bw:50%' }; // 右半格
  if (cp <= 0x2593) return { cls: blk, style: `--bo:${(cp - 0x2590) * 0.25}` }; // 25% / 50% / 75% 的网点：按透明度画
  if (cp === 0x2594) return { cls: blk, style: '--bp:top;--bh:12.5%' };
  return { cls: blk, style: '--bp:right;--bw:12.5%' }; // 0x2595
}

/** 行尾这一格是不是“看不见的空白”（可以不画） */
const invisible = (c: Cell) => c.ch === ' ' && c.bg === DEFAULT_COLOR && !(c.attrs & (INVERSE | UNDERLINE | STRIKE));

/**
 * 一行 → 若干节点：属性相同的相邻格子并成一个 span。
 * ASCII 直接是文本（等宽字体自己对得齐）；宽字符和其它非 ASCII 字符各占一个定宽的小盒子，
 * 这样即使它们落到别的回退字体上，后面的列也不会错位。
 */
function renderRow(row: Row): ComponentChildren[] {
  let end = row.length;
  while (end > 0 && invisible(row[end - 1])) end--;

  const out: ComponentChildren[] = [];
  let x = 0;
  while (x < end) {
    const first = row[x];
    let stop = x + 1;
    while (stop < end && row[stop].fg === first.fg && row[stop].bg === first.bg && row[stop].attrs === first.attrs) stop++;

    const kids: ComponentChildren[] = [];
    let text = '';
    for (; x < stop; x++) {
      const c = row[x];
      if (c.w === 0) continue; // 宽字符的右半格
      if (c.w === 1 && c.ch.length === 1 && c.ch.charCodeAt(0) < 0x7f) {
        text += c.ch;
        continue;
      }
      if (text) {
        kids.push(text);
        text = '';
      }
      const d = c.w === 1 && c.ch.length === 1 ? drawn(c.ch.charCodeAt(0), x) : null;
      kids.push(
        d ? (
          <span class={d.cls} style={d.style}>
            {c.ch}
          </span>
        ) : (
          <span class={c.w === 2 ? 'rp-w' : 'rp-n'}>{c.ch}</span>
        ),
      );
    }
    if (text) kids.push(text);

    const look = lookOf(first);
    if (look) {
      out.push(
        <span class={look.cls} style={look.style}>
          {kids}
        </span>,
      );
    } else out.push(...kids);
  }
  return out;
}

/** 一行。行对象是不可变的（见 vt.ts），所以引用没变就整行跳过 */
function Line({ row }: { row: Row }) {
  return useMemo(() => <div class="rp-line">{renderRow(row)}</div>, [row]);
}

function Grid({ pb, frame }: { pb: CastPlayback; frame: Signal<number> }) {
  void frame.value; // 订阅：终端内容变了才重画
  const vt = pb.vt;
  const onWide = vt.cursorX + 1 < vt.cols && vt.cell(vt.cursorX, vt.cursorY).w === 2;
  return (
    <div class="rp-grid">
      {vt.lines().map((row, y) => (
        <Line key={y} row={row} />
      ))}
      {vt.cursorVisible && <span class="rp-cursor" style={`--x:${vt.cursorX};--y:${vt.cursorY};--w:${onWide ? 2 : 1}`} />}
    </div>
  );
}

// ---------------------------------------------------------------- 控制条

interface ControlsProps {
  time: Signal<number>;
  duration: number;
  playing: boolean;
  ended: boolean;
  /** 画面上已经有一个大的播放按钮时，控制条上这个不再用主色 */
  quiet?: boolean;
  rate: Rate;
  onToggle: () => void;
  onRestart: () => void;
  onSeek: (t: number) => void;
  /** 开始 / 结束拖动进度条 */
  onScrub: (active: boolean) => void;
  onRate: (r: Rate) => void;
  /** 空状态：整条控制条只是个样子 */
  disabled?: boolean;
}

/** 进度条：可点、可拖、可用键盘。已经放过的部分是青色（过去），播放头是橙色（现在）。 */
function Progress({ time, duration, onSeek, onScrub, onToggle, disabled }: ControlsProps) {
  const track = useRef<HTMLDivElement>(null);
  const dragging = useRef(false);
  const t = time.value;
  const ratio = duration > 0 ? clamp(t / duration, 0, 1) : 0;

  const timeAt = (clientX: number) => {
    const r = track.current?.getBoundingClientRect();
    return r && r.width > 0 ? clamp((clientX - r.left) / r.width, 0, 1) * duration : 0;
  };
  const onPointerDown = (e: JSX.TargetedPointerEvent<HTMLDivElement>) => {
    if (disabled || (e.pointerType === 'mouse' && e.button !== 0)) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragging.current = true;
    onScrub(true);
    onSeek(timeAt(e.clientX));
  };
  const onPointerMove = (e: JSX.TargetedPointerEvent<HTMLDivElement>) => {
    if (dragging.current) onSeek(timeAt(e.clientX));
  };
  const onPointerEnd = () => {
    if (!dragging.current) return;
    dragging.current = false;
    onScrub(false);
  };
  const onKeyDown = (e: JSX.TargetedKeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    let to: number | null = null;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') to = time.peek() - SEEK_STEP;
    else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') to = time.peek() + SEEK_STEP;
    else if (e.key === 'Home') to = 0;
    else if (e.key === 'End') to = duration;
    else if (e.key === ' ') {
      e.preventDefault();
      if (!e.repeat) onToggle();
      return;
    } else return;
    e.preventDefault();
    onSeek(to);
  };

  return (
    <div
      class="rp-bar"
      role="slider"
      tabIndex={disabled ? -1 : 0}
      aria-label="播放进度"
      aria-orientation="horizontal"
      aria-valuemin={0}
      aria-valuemax={Math.round(duration * 10) / 10}
      aria-valuenow={Math.round(t * 10) / 10}
      aria-valuetext={`${clockNow(t, duration)} / ${clockTotal(duration)}`}
      aria-disabled={disabled ? true : undefined}
      style={`--rp-p:${(ratio * 100).toFixed(3)}%`}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerEnd}
      onPointerCancel={onPointerEnd}
      onKeyDown={onKeyDown}
    >
      <div class="rp-bar__track" ref={track}>
        <div class="rp-bar__fill" />
        <div class="rp-bar__thumb" />
      </div>
    </div>
  );
}

function Clock({ time, duration }: { time: Signal<number>; duration: number }) {
  return (
    <span class="rp-time num" aria-hidden="true">
      {clockNow(time.value, duration)} / {clockTotal(duration)}
    </span>
  );
}

function Controls(p: ControlsProps) {
  return (
    <div class="rp-ctl" inert={p.disabled}>
      <Btn size="sm" variant={p.playing || p.quiet ? 'default' : 'primary'} class="rp-ctl__play" onClick={p.onToggle}>
        {p.playing ? <Ic.Pause /> : p.ended ? <Ic.Reset /> : <Ic.Play />}
        {p.playing ? '暂停' : p.ended ? '再放一遍' : '播放'}
      </Btn>
      <Btn size="sm" iconOnly aria-label="从头再放" data-tip="从头再放" onClick={p.onRestart}>
        <Ic.Rewind />
      </Btn>
      <Progress {...p} />
      <Clock time={p.time} duration={p.duration} />
      <Seg label="播放倍速" value={p.rate} options={RATES} onChange={p.onRate} />
    </div>
  );
}

// ---------------------------------------------------------------- 播放器

function Player({ rec }: { rec: Recording }) {
  const { cast } = rec;
  const pb = useMemo(() => {
    const p = new CastPlayback(cast);
    p.seek(rec.poster); // 未播放时显示第一帧非空画面
    return p;
  }, [rec]);
  /** 播放头（秒，播放时间轴） */
  const time = useSignal(rec.poster);
  /** 画面版本号：终端内容每变一次 +1 */
  const frame = useSignal(0);
  const [playing, setPlaying] = useState(false);
  /** 播放过或拖动过之后，收起画面中央的大播放按钮 */
  const [touched, setTouched] = useState(false);
  const [rate, setRate] = useState<Rate>('1');
  const rateRef = useRef(1);
  rateRef.current = Number(rate);
  const ended = useComputed(() => time.value >= cast.duration).value;

  const fig = useRef<HTMLElement>(null);
  const screen = useRef<HTMLDivElement>(null);
  const resumeAfterScrub = useRef(false);

  const seekTo = (t: number) => {
    const to = clamp(t, 0, cast.duration);
    if (pb.seek(to)) frame.value++;
    time.value = to;
    setTouched(true);
  };
  const toggle = () => {
    if (playing) {
      setPlaying(false);
      return;
    }
    if (time.peek() >= cast.duration) seekTo(0); // 已经播完：从头再放
    setTouched(true);
    setPlaying(true);
  };
  const restart = () => {
    seekTo(0);
    setPlaying(true);
  };
  const scrub = (active: boolean) => {
    if (active) {
      resumeAfterScrub.current = playing;
      setPlaying(false);
    } else if (resumeAfterScrub.current && time.peek() < cast.duration) setPlaying(true);
  };

  // 播放：每帧把播放头往前推，把到点的输出写进终端；到头就停在最后一帧
  useEffect(() => {
    if (!playing) return;
    let raf = 0;
    let last = performance.now();
    const step = (now: number) => {
      const dt = clamp((now - last) / 1000, 0, MAX_FRAME);
      last = now;
      const t = Math.min(cast.duration, time.peek() + dt * rateRef.current);
      if (pb.seek(t)) frame.value++;
      time.value = t;
      if (t >= cast.duration) setPlaying(false);
      else raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [playing, pb, cast]);

  // 滚出视口自动暂停：露出来的部分不到一成半就算滚出去了；回到视口不自动续播
  useEffect(() => {
    const el = fig.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver(
      (entries) => {
        const last = entries[entries.length - 1];
        if (last && last.intersectionRatio < OUT_OF_VIEW) setPlaying(false);
      },
      { threshold: [0, OUT_OF_VIEW] },
    );
    io.observe(el);
    return () => io.disconnect();
  }, []);

  const onScreenKey = (e: JSX.TargetedKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== ' ') return;
    e.preventDefault(); // 不让空格把页面往下翻
    if (!e.repeat) toggle();
  };
  const playFromPoster = () => {
    toggle();
    screen.current?.focus({ preventScroll: true }); // 之后按空格就能暂停
  };

  /** 封面：还没播放过、也没拖过进度条时，画面中央放一个大的播放按钮 */
  const poster = !touched && !playing;
  const selftest = rec.name === SELFTEST;
  const when = cast.header.timestamp != null ? recordedAt(cast.header.timestamp) : null;
  const squeezed = cast.rawDuration - cast.duration > 0.5;

  return (
    <figure class="rp-fig" ref={fig} style={`--rp-cols:${cast.cols};--rp-rows:${cast.rows}`}>
      <Panel
        class="rp-term"
        icon={<Ic.Terminal />}
        title={<span class="rp-term__name">{rec.title}</span>}
        tools={
          <>
            <span class="rp-hint">
              <kbd>空格</kbd> 播放 / 暂停
            </span>
            {selftest ? (
              <Chip>录制器自检</Chip>
            ) : (
              <Chip tone="green">
                <Ic.Server size={12} />
                真机录制
              </Chip>
            )}
            <Chip class="rp-size">
              {cast.cols}×{cast.rows}
            </Chip>
          </>
        }
        bodyClass="rp-term__body"
      >
        <div class="rp-view">
          <div
            class="rp-screen"
            ref={screen}
            tabIndex={0}
            role="group"
            aria-label={`终端画面：${rec.title}。按空格键播放或暂停`}
            onKeyDown={onScreenKey}
          >
            <Grid pb={pb} frame={frame} />
          </div>
          {poster && (
            // 整块封面都能点；里面的按钮不另挂处理函数，它的 click（含键盘触发的）冒泡到这里
            <div class="rp-poster" onClick={playFromPoster}>
              <Btn variant="primary" size="lg">
                <Ic.Play size={20} />
                播放
              </Btn>
            </div>
          )}
        </div>
        <Controls
          time={time}
          duration={cast.duration}
          playing={playing}
          ended={ended}
          quiet={poster}
          rate={rate}
          onToggle={toggle}
          onRestart={restart}
          onSeek={seekTo}
          onScrub={scrub}
          onRate={setRate}
        />
      </Panel>
      <figcaption class="rp-cap">
        {selftest && (
          <p class="rp-note" role="note">
            <Ic.Info size={15} />
            <span>
              这一段是录制器自检，用来验证录制与回放链路，画面里还没有 RewindFS。真实挂载后的演示录好后会出现在
              <span class="rp-where--side">左边</span>
              <span class="rp-where--top">上面</span>
              的列表里。
            </span>
          </p>
        )}
        <p>
          {isMounted(rec.name) ? '在真实挂载的 RewindFS 上录制的终端' : '在服务器上录制的真实终端'}（asciicast v2），未经剪辑，只压缩了等待时间：超过{' '}
          {cast.idleLimit} 秒的停顿按 {cast.idleLimit} 秒播放。
        </p>
        <dl class="rp-meta">
          <div>
            <dt>文件</dt>
            <dd class="mono">{rec.name}.cast</dd>
          </div>
          <div>
            <dt>终端</dt>
            <dd>
              {cast.cols} 列 × {cast.rows} 行
            </dd>
          </div>
          {when && (
            <div>
              <dt>录制于</dt>
              <dd>
                <time dateTime={when.iso}>{when.text}</time>
              </dd>
            </div>
          )}
          <div>
            <dt>时长</dt>
            <dd>
              {clockTotal(cast.duration)}
              {squeezed && `（录制时 ${clockTotal(cast.rawDuration)}）`}
            </dd>
          </div>
        </dl>
      </figcaption>
    </figure>
  );
}

// ---------------------------------------------------------------- 空状态

const ZERO = signal(0);
const noop = () => {};

/** 一份录制都没有：同样的画框和控制条，画面里说明缺什么、怎么补 */
function Placeholder() {
  return (
    <figure class="rp-fig" style={`--rp-cols:${PLACEHOLDER_SIZE.cols};--rp-rows:${PLACEHOLDER_SIZE.rows}`}>
      <Panel
        class="rp-term"
        icon={<Ic.Terminal />}
        title={<span class="rp-term__name">还没有录制</span>}
        tools={
          <Chip class="rp-size">
            {PLACEHOLDER_SIZE.cols}×{PLACEHOLDER_SIZE.rows}
          </Chip>
        }
        bodyClass="rp-term__body"
      >
        <div class="rp-view">
          <div class="rp-screen">
            <div class="rp-grid" />
          </div>
          <div class="rp-hole">
            <Ic.Terminal size={22} />
            <p class="rp-hole__title">真机录制还没到位</p>
            <TodoFlag>TODO(bench)</TodoFlag>
            <p class="rp-hole__how">
              把录好的 asciicast v2 文件放进 <span class="code">bench/results/demos/</span>，重新构建后这里会自动出现回放。
            </p>
          </div>
        </div>
        <Controls
          time={ZERO}
          duration={0}
          playing={false}
          ended={false}
          quiet
          rate="1"
          onToggle={noop}
          onRestart={noop}
          onSeek={noop}
          onScrub={noop}
          onRate={noop}
          disabled
        />
      </Panel>
      <figcaption class="rp-cap">
        <p>这里放的将是在服务器上录制的真实终端（asciicast v2）：不剪辑，只压缩等待时间。</p>
      </figcaption>
    </figure>
  );
}

// ---------------------------------------------------------------- 区块

export interface ReplayProps {
  /** 录制文件；默认是构建期内联的 `bench/results/demos/*.cast`。留这个口子是为了能在草稿页里预览空状态 */
  source?: CastFile[];
}

export function Replay({ source = casts }: ReplayProps = {}) {
  const { recs, bad } = useMemo(() => load(source), [source]);
  const [picked, setPicked] = useState<string | null>(null);
  const rec = recs.find((r) => r.name === picked) ?? recs[0];
  const todo = __FINAL_BUILD__ ? [] : EXPECTED.filter((name) => !recs.some((r) => r.name === name));
  // 列表：已有的和还没录的排在一起，按文件名排 —— 之后每到位一段，顺序都不变
  const rows: (Recording | string)[] = [...recs, ...todo].sort((a, b) => {
    const x = typeof a === 'string' ? a : a.name;
    const y = typeof b === 'string' ? b : b.name;
    return x < y ? -1 : x > y ? 1 : 0;
  });

  return (
    <section class="rp" aria-labelledby="rp-title">
      <div class="rp-body">
        <div class="rp-side">
          <h3 class="h3" id="rp-title">
            真机回放
          </h3>
          <p class="rp-lead">
            上面那个驾驶舱里跑的是浏览器里的内核；这里放的是在服务器上真实挂载之后录下来的终端。
            {!recs.some((r) => isMounted(r.name)) && '（真实挂载的几段还在录制中。）'}
          </p>

          {!rec && <p class="rp-listcap">录制到位后，这里会出现这几段：</p>}
          <ul class="rp-list" aria-label="录制列表">
            {rows.map((r) =>
              typeof r === 'string' ? (
                __FINAL_BUILD__ ? null : (
                <li key={r}>
                  <div class="rp-item rp-item--todo">
                    <span class="rp-item__icon">
                      <Ic.Timer size={15} />
                    </span>
                    <span class="rp-item__text">
                      <span class="rp-item__title">{TITLES[r]}</span>
                      <span class="rp-item__meta">{r}.cast</span>
                    </span>
                    <span class="rp-item__dur">待录制</span>
                  </div>
                </li>
                )
              ) : (
                <li key={r.name}>
                  <button type="button" class="rp-item" aria-pressed={r === rec} onClick={() => setPicked(r.name)}>
                    <span class="rp-item__icon">
                      <Ic.Terminal size={15} />
                    </span>
                    <span class="rp-item__text">
                      <span class="rp-item__title">{r.title}</span>
                      <span class="rp-item__meta">
                        {r.name}.cast · {r.cast.cols}×{r.cast.rows}
                      </span>
                    </span>
                    <span class="rp-item__dur num">{clockTotal(r.cast.duration)}</span>
                  </button>
                </li>
              ),
            )}
          </ul>

          {!__FINAL_BUILD__ && rec && todo.length > 0 && (
            <p class="rp-pending">
              <TodoFlag>TODO(bench)</TodoFlag>
              <span>
                “待录制”的几段录好后放进 <span class="code">bench/results/demos/</span>，重新构建就会出现在这里。
              </span>
            </p>
          )}
          {bad.length > 0 && (
            <p class="rp-pending">
              <Ic.Warn size={15} />
              <span>
                有 {bad.length} 个文件不是可回放的 asciicast v2，已跳过：{bad.map((n) => `${n}.cast`).join('、')}。
              </span>
            </p>
          )}
        </div>

        {rec ? <Player key={rec.name} rec={rec} /> : __FINAL_BUILD__ ? null : <Placeholder />}
      </div>
    </section>
  );
}

/**
 * Hero 底部那条“会呼吸的时间轴”（示意动画，不是真实数据）。
 *
 * 画法与 Playground 的时间轴一致：一格一个操作；新建（绿）与写入（黄）向上，删除（红）向下，
 * 改名是基线上的点，可疑写入是带横杠的红色；橙色竖线是游标，restore / undo 是一条从“现在”
 * 跳回过去的橙色弧线。动画循环演三件事：手滑 rm -rf、AI Agent 删掉 src/、勒索软件加密 ——
 * 每一次都以“倒回去”收场。
 *
 * 刻度画在 canvas 上；游标、字幕是 DOM，每帧只改 transform。滚出视口或切到后台时暂停；
 * 系统要求减少动效时只画一帧静态画面。
 */
import { useEffect, useRef } from 'preact/hooks';
import { prng } from '../../lib/bytes';

type Kind = 'create' | 'write' | 'delete' | 'rename' | 'sus';
type Tone = 'bad' | 'cmd' | 'ok' | '';

interface Tick {
  s: number;
  lane: 0 | 1;
  k: Kind;
  h: number;
  born: number;
}
interface Arc {
  from: number;
  to: number;
  born: number;
}
interface Mark {
  s: number;
  born: number;
  /** rewind：贯穿两条轨道的橙色线；freeze：下方轨道上的红色冻结线 */
  k: 'rewind' | 'freeze';
}

type Step =
  | { t: 'tick'; lane: 0 | 1; k: Kind; h: number; dt: number }
  | { t: 'gap'; dt: number }
  | { t: 'wait'; dt: number }
  | { t: 'say'; text: string; tone: Tone }
  | { t: 'who'; label: string; tone: 'actor' | 'threat' | '' }
  | { t: 'freeze' }
  | { t: 'rewind'; back: number }
  | { t: 'restore' };

/** 一轮完整的脚本：三段事故，各自以倒带收场。用固定种子，每次打开页面看到的都一样。 */
function* script(): Generator<Step, never, void> {
  const rnd = prng(20261201);
  const h = (lo = 0.25, hi = 1) => lo + (hi - lo) * rnd();
  function* work(n: number): Generator<Step> {
    for (let i = 0; i < n; i++) {
      const r = rnd();
      const dt = 0.15 + 0.2 * rnd();
      if (r < 0.26) yield { t: 'gap', dt };
      else if (r < 0.44) yield { t: 'tick', lane: 0, k: 'create', h: 0.2, dt };
      else if (r < 0.52) yield { t: 'tick', lane: 0, k: 'rename', h: 0, dt };
      else yield { t: 'tick', lane: 0, k: 'write', h: h(), dt };
    }
  }
  for (;;) {
    // ① 手滑
    yield* work(15);
    yield { t: 'say', text: 'rm -rf project', tone: 'bad' };
    yield { t: 'wait', dt: 0.5 };
    for (let i = 0; i < 22; i++) yield { t: 'tick', lane: 0, k: 'delete', h: h(0.2, 1), dt: 0.045 };
    yield { t: 'wait', dt: 1.0 };
    yield { t: 'rewind', back: 22 };
    yield { t: 'say', text: 'rewind restore project --at 10s', tone: 'cmd' };
    yield { t: 'wait', dt: 0.7 };
    yield { t: 'restore' };
    yield { t: 'say', text: '全部找回', tone: 'ok' };
    yield { t: 'wait', dt: 1.5 };
    yield { t: 'say', text: '', tone: '' };

    // ② AI Agent：人和 Agent 的操作交错在一起
    yield* work(6);
    yield { t: 'who', label: 'ai-agent', tone: 'actor' };
    let n = 0;
    for (let i = 0; i < 26; i++) {
      if (i % 7 === 3) yield { t: 'tick', lane: 0, k: 'write', h: h(0.4, 0.9), dt: 0.12 };
      else {
        yield { t: 'tick', lane: 1, k: rnd() < 0.45 ? 'create' : 'write', h: h(0.3, 1), dt: 0.075 };
        n++;
      }
    }
    yield { t: 'say', text: 'ai-agent: rm -rf src', tone: 'bad' };
    yield { t: 'wait', dt: 0.4 };
    for (let i = 0; i < 14; i++) yield { t: 'tick', lane: 1, k: 'delete', h: h(0.2, 0.9), dt: 0.05 };
    yield { t: 'wait', dt: 1.0 };
    yield { t: 'rewind', back: 40 };
    yield { t: 'say', text: 'rewind undo --actor ai-agent', tone: 'cmd' };
    yield { t: 'wait', dt: 0.7 };
    yield { t: 'restore' };
    yield { t: 'say', text: '只撤销它做的，你改的还在', tone: 'ok' };
    yield { t: 'wait', dt: 1.7 };
    yield { t: 'say', text: '', tone: '' };
    yield { t: 'who', label: '', tone: '' };
    void n;

    // ③ 勒索软件：整体覆写成高熵内容 + 改名，第 5 个文件处熔断
    yield* work(9);
    yield { t: 'who', label: 'locker', tone: 'threat' };
    yield { t: 'say', text: 'locker 正在逐个加密文件', tone: 'bad' };
    for (let i = 0; i < 5; i++) {
      yield { t: 'tick', lane: 1, k: 'sus', h: h(0.7, 1), dt: 0.24 };
      if (i < 4) yield { t: 'tick', lane: 1, k: 'rename', h: 0, dt: 0.1 };
    }
    yield { t: 'freeze' };
    yield { t: 'say', text: 'Guardian 冻结了它', tone: 'ok' };
    yield { t: 'wait', dt: 1.3 };
    yield { t: 'rewind', back: 9 };
    yield { t: 'say', text: 'rewind guard rollback 1', tone: 'cmd' };
    yield { t: 'wait', dt: 0.7 };
    yield { t: 'restore' };
    yield { t: 'say', text: '丢失文件 0', tone: 'ok' };
    yield { t: 'wait', dt: 1.7 };
    yield { t: 'say', text: '', tone: '' };
    yield { t: 'who', label: '', tone: '' };
  }
}

const easeInOut = (t: number) => (t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2);
const easeOut = (t: number) => 1 - (1 - t) ** 3;

/** 模拟状态机：与绘制分开，减少动效时可以先“快进”到某一刻再画一帧。 */
class Sim {
  time = 0;
  emitted = 0;
  /** 新格子进场时整条磁带向左滑动的余量（格） */
  shift = 0;
  /** 游标在“现在”左边多少格 */
  back = 0;
  ticks: Tick[] = [];
  arcs: Arc[] = [];
  marks: Mark[] = [];
  say = { text: '', tone: '' as Tone };
  who = { label: '', tone: '' as 'actor' | 'threat' | '' };
  restores = 0;

  private gen = script();
  private cur: Step | null = null;
  private left = 0;
  private anim: { from: number; to: number; t: number; dur: number; then?: () => void } | null = null;

  private emit(tick?: Omit<Tick, 's' | 'born'>) {
    if (tick) this.ticks.push({ ...tick, s: this.emitted, born: this.time });
    this.emitted++;
    this.shift += 1;
  }

  step(dt: number) {
    this.time += dt;
    this.shift *= Math.exp(-dt / 0.07);
    if (this.shift < 0.002) this.shift = 0;
    if (this.anim) {
      const a = this.anim;
      a.t += dt;
      const p = Math.min(1, a.t / a.dur);
      this.back = a.from + (a.to - a.from) * easeInOut(p);
      if (p >= 1) {
        this.anim = null;
        a.then?.();
      }
      return;
    }
    let budget = dt;
    for (let guard = 0; guard < 64 && budget > 0; guard++) {
      if (!this.cur) {
        this.cur = this.gen.next().value;
        this.left = 'dt' in this.cur ? this.cur.dt : 0;
      }
      const c = this.cur;
      if (this.left > budget) {
        this.left -= budget;
        return;
      }
      budget -= this.left;
      this.cur = null;
      if (c.t === 'tick') this.emit({ lane: c.lane, k: c.k, h: c.h });
      else if (c.t === 'gap') this.emit();
      else if (c.t === 'say') this.say = { text: c.text, tone: c.tone };
      else if (c.t === 'who') this.who = { label: c.label, tone: c.tone };
      else if (c.t === 'freeze') this.marks.push({ s: this.emitted - 0.5, born: this.time, k: 'freeze' });
      else if (c.t === 'rewind') {
        this.anim = { from: 0, to: c.back, t: 0, dur: 0.55 + c.back * 0.018 };
        return;
      } else if (c.t === 'restore') {
        const target = this.emitted - this.back;
        this.arcs.push({ from: this.emitted + 0.5, to: target, born: this.time });
        this.marks.push({ s: this.emitted, born: this.time, k: 'rewind' });
        this.emit();
        this.restores++;
        // 弧线画完，游标回到现在
        this.anim = { from: this.back, to: 0, t: -0.75, dur: 0.45 };
        return;
      }
    }
  }

  prune(minSlot: number) {
    if (this.ticks.length && this.ticks[0].s < minSlot - 4) {
      this.ticks = this.ticks.filter((t) => t.s >= minSlot - 4);
      this.arcs = this.arcs.filter((a) => a.from >= minSlot - 4);
      this.marks = this.marks.filter((m) => m.s >= minSlot - 4);
    }
  }
}

interface Pal {
  green: string;
  yellow: string;
  red: string;
  dot: string;
  line: string;
  primary: string;
  cyan: string;
  bg: string;
  font: string;
}

/** 纵向布局：顶部留给弧线，下面两条轨道（上：人；下：别的进程） */
function geom(H: number) {
  const TOP = Math.min(58, H * 0.25);
  const body = H - TOP;
  return { TOP, body, base: [TOP + body * 0.4, TOP + body * 0.84], up: [body * 0.34, body * 0.3], down: [body * 0.13, body * 0.13] };
}

function draw(ctx: CanvasRenderingContext2D, sim: Sim, pal: Pal, W: number, H: number, headX: number, slot: number, dpr: number, still: boolean) {
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  const { TOP, body, base, up, down } = geom(H);
  const tw = Math.max(2, Math.min(3, slot - 3));
  const xOf = (s: number) => headX - (sim.emitted - s - sim.shift) * slot;
  const cursorX = headX - sim.back * slot;
  const now = sim.time;

  // “过去”：一条青色的细带，越靠近游标越亮
  const band = ctx.createLinearGradient(0, 0, cursorX, 0);
  band.addColorStop(0, 'transparent');
  band.addColorStop(0.25, pal.cyan + '55');
  band.addColorStop(1, pal.cyan);
  ctx.fillStyle = band;
  ctx.fillRect(0, TOP - 9, cursorX, 3);
  const wash = ctx.createLinearGradient(0, TOP - 6, 0, TOP + body * 0.42);
  wash.addColorStop(0, pal.cyan + '14');
  wash.addColorStop(1, pal.cyan + '00');
  ctx.fillStyle = wash;
  ctx.fillRect(0, TOP - 6, cursorX, body * 0.42);

  // 基线（下面那条轨道平时是空的，画淡一些）
  ctx.fillStyle = pal.line;
  ctx.fillRect(0, Math.round(base[0]), W, 1);
  ctx.globalAlpha = 0.55;
  ctx.fillRect(0, Math.round(base[1]), W, 1);
  ctx.globalAlpha = 1;

  const rr = (x: number, y: number, w: number, hh: number, upward: boolean) => {
    const r = Math.min(1.5, w / 2, hh / 2);
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(x, y, w, hh, upward ? [r, r, 0, 0] : [0, 0, r, r]);
    else ctx.rect(x, y, w, hh);
    ctx.fill();
  };

  for (const t of sim.ticks) {
    const cx = xOf(t.s) + slot / 2;
    if (cx < -8) continue;
    const g = still ? 1 : easeOut(Math.min(1, Math.max(0.06, (now - t.born) / 0.26)));
    const b = Math.round(base[t.lane]);
    const x = cx - tw / 2;
    if (t.k === 'rename') {
      ctx.fillStyle = pal.dot;
      ctx.beginPath();
      ctx.arc(cx, b + 0.5, 2.4 * g, 0, Math.PI * 2);
      ctx.fill();
    } else if (t.k === 'delete') {
      ctx.fillStyle = pal.red;
      rr(x, b + 1, tw, (6 + (down[t.lane] - 6) * t.h) * g, false);
    } else {
      const hh = (t.k === 'create' ? 9 : 8 + (up[t.lane] - 8) * t.h) * g;
      ctx.fillStyle = t.k === 'sus' ? pal.red : t.k === 'create' ? pal.green : pal.yellow;
      rr(x, b - hh, tw, hh, true);
      if (t.k === 'sus') ctx.fillRect(x - 1.5, b - hh - 4, tw + 3, 2);
    }
  }

  // 游标与“现在”之间：相对所看的时刻还没发生，压暗
  if (sim.back > 0.01) {
    ctx.fillStyle = pal.bg + 'c4';
    ctx.fillRect(cursorX + 1, TOP - 12, headX - cursorX + slot, body + 12);
  }

  for (const m of sim.marks) {
    const x = xOf(m.s) + slot / 2;
    if (x < -8) continue;
    const g = still ? 1 : easeOut(Math.min(1, (now - m.born) / 0.3));
    if (m.k === 'rewind') {
      // 一次 restore / undo 事务：比游标细、不发光，免得看成第二根游标
      ctx.fillStyle = pal.primary;
      ctx.globalAlpha = 0.6;
      ctx.fillRect(x - 0.75, TOP - 9, 1.5, (base[1] - TOP + 9) * g);
      ctx.globalAlpha = 1;
    } else {
      const y0 = base[1] - up[1] - 8;
      ctx.fillStyle = pal.red;
      ctx.fillRect(x - 0.5, y0, 1, (base[1] + down[1] - y0) * g);
      ctx.font = `600 12px ${pal.font}`;
      ctx.textBaseline = 'bottom';
      ctx.globalAlpha = g;
      ctx.fillText('冻结', x + 6, y0 + 12);
      ctx.globalAlpha = 1;
    }
  }

  // 倒带弧线：从“现在”跳回目标时刻
  ctx.lineWidth = 2;
  ctx.lineCap = 'round';
  ctx.strokeStyle = pal.primary;
  ctx.fillStyle = pal.primary;
  for (const a of sim.arcs) {
    const x0 = xOf(a.from);
    const x1 = xOf(a.to);
    if (x0 < 0) continue;
    const p = still ? 1 : easeInOut(Math.min(1, (now - a.born) / 0.7));
    const span = x0 - x1;
    const lift = Math.min(TOP - 14, 12 + span * 0.14);
    const y = TOP - 10;
    const c1x = x0 - span * 0.22;
    const c2x = x1 + span * 0.22;
    const cy = y - lift * 1.34;
    ctx.beginPath();
    const N = 28;
    let px = x0;
    let py = y;
    ctx.moveTo(x0, y);
    for (let i = 1; i <= Math.round(N * p); i++) {
      const t = i / N;
      const u = 1 - t;
      px = u * u * u * x0 + 3 * u * u * t * c1x + 3 * u * t * t * c2x + t * t * t * x1;
      py = u * u * u * y + 3 * u * u * t * cy + 3 * u * t * t * cy + t * t * t * y;
      ctx.lineTo(px, py);
    }
    ctx.stroke();
    if (p > 0.97) {
      ctx.beginPath();
      ctx.moveTo(x1, y + 1);
      ctx.lineTo(x1 + 8, y - 9);
      ctx.lineTo(x1 - 3, y - 10);
      ctx.fill();
    }
  }
}

export function HeroTape() {
  const root = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const head = useRef<HTMLDivElement>(null);
  const say = useRef<HTMLSpanElement>(null);
  const lane = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const el = root.current!;
    const cv = canvas.current!;
    const ctx = cv.getContext('2d')!;
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const cs = getComputedStyle(el);
    const v = (n: string) => cs.getPropertyValue(n).trim();
    const pal: Pal = {
      green: v('--green'), yellow: v('--yellow'), red: v('--red'), dot: v('--text-1'), line: v('--line'),
      primary: v('--primary'), cyan: v('--cyan'), bg: v('--bg-0'), font: v('--font-sans'),
    };
    const sim = new Sim();
    let W = 0;
    let H = 0;
    let headX = 0;
    let slot = 8;
    let dpr = 1;
    let raf = 0;
    let last = 0;
    let visible = true;
    let shown = { text: '\u0000', tone: '', who: '\u0000', x: -1 };

    const sync = () => {
      const x = headX - sim.back * slot;
      if (Math.abs(x - shown.x) > 0.05) {
        head.current!.style.transform = `translateX(${x}px)`;
        head.current!.dataset.away = sim.back > 0.3 ? '1' : '';
        shown.x = x;
      }
      if (sim.say.text !== shown.text || sim.say.tone !== shown.tone) {
        say.current!.textContent = sim.say.text;
        say.current!.dataset.tone = sim.say.tone;
        say.current!.dataset.on = sim.say.text ? '1' : '';
        shown.text = sim.say.text;
        shown.tone = sim.say.tone;
      }
      if (sim.who.label !== shown.who) {
        lane.current!.textContent = sim.who.label;
        lane.current!.dataset.tone = sim.who.tone;
        shown.who = sim.who.label;
      }
    };
    const paint = (still: boolean) => {
      draw(ctx, sim, pal, W, H, headX, slot, dpr, still);
      sync();
    };
    const frame = (t: number) => {
      raf = 0;
      const dt = Math.min(0.05, (t - last) / 1000 || 0.016);
      last = t;
      sim.step(dt);
      sim.prune(sim.emitted - headX / slot);
      paint(false);
      if (visible) raf = requestAnimationFrame(frame);
    };
    const start = () => {
      if (reduce || raf) return;
      last = performance.now();
      raf = requestAnimationFrame(frame);
    };
    const resize = () => {
      W = el.clientWidth;
      H = el.clientHeight;
      if (!W || !H) return;
      dpr = Math.min(2, window.devicePixelRatio || 1);
      cv.width = Math.round(W * dpr);
      cv.height = Math.round(H * dpr);
      slot = W < 700 ? 6 : 8;
      headX = Math.round(W * (W < 700 ? 0.86 : 0.76));
      el.style.setProperty('--head', `${headX}px`);
      const g = geom(H);
      el.style.setProperty('--y0', `${Math.round(g.base[0])}px`);
      el.style.setProperty('--y1', `${Math.round(g.base[1])}px`);
      shown.x = -1;
      paint(reduce);
    };

    // 先快进一段，页面一打开磁带上就已经有“历史”；减少动效时快进到第一次恢复之后，只画这一帧
    const warm = () => {
      // 跑过一整轮（三段事故），再停在下一次“恢复”刚结束、画面平静的时候
      let calm = 0;
      for (let i = 0; i < 6000; i++) {
        sim.step(1 / 30);
        calm = sim.back === 0 && !sim.say.text ? calm + 1 : 0;
        if (sim.restores >= 4 && calm > 24) break;
      }
      sim.shift = 0;
      if (reduce) sim.say = { text: 'rewind restore project --at 10s', tone: 'cmd' };
    };
    warm();

    const ro = new ResizeObserver(resize);
    ro.observe(el);
    resize();
    const io = new IntersectionObserver(([e]) => {
      visible = e.isIntersecting && !document.hidden;
      if (visible) start();
    });
    io.observe(el);
    const onVis = () => {
      visible = !document.hidden;
      if (visible) start();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      io.disconnect();
      document.removeEventListener('visibilitychange', onVis);
    };
  }, []);

  return (
    <div class="hero-tape" ref={root} role="img" aria-label="示意动画：操作一格一格落在时间轴上。出事之后，游标倒回出事之前，一条命令把一切恢复。">
      <canvas ref={canvas} class="hero-tape__canvas" />
      <span class="hero-tape__lane hero-tape__lane--0" aria-hidden="true">
        alice
      </span>
      <span class="hero-tape__lane hero-tape__lane--1" ref={lane} aria-hidden="true" />
      <div class="hero-tape__now" aria-hidden="true">
        <span>现在</span>
      </div>
      <div class="hero-tape__head" ref={head} aria-hidden="true">
        <span class="hero-tape__say" ref={say} />
      </div>
    </div>
  );
}

/**
 * 小磁带：把一类事故的“操作签名”画成时间轴的样子（示意图，不是真实数据）。
 *
 * 画法与 Playground 的时间轴（sections/playground/Timeline.tsx）一致：
 *   · 每条轨道一根发丝基线，一格 5px = 3px 的刻度 + 2px 间隔；
 *   · 新建（绿，短）与写入（黄）向上，删除（红）向下，改名是基线上的圆点；
 *   · 可疑写入是红色向上、顶上带一道小横杠；被 Guardian 拒绝的操作是空心的；
 *   · 最右端的橙色竖线是“现在”。
 * 刻度按实际像素绘制（先量宽度再排格子），所以任何宽度下都是清晰的 3px。
 */
import { useEffect, useRef, useState } from 'preact/hooks';

export type TickKind = 'create' | 'write' | 'delete' | 'rename' | 'sus' | 'denied';

export interface Tick {
  /** 第几格（0 起） */
  i: number;
  k: TickKind;
  /** 相对高度 0–1（写入量 / 被删文件的大小） */
  h?: number;
}

export interface Note {
  /** above：贴在向上的刻度上方；below：贴在向下的刻度下方；under：紧贴基线下方（给只有向上刻度的区段） */
  side: 'above' | 'below' | 'under';
  /** 标注覆盖的格子范围（闭区间） */
  from: number;
  to: number;
  text: string;
  align?: 'start' | 'end';
  /** 只是一个点（如冻结线）：不画括线 */
  point?: boolean;
}

export interface TrackSpec {
  /** 轨道是谁：“你”“AI Agent”“恶意进程” */
  role: string;
  comm: string;
  pid: number;
  ticks: Tick[];
  notes: Note[];
  /** Guardian 在第几格冻结了这棵进程树 */
  freeze?: number;
}

/** 签名：给定可用的格子数与像素宽度，返回各条轨道。 */
export type Signature = (slots: number, width: number) => TrackSpec[];

export const PITCH = 5;
const BAR = 3;
const NOTE_T = 26; // 轨道上方留给标注
const UP = 32; // 向上刻度的最大高度
const DOWN = 24; // 向下刻度的最大高度
const NOTE_B = 23; // 轨道下方留给标注
const BASE = NOTE_T + UP;
export const TRACK_H = BASE + 1 + DOWN + NOTE_B; // 106；problem.css 里的行高与它一致
const PLAYHEAD_PAD = 12; // 游标右侧不留刻度
const NOTE_FS = 13;

/** 粗略估计标注文字的宽度：汉字按一个字宽，其余按 0.55 个字宽。 */
export function textWidth(s: string): number {
  let w = 0;
  for (const ch of s) w += ch.codePointAt(0)! > 0x2e7f ? NOTE_FS : NOTE_FS * 0.55;
  return w;
}

/** 从几种说法里挑第一个放得下的。 */
export function fit(variants: string[], maxPx: number): string | null {
  return variants.find((v) => textWidth(v) <= maxPx) ?? null;
}

const up = (x: number, h: number) => {
  const r = 1.5;
  const top = BASE - h;
  return `M${x} ${BASE}V${top + r}Q${x} ${top} ${x + r} ${top}H${x + BAR - r}Q${x + BAR} ${top} ${x + BAR} ${top + r}V${BASE}Z`;
};
const down = (x: number, h: number) => {
  const r = 1.5;
  const y0 = BASE + 1;
  const bot = y0 + h;
  return `M${x} ${y0}V${bot - r}Q${x} ${bot} ${x + r} ${bot}H${x + BAR - r}Q${x + BAR} ${bot} ${x + BAR} ${bot - r}V${y0}Z`;
};

function TickMark({ t }: { t: Tick }) {
  const x = t.i * PITCH;
  const h = t.h ?? 0.6;
  switch (t.k) {
    case 'rename':
      return <circle class="pb-tk pb-tk--rename" cx={x + BAR / 2} cy={BASE + 0.5} r={2.2} />;
    case 'delete':
      return <path class="pb-tk pb-tk--delete" d={down(x, Math.round(7 + h * (DOWN - 7)))} />;
    case 'create':
      return <path class="pb-tk pb-tk--create" d={up(x, 8)} />;
    case 'denied': {
      const H = Math.round(12 + h * 8);
      return <rect class="pb-tk pb-tk--denied" x={x + 0.5} y={BASE - H + 0.5} width={BAR - 1} height={H - 1} />;
    }
    case 'sus': {
      const H = Math.round(13 + h * (UP - 17));
      return (
        <g class="pb-tk pb-tk--sus">
          <path d={up(x, H)} />
          <rect x={x - 1} y={BASE - H - 3} width={BAR + 2} height={2} />
        </g>
      );
    }
    default:
      return <path class="pb-tk pb-tk--write" d={up(x, Math.round(5 + h * (UP - 5)))} />;
  }
}

function NoteMark({ n, width, reserveRight }: { n: Note; width: number; reserveRight: number }) {
  const x1 = n.from * PITCH;
  const x2 = n.to * PITCH + BAR;
  const w = textWidth(n.text);
  const maxX = width - reserveRight;
  let tx = n.align === 'end' ? x2 - w : x1;
  if (n.point) tx = x1 + 6;
  tx = Math.max(0, Math.min(tx, maxX - w));
  let lineY: number;
  let textY: number;
  let tick: number;
  if (n.side === 'above') {
    lineY = NOTE_T - 4.5;
    textY = NOTE_T - 10;
    tick = 3;
  } else if (n.side === 'below') {
    lineY = BASE + 1 + DOWN + 3.5;
    textY = lineY + 15;
    tick = -3;
  } else {
    lineY = BASE + 7.5;
    textY = lineY + 15;
    tick = -3;
  }
  return (
    <g class="pb-tape__note">
      {!n.point && <path d={`M${x1 + 0.5} ${lineY + tick}V${lineY}H${x2 - 0.5}V${lineY + tick}`} />}
      <text x={tx} y={textY}>
        {n.text}
      </text>
    </g>
  );
}

export function Tape({ signature, label }: { signature: Signature; label: string }) {
  const plot = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = plot.current;
    if (!el) return;
    const measure = () => setWidth(Math.floor(el.getBoundingClientRect().width));
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const slots = Math.max(0, Math.floor((width - PLAYHEAD_PAD) / PITCH));
  const tracks = slots >= 24 ? signature(slots, width) : signature(24, 24 * PITCH + PLAYHEAD_PAD).map((t) => ({ ...t, ticks: [], notes: [], freeze: undefined }));
  const headX = Math.max(0, width - 2);

  return (
    <div class="pb-tape" role="img" aria-label={label}>
      {tracks.map((t, ti) => (
        <div class="pb-tape__row" key={ti}>
          <div class="pb-tape__who">
            <span class="pb-tape__role">{t.role}</span>
            <span class="chip chip--violet">
              {t.comm}
              <span class="pb-tape__pid">{t.pid}</span>
            </span>
          </div>
          <div class="pb-tape__plot" ref={ti === 0 ? plot : undefined}>
            {width > 0 && (
              <svg width={width} height={TRACK_H} viewBox={`0 0 ${width} ${TRACK_H}`} aria-hidden="true">
                <line class="pb-tape__base" x1={0} x2={width} y1={BASE + 0.5} y2={BASE + 0.5} />
                {t.ticks.map((tk) => (
                  <TickMark key={`${tk.i}${tk.k}`} t={tk} />
                ))}
                {t.freeze != null && (
                  <line
                    class="pb-tape__freeze"
                    x1={t.freeze * PITCH + 1.5}
                    x2={t.freeze * PITCH + 1.5}
                    y1={NOTE_T - 4}
                    y2={BASE + 13}
                  />
                )}
                {t.notes.map((n, ni) => (
                  <NoteMark key={ni} n={n} width={width} reserveRight={ti === 0 && n.side === 'above' ? 46 : 2} />
                ))}
                {/* “现在”游标：贯穿所有轨道 */}
                <rect
                  class="pb-tape__head"
                  x={headX}
                  width={2}
                  y={ti === 0 ? NOTE_T - 12 : 0}
                  height={(ti === tracks.length - 1 ? BASE + DOWN + 4 : TRACK_H) - (ti === 0 ? NOTE_T - 12 : 0)}
                />
                {ti === 0 && (
                  <>
                    <rect class="pb-tape__cap" x={headX - 3} y={NOTE_T - 19} width={8} height={8} rx={2} />
                    <text class="pb-tape__now" x={headX - 10} y={NOTE_T - 10} text-anchor="end">
                      现在
                    </text>
                  </>
                )}
              </svg>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}

/** 图例里的小图形：与磁带上的刻度同一套画法。 */
export function Glyph({ k }: { k: TickKind | 'head' }) {
  const W = k === 'sus' ? 9 : 7;
  const x = (W - BAR) / 2;
  // 视窗：基线上方 15px、下方 5px；删除刻度整体上移，让它也落在这 20px 里
  return (
    <svg class="pb-glyph" width={W} height={20} viewBox={`0 ${BASE - 15} ${W} 20`} aria-hidden="true">
      {k === 'head' ? (
        <rect class="pb-tape__head" x={W / 2 - 1} width={2} y={BASE - 15} height={20} />
      ) : (
        <g transform={`translate(${x} ${k === 'delete' ? -12 : k === 'rename' ? -6 : 3})`}>
          <TickMark t={{ i: 0, k, h: k === 'delete' ? 0.35 : k === 'write' ? 0.3 : 0 }} />
        </g>
      )}
    </svg>
  );
}

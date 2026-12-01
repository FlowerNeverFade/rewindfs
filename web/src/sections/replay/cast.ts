/**
 * asciicast v2 的解析与回放时间轴 —— 纯逻辑，没有 DOM。
 *
 * 文件格式：首行是 JSON 头 {version, width, height, timestamp?, title?, idle_time_limit?}，
 * 其后每行一个事件 [time, code, data]。这里只用 "o"（写到终端的输出），坏行跳过、不抛错。
 *
 * “播放时间轴”：两次输出之间的等待超过 idle_time_limit（头里没有就取 2 秒）时压到这个上限，
 * 其余时间原样保留 —— 也就是页面上写的“未经剪辑，只压缩了等待时间”。
 */
import { VT, type VTSnapshot } from './vt';

export interface CastHeader {
  version: number;
  width: number;
  height: number;
  /** 开始录制的时刻（Unix 秒） */
  timestamp?: number;
  title?: string;
  idle_time_limit?: number;
}

export interface CastEvent {
  /** 播放时间轴上的时刻（秒） */
  readonly t: number;
  /** 写到终端的输出 */
  readonly data: string;
}

export interface Cast {
  readonly header: CastHeader;
  readonly cols: number;
  readonly rows: number;
  readonly events: readonly CastEvent[];
  /** 播放时长（秒）：最后一次输出在播放时间轴上的时刻 */
  readonly duration: number;
  /** 录制时的原始时长（秒）：最后一次输出的原始时刻 */
  readonly rawDuration: number;
  /** 实际采用的空闲上限（秒） */
  readonly idleLimit: number;
  /** 被跳过的坏行数 */
  readonly skipped: number;
}

/** 头里没有 idle_time_limit 时采用的空闲上限（秒） */
export const DEFAULT_IDLE_LIMIT = 2;

/** 终端尺寸的上限：防止坏掉的头让网格大得离谱 */
const MAX_COLS = 400;
const MAX_ROWS = 200;

function parseHeader(line: string): CastHeader | null {
  let h: unknown;
  try {
    h = JSON.parse(line);
  } catch {
    return null;
  }
  if (!h || typeof h !== 'object' || Array.isArray(h)) return null;
  const o = h as Record<string, unknown>;
  const { width, height, timestamp, title, idle_time_limit: idle } = o;
  if (o.version !== 2) return null;
  if (typeof width !== 'number' || typeof height !== 'number' || !(width >= 1) || !(height >= 1)) return null;
  return {
    version: 2,
    width: Math.min(MAX_COLS, Math.floor(width)),
    height: Math.min(MAX_ROWS, Math.floor(height)),
    timestamp: typeof timestamp === 'number' && Number.isFinite(timestamp) ? timestamp : undefined,
    title: typeof title === 'string' && title.trim() ? title.trim() : undefined,
    idle_time_limit: typeof idle === 'number' && Number.isFinite(idle) && idle > 0 ? idle : undefined,
  };
}

/**
 * 解析一份 asciicast v2。头不合法（不是 JSON、不是 v2、没有尺寸）时返回 null；
 * 事件行坏了只跳过那一行，并记在 `skipped` 里。
 */
export function parseCast(text: string): Cast | null {
  const lines = (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).split('\n');
  let k = 0;
  let header: CastHeader | null = null;
  for (; k < lines.length; k++) {
    const line = lines[k].trim();
    if (!line) continue;
    header = parseHeader(line);
    k++;
    break;
  }
  if (!header) return null;

  const idleLimit = header.idle_time_limit ?? DEFAULT_IDLE_LIMIT;
  const events: CastEvent[] = [];
  let skipped = 0;
  let prev = 0; // 上一次输出的原始时刻
  let t = 0; // 播放时间轴上的时刻
  for (; k < lines.length; k++) {
    const line = lines[k].trim();
    if (!line) continue;
    let ev: unknown;
    try {
      ev = JSON.parse(line);
    } catch {
      skipped++;
      continue;
    }
    if (!Array.isArray(ev) || typeof ev[0] !== 'number' || !Number.isFinite(ev[0]) || typeof ev[1] !== 'string') {
      skipped++;
      continue;
    }
    if (ev[1] !== 'o') continue; // 输入、标记、改尺寸等事件：不处理
    if (typeof ev[2] !== 'string') {
      skipped++;
      continue;
    }
    const at = Math.max(prev, ev[0]); // 时间倒退的行按“没有等待”处理
    t += Math.min(at - prev, idleLimit);
    prev = at;
    events.push({ t, data: ev[2] });
  }

  return { header, cols: header.width, rows: header.height, events, duration: t, rawDuration: prev, idleLimit, skipped };
}

/** 画面第一次“有东西”的时刻（秒）；整段都是空白时为 0。未播放时拿这一帧当封面。 */
export function firstFrameTime(cast: Cast): number {
  const vt = new VT(cast.cols, cast.rows);
  for (const ev of cast.events) {
    vt.write(ev.data);
    if (!vt.isBlank()) return ev.t;
  }
  return 0;
}

/** 每隔这么多个事件存一个终端快照 */
export const SNAPSHOT_EVERY = 50;

/**
 * 一段录制的回放状态：一台终端 + “已经写进去多少个事件”。
 * `seek(t)` 往后就接着写；往前（或跳得远）就从最近的快照恢复再重放，所以拖动进度条不必每次从头算。
 */
export class CastPlayback {
  readonly cast: Cast;
  readonly vt: VT;
  private readonly every: number;
  private applied = 0;
  /** 按事件数升序；第一个永远是“一个事件都没写”的初始状态 */
  private readonly snaps: { at: number; state: VTSnapshot }[];

  constructor(cast: Cast, every: number = SNAPSHOT_EVERY) {
    this.cast = cast;
    this.every = Math.max(1, Math.floor(every));
    this.vt = new VT(cast.cols, cast.rows);
    this.snaps = [{ at: 0, state: this.vt.snapshot() }];
  }

  /** 已经写进终端的事件数（0 … events.length） */
  get position(): number {
    return this.applied;
  }

  /** 已经存下的快照个数（含初始状态） */
  get snapshotCount(): number {
    return this.snaps.length;
  }

  /** 播放到时刻 t 时应当已经写进终端的事件数 */
  indexAt(t: number): number {
    const ev = this.cast.events;
    let lo = 0;
    let hi = ev.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (ev[mid].t <= t) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /** 把终端推进或回退到时刻 t（秒）。返回画面有没有变。 */
  seek(t: number): boolean {
    return this.seekIndex(this.indexAt(t));
  }

  /** 同 `seek`，但目标直接给事件数 */
  seekIndex(index: number): boolean {
    const ev = this.cast.events;
    const target = Math.max(0, Math.min(ev.length, Math.floor(index)));
    if (target === this.applied) return false;

    // 不超过目标的最近一个快照
    let lo = 0;
    let hi = this.snaps.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.snaps[mid].at <= target) lo = mid;
      else hi = mid - 1;
    }
    const snap = this.snaps[lo];
    // 往回走必须从快照恢复；往前走时，快照比当前位置更近才用它
    if (target < this.applied || snap.at > this.applied) {
      this.vt.restore(snap.state);
      this.applied = snap.at;
    }

    while (this.applied < target) {
      this.vt.write(ev[this.applied].data);
      this.applied++;
      if (this.applied % this.every === 0 && this.applied > this.snaps[this.snaps.length - 1].at) {
        this.snaps.push({ at: this.applied, state: this.vt.snapshot() });
      }
    }
    return true;
  }
}

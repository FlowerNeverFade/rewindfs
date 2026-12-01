/**
 * 实时模式的时延数据：把守护进程给出的 `stats.perf`（自挂载以来的累计值）整理成面板好用的样子，
 * 并从相邻两次取样的计数差算出“每秒多少个 FUSE 请求”。数字全部来自守护进程，这里只做减法。
 */
import { effect, signal, type ReadonlySignal } from '@preact/signals';
import type { PerfStat, Stats } from '../../api/types';
import type { Session } from '../../core/session';

/**
 * `stats.perf` 的键里有两个不是 FUSE 请求，而是守护进程在请求内部单独计时的阶段：
 * commit = 把写缓冲提交成一个版本（发生在 write / flush / release 里）；write.buffer = write 里把数据拷进写缓冲的那一段。
 * 它们的时间已经包含在所属请求里，统计请求速率时不能再算一遍。
 */
export const STAGES: Record<string, string> = {
  commit: '提交成版本：重分块、哈希、查重、压缩、写日志（发生在 write / flush / release 之内）',
  'write.buffer': 'write 里把数据拷进写缓冲的那一段',
};

/** 每种请求一句话的说明（悬停时显示）。键与内核 `fuse_opcode` 的名字一致。 */
export const OP_HINT: Record<string, string> = {
  lookup: '按名字在目录里找一项（路径解析的每一级都会问一次）',
  getattr: '取文件属性（stat）',
  setattr: '改属性：chmod / chown / truncate / utimens',
  readlink: '读符号链接的目标',
  mknod: '建特殊文件',
  mkdir: '建目录',
  unlink: '删文件',
  rmdir: '删空目录',
  symlink: '建符号链接',
  rename: '改名 / 移动',
  link: '建硬链接',
  open: '打开文件',
  read: '读数据',
  write: '写数据（只进写缓冲，不产生版本）',
  flush: 'close() 时触发：把写缓冲提交成一个版本',
  release: '最后一个文件描述符关闭',
  fsync: '提交并落盘',
  readdir: '列目录',
  create: '新建并打开文件',
};

export interface PerfRow extends PerfStat {
  op: string;
  stage: boolean;
  /** 相对上一次取样，这一种请求每秒多了多少次 */
  rate: number;
}

interface Sample {
  t: number;
  counts: Record<string, number>;
  total: number;
}

interface RateState {
  /** 最近 60 秒，每秒的 FUSE 请求数（不足 60 个时只有已有的） */
  samples: number[];
  current: number;
  total: number;
  rows: PerfRow[];
}

const cache = new WeakMap<Session, ReadonlySignal<RateState>>();
const EMPTY: RateState = { samples: [], current: 0, total: 0, rows: [] };

/** 每个 Session 一份；面板与状态栏共用。 */
export function fuseRate(session: Session): ReadonlySignal<RateState> {
  let sig = cache.get(session);
  if (sig) return sig;
  const state = signal<RateState>(EMPTY);
  let history: number[] = [];
  let prev: Sample | null = null;
  let rates: Record<string, number> = {};

  // 每拿到一份新的 stats 就取一次样（effect 里可以写 signal；computed 里不行）
  effect(() => {
    const st: Stats | null = session.stats.value;
    if (!st?.perf) return;
    const counts: Record<string, number> = {};
    let total = 0;
    for (const [op, p] of Object.entries(st.perf)) {
      counts[op] = p.count;
      if (!(op in STAGES)) total += p.count;
    }
    const sample: Sample = { t: Date.now(), counts, total };
    if (prev && sample.total < prev.total) {
      // 守护进程重启过（计数归零）：重新开始
      prev = null;
      history = [];
      rates = {};
    }
    if (!prev) prev = sample;
    else if (sample.t - prev.t >= 400) {
      const dt = (sample.t - prev.t) / 1000;
      const next: Record<string, number> = {};
      for (const [op, c] of Object.entries(sample.counts)) next[op] = Math.max(0, (c - (prev.counts[op] ?? 0)) / dt);
      const perSec = Math.round((sample.total - prev.total) / dt);
      // 取样间隔超过一秒时（页面在后台）按秒数补零，保持横轴是时间
      const gap = Math.min(60, Math.max(1, Math.round(dt)));
      history = history.concat(Array.from({ length: gap - 1 }, () => 0), perSec).slice(-60);
      rates = next;
      prev = sample;
    }
    const rows: PerfRow[] = Object.entries(st.perf)
      .map(([op, p]) => ({ op, stage: op in STAGES, rate: rates[op] ?? 0, ...p }))
      .sort((x, y) => Number(x.stage) - Number(y.stage) || y.count - x.count || (x.op < y.op ? -1 : 1));
    state.value = { samples: history, current: history.length ? history[history.length - 1] : 0, total: sample.total, rows };
  });
  sig = state;
  cache.set(session, sig);
  return sig;
}

/** 微秒 → 带单位的短文本。 */
export function fmtUs(us: number): string {
  if (!(us >= 0)) return '—';
  if (us < 10) return `${us.toFixed(1)} µs`;
  if (us < 1000) return `${Math.round(us)} µs`;
  if (us < 10_000) return `${(us / 1000).toFixed(2)} ms`;
  if (us < 1_000_000) return `${(us / 1000).toFixed(us < 100_000 ? 1 : 0)} ms`;
  return `${(us / 1_000_000).toFixed(2)} s`;
}

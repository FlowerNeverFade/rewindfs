/** 展示用的格式化函数。数字一律走这里，保证全站写法一致。 */
import type { NodeKind, OpKind } from '../api/types';

export function fmtBytes(n: number, digits = 1): string {
  if (!Number.isFinite(n)) return '—';
  const abs = Math.abs(n);
  if (abs < 1024) return `${Math.round(n)} B`;
  // 1024 进制，写成 KiB / MiB，与 SPEC 和内核的说法一致
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let v = n / 1024;
  let i = 0;
  while (Math.abs(v) >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  const d = Math.abs(v) >= 100 ? 0 : digits;
  return `${v.toFixed(d)} ${units[i]}`;
}

export function fmtNum(n: number): string {
  return Number.isFinite(n) ? Math.round(n).toLocaleString('en-US') : '—';
}

/** 紧凑数字：1284 → 1,284；12900 → 12.9K；4200000 → 4.2M */
export function fmtCompact(n: number): string {
  if (!Number.isFinite(n)) return '—';
  const abs = Math.abs(n);
  if (abs < 10000) return fmtNum(n);
  if (abs < 1e6) return `${(n / 1e3).toFixed(abs < 1e5 ? 1 : 0)}K`;
  if (abs < 1e9) return `${(n / 1e6).toFixed(abs < 1e7 ? 1 : 0)}M`;
  return `${(n / 1e9).toFixed(1)}G`;
}

export function fmtRatio(r: number): string {
  if (!Number.isFinite(r) || r <= 0) return '—';
  return `${r >= 100 ? r.toFixed(0) : r >= 10 ? r.toFixed(1) : r.toFixed(2)}×`;
}

export function fmtPct(r: number, digits = 0): string {
  return Number.isFinite(r) ? `${(r * 100).toFixed(digits)}%` : '—';
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0');

export function fmtClock(ms: number, withMs = false): string {
  const d = new Date(ms);
  const base = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  return withMs ? `${base}.${pad(d.getMilliseconds(), 3)}` : base;
}

export function fmtDateTime(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${fmtClock(ms)}`;
}

/** “37 秒前”“4 分 12 秒前”“刚刚” */
export function fmtAgo(ms: number, now: number): string {
  const s = Math.max(0, (now - ms) / 1000);
  if (s < 1.5) return '刚刚';
  if (s < 60) return `${Math.round(s)} 秒前`;
  if (s < 3600) {
    const m = Math.floor(s / 60);
    const r = Math.round(s - m * 60);
    return r && m < 10 ? `${m} 分 ${r} 秒前` : `${m} 分钟前`;
  }
  if (s < 86400) return `${(s / 3600).toFixed(1)} 小时前`;
  return `${Math.floor(s / 86400)} 天前`;
}

/** 轴标签用的短写法：-37s / -4m / -2h */
export function fmtAgoShort(ms: number, now: number): string {
  const s = Math.max(0, (now - ms) / 1000);
  if (s < 1) return '现在';
  if (s < 90) return `−${Math.round(s)} 秒`;
  if (s < 5400) return `−${Math.round(s / 60)} 分`;
  return `−${(s / 3600).toFixed(1)} 时`;
}

export function fmtDuration(ms: number): string {
  if (!Number.isFinite(ms)) return '—';
  if (ms < 1) return `${(ms * 1000).toFixed(0)} µs`;
  if (ms < 1000) return `${ms < 10 ? ms.toFixed(1) : Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`;
  return `${Math.floor(ms / 60_000)} 分 ${Math.round((ms % 60_000) / 1000)} 秒`;
}

/** 已运行多久（整秒；用于“守护进程已运行 …”）。 */
export function fmtUptime(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s} 秒`;
  if (s < 3600) return `${Math.floor(s / 60)} 分 ${s % 60} 秒`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时 ${Math.floor((s % 3600) / 60)} 分`;
  return `${Math.floor(s / 86400)} 天 ${Math.floor((s % 86400) / 3600)} 小时`;
}

export function fmtMode(mode: number, kind: NodeKind): string {
  const t = kind === 'dir' ? 'd' : kind === 'symlink' ? 'l' : '-';
  const bits = 'rwxrwxrwx';
  let s = '';
  for (let i = 0; i < 9; i++) s += mode & (1 << (8 - i)) ? bits[i] : '-';
  return t + s;
}

export function basename(path: string): string {
  const i = path.lastIndexOf('/');
  return i < 0 ? path : path.slice(i + 1) || '/';
}

export function dirname(path: string): string {
  const i = path.lastIndexOf('/');
  return i <= 0 ? '/' : path.slice(0, i);
}

export function joinPath(dir: string, name: string): string {
  return dir === '/' || dir === '' ? `/${name}` : `${dir}/${name}`;
}

/** 规范化绝对路径（处理 . 与 ..）。 */
export function normPath(path: string): string {
  const out: string[] = [];
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return '/' + out.join('/');
}

export type KindClass = 'create' | 'write' | 'delete' | 'rename' | 'rewind' | 'tag' | 'meta';

/** 操作类型归类：决定颜色与在时间轴上的画法。 */
export function kindClass(kind: OpKind): KindClass {
  switch (kind) {
    case 'create':
    case 'mkdir':
    case 'symlink':
    case 'link':
      return 'create';
    case 'write':
    case 'truncate':
      return 'write';
    case 'unlink':
    case 'rmdir':
      return 'delete';
    case 'rename':
      return 'rename';
    case 'restore':
    case 'undo':
      return 'rewind';
    case 'tag':
    case 'gc':
      return 'tag';
    default:
      return 'meta';
  }
}

export const KIND_CLASS_LABEL: Record<KindClass, string> = {
  create: '新建',
  write: '写入',
  rename: '改名',
  delete: '删除',
  rewind: '倒带',
  tag: '标签',
  meta: '属性',
};

export const KIND_LABEL: Record<OpKind, string> = {
  create: '新建文件',
  mkdir: '新建目录',
  symlink: '符号链接',
  link: '硬链接',
  write: '写入',
  truncate: '截断',
  setattr: '改属性',
  xattr: '扩展属性',
  unlink: '删除文件',
  rmdir: '删除目录',
  rename: '改名',
  restore: '恢复',
  undo: '撤销',
  tag: '打标签',
  gc: '回收历史',
};

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * 真实挂载上进程树最上面的一层：pid 为 0、`comm` 形如 `session-250095.scope` 的条目代表“一次登录”，不是进程（SPEC 6.1，M2.3）。
 * 显示时不带进程号，时间轴也不给它单独的轨道。
 */
export function isLoginSession(a: { id: number; pid: number } | undefined): boolean {
  return !!a && a.id !== 0 && a.pid === 0;
}
/** 登录会话的显示名：`session-250095.scope` → “登录会话 250095”。 */
export function loginLabel(comm: string): string {
  const m = /^session-(\d+)\.scope$/.exec(comm);
  return m ? `登录会话 ${m[1]}` : `登录会话 ${comm.replace(/\.scope$/, '')}`;
}

/** 把一个路径写进命令行：含空白或 shell 元字符时用单引号包起来（真实挂载点里的文件名什么样都有）。 */
export function shq(arg: string): string {
  return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\''`)}'`;
}

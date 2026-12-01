/**
 * MockFs —— 用 TypeScript 写的内存版 RewindFS，实现 SPEC 第 4 节的全部方法。
 *
 * 它不是“假动画”，而是一个真的 MVCC 文件系统模型：
 *   · 每个 inode 一条版本链；目录项带 [born, died) 生存区间 —— 任意 seq 的视图靠过滤得到，无需快照；
 *   · 内容经 gear-hash CDC 切块、按哈希去重、估算 LZ4 体积；
 *   · restore / 按 Actor undo 都是新事务；Guardian 用熵 + 相似度 + 速率打分并可冻结进程树。
 * 用途：真实内核（rewind_core.wasm）到来之前的开发，以及它加载失败时的兜底。
 * 与真实内核的已知差异见 web/README.md。
 */
import type {
  Actor, Alert, Attr, Change, ChunkInfo, DiffSummary, FsConfig, GuardConfig, GuardMode, Method, NodeKind,
  Op, OpKind, Params, RestoreResult, Result, Seq, Stats, TimelineBucket, TreeEntry, UndoResult, VersionInfo, When,
} from '../api/types';
import { RewindError } from '../api/types';
import { bytesEqual, concat, entropy, fromBase64, hash64, lz4Size, toBase64, tryUtf8, utf8 } from '../lib/bytes';
import { cdcSplit, fixedSplit, regionCdc } from '../lib/cdc';
import { buildSeed } from './seed';

const ROOT = 1;
const LIVE = Number.MAX_SAFE_INTEGER;
const MODE_FILE = 0o644;
const MODE_DIR = 0o755;
const MAX_DENIED_LOGGED = 6;

interface ChunkRef {
  offset: number;
  len: number;
  hash: string;
  stored: number;
}

interface Version {
  seq: Seq;
  time_ms: number;
  actor: number;
  kind: OpKind;
  exists: boolean;
  size: number;
  mode: number;
  uid: number;
  gid: number;
  mtime_ms: number;
  ctime_ms: number;
  data: Uint8Array | null;
  target?: string;
  /** 本次提交写入的那部分内容的熵（Op.entropy） */
  entropy?: number;
  new_bytes: number;
}

interface Inode {
  ino: number;
  kind: NodeKind;
  versions: Version[];
}

interface Dirent {
  name: string;
  ino: number;
  born: Seq;
  died: Seq;
}

interface GuardEvent {
  t: number;
  seq: Seq;
  actor: number;
  ino: number;
  path: string;
  kind: 'enc' | 'rename' | 'delete';
  w: number;
  entropy?: number;
  shared?: number;
}

interface SnapEntry {
  ino: number;
  kind: NodeKind;
  v: Version;
}

const DEFAULT_GUARD: GuardConfig = {
  window_ms: 10_000,
  threshold: 8,
  min_files: 5,
  entropy_high: 7.2,
  entropy_low: 6.5,
  mass_delete: 200,
};

/** 与浏览器版真实内核（rewind_core.wasm）一致：演示用小块，几 KB 的文件也能切出好几块 */
const DEFAULT_CONFIG: FsConfig = {
  region_size: 4 * 1024 * 1024,
  chunk_min: 256,
  chunk_avg: 1024,
  chunk_max: 4096,
  codec: 'lz4',
  guard_mode: 'freeze',
};

const fail = (code: string, message?: string): never => {
  throw new RewindError(code, message ?? code);
};

export class MockFs {
  private now = Date.now();
  private head: Seq = 0;
  private horizon: Seq = 0;
  private inodes = new Map<number, Inode>();
  private dirents = new Map<number, Dirent[]>();
  private ops: Op[] = [];
  private actors = new Map<number, Actor>();
  private tags = new Map<string, { name: string; seq: Seq; time_ms: number }>();
  private nextIno = ROOT + 1;
  private nextActor = 1;
  private nextPid = 2000;
  private config: FsConfig = { ...DEFAULT_CONFIG };

  // 内容寻址块仓库（只记账，不存数据 —— 数据在版本里）
  private store = new Map<string, { len: number; stored: number }>();
  private uniqueBytes = 0;
  private storedBytes = 0;
  private logicalHistory = 0;
  private journalBytes = 0;
  private chunkCache = new WeakMap<Uint8Array, ChunkRef[]>();
  private sketchCache = new WeakMap<Uint8Array, Map<string, number>>();
  private entropyCache = new WeakMap<Uint8Array, number>();
  private cacheStat = { hits: 0, misses: 0, bytes: 0 };

  // Guardian
  private guardMode: GuardMode = 'freeze';
  private guardCfg: GuardConfig = { ...DEFAULT_GUARD };
  private alerts: Alert[] = [];
  private nextAlert = 1;
  private guardEvents = new Map<number, GuardEvent[]>();
  private deniedLogged = new Map<number, number>();
  /** 刚被清空的文件：inode → 清空之前的内容与时间。随后往里面写入时，Guardian 按“改写已有文件”来看（SPEC 4.6，M2.4） */
  private emptied = new Map<number, { data: Uint8Array; t: number }>();

  constructor() {
    this.reset('empty');
  }

  // ======================================================================== 分发
  dispatch<M extends Method>(method: M, params: Params<M>): Result<M> {
    const fn = (this.handlers as Record<string, ((p: unknown) => unknown) | undefined>)[method];
    if (!fn) fail('EINVAL', `unknown method: ${method}`);
    // 过一遍 JSON，行为与 WASM / HTTP 的“JSON 进、JSON 出”保持一致
    const p = params == null ? {} : JSON.parse(JSON.stringify(params));
    return JSON.parse(JSON.stringify(fn!(p))) as Result<M>;
  }

  private handlers: { [M in Method]: (p: Params<M>) => Result<M> } = {
    info: () => ({
      name: 'RewindFS',
      version: '0.1.0-mock',
      mode: 'mock',
      now_ms: this.now,
      head_seq: this.head,
      horizon_seq: this.horizon,
      config: { ...this.config, guard_mode: this.guardMode },
    }),
    stats: () => this.stats(),
    resolve: (p) => {
      const seq = this.when(p.when);
      return { seq, time_ms: this.timeOf(seq) };
    },
    stat: (p) => {
      const seq = this.when(p.at);
      const w = this.walk(p.path, seq);
      const path = this.normPath(p.path);
      if (!w) return { exists: false, seq, path };
      const v = this.verAt(w.ino, seq)!;
      return { exists: true, seq, path, attr: this.attr(w.ino, seq), ...(v.target != null ? { target: v.target } : {}) };
    },
    tree: (p) => this.tree(p),
    read: (p) => this.read(p),
    versions: (p) => this.versions(p),
    chunks: (p) => this.chunks(p),
    log: (p) => this.log(p),
    events: (p) => {
      const limit = p.limit ?? 500;
      const since = Math.max(p.since_seq ?? 0, this.horizon);
      const ops = this.ops.slice(since, since + limit);
      this.decayAlerts();
      return {
        head_seq: this.head,
        ops,
        actors: this.actorMap(),
        alerts: this.alerts.slice(-20),
        frozen: this.frozenIds(),
      };
    },
    timeline: (p) => this.timeline(p),
    diff: (p) => {
      const from = this.when(p.from);
      const to = this.when(p.to);
      const path = p.path ?? '/';
      const all = this.diffSeqs(from, to, path);
      const limit = p.limit ?? 2000;
      return {
        from_seq: from,
        to_seq: to,
        changes: all.slice(0, limit),
        summary: summarize(all),
        truncated: all.length > limit,
      };
    },
    actors: () => {
      const actors = [...this.actors.values()].map((a) => this.actorView(a));
      return { actors, roots: actors.filter((a) => a.parent == null && a.id !== 0).map((a) => a.id) };
    },
    tags: () => ({ tags: [...this.tags.values()].sort((a, b) => a.seq - b.seq) }),
    'guardian.status': () => {
      this.decayAlerts();
      return { mode: this.guardMode, config: { ...this.guardCfg }, alerts: this.alerts.slice(-20), frozen: this.frozenIds() };
    },

    'cdc.split': (p) => {
      const data = p.base64 != null ? fromBase64(p.base64) : utf8(p.text ?? '');
      const cut = (n: number | undefined, dflt: number) => (typeof n === 'number' && n > 0 ? Math.floor(n) : dflt);
      const spans =
        p.fixed != null
          ? fixedSplit(data.length, cut(p.fixed, this.config.chunk_avg))
          : cdcSplit(data, {
              min: cut(p.min, this.config.chunk_min),
              avg: cut(p.avg, this.config.chunk_avg),
              max: cut(p.max, this.config.chunk_max),
            });
      return { size: data.length, chunks: spans.map((s) => ({ offset: s.offset, len: s.len, hash: hash64(data, s.offset, s.offset + s.len) })) };
    },
    fsck: (p) => {
      let versions = 0;
      let checked = 0;
      const errors: string[] = [];
      for (const node of this.inodes.values()) {
        versions += node.versions.length;
        for (const v of node.versions) {
          if (!v.exists || !v.data) continue;
          if (v.data.length !== v.size) errors.push(`inode ${node.ino} @${v.seq}: size ${v.size} ≠ data ${v.data.length}`);
          if (p.data) {
            for (const c of this.chunksOf(v.data)) {
              checked++;
              if (!this.store.has(c.hash)) errors.push(`inode ${node.ino} @${v.seq}: missing chunk ${c.hash}`);
            }
          }
        }
      }
      return { ok: errors.length === 0, inodes: this.inodes.size, versions, chunks_checked: checked, errors };
    },
    'actor.label': (p) => {
      const a = this.actors.get(p.actor) ?? fail('ENOENT', `no such actor: ${p.actor}`);
      a.label = p.label || null;
      return { ok: true as const };
    },
    checkpoint: () => ({ ok: true as const }),
    sync: () => ({ ok: true as const }),
    // 真实守护进程才有写缓冲；这里没有未提交的数据，直接报告当前的 head
    'daemon.flush': () => ({ ok: true as const, head_seq: this.head }),
    restore: (p) => this.restore(p),
    undo: (p) => this.undo(p),
    tag: (p) => {
      if (!p.name || /^[@\d]/.test(p.name) || /\s/.test(p.name)) fail('EINVAL', `invalid tag name: ${p.name}`);
      const op = this.begin(p.actor ?? this.defaultActor(), 'tag', '/', { path2: p.name });
      const tag = { name: p.name, seq: op.seq, time_ms: op.time_ms };
      this.tags.set(p.name, tag);
      return tag;
    },
    'guardian.release': (p) => {
      const alert = 'alert' in p ? this.alerts.find((a) => a.id === p.alert) : undefined;
      const actorId = 'actor' in p ? p.actor : alert?.actor;
      if (actorId == null || !this.actors.has(actorId)) fail('ENOENT', 'no such alert / actor');
      for (const id of this.subtree(actorId!)) this.actors.get(id)!.frozen = false;
      for (const a of this.alerts) if (a.actor === actorId && a.state === 'active') a.state = 'released';
      this.guardEvents.delete(actorId!);
      this.deniedLogged.delete(actorId!);
      return { ok: true };
    },
    'guardian.rollback': (p) => {
      const alert = this.alerts.find((a) => a.id === p.alert);
      if (!alert) fail('ENOENT', `no such alert: #${p.alert}`);
      const res = this.undo({ actor: alert!.actor, tree: true });
      alert!.state = 'rolled_back';
      this.guardEvents.delete(alert!.actor);
      return res;
    },
    'guardian.config': (p) => {
      const { mode, ...rest } = p;
      if (mode) {
        if (!['off', 'alert', 'freeze', 'rollback'].includes(mode)) fail('EINVAL', `invalid guard mode: ${mode}`);
        this.guardMode = mode;
      }
      for (const [k, v] of Object.entries(rest)) {
        if (k in this.guardCfg && typeof v === 'number' && Number.isFinite(v)) (this.guardCfg as unknown as Record<string, number>)[k] = v;
      }
      return { mode: this.guardMode, config: { ...this.guardCfg } };
    },
    gc: (p) => this.gc(p),

    'sim.reset': (p) => {
      this.reset(p.seed ?? 'empty', p.chunk);
      return { head_seq: this.head, actor: this.defaultActor() };
    },
    'sim.clock': (p) => {
      if (p.now_ms != null) this.now = Math.max(p.now_ms, this.lastOpTime());
      if (p.advance_ms != null) this.now += Math.max(0, p.advance_ms);
      return { now_ms: this.now };
    },
    'sim.actor': (p) => {
      const a = this.registerActor(p);
      return { id: a.id, pid: a.pid };
    },
    'fs.mkdir': (p) => this.fsMkdir(p),
    'fs.write': (p) => this.fsWrite(p),
    'fs.rm': (p) => this.fsRm(p),
    'fs.mv': (p) => this.fsMv(p),
    'fs.chmod': (p) => {
      const actor = this.checkActor(p.actor, 'setattr', p.path);
      const w = this.walk(p.path, this.head) ?? fail('ENOENT', `no such file or directory: ${p.path}`);
      const cur = this.verAt(w.ino, this.head)!;
      const op = this.begin(actor, 'setattr', this.normPath(p.path), { ino: w.ino, size_before: cur.size, size_after: cur.size });
      this.addVersion(w.ino, { ...cur, seq: op.seq, time_ms: op.time_ms, actor, kind: 'setattr', mode: p.mode & 0o7777, ctime_ms: op.time_ms, new_bytes: 0, entropy: undefined });
      return { seq: op.seq, attr: this.attr(w.ino, this.head) };
    },
    'fs.symlink': (p) => {
      const actor = this.checkActor(p.actor, 'symlink', p.path);
      const { parent, name } = this.walkParent(p.path, this.head);
      if (this.lookup(parent, name, this.head)) fail('EEXIST', `file exists: ${p.path}`);
      const op = this.begin(actor, 'symlink', this.normPath(p.path), { path2: p.target, size_after: p.target.length });
      const ino = this.newInode('symlink', op, actor, { size: utf8(p.target).length, mode: 0o777, target: p.target });
      op.ino = ino;
      this.link(parent, name, ino, op.seq);
      return { seq: op.seq, attr: this.attr(ino, this.head) };
    },
  };

  // ======================================================================== 基础设施
  /** API 层发起的事务（restore / undo / tag）记在谁名下：会话的根进程；还没有任何进程时是 0 */
  private defaultActor(): number {
    for (const a of this.actors.values()) if (a.id !== 0 && a.parent == null) return a.id;
    return 0;
  }

  private reset(seed: 'empty' | 'project', chunk?: { min: number; avg: number; max: number }) {
    this.head = 0;
    this.horizon = 0;
    this.inodes.clear();
    this.dirents.clear();
    this.ops = [];
    this.actors.clear();
    this.tags.clear();
    this.nextIno = ROOT + 1;
    this.nextActor = 1;
    this.nextPid = 2000;
    this.store.clear();
    this.uniqueBytes = this.storedBytes = this.logicalHistory = this.journalBytes = 0;
    this.cacheStat = { hits: 0, misses: 0, bytes: 0 };
    this.alerts = [];
    this.nextAlert = 1;
    this.guardEvents.clear();
    this.deniedLogged.clear();
    this.emptied.clear();
    this.guardMode = 'freeze';
    this.guardCfg = { ...DEFAULT_GUARD };
    this.config = { ...DEFAULT_CONFIG };
    if (chunk) {
      const ok = [chunk.min, chunk.avg, chunk.max].every((n) => typeof n === 'number' && n >= 1);
      if (!ok || !(chunk.min <= chunk.avg && chunk.avg <= chunk.max)) fail('EINVAL', 'chunk: need 1 ≤ min ≤ avg ≤ max');
      this.config.chunk_min = Math.floor(chunk.min);
      this.config.chunk_avg = Math.floor(chunk.avg);
      this.config.chunk_max = Math.floor(chunk.max);
    }
    this.chunkCache = new WeakMap();
    this.actors.set(0, {
      id: 0, pid: 0, comm: 'rewindfs', exe: '', cmdline: '', parent: null, label: 'system',
      start_ms: this.now, frozen: false, ops: 0, bytes_written: 0, score: 0,
    });
    this.inodes.set(ROOT, {
      ino: ROOT,
      kind: 'dir',
      versions: [{
        seq: 0, time_ms: this.now, actor: 0, kind: 'mkdir', exists: true, size: 0, mode: MODE_DIR,
        uid: 0, gid: 0, mtime_ms: this.now, ctime_ms: this.now, data: null, new_bytes: 0,
      }],
    });
    this.dirents.set(ROOT, []);
    if (seed === 'project') this.seedProject();
  }

  private seedProject() {
    const plan = buildSeed();
    const end = this.now;
    const start = end - plan.span_ms - 20_000;
    const ids = new Map<string, number>();
    const byKey = new Map(plan.actors.map((a) => [a.key, a]));
    this.now = start - 60_000;
    this.inodes.get(ROOT)!.versions[0].time_ms = this.now;
    // 进程在它第一次动手前一刻“启动”（父进程先于子进程）
    const spawn = (key: string): number => {
      const known = ids.get(key);
      if (known != null) return known;
      const a = byKey.get(key)!;
      const parent = a.parent ? spawn(a.parent) : undefined;
      const rec = this.registerActor({ comm: a.comm, cmdline: a.cmdline, pid: a.pid, label: a.label, parent });
      if (!a.parent) rec.start_ms = start - 3_600_000;
      ids.set(key, rec.id);
      return rec.id;
    };
    for (const s of plan.steps) {
      this.now = Math.max(this.now, start + s.t - 300);
      const actor = spawn(s.actor);
      this.now = Math.max(this.now, start + s.t);
      if (s.op === 'mkdir') this.fsMkdir({ path: s.path, actor });
      else if (s.op === 'write') this.fsWrite({ path: s.path, text: s.text, append: s.append, actor });
      else if (s.op === 'rm') this.fsRm({ path: s.path, actor });
      else this.fsMv({ from: s.path, to: s.to, actor });
    }
    this.now = end;
  }

  private lastOpTime(): number {
    return this.ops.length ? this.ops[this.ops.length - 1].time_ms : 0;
  }

  private timeOf(seq: Seq): number {
    if (seq <= 0) return this.inodes.get(ROOT)!.versions[0].time_ms;
    return this.ops[Math.min(seq, this.ops.length) - 1].time_ms;
  }

  private split(path: string): string[] {
    if (typeof path !== 'string' || path === '') fail('EINVAL', 'path required');
    const out: string[] = [];
    for (const part of path.split('/')) {
      if (part === '' || part === '.') continue;
      if (part === '..') out.pop();
      else {
        if (utf8(part).length > 255) fail('ENAMETOOLONG', `name too long: ${part.slice(0, 24)}…`);
        out.push(part);
      }
    }
    return out;
  }

  private normPath(path: string): string {
    return '/' + this.split(path).join('/');
  }

  /** 时间点解析：见 SPEC 4.1 的 When 语法。 */
  private when(w: When | undefined): Seq {
    if (w == null) return this.head;
    let seq: number;
    if (typeof w === 'number') seq = w;
    else {
      const s = w.trim();
      let m: RegExpExecArray | null;
      if (s === 'now' || s === 'head') seq = this.head;
      else if ((m = /^@(\d+)$/.exec(s))) seq = +m[1];
      else if ((m = /^(\d+(?:\.\d+)?)(ms|s|m|h|d|w)$/.exec(s))) {
        const unit = { ms: 1, s: 1e3, m: 6e4, h: 36e5, d: 864e5, w: 6048e5 }[m[2] as 'ms'];
        seq = this.seqAtTime(this.now - parseFloat(m[1]) * unit);
      } else if ((m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(s))) {
        const d = new Date(this.now);
        d.setHours(+m[1], +m[2], +(m[3] ?? 0), 0);
        seq = this.seqAtTime(d.getTime());
      } else if (this.tags.has(s)) seq = this.tags.get(s)!.seq;
      else if (/^\d+$/.test(s)) seq = +s;
      else if (/^\d{4}-\d{2}-\d{2}/.test(s) && !Number.isNaN(Date.parse(s))) seq = this.seqAtTime(Date.parse(s));
      else return fail('EINVAL', `cannot parse time point: ${w}`);
    }
    if (!Number.isInteger(seq) || seq < 0) fail('EINVAL', `invalid seq: ${w}`);
    if (seq > this.head) fail('EINVAL', `seq ${seq} is in the future (head = ${this.head})`);
    if (seq < this.horizon) fail('ESTALE', `history before seq ${this.horizon} has been garbage-collected`);
    return seq;
  }

  /** 时间 t 时刻的状态 = 最后一个 time_ms ≤ t 的操作之后。 */
  private seqAtTime(t: number): Seq {
    let lo = 0;
    let hi = this.ops.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.ops[mid].time_ms <= t) lo = mid + 1;
      else hi = mid;
    }
    return Math.max(lo, this.horizon);
  }

  private verAt(ino: number, seq: Seq): Version | undefined {
    const vs = this.inodes.get(ino)?.versions;
    if (!vs) return undefined;
    for (let i = vs.length - 1; i >= 0; i--) if (vs[i].seq <= seq) return vs[i];
    return undefined;
  }

  private lookup(parent: number, name: string, seq: Seq): Dirent | undefined {
    const list = this.dirents.get(parent);
    if (!list) return undefined;
    for (let i = list.length - 1; i >= 0; i--) {
      const d = list[i];
      if (d.name === name && d.born <= seq && seq < d.died) return d;
    }
    return undefined;
  }

  private children(ino: number, seq: Seq): Dirent[] {
    return (this.dirents.get(ino) ?? []).filter((d) => d.born <= seq && seq < d.died);
  }

  private walk(path: string, seq: Seq): { ino: number; parent: number; name: string } | null {
    let ino = ROOT;
    let parent = ROOT;
    let name = '';
    for (const part of this.split(path)) {
      if (this.inodes.get(ino)!.kind !== 'dir') fail('ENOTDIR', `not a directory: ${path}`);
      const d = this.lookup(ino, part, seq);
      if (!d) return null;
      parent = ino;
      ino = d.ino;
      name = part;
    }
    return { ino, parent, name };
  }

  private walkParent(path: string, seq: Seq): { parent: number; name: string } {
    const parts = this.split(path);
    if (parts.length === 0) fail('EINVAL', 'cannot operate on the root directory');
    const name = parts.pop()!;
    const w = this.walk('/' + parts.join('/'), seq) ?? fail('ENOENT', `no such file or directory: /${parts.join('/')}`);
    if (this.inodes.get(w.ino)!.kind !== 'dir') fail('ENOTDIR', `not a directory: /${parts.join('/')}`);
    return { parent: w.ino, name };
  }

  private liveDirentOf(ino: number, seq: Seq): { parent: number; d: Dirent } | null {
    for (const [parent, list] of this.dirents) {
      for (const d of list) if (d.ino === ino && d.born <= seq && seq < d.died) return { parent, d };
    }
    return null;
  }

  private pathOf(ino: number, seq: Seq): string | null {
    if (ino === ROOT) return '/';
    const parts: string[] = [];
    let cur = ino;
    for (let guard = 0; guard < 4096 && cur !== ROOT; guard++) {
      const hit = this.liveDirentOf(cur, seq);
      if (!hit) return null;
      parts.unshift(hit.d.name);
      cur = hit.parent;
    }
    return '/' + parts.join('/');
  }

  /** inode 最后一次有名字时的路径（已删除的文件也能查到）。 */
  private lastPathOf(ino: number): string {
    for (let s = this.head; s >= 0; ) {
      const p = this.pathOf(ino, s);
      if (p) return p;
      // 跳到它上一个目录项的生存区间里
      let best = -1;
      for (const list of this.dirents.values()) for (const d of list) if (d.ino === ino && d.died - 1 < s) best = Math.max(best, d.died - 1);
      if (best < 0) break;
      s = best;
    }
    return `<ino ${ino}>`;
  }

  private attr(ino: number, seq: Seq): Attr {
    const node = this.inodes.get(ino)!;
    const v = this.verAt(ino, seq)!;
    let mtime = v.mtime_ms;
    let nlink = 1;
    if (node.kind === 'dir') {
      nlink = 2;
      for (const d of this.dirents.get(ino) ?? []) {
        if (d.born <= seq && d.born > 0) mtime = Math.max(mtime, this.timeOf(d.born));
        if (d.died <= seq) mtime = Math.max(mtime, this.timeOf(d.died));
        if (d.born <= seq && seq < d.died && this.inodes.get(d.ino)!.kind === 'dir') nlink++;
      }
    }
    return {
      ino, kind: node.kind, size: node.kind === 'dir' ? 4096 : v.size, mode: v.mode, uid: v.uid, gid: v.gid, nlink,
      mtime_ms: mtime, ctime_ms: Math.max(v.ctime_ms, mtime), versions: node.versions.length,
    };
  }

  private begin(actor: number, kind: OpKind, path: string, extra: Partial<Op> = {}): Op {
    const op: Op = {
      seq: ++this.head, time_ms: Math.max(this.now, this.lastOpTime()), actor, kind, ino: 0, path,
      size_before: 0, size_after: 0, bytes: 0, new_bytes: 0, flags: [], ...extra,
    };
    this.ops.push(op);
    this.journalBytes += 72 + utf8(path).length + (op.path2 ? utf8(op.path2).length : 0);
    const a = this.actors.get(actor);
    if (a) a.ops++;
    return op;
  }

  private newInode(kind: NodeKind, op: Op, actor: number, init: Partial<Version> = {}): number {
    const ino = this.nextIno++;
    this.inodes.set(ino, {
      ino,
      kind,
      versions: [{
        seq: op.seq, time_ms: op.time_ms, actor, kind: op.kind, exists: true, size: 0,
        mode: kind === 'dir' ? MODE_DIR : MODE_FILE, uid: 1000, gid: 1000,
        mtime_ms: op.time_ms, ctime_ms: op.time_ms, data: kind === 'file' ? new Uint8Array() : null, new_bytes: 0, ...init,
      }],
    });
    if (kind === 'dir') this.dirents.set(ino, []);
    return ino;
  }

  private addVersion(ino: number, v: Version) {
    const vs = this.inodes.get(ino)!.versions;
    if (vs.length && vs[vs.length - 1].seq === v.seq) vs[vs.length - 1] = v;
    else vs.push(v);
    if (v.exists && v.data) this.logicalHistory += v.size;
  }

  private link(parent: number, name: string, ino: number, seq: Seq) {
    this.dirents.get(parent)!.push({ name, ino, born: seq, died: LIVE });
  }

  // ---------------------------------------------------------------- 分块与去重
  private chunksOf(data: Uint8Array): ChunkRef[] {
    let c = this.chunkCache.get(data);
    if (c) return c;
    const { spans } = regionCdc(data, this.config.region_size, {
      min: this.config.chunk_min, avg: this.config.chunk_avg, max: this.config.chunk_max,
    });
    c = spans.map((s) => ({
      offset: s.offset,
      len: s.len,
      hash: hash64(data, s.offset, s.offset + s.len),
      stored: Math.min(s.len, lz4Size(data, s.offset, s.offset + s.len)),
    }));
    this.chunkCache.set(data, c);
    return c;
  }

  /** 把一份内容登记进块仓库，返回真正新增的唯一字节数。 */
  private commitChunks(data: Uint8Array): number {
    let fresh = 0;
    for (const c of this.chunksOf(data)) {
      if (!this.store.has(c.hash)) {
        this.store.set(c.hash, { len: c.len, stored: c.stored });
        this.uniqueBytes += c.len;
        this.storedBytes += c.stored;
        fresh += c.len;
      }
    }
    return fresh;
  }

  /** 相似度草图：用小粒度 CDC（均值 64 B）切片的哈希集合，估算两份内容共享了多少字节。 */
  private sketch(data: Uint8Array): Map<string, number> {
    let s = this.sketchCache.get(data);
    if (s) return s;
    s = new Map();
    for (const sp of cdcSplit(data, { min: 16, avg: 64, max: 256 })) s.set(hash64(data, sp.offset, sp.offset + sp.len), sp.len);
    this.sketchCache.set(data, s);
    return s;
  }

  /** 与上一版本共享的内容比例：按块统计（与真实内核口径一致） */
  private sharedRatio(next: Uint8Array, prev: Uint8Array): number {
    if (next.length === 0) return 0;
    if (next === prev) return 1;
    const prevSet = new Set(this.chunksOf(prev).map((c) => c.hash));
    let hit = 0;
    for (const c of this.chunksOf(next)) if (prevSet.has(c.hash)) hit += c.len;
    return hit / next.length;
  }

  /** 更细粒度的相似度（64 B 的小片）：Guardian 用它判断“是不是整体被换掉了”，小文件也有区分度 */
  private similarity(next: Uint8Array, prev: Uint8Array): number {
    if (next.length === 0) return 0;
    if (next === prev) return 1;
    const a = this.sketch(prev);
    let hit = 0;
    for (const sp of cdcSplit(next, { min: 16, avg: 64, max: 256 })) {
      if (a.has(hash64(next, sp.offset, sp.offset + sp.len))) hit += sp.len;
    }
    return hit / next.length;
  }

  private contentEntropy(data: Uint8Array): number {
    let e = this.entropyCache.get(data);
    if (e == null) {
      e = entropy(data);
      this.entropyCache.set(data, e);
    }
    return e;
  }

  // ======================================================================== Actor
  private registerActor(p: Params<'sim.actor'>): Actor {
    if (!p.comm) fail('EINVAL', 'comm required');
    if (p.parent != null && !this.actors.has(p.parent)) fail('ENOENT', `no such parent actor: ${p.parent}`);
    const parent = p.parent != null ? this.actors.get(p.parent)! : null;
    const a: Actor = {
      id: this.nextActor++,
      pid: p.pid ?? this.nextPid++,
      comm: p.comm,
      exe: p.exe ?? `/usr/bin/${p.comm}`,
      cmdline: p.cmdline ?? p.comm,
      parent: parent && parent.id !== 0 ? parent.id : null,
      label: p.label ?? null,
      start_ms: this.now,
      frozen: parent?.frozen ?? false,
      ops: 0,
      bytes_written: 0,
      score: 0,
    };
    if (p.pid != null) this.nextPid = Math.max(this.nextPid, p.pid + 1);
    this.actors.set(a.id, a);
    return a;
  }

  private subtree(id: number): number[] {
    const out = [id];
    for (let i = 0; i < out.length; i++) {
      for (const a of this.actors.values()) if (a.parent === out[i]) out.push(a.id);
    }
    return out;
  }

  /** 追责时的“子树的根”：沿父链向上，停在会话根（没有父进程的 Actor）的直接子进程上。 */
  private blameRoot(id: number): number {
    let cur = this.actors.get(id);
    if (!cur) return id;
    while (cur.parent != null) {
      const parent = this.actors.get(cur.parent);
      if (!parent || parent.parent == null) break;
      cur = parent;
    }
    return cur.id;
  }

  private actorView(a: Actor): Actor {
    return { ...a, root: a.id === 0 ? 0 : this.blameRoot(a.id), score: round2(this.scoreOf(a.id)) };
  }

  private actorMap(ids?: Iterable<number>): Record<string, Actor> {
    const out: Record<string, Actor> = {};
    if (!ids) {
      for (const a of this.actors.values()) out[a.id] = this.actorView(a);
      return out;
    }
    for (const id of ids) {
      for (let cur = this.actors.get(id); cur; cur = cur.parent != null ? this.actors.get(cur.parent) : undefined) {
        if (out[cur.id]) break;
        out[cur.id] = this.actorView(cur);
      }
    }
    return out;
  }

  private frozenIds(): number[] {
    return [...this.actors.values()].filter((a) => a.frozen).map((a) => a.id);
  }

  /** 校验操作者；被冻结则记一条 denied 操作并抛 EROFS。 */
  private checkActor(actor: number | undefined, kind: OpKind, path: string): number {
    const id = actor ?? 0;
    const a = this.actors.get(id);
    if (!a) return fail('EINVAL', `no such actor: ${id}`);
    if (a.frozen) {
      const root = this.blameRoot(id);
      const alert = [...this.alerts].reverse().find((x) => x.actor === root && x.state === 'active');
      const n = this.deniedLogged.get(root) ?? 0;
      if (n < MAX_DENIED_LOGGED) {
        this.deniedLogged.set(root, n + 1);
        this.begin(id, kind, this.normPath(path), { flags: ['denied'] });
      }
      fail('EROFS', `actor frozen by guardian (alert #${alert?.id ?? '?'})`);
    }
    return id;
  }

  // ======================================================================== fs.*
  private fsMkdir(p: Params<'fs.mkdir'>): Result<'fs.mkdir'> {
    const actor = this.checkActor(p.actor, 'mkdir', p.path);
    const parts = this.split(p.path);
    if (parts.length === 0) {
      if (p.parents) return { seq: this.head, attr: this.attr(ROOT, this.head) };
      fail('EEXIST', 'file exists: /');
    }
    let ino = ROOT;
    let seq = this.head;
    parts.forEach((part, i) => {
      const last = i === parts.length - 1;
      const cur = '/' + parts.slice(0, i + 1).join('/');
      const d = this.lookup(ino, part, this.head);
      if (d) {
        if (this.inodes.get(d.ino)!.kind !== 'dir') fail(last ? 'EEXIST' : 'ENOTDIR', `not a directory: ${cur}`);
        if (last && !p.parents) fail('EEXIST', `file exists: ${cur}`);
        ino = d.ino;
        return;
      }
      if (!last && !p.parents) fail('ENOENT', `no such file or directory: ${cur}`);
      const op = this.begin(actor, 'mkdir', cur);
      const child = this.newInode('dir', op, actor);
      op.ino = child;
      this.link(ino, part, child, op.seq);
      ino = child;
      seq = op.seq;
    });
    return { seq, attr: this.attr(ino, this.head) };
  }

  private fsWrite(p: Params<'fs.write'>): Result<'fs.write'> {
    const actor = this.checkActor(p.actor, 'write', p.path);
    const path = this.normPath(p.path);
    const { parent, name } = this.walkParent(p.path, this.head);
    const content = p.base64 != null ? fromBase64(p.base64) : utf8(p.text ?? '');
    let d = this.lookup(parent, name, this.head);
    let ino: number;
    let lastOp: Op | null = null;
    if (d) {
      const kind = this.inodes.get(d.ino)!.kind;
      if (kind === 'dir') fail('EISDIR', `is a directory: ${path}`);
      if (kind !== 'file') fail('EINVAL', `not a regular file: ${path}`);
      ino = d.ino;
    } else {
      const op = this.begin(actor, 'create', path);
      ino = this.newInode('file', op, actor);
      op.ino = ino;
      this.link(parent, name, ino, op.seq);
      d = this.lookup(parent, name, this.head)!;
      lastOp = op;
      if (content.length === 0) return { seq: op.seq, attr: this.attr(ino, this.head), op };
    }
    const prev = this.verAt(ino, this.head)!;
    const old = prev.data ?? new Uint8Array();
    let next: Uint8Array;
    const partial = !!p.append || p.offset != null || p.truncate === false;
    if (p.append) next = concat(old, content);
    else if (partial) {
      const off = p.offset ?? 0;
      next = new Uint8Array(Math.max(old.length, off + content.length));
      next.set(old, 0);
      next.set(content, off);
    } else next = content;

    const fresh = this.commitChunks(next);
    const isNewFile = lastOp != null;
    const ent = content.length ? entropy(content) : undefined;
    const shared = !isNewFile && old.length > 0 && next.length > 0 ? this.sharedRatio(next, old) : undefined;
    const op = this.begin(actor, 'write', path, {
      ino, size_before: old.length, size_after: next.length, bytes: content.length, new_bytes: fresh,
      ...(ent != null ? { entropy: round2(ent) } : {}),
      ...(shared != null ? { shared: round2(shared) } : {}),
    });
    this.addVersion(ino, {
      ...prev, seq: op.seq, time_ms: op.time_ms, actor, kind: 'write', exists: true, size: next.length,
      mtime_ms: op.time_ms, ctime_ms: op.time_ms, data: next, entropy: ent, new_bytes: fresh,
    });
    const a = this.actors.get(actor)!;
    a.bytes_written += content.length;
    if (!isNewFile && old.length > 0) {
      if (next.length === 0) this.emptied.set(ino, { data: old, t: op.time_ms });
      else this.guardOnWrite(op, actor, ino, old, next, this.similarity(next, old));
    } else if (!isNewFile && next.length > 0) {
      // 写进一个空文件：如果它是刚刚才被清空的，两步合起来算一次改写
      const was = this.emptied.get(ino);
      this.emptied.delete(ino);
      if (was && op.time_ms - was.t <= this.guardCfg.window_ms) this.guardOnWrite(op, actor, ino, was.data, next, this.similarity(next, was.data));
    }
    return { seq: op.seq, attr: this.attr(ino, this.head), op };
  }

  private removeOne(parent: number, d: Dirent, path: string, actor: number): Seq {
    const node = this.inodes.get(d.ino)!;
    const cur = this.verAt(d.ino, this.head)!;
    const kind: OpKind = node.kind === 'dir' ? 'rmdir' : 'unlink';
    const op = this.begin(actor, kind, path, { ino: d.ino, size_before: node.kind === 'dir' ? 0 : cur.size, size_after: 0 });
    d.died = op.seq;
    this.addVersion(d.ino, {
      ...cur, seq: op.seq, time_ms: op.time_ms, actor, kind, exists: false, size: 0, data: null,
      ctime_ms: op.time_ms, new_bytes: 0, entropy: undefined,
    });
    this.guardOnDelete(op, actor);
    void parent;
    return op.seq;
  }

  private fsRm(p: Params<'fs.rm'>): Result<'fs.rm'> {
    const first = this.checkActor(p.actor, 'unlink', p.path);
    const path = this.normPath(p.path);
    if (path === '/') fail('EPERM', 'refusing to remove the root directory');
    const w = this.walk(p.path, this.head) ?? fail('ENOENT', `no such file or directory: ${path}`);
    const isDir = this.inodes.get(w.ino)!.kind === 'dir';
    if (isDir && !p.recursive) fail('EISDIR', `is a directory (use recursive): ${path}`);
    let removed = 0;
    let seq = this.head;
    const rec = (parent: number, d: Dirent, at: string) => {
      // 每删一项都重新过一遍冻结检查：Guardian 可能在批量删除的中途熔断
      const actor = removed === 0 ? first : this.checkActor(p.actor, 'unlink', at);
      if (this.inodes.get(d.ino)!.kind === 'dir') {
        for (const c of this.children(d.ino, this.head).sort((a, b) => a.name.localeCompare(b.name))) rec(d.ino, c, `${at}/${c.name}`);
      }
      seq = this.removeOne(parent, d, at, actor);
      removed++;
    };
    rec(w.parent, this.lookup(w.parent, w.name, this.head)!, path);
    return { seq, removed };
  }

  private fsMv(p: Params<'fs.mv'>): Result<'fs.mv'> {
    const actor = this.checkActor(p.actor, 'rename', p.from);
    const from = this.normPath(p.from);
    const to = this.normPath(p.to);
    if (from === '/' || to === '/') fail('EINVAL', 'cannot rename the root directory');
    const src = this.walk(p.from, this.head) ?? fail('ENOENT', `no such file or directory: ${from}`);
    if (from === to) return { seq: this.head, to };
    // 目标是已存在的目录：移动到它里面（同 mv 命令）
    const into = this.walk(to, this.head);
    if (into && this.inodes.get(into.ino)!.kind === 'dir' && into.ino !== src.ino) {
      return this.fsMv({ ...p, to: `${to}/${src.name}` });
    }
    if (to.startsWith(from + '/')) fail('EINVAL', `cannot move a directory into itself: ${from} → ${to}`);
    const dst = this.walkParent(p.to, this.head);
    const srcKind = this.inodes.get(src.ino)!.kind;
    const existing = this.lookup(dst.parent, dst.name, this.head);
    if (existing) {
      const k = this.inodes.get(existing.ino)!.kind;
      if (k === 'dir' && srcKind !== 'dir') fail('EISDIR', `is a directory: ${to}`);
      if (k !== 'dir' && srcKind === 'dir') fail('ENOTDIR', `not a directory: ${to}`);
      if (k === 'dir' && this.children(existing.ino, this.head).length) fail('ENOTEMPTY', `directory not empty: ${to}`);
    }
    const cur = this.verAt(src.ino, this.head)!;
    const op = this.begin(actor, 'rename', from, { path2: to, ino: src.ino, size_before: cur.size, size_after: cur.size });
    if (existing) {
      const ev = this.verAt(existing.ino, op.seq - 1)!;
      existing.died = op.seq;
      this.addVersion(existing.ino, { ...ev, seq: op.seq, time_ms: op.time_ms, actor, kind: 'rename', exists: false, size: 0, data: null, new_bytes: 0, entropy: undefined });
    }
    this.lookup(src.parent, src.name, op.seq - 1)!.died = op.seq;
    this.link(dst.parent, dst.name, src.ino, op.seq);
    this.guardOnRename(op, actor, src.ino);
    return { seq: op.seq, to };
  }

  // ======================================================================== 只读查询
  private tree(p: Params<'tree'>): Result<'tree'> {
    const at = this.when(p.at);
    const cmp = p.compare != null ? this.when(p.compare) : null;
    const path = this.normPath(p.path);
    const a = this.walk(p.path, at);
    const b = cmp != null ? this.walk(p.path, cmp) : null;
    if (!a && !b) fail('ENOENT', `no such file or directory: ${path}`);
    if (a && this.inodes.get(a.ino)!.kind !== 'dir') fail('ENOTDIR', `not a directory: ${path}`);
    const entries = new Map<string, TreeEntry>();
    const aKids = a ? this.children(a.ino, at) : [];
    const bKids = b && this.inodes.get(b.ino)!.kind === 'dir' ? this.children(b.ino, cmp!) : [];
    const bByName = new Map(bKids.map((d) => [d.name, d]));
    for (const d of aKids) {
      const e: TreeEntry = { name: d.name, attr: this.attr(d.ino, at) };
      if (cmp != null) {
        const o = bByName.get(d.name);
        e.status = !o ? 'added' : this.sameTree(d.ino, at, o.ino, cmp) ? 'same' : 'modified';
      }
      entries.set(d.name, e);
    }
    if (cmp != null) {
      for (const d of bKids) {
        if (!entries.has(d.name)) entries.set(d.name, { name: d.name, attr: this.attr(d.ino, cmp), status: 'deleted' });
      }
    }
    return { seq: at, path, entries: [...entries.values()].sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0)) };
  }

  private sameContent(a: Version, b: Version): boolean {
    if (a === b) return true;
    if (a.exists !== b.exists || a.mode !== b.mode || a.target !== b.target) return false;
    if (a.data && b.data) return bytesEqual(a.data, b.data);
    return a.data === b.data;
  }

  private sameTree(inoA: number, sa: Seq, inoB: number, sb: Seq): boolean {
    const ka = this.inodes.get(inoA)!.kind;
    if (ka !== this.inodes.get(inoB)!.kind) return false;
    if (ka !== 'dir') return this.sameContent(this.verAt(inoA, sa)!, this.verAt(inoB, sb)!);
    const ca = this.children(inoA, sa);
    const cb = this.children(inoB, sb);
    if (ca.length !== cb.length) return false;
    const byName = new Map(cb.map((d) => [d.name, d]));
    for (const d of ca) {
      const o = byName.get(d.name);
      if (!o || !this.sameTree(d.ino, sa, o.ino, sb)) return false;
    }
    return true;
  }

  private read(p: Params<'read'>): Result<'read'> {
    const seq = this.when(p.at);
    const path = this.normPath(p.path);
    const w = this.walk(p.path, seq) ?? fail('ENOENT', `no such file or directory: ${path}`);
    const kind = this.inodes.get(w.ino)!.kind;
    if (kind === 'dir') fail('EISDIR', `is a directory: ${path}`);
    const v = this.verAt(w.ino, seq)!;
    const data = v.data ?? utf8(v.target ?? '');
    const offset = Math.max(0, Math.min(p.offset ?? 0, data.length));
    let length = Math.max(0, Math.min(p.length ?? 65536, 1 << 20, data.length - offset));
    if (this.chunkCache.has(data)) this.cacheStat.hits++;
    else this.cacheStat.misses++;
    this.cacheStat.bytes = Math.min(64 << 20, this.cacheStat.bytes + length);
    let slice = data.subarray(offset, offset + length);
    let text = tryUtf8(slice);
    // 读窗口可能把一个多字节字符拦腰截断：往回让最多 3 个字节
    for (let back = 1; text == null && back <= 3 && offset + length < data.length && length - back > 0; back++) {
      const t = tryUtf8(data.subarray(offset, offset + length - back));
      if (t != null) {
        text = t;
        length -= back;
        slice = data.subarray(offset, offset + length);
      }
    }
    const base = { seq, size: data.length, offset, length, eof: offset + length >= data.length };
    return text != null ? { ...base, binary: false, text } : { ...base, binary: true, base64: toBase64(slice) };
  }

  private inoFor(p: { path?: string; ino?: number }): { ino: number; path: string } {
    if (p.ino != null) {
      if (!this.inodes.has(p.ino)) fail('ENOENT', `no such inode: ${p.ino}`);
      return { ino: p.ino, path: this.pathOf(p.ino, this.head) ?? this.lastPathOf(p.ino) };
    }
    if (!p.path) fail('EINVAL', 'path or ino required');
    const path = this.normPath(p.path!);
    const w = this.walk(path, this.head);
    if (w) return { ino: w.ino, path };
    // 现在已不存在：找这条路径最后一次绑定到的 inode
    let ino = ROOT;
    for (const part of this.split(path)) {
      let best: Dirent | undefined;
      for (const d of this.dirents.get(ino) ?? []) if (d.name === part && (!best || d.born > best.born)) best = d;
      if (!best) return fail('ENOENT', `no such file or directory (in any version): ${path}`);
      ino = best.ino;
    }
    return { ino, path };
  }

  private versions(p: Params<'versions'>): Result<'versions'> {
    const { ino, path } = this.inoFor(p as { path?: string; ino?: number });
    const node = this.inodes.get(ino)!;
    const versions: VersionInfo[] = node.versions
      .filter((v) => v.seq >= this.horizon || v === node.versions[node.versions.length - 1])
      .map((v) => ({
        seq: v.seq, time_ms: v.time_ms, actor: v.actor, kind: v.kind, size: v.size,
        ...(v.entropy != null ? { entropy: round2(v.entropy) } : {}),
        chunks: v.exists && v.data ? this.chunksOf(v.data).length : 0,
        new_bytes: v.new_bytes, exists: v.exists,
      }));
    return { ino, path, versions, kind: node.kind, actors: this.actorMap(versions.map((v) => v.actor)) };
  }

  private chunks(p: Params<'chunks'>): Result<'chunks'> {
    const seq = this.when(p.at);
    const path = this.normPath(p.path);
    const w = this.walk(p.path, seq) ?? fail('ENOENT', `no such file or directory: ${path}`);
    const node = this.inodes.get(w.ino)!;
    if (node.kind !== 'file') fail(node.kind === 'dir' ? 'EISDIR' : 'EINVAL', `not a regular file: ${path}`);
    const v = this.verAt(w.ino, seq)!;
    const data = v.data ?? new Uint8Array();
    const idx = node.versions.indexOf(v);
    let prevSet = new Set<string>();
    for (let i = idx - 1; i >= 0; i--) {
      const pv = node.versions[i];
      if (pv.exists && pv.data) {
        prevSet = new Set(this.chunksOf(pv.data).map((c) => c.hash));
        break;
      }
    }
    const chunks: ChunkInfo[] = this.chunksOf(data).map((c) => ({
      offset: c.offset, len: c.len, hash: c.hash, stored_len: c.stored, shared: prevSet.has(c.hash),
    }));
    return {
      seq, size: data.length, regions: Math.ceil(data.length / this.config.region_size),
      chunks: chunks.slice(0, 4096), total_chunks: chunks.length, truncated: chunks.length > 4096,
    };
  }

  private log(p: Params<'log'>): Result<'log'> {
    const limit = Math.max(0, p.limit ?? 200);
    const actorSet = p.actor != null ? new Set(p.tree ? this.subtree(p.actor) : [p.actor]) : null;
    const kinds = p.kinds?.length ? new Set(p.kinds) : null;
    const prefix = p.path ? this.normPath(p.path) : null;
    const under = (s: string | undefined) =>
      s != null && (prefix === '/' || s === prefix || s.startsWith(prefix + '/') || (prefix != null && s.startsWith(prefix) && !prefix.includes('/', 1) && false));
    const out: Op[] = [];
    const hi = Math.min(this.head, (p.before_seq ?? this.head + 1) - 1);
    const lo = Math.max(this.horizon, p.after_seq ?? 0);
    for (let s = hi; s > lo && out.length < limit; s--) {
      const op = this.ops[s - 1];
      if (actorSet && !actorSet.has(op.actor)) continue;
      if (kinds && !kinds.has(op.kind)) continue;
      if (prefix && !(under(op.path) || under(op.path2))) continue;
      out.push(op);
    }
    return { head_seq: this.head, ops: out, actors: this.actorMap(new Set(out.map((o) => o.actor))) };
  }

  private timeline(p: Params<'timeline'>): Result<'timeline'> {
    const from = Math.max(1, this.horizon + 1, p.from_seq ?? 1);
    const to = Math.min(this.head, p.to_seq ?? this.head);
    const count = Math.max(0, to - from + 1);
    const buckets: TimelineBucket[] = [];
    const fill = (s0: Seq, s1: Seq, t_ms: number) => {
      const b: TimelineBucket = { seq_start: s0, seq_end: s1, t_ms, ops: 0, writes: 0, deletes: 0, bytes: 0, suspicious: 0 };
      for (let s = s0; s <= s1; s++) {
        const op = this.ops[s - 1];
        b.ops++;
        if (op.kind === 'write' || op.kind === 'truncate') b.writes++;
        if (op.kind === 'unlink' || op.kind === 'rmdir') b.deletes++;
        b.bytes += op.bytes;
        if (op.flags.includes('suspicious')) b.suspicious++;
      }
      buckets.push(b);
    };
    const fromMs = count ? this.ops[from - 1].time_ms : this.now;
    const toMs = count ? Math.max(this.now, this.ops[to - 1].time_ms) : this.now;
    if (p.by === 'seq') {
      // 每个桶的操作数相同
      const n = Math.max(1, Math.min(p.buckets ?? 120, count || 1));
      for (let i = 0; i < n && count > 0; i++) {
        const s0 = from + Math.floor((i * count) / n);
        const s1 = from + Math.floor(((i + 1) * count) / n) - 1;
        if (s1 >= s0) fill(s0, s1, this.ops[s0 - 1].time_ms);
      }
    } else if (count > 0) {
      // 按墙上时间等分；空桶的 seq_start = seq_end + 1
      const n = Math.max(1, Math.min(p.buckets ?? 120, 2000));
      const span = Math.max(1, toMs - fromMs);
      let s = from;
      for (let i = 0; i < n; i++) {
        const t0 = fromMs + (span * i) / n;
        const t1 = i === n - 1 ? Infinity : fromMs + (span * (i + 1)) / n;
        const s0 = s;
        while (s <= to && this.ops[s - 1].time_ms < t1) s++;
        fill(s0, s - 1, Math.round(t0));
      }
    }
    return { from_seq: from, to_seq: to, from_ms: fromMs, to_ms: toMs, buckets };
  }

  private snapshot(path: string, seq: Seq): Map<string, SnapEntry> {
    const out = new Map<string, SnapEntry>();
    const w = this.walk(path, seq);
    if (!w) return out;
    const base = this.normPath(path);
    const rec = (ino: number, at: string) => {
      const node = this.inodes.get(ino)!;
      if (at !== '/') out.set(at, { ino, kind: node.kind, v: this.verAt(ino, seq)! });
      if (node.kind === 'dir') for (const d of this.children(ino, seq)) rec(d.ino, at === '/' ? `/${d.name}` : `${at}/${d.name}`);
    };
    rec(w.ino, base);
    return out;
  }

  private diffSeqs(from: Seq, to: Seq, path: string): Change[] {
    return this.diffSnaps(this.snapshot(path, from), this.snapshot(path, to));
  }

  private diffSnaps(A: Map<string, SnapEntry>, B: Map<string, SnapEntry>): Change[] {
    const pathInA = new Map<number, string>();
    const pathInB = new Map<number, string>();
    for (const [p, e] of A) pathInA.set(e.ino, p);
    for (const [p, e] of B) pathInB.set(e.ino, p);
    const changes: Change[] = [];
    const renamed = new Map<string, string>(); // 新路径 → 旧路径（仅目录）
    const sizeOf = (e: SnapEntry) => (e.kind === 'file' || e.kind === 'symlink' ? e.v.size : 0);
    for (const p of [...B.keys()].sort()) {
      const b = B.get(p)!;
      const a = A.get(p);
      if (a && a.ino === b.ino) {
        if (b.kind !== 'dir' && !this.sameContent(a.v, b.v)) changes.push({ path: p, change: 'modified', kind: b.kind, size_from: sizeOf(a), size_to: sizeOf(b) });
        continue;
      }
      if (a) {
        changes.push({ path: p, change: a.kind !== b.kind ? 'type' : 'modified', kind: b.kind, size_from: sizeOf(a), size_to: sizeOf(b) });
        continue;
      }
      const old = pathInA.get(b.ino);
      if (old != null && B.get(old)?.ino !== b.ino) {
        // 随父目录一起改名的子项不重复报告
        const slash = p.lastIndexOf('/');
        const parentNew = p.slice(0, slash) || '/';
        const parentOld = old.slice(0, old.lastIndexOf('/')) || '/';
        const inherited = renamed.get(parentNew) === parentOld && p.slice(slash) === old.slice(old.lastIndexOf('/'));
        if (b.kind === 'dir') renamed.set(p, old);
        if (inherited) {
          if (b.kind !== 'dir' && !this.sameContent(A.get(old)!.v, b.v)) changes.push({ path: p, change: 'modified', kind: b.kind, size_from: sizeOf(A.get(old)!), size_to: sizeOf(b) });
        } else {
          changes.push({ path: p, change: 'renamed', kind: b.kind, from_path: old, size_from: sizeOf(A.get(old)!), size_to: sizeOf(b) });
        }
        continue;
      }
      changes.push({ path: p, change: 'added', kind: b.kind, size_from: 0, size_to: sizeOf(b) });
    }
    for (const p of [...A.keys()].sort()) {
      const a = A.get(p)!;
      if (B.has(p)) continue;
      const moved = pathInB.get(a.ino);
      if (moved != null && moved !== p) continue;
      changes.push({ path: p, change: 'deleted', kind: a.kind, size_from: sizeOf(a), size_to: 0 });
    }
    return changes.sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
  }

  private stats(): Stats {
    let files = 0;
    let dirs = 0;
    let live = 0;
    const rec = (ino: number) => {
      for (const d of this.children(ino, this.head)) {
        const node = this.inodes.get(d.ino)!;
        if (node.kind === 'dir') {
          dirs++;
          rec(d.ino);
        } else {
          files++;
          live += this.verAt(d.ino, this.head)!.size;
        }
      }
    };
    rec(ROOT);
    let versions = 0;
    for (const n of this.inodes.values()) if (n.ino !== ROOT) versions += n.versions.length;
    const hist = new Array<number>(16).fill(0);
    for (const c of this.store.values()) hist[Math.min(15, Math.floor(c.len / 4096))]++;
    const ratio = (a: number, b: number) => (b > 0 ? round2(a / b) : 1);
    return {
      head_seq: this.head,
      inodes_live: files + dirs + 1, files_live: files, dirs_live: dirs + 1,
      versions_total: versions, ops_total: this.head - this.horizon, actors_total: this.actors.size - 1,
      logical_live_bytes: live,
      logical_history_bytes: this.logicalHistory,
      unique_bytes: this.uniqueBytes,
      stored_bytes: this.storedBytes,
      chunks: this.store.size,
      dedup_ratio: ratio(this.logicalHistory, this.uniqueBytes),
      compression_ratio: ratio(this.uniqueBytes, this.storedBytes),
      overall_ratio: ratio(this.logicalHistory, this.storedBytes),
      journal_bytes: this.journalBytes,
      cache: { ...this.cacheStat },
      chunk_size_hist: hist,
    };
  }

  // ======================================================================== 时间旅行：restore / undo
  /** 撤回一个刚刚做完的事务（dry_run 用）：它新增的版本、目录项、操作记录全部抹掉。 */
  private rollbackTxn(seq: Seq) {
    for (const node of this.inodes.values()) {
      while (node.versions.length && node.versions[node.versions.length - 1].seq === seq) {
        const v = node.versions.pop()!;
        if (v.exists && v.data) this.logicalHistory -= v.size;
      }
    }
    for (const [parent, list] of this.dirents) {
      const kept = list.filter((d) => d.born !== seq);
      for (const d of kept) if (d.died === seq) d.died = LIVE;
      this.dirents.set(parent, kept);
    }
    const op = this.ops.pop();
    if (op) {
      const a = this.actors.get(op.actor);
      if (a) a.ops--;
    }
    this.head = seq - 1;
  }

  private restore(p: Params<'restore'>): RestoreResult {
    const T = this.when(p.at);
    const H = this.head;
    const S = H + 1;
    const path = this.normPath(p.path);
    const parts = this.split(path);
    const tgt = this.walk(path, T);
    const cur = this.walk(path, H);
    if (!tgt && !cur) fail('ENOENT', `no such file or directory (now or at @${T}): ${path}`);
    const now = Math.max(this.now, this.lastOpTime());
    const by = p.actor ?? this.defaultActor();
    let mods = 0;
    const revive = (ino: number, from: Version) => {
      this.addVersion(ino, { ...from, seq: S, time_ms: now, actor: by, kind: 'restore', exists: true, ctime_ms: now, new_bytes: 0, entropy: undefined });
      mods++;
    };

    // 目标位置的父目录现在可能已经不在了：沿路把 T 时刻的目录“空着”复活出来
    let parentNow = ROOT;
    for (let i = 0; i < parts.length - 1; i++) {
      let d = this.lookup(parentNow, parts[i], S);
      if (!d) {
        const tw = this.walk('/' + parts.slice(0, i + 1).join('/'), T) ?? fail('ENOENT', `parent directory did not exist at @${T}: /${parts.slice(0, i + 1).join('/')}`);
        if (this.inodes.get(tw.ino)!.kind !== 'dir') fail('ENOTDIR', `not a directory: /${parts.slice(0, i + 1).join('/')}`);
        const other = this.liveDirentOf(tw.ino, S);
        if (other) other.d.died = S;
        this.link(parentNow, parts[i], tw.ino, S);
        if (!this.verAt(tw.ino, H)!.exists) revive(tw.ino, this.verAt(tw.ino, T)!);
        mods++;
        d = this.lookup(parentNow, parts[i], S)!;
      }
      parentNow = d.ino;
    }

    type Tri = { parent: number; name: string; ino: number };
    const key = (t: Tri) => `${t.parent}\u0000${t.name}\u0000${t.ino}`;
    const want = new Map<string, Tri>();
    const wantInos = new Set<number>();
    const addWant = (parent: number, name: string, ino: number) => {
      const t = { parent, name, ino };
      want.set(key(t), t);
      wantInos.add(ino);
      if (this.inodes.get(ino)!.kind === 'dir') for (const c of this.children(ino, T)) addWant(ino, c.name, c.ino);
    };
    const have = new Map<string, Tri>();
    const seen = new Set<number>();
    const visit = (dir: number) => {
      if (seen.has(dir)) return;
      seen.add(dir);
      for (const c of this.children(dir, H)) {
        const t = { parent: dir, name: c.name, ino: c.ino };
        have.set(key(t), t);
        if (this.inodes.get(c.ino)!.kind === 'dir') visit(c.ino);
      }
    };
    if (parts.length === 0) {
      wantInos.add(ROOT);
      for (const c of this.children(ROOT, T)) addWant(ROOT, c.name, c.ino);
      visit(ROOT);
    } else {
      const name = parts[parts.length - 1];
      if (tgt) addWant(parentNow, name, tgt.ino);
      const curD = this.lookup(parentNow, name, H);
      if (curD) {
        const t = { parent: parentNow, name, ino: curD.ino };
        have.set(key(t), t);
        if (this.inodes.get(curD.ino)!.kind === 'dir') visit(curD.ino);
      }
    }
    for (const ino of wantInos) if (this.inodes.get(ino)!.kind === 'dir') visit(ino);

    // ① 现在有、当时没有的目录项：结束它们的生存区间
    const lost = new Set<number>();
    for (const [k, t] of have) {
      if (want.has(k)) continue;
      const d = this.lookup(t.parent, t.name, H);
      if (d && d.ino === t.ino && d.died === LIVE) {
        d.died = S;
        lost.add(t.ino);
        mods++;
      }
    }
    // ② 当时有、现在没有的目录项：重新建立（同一个 inode —— 版本链不断）
    for (const [k, t] of want) {
      if (have.has(k)) continue;
      const elsewhere = this.liveDirentOf(t.ino, S);
      if (elsewhere) elsewhere.d.died = S;
      this.link(t.parent, t.name, t.ino, S);
      mods++;
    }
    // ③ inode 的内容与存在性
    let bytes = 0;
    for (const ino of wantInos) {
      const vT = this.verAt(ino, T)!;
      const vC = this.verAt(ino, H)!;
      if (!vC.exists || !this.sameContent(vT, vC)) {
        revive(ino, vT);
        if (this.inodes.get(ino)!.kind === 'file') bytes += vT.size;
      }
    }
    for (const ino of lost) {
      if (wantInos.has(ino) || this.liveDirentOf(ino, S)) continue;
      const vC = this.verAt(ino, H)!;
      if (vC.exists) {
        this.addVersion(ino, { ...vC, seq: S, time_ms: now, actor: by, kind: 'restore', exists: false, size: 0, data: null, ctime_ms: now, new_bytes: 0, entropy: undefined });
        mods++;
      }
    }
    const empty: RestoreResult = { seq: null, at_seq: T, changes: [], summary: { files: 0, dirs: 0, deleted: 0, bytes: 0 } };
    if (mods === 0) return empty;

    const anchor = tgt?.ino ?? cur!.ino;
    const op = this.begin(by, 'restore', path, { ino: anchor, path2: `@${T}`, bytes, flags: ['by-restore'] });
    const changes = this.diffSeqs(H, S, '/');
    op.size_before = changes.reduce((n, c) => n + c.size_from, 0);
    op.size_after = changes.reduce((n, c) => n + c.size_to, 0);
    const summary = {
      files: changes.filter((c) => c.kind !== 'dir' && c.change !== 'deleted').length,
      dirs: changes.filter((c) => c.kind === 'dir' && c.change !== 'deleted').length,
      deleted: changes.filter((c) => c.change === 'deleted').length,
      bytes,
    };
    if (changes.length === 0) {
      this.rollbackTxn(S);
      return empty;
    }
    if (p.dry_run) {
      this.rollbackTxn(S);
      return { seq: null, at_seq: T, changes, summary };
    }
    return { seq: S, at_seq: T, changes, summary };
  }

  private undo(p: Params<'undo'>): UndoResult {
    if (!this.actors.has(p.actor) || p.actor === 0) fail('ENOENT', `no such actor: ${p.actor}`);
    const who = new Set(p.tree === false ? [p.actor] : this.subtree(p.actor));
    const lo = p.since != null ? this.when(p.since) : this.horizon;
    const hi = p.until != null ? this.when(p.until) : this.head;
    const seqs = new Set<number>();
    const opOf = new Map<number, Op>();
    for (let s = Math.max(lo, this.horizon) + 1; s <= hi; s++) {
      const op = this.ops[s - 1];
      if (who.has(op.actor) && !op.flags.includes('denied')) {
        seqs.add(s);
        opOf.set(s, op);
      }
    }
    const none: UndoResult = { seq: null, undone_ops: 0, skipped_ops: 0, changes: [], conflicts: [] };
    if (seqs.size === 0) return none;

    const H = this.head;
    const S = H + 1;
    const now = Math.max(this.now, this.lastOpTime());
    const by = this.defaultActor();
    const conflicts: { path: string; reason: string }[] = [];
    const conflicted = new Set<number>();
    const conflict = (ino: number, reason: string) => {
      if (conflicted.has(ino)) return;
      conflicted.add(ino);
      conflicts.push({ path: this.pathOf(ino, H) ?? this.lastPathOf(ino), reason });
    };

    // 这个 Actor 动过哪些 inode（第一次动它是在哪个 seq）
    const firstTouch = new Map<number, Seq>();
    for (const node of this.inodes.values()) {
      for (const v of node.versions) if (seqs.has(v.seq)) {
        firstTouch.set(node.ino, v.seq);
        break;
      }
    }
    const preOf = (ino: number): Version | undefined => {
      const first = firstTouch.get(ino);
      if (first == null) return this.verAt(ino, H);
      const vs = this.inodes.get(ino)!.versions;
      let pre: Version | undefined;
      for (const v of vs) {
        if (v.seq >= first) break;
        pre = v;
      }
      return pre;
    };
    // 它动过之后，别的 Actor（或一次 restore / undo）又改了同一个对象：只退到“别人最后留下的状态”为止（SPEC 4.6，M2.3）。
    //   · 现在的内容是它写的（末尾有它的一串连续改动）→ 退到这一串开始之前、别人留下的那个版本（partial）；
    //   · 现在的内容是别人写的 → 不动；
    //   · 无论哪种，它更早的改动如果还压在别人的版本下面，撤销不了：报告在 conflicts 里，计入 skipped_ops。
    const partial = new Map<number, Version>();
    const skippedSeqs = new Set<number>();
    for (const [ino, first] of firstTouch) {
      const vs = this.inodes.get(ino)!.versions.filter((v) => v.seq <= H);
      const cover = vs.find((v) => v.seq > first && !seqs.has(v.seq));
      if (!cover) continue;
      let k = vs.length;
      while (k > 0 && seqs.has(vs[k - 1].seq)) k--;
      const kept = vs[k - 1]; // 别人最后留下的版本
      const buried = vs.slice(0, k).filter((v) => seqs.has(v.seq));
      const pre = preOf(ino);
      // 别人后来把它改回了原样：没有留下痕迹，不算冲突
      const erased = pre ? pre.exists === kept.exists && (!kept.exists || this.sameContent(pre, kept)) : !kept.exists;
      if (k < vs.length) partial.set(ino, kept);
      else conflicted.add(ino); // 末尾不是它写的：这个对象的内容不动
      if (erased) continue;
      for (const v of buried) skippedSeqs.add(v.seq);
      const who = this.actors.get(cover.actor);
      const rewound = cover.kind === 'restore' || cover.kind === 'undo';
      const by = rewound ? '一次 restore / undo' : `${who?.comm ?? '其它进程'}[${who?.pid ?? '?'}] 的修改`;
      conflicts.push({
        path: this.pathOf(ino, H) ?? this.lastPathOf(ino),
        reason: `更早的修改（@${buried[0].seq}）已被 ${by}（@${cover.seq}）盖在下面，未撤销${k < vs.length ? `；只撤销了 @${kept.seq} 之后的部分` : ''}`,
      });
    }

    const born: { parent: number; d: Dirent }[] = [];
    const died: { parent: number; d: Dirent }[] = [];
    for (const [parent, list] of this.dirents) {
      for (const d of list) {
        if (seqs.has(d.born)) born.push({ parent, d });
        if (seqs.has(d.died)) died.push({ parent, d });
      }
    }
    // 它创建的 inode 如果被别人改名 / 移动过（现在挂在一个不是它建的目录项上）也算冲突
    for (const [ino] of firstTouch) {
      if (conflicted.has(ino) || preOf(ino)?.exists) continue;
      const live = this.liveDirentOf(ino, H);
      if (live && !seqs.has(live.d.born)) conflict(ino, '已被其它进程移动或改名');
    }

    let mods = 0;
    const depth = (ino: number, at: Seq) => (this.pathOf(ino, at) ?? '').split('/').length;
    // ① 它建立的目录项（新文件、改名后的新名字）：由深到浅结束掉
    born
      .filter((b) => b.d.died === LIVE)
      .sort((a, b) => depth(b.d.ino, H) - depth(a.d.ino, H))
      .forEach(({ d }) => {
        if (conflicted.has(d.ino)) return;
        if (this.inodes.get(d.ino)!.kind === 'dir' && this.children(d.ino, S).length > 0) {
          conflict(d.ino, '目录里还有其它进程创建或修改的内容');
          return;
        }
        d.died = S;
        mods++;
      });
    // ② 它结束的目录项（删除、改名前的旧名字）：由浅到深恢复
    died
      .filter((x) => !seqs.has(x.d.born))
      .sort((a, b) => depth(a.d.ino, a.d.died - 1) - depth(b.d.ino, b.d.died - 1))
      .forEach(({ parent, d }) => {
        if (conflicted.has(d.ino)) return;
        if (this.liveDirentOf(d.ino, S)) return; // 已经在别处有名字（被别人恢复过）
        const parentAlive = parent === ROOT || this.liveDirentOf(parent, S) != null;
        if (!parentAlive) return conflict(d.ino, '所在目录已不存在');
        if (this.lookup(parent, d.name, S)) return conflict(d.ino, '原路径已被其它文件占用');
        this.link(parent, d.name, d.ino, S);
        mods++;
      });
    // ③ 内容与存在性：回到它第一次动手之前的版本
    const involved = new Set<number>([...firstTouch.keys(), ...born.map((b) => b.d.ino), ...died.map((x) => x.d.ino)]);
    for (const ino of involved) {
      if (conflicted.has(ino)) continue;
      const cur = this.verAt(ino, H)!;
      const live = ino === ROOT || this.liveDirentOf(ino, S) != null;
      if (!live) {
        if (cur.exists) {
          this.addVersion(ino, { ...cur, seq: S, time_ms: now, actor: by, kind: 'undo', exists: false, size: 0, data: null, ctime_ms: now, new_bytes: 0, entropy: undefined });
          mods++;
        }
        continue;
      }
      const pre = partial.get(ino) ?? preOf(ino);
      const base = pre && pre.exists ? pre : cur;
      if (!cur.exists || !this.sameContent(base, cur)) {
        this.addVersion(ino, { ...base, seq: S, time_ms: now, actor: by, kind: 'undo', exists: true, ctime_ms: now, new_bytes: 0, entropy: undefined });
        mods++;
      }
    }
    if (mods === 0) return { ...none, conflicts, skipped_ops: conflicts.length ? Math.max(1, skippedSeqs.size) : 0 };

    const target = this.actors.get(p.actor)!;
    // 没能完全撤销的操作：压在别人版本下面的那些，以及名字层面起了冲突的对象上的全部操作
    for (const s of seqs) if (conflicted.has(opOf.get(s)!.ino) && conflicts.some((c) => c.path === (this.pathOf(opOf.get(s)!.ino, H) ?? this.lastPathOf(opOf.get(s)!.ino)))) skippedSeqs.add(s);
    const skipped = conflicts.length ? Math.max(1, skippedSeqs.size) : 0;
    const undone = seqs.size - skipped;
    const op = this.begin(by, 'undo', `actor:${target.comm}[${target.pid}]`, {
      path2: `${undone} ops in (@${lo}, @${hi}]`,
      flags: ['by-restore'],
    });
    const changes = this.diffSeqs(H, S, '/');
    op.bytes = changes.reduce((n, c) => n + (c.change === 'deleted' ? 0 : c.size_to), 0);
    if (p.dry_run || changes.length === 0) {
      this.rollbackTxn(S);
      return { seq: null, undone_ops: p.dry_run ? undone : 0, skipped_ops: skipped, changes, conflicts };
    }
    return { seq: S, undone_ops: undone, skipped_ops: skipped, changes, conflicts };
  }

  private gc(p: Params<'gc'>): Result<'gc'> {
    let horizon = this.horizon;
    if (p.keep_seq != null) horizon = Math.max(horizon, Math.min(this.head, this.head - p.keep_seq));
    if (p.keep_ms != null) horizon = Math.max(horizon, this.seqAtTime(this.now - p.keep_ms));
    if (p.keep_seq == null && p.keep_ms == null) horizon = this.head;
    let prunedVersions = 0;
    const keep = new Map<number, Version[]>();
    for (const node of this.inodes.values()) {
      const base = this.verAt(node.ino, horizon);
      const kept = node.versions.filter((v) => v.seq > horizon || v === base);
      prunedVersions += node.versions.length - kept.length;
      keep.set(node.ino, kept);
    }
    const prunedOps = Math.max(0, horizon - this.horizon);
    // 重新统计仍被引用的块
    const live = new Map<string, { len: number; stored: number }>();
    for (const vs of keep.values()) for (const v of vs) if (v.exists && v.data) for (const c of this.chunksOf(v.data)) live.set(c.hash, { len: c.len, stored: c.stored });
    let stored = 0;
    let unique = 0;
    for (const c of live.values()) {
      stored += c.stored;
      unique += c.len;
    }
    const freed = Math.max(0, this.storedBytes - stored);
    const result = {
      pruned_versions: prunedVersions, pruned_ops: prunedOps, freed_bytes: freed,
      segments_rewritten: freed > 0 ? 1 : 0, horizon_seq: horizon,
      pruned_inodes: 0, dry_run: !!p.dry_run,
    };
    if (p.dry_run || (prunedVersions === 0 && prunedOps === 0)) return result;
    this.begin(this.defaultActor(), 'gc', '/', { path2: `horizon @${horizon}`, bytes: freed });
    let logical = 0;
    for (const [ino, vs] of keep) {
      this.inodes.get(ino)!.versions = vs;
      for (const v of vs) if (v.exists && v.data) logical += v.size;
    }
    for (const [parent, list] of this.dirents) this.dirents.set(parent, list.filter((d) => d.died > horizon));
    this.store = live;
    this.storedBytes = stored;
    this.uniqueBytes = unique;
    this.logicalHistory = logical;
    this.horizon = horizon;
    return result;
  }

  // ======================================================================== Guardian
  private windowOf(root: number): GuardEvent[] {
    const list = this.guardEvents.get(root);
    if (!list) return [];
    const cutoff = this.now - this.guardCfg.window_ms;
    const kept = list.filter((e) => e.t > cutoff);
    if (kept.length !== list.length) this.guardEvents.set(root, kept);
    return kept;
  }

  private scoreEvents(events: GuardEvent[]): { score: number; files: number; rate: number } {
    const files = new Set(events.filter((e) => e.kind === 'enc').map((e) => e.ino));
    const recent = new Set(events.filter((e) => e.kind === 'enc' && e.t > this.now - 2000).map((e) => e.ino)).size;
    const rate = 1 + Math.min(1, Math.max(0, recent - 1) / 4);
    const sum = events.reduce((n, e) => n + e.w, 0);
    return { score: sum * rate, files: files.size, rate };
  }

  private scoreOf(id: number): number {
    const root = this.blameRoot(id);
    const events = this.windowOf(root);
    const mine = id === root ? events : events.filter((e) => e.actor === id);
    let s = this.scoreEvents(mine).score;
    if (id === root) {
      const active = this.alerts.find((a) => a.actor === root && a.state === 'active');
      if (active) s = Math.max(s, active.score);
    }
    return s;
  }

  private pushGuard(root: number, e: GuardEvent) {
    const list = this.guardEvents.get(root) ?? [];
    list.push(e);
    this.guardEvents.set(root, list);
  }

  private guardOnWrite(op: Op, actor: number, ino: number, prev: Uint8Array, next: Uint8Array, shared: number) {
    if (this.guardMode === 'off' || actor === 0) return;
    const cfg = this.guardCfg;
    const hNew = this.contentEntropy(next);
    const hOld = this.contentEntropy(prev);
    // 很小的文件即使全是随机字节，实测熵也到不了 8：按样本量放宽门槛
    const high = Math.min(cfg.entropy_high, 0.93 * Math.log2(Math.max(2, next.length)));
    if (hNew < high || shared > 0.25 || hNew - hOld < 0.5) return;
    const root = this.blameRoot(actor);
    op.flags = [...op.flags, 'suspicious'];
    this.pushGuard(root, { t: op.time_ms, seq: op.seq, actor, ino, path: op.path, kind: 'enc', w: 1 - shared, entropy: hNew, shared });
    this.evaluate(root, op);
  }

  private guardOnRename(op: Op, actor: number, ino: number) {
    if (this.guardMode === 'off' || actor === 0) return;
    const root = this.blameRoot(actor);
    const hit = this.windowOf(root).some((e) => e.kind === 'enc' && e.ino === ino);
    if (!hit) return;
    op.flags = [...op.flags, 'suspicious'];
    this.pushGuard(root, { t: op.time_ms, seq: op.seq, actor, ino, path: op.path2 ?? op.path, kind: 'rename', w: 0.25 });
    this.evaluate(root, op);
  }

  private guardOnDelete(op: Op, actor: number) {
    if (this.guardMode === 'off' || actor === 0) return;
    const root = this.blameRoot(actor);
    this.pushGuard(root, { t: op.time_ms, seq: op.seq, actor, ino: op.ino, path: op.path, kind: 'delete', w: 0.02 });
    this.evaluate(root, op);
  }

  private evaluate(root: number, op: Op) {
    const cfg = this.guardCfg;
    const events = this.windowOf(root);
    const { score, files, rate } = this.scoreEvents(events);
    const deletes = events.filter((e) => e.kind === 'delete').length;
    const ransomware = score >= cfg.threshold && files >= cfg.min_files;
    const massDelete = deletes >= cfg.mass_delete;
    let alert = this.alerts.find((a) => a.actor === root && a.state === 'active');
    if (!alert && !ransomware && !massDelete) return;
    const enc = events.filter((e) => e.kind === 'enc');
    const renames = events.filter((e) => e.kind === 'rename');
    const reasons: string[] = [];
    if (enc.length) {
      const avgH = enc.reduce((n, e) => n + (e.entropy ?? 0), 0) / enc.length;
      const avgS = enc.reduce((n, e) => n + (e.shared ?? 0), 0) / enc.length;
      reasons.push(`${files} 个文件被高熵内容整体覆写（平均熵 ${avgH.toFixed(1)} bit/byte，与旧版本的共享率 ${(avgS * 100).toFixed(0)}%）`);
    }
    if (renames.length) {
      const ext = /\.([A-Za-z0-9_-]{1,12})$/.exec(renames[renames.length - 1].path)?.[1];
      reasons.push(`${renames.length} 个文件在被覆写后立刻改名${ext ? `（新扩展名 .${ext}）` : ''}`);
    }
    if (rate > 1) reasons.push(`速率异常：最近 2 秒内改写了 ${new Set(enc.filter((e) => e.t > this.now - 2000).map((e) => e.ino)).size} 个文件`);
    if (massDelete) reasons.push(`${deletes} 个文件在 ${(cfg.window_ms / 1000).toFixed(0)} 秒内被删除`);
    const samples = [...new Set(events.filter((e) => e.kind !== 'delete' || massDelete).map((e) => e.path))].slice(0, 8);
    if (!alert) {
      alert = {
        id: this.nextAlert++, time_ms: op.time_ms, kind: ransomware ? 'ransomware' : 'mass_delete', actor: root,
        score: round2(score), files: ransomware ? files : deletes,
        first_seq: events[0].seq, last_seq: op.seq, sample_paths: samples, reasons, state: 'active',
      };
      this.alerts.push(alert);
      // 触发时把窗口内参与判定的操作都标成可疑
      const flagged = new Set(events.filter((e) => e.kind !== 'delete' || massDelete).map((e) => e.seq));
      for (const s of flagged) {
        const o = this.ops[s - 1];
        if (o && !o.flags.includes('suspicious')) o.flags = [...o.flags, 'suspicious'];
      }
      if (this.guardMode === 'freeze' || this.guardMode === 'rollback') {
        for (const id of this.subtree(root)) this.actors.get(id)!.frozen = true;
      }
      if (this.guardMode === 'rollback') {
        this.undo({ actor: root, tree: true });
        alert.state = 'rolled_back';
      }
    } else {
      alert.score = round2(Math.max(alert.score, score));
      alert.files = Math.max(alert.files, ransomware || alert.kind === 'ransomware' ? files : deletes);
      alert.last_seq = op.seq;
      alert.sample_paths = samples;
      alert.reasons = reasons;
    }
  }

  /** alert 模式下（未冻结）进程停手一段时间后，告警自动结束。 */
  private decayAlerts() {
    for (const a of this.alerts) {
      if (a.state !== 'active') continue;
      const actor = this.actors.get(a.actor);
      if (actor && !actor.frozen && this.windowOf(a.actor).length === 0 && this.now - a.time_ms > this.guardCfg.window_ms * 3) a.state = 'released';
    }
  }
}

function summarize(changes: Change[]): DiffSummary {
  const s: DiffSummary = { added: 0, deleted: 0, modified: 0, renamed: 0, bytes_delta: 0 };
  for (const c of changes) {
    if (c.change === 'added') s.added++;
    else if (c.change === 'deleted') s.deleted++;
    else if (c.change === 'renamed') s.renamed++;
    else s.modified++;
    s.bytes_delta += c.size_to - c.size_from;
  }
  return s;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Session —— 页面与内核之间的唯一状态中枢。
 *
 * 所有面板、终端、场景脚本都只通过 `session.call()` 访问文件系统，再从这里的 signal 读状态；
 * 换驱动（mock / wasm / live）不需要改任何业务代码。
 *
 * 时间：`head` 是内核的最新 seq；`view` 是时间轴游标（null = 跟随现在）。
 * 模拟驱动没有系统时钟，由这里通过 `sim.clock` 推进：平时跟墙上时间走（wall），
 * 场景播放时改为按脚本推进（scripted），这样暂停 / 单步不会打乱“10 秒前”这类相对时间。
 */
import { batch, computed, signal } from '@preact/signals';
import type {
  Actor, Alert, Driver, DriverKind, GuardConfig, GuardMode, Info, Method, Op, Params, RestoreResult, Result, Seq, Stats, UndoResult, When,
} from '../api/types';
import { MUTATING, RewindError } from '../api/types';

const MAX_OPS = 6000;
/** 首次载入多少条历史（实时模式下挂载点的历史可能很长，只取最近的） */
const LOAD_OPS = 4000;
/** 实时模式：多久问一次守护进程有没有新操作 */
const POLL_MS = 500;
/** 实时模式：时延计数、容量统计多久刷新一次（只读请求不产生操作，所以不能只在有新操作时才刷新） */
const STATS_MS = 1000;
/** 实时模式：完整的进程表、Guardian 配置、守护进程信息最多隔多久重取一次 */
const SLOW_MS = 4000;

/** 本页面发起过的倒带操作：时间轴据此画出“跳回哪里”的弧线。 */
export interface RewindMark {
  seq: Seq;
  kind: 'restore' | 'undo';
  /** restore：回到的时刻 */
  at_seq?: Seq;
  /** undo：被撤销的 Actor */
  actor?: number;
  /** undo：被撤销的最早一个操作 */
  from_seq?: Seq;
  path?: string;
  changes: number;
}

export class Session {
  readonly driver: Driver;
  readonly kind: DriverKind;
  /** 是否可以用 fs.* / sim.*（mock、wasm 为 true；live 为 false） */
  readonly sim: boolean;
  readonly wanted: DriverKind;
  readonly fallback: string | null;
  /** 同源有守护进程但没连上（没带令牌 / 令牌不对）：此时运行的是演示内核，界面要醒目提示 */
  readonly daemon: 'no-token' | 'bad-token' | undefined;

  readonly status = signal<'loading' | 'ready' | 'error'>('loading');
  readonly error = signal<string | null>(null);
  readonly info = signal<Info | null>(null);
  readonly head = signal<Seq>(0);
  readonly view = signal<Seq | null>(null);
  readonly ops = signal<Op[]>([]);
  readonly actors = signal<Record<number, Actor>>({});
  readonly alerts = signal<Alert[]>([]);
  readonly frozen = signal<number[]>([]);
  readonly stats = signal<Stats | null>(null);
  readonly guard = signal<{ mode: GuardMode; config: GuardConfig } | null>(null);
  readonly marks = signal<RewindMark[]>([]);
  /** 文件系统内容可能发生变化时 +1（面板据此重新取数） */
  readonly rev = signal(0);
  /** 内核时钟（毫秒）。相对时间（“37 秒前”）一律以它为准 */
  readonly now = signal(Date.now());
  /** 终端所在 shell 的 Actor id（模拟驱动） */
  readonly shellActor = signal(0);
  /** 文件查看器当前打开的文件。用 inode 认文件（改名之后仍是同一个），path 是选中那一刻的路径 */
  readonly selected = signal<{ path: string; ino: number } | null>(null);
  /** 最近一次倒带的结果（界面与场景解说引用其中的数量） */
  readonly lastRestore = signal<RestoreResult | null>(null);
  readonly lastUndo = signal<UndoResult | null>(null);
  /** 每次 reset 后 +1：终端、场景等据此回到初始状态 */
  readonly epoch = signal(0);
  /** 实时模式：从什么时候起连不上守护进程（毫秒时间戳；null = 连接正常） */
  readonly lostSince = signal<number | null>(null);
  /** 实时模式：最近一次成功拿到数据的时刻（本机时钟） */
  readonly syncedAt = signal(0);
  /** 实时模式：拿到 info 的时刻（本机时钟），用来把 uptime_s 续算到现在 */
  infoAt = 0;

  /** 当前所看的时刻 */
  readonly at = computed(() => this.view.value ?? this.head.value);
  /** 游标是否停在过去 */
  readonly isPast = computed(() => this.view.value != null && this.view.value < this.head.value);

  private lastSeq = 0;
  private marksScanned = false;
  private clockMode: 'wall' | 'scripted' = 'wall';
  private simNow = 0;
  private liveOffset = 0;
  private syncing: Promise<void> | null = null;
  private syncQueued = false;
  private syncTimer: ReturnType<typeof setTimeout> | null = null;
  private statsAt = 0;
  private statsTimer: ReturnType<typeof setTimeout> | null = null;
  private slowAt = 0;
  private dirtySinceSlow = false;
  private guardSig = '';
  private timers: ReturnType<typeof setInterval>[] = [];

  constructor(choice: { driver: Driver; wanted: DriverKind; fallback: string | null; daemon?: 'no-token' | 'bad-token' }) {
    this.driver = choice.driver;
    this.kind = choice.driver.kind;
    this.sim = choice.driver.canSimulate;
    this.wanted = choice.wanted;
    this.fallback = choice.fallback;
    this.daemon = choice.daemon;
  }

  // ---------------------------------------------------------------- 生命周期
  async init(): Promise<void> {
    try {
      if (this.sim) await this.bootSim();
      await this.loadAll();
      this.status.value = 'ready';
    } catch (e) {
      this.error.value = describe(e);
      this.status.value = 'error';
      return;
    }
    if (typeof window === 'undefined') return;
    this.timers.push(
      setInterval(() => {
        if (this.clockMode === 'wall') this.now.value = this.sim ? Math.max(this.simNow, Date.now()) : Date.now() + this.liveOffset;
      }, 1000),
    );
    if (!this.sim) {
      this.timers.push(
        setInterval(() => {
          if (document.hidden) return;
          void this.sync();
          if (Date.now() - this.statsAt >= STATS_MS && this.lostSince.value == null) void this.refreshStats();
        }, POLL_MS),
      );
    }
  }

  dispose() {
    this.timers.forEach(clearInterval);
    this.timers = [];
  }

  /** 把模拟文件系统重置回初始工程（仅模拟驱动）。 */
  async reset(): Promise<void> {
    if (!this.sim) return;
    this.clockMode = 'wall';
    await this.bootSim();
    batch(() => {
      this.view.value = null;
      this.marks.value = [];
      this.marksScanned = false;
      this.selected.value = null;
      this.lastRestore.value = null;
      this.lastUndo.value = null;
    });
    await this.loadAll();
    this.epoch.value++;
  }

  private async bootSim() {
    this.simNow = Date.now();
    await this.driver.call('sim.clock', { now_ms: this.simNow });
    const reset = await this.driver.call('sim.reset', { seed: 'project' });
    const { actors } = await this.driver.call('actors', {});
    let shell = actors.find((a) => a.id === reset.actor && a.id !== 0) ?? actors.find((a) => a.pid === 1000) ?? actors.find((a) => a.parent == null && a.id !== 0);
    if (!shell) {
      const r = await this.driver.call('sim.actor', { comm: 'bash', cmdline: '-bash', pid: 1000, label: 'alice' });
      shell = { id: r.id } as Actor;
    }
    this.shellActor.value = shell.id;
  }

  private async loadAll() {
    const info = await this.driver.call('info', {});
    const log = await this.driver.call('log', { limit: LOAD_OPS });
    const ops = log.ops.slice().reverse();
    this.lastSeq = Math.max(info.head_seq, ops.length ? ops[ops.length - 1].seq : 0);
    this.liveOffset = this.sim ? 0 : info.now_ms - Date.now();
    this.infoAt = Date.now();
    batch(() => {
      this.info.value = info;
      this.ops.value = ops;
      this.head.value = this.lastSeq;
      this.now.value = this.sim ? Math.max(info.now_ms, this.simNow) : info.now_ms;
      this.rev.value++;
    });
    await Promise.all([this.sync(), this.refreshGuard(), this.refreshStats()]);
  }

  // ---------------------------------------------------------------- 调用
  /** 访问内核的唯一入口。变更类方法成功后会自动安排一次状态同步。 */
  async call<M extends Method>(method: M, params: Params<M>): Promise<Result<M>> {
    if (this.sim && this.clockMode === 'wall') await this.syncWallClock();
    try {
      const result = await this.driver.call(method, params);
      if (MUTATING.has(method) && !(params as { dry_run?: boolean }).dry_run) {
        this.scheduleSync();
        if (method.startsWith('guardian.')) void this.refreshGuard();
      }
      return result;
    } catch (e) {
      // 被 Guardian 拒绝的写入也可能留下记录（denied）
      if (e instanceof RewindError && e.code === 'EROFS') this.scheduleSync();
      throw e;
    }
  }

  private async syncWallClock() {
    const t = Date.now();
    if (t - this.simNow < 30) return;
    this.simNow = t;
    const r = await this.driver.call('sim.clock', { now_ms: t });
    this.simNow = Math.max(this.simNow, r.now_ms);
    this.now.value = this.simNow;
  }

  /** 场景播放时切到 'scripted'：时间只在 advance() 时前进。 */
  setClockMode(mode: 'wall' | 'scripted') {
    this.clockMode = mode;
  }
  get scripted(): boolean {
    return this.clockMode === 'scripted';
  }

  async advance(ms: number): Promise<void> {
    if (!this.sim) return;
    const r = await this.driver.call('sim.clock', { advance_ms: ms });
    this.simNow = r.now_ms;
    this.now.value = r.now_ms;
  }

  // ---------------------------------------------------------------- 同步
  private scheduleSync() {
    if (this.syncQueued) return;
    this.syncQueued = true;
    this.syncTimer = setTimeout(() => {
      this.syncQueued = false;
      void this.sync();
    }, 16);
  }

  /** 立即同步一次（场景脚本在需要界面“跟上”时调用）。 */
  async flush(): Promise<void> {
    if (this.syncTimer) clearTimeout(this.syncTimer);
    this.syncQueued = false;
    await this.sync();
  }

  sync(): Promise<void> {
    if (this.syncing) {
      // 已有一轮在跑：排队再跑一轮，保证不会漏掉这期间的变更
      return this.syncing.then(() => this.sync());
    }
    this.syncing = this.doSync().finally(() => {
      this.syncing = null;
    });
    return this.syncing;
  }

  private async doSync() {
    try {
      let fresh: Op[] = [];
      let ev = await this.driver.call('events', { since_seq: this.lastSeq, limit: 1000 });
      if (ev.head_seq < this.lastSeq) {
        // 内核被重置过（head 回退）：整体重载
        this.lastSeq = 0;
        this.ops.value = [];
        ev = await this.driver.call('events', { since_seq: 0, limit: 1000 });
      }
      for (let guard = 0; guard < 50; guard++) {
        fresh = fresh.concat(ev.ops);
        const last = ev.ops.length ? ev.ops[ev.ops.length - 1].seq : ev.head_seq;
        this.lastSeq = Math.max(this.lastSeq, last);
        if (ev.ops.length < 1000 || this.lastSeq >= ev.head_seq) break;
        ev = await this.driver.call('events', { since_seq: this.lastSeq, limit: 1000 });
      }
      this.lastSeq = Math.max(this.lastSeq, ev.head_seq);
      const map = await this.actorTable(ev, fresh.length > 0);
      // 冻结作用于整棵进程树：内核的 frozen 列表可能只列出树根，这里把后代也标上，界面统一读 actor.frozen
      const frozenRoots = new Set<number>(ev.frozen);
      for (const a of Object.values(map)) if (a.frozen) frozenRoots.add(a.id);
      if (frozenRoots.size) {
        for (const a of Object.values(map)) {
          for (let cur: Actor | undefined = a, guard = 0; cur && guard < 32; guard++) {
            if (frozenRoots.has(cur.id)) {
              a.frozen = true;
              break;
            }
            cur = cur.parent != null ? map[cur.parent] : undefined;
          }
        }
      }
      batch(() => {
        if (fresh.length) {
          const merged = this.ops.value.concat(fresh);
          this.ops.value = merged.length > MAX_OPS ? merged.slice(merged.length - MAX_OPS) : merged;
          this.rev.value++;
        }
        this.head.value = ev.head_seq;
        this.actors.value = map;
        this.alerts.value = ev.alerts;
        this.frozen.value = ev.frozen;
        if (this.error.value) this.error.value = null;
        if (this.lostSince.value != null) this.lostSince.value = null;
        if (!this.sim) this.syncedAt.value = Date.now();
      });
      // 首次同步时把已有历史里的倒带也认出来；之后只看新到的操作
      this.adoptMarks(this.marksScanned ? fresh : this.ops.value);
      this.marksScanned = true;
      if (fresh.length) this.queueStats();
    } catch (e) {
      batch(() => {
        this.error.value = describe(e);
        if (!this.sim && this.lostSince.value == null) this.lostSince.value = Date.now();
      });
    }
  }

  /**
   * 这一轮同步之后的进程表。
   * 模拟驱动：每次都整张重取（就在本页内存里，没有成本）。
   * 实时模式：真实挂载点上每条命令都是一个新进程，进程表可能有成千上万项，不能每半秒整张拉一遍 ——
   * 平时只把 events 捎回来的那几项并进去；完整重取留给这些时候：第一次、告警或冻结状态变了、
   * 出现了不认识的父进程、或者隔了 SLOW_MS 并且这期间确有变化（有新操作，或有评分需要随时间衰减）。
   */
  private async actorTable(ev: Result<'events'>, changed: boolean): Promise<Record<number, Actor>> {
    const full = async () => {
      const { actors } = await this.driver.call('actors', {});
      const map: Record<number, Actor> = {};
      for (const a of actors) map[a.id] = a;
      for (const [id, a] of Object.entries(ev.actors)) map[+id] ??= a;
      return map;
    };
    if (this.sim) return full();

    if (changed) this.dirtySinceSlow = true;
    const sig = `${ev.frozen.join(',')}|${ev.alerts.map((a) => `${a.id}:${a.state}`).join(',')}`;
    const guardChanged = sig !== this.guardSig;
    this.guardSig = sig;
    const prev = this.actors.value;
    const merged: Record<number, Actor> = { ...prev };
    for (const [id, a] of Object.entries(ev.actors)) merged[+id] = a;
    const orphan = Object.values(ev.actors).some((a) => (a.parent != null && !merged[a.parent]) || (a.root != null && !merged[a.root]));
    const scored = Object.values(merged).some((a) => a.score > 0.05);
    const due = Date.now() - this.slowAt >= SLOW_MS && (this.dirtySinceSlow || scored);
    if (this.slowAt !== 0 && !guardChanged && !orphan && !due) return merged;

    this.slowAt = Date.now();
    this.dirtySinceSlow = false;
    // 顺带把守护进程信息（运行时长、回收边界）与 Guardian 配置也更新了：它们可能被命令行改掉
    void this.driver.call('info', {}).then((info) => {
      this.infoAt = Date.now();
      this.liveOffset = info.now_ms - Date.now();
      this.info.value = info;
    }, () => {});
    void this.refreshGuard();
    return full();
  }

  private queueStats() {
    const wait = 140 - (Date.now() - this.statsAt);
    if (wait <= 0) void this.refreshStats();
    else if (!this.statsTimer) {
      this.statsTimer = setTimeout(() => {
        this.statsTimer = null;
        void this.refreshStats();
      }, wait);
    }
  }

  private async refreshStats() {
    this.statsAt = Date.now();
    try {
      this.stats.value = await this.driver.call('stats', {});
    } catch {
      /* 下次同步再试 */
    }
  }

  async refreshGuard() {
    try {
      const g = await this.driver.call('guardian.status', {});
      this.guard.value = { mode: g.mode, config: g.config };
    } catch {
      /* 忽略 */
    }
  }

  // ---------------------------------------------------------------- 时间轴
  /** 把游标放到某个 seq；传 null 或 ≥ head 表示回到现在。 */
  setView(seq: Seq | null) {
    const head = this.head.value;
    this.view.value = seq == null || seq >= head ? null : Math.max(0, Math.round(seq));
  }

  opAt(seq: Seq): Op | undefined {
    const ops = this.ops.value;
    if (!ops.length) return undefined;
    // ops 按 seq 升序且通常连续：先猜下标，猜不中再二分
    const guess = seq - ops[0].seq;
    if (guess >= 0 && guess < ops.length && ops[guess].seq === seq) return ops[guess];
    let lo = 0;
    let hi = ops.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (ops[mid].seq === seq) return ops[mid];
      if (ops[mid].seq < seq) lo = mid + 1;
      else hi = mid - 1;
    }
    return undefined;
  }

  /** seq 对应的墙上时间（seq 0 或已不在缓存里时取最早一条）。 */
  timeOf(seq: Seq): number {
    const ops = this.ops.value;
    if (!ops.length) return this.now.value;
    if (seq < ops[0].seq) return ops[0].time_ms;
    return (this.opAt(seq) ?? ops[ops.length - 1]).time_ms;
  }

  // ---------------------------------------------------------------- 倒带（面板、终端、场景共用）
  private mark(m: RewindMark) {
    this.marks.value = [...this.marks.value.filter((x) => x.seq !== m.seq), m].sort((a, b) => a.seq - b.seq);
  }

  /**
   * 不是本页发起的倒带（真实的 `rewind restore` 命令、另一个页面、刷新之前）：操作记录里只有文字，
   * 这里尽量从中还原出“跳回了哪里”，好让时间轴照样画出那条弧线。
   * restore 的 path2 是 "@<seq>"；undo 的 path 是 "actor:<comm>[<pid>]"。
   */
  private adoptMarks(ops: Op[]) {
    const known = new Set(this.marks.value.map((m) => m.seq));
    const add: RewindMark[] = [];
    for (const op of ops) {
      if ((op.kind !== 'restore' && op.kind !== 'undo') || known.has(op.seq)) continue;
      if (op.kind === 'restore') {
        const m = /^@(\d+)$/.exec(op.path2 ?? '');
        if (m) add.push({ seq: op.seq, kind: 'restore', at_seq: +m[1], path: op.path, changes: 0 });
      } else {
        const m = /\[(\d+)\]$/.exec(op.path);
        const actor = m ? this.actorByPid(+m[1]) : undefined;
        const from = actor ? this.firstOpOf(actor.id) : undefined;
        if (from != null) add.push({ seq: op.seq, kind: 'undo', actor: actor!.id, from_seq: from, changes: 0 });
      }
    }
    if (add.length) this.marks.value = [...this.marks.value, ...add].sort((a, b) => a.seq - b.seq);
  }

  async restore(path: string, at: When, opts: { dry_run?: boolean } = {}): Promise<RestoreResult> {
    const r = await this.call('restore', { path, at, dry_run: opts.dry_run });
    if (!opts.dry_run) this.lastRestore.value = r;
    if (r.seq != null) {
      this.mark({ seq: r.seq, kind: 'restore', at_seq: r.at_seq, path, changes: r.changes.length });
      this.view.value = null;
      await this.flush();
    }
    return r;
  }

  async undo(actor: number, opts: { since?: When; dry_run?: boolean } = {}): Promise<UndoResult> {
    const r = await this.call('undo', { actor, tree: true, since: opts.since, dry_run: opts.dry_run });
    if (!opts.dry_run) this.lastUndo.value = r;
    if (r.seq != null) {
      this.mark({ seq: r.seq, kind: 'undo', actor, from_seq: this.firstOpOf(actor), changes: r.changes.length });
      this.view.value = null;
      await this.flush();
    }
    return r;
  }

  async rollback(alertId: number): Promise<UndoResult> {
    const alert = this.alerts.value.find((a) => a.id === alertId);
    const r = await this.call('guardian.rollback', { alert: alertId });
    this.lastUndo.value = r;
    if (r.seq != null) {
      this.mark({ seq: r.seq, kind: 'undo', actor: alert?.actor, from_seq: alert?.first_seq, changes: r.changes.length });
      this.view.value = null;
    }
    await this.flush();
    return r;
  }

  private firstOpOf(actor: number): Seq | undefined {
    const ids = new Set(this.subtree(actor));
    return this.ops.value.find((o) => ids.has(o.actor))?.seq;
  }

  // ---------------------------------------------------------------- 进程
  /** 注册一个模拟进程（默认是终端 shell 的子进程）。 */
  async spawn(comm: string, cmdline?: string, opts: { parent?: number; label?: string; pid?: number } = {}): Promise<number> {
    const r = await this.call('sim.actor', {
      comm,
      cmdline: cmdline ?? comm,
      parent: opts.parent ?? this.shellActor.value,
      label: opts.label,
      pid: opts.pid,
    });
    return r.id;
  }

  /** actor 及其全部后代的 id。 */
  subtree(id: number): number[] {
    const all = Object.values(this.actors.value);
    const out = [id];
    for (let i = 0; i < out.length; i++) for (const a of all) if (a.parent === out[i]) out.push(a.id);
    return out;
  }

  /** 按路径选中一个文件（在当前所看的时刻解析它的 inode）；不存在则不变。 */
  async select(path: string): Promise<boolean> {
    try {
      const at = this.view.value;
      let r = await this.driver.call('stat', { path, at: at ?? undefined });
      if (!r.exists && at != null) r = await this.driver.call('stat', { path });
      if (!r.exists || !r.attr || r.attr.kind === 'dir') return false;
      this.selected.value = { path: r.path, ino: r.attr.ino };
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 没有选中文件时挑一个有内容可看的：优先给定的路径，否则是最近被写过、现在还在的那个文件
   * （真实挂载点里没有固定的示例工程）。
   */
  async selectDefault(preferred?: string): Promise<void> {
    if (this.selected.value) return;
    if (preferred && (await this.select(preferred))) return;
    const ops = this.ops.value;
    const tried = new Set<string>();
    for (let i = ops.length - 1; i >= 0 && tried.size < 12; i--) {
      const op = ops[i];
      if (op.kind !== 'write' || tried.has(op.path)) continue;
      tried.add(op.path);
      if (this.selected.value || (await this.select(op.path))) return;
    }
  }

  /** 载入的操作历史是否只是最近的一段（更早的没有载入，或已被 GC 回收）。 */
  get historyStart(): Seq {
    const ops = this.ops.value;
    return ops.length ? ops[0].seq : 0;
  }

  actorByPid(pid: number): Actor | undefined {
    return Object.values(this.actors.value).find((a) => a.pid === pid);
  }
}

export function describe(e: unknown): string {
  if (e instanceof RewindError) return e.message && e.message !== e.code ? `${e.code}: ${e.message}` : e.code;
  return e instanceof Error ? e.message : String(e);
}

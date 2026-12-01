/**
 * 时间轴的“轨道”：把操作按“谁该为它负责”归组。
 *
 * 默认轨道放的是“人”：模拟驱动里是终端所在的 shell 和它直接敲的普通命令；实时模式下是所有没有被单独拎出来的进程。
 * 值得单独追责的一组进程各占一条轨道：
 *   ① 有名字的会话（`rewind run --name agent …`）—— 它和它派生的整棵进程树；
 *   ② 被 Guardian 判定的范围 —— 告警指向的那个作业（`Alert.actor`）和它下面的一切。M2.3 起证据沿
 *      “作业 → 启动它的作业 → …” 向外累计，告警可能落在外层（一个把活儿拆给许多子进程的脚本），所以按告警的范围归组，
 *      而不是按最里层的作业；
 *   ③ 一个作业（内核在 `Actor.root` 里给出作业根）—— 当它里面不止一个进程（它派生了子进程）的时候。
 * 这样 AI Agent 的进程树、勒索软件的进程树各有一条轨道，与其它操作一眼分开。
 */
import type { Actor, Alert, Op } from '../api/types';
import { isLoginSession, loginLabel } from '../lib/format';

export interface Lane {
  /** 轨道根 Actor 的 id；默认轨道为 -1 */
  id: number;
  label: string;
  /** 默认轨道 / 普通进程树 / 被 Guardian 判定的进程树 */
  tone: 'self' | 'actor' | 'threat';
  pid?: number;
  frozen: boolean;
  /** 轨道名是一个会话名（rewind run --name），而不是命令名 */
  named?: boolean;
}

export interface LaneLayout {
  lanes: Lane[];
  /** actor id → 轨道下标（Actor 0 = RewindFS 自己，不在任何轨道上，返回 -1） */
  laneOf: (actor: number) => number;
}

export interface LaneOptions {
  /** 模拟驱动里“我”的 shell（终端所在的会话根）：它名下的普通命令留在默认轨道，默认轨道也以它命名 */
  self?: number;
  /**
   * 实时模式下守护进程自己的进程号：命令行和仪表盘发起的 restore / undo / tag 都记在它名下。
   * 它不是“某个值得追责的会话”，留在默认轨道。
   */
  daemonPid?: number;
  /** 默认轨道在没有 `self` 时叫什么（实时模式：“其它进程”） */
  restLabel?: string;
  /** 没有任何单独的轨道时，默认轨道叫什么（实时模式：“全部进程”） */
  allLabel?: string;
  /**
   * 没起名字、也没被 Guardian 盯上的作业，只因为“派生了子进程”要不要单独占一条轨道。默认要（浏览器演示里就那么几条命令）。
   * 实时模式下设为 false：真实系统里几乎每条命令都会派生子进程（M2.3 的作业规则下每条 ssh 远程命令、每个脚本都是一个作业），
   * 轨道会跟着最近的几条命令不停地换；仪表盘上只把有名字的会话和被判定的范围拎出来，画面才稳定。
   */
  jobLanes?: boolean;
}

const MAX_SPECIAL = 3;

export function computeLanes(actors: Record<number, Actor>, ops: Op[], alerts: Alert[], opt: LaneOptions = {}): LaneLayout {
  const list = Object.values(actors).filter((a) => a.id !== 0);
  const parentOf = (a: Actor): Actor | undefined => (a.parent != null ? actors[a.parent] : undefined);
  /** 同一个作业里还有别的进程（它派生了子进程）的作业根 */
  const hasJobChild = new Set<number>();
  for (const a of list) {
    if (a.root != null && a.root !== a.id) hasJobChild.add(a.root);
    // 内核没给 root 的旧数据：有子进程就算
    else if (a.root == null && a.parent != null) hasJobChild.add(a.parent);
  }
  const guard = alerts.filter((x) => x.kind === 'ransomware');
  /** 被 Guardian 判定过的范围（不管告警现在是什么状态：轨道不因为回滚 / 放行而重排） */
  const scopes = new Set(guard.map((x) => x.actor));
  const active = new Set(guard.filter((x) => x.state === 'active').map((x) => x.actor));
  // 没有指明“我”时（旧调用方、单元测试），把第一个顶层进程当作“我”：模拟驱动里它就是终端的 shell
  const selfId = opt.self ?? (opt.daemonPid == null ? list.find((a) => a.parent == null)?.id : undefined);
  const isPlain = (a: Actor) => a.id === selfId || (opt.daemonPid != null && a.pid === opt.daemonPid && a.parent == null);

  /** 这个进程归哪条轨道的根；null = 默认轨道 */
  const rootOf = (a: Actor): Actor | null => {
    if (isPlain(a)) return null;
    // 沿父链向上看一遍：最近的有名字的祖先（一次 `rewind run --name` 会话）、最外层的告警范围
    let named: Actor | undefined;
    let scope: Actor | undefined;
    for (let cur: Actor | undefined = a, n = 0; cur && n < 64; cur = parentOf(cur), n++) {
      if (isPlain(cur)) break;
      if (!named && cur.label != null) named = cur;
      if (scopes.has(cur.id)) scope = cur;
    }
    if (named) return named;
    if (scope) return scope;
    // 作业根（内核给的）。“我”的 shell 自己不算一条单独的轨道；
    // 真实挂载上 pid 为 0 的“登录会话”不是进程，也不单独成轨（除非告警就落在它这一层，上面已经处理）
    const job = a.root != null ? actors[a.root] : undefined;
    if (job) return isPlain(job) || isLoginSession(job) ? null : job;
    // 内核没给 root（旧数据）：顶层进程留在默认轨道，其余沿父链找“顶层进程的直接子进程”
    if (a.parent == null) return null;
    let cur = a;
    for (let n = 0; n < 64; n++) {
      const parent = parentOf(cur);
      if (!parent || parent.parent == null) return cur;
      cur = parent;
    }
    return cur;
  };

  const rootCache = new Map<number, number | null>();
  const threat = new Set<number>();
  const frozen = new Set<number>();
  const candidates = new Map<number, Actor>();
  for (const a of list) {
    const root = rootOf(a);
    rootCache.set(a.id, root ? root.id : null);
    if (!root) continue;
    candidates.set(root.id, root);
    if (a.frozen) frozen.add(root.id);
    if (a.frozen || active.has(a.id) || (a.root != null && active.has(a.root))) threat.add(root.id);
  }
  const special = [...candidates.values()].filter((r) => r.label != null || scopes.has(r.id) || threat.has(r.id) || (opt.jobLanes !== false && hasJobChild.has(r.id)));

  // 只保留最近活跃的几条；其余并回默认轨道
  let chosen = special;
  if (chosen.length > MAX_SPECIAL) {
    const lastSeq = new Map<number, number>();
    const pool = new Set(special.map((r) => r.id));
    for (const op of ops) {
      const root = rootCache.get(op.actor);
      if (root != null && pool.has(root)) lastSeq.set(root, op.seq);
    }
    // 被 Guardian 盯上的优先留下，其次是有名字的会话，再按最近一次操作
    const rank = (r: Actor) => (threat.has(r.id) ? 2 : 0) + (r.label != null ? 1 : 0);
    chosen = special
      .slice()
      .sort((x, y) => rank(y) - rank(x) || (lastSeq.get(y.id) ?? 0) - (lastSeq.get(x.id) ?? 0))
      .slice(0, MAX_SPECIAL);
  }
  chosen.sort((x, y) => x.start_ms - y.start_ms || x.id - y.id);

  const self = selfId != null ? actors[selfId] : undefined;
  const lanes: Lane[] = [
    {
      id: -1,
      label: self ? (self.label ?? self.comm) : ((chosen.length ? opt.restLabel : (opt.allLabel ?? opt.restLabel)) ?? '进程'),
      tone: 'self',
      pid: self?.pid,
      frozen: !!self?.frozen,
    },
    ...chosen.map<Lane>((a) => ({
      id: a.id,
      label: a.label ?? (isLoginSession(a) ? loginLabel(a.comm) : a.comm),
      tone: threat.has(a.id) ? 'threat' : 'actor',
      pid: isLoginSession(a) ? undefined : a.pid,
      frozen: frozen.has(a.id),
      named: a.label != null,
    })),
  ];
  const index = new Map<number, number>(chosen.map((a, i) => [a.id, i + 1]));
  return {
    lanes,
    laneOf: (actor) => {
      if (actor === 0) return -1;
      const root = rootCache.get(actor);
      return root != null ? (index.get(root) ?? 0) : 0;
    },
  };
}

/** 追责用的显示名：进程树的根 › 当前进程（根就是自己时只显示自己）。 */
export function lineage(actors: Record<number, Actor>, id: number): Actor[] {
  const out: Actor[] = [];
  for (let cur: Actor | undefined = actors[id], guard = 0; cur && guard < 32; guard++) {
    out.unshift(cur);
    cur = cur.parent != null ? actors[cur.parent] : undefined;
  }
  return out;
}

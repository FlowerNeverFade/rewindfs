/**
 * 时间轴轨道的归组规则（src/core/lanes.ts）。进程表的形状取自真实内核与真实守护进程的实际返回：
 * 模拟驱动（alice 的 shell + 她敲的命令）、M2.2 的实时挂载、M2.3 的实时挂载（作业规则与 Guardian 的范围累计）。
 */
import { describe, expect, it } from 'vitest';
import type { Actor, Alert, Op } from '../src/api/types';
import { computeLanes } from '../src/core/lanes';

let t = 0;
const actor = (id: number, comm: string, parent: number | null, root: number, extra: Partial<Actor> = {}): Actor => ({
  id, pid: 1000 + id, comm, exe: `/usr/bin/${comm}`, cmdline: comm, parent, root, label: null, start_ms: ++t, frozen: false, ops: 1, bytes_written: 0, score: 0, ...extra,
});
const table = (...list: Actor[]) => Object.fromEntries(list.map((a) => [a.id, a])) as Record<number, Actor>;
const alert = (id: number, who: number, state: Alert['state'] = 'active'): Alert => ({
  id, time_ms: 0, kind: 'ransomware', actor: who, score: 15, files: 5, first_seq: 1, last_seq: 9, sample_paths: [], reasons: [], state,
});
const op = (seq: number, who: number): Op => ({ seq, time_ms: seq, actor: who, kind: 'write', ino: 1, path: '/x', size_before: 0, size_after: 1, bytes: 1, new_bytes: 1, flags: [] });
const names = (l: ReturnType<typeof computeLanes>) => l.lanes.map((x) => `${x.label}${x.tone === 'threat' ? '!' : ''}${x.frozen ? '*' : ''}`);

describe('时间轴轨道', () => {
  it('模拟驱动：alice 敲的普通命令留在她的轨道，Agent 的进程树单独一条', () => {
    const a = table(
      actor(0, 'system', null, 0),
      actor(1, 'bash', null, 1, { label: 'alice' }),
      actor(2, 'git', 1, 2),
      actor(3, 'vim', 1, 3),
      actor(4, 'ai-agent', 1, 4, { label: 'agent' }),
      actor(5, 'python3', 4, 4),
      actor(6, 'rm', 5, 4),
    );
    const l = computeLanes(a, [], [], { self: 1 });
    expect(names(l)).toEqual(['alice', 'agent']);
    expect([1, 2, 3].map(l.laneOf)).toEqual([0, 0, 0]);
    expect([4, 5, 6].map(l.laneOf)).toEqual([1, 1, 1]);
    expect(l.laneOf(0)).toBe(-1);
    expect(l.lanes[1].named).toBe(true);
  });

  it('模拟驱动：被冻结的作业（脚本 → 子进程）是一条红色轨道；外层 shell 上同样在涨的评分不让 alice 变红', () => {
    const a = table(
      actor(1, 'bash', null, 1, { label: 'alice', score: 14 }),
      actor(7, 'fonts-setup.sh', 1, 7, { frozen: true, score: 17 }),
      actor(8, 'locker', 7, 7, { frozen: true, score: 17 }),
    );
    const l = computeLanes(a, [], [alert(1, 7)], { self: 1 });
    expect(names(l)).toEqual(['alice', 'fonts-setup.sh!*']);
    expect(l.laneOf(8)).toBe(1);
    // 回滚、放行之后轨道不重排，只是不再标红
    const calm = table(actor(1, 'bash', null, 1, { label: 'alice' }), actor(7, 'fonts-setup.sh', 1, 7), actor(8, 'locker', 7, 7));
    expect(names(computeLanes(calm, [], [alert(1, 7, 'released')], { self: 1 }))).toEqual(['alice', 'fonts-setup.sh']);
  });

  it('实时模式：rewind run 的会话用会话名；告警落在会话里的子进程上时仍归到会话那条', () => {
    const a = table(
      actor(1, 'rewind', null, 1, { label: 'rewind', pid: 500 }), // 守护进程自己：仪表盘 / 命令行发起的 restore、undo
      actor(2, 'bash', null, 2),
      actor(15, 'rewind', null, 15, { label: 'bulk' }),
      actor(16, 'bash', 15, 16, { frozen: true }),
      actor(17, 'bash', 16, 16, { frozen: true }),
      actor(18, 'bash', 16, 16, { frozen: true }),
    );
    const l = computeLanes(a, [], [alert(1, 16)], { daemonPid: 500, restLabel: '其它进程', allLabel: '全部进程' });
    expect(names(l)).toEqual(['其它进程', 'bulk!*']);
    expect([15, 16, 17, 18].map(l.laneOf)).toEqual([1, 1, 1, 1]);
    expect([1, 2].map(l.laneOf)).toEqual([0, 0]);
  });

  it('实时模式（M2.3）：顶层的作业（ssh 远程命令）派生了子进程 → 自己一条；单个进程的命令留在默认轨道', () => {
    const a = table(
      actor(1, 'rewind', null, 1, { label: 'rewind', pid: 500 }),
      actor(2, 'bash', null, 2), // ssh host 'bash -c "…"'：新会话的首进程，自成一个作业
      actor(3, 'mkdir', 2, 2),
      actor(4, 'rm', null, 4), // bash -c 'rm -rf x' 被 exec 成了 rm：只有它自己
    );
    const l = computeLanes(a, [], [], { daemonPid: 500, restLabel: '其它进程', allLabel: '全部进程' });
    expect(names(l)).toEqual(['其它进程', 'bash']);
    expect([2, 3].map(l.laneOf)).toEqual([1, 1]);
    expect(l.laneOf(4)).toBe(0);
    // 仪表盘实际用的配置（jobLanes: false）：没名字、没被盯上的作业不单独占轨道，免得轨道跟着每条命令换来换去
    const calm = computeLanes(a, [], [], { daemonPid: 500, restLabel: '其它进程', allLabel: '全部进程', jobLanes: false });
    expect(names(calm)).toEqual(['全部进程']);
    expect([2, 3, 4].map(calm.laneOf)).toEqual([0, 0, 0]);
    // 一个单独的轨道都没有时，默认轨道叫“全部进程”
    expect(names(computeLanes(table(actor(1, 'rewind', null, 1, { label: 'rewind', pid: 500 }), actor(4, 'rm', null, 4)), [], [], { daemonPid: 500, restLabel: '其它进程', allLabel: '全部进程' }))).toEqual(['全部进程']);
  });

  it('实时模式（M2.3）：证据在外层汇合 —— 告警指向启动许多小作业的那个脚本，它们归到同一条轨道', () => {
    const a = table(
      actor(2, 'bash', null, 2), // 交互式 shell
      actor(3, 'spread.sh', 2, 3, { frozen: true }), // 在 shell 里敲出的命令：一个作业，告警落在它身上
      actor(4, 'setsid', 3, 4, { frozen: true }), // 它用 setsid 另起的每个子任务各是一个作业
      actor(5, 'setsid', 3, 5, { frozen: true }),
      actor(6, 'head', 5, 5, { frozen: true }),
    );
    const l = computeLanes(a, [], [alert(1, 3)], { daemonPid: 500, restLabel: '其它进程' });
    expect(names(l)).toEqual(['其它进程', 'spread.sh!*']);
    expect([3, 4, 5, 6].map(l.laneOf)).toEqual([1, 1, 1, 1]);
    expect(l.laneOf(2)).toBe(0);
  });

  it('实时模式（M2.3）：pid 为 0 的“登录会话”不是进程 —— 不单独成轨；它下面的命令照常归组', () => {
    // 形状取自 M2.3 守护进程的实际返回：每次 ssh 登录是一个 session-N.scope，下面才是真正的进程
    const a = table(
      actor(1, 'rewind', null, 1, { label: 'rewind', pid: 500 }),
      actor(22, 'session-250260.scope', null, 22, { pid: 0 }),
      actor(23, 'bash', 22, 23), // 这次登录里跑的一条命令：只有它自己
      actor(24, 'session-250265.scope', null, 24, { pid: 0 }),
      actor(25, 'bash', 24, 25),
      actor(26, 'rewind', 25, 26, { label: 'bulk' }),
      actor(27, 'bash', 26, 26),
      actor(28, 'head', 27, 26),
      actor(35, 'session-250282.scope', null, 35, { pid: 0 }),
      actor(36, 'bash', 35, 36, { frozen: true }), // 没起名字的攻击脚本：告警落在这个作业上
      actor(37, 'head', 36, 36, { frozen: true }),
    );
    const l = computeLanes(a, [], [alert(2, 36)], { daemonPid: 500, restLabel: '其它进程', allLabel: '全部进程', jobLanes: false });
    expect(names(l)).toEqual(['其它进程', 'bulk', 'bash!*']);
    expect([22, 24, 35].map(l.laneOf)).toEqual([0, 0, 0]); // 登录会话自己不占轨道
    expect([26, 27, 28].map(l.laneOf)).toEqual([1, 1, 1]);
    expect([36, 37].map(l.laneOf)).toEqual([2, 2]);
    expect(l.laneOf(23)).toBe(0);
  });

  it('实时模式（M2.3）：证据在登录会话那一层才汇齐时，轨道以“登录会话”命名，不显示进程号', () => {
    const a = table(
      actor(40, 'session-250300.scope', null, 40, { pid: 0, frozen: true }),
      actor(41, 'head', 40, 41, { frozen: true }), // 每个文件一条 ssh 远程命令：各是一个作业
      actor(42, 'head', 40, 42, { frozen: true }),
    );
    const l = computeLanes(a, [], [alert(1, 40)], { daemonPid: 500, restLabel: '其它进程' });
    expect(names(l)).toEqual(['其它进程', '登录会话 250300!*']);
    expect(l.lanes[1].pid).toBeUndefined();
    expect([40, 41, 42].map(l.laneOf)).toEqual([1, 1, 1]);
  });

  it('单独的轨道最多三条：被 Guardian 盯上的优先，其次是有名字的会话，再按最近一次操作', () => {
    const a = table(
      actor(1, 'bash', null, 1, { label: 'alice' }),
      actor(10, 'make', 1, 10), actor(11, 'cc', 10, 10),
      actor(20, 'cargo', 1, 20), actor(21, 'rustc', 20, 20),
      actor(30, 'npm', 1, 30), actor(31, 'node', 30, 30),
      actor(40, 'agent', 1, 40, { label: 'agent' }),
      actor(50, 'x.sh', 1, 50, { frozen: true }), actor(51, 'enc', 50, 50, { frozen: true }),
    );
    const ops = [op(1, 11), op(2, 21), op(3, 31), op(4, 40), op(5, 51), op(6, 31)];
    const l = computeLanes(a, ops, [alert(1, 50)], { self: 1 });
    expect(names(l)).toEqual(['alice', 'npm', 'agent', 'x.sh!*']);
    // 没被选上的作业并回默认轨道
    expect([10, 11, 20, 21].map(l.laneOf)).toEqual([0, 0, 0, 0]);
  });

  it('内核没给 root 的旧数据：沿父链找顶层进程的直接子进程', () => {
    const bare = (id: number, comm: string, parent: number | null): Actor => {
      const x = actor(id, comm, parent, 0);
      delete x.root;
      return x;
    };
    const a = table(bare(1, 'bash', null), bare(2, 'git', 1), bare(3, 'agent', 1), bare(4, 'sh', 3), bare(5, 'rm', 4));
    const l = computeLanes(a, [], []);
    expect(names(l)).toEqual(['bash', 'agent']);
    expect([3, 4, 5].map(l.laneOf)).toEqual([1, 1, 1]);
    expect(l.laneOf(2)).toBe(0);
  });
});

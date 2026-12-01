import { describe, expect, it } from 'vitest';
import { MockFs } from '../src/mock/mockfs';
import { RewindError, type Method, type Params, type Result } from '../src/api/types';
import { randomBytes, toBase64 } from '../src/lib/bytes';

function setup(seed: 'empty' | 'project' = 'project') {
  const fs = new MockFs();
  const call = <M extends Method>(m: M, p: Params<M>): Result<M> => fs.dispatch(m, p);
  let now = Date.UTC(2026, 11, 1, 8, 0, 0);
  call('sim.clock', { now_ms: now });
  call('sim.reset', { seed });
  const tick = (ms = 1000) => {
    now += ms;
    call('sim.clock', { now_ms: now });
  };
  const alice = call('actors', {}).actors.find((a) => a.pid === 1000)?.id ?? call('sim.actor', { comm: 'bash', pid: 1000, label: 'alice' }).id;
  const paths = (at?: number) => {
    const out: string[] = [];
    const rec = (dir: string) => {
      for (const e of call('tree', { path: dir, at }).entries) {
        const p = dir === '/' ? `/${e.name}` : `${dir}/${e.name}`;
        out.push(e.attr.kind === 'dir' ? p + '/' : p);
        if (e.attr.kind === 'dir') rec(p);
      }
    };
    rec('/');
    return out.sort();
  };
  const text = (path: string, at?: number | string) => call('read', { path, at, length: 1 << 20 }).text;
  return { fs, call, tick, alice, paths, text };
}

const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return (e as RewindError).code;
  }
  return null;
};

describe('seed', () => {
  it('预置 SPEC 5.3 的文件清单与一段历史', () => {
    const { call, paths } = setup();
    const all = paths();
    for (const p of [
      '/project/README.md', '/project/Cargo.toml', '/project/src/main.rs', '/project/src/lib.rs', '/project/src/config.rs',
      '/project/src/db.rs', '/project/src/auth.rs', '/project/tests/basic.rs', '/project/tests/auth.rs',
      '/project/docs/design.md', '/project/docs/api.md', '/project/data/users.csv', '/project/data/orders.csv',
      '/project/data/report.txt', '/project/.env', '/notes/todo.md', '/notes/meeting-2026-11-28.md', '/photos/readme.txt',
    ]) expect(all).toContain(p);
    expect(all.filter((p) => !p.endsWith('/')).length).toBe(18);
    const stats = call('stats', {});
    expect(stats.files_live).toBe(18);
    expect(stats.head_seq).toBeGreaterThan(60);
    expect(stats.logical_live_bytes).toBeGreaterThan(55_000);
    expect(stats.logical_live_bytes).toBeLessThan(90_000);
    expect(stats.overall_ratio).toBeGreaterThan(1.5);
    expect(call('versions', { path: '/project/src/main.rs' }).versions.length).toBeGreaterThanOrEqual(5);
    const tl = call('timeline', { buckets: 40 });
    expect(tl.buckets.reduce((n, b) => n + b.ops, 0)).toBe(stats.head_seq);
    expect(tl.to_ms - tl.from_ms).toBeGreaterThan(8 * 60_000);
  });
});

describe('时间点视图', () => {
  it('旧版本始终可读；When 的各种写法都能解析', () => {
    const { call, tick, alice, text } = setup();
    const before = text('/project/README.md')!;
    const head0 = call('info', {}).head_seq;
    tick(30_000);
    call('fs.write', { path: '/project/README.md', text: 'overwritten\n', actor: alice });
    tick(5_000);
    expect(text('/project/README.md')).toBe('overwritten\n');
    expect(text('/project/README.md', head0)).toBe(before);
    expect(text('/project/README.md', `@${head0}`)).toBe(before);
    expect(text('/project/README.md', '10s')).toBe(before);
    expect(text('/project/README.md', '2s')).toBe('overwritten\n');
    expect(call('resolve', { when: 'now' }).seq).toBe(head0 + 1);
    call('tag', { name: 'before-demo' });
    expect(call('resolve', { when: 'before-demo' }).seq).toBe(head0 + 2);
    expect(code(() => call('resolve', { when: '@99999' }))).toBe('EINVAL');
    expect(code(() => call('resolve', { when: 'nonsense!' }))).toBe('EINVAL');
  });

  it('tree compare 标出新增 / 修改 / 删除', () => {
    const { call, tick, alice } = setup();
    const base = call('info', {}).head_seq;
    tick();
    call('fs.write', { path: '/project/src/main.rs', text: 'fn main() {}\n', actor: alice });
    call('fs.rm', { path: '/project/src/db.rs', actor: alice });
    call('fs.write', { path: '/project/src/new.rs', text: '// new\n', actor: alice });
    // 站在过去看现在：at = base，compare = head
    const past = call('tree', { path: '/project/src', at: base, compare: 'head' });
    const st = Object.fromEntries(past.entries.map((e) => [e.name, e.status]));
    expect(st['main.rs']).toBe('modified');
    expect(st['db.rs']).toBe('added'); // 过去有、现在没有
    expect(st['new.rs']).toBe('deleted'); // 过去还没有
    expect(st['lib.rs']).toBe('same');
    const root = call('tree', { path: '/', at: base, compare: 'head' });
    expect(root.entries.find((e) => e.name === 'project')!.status).toBe('modified');
    expect(root.entries.find((e) => e.name === 'notes')!.status).toBe('same');
    const diff = call('diff', { from: base });
    expect(diff.summary).toMatchObject({ added: 1, deleted: 1, modified: 1, renamed: 0 });
  });
});

describe('restore', () => {
  it('rm -rf 之后整棵子树原样回来，且恢复本身可再被恢复', () => {
    const { call, tick, alice, paths, text } = setup();
    const before = paths();
    const beforeSeq = call('info', {}).head_seq;
    const main = text('/project/src/main.rs');
    tick(20_000);
    const rm = call('sim.actor', { comm: 'rm', cmdline: 'rm -rf project', parent: alice }).id;
    const res = call('fs.rm', { path: '/project', recursive: true, actor: rm });
    expect(res.removed).toBe(20); // 15 个文件 + 5 个目录
    expect(paths().some((p) => p.startsWith('/project'))).toBe(false);
    tick(6_000);
    const dry = call('restore', { path: '/project', at: '10s', dry_run: true });
    expect(dry.seq).toBeNull();
    expect(dry.changes.length).toBe(20);
    expect(paths().some((p) => p.startsWith('/project'))).toBe(false);
    const r = call('restore', { path: '/project', at: '10s' });
    expect(r.seq).toBe(call('info', {}).head_seq);
    expect(r.summary).toMatchObject({ files: 15, dirs: 5, deleted: 0 });
    expect(paths()).toEqual(before);
    expect(text('/project/src/main.rs')).toBe(main);
    expect(call('diff', { from: beforeSeq }).changes).toEqual([]);
    // 版本链不断：同一个 inode，多了“删除”与“恢复”两个版本
    const vs = call('versions', { path: '/project/src/main.rs' }).versions;
    expect(vs.slice(-2).map((v) => [v.kind, v.exists])).toEqual([['unlink', false], ['restore', true]]);
    // 再恢复到“被删光”的那一刻
    const again = call('restore', { path: '/project', at: r.seq! - 1 });
    expect(again.summary.deleted).toBe(20);
    expect(paths().some((p) => p.startsWith('/project'))).toBe(false);
  });

  it('可以只恢复单个文件，父目录不在时自动补上', () => {
    const { call, tick, alice, paths, text } = setup();
    const main = text('/project/src/main.rs');
    const base = call('info', {}).head_seq;
    tick();
    call('fs.rm', { path: '/project/src', recursive: true, actor: alice });
    const r = call('restore', { path: '/project/src/main.rs', at: base });
    expect(r.changes.map((c) => c.path)).toEqual(['/project/src', '/project/src/main.rs']);
    expect(text('/project/src/main.rs')).toBe(main);
    expect(paths().filter((p) => p.startsWith('/project/src/'))).toEqual(['/project/src/', '/project/src/main.rs']);
    expect(call('restore', { path: '/project/src/main.rs', at: base }).seq).toBeNull(); // 幂等
  });

  it('改名、覆盖也能恢复', () => {
    const { call, tick, alice, paths } = setup();
    const before = paths();
    const base = call('info', {}).head_seq;
    tick();
    call('fs.mv', { from: '/project/docs', to: '/project/documents', actor: alice });
    call('fs.mv', { from: '/project/src/auth.rs', to: '/notes/auth.rs', actor: alice });
    call('fs.write', { path: '/project/src/auth.rs', text: 'impostor', actor: alice });
    expect(call('diff', { from: base }).summary.renamed).toBe(2);
    call('restore', { path: '/', at: base });
    expect(paths()).toEqual(before);
    expect(call('diff', { from: base }).changes).toEqual([]);
  });
});

describe('undo --actor', () => {
  it('只撤销 Agent 进程树的改动，人同时做的修改原样保留', () => {
    const { call, tick, alice, paths, text } = setup();
    const base = call('info', {}).head_seq;
    const agent = call('sim.actor', { comm: 'ai-agent', cmdline: 'ai-agent "refactor auth"', parent: alice, pid: 4242, label: 'refactor' }).id;
    const sh = call('sim.actor', { comm: 'sh', cmdline: 'sh -c rm -rf src', parent: agent }).id;
    const vim = call('sim.actor', { comm: 'vim', cmdline: 'vim README.md', parent: alice }).id;
    tick();
    call('fs.write', { path: '/project/src/auth.rs', text: '// rewritten by agent\n', actor: agent });
    call('fs.write', { path: '/project/Cargo.toml', text: '[package]\nname = "agent"\n', actor: agent });
    call('fs.mkdir', { path: '/project/src/auth', actor: agent });
    call('fs.write', { path: '/project/src/auth/token.rs', text: 'pub fn token() {}\n', actor: agent });
    tick();
    // 人：改了 Agent 没碰过的文件，又改了 Agent 改过的 Cargo.toml（→ 冲突）
    call('fs.write', { path: '/project/README.md', text: 'alice was here\n', append: true, actor: vim });
    call('fs.write', { path: '/project/Cargo.toml', text: '# alice\n', append: true, actor: vim });
    tick();
    call('fs.mv', { from: '/project/docs/api.md', to: '/project/docs/API.md', actor: agent });
    call('fs.rm', { path: '/project/src', recursive: true, actor: sh });
    expect(paths().some((p) => p.startsWith('/project/src'))).toBe(false);

    const dry = call('undo', { actor: agent, dry_run: true });
    expect(dry.seq).toBeNull();
    expect(dry.changes.length).toBeGreaterThan(5);
    expect(paths().some((p) => p.startsWith('/project/src'))).toBe(false);

    const res = call('undo', { actor: agent });
    expect(res.seq).not.toBeNull();
    expect(res.conflicts.map((c) => c.path)).toEqual(['/project/Cargo.toml']);
    expect(res.conflicts[0].reason).toContain('vim');
    // 相对起点只剩下人的两处修改
    const diff = call('diff', { from: base });
    expect(diff.changes.map((c) => [c.path, c.change])).toEqual([
      ['/project/Cargo.toml', 'modified'],
      ['/project/README.md', 'modified'],
    ]);
    expect(text('/project/README.md')).toContain('alice was here');
    expect(text('/project/Cargo.toml')).toContain('# alice');
    expect(text('/project/src/auth.rs', 'now')).toBe(text('/project/src/auth.rs', base));
    expect(paths()).not.toContain('/project/src/auth/');
    expect(paths()).toContain('/project/docs/api.md');
    // 再撤一次：没有可做的事
    expect(call('undo', { actor: agent }).seq).toBeNull();
  });

  it('tree=false 时不波及子进程；since 限定范围', () => {
    const { call, alice, text } = setup('empty');
    const p = call('sim.actor', { comm: 'make', parent: alice }).id;
    const c = call('sim.actor', { comm: 'cc', parent: p }).id;
    call('fs.write', { path: '/a.txt', text: 'a0', actor: alice });
    call('fs.write', { path: '/b.txt', text: 'b0', actor: alice });
    call('fs.write', { path: '/a.txt', text: 'a1', actor: p });
    const mid = call('fs.write', { path: '/b.txt', text: 'b1', actor: c }).seq;
    call('fs.write', { path: '/c.txt', text: 'c1', actor: p });
    call('undo', { actor: p, tree: false, since: mid });
    expect(text('/a.txt')).toBe('a1');
    expect(call('stat', { path: '/c.txt' }).exists).toBe(false);
    call('undo', { actor: p, tree: false });
    expect(text('/a.txt')).toBe('a0');
    expect(text('/b.txt')).toBe('b1');
    call('undo', { actor: p });
    expect(text('/b.txt')).toBe('b0');
  });
});

describe('Guardian', () => {
  function attack(env: ReturnType<typeof setup>, opts: { max?: number } = {}) {
    const { call, tick, alice } = env;
    const npm = call('sim.actor', { comm: 'npm', cmdline: 'npm install left-padd', parent: alice }).id;
    const node = call('sim.actor', { comm: 'node', cmdline: 'node setup.js', parent: npm }).id;
    const victims = env.paths().filter((p) => !p.endsWith('/'));
    let encrypted = 0;
    let denied: string | null = null;
    for (const path of victims.slice(0, opts.max ?? victims.length)) {
      tick(120);
      try {
        const size = call('stat', { path }).attr!.size;
        call('fs.write', { path, base64: toBase64(randomBytes(size + 528)), actor: node });
        encrypted++;
        call('fs.mv', { from: path, to: path + '.locked', actor: node });
      } catch (e) {
        denied = (e as RewindError).code + ': ' + (e as RewindError).message;
        break;
      }
    }
    return { npm, node, encrypted, denied, total: victims.length };
  }

  it('批量加密在几个文件内被识别并冻结；一键回滚后丢失文件 0', () => {
    const env = setup();
    const { call, paths } = env;
    const before = paths();
    const base = call('info', {}).head_seq;
    const r = attack(env);
    expect(r.denied).toMatch(/^EROFS: actor frozen by guardian \(alert #1\)/);
    expect(r.encrypted).toBeGreaterThanOrEqual(5);
    expect(r.encrypted).toBeLessThanOrEqual(8);
    expect(r.encrypted).toBeLessThan(r.total);
    const st = call('guardian.status', {});
    expect(st.alerts).toHaveLength(1);
    const alert = st.alerts[0];
    expect(alert).toMatchObject({ kind: 'ransomware', actor: r.npm, state: 'active' });
    expect(alert.score).toBeGreaterThanOrEqual(8);
    expect(alert.reasons.join(' ')).toMatch(/高熵/);
    expect(st.frozen.sort()).toEqual([r.npm, r.node].sort());
    const ev = call('events', { since_seq: base });
    expect(ev.ops.some((o) => o.flags.includes('suspicious'))).toBe(true);
    expect(ev.ops.some((o) => o.flags.includes('denied'))).toBe(true);
    expect(ev.actors[r.npm].score).toBeGreaterThanOrEqual(8);
    expect(code(() => call('fs.write', { path: '/x', text: 'y', actor: r.node }))).toBe('EROFS');

    const rb = call('guardian.rollback', { alert: alert.id });
    expect(rb.conflicts).toEqual([]);
    expect(paths()).toEqual(before);
    expect(call('diff', { from: base }).changes).toEqual([]);
    expect(call('guardian.status', {}).alerts[0].state).toBe('rolled_back');
  });

  it('正常工作负载不触发：批量新建、解压、追加、格式化', () => {
    const { call, tick, alice } = setup();
    const tar = call('sim.actor', { comm: 'tar', parent: alice }).id;
    for (let i = 0; i < 40; i++) {
      tick(20);
      call('fs.write', { path: `/photos/img-${i}.jpg`, base64: toBase64(randomBytes(3000)), actor: tar }); // 新建高熵文件
    }
    const fmt = call('sim.actor', { comm: 'rustfmt', parent: alice }).id;
    for (const f of ['main.rs', 'db.rs', 'auth.rs', 'config.rs', 'lib.rs']) {
      tick(20);
      const t = call('read', { path: `/project/src/${f}` }).text!;
      call('fs.write', { path: `/project/src/${f}`, text: t.replace(/    /g, '\t'), actor: fmt });
    }
    const gz = call('sim.actor', { comm: 'convert', parent: alice }).id;
    for (let i = 0; i < 10; i++) {
      tick(20);
      call('fs.write', { path: `/photos/img-${i}.jpg`, base64: toBase64(randomBytes(2500)), actor: gz }); // 高熵 → 高熵
    }
    expect(call('guardian.status', {}).alerts).toEqual([]);
  });

  it('alert 模式只告警不冻结；release 放行', () => {
    const env = setup();
    env.call('guardian.config', { mode: 'alert' });
    const r = attack(env);
    expect(r.denied).toBeNull();
    expect(r.encrypted).toBe(r.total);
    const st = env.call('guardian.status', {});
    expect(st.alerts[0].state).toBe('active');
    expect(st.alerts[0].files).toBe(r.total);
    expect(st.frozen).toEqual([]);
    env.call('guardian.release', { alert: st.alerts[0].id });
    expect(env.call('guardian.status', {}).alerts[0].state).toBe('released');
  });

  it('rollback 模式自动回滚', () => {
    const env = setup();
    const before = env.paths();
    env.call('guardian.config', { mode: 'rollback' });
    const r = attack(env);
    expect(r.denied).toMatch(/EROFS/);
    expect(env.paths()).toEqual(before);
    expect(env.call('guardian.status', {}).alerts[0].state).toBe('rolled_back');
  });
});

describe('分块与去重', () => {
  it('大文件中间插入：只有个别块是新的；相同内容只存一份', () => {
    const { call, alice } = setup('empty');
    const lines: string[] = [];
    for (let i = 0; i < 6000; i++) lines.push(`2026-11-${(i % 28) + 1} GET /orders/${(i * 7919) % 100000} 200 ${(i * 31) % 997}ms`);
    const v1 = lines.join('\n');
    call('fs.write', { path: '/big.log', text: v1, actor: alice });
    const c1 = call('chunks', { path: '/big.log' });
    expect(c1.chunks.length).toBeGreaterThan(6);
    expect(c1.chunks.reduce((n, c) => n + c.len, 0)).toBe(c1.size);
    const mid = Math.floor(v1.length / 2);
    const w = call('fs.write', { path: '/big.log', text: v1.slice(0, mid) + 'INSERTED ' + v1.slice(mid), actor: alice });
    const c2 = call('chunks', { path: '/big.log' });
    const fresh = c2.chunks.filter((c) => !c.shared);
    expect(fresh.length).toBeLessThanOrEqual(2);
    expect(w.op.new_bytes).toBeLessThan(c2.size / 4);
    expect(w.op.shared).toBeGreaterThan(0.95);
    const before = call('stats', {});
    call('fs.write', { path: '/copy.log', text: v1, actor: alice });
    const after = call('stats', {});
    expect(after.unique_bytes).toBe(before.unique_bytes);
    expect(after.dedup_ratio).toBeGreaterThan(before.dedup_ratio);
    expect(after.compression_ratio).toBeGreaterThan(1.5);
  });
});

describe('错误码', () => {
  it('与 SPEC 4.5 一致', () => {
    const { call, alice } = setup();
    expect(code(() => call('read', { path: '/nope' }))).toBe('ENOENT');
    expect(code(() => call('read', { path: '/project' }))).toBe('EISDIR');
    expect(code(() => call('fs.mkdir', { path: '/project', actor: alice }))).toBe('EEXIST');
    expect(code(() => call('fs.mkdir', { path: '/a/b/c', actor: alice }))).toBe('ENOENT');
    expect(code(() => call('fs.rm', { path: '/project', actor: alice }))).toBe('EISDIR');
    expect(code(() => call('fs.write', { path: '/project/README.md/x', text: '', actor: alice }))).toBe('ENOTDIR');
    expect(code(() => call('fs.write', { path: '/project', text: '', actor: alice }))).toBe('EISDIR');
    expect(code(() => call('fs.mv', { from: '/project', to: '/project/src/p', actor: alice }))).toBe('EINVAL');
    expect(code(() => call('fs.write', { path: '/' + 'x'.repeat(300), text: '', actor: alice }))).toBe('ENAMETOOLONG');
    expect(code(() => (call as (m: string, p: object) => unknown)('nope', {}))).toBe('EINVAL');
  });

  it('gc 之后更早的历史返回 ESTALE', () => {
    const { call } = setup();
    const head = call('info', {}).head_seq;
    const r = call('gc', { keep_seq: 10 });
    expect(r.horizon_seq).toBe(head - 10);
    expect(r.pruned_versions).toBeGreaterThan(10);
    expect(code(() => call('tree', { path: '/', at: 3 }))).toBe('ESTALE');
    expect(call('tree', { path: '/project', at: r.horizon_seq }).entries.length).toBeGreaterThan(3);
    expect(call('log', { limit: 500 }).ops.every((o) => o.seq > r.horizon_seq)).toBe(true);
  });
});

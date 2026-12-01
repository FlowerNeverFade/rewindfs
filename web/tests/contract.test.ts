/**
 * 契约测试：同一组断言分别跑在 mock 驱动与真实内核（rewind_core.wasm，若已放入 public/）上。
 * 只断言 SPEC 第 4 节规定的行为与三个演示场景依赖的性质，不依赖种子工程的具体内容。
 * 真实内核更新后跑一遍 `npm test`，就能知道前端依赖的行为有没有变。
 */
import { describe, expect, it } from 'vitest';
import type { Driver, Method, Params, Result } from '../src/api/types';
import { RewindError } from '../src/api/types';
import { getConsole } from '../src/core/console';
import { Session } from '../src/core/session';
import { createMockDriver, createWasmDriver, wasmAvailable } from '../src/drivers';
import { randomBytes, toBase64 } from '../src/lib/bytes';

const drivers: [string, () => Promise<Driver>][] = [['mock', async () => createMockDriver()]];
if (wasmAvailable) drivers.push(['wasm', createWasmDriver]);

async function setup(make: () => Promise<Driver>) {
  const driver = await make();
  const session = new Session({ driver, wanted: driver.kind, fallback: null });
  await session.init();
  expect(session.status.value, session.error.value ?? '').toBe('ready');
  session.setClockMode('scripted');
  const call = <M extends Method>(m: M, p: Params<M>): Promise<Result<M>> => session.call(m, p);
  const paths = async (at?: number) => {
    const out: string[] = [];
    const walk = async (dir: string) => {
      for (const e of (await call('tree', { path: dir, at })).entries) {
        const p = dir === '/' ? `/${e.name}` : `${dir}/${e.name}`;
        out.push(e.attr.kind === 'dir' ? p + '/' : `${p} ${e.attr.size}`);
        if (e.attr.kind === 'dir') await walk(p);
      }
    };
    await walk('/');
    return out.sort();
  };
  const files = async (root: string) => (await paths()).filter((p) => !p.endsWith('/') && p.startsWith(root)).map((p) => p.split(' ')[0]);
  const text = async (path: string, at?: number) => (await call('read', { path, at, length: 1 << 20 })).text;
  const code = async (p: Promise<unknown>) => p.then(() => null, (e: RewindError) => e.code);
  return { session, call, paths, files, text, code, alice: session.shellActor.value };
}

describe.each(drivers)('契约 · %s 驱动', (_name, make) => {
  it('种子工程：SPEC 5.3 的路径都在，时间轴上已有历史', async () => {
    const { session, call, paths } = await setup(make);
    const all = (await paths()).map((p) => p.split(' ')[0]);
    for (const p of [
      '/project/README.md', '/project/Cargo.toml', '/project/src/main.rs', '/project/src/lib.rs', '/project/src/config.rs',
      '/project/src/db.rs', '/project/src/auth.rs', '/project/tests/basic.rs', '/project/tests/auth.rs', '/project/docs/design.md',
      '/project/docs/api.md', '/project/data/users.csv', '/project/data/orders.csv', '/project/data/report.txt', '/project/.env',
      '/notes/todo.md', '/notes/meeting-2026-11-28.md', '/photos/readme.txt',
    ]) expect(all).toContain(p);
    const info = await call('info', {});
    expect(info.name).toBe('RewindFS');
    expect(info.head_seq).toBeGreaterThan(30);
    expect(session.ops.value.length).toBe(info.head_seq);
    expect(session.ops.value.map((o) => o.seq)).toEqual(Array.from({ length: info.head_seq }, (_, i) => i + 1));
    const st = await call('stats', {});
    expect(st.files_live).toBe(18);
    expect(st.logical_history_bytes).toBeGreaterThan(st.unique_bytes);
    expect(st.unique_bytes).toBeGreaterThan(st.stored_bytes);
    expect(st.chunk_size_hist).toHaveLength(16);
    const shell = session.actors.value[session.shellActor.value];
    expect(shell).toMatchObject({ pid: 1000, parent: null });
    expect((await call('versions', { path: '/project/src/main.rs' })).versions.length).toBeGreaterThanOrEqual(3);
    expect((await call('chunks', { path: '/project/data/orders.csv' })).chunks.length).toBeGreaterThan(3);
    const tl = await call('timeline', { buckets: 12 });
    expect(tl.buckets.reduce((n, b) => n + b.ops, 0)).toBe(info.head_seq);
    const g = await call('guardian.status', {});
    expect(g.config.threshold).toBeGreaterThan(0);
    expect(g.alerts).toEqual([]);
  });

  it('场景一：rm -rf 后 restore --at 10s，整棵树原样回来；tree compare 标出差异', async () => {
    const { session, call, paths, alice } = await setup(make);
    const before = await paths();
    const head0 = session.head.value;
    await session.advance(30_000);
    const rm = (await call('sim.actor', { comm: 'rm', cmdline: 'rm -rf project', parent: alice })).id;
    const r = await call('fs.rm', { path: '/project', recursive: true, actor: rm });
    expect(r.removed).toBe(20);
    await session.flush();
    expect(session.head.value).toBe(head0 + 20);
    expect((await paths()).some((p) => p.startsWith('/project'))).toBe(false);
    await session.advance(6000);

    // 站在过去看现在
    const root = await call('tree', { path: '/', at: head0, compare: 'head' });
    expect(Object.fromEntries(root.entries.map((e) => [e.name, e.status]))).toMatchObject({ project: 'added', notes: 'same' });
    const sub = await call('tree', { path: '/project', at: head0, compare: 'head' });
    expect(sub.entries.every((e) => e.status === 'added')).toBe(true);
    const d = await call('diff', { from: head0, to: 'head' });
    expect(d.summary).toMatchObject({ deleted: 20, added: 0 });

    const dry = await call('restore', { path: '/project', at: '10s', dry_run: true });
    expect(dry.seq).toBeNull();
    expect(dry.at_seq).toBe(head0);
    expect(dry.changes).toHaveLength(20);
    const res = await session.restore('/project', '10s');
    expect(res.seq).toBe(head0 + 21);
    expect(res.summary).toMatchObject({ files: 15, dirs: 5, deleted: 0 });
    expect(await paths()).toEqual(before);
    expect((await call('diff', { from: head0 })).changes).toEqual([]);
    const vs = (await call('versions', { path: '/project/src/main.rs' })).versions;
    expect(vs.slice(-2).map((v) => [v.kind, v.exists])).toEqual([['unlink', false], ['restore', true]]);
    expect(session.marks.value.at(-1)).toMatchObject({ kind: 'restore', at_seq: head0 });
    // 非 recursive 删目录是错误
    expect(await session.call('fs.rm', { path: '/project/src', actor: rm }).then(() => null, (e: RewindError) => e.code)).toBe('EISDIR');
  });

  it('场景二：undo 只撤销 Agent 进程树，人的修改保留', async () => {
    const { session, call, paths, text, alice } = await setup(make);
    const head0 = session.head.value;
    const agent = (await call('sim.actor', { comm: 'ai-agent', cmdline: 'ai-agent', parent: alice, pid: 4242, label: 'agent' })).id;
    const tool = (await call('sim.actor', { comm: 'python3', parent: agent })).id;
    const sh = (await call('sim.actor', { comm: 'rm', parent: agent })).id;
    const vim = (await call('sim.actor', { comm: 'vim', parent: alice })).id;
    await session.advance(1000);
    const main0 = await text('/project/src/main.rs');
    await call('fs.write', { path: '/project/src/main.rs', text: '// agent\n' + main0, actor: tool });
    await call('fs.mkdir', { path: '/project/src/auth', actor: tool });
    await call('fs.write', { path: '/project/src/auth/jwt.rs', text: 'pub fn jwt() {}\n', actor: tool });
    await call('fs.write', { path: '/project/CHANGELOG.md', text: '# changes\n', actor: tool });
    await session.advance(500);
    await call('fs.write', { path: '/project/docs/design.md', text: '\n- alice was here\n', append: true, actor: vim });
    await session.advance(500);
    await call('fs.mv', { from: '/project/docs/api.md', to: '/project/docs/API.md', actor: tool });
    await call('fs.rm', { path: '/project/src', recursive: true, actor: sh });
    await session.flush();
    expect(session.actors.value[sh].parent).toBe(agent);

    const dry = await call('undo', { actor: agent, dry_run: true });
    expect(dry.seq).toBeNull();
    expect(dry.changes.length).toBeGreaterThan(4);
    const res = await session.undo(agent);
    expect(res.seq).not.toBeNull();
    expect(res.conflicts).toEqual([]);
    expect(res.undone_ops).toBeGreaterThanOrEqual(12);
    const d = await call('diff', { from: head0 });
    expect(d.changes.map((c) => [c.path, c.change])).toEqual([['/project/docs/design.md', 'modified']]);
    expect(await text('/project/docs/design.md')).toContain('alice was here');
    expect(await text('/project/src/main.rs')).toBe(main0);
    const all = (await paths()).map((p) => p.split(' ')[0]);
    expect(all).toContain('/project/docs/api.md');
    expect(all).not.toContain('/project/CHANGELOG.md');
    expect(all).not.toContain('/project/src/auth/');
    expect(res.skipped_ops ?? 0).toBe(0);
  });

  it('交错修改同一个文件：只退到别人最后留下的状态，压在下面的改动如实报告（M2.3）', async () => {
    const { session, call, text, alice } = await setup(make);
    const head0 = session.head.value;
    const agent = (await call('sim.actor', { comm: 'ai-agent', cmdline: 'ai-agent', parent: alice, pid: 4242, label: 'agent' })).id;
    const tool = (await call('sim.actor', { comm: 'python3', parent: agent })).id;
    const vim = (await call('sim.actor', { comm: 'vim', parent: alice })).id;
    const P = '/project/docs/design.md';
    const orig = (await text(P))!;
    await session.advance(500);
    await call('fs.write', { path: P, text: '<!-- agent: first -->\n' + orig, actor: tool }); // Agent 先改
    await call('fs.write', { path: '/project/src/new.rs', text: '// new\n', actor: tool });
    await session.advance(500);
    await call('fs.write', { path: P, text: '\n- alice 1\n', append: true, actor: vim }); // 人再改两次
    await session.advance(500);
    await call('fs.write', { path: P, text: '- alice 2\n', append: true, actor: vim });
    await session.advance(500);
    await call('fs.write', { path: P, text: '\n## agent tail\n', append: true, actor: tool }); // Agent 又改
    await call('fs.write', { path: '/project/README.md', text: '# clobbered\n', actor: tool });
    await session.flush();
    const mine = session.ops.value.filter((o) => o.seq > head0 && (o.actor === tool || o.actor === agent)).length;

    const dry = await call('undo', { actor: agent, dry_run: true });
    const res = await session.undo(agent);
    // 两个数：完全撤销的、至少有一处没能撤销的；加起来是它的全部操作
    expect(res.skipped_ops).toBe(1);
    expect(res.undone_ops + res.skipped_ops!).toBe(mine);
    expect([dry.undone_ops, dry.skipped_ops]).toEqual([res.undone_ops, res.skipped_ops]);
    expect(res.conflicts).toHaveLength(1);
    expect(res.conflicts[0].path).toBe(P);
    expect(res.conflicts[0].reason).toMatch(/@\d+/);
    // 末尾那一段撤掉了；人的两次修改还在；压在人的版本下面的那一行也还在（撤掉它就得覆盖人的版本）
    const now = (await text(P))!;
    expect(now).not.toContain('agent tail');
    expect(now).toContain('- alice 1');
    expect(now).toContain('- alice 2');
    expect(now).toContain('agent: first');
    // 这个状态是历史上真实出现过的（人最后保存的那个版本），不是拼出来的
    expect(now).toBe('<!-- agent: first -->\n' + orig + '\n- alice 1\n- alice 2\n');
    // 别人没碰过的文件完全恢复；它新建的文件消失
    expect(await text('/project/README.md')).not.toContain('clobbered');
    expect((await call('stat', { path: '/project/src/new.rs' })).exists).toBe(false);
    expect((await call('diff', { from: head0 })).changes.map((c) => [c.path, c.change])).toEqual([[P, 'modified']]);
  });

  it('场景三：批量加密被冻结（EROFS），一键回滚后丢失 0', async () => {
    const { session, call, paths, files, alice } = await setup(make);
    const before = await paths();
    const head0 = session.head.value;
    await call('guardian.config', { mode: 'freeze' });
    const root = (await call('sim.actor', { comm: 'fonts-setup.sh', parent: alice, pid: 6660 })).id;
    const locker = (await call('sim.actor', { comm: 'locker', parent: root, pid: 6661 })).id;
    const victims = [...(await files('/project/data')), ...(await files('/project/src')), ...(await files('/project/docs')), ...(await files('/project/tests')), ...(await files('/notes'))];
    let encrypted = 0;
    let denied: RewindError | null = null;
    for (const path of victims) {
      await session.advance(170);
      try {
        const size = (await call('stat', { path })).attr!.size;
        const w = await call('fs.write', { path, base64: toBase64(randomBytes(size + 96)), actor: locker });
        expect(w.op.entropy).toBeGreaterThan(7);
        encrypted++;
        await session.advance(60);
        await call('fs.mv', { from: path, to: `${path}.locked`, actor: locker });
      } catch (e) {
        denied = e as RewindError;
        break;
      }
    }
    expect(denied?.code).toBe('EROFS');
    expect(encrypted).toBeGreaterThanOrEqual(3);
    expect(encrypted).toBeLessThan(victims.length);
    await session.flush();
    const alert = session.alerts.value.find((a) => a.state === 'active')!;
    expect(alert).toMatchObject({ kind: 'ransomware', actor: root });
    expect(alert.reasons.length).toBeGreaterThan(0);
    // frozen 列表至少包含进程树的根；Session 会把整棵子树都标成 frozen
    expect(session.frozen.value).toContain(root);
    expect(session.actors.value[root].frozen).toBe(true);
    expect(session.actors.value[locker].frozen).toBe(true);
    // 评分算在进程树的根上，且已越过阈值
    const g = await call('guardian.status', {});
    expect(Math.max(session.actors.value[root].score, alert.score)).toBeGreaterThanOrEqual(g.config.threshold);
    expect(session.ops.value.some((o) => o.flags.includes('suspicious'))).toBe(true);

    const rb = await session.rollback(alert.id);
    expect(rb.conflicts).toEqual([]);
    expect(await paths()).toEqual(before);
    expect((await call('diff', { from: head0 })).changes).toEqual([]);
    expect(session.alerts.value.find((a) => a.id === alert.id)!.state).toBe('rolled_back');
  });

  it('不是本页发起的 restore / undo，也能从操作记录里认出“跳回了哪里”', async () => {
    const { session, call, alice } = await setup(make);
    const head0 = session.head.value;
    const tool = (await call('sim.actor', { comm: 'tool', parent: alice, pid: 7001 })).id;
    await session.advance(1000);
    await call('fs.write', { path: '/project/x.txt', text: 'x\n', actor: tool });
    await call('fs.rm', { path: '/project/README.md', actor: tool });
    await session.flush();
    const first = session.ops.value.find((o) => o.actor === tool)!.seq;
    // 绕过 Session.restore / undo，直接走内核接口（相当于真实的 rewind 命令行在别处执行）
    await session.advance(1000);
    const r1 = await call('restore', { path: '/project/README.md', at: head0 });
    await session.flush();
    expect(session.marks.value.find((m) => m.seq === r1.seq)).toMatchObject({ kind: 'restore', at_seq: head0 });
    const r2 = await call('undo', { actor: tool });
    await session.flush();
    expect(session.marks.value.find((m) => m.seq === r2.seq)).toMatchObject({ kind: 'undo', actor: tool, from_seq: first });
    // 新建一个 Session 连到同一个内核（相当于刷新页面）：历史里的倒带同样被认出来
    const again = new Session({ driver: session.driver, wanted: session.driver.kind, fallback: null });
    (again as unknown as { bootSim: () => Promise<void> }).bootSim = async () => {};
    await again.init();
    expect(again.marks.value.map((m) => m.seq)).toEqual(expect.arrayContaining([r1.seq, r2.seq]));
  });

  it('终端：走进过去、rewind 子命令', async () => {
    const { session } = await setup(make);
    const con = getConsole(session);
    const run = async (cmd: string) => {
      await con.run(cmd);
      await new Promise((r) => setTimeout(r, 0));
      // 取最后一条命令行之后的全部输出
      const lines = con.lines.value;
      let i = lines.length - 1;
      while (i >= 0 && lines[i].cls !== 'cmd') i--;
      return lines.slice(i + 1).map((l) => l.spans.map((s) => s.t).join('')).join('\n');
    };
    const readme = await run('cat README.md');
    await session.advance(60_000);
    await run('echo overwritten > README.md');
    await session.advance(5_000);
    expect(await run('cd /.rewind/at/10s/project')).toMatch(/已进入 .* 的文件系统/);
    expect(session.view.value).not.toBeNull();
    expect(await run('cat README.md')).toBe(readme);
    expect(await run('rm README.md')).toMatch(/只读文件系统/);
    expect(await run('cd /project')).toBe('已回到现在');
    expect(await run('cat README.md')).toBe('overwritten');
    for (const cmd of ['rewind status', 'rewind log -n 5', 'rewind versions README.md', 'rewind actors', 'rewind guard status', 'rewind diff 30s', 'rewind diff 30s README.md', 'ls -la', 'tree', 'stat README.md']) {
      const out = await run(cmd);
      expect(out, cmd).not.toMatch(/未找到命令|EINVAL|undefined|NaN/);
      expect(out.length, cmd).toBeGreaterThan(10);
    }
    await run('rewind tag clean');
    await run('rm -rf src');
    expect(await run('ls')).not.toContain('src/');
    await session.advance(3000);
    expect(await run('rewind restore src --at clean')).toMatch(/恢复了 5 个文件、1 个目录/);
    expect(await run('ls')).toContain('src/');
  });
});

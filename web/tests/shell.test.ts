import { describe, expect, it } from 'vitest';
import { createMockDriver } from '../src/drivers';
import { Session } from '../src/core/session';
import { Shell, type Line } from '../src/core/shell';

async function setup() {
  const session = new Session({ driver: createMockDriver(), wanted: 'mock', fallback: null });
  await session.init();
  const out: string[] = [];
  const cls: string[] = [];
  const shell = new Shell(session, {
    print: (line: Line | string) => {
      out.push(typeof line === 'string' ? line : line.map((s) => s.t).join(''));
      cls.push(typeof line === 'string' ? '' : line.map((s) => s.c ?? '').join(','));
    },
    clear: () => {
      out.length = 0;
      cls.length = 0;
    },
  });
  const run = async (cmd: string) => {
    const from = out.length;
    await shell.exec(cmd);
    await session.flush();
    return out.slice(from).join('\n');
  };
  return { session, shell, run, out, cls };
}

describe('shell：文件命令', () => {
  it('ls / cd / pwd / cat / tree', async () => {
    const { run, shell } = await setup();
    expect(await run('pwd')).toBe('/project');
    const ls = await run('ls');
    expect(ls).toContain('src/');
    expect(ls).toContain('README.md');
    expect(ls).not.toContain('.env');
    expect(await run('ls -a')).toContain('.env');
    expect(await run('ls -la src')).toMatch(/-rw-r--r--\s+1 alice alice\s+\d+ \d\d:\d\d:\d\d main\.rs/);
    await run('cd src');
    expect(shell.cwd).toBe('/project/src');
    expect(await run('cat lib.rs')).toContain('pub mod auth;');
    await run('cd ../..');
    expect(shell.cwd).toBe('/');
    expect(await run('ls -a')).toContain('.rewind/');
    const tree = await run('tree project');
    expect(tree).toContain('├── src');
    expect(tree).toMatch(/4 个目录，14 个文件/);
    expect(await run('cat nope')).toMatch(/cat: 没有那个文件或目录/);
    expect(await run('frobnicate')).toMatch(/未找到命令/);
  });

  it('echo 重定向、mkdir、mv、cp、rm、通配符', async () => {
    const { run, session } = await setup();
    await run('echo hello world > a.txt');
    await run('echo "second line" >> a.txt');
    expect(await run('cat a.txt')).toBe('hello world\nsecond line');
    await run('mkdir -p tmp/deep/dir && touch tmp/deep/x.rs tmp/deep/y.rs');
    expect(await run('ls tmp/deep')).toBe('dir/  x.rs  y.rs');
    await run('mv a.txt tmp');
    await run('cp -r tmp tmp2');
    expect(await run('cat tmp2/a.txt')).toContain('second line');
    await run('rm tmp/deep/*.rs');
    expect(await run('ls tmp/deep')).toBe('dir/');
    expect(await run('rm tmp')).toMatch(/是一个目录/);
    const before = session.head.value;
    await run('rm -rf tmp tmp2');
    expect(session.head.value - before).toBe(10); // 逐项 unlink / rmdir，而不是一个大操作
    expect(await run('ls')).not.toContain('tmp');
    expect(await run('wc README.md')).toMatch(/README\.md$/);
    expect(await run('grep -n fn src/main.rs')).toMatch(/^\d+:fn main/m);
    expect(await run('head -n 2 Cargo.toml')).toBe('[package]\nname = "orderd"');
    // 每条外部命令是一个独立的子进程
    const comms = Object.values(session.actors.value).map((a) => a.comm);
    for (const c of ['mkdir', 'touch', 'mv', 'cp', 'rm']) expect(comms).toContain(c);
  });
});

describe('shell：时间旅行', () => {
  it('rm -rf 之后 restore；空操作时给出提示', async () => {
    const { run, session } = await setup();
    session.setClockMode('scripted');
    await session.advance(30_000);
    await run('cd /');
    await run('rm -rf project');
    expect(await run('ls')).toBe('notes/  photos/');
    await session.advance(4_000);
    const dry = await run('rewind restore project --at 10s --dry-run');
    expect(dry).toMatch(/预演：恢复到 @\d+ 将会改动 20 项/);
    expect(await run('ls')).toBe('notes/  photos/');
    const res = await run('rewind restore project --at 10s');
    expect(res).toMatch(/已把 \/project 恢复到 @\d+/);
    expect(res).toMatch(/恢复了 15 个文件、5 个目录/);
    expect(await run('ls')).toBe('notes/  photos/  project/');
    expect(session.marks.value).toHaveLength(1);
    expect(session.marks.value[0]).toMatchObject({ kind: 'restore', path: '/project' });
    expect(await run('rewind restore project --at now')).toMatch(/没有需要恢复的/);
  });

  it('cd .rewind/at/<时间> 走进过去：只读、游标跟随', async () => {
    const { run, shell, session } = await setup();
    session.setClockMode('scripted');
    await session.advance(60_000);
    const old = await run('cat README.md');
    await run('echo overwritten > README.md');
    await session.advance(5_000);
    expect(await run('cd /.rewind/at/10s/project')).toMatch(/已进入 .* 的文件系统（seq \d+，.*）· 只读/);
    expect(shell.past).not.toBeNull();
    expect(session.view.value).toBe(shell.past!.seq);
    expect(await run('cat README.md')).toBe(old);
    expect(await run('echo x > README.md')).toMatch(/只读文件系统/);
    expect(await run('rm README.md')).toMatch(/只读文件系统/);
    // 从过去把旧版本拷回现在
    await run('cp README.md /project/README.old.md');
    expect(await run('cd /project')).toBe('已回到现在');
    expect(session.view.value).toBeNull();
    expect(await run('cat README.md')).toBe('overwritten');
    expect(await run('cat README.old.md')).toBe(old);
    expect(await run('cat /.rewind/at/10s/project/README.md')).toBe(old);
    expect(await run('ls /.rewind')).toBe('at/  endpoint  log  status');
    expect(await run('cat /.rewind/status')).toContain('去重率');
  });

  it('rewind log / versions / diff / actors / undo / run / guard / tag', async () => {
    const { run, session } = await setup();
    expect(await run('rewind status')).toMatch(/文件 18 · 目录 \d+ · 版本 \d+/);
    expect(await run('rewind log -n 3').then((t) => t.split('\n').length)).toBe(3);
    expect(await run('rewind log src/auth.rs')).toMatch(/vim\[\d+\]\s+write\s+\/project\/src\/auth\.rs/);
    expect(await run('rewind versions src/main.rs')).toMatch(/inode \d+ · \d+ 个版本/);
    const head = session.head.value;
    await run('rewind tag clean');
    await run('rewind run --name risky -- rm -rf docs');
    expect(await run('ls')).not.toContain('docs/');
    await run('echo "// by alice" >> src/lib.rs');
    expect(await run(`rewind diff @${head}`)).toMatch(/- \/project\/docs\//);
    expect(await run(`rewind diff @${head} src/lib.rs`)).toContain('+// by alice');
    expect(await run('rewind actors')).toMatch(/rm（risky）/);
    const undo = await run('rewind undo --actor risky');
    expect(undo).toMatch(/已撤销 rm\[\d+\] 及其子进程的 3 个操作/);
    expect(undo).toContain('其它进程做的修改原样保留');
    expect(await run('ls')).toContain('docs/');
    expect(await run('cat src/lib.rs')).toContain('// by alice');
    expect(await run('rewind diff clean')).toMatch(/~ \/project\/src\/lib\.rs/);
    expect(await run('rewind guard status')).toContain('没有告警');
    expect(await run('rewind guard mode alert')).toContain('alert');
    expect(await run('rewind cat README.md --at clean')).toContain('# orderd');
    expect(await run('rewind restore')).toMatch(/用法/);
    expect(await run('rewind bogus')).toMatch(/未知子命令/);
  });
});

describe('shell：Tab 补全', () => {
  it('命令、子命令、路径', async () => {
    const { shell } = await setup();
    expect((await shell.complete('rew')).line).toBe('rewind ');
    expect((await shell.complete('rewind re')).line).toBe('rewind restore ');
    expect((await shell.complete('cat RE')).line).toBe('cat README.md ');
    expect((await shell.complete('cd s')).line).toBe('cd src/');
    expect((await shell.complete('cat src/')).options).toEqual(['auth.rs', 'config.rs', 'db.rs', 'lib.rs', 'main.rs']);
    expect((await shell.complete('cat src/m')).line).toBe('cat src/main.rs ');
    expect((await shell.complete('cd /.rew')).line).toBe('cd /.rewind/');
    expect((await shell.complete('cd /.rewind/a')).line).toBe('cd /.rewind/at/');
    expect((await shell.complete('rewind guard mode f')).line).toBe('rewind guard mode freeze ');
    expect((await shell.complete('c')).options).toEqual(['cd', 'cat', 'cp', 'clear']);
  });
});

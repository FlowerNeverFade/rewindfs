/**
 * 模拟终端背后的 shell：把命令行翻译成 `session.call()`。
 * 支持常用文件命令、`rewind …` 全部子命令（语法见 SPEC 第 6 节），以及时间机器目录
 * `/.rewind/at/<when>/…` —— 可以直接 `cd` 进“过去”，用普通的 ls / cat 看历史。
 * 这里只有逻辑，不含任何 DOM；界面在 sections/playground/Terminal.tsx。
 */
import type { Actor, Attr, Change, Op, Seq, TreeEntry } from '../api/types';
import { RewindError } from '../api/types';
import { fromBase64, entropy } from '../lib/bytes';
import { diffLines, toHunks } from '../lib/diff';
import { basename, dirname, fmtAgo, fmtBytes, fmtClock, fmtDateTime, fmtMode, fmtRatio, joinPath, kindClass, normPath, isLoginSession, loginLabel } from '../lib/format';
import type { Session } from './session';

export interface Span {
  t: string;
  /** 颜色 / 样式类：err ok warn past actor rw dim b add del mod */
  c?: string;
}
export type Line = Span[];

export interface ShellIO {
  print(line: Line | string, cls?: string): void;
  clear(): void;
}

type Loc =
  | { v: 'real'; path: string; at: Seq | null; lit?: string }
  | { v: 'vdir'; which: 'rewind' | 'at' }
  | { v: 'vfile'; which: 'status' | 'log' | 'endpoint' };

const STRERROR: Record<string, string> = {
  ENOENT: '没有那个文件或目录',
  EEXIST: '文件已存在',
  ENOTDIR: '不是目录',
  EISDIR: '是一个目录',
  ENOTEMPTY: '目录非空',
  EINVAL: '无效的参数',
  EROFS: '只读文件系统',
  EPERM: '不允许的操作',
  ENOSPC: '设备上没有空间',
  EIO: '输入/输出错误',
  ESTALE: '这段历史已被回收',
  ENAMETOOLONG: '文件名过长',
};

class ShellError extends Error {}

export const COMMANDS = [
  'ls', 'cd', 'pwd', 'cat', 'echo', 'touch', 'mkdir', 'rm', 'mv', 'cp', 'tree', 'stat', 'head', 'tail', 'wc', 'grep',
  'clear', 'help', 'history', 'whoami', 'date', 'rewind',
];
const REWIND_SUBS = ['status', 'log', 'versions', 'diff', 'cat', 'restore', 'undo', 'run', 'actors', 'guard', 'tag', 'tags', 'gc', 'fsck', 'help'];
const GUARD_SUBS = ['status', 'release', 'rollback', 'mode'];
const GUARD_MODES = ['off', 'alert', 'freeze', 'rollback'];

interface Token {
  text: string;
  quoted: boolean;
  op?: boolean;
}

function tokenize(line: string): Token[] {
  const out: Token[] = [];
  let cur = '';
  let quoted = false;
  let has = false;
  const push = () => {
    if (has) out.push({ text: cur, quoted });
    cur = '';
    quoted = false;
    has = false;
  };
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "'" || ch === '"') {
      const end = line.indexOf(ch, i + 1);
      if (end < 0) throw new ShellError(`语法错误：引号 ${ch} 没有闭合`);
      cur += line.slice(i + 1, end);
      quoted = true;
      has = true;
      i = end;
    } else if (ch === '\\' && i + 1 < line.length) {
      cur += line[++i];
      has = true;
    } else if (ch === ' ' || ch === '\t') push();
    else if (ch === '#' && !has) break;
    else if (ch === ';' || ch === '|' || ch === '>' || ch === '&') {
      push();
      let op = ch;
      if ((ch === '>' || ch === '&' || ch === '|') && line[i + 1] === ch) {
        op += ch;
        i++;
      }
      out.push({ text: op, quoted: false, op: true });
    } else {
      cur += ch;
      has = true;
    }
  }
  push();
  return out;
}

const s = (t: string, c?: string): Span => ({ t, c });
const pad = (t: string, w: number) => t + ' '.repeat(Math.max(0, w - strWidth(t)));
const padL = (t: string, w: number) => ' '.repeat(Math.max(0, w - strWidth(t))) + t;
/** 等宽显示宽度：CJK 字符算 2 列。 */
function strWidth(t: string): number {
  let w = 0;
  for (const ch of t) w += ch.codePointAt(0)! > 0x2e7f ? 2 : 1;
  return w;
}

export class Shell {
  /** 模拟驱动从示例工程里开始；真实挂载点里未必有 /project，从根目录开始 */
  cwd: string;
  history: string[] = [];
  /** 进入 /.rewind/at/<lit> 时把它解析出的 seq 钉住，在里面的整个期间保持不变 */
  private pinned: { lit: string; seq: Seq } | null = null;

  constructor(
    private readonly session: Session,
    private readonly io: ShellIO,
  ) {
    this.cwd = this.home;
  }

  private get home(): string {
    return this.session.sim ? '/project' : '/';
  }

  /** 当前是否身处“过去”（时间机器目录里） */
  get past(): { lit: string; seq: Seq } | null {
    return this.pinned && this.cwd.startsWith(`/.rewind/at/${this.pinned.lit}`) ? this.pinned : null;
  }

  reset() {
    this.cwd = this.home;
    this.pinned = null;
  }

  // ------------------------------------------------------------------ 执行
  async exec(line: string): Promise<void> {
    const trimmed = line.trim();
    if (!trimmed) return;
    if (this.history[this.history.length - 1] !== trimmed) this.history.push(trimmed);
    let tokens: Token[];
    try {
      tokens = tokenize(trimmed);
    } catch (e) {
      this.err((e as Error).message);
      return;
    }
    // 按 ; 与 && 切成若干条命令
    const cmds: { toks: Token[]; and: boolean }[] = [];
    let cur: Token[] = [];
    let and = false;
    for (const t of tokens) {
      if (t.op && (t.text === ';' || t.text === '&&')) {
        cmds.push({ toks: cur, and });
        cur = [];
        and = t.text === '&&';
      } else cur.push(t);
    }
    cmds.push({ toks: cur, and });
    let ok = true;
    for (const c of cmds) {
      if (!c.toks.length) continue;
      if (c.and && !ok) break;
      if (this.session.scripted) await this.session.advance(40);
      ok = await this.run(c.toks, trimmed);
    }
  }

  private async run(toks: Token[], raw: string): Promise<boolean> {
    try {
      if (toks.some((t) => t.op && (t.text === '|' || t.text === '||' || t.text === '&'))) {
        throw new ShellError('演示终端不支持管道与后台任务（| & ||）');
      }
      // 重定向
      let redirect: { path: string; append: boolean } | null = null;
      const ri = toks.findIndex((t) => t.op && (t.text === '>' || t.text === '>>'));
      if (ri >= 0) {
        const target = toks[ri + 1];
        if (!target || target.op) throw new ShellError('语法错误：重定向缺少目标文件');
        redirect = { path: target.text, append: toks[ri].text === '>>' };
        toks = [...toks.slice(0, ri), ...toks.slice(ri + 2)];
      }
      const name = toks[0]?.text;
      if (!name) return true;
      const args = await this.expand(toks.slice(1));
      const fn = this.builtins[name];
      if (!fn) throw new ShellError(`${name}: 未找到命令（输入 help 查看可用命令）`);
      if (!this.session.sim && (redirect || ['touch', 'mkdir', 'rm', 'mv', 'cp'].includes(name) || (name === 'rewind' && args[0] === 'run'))) {
        throw new ShellError(`${name}: 这里连接的是真实挂载的文件系统——文件操作请在挂载点里用真正的 shell 进行，这里会实时显示`);
      }
      if (redirect && name !== 'echo' && name !== 'cat') throw new ShellError('演示终端只支持 echo … > 文件 与 cat … > 文件');
      await fn.call(this, args, { raw, redirect });
      return true;
    } catch (e) {
      const name = toks[0]?.text ?? '';
      if (e instanceof ShellError) this.err(e.message);
      else if (e instanceof RewindError) this.err(`${name}: ${this.strerror(e)}`);
      else this.err(`${name}: ${(e as Error).message}`);
      return false;
    }
  }

  private strerror(e: RewindError): string {
    const base = STRERROR[e.code] ?? e.code;
    if (e.code === 'EROFS' && /frozen/.test(e.message)) return `${base}（${e.message}）`;
    if (e.code === 'EINVAL' || e.code === 'ESTALE') return e.message && e.message !== e.code ? `${base}：${e.message}` : base;
    return base;
  }

  private err(msg: string) {
    this.io.print([s(msg, 'err')]);
  }

  // ------------------------------------------------------------------ 路径
  private abs(arg: string): string {
    if (arg === '~' || arg.startsWith('~/')) arg = '/' + arg.slice(2);
    return normPath(arg.startsWith('/') ? arg : `${this.cwd}/${arg}`);
  }

  private async whenSeq(lit: string): Promise<Seq> {
    if (this.pinned && this.pinned.lit === lit && this.past) return this.pinned.seq;
    return (await this.session.call('resolve', { when: lit })).seq;
  }

  private async loc(arg: string): Promise<Loc> {
    const abs = this.abs(arg);
    if (abs !== '/.rewind' && !abs.startsWith('/.rewind/')) return { v: 'real', path: abs, at: null };
    const parts = abs.split('/').filter(Boolean);
    if (parts.length === 1) return { v: 'vdir', which: 'rewind' };
    if (parts[1] === 'at') {
      if (parts.length === 2) return { v: 'vdir', which: 'at' };
      const lit = parts[2];
      return { v: 'real', path: '/' + parts.slice(3).join('/'), at: await this.whenSeq(lit), lit };
    }
    if (parts.length === 2 && (parts[1] === 'status' || parts[1] === 'log' || parts[1] === 'endpoint')) return { v: 'vfile', which: parts[1] };
    throw new RewindError('ENOENT');
  }

  private async real(arg: string, cmd: string): Promise<{ path: string; at: Seq | null }> {
    const l = await this.loc(arg);
    if (l.v !== 'real') throw new ShellError(`${cmd}: ${arg}: 这是 RewindFS 的虚拟文件`);
    return l;
  }

  /** 要写入的路径：必须在“现在”。 */
  private async writable(arg: string, cmd: string): Promise<string> {
    const l = await this.loc(arg);
    if (l.v !== 'real' || l.at != null) throw new ShellError(`${cmd}: ${arg}: 只读文件系统（.rewind 下是历史视图，改不了过去）`);
    return l.path;
  }

  private async statOf(l: { path: string; at: Seq | null }): Promise<Attr | null> {
    const r = await this.session.call('stat', { path: l.path, at: l.at ?? undefined });
    return r.exists ? r.attr! : null;
  }

  private async list(l: { path: string; at: Seq | null }): Promise<TreeEntry[]> {
    return (await this.session.call('tree', { path: l.path, at: l.at ?? undefined })).entries;
  }

  /** 通配符展开（只处理最后一段里的 * 和 ?）。 */
  private async expand(toks: Token[]): Promise<string[]> {
    const out: string[] = [];
    for (const t of toks) {
      if (t.quoted || !/[*?]/.test(t.text) || t.text.startsWith('-')) {
        out.push(t.text);
        continue;
      }
      const slash = t.text.lastIndexOf('/');
      const dir = slash >= 0 ? t.text.slice(0, slash) || '/' : '.';
      const pat = t.text.slice(slash + 1);
      const re = new RegExp('^' + pat.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$');
      try {
        const l = await this.loc(dir);
        if (l.v !== 'real') throw new Error();
        const names = (await this.list(l))
          .map((e) => e.name)
          .filter((n) => re.test(n) && (pat.startsWith('.') || !n.startsWith('.')));
        if (names.length) out.push(...names.map((n) => (slash >= 0 ? joinPath(dir === '/' ? '' : dir, n) : n)));
        else out.push(t.text);
      } catch {
        out.push(t.text);
      }
    }
    return out;
  }

  private flags(args: string[], known: string): { flags: Set<string>; rest: string[] } {
    const flags = new Set<string>();
    const rest: string[] = [];
    let stop = false;
    for (const a of args) {
      if (!stop && a === '--') stop = true;
      else if (!stop && /^-[a-zA-Z]+$/.test(a)) {
        for (const ch of a.slice(1)) {
          if (!known.includes(ch)) throw new ShellError(`无效选项 -- '${ch}'`);
          flags.add(ch);
        }
      } else rest.push(a);
    }
    return { flags, rest };
  }

  private actorLabel(a: Actor | undefined): string {
    if (!a) return '?';
    if (isLoginSession(a)) return loginLabel(a.comm);
    return a.id === 0 ? 'rewindfs' : `${a.comm}[${a.pid}]`;
  }

  // ------------------------------------------------------------------ 内建命令
  private builtins: Record<string, (args: string[], ctx: { raw: string; redirect: { path: string; append: boolean } | null }) => Promise<void>> = {
    help: async (args) => {
      if (args[0] === 'rewind') return this.rewindHelp();
      const row = (cmd: string, desc: string) => this.io.print([s('  ' + pad(cmd, 30), 'b'), s(desc, 'dim')]);
      this.io.print([s('文件命令', 'rw')]);
      row('ls [-la] [路径]', '列目录');
      row('cd / pwd / tree [路径]', '切换目录 / 当前目录 / 目录树');
      row('cat / head / tail / wc / grep', '看文件内容');
      row('echo 文本 > 文件   >> 追加', '写文件（每次写入都会成为一个新版本）');
      row('touch / mkdir [-p] / stat', '新建 / 查看属性');
      row('rm [-rf] / mv / cp [-r]', '删除 / 移动 / 复制（支持 * 通配）');
      this.io.print([s('时间旅行', 'rw')]);
      row('rewind status', '容量、去重率、版本数');
      row('rewind log [路径] [-n 20]', '谁在什么时候做了什么');
      row('rewind versions <文件>', '一个文件的全部版本');
      row('rewind diff <时间> [路径]', '从那时到现在改了什么');
      row('rewind restore <路径> --at <时间>', '把文件 / 目录恢复到那一刻');
      row('rewind undo --actor <PID>', '只撤销某个进程做的事');
      row('rewind actors / guard status', '进程视角 / Guardian 状态');
      row('cd .rewind/at/5m', '直接走进五分钟前的文件系统（只读）');
      this.io.print([s('时间的写法：10s  5m  2h  @120（seq）  16:00:00  标签名。更多：help rewind。Tab 补全，↑↓ 翻历史。', 'dim')]);
    },

    pwd: async () => this.io.print(this.cwd),
    whoami: async () => this.io.print(this.session.sim ? 'alice' : 'rewind（仪表盘：这里发起的恢复 / 撤销记在守护进程名下）'),
    date: async () => this.io.print(fmtDateTime(this.session.now.value)),
    clear: async () => this.io.clear(),
    history: async () => this.history.forEach((h, i) => this.io.print([s(padL(String(i + 1), 4) + '  ', 'dim'), s(h)])),

    cd: async (args) => {
      const target = args[0] ?? '/';
      const l = await this.loc(target);
      const abs = this.abs(target);
      if (l.v === 'vfile') throw new ShellError(`cd: ${target}: 不是目录`);
      if (l.v === 'real') {
        const attr = await this.statOf(l);
        if (!attr) throw new ShellError(`cd: ${target}: 没有那个文件或目录`);
        if (attr.kind !== 'dir') throw new ShellError(`cd: ${target}: 不是目录`);
      }
      const was = this.past;
      this.cwd = abs;
      if (l.v === 'real' && l.at != null && l.lit) {
        if (!was || was.lit !== l.lit) {
          this.pinned = { lit: l.lit, seq: l.at };
          const t = this.session.timeOf(l.at);
          this.io.print([
            s('◀◀ ', 'past'),
            s(`已进入 ${fmtAgo(t, this.session.now.value)} 的文件系统`, 'past'),
            s(`（seq ${l.at}，${fmtClock(t)}）· 只读`, 'dim'),
          ]);
        }
        this.session.setView(l.at);
      } else if (was) {
        this.pinned = null;
        this.session.setView(null);
        this.io.print([s('已回到现在', 'dim')]);
      }
    },

    ls: async (args) => {
      const { flags, rest } = this.flags(args, 'laFh1');
      const targets = rest.length ? rest : ['.'];
      const long = flags.has('l');
      const all = flags.has('a');
      for (const [i, t] of targets.entries()) {
        const l = await this.loc(t);
        if (targets.length > 1) this.io.print([s((i ? '\n' : '') + t + ':', 'dim')]);
        if (l.v === 'vfile') {
          this.io.print(basename(this.abs(t)));
          continue;
        }
        if (l.v === 'vdir') {
          if (l.which === 'rewind') this.io.print([s('at/', 'past'), s('  endpoint  log  status')]);
          else {
            const tags = (await this.session.call('tags', {})).tags.map((x) => x.name + '/');
            const head = this.session.head.value;
            this.io.print([s(['10s/', '1m/', '5m/', `@${head}/`, ...tags].join('  '), 'past')]);
            this.io.print([s('任意时间点都可以：.rewind/at/<时间>，如 30s、5m、@120、16:00:00、标签名', 'dim')]);
          }
          continue;
        }
        const attr = await this.statOf(l);
        if (!attr) throw new ShellError(`ls: 无法访问 '${t}': 没有那个文件或目录`);
        let entries: TreeEntry[];
        if (attr.kind === 'dir') {
          entries = (await this.list(l)).filter((e) => all || !e.name.startsWith('.'));
          if (all && l.path === '/' && l.at == null) entries = [{ name: '.rewind', attr: { ...attr, kind: 'dir', mode: 0o555, versions: 0 } }, ...entries];
        } else entries = [{ name: basename(l.path), attr }];
        if (long) {
          if (attr.kind === 'dir') this.io.print([s(`总计 ${entries.length}`, 'dim')]);
          const sizeW = Math.max(...entries.map((e) => String(e.attr.size).length), 1);
          for (const e of entries) {
            const a = e.attr;
            this.io.print([
              s(`${fmtMode(a.mode, a.kind)} ${padL(String(a.nlink), 2)} alice alice ${padL(String(a.size), sizeW)} ${fmtClock(a.mtime_ms)} `, 'dim'),
              a.kind === 'dir' ? s(e.name + '/', e.name === '.rewind' ? 'past' : 'b') : s(e.name),
            ]);
          }
        } else if (entries.length) {
          const line: Span[] = [];
          for (const e of entries) {
            if (line.length) line.push(s('  '));
            line.push(e.attr.kind === 'dir' ? s(e.name + '/', e.name === '.rewind' ? 'past' : 'b') : s(e.name));
          }
          this.io.print(line);
        }
      }
    },

    tree: async (args) => {
      const target = args[0] ?? '.';
      const l = await this.real(target, 'tree');
      const attr = await this.statOf(l);
      if (!attr) throw new ShellError(`tree: ${target}: 没有那个文件或目录`);
      this.io.print([s(target === '.' ? '.' : target, 'b')]);
      let dirs = 0;
      let files = 0;
      let lines = 0;
      const walk = async (path: string, prefix: string) => {
        const entries = (await this.list({ path, at: l.at })).filter((e) => !e.name.startsWith('.'));
        for (const [i, e] of entries.entries()) {
          if (++lines > 300) return;
          const last = i === entries.length - 1;
          const isDir = e.attr.kind === 'dir';
          this.io.print([s(prefix + (last ? '└── ' : '├── '), 'dim'), isDir ? s(e.name, 'b') : s(e.name)]);
          if (isDir) {
            dirs++;
            await walk(joinPath(path, e.name), prefix + (last ? '    ' : '│   '));
          } else files++;
        }
      };
      if (attr.kind === 'dir') await walk(l.path, '');
      this.io.print([s(`\n${dirs} 个目录，${files} 个文件`, 'dim')]);
    },

    cat: async (args, ctx) => {
      if (!args.length) throw new ShellError('cat: 缺少文件名');
      let collected = '';
      for (const a of args) {
        const l = await this.loc(a);
        if (l.v === 'vdir') throw new ShellError(`cat: ${a}: 是一个目录`);
        if (l.v === 'vfile') {
          if (l.which === 'status') await this.rewindStatus();
          else if (l.which === 'log') await this.rewindLog(['-n', '20']);
          else this.io.print(this.session.kind === 'live' ? `${location.origin}/api` : `${this.session.kind}://in-browser`);
          continue;
        }
        const r = await this.readAll(l);
        if (ctx.redirect) {
          collected += r.text ?? '';
          continue;
        }
        this.printContent(r);
      }
      if (ctx.redirect) await this.writeFile(ctx.redirect, collected);
    },

    head: async (args) => this.headTail(args, 'head'),
    tail: async (args) => this.headTail(args, 'tail'),

    wc: async (args) => {
      const { rest } = this.flags(args, 'lwc');
      if (!rest.length) throw new ShellError('wc: 缺少文件名');
      for (const a of rest) {
        const r = await this.readAll(await this.real(a, 'wc'));
        const text = r.text ?? '';
        const lines = (text.match(/\n/g) ?? []).length;
        const words = text.split(/\s+/).filter(Boolean).length;
        this.io.print(`${padL(String(lines), 6)} ${padL(String(words), 6)} ${padL(String(r.size), 7)} ${a}`);
      }
    },

    grep: async (args) => {
      const { flags, rest } = this.flags(args, 'in');
      if (rest.length < 2) throw new ShellError('用法：grep [-i] [-n] <模式> <文件>…');
      let re: RegExp;
      try {
        re = new RegExp(rest[0], flags.has('i') ? 'gi' : 'g');
      } catch {
        re = new RegExp(rest[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags.has('i') ? 'gi' : 'g');
      }
      let hits = 0;
      for (const a of rest.slice(1)) {
        const r = await this.readAll(await this.real(a, 'grep'));
        (r.text ?? '').split('\n').forEach((line, i) => {
          re.lastIndex = 0;
          if (!re.test(line) || hits > 200) return;
          hits++;
          const out: Span[] = [];
          if (rest.length > 2) out.push(s(a + ':', 'actor'));
          if (flags.has('n')) out.push(s(`${i + 1}:`, 'dim'));
          let last = 0;
          re.lastIndex = 0;
          for (let m = re.exec(line); m && m[0]; m = re.exec(line)) {
            out.push(s(line.slice(last, m.index)), s(m[0], 'rw'));
            last = m.index + m[0].length;
          }
          out.push(s(line.slice(last)));
          this.io.print(out);
        });
      }
    },

    stat: async (args) => {
      if (!args.length) throw new ShellError('stat: 缺少文件名');
      for (const a of args) {
        const l = await this.real(a, 'stat');
        const attr = await this.statOf(l);
        if (!attr) throw new ShellError(`stat: 无法获取 '${a}' 的文件状态: 没有那个文件或目录`);
        this.io.print([s('  文件：', 'dim'), s(l.path, 'b')]);
        this.io.print([s('  大小：', 'dim'), s(`${attr.size}`), s('    类型：', 'dim'), s(attr.kind), s('    Inode：', 'dim'), s(String(attr.ino))]);
        this.io.print([s('  权限：', 'dim'), s(`${fmtMode(attr.mode, attr.kind)} (0${attr.mode.toString(8)})`), s('    硬链接：', 'dim'), s(String(attr.nlink))]);
        this.io.print([s('  修改：', 'dim'), s(fmtDateTime(attr.mtime_ms))]);
        this.io.print([s('  版本：', 'dim'), s(`${attr.versions}`, 'rw'), s('（rewind versions 查看）', 'dim')]);
      }
    },

    echo: async (args, ctx) => {
      let nl = true;
      if (args[0] === '-n') {
        nl = false;
        args = args.slice(1);
      }
      const text = args.join(' ');
      if (!ctx.redirect) return this.io.print(text);
      await this.writeFile(ctx.redirect, text + (nl ? '\n' : ''));
    },

    touch: async (args, ctx) => {
      if (!args.length) throw new ShellError('touch: 缺少文件操作数');
      let actor: number | null = null;
      for (const a of args) {
        const path = await this.writable(a, 'touch');
        if (await this.statOf({ path, at: null })) continue;
        actor ??= await this.session.spawn('touch', ctx.raw);
        await this.session.call('fs.write', { path, text: '', actor });
      }
    },

    mkdir: async (args, ctx) => {
      const { flags, rest } = this.flags(args, 'p');
      if (!rest.length) throw new ShellError('mkdir: 缺少操作数');
      const actor = await this.session.spawn('mkdir', ctx.raw);
      for (const a of rest) {
        const path = await this.writable(a, 'mkdir');
        try {
          await this.session.call('fs.mkdir', { path, parents: flags.has('p'), actor });
        } catch (e) {
          if (e instanceof RewindError && e.code !== 'EROFS') throw new ShellError(`mkdir: 无法创建目录 '${a}': ${this.strerror(e)}`);
          throw e;
        }
      }
    },

    rm: async (args, ctx) => {
      const { flags, rest } = this.flags(args, 'rRf');
      const recursive = flags.has('r') || flags.has('R');
      const force = flags.has('f');
      if (!rest.length) {
        if (force) return;
        throw new ShellError('rm: 缺少操作数');
      }
      let actor: number | null = null;
      let removed = 0;
      // 与真实的 rm 一样：递归时逐个 unlink / rmdir，所以时间轴上会出现一长串删除
      const rmTree = async (path: string, attr: Attr) => {
        if (attr.kind === 'dir') {
          for (const e of await this.list({ path, at: null })) await rmTree(joinPath(path, e.name), e.attr);
        }
        if (this.session.scripted) await this.session.advance(8);
        // 目录此时已经空了；内核要求删目录必须带 recursive
        await this.session.call('fs.rm', { path, recursive: attr.kind === 'dir', actor: actor! });
        removed++;
      };
      for (const a of rest) {
        const path = await this.writable(a, 'rm');
        if (path === '/') throw new ShellError("rm: 在 '/' 上递归操作十分危险（即使是 RewindFS 也不建议）");
        const attr = await this.statOf({ path, at: null });
        if (!attr) {
          if (force) continue;
          throw new ShellError(`rm: 无法删除 '${a}': 没有那个文件或目录`);
        }
        if (attr.kind === 'dir' && !recursive) throw new ShellError(`rm: 无法删除 '${a}': 是一个目录`);
        actor ??= await this.session.spawn('rm', ctx.raw);
        await rmTree(path, attr);
      }
      if (removed > 1) this.lastBulk = { removed, actor: actor! };
    },

    mv: async (args, ctx) => {
      if (args.length < 2) throw new ShellError('mv: 缺少目标操作数');
      const dstArg = args[args.length - 1];
      const dst = await this.writable(dstArg, 'mv');
      const dstAttr = await this.statOf({ path: dst, at: null });
      if (args.length > 2 && dstAttr?.kind !== 'dir') throw new ShellError(`mv: 目标 '${dstArg}' 不是目录`);
      const actor = await this.session.spawn('mv', ctx.raw);
      for (const a of args.slice(0, -1)) {
        const from = await this.writable(a, 'mv');
        const to = dstAttr?.kind === 'dir' ? joinPath(dst, basename(from)) : dst;
        try {
          await this.session.call('fs.mv', { from, to, actor });
        } catch (e) {
          if (e instanceof RewindError && e.code !== 'EROFS') throw new ShellError(`mv: 无法移动 '${a}' 到 '${dstArg}': ${this.strerror(e)}`);
          throw e;
        }
      }
    },

    cp: async (args, ctx) => {
      const { flags, rest } = this.flags(args, 'rRa');
      const recursive = flags.has('r') || flags.has('R') || flags.has('a');
      if (rest.length < 2) throw new ShellError('cp: 缺少目标操作数');
      const dstArg = rest[rest.length - 1];
      const dst = await this.writable(dstArg, 'cp');
      const dstAttr = await this.statOf({ path: dst, at: null });
      if (rest.length > 2 && dstAttr?.kind !== 'dir') throw new ShellError(`cp: 目标 '${dstArg}' 不是目录`);
      const actor = await this.session.spawn('cp', ctx.raw);
      const copy = async (src: { path: string; at: Seq | null }, attr: Attr, to: string) => {
        if (attr.kind === 'dir') {
          if (!(await this.statOf({ path: to, at: null }))) await this.session.call('fs.mkdir', { path: to, actor });
          for (const e of await this.list(src)) await copy({ path: joinPath(src.path, e.name), at: src.at }, e.attr, joinPath(to, e.name));
          return;
        }
        const r = await this.readAll(src);
        await this.session.call('fs.write', r.text != null ? { path: to, text: r.text, actor } : { path: to, base64: r.base64!, actor });
      };
      for (const a of rest.slice(0, -1)) {
        // 源可以在“过去”：cp .rewind/at/5m/a.txt ./a.txt 就是手动捞回旧版本
        const src = await this.real(a, 'cp');
        const attr = await this.statOf(src);
        if (!attr) throw new ShellError(`cp: 无法获取 '${a}' 的文件状态: 没有那个文件或目录`);
        if (attr.kind === 'dir' && !recursive) throw new ShellError(`cp: 未指定 -r；略过目录 '${a}'`);
        await copy(src, attr, dstAttr?.kind === 'dir' ? joinPath(dst, basename(src.path)) : dst);
      }
    },

    rewind: async (args, ctx) => {
      const sub = args[0];
      const rest = args.slice(1);
      switch (sub) {
        case undefined:
        case 'help':
        case '--help':
          return this.rewindHelp();
        case 'status':
          return this.rewindStatus();
        case 'log':
          return this.rewindLog(rest);
        case 'versions':
          return this.rewindVersions(rest);
        case 'diff':
          return this.rewindDiff(rest);
        case 'cat':
          return this.rewindCat(rest);
        case 'restore':
          return this.rewindRestore(rest);
        case 'undo':
          return this.rewindUndo(rest);
        case 'run':
          return this.rewindRun(rest, ctx.raw);
        case 'actors':
          return this.rewindActors();
        case 'guard':
          return this.rewindGuard(rest);
        case 'tag':
          return this.rewindTag(rest);
        case 'tags': {
          const { tags } = await this.session.call('tags', {});
          if (!tags.length) return this.io.print([s('还没有标签。rewind tag <名字> 给现在起个名字。', 'dim')]);
          for (const t of tags) this.io.print([s(pad(t.name, 20), 'past'), s(`@${t.seq}  ${fmtDateTime(t.time_ms)}`, 'dim')]);
          return;
        }
        case 'gc':
          return this.rewindGc(rest);
        case 'fsck': {
          const r = await this.session.call('fsck', { data: true });
          this.io.print([
            s(r.ok ? '自检通过' : '自检发现问题', r.ok ? 'ok' : 'err'),
            s(`  ${r.inodes} 个 inode，${r.versions} 个版本，逐块校验了 ${r.chunks_checked} 个数据块`, 'dim'),
          ]);
          for (const e of r.errors.slice(0, 8)) this.io.print([s(`  ${e}`, 'err')]);
          if (r.errors.length > 8) this.io.print([s(`  … 以及另外 ${r.errors.length - 8} 处`, 'dim')]);
          return;
        }
        case 'mount':
          throw new ShellError(`rewind ${sub}: 这个命令用于真实挂载的文件系统，浏览器演示里用不上`);
        default:
          throw new ShellError(`rewind: 未知子命令 '${sub}'（rewind help 查看全部）`);
      }
    },
  };

  /** 最近一次批量删除（给界面做提示用） */
  lastBulk: { removed: number; actor: number } | null = null;

  // ------------------------------------------------------------------ 读写辅助
  private async readAll(l: { path: string; at: Seq | null }): Promise<{ text?: string; base64?: string; size: number; binary: boolean }> {
    const first = await this.session.call('read', { path: l.path, at: l.at ?? undefined, length: 1 << 20 });
    if (first.eof) return { text: first.text, base64: first.base64, size: first.size, binary: first.binary };
    // 超过 1 MiB：终端里只取开头
    return { text: first.text, base64: first.base64, size: first.size, binary: first.binary };
  }

  private printContent(r: { text?: string; base64?: string; size: number; binary: boolean }) {
    if (r.binary || r.text == null) {
      const bytes = fromBase64(r.base64 ?? '');
      const h = entropy(bytes);
      for (let off = 0; off < Math.min(bytes.length, 96); off += 16) {
        const row = bytes.subarray(off, off + 16);
        const hex = [...row].map((b) => b.toString(16).padStart(2, '0')).join(' ');
        const asc = [...row].map((b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : '.')).join('');
        this.io.print([s(off.toString(16).padStart(6, '0') + '  ', 'dim'), s(pad(hex, 49)), s(asc, 'dim')]);
      }
      this.io.print([s(`（二进制内容，共 ${fmtBytes(r.size)}，熵 ${h.toFixed(2)} bit/byte${h > 7.2 ? ' —— 看起来像密文' : ''}）`, h > 7.2 ? 'err' : 'dim')]);
      return;
    }
    const lines = r.text.replace(/\n$/, '').split('\n');
    const shown = lines.slice(0, 400);
    for (const line of shown) this.io.print(line);
    if (lines.length > shown.length) this.io.print([s(`… 还有 ${lines.length - shown.length} 行（文件查看器里可以看完整内容）`, 'dim')]);
  }

  private async writeFile(redirect: { path: string; append: boolean }, text: string) {
    const path = await this.writable(redirect.path, 'bash');
    await this.session.call('fs.write', { path, text, append: redirect.append, actor: this.session.shellActor.value });
  }

  private async headTail(args: string[], which: 'head' | 'tail') {
    let n = 10;
    const files: string[] = [];
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '-n') n = parseInt(args[++i] ?? '10', 10);
      else if (/^-\d+$/.test(args[i])) n = parseInt(args[i].slice(1), 10);
      else files.push(args[i]);
    }
    if (!files.length) throw new ShellError(`${which}: 缺少文件名`);
    for (const a of files) {
      const r = await this.readAll(await this.real(a, which));
      if (r.text == null) throw new ShellError(`${which}: ${a}: 二进制文件`);
      const lines = r.text.replace(/\n$/, '').split('\n');
      for (const line of which === 'head' ? lines.slice(0, n) : lines.slice(-n)) this.io.print(line);
    }
  }

  // ------------------------------------------------------------------ rewind 子命令
  private rewindHelp() {
    const row = (cmd: string, desc: string) => this.io.print([s('  ' + pad(cmd, 46), 'b'), s(desc, 'dim')]);
    this.io.print([s('rewind —— 给文件系统一颗后悔药', 'rw')]);
    row('rewind status', '容量、去重率、压缩率、版本数');
    row('rewind log [路径] [-n 50] [--actor PID] [--since 10m]', '操作日志');
    row('rewind versions <文件>', '一个文件的全部版本');
    row('rewind diff <时间> [<时间2>] [路径]', '两个时刻之间改了什么；给文件则显示内容差异');
    row('rewind cat <文件> --at <时间>', '读取旧版本');
    row('rewind restore <路径> --at <时间> [--dry-run]', '把文件或整个目录恢复到那一刻');
    row('rewind undo --actor <PID> [--since <时间>] [--dry-run]', '只撤销某个进程（及其子进程）的改动');
    row('rewind run [--name 名字] -- <命令…>', '把一条命令作为“可撤销会话”运行');
    row('rewind actors', '进程视角：谁改了什么');
    row('rewind guard status | release <id> | rollback <id> | mode <模式>', 'Guardian');
    row('rewind tag <名字>  /  rewind tags', '给现在起个名字，之后可以当时间用');
    row('rewind gc --keep 7d [--dry-run]', '回收更早的历史');
    this.io.print([s('时间的写法：10s 5m 2h 1d（往前）· @120（seq）· 16:00:00 · 2026-12-01T16:00:00 · 标签名 · now', 'dim')]);
  }

  private async rewindStatus() {
    const [info, st, g] = await Promise.all([
      this.session.call('info', {}),
      this.session.call('stats', {}),
      this.session.call('guardian.status', {}),
    ]);
    this.io.print([s('RewindFS ', 'rw'), s(info.version, 'b'), s(` · 驱动 ${this.session.kind} · head seq `, 'dim'), s(String(st.head_seq), 'b')]);
    this.io.print([s(`文件 ${st.files_live} · 目录 ${st.dirs_live} · 版本 ${st.versions_total} · 操作 ${st.ops_total} · 进程 ${st.actors_total}`)]);
    const row = (label: string, bytes: number, note: Span[] = []) =>
      this.io.print([s('  ' + pad(label, 26), 'dim'), s(padL(fmtBytes(bytes), 10), 'b'), s('   '), ...note]);
    row('当前文件大小', st.logical_live_bytes);
    row('逻辑大小（全部版本）', st.logical_history_bytes);
    row('去重后', st.unique_bytes, [s('去重率 ', 'dim'), s(fmtRatio(st.dedup_ratio), 'ok')]);
    row('压缩后（实际落盘）', st.stored_bytes, [s('压缩率 ', 'dim'), s(fmtRatio(st.compression_ratio), 'ok'), s('   总计 ', 'dim'), s(fmtRatio(st.overall_ratio), 'ok')]);
    const active = g.alerts.filter((a) => a.state === 'active').length;
    this.io.print([
      s('Guardian：', 'dim'),
      s(g.mode, 'b'),
      s(' · 告警 ', 'dim'),
      s(String(active), active ? 'err' : 'ok'),
      s(' · 冻结进程 ', 'dim'),
      s(String(g.frozen.length), g.frozen.length ? 'err' : 'ok'),
    ]);
  }

  private opLine(op: Op, actors: Record<string, Actor>): Line {
    const k = kindClass(op.kind);
    const cls = k === 'create' ? 'add' : k === 'delete' ? 'del' : k === 'write' ? 'mod' : k === 'rewind' ? 'rw' : 'dim';
    const line: Line = [
      s(padL('@' + op.seq, 5) + ' ', 'dim'),
      s(fmtClock(op.time_ms) + ' ', 'dim'),
      s(pad(this.actorLabel(actors[op.actor]), 15), op.actor === 0 ? 'rw' : 'actor'),
      s(pad(op.kind, 9), cls),
      s(op.path),
    ];
    if (op.path2) line.push(s(op.kind === 'rename' ? ` → ${op.path2}` : `  ${op.path2}`, 'dim'));
    if (op.kind === 'write') {
      line.push(s(`  +${fmtBytes(op.bytes)}`, 'dim'));
      if (op.entropy != null) line.push(s(`  熵 ${op.entropy.toFixed(1)}`, op.entropy >= 7.2 ? 'err' : 'dim'));
      if (op.shared != null) line.push(s(`  共享 ${(op.shared * 100).toFixed(0)}%`, 'dim'));
    }
    if (op.flags.includes('suspicious')) line.push(s('  可疑', 'err'));
    if (op.flags.includes('denied')) line.push(s('  已拒绝', 'err'));
    return line;
  }

  private async rewindLog(args: string[]) {
    let limit = 20;
    let actor: number | undefined;
    let since: string | undefined;
    let path: string | undefined;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === '-n') limit = parseInt(args[++i] ?? '20', 10) || 20;
      else if (a === '--actor') actor = this.findActor(args[++i]).id;
      else if (a === '--since') since = args[++i];
      else if (a === '--follow' || a === '-f') this.io.print([s('（操作流面板就是实时的 --follow）', 'dim')]);
      else if (a.startsWith('-')) throw new ShellError(`rewind log: 未知选项 ${a}`);
      else path = (await this.real(a, 'rewind log')).path;
    }
    const after = since ? (await this.session.call('resolve', { when: since })).seq : undefined;
    const r = await this.session.call('log', { limit, path, actor, tree: actor != null ? true : undefined, after_seq: after });
    if (!r.ops.length) return this.io.print([s('没有符合条件的操作', 'dim')]);
    for (const op of r.ops.slice().reverse()) this.io.print(this.opLine(op, r.actors));
  }

  private async rewindVersions(args: string[]) {
    if (!args[0]) throw new ShellError('用法：rewind versions <文件>');
    const l = await this.real(args[0], 'rewind versions');
    const r = await this.session.call('versions', { path: l.path });
    const actors = this.session.actors.value;
    this.io.print([s(`${r.path}`, 'b'), s(`  inode ${r.ino} · ${r.versions.length} 个版本`, 'dim')]);
    this.io.print([s(`${padL('seq', 6)}  ${pad('时间', 9)} ${pad('进程', 15)}${pad('操作', 9)}${padL('大小', 10)}${padL('块', 4)}${padL('新增', 10)}`, 'dim')]);
    for (const v of r.versions) {
      const k = kindClass(v.kind);
      this.io.print([
        s(padL('@' + v.seq, 6) + '  ', 'past'),
        s(pad(fmtClock(v.time_ms), 9) + ' ', 'dim'),
        s(pad(this.actorLabel(actors[v.actor]), 15), v.actor === 0 ? 'rw' : 'actor'),
        s(pad(v.kind, 9), k === 'delete' ? 'del' : k === 'rewind' ? 'rw' : k === 'create' ? 'add' : 'mod'),
        s(padL(v.exists ? fmtBytes(v.size) : '（已删除）', 10), v.exists ? undefined : 'del'),
        s(padL(v.exists ? String(v.chunks) : '', 4), 'dim'),
        s(padL(v.new_bytes ? '+' + fmtBytes(v.new_bytes) : '', 10), 'dim'),
      ]);
    }
    this.io.print([s(`恢复某个版本：rewind restore ${args[0]} --at @<seq>`, 'dim')]);
  }

  private changeLine(c: Change): Line {
    const mark = c.change === 'added' ? '+' : c.change === 'deleted' ? '-' : c.change === 'renamed' ? '→' : '~';
    const cls = c.change === 'added' ? 'add' : c.change === 'deleted' ? 'del' : c.change === 'renamed' ? 'dim' : 'mod';
    const line: Line = [s(`  ${mark} `, cls), s(c.path + (c.kind === 'dir' ? '/' : ''), cls)];
    if (c.from_path) line.push(s(`  ← ${c.from_path}`, 'dim'));
    if (c.kind !== 'dir' && c.change !== 'renamed') {
      const delta = c.size_to - c.size_from;
      line.push(s(`  ${c.change === 'modified' ? (delta >= 0 ? '+' : '−') + fmtBytes(Math.abs(delta)) : fmtBytes(Math.max(c.size_from, c.size_to))}`, 'dim'));
    }
    return line;
  }

  private printChanges(changes: Change[], max = 14) {
    for (const c of changes.slice(0, max)) this.io.print(this.changeLine(c));
    if (changes.length > max) this.io.print([s(`  … 以及另外 ${changes.length - max} 项`, 'dim')]);
  }

  private async rewindDiff(args: string[]) {
    if (!args.length) throw new ShellError('用法：rewind diff <时间> [<时间2>] [路径]');
    const from = args[0];
    let to: string | undefined;
    let pathArg: string | undefined;
    if (args.length === 2) {
      // 第二个参数可能是另一个时间，也可能是路径：能解析成时间就当时间
      try {
        await this.session.call('resolve', { when: args[1] });
        to = args[1];
      } catch {
        pathArg = args[1];
      }
    } else if (args.length >= 3) {
      to = args[1];
      pathArg = args[2];
    }
    const path = pathArg ? (await this.real(pathArg, 'rewind diff')).path : this.past ? '/' : this.cwd.startsWith('/.rewind') ? '/' : this.cwd;
    const fromSeq = (await this.session.call('resolve', { when: from })).seq;
    const toSeq = (await this.session.call('resolve', { when: to ?? 'now' })).seq;
    const a = await this.session.call('stat', { path, at: fromSeq });
    const b = await this.session.call('stat', { path, at: toSeq });
    const isFile = (a.attr ?? b.attr)?.kind === 'file';
    if (pathArg && isFile) {
      const read = async (seq: Seq, exists: boolean) => (exists ? ((await this.session.call('read', { path, at: seq, length: 1 << 20 })).text ?? null) : '');
      const ta = await read(fromSeq, a.exists);
      const tb = await read(toSeq, b.exists);
      this.io.print([s(`--- ${path}  @${fromSeq}`, 'del')]);
      this.io.print([s(`+++ ${path}  @${toSeq}`, 'add')]);
      if (ta == null || tb == null) return this.io.print([s('二进制文件不同', 'dim')]);
      const d = diffLines(ta, tb);
      if (!d.added && !d.removed) return this.io.print([s('内容相同', 'dim')]);
      for (const h of toHunks(d.lines).slice(0, 12)) {
        this.io.print([s(`@@ -${h.aStart} +${h.bStart} @@`, 'past')]);
        for (const l of h.lines) this.io.print([s((l.tag === 'add' ? '+' : l.tag === 'del' ? '-' : ' ') + l.text, l.tag === 'add' ? 'add' : l.tag === 'del' ? 'del' : 'dim')]);
      }
      return;
    }
    const r = await this.session.call('diff', { from: fromSeq, to: toSeq, path });
    this.io.print([s(`@${r.from_seq} → @${r.to_seq}  ${path}`, 'past')]);
    if (!r.changes.length) return this.io.print([s('没有变化', 'dim')]);
    this.printChanges(r.changes);
    const m = r.summary;
    this.io.print([s(`新增 ${m.added} · 修改 ${m.modified} · 删除 ${m.deleted} · 改名 ${m.renamed}`, 'dim')]);
  }

  private optValue(args: string[], name: string): string | undefined {
    const i = args.indexOf(name);
    if (i < 0) return undefined;
    const v = args[i + 1];
    if (v == null) throw new ShellError(`${name} 后面缺少值`);
    return v;
  }

  private positional(args: string[], withValue: string[]): string[] {
    const out: string[] = [];
    for (let i = 0; i < args.length; i++) {
      if (withValue.includes(args[i])) i++;
      else if (!args[i].startsWith('--')) out.push(args[i]);
    }
    return out;
  }

  private async rewindCat(args: string[]) {
    const at = this.optValue(args, '--at');
    const [file] = this.positional(args, ['--at']);
    if (!file) throw new ShellError('用法：rewind cat <文件> --at <时间>');
    const l = await this.real(file, 'rewind cat');
    const seq = at ? (await this.session.call('resolve', { when: at })).seq : l.at;
    this.printContent(await this.readAll({ path: l.path, at: seq }));
  }

  private async rewindRestore(args: string[]) {
    const at = this.optValue(args, '--at');
    const dry = args.includes('--dry-run');
    const [target] = this.positional(args, ['--at']);
    if (!target || !at) throw new ShellError('用法：rewind restore <路径> --at <时间> [--dry-run]');
    const path = await this.writable(target, 'rewind restore');
    const r = await this.session.restore(path, at, { dry_run: dry });
    const t = this.session.timeOf(r.at_seq);
    if (!r.changes.length) {
      this.io.print([s(`${path} 现在的样子和 @${r.at_seq}（${fmtAgo(t, this.session.now.value)}）时完全一样，没有需要恢复的。`, 'dim')]);
      this.io.print([s('想回到更早的时刻？换一个 --at，或者直接拖动下方的时间轴。', 'dim')]);
      return;
    }
    this.io.print([
      s(dry ? '◀◀ 预演：' : '◀◀ ', 'rw'),
      s(dry ? `恢复到 @${r.at_seq} 将会改动 ${r.changes.length} 项` : `已把 ${path} 恢复到 @${r.at_seq}`, 'rw'),
      s(`（${fmtClock(t)}，${fmtAgo(t, this.session.now.value)}）`, 'dim'),
    ]);
    this.printChanges(r.changes);
    const m = r.summary;
    this.io.print([
      s(dry ? '没有做任何修改。去掉 --dry-run 即可执行。' : `恢复了 ${m.files} 个文件、${m.dirs} 个目录${m.deleted ? `，移除 ${m.deleted} 项` : ''}。这次恢复本身是事务 @${r.seq}，同样可以撤销。`, dry ? 'dim' : 'ok'),
    ]);
    if (!dry && r.seq != null) {
      // 恢复只是让目录项重新指向旧版本：内核报告的“新写入的数据”应当是 0
      await this.session.flush();
      const op = this.session.opAt(r.seq);
      if (op && op.new_bytes === 0 && m.bytes > 0) {
        this.io.print([s(`找回 ${fmtBytes(m.bytes)} 的内容，新写入的数据 0 字节：恢复只改引用，不复制数据。`, 'dim')]);
      }
    }
  }

  private findActor(ref: string | undefined): Actor {
    if (!ref) throw new ShellError('缺少 --actor <PID>（rewind actors 查看进程列表）');
    const list = Object.values(this.session.actors.value);
    // 与命令行一致（SPEC 第 6 节）：<pid> | id:<编号> | <会话名或命令名>。
    // 进程号会被系统重复使用，所以同一个 pid 取最近登记的那个；要精确就用 id:<编号>。
    const byId = /^id:(\d+)$/.exec(ref);
    const n = Number(ref);
    const newest = [...list].reverse();
    const hit = byId
      ? list.find((a) => a.id === +byId[1])
      : Number.isInteger(n)
        ? (newest.find((a) => a.pid === n) ?? list.find((a) => a.id === n))
        : (newest.find((a) => a.label === ref) ?? newest.find((a) => a.comm === ref));
    if (!hit) throw new ShellError(`没有这个进程：${ref}（rewind actors 查看进程列表）`);
    return hit;
  }

  private async rewindUndo(args: string[]) {
    const actor = this.findActor(this.optValue(args, '--actor'));
    const since = this.optValue(args, '--since');
    const dry = args.includes('--dry-run');
    const r = await this.session.undo(actor.id, { since, dry_run: dry });
    if (!r.changes.length && !r.conflicts.length) {
      this.io.print([s(`${this.actorLabel(actor)} 没有需要撤销的改动。`, 'dim')]);
      return;
    }
    // 两个数都写出来：撤销了多少、保留了多少（至少有一处效果没能撤销的操作，SPEC 4.6 的 skipped_ops）
    const kept = r.skipped_ops ?? 0;
    this.io.print([
      s(dry ? '◀◀ 预演：' : '◀◀ ', 'rw'),
      s(`${dry ? '将撤销' : '已撤销'} `, 'rw'),
      s(this.actorLabel(actor), 'actor'),
      s(` 及其子进程的 ${r.undone_ops} 个操作`, 'rw'),
      ...(r.conflicts.length ? [s(`，保留 ${kept || r.conflicts.length} ${kept ? '个' : '处'}`, 'warn')] : []),
    ]);
    this.printChanges(r.changes);
    for (const c of r.conflicts) this.io.print([s('  ! ', 'warn'), s(c.path, 'warn'), s(`  保留：${c.reason}`, 'dim')]);
    this.io.print([
      s(
        dry
          ? '没有做任何修改。去掉 --dry-run 即可执行。'
          : r.conflicts.length
            ? `其它进程做的修改原样保留。标 ! 的 ${r.conflicts.length} 处没有撤销：要撤掉它就得覆盖别人后来的修改，所以留给你决定。`
            : '其它进程做的修改原样保留。',
        dry ? 'dim' : 'ok',
      ),
    ]);
  }

  private async rewindRun(args: string[], raw: string) {
    const sep = args.indexOf('--');
    const name = this.optValue(sep >= 0 ? args.slice(0, sep) : [], '--name');
    const cmd = sep >= 0 ? args.slice(sep + 1) : this.positional(args, ['--name']);
    if (!cmd.length) throw new ShellError('用法：rewind run [--name 名字] -- <命令…>');
    const cmdline = raw.slice(raw.indexOf(cmd[0], raw.indexOf(' run') + 4));
    const before = this.session.head.value;
    const id = await this.session.spawn(cmd[0], cmdline, { label: name });
    await this.session.flush();
    const actor = this.session.actors.value[id];
    this.io.print([s('▶ 会话 ', 'dim'), s(name ?? cmd[0], 'actor'), s(` 开始（pid ${actor?.pid ?? '?'}）`, 'dim')]);
    // 会话里的命令都记在这个进程名下
    const shell = this.session.shellActor.value;
    this.session.shellActor.value = id;
    try {
      await this.exec(cmdline);
    } finally {
      this.session.shellActor.value = shell;
    }
    await this.session.flush();
    const d = await this.session.call('diff', { from: before });
    this.io.print([s('■ 会话结束，改动清单：', 'dim')]);
    if (!d.changes.length) this.io.print([s('  （没有改动）', 'dim')]);
    else this.printChanges(d.changes);
    this.io.print([s(`撤销这次会话：rewind undo --actor ${actor?.pid ?? id}`, 'dim')]);
  }

  private async rewindActors() {
    const { actors, roots } = await this.session.call('actors', {});
    const kids = new Map<number, Actor[]>();
    for (const a of actors) if (a.parent != null) kids.set(a.parent, [...(kids.get(a.parent) ?? []), a]);
    this.io.print([s(`${pad('PID', 7)}${pad('进程', 30)}${padL('操作', 6)}${padL('写入', 11)}  状态`, 'dim')]);
    const walk = (a: Actor, depth: number) => {
      const login = isLoginSession(a);
      const name = '  '.repeat(depth) + (depth ? '└ ' : '') + (a.id === 0 ? 'RewindFS（未归因到进程）' : login ? loginLabel(a.comm) : a.comm) + (a.label ? `（${a.label}）` : '');
      this.io.print([
        s(pad(login || a.id === 0 ? '—' : String(a.pid), 7), 'dim'),
        s(pad(name, 30), 'actor'),
        s(padL(String(a.ops), 6)),
        s(padL(a.bytes_written ? fmtBytes(a.bytes_written) : '—', 11)),
        s('  '),
        a.frozen ? s('已冻结', 'err') : a.score >= 1 ? s(`评分 ${a.score.toFixed(1)}`, 'warn') : s('正常', 'ok'),
      ]);
      for (const k of kids.get(a.id) ?? []) walk(k, depth + 1);
    };
    for (const id of roots) {
      const a = actors.find((x) => x.id === id);
      // 0 号是 RewindFS 自己（未能归因到进程的操作）：它不是进程，名下没有操作时不列
      if (!a || (a.id === 0 && a.ops === 0)) continue;
      walk(a, 0);
    }
    this.io.print([s('撤销某个进程做的一切：rewind undo --actor <PID>', 'dim')]);
  }

  private async rewindGuard(args: string[]) {
    const sub = args[0] ?? 'status';
    if (sub === 'status') {
      const g = await this.session.call('guardian.status', {});
      this.io.print([s('Guardian 模式：', 'dim'), s(g.mode, 'b'), s(`   阈值 ${g.config.threshold} · 窗口 ${g.config.window_ms / 1000}s · 至少 ${g.config.min_files} 个文件 · 熵 ≥ ${g.config.entropy_high}`, 'dim')]);
      if (!g.alerts.length) return this.io.print([s('没有告警', 'ok')]);
      const actors = this.session.actors.value;
      for (const a of g.alerts) {
        const state = a.state === 'active' ? s('进行中', 'err') : a.state === 'rolled_back' ? s('已回滚', 'ok') : s('已放行', 'dim');
        this.io.print([s(`#${a.id} `, 'b'), s(a.kind === 'ransomware' ? '疑似勒索加密' : '批量删除', 'err'), s('  '), s(this.actorLabel(actors[a.actor]), 'actor'), s(`  评分 ${a.score} · ${a.files} 个文件  `, 'dim'), state]);
        for (const r of a.reasons) this.io.print([s('    · ' + r, 'dim')]);
      }
      return;
    }
    if (sub === 'mode') {
      if (!GUARD_MODES.includes(args[1])) throw new ShellError(`用法：rewind guard mode <${GUARD_MODES.join('|')}>`);
      const r = await this.session.call('guardian.config', { mode: args[1] as 'off' });
      return this.io.print([s('Guardian 模式已设为 ', 'dim'), s(r.mode, 'b')]);
    }
    const id = parseInt((args[1] ?? '').replace('#', ''), 10);
    if (!Number.isInteger(id)) throw new ShellError(`用法：rewind guard ${sub} <告警编号>`);
    if (sub === 'release') {
      await this.session.call('guardian.release', { alert: id });
      await this.session.flush();
      return this.io.print([s(`告警 #${id} 已放行，相关进程解冻。`, 'warn')]);
    }
    if (sub === 'rollback') {
      const r = await this.session.rollback(id);
      this.io.print([s('◀◀ ', 'rw'), s(`已回滚告警 #${id}：撤销 ${r.undone_ops} 个操作`, 'rw')]);
      this.printChanges(r.changes);
      return this.io.print([s('被改动的文件已全部恢复。', 'ok')]);
    }
    throw new ShellError(`rewind guard: 未知子命令 '${sub}'（${GUARD_SUBS.join(' | ')}）`);
  }

  private async rewindTag(args: string[]) {
    if (!args[0]) throw new ShellError('用法：rewind tag <名字>');
    const t = await this.session.call('tag', { name: args[0] });
    this.io.print([s('已标记 ', 'dim'), s(t.name, 'past'), s(` = @${t.seq}。之后可以写：rewind restore <路径> --at ${t.name}`, 'dim')]);
  }

  private async rewindGc(args: string[]) {
    const keep = this.optValue(args, '--keep');
    const dry = args.includes('--dry-run');
    if (!keep) throw new ShellError('用法：rewind gc --keep <时长，如 7d> [--dry-run]');
    const m = /^(\d+(?:\.\d+)?)(s|m|h|d|w)$/.exec(keep);
    if (!m) throw new ShellError(`rewind gc: 看不懂的时长 '${keep}'`);
    const keep_ms = parseFloat(m[1]) * { s: 1e3, m: 6e4, h: 36e5, d: 864e5, w: 6048e5 }[m[2] as 's'];
    const r = await this.session.call('gc', { keep_ms, dry_run: dry });
    this.io.print([
      s(dry ? '预演：将回收 ' : '已回收 ', 'dim'),
      s(`${r.pruned_versions} 个版本、${r.pruned_ops} 条操作记录`, 'b'),
      s(`，释放 ${fmtBytes(r.freed_bytes)}；@${r.horizon_seq} 之前的历史${dry ? '将' : '已'}不可再回溯。`, 'dim'),
    ]);
  }

  // ------------------------------------------------------------------ Tab 补全
  async complete(line: string): Promise<{ line: string; options: string[] }> {
    const endsSpace = /\s$/.test(line);
    const words = line.trimStart().split(/\s+/).filter((w, i, arr) => w !== '' || i === arr.length - 1);
    const cur = endsSpace ? '' : (words[words.length - 1] ?? '');
    const idx = endsSpace ? words.filter(Boolean).length : words.length - 1;
    const head = line.slice(0, line.length - cur.length);
    const pick = (cands: string[], suffix = ' '): { line: string; options: string[] } => {
      const hits = cands.filter((c) => c.startsWith(cur));
      if (!hits.length) return { line, options: [] };
      if (hits.length === 1) return { line: head + hits[0] + suffix, options: [] };
      let common = hits[0];
      for (const h of hits) while (!h.startsWith(common)) common = common.slice(0, -1);
      return { line: head + common, options: common.length > cur.length ? [] : hits };
    };
    const w = words.filter(Boolean);
    if (idx === 0) return pick(COMMANDS);
    if (w[0] === 'rewind') {
      if (idx === 1) return pick(REWIND_SUBS);
      if (w[1] === 'guard' && idx === 2) return pick(GUARD_SUBS);
      if (w[1] === 'guard' && w[2] === 'mode' && idx === 3) return pick(GUARD_MODES);
      if (cur.startsWith('-')) return pick(['--at', '--actor', '--since', '--dry-run', '--name', '--keep']);
      const prev = endsSpace ? w[w.length - 1] : w[w.length - 2];
      if (prev === '--actor') return pick(Object.values(this.session.actors.value).filter((a) => a.id !== 0).map((a) => String(a.pid)));
      if (prev === '--at' || prev === '--since') return pick(['10s', '30s', '1m', '5m', `@${this.session.head.value}`], '');
    }
    // 路径补全
    const slash = cur.lastIndexOf('/');
    const dirPart = slash >= 0 ? cur.slice(0, slash + 1) : '';
    const base = cur.slice(slash + 1);
    let names: { name: string; dir: boolean }[] = [];
    try {
      const l = await this.loc(dirPart || '.');
      if (l.v === 'vdir') {
        names =
          l.which === 'rewind'
            ? [{ name: 'at', dir: true }, { name: 'status', dir: false }, { name: 'log', dir: false }, { name: 'endpoint', dir: false }]
            : ['10s', '1m', '5m', `@${this.session.head.value}`].map((n) => ({ name: n, dir: true }));
      } else if (l.v === 'real') {
        names = (await this.list(l)).map((e) => ({ name: e.name, dir: e.attr.kind === 'dir' }));
        if (l.path === '/' && l.at == null) names.push({ name: '.rewind', dir: true });
      }
    } catch {
      return { line, options: [] };
    }
    const hits = names.filter((n) => n.name.startsWith(base) && (base.startsWith('.') || !n.name.startsWith('.')));
    if (!hits.length) return { line, options: [] };
    if (hits.length === 1) return { line: head + dirPart + hits[0].name + (hits[0].dir ? '/' : ' '), options: [] };
    let common = hits[0].name;
    for (const h of hits) while (!h.name.startsWith(common)) common = common.slice(0, -1);
    return { line: head + dirPart + common, options: common.length > base.length ? [] : hits.map((h) => h.name + (h.dir ? '/' : '')) };
  }
}

export { dirname };

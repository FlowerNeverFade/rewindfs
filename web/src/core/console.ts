/**
 * Console —— 终端的“控制器”：滚动缓冲、输入框内容、命令队列。
 * 界面（sections/playground/Terminal.tsx）只负责画；场景脚本与各面板的按钮通过它驱动终端：
 * 界面上的“恢复”“撤销”“一键回滚”按钮都只是替你敲一条 `rewind …` 命令，所以终端里始终留有对应的命令行。
 */
import { signal } from '@preact/signals';
import type { Session } from './session';
import { Shell, type Line, type Span } from './shell';

export interface TermLine {
  id: number;
  spans: Span[];
  cls?: string;
}

const MAX_LINES = 700;
const reducedMotion = () => typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches;

export class Console {
  readonly shell: Shell;
  readonly lines = signal<TermLine[]>([]);
  readonly input = signal('');
  readonly busy = signal(false);
  /** 场景正在替用户敲字：此时输入框只读 */
  readonly typing = signal(false);
  /** 每次有新输出 +1（界面据此滚到底部） */
  readonly tick = signal(0);

  private nextId = 1;
  private buffer: TermLine[] = [];
  private flushQueued = false;
  private queue: Promise<void> = Promise.resolve();
  private generation = 0;

  constructor(readonly session: Session) {
    this.shell = new Shell(session, {
      print: (line, cls) => this.print(line, cls),
      clear: () => this.clear(),
    });
    this.banner();
  }

  // ---------------------------------------------------------------- 输出
  print(line: Line | string, cls?: string) {
    const spans = typeof line === 'string' ? [{ t: line }] : line;
    // 一行里带换行符的拆成多行，保证每个 TermLine 只有一行
    const parts: Span[][] = [[]];
    for (const sp of spans) {
      const segs = sp.t.split('\n');
      segs.forEach((seg, i) => {
        if (i > 0) parts.push([]);
        if (seg) parts[parts.length - 1].push({ t: seg, c: sp.c });
      });
    }
    for (const p of parts) this.buffer.push({ id: this.nextId++, spans: p, cls });
    if (!this.flushQueued) {
      this.flushQueued = true;
      queueMicrotask(() => this.flush());
    }
  }

  private flush() {
    this.flushQueued = false;
    if (!this.buffer.length) return;
    const merged = this.lines.value.concat(this.buffer);
    this.buffer = [];
    this.lines.value = merged.length > MAX_LINES ? merged.slice(merged.length - MAX_LINES) : merged;
    this.tick.value++;
  }

  clear() {
    this.buffer = [];
    this.lines.value = [];
    this.tick.value++;
  }

  banner() {
    const live = !this.session.sim;
    this.print([{ t: 'RewindFS', c: 'rw' }, { t: live ? ' 控制台 —— 已连接真实挂载点' : ' 演示终端 —— 这里的每条命令都作用在浏览器里的文件系统内核上', c: 'dim' }]);
    if (live) {
      this.print([{ t: '这里只读地浏览真实数据（ls / cat / tree），并可以执行 rewind 的查询与倒带命令；要写文件，请到挂载点里用真正的 shell。', c: 'dim' }]);
    } else {
      this.print([{ t: '输入 help 查看命令。先试试：', c: 'dim' }, { t: 'ls', c: 'b' }, { t: '、', c: 'dim' }, { t: 'rm -rf src', c: 'b' }, { t: '，再 ', c: 'dim' }, { t: 'rewind restore src --at 10s', c: 'b' }]);
    }
    this.print('');
  }

  /** 提示符（记录命令那一刻的样子）。 */
  prompt(): Span[] {
    const past = this.shell.past;
    const cwd = this.shell.cwd;
    if (past) {
      const inside = cwd.slice(`/.rewind/at/${past.lit}`.length) || '/';
      return [
        { t: `◀◀ ${past.lit} `, c: 'past b' },
        { t: inside, c: 'past' },
        { t: ' $ ', c: 'dim' },
      ];
    }
    return [
      { t: this.session.sim ? 'alice' : 'rewind', c: 'actor' },
      { t: this.session.sim ? '@rewindfs ' : ' ', c: 'dim' },
      { t: cwd, c: 'path' },
      { t: ' $ ', c: 'dim' },
    ];
  }

  // ---------------------------------------------------------------- 执行
  /** 排队执行一条命令（回显提示符 + 命令，再输出结果）。 */
  run(cmd: string): Promise<void> {
    const gen = this.generation;
    const job = this.queue.then(async () => {
      if (gen !== this.generation) return;
      this.print([...this.prompt(), { t: cmd }], 'cmd');
      this.busy.value = true;
      try {
        await this.shell.exec(cmd);
      } finally {
        this.busy.value = false;
      }
      await this.session.flush();
    });
    this.queue = job.catch(() => undefined);
    return job;
  }

  /** 终端队列里的命令全部执行完时兑现。 */
  whenIdle(): Promise<void> {
    return this.queue;
  }

  /** 只回显一条“看起来被敲过”的命令，不执行（场景里代表别的程序在跑）。 */
  echo(cmd: string) {
    this.print([...this.prompt(), { t: cmd }], 'cmd');
  }

  /** 像真人一样把命令敲进输入框，再执行。`cps` = 每秒字符数。 */
  async type(cmd: string, opts: { cps?: number; signal?: { aborted: boolean }; run?: boolean } = {}): Promise<void> {
    const { cps = 34, signal: abort, run = true } = opts;
    this.typing.value = true;
    try {
      if (reducedMotion() || cps <= 0) {
        this.input.value = cmd;
      } else {
        this.input.value = '';
        for (const ch of cmd) {
          if (abort?.aborted) return;
          this.input.value += ch;
          // 敲字节奏带一点抖动；空格与符号后稍作停顿
          const base = 1000 / cps;
          await new Promise((r) => setTimeout(r, base * (0.55 + Math.random() * 0.9) + (ch === ' ' ? base * 0.6 : 0)));
        }
        await new Promise((r) => setTimeout(r, 180));
      }
      if (abort?.aborted) return;
      this.input.value = '';
      if (run) await this.run(cmd);
      else this.echo(cmd);
    } finally {
      this.typing.value = false;
      if (abort?.aborted) this.input.value = '';
    }
  }

  /** 回到初始状态（场景重置时调用）。 */
  reset() {
    this.generation++;
    this.queue = Promise.resolve();
    this.shell.reset();
    this.shell.history = [];
    this.input.value = '';
    this.typing.value = false;
    this.busy.value = false;
    this.clear();
    this.banner();
  }
}

const consoles = new WeakMap<Session, Console>();

export function getConsole(session: Session): Console {
  let c = consoles.get(session);
  if (!c) {
    c = new Console(session);
    consoles.set(session, c);
  }
  return c;
}

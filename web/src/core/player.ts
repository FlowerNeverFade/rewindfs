/**
 * 场景播放器：把一个场景（若干“拍”）按顺序演出来，可暂停 / 单步 / 重置。
 *
 * 场景脚本只通过 `session.call()` 和终端（Console）驱动文件系统 —— 与用户手动操作走的是同一条路，
 * 所以换驱动（mock / wasm）不需要改脚本。
 *
 * 时间：播放期间内核时钟改为“脚本推进”（session.setClockMode('scripted')）：
 * 只有 `ctx.tick(ms)` 会让文件系统里的时间前进；`ctx.sleep(ms)` 只是让观众看清楚的停顿。
 * 这样暂停多久、单步多慢，都不会影响“十秒之前”这类相对时间的含义。
 */
import { signal } from '@preact/signals';
import type { Console } from './console';
import type { Session } from './session';
import type { Line } from './shell';

export interface StageCtx<V> {
  session: Session;
  con: Console;
  /** 本场景的变量（解说文字可以引用；修改后界面自动更新） */
  vars: V;
  set(patch: Partial<V>): void;
  /** 停顿（可被暂停；被重置时抛出 Aborted） */
  sleep(ms: number): Promise<void>;
  /** 让文件系统里的时间前进 */
  tick(ms: number): Promise<void>;
  /** 在终端里敲一条命令并执行 */
  type(cmd: string): Promise<void>;
  /** 回显一条命令但不执行（代表别的程序在跑） */
  echo(cmd: string): void;
  /** 往终端打印一行（程序的输出） */
  say(line: Line | string): void;
  /** 把时间轴游标平滑地移到某个 seq（null = 现在） */
  scrub(seq: number | null, ms?: number): Promise<void>;
  /** 暂停点：暂停时在此等待，被重置时抛出 */
  gate(): Promise<void>;
}

export interface Beat<V> {
  title: string;
  /** 解说。用反引号包住的片段显示为等宽代码 */
  body: string | ((vars: V) => string);
  /** 聚焦哪些面板（橙色描边） */
  spot?: string[];
  run?: (ctx: StageCtx<V>) => Promise<void>;
  /** 这一拍要用户亲手点一个按钮（按 data-act 匹配）；迟迟不点或按“下一步”时由播放器代点 */
  waitFor?: { selector: string; hint: string };
  /** 这一拍演完后停留多久再自动进入下一拍（毫秒）；默认按解说长度估算 */
  hold?: number;
}

export interface Scenario<V = Record<string, unknown>> {
  id: string;
  name: string;
  blurb: string;
  icon: string;
  vars: () => V;
  beats: Beat<V>[];
}

export type Phase = 'idle' | 'preparing' | 'running' | 'holding' | 'waiting' | 'done' | 'failed';

class Aborted extends Error {}

const AUTO_CLICK_MS = 9000;

export interface PlayerHooks {
  /** 开始 / 重置前把界面状态清回初始 */
  resetUi(): void;
  setSpot(ids: string[]): void;
}

export class Player {
  readonly scenario = signal<Scenario<any> | null>(null);
  readonly index = signal(-1);
  readonly phase = signal<Phase>('idle');
  readonly paused = signal(false);
  readonly vars = signal<Record<string, unknown>>({});
  readonly error = signal<string | null>(null);
  /** 播放速度倍率（自动化测试与录屏时可调） */
  readonly speed = signal(1);
  /** 等待用户点击时，距离“替你点”还剩多少秒（null = 不倒计时） */
  readonly countdown = signal<number | null>(null);
  /** 本次场景开始时（文件系统刚重置完）的 seq：自动化验证拿它来比较“演完之后与开始时差了什么” */
  seedHead = 0;

  private run = 0;
  private stepOnce = false;
  private wake: (() => void)[] = [];
  private nextRequested = false;

  constructor(
    private readonly session: Session,
    private readonly con: Console,
    private readonly hooks: PlayerHooks,
  ) {}

  get active(): boolean {
    return this.scenario.value != null && this.phase.value !== 'idle';
  }

  // ---------------------------------------------------------------- 控制
  /** 重置文件系统并从头播放一个场景。 */
  async start(scenario: Scenario<any>, opts: { paused?: boolean } = {}): Promise<void> {
    const mine = ++this.run;
    this.notify();
    this.scenario.value = scenario;
    this.index.value = -1;
    this.error.value = null;
    this.paused.value = !!opts.paused;
    this.stepOnce = false;
    this.nextRequested = false;
    this.countdown.value = null;
    this.vars.value = scenario.vars();
    this.phase.value = 'preparing';
    try {
      await this.prepare();
      if (mine !== this.run) return;
      this.seedHead = this.session.head.value;
      this.session.setClockMode('scripted');
      await this.loop(mine, scenario);
    } catch (e) {
      if (e instanceof Aborted || mine !== this.run) return;
      this.error.value = e instanceof Error ? e.message : String(e);
      this.phase.value = 'failed';
      this.session.setClockMode('wall');
      this.hooks.setSpot([]);
      // 让问题在控制台里可见，便于排查
      console.error('[scenario]', e);
    }
  }

  /** 停止场景并把文件系统重置回初始工程。 */
  async reset(): Promise<void> {
    ++this.run;
    this.notify();
    this.scenario.value = null;
    this.index.value = -1;
    this.phase.value = 'idle';
    this.paused.value = false;
    this.countdown.value = null;
    this.error.value = null;
    await this.prepare();
    this.session.setClockMode('wall');
  }

  private async prepare() {
    this.hooks.resetUi();
    this.con.reset();
    await this.session.reset();
    this.con.reset();
  }

  pause() {
    this.paused.value = true;
  }

  resume() {
    this.stepOnce = false;
    this.paused.value = false;
    this.notify();
  }

  toggle() {
    if (this.paused.value) this.resume();
    else this.pause();
  }

  /** 单步：演完下一拍后自动暂停。 */
  step() {
    if (!this.active || this.phase.value === 'done') return;
    this.stepOnce = true;
    this.nextRequested = true;
    this.paused.value = false;
    this.notify();
  }

  private notify() {
    const w = this.wake;
    this.wake = [];
    w.forEach((f) => f());
  }

  private wait(): Promise<void> {
    return new Promise((r) => this.wake.push(r));
  }

  // ---------------------------------------------------------------- 主循环
  private async loop(mine: number, scenario: Scenario<any>) {
    const alive = () => {
      if (mine !== this.run) throw new Aborted();
    };
    const gate = async () => {
      alive();
      while (this.paused.value) {
        await this.wait();
        alive();
      }
    };
    const sleep = async (ms: number) => {
      let left = ms / this.speed.value;
      while (left > 0) {
        await gate();
        const slice = Math.min(left, 50);
        await new Promise((r) => setTimeout(r, slice));
        left -= slice;
      }
      alive();
    };
    const ctx: StageCtx<any> = {
      session: this.session,
      con: this.con,
      vars: this.vars.value,
      set: (patch) => {
        Object.assign(ctx.vars, patch);
        this.vars.value = { ...ctx.vars };
      },
      sleep,
      gate,
      tick: async (ms) => {
        alive();
        await this.session.advance(ms);
      },
      type: async (cmd) => {
        await gate();
        const abort = { aborted: false };
        const watch = setInterval(() => {
          if (mine !== this.run) abort.aborted = true;
        }, 40);
        try {
          await this.con.type(cmd, { cps: 34 * this.speed.value, signal: abort });
        } finally {
          clearInterval(watch);
        }
        alive();
      },
      echo: (cmd) => this.con.echo(cmd),
      say: (line) => this.con.print(line),
      scrub: async (seq, ms = 1100) => {
        const from = this.session.at.value;
        const to = seq ?? this.session.head.value;
        const reduce = typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches;
        const steps = reduce ? 1 : Math.max(1, Math.min(Math.abs(to - from), Math.round(ms / 16 / this.speed.value)));
        for (let i = 1; i <= steps; i++) {
          await gate();
          const t = i / steps;
          const eased = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
          this.session.setView(Math.round(from + (to - from) * eased));
          await new Promise((r) => requestAnimationFrame(() => r(null)));
        }
        this.session.setView(seq);
      },
    };

    for (let i = 0; i < scenario.beats.length; i++) {
      const beat = scenario.beats[i];
      await gate();
      this.index.value = i;
      this.hooks.setSpot(beat.spot ?? []);
      this.phase.value = 'running';
      this.nextRequested = false;
      if (beat.run) await beat.run(ctx);
      await this.session.flush();
      alive();

      if (beat.waitFor) {
        this.phase.value = 'waiting';
        await this.awaitClick(beat.waitFor.selector, alive);
        await this.con.whenIdle();
        await this.session.flush();
        alive();
      }

      const last = i === scenario.beats.length - 1;
      if (last) break;
      this.phase.value = 'holding';
      if (this.stepOnce) {
        // 单步模式：停在这一拍，等“下一步”或“继续”
        this.stepOnce = false;
        this.paused.value = true;
      }
      const body = typeof beat.body === 'function' ? beat.body(ctx.vars) : beat.body;
      let left = (beat.hold ?? Math.min(7500, Math.max(2600, 1500 + body.length * 62))) / this.speed.value;
      while (left > 0 && !this.nextRequested) {
        await gate();
        if (this.nextRequested) break;
        await new Promise((r) => setTimeout(r, 50));
        left -= 50;
      }
      this.nextRequested = false;
    }
    alive();
    this.phase.value = 'done';
    this.paused.value = false;
    this.session.setClockMode('wall');
  }

  /** 等用户点击匹配的按钮；自动播放时超时代点，“下一步”时立即代点。 */
  private async awaitClick(selector: string, alive: () => void) {
    let clicked = false;
    const onClick = (e: Event) => {
      if ((e.target as Element | null)?.closest?.(selector)) clicked = true;
    };
    document.addEventListener('click', onClick, true);
    const press = () => {
      const el = document.querySelector<HTMLElement>(selector);
      if (!el) return false;
      el.click();
      return true;
    };
    // 按钮可能在某个可滚动面板的下方：先滚进视野
    await new Promise((r) => setTimeout(r, 60));
    document.querySelector<HTMLElement>(selector)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    try {
      let left = AUTO_CLICK_MS / this.speed.value;
      while (!clicked) {
        alive();
        if (this.nextRequested) {
          this.nextRequested = false;
          if (!press()) break;
          continue;
        }
        if (this.paused.value) {
          this.countdown.value = null;
          await Promise.race([this.wait(), new Promise((r) => setTimeout(r, 120))]);
          continue;
        }
        this.countdown.value = Math.ceil((left * this.speed.value) / 1000);
        await new Promise((r) => setTimeout(r, 100));
        left -= 100;
        if (left <= 0 && !clicked && !press()) break;
      }
    } finally {
      document.removeEventListener('click', onClick, true);
      this.countdown.value = null;
    }
    // 让点击触发的命令先排进终端队列
    await new Promise((r) => setTimeout(r, 30));
  }
}

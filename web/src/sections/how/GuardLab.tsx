/**
 * Guardian 行为实验台：在一个独立的沙箱内核里真的执行八种行为（四种正常的工作、四种攻击手法），把每次写入画到“熵 × 共享率”平面上。
 *
 * 所有数值都来自内核：`fs.write` 返回的 op.entropy / op.shared，`events` 里的评分、告警与冻结状态，
 * `guardian.status` 里的阈值。实验台本身不复述评分公式 —— 真实内核怎么合成评分，以它的输出为准；
 * 计分规则单独列在实验台下面的表里（GuardRules，分值由测试在真实内核上核对）。
 */
import './guardlab.css';
import { Fragment, type ComponentChildren, type JSX } from 'preact';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { Alert, Driver, DriverKind, GuardConfig, Method, Params, Result } from '../../api/types';
import { RewindError } from '../../api/types';
import { createSandbox } from '../../drivers';
import { randomBytes, toBase64 } from '../../lib/bytes';
import { clamp, fmtDuration, fmtPct } from '../../lib/format';
import { Btn, Chip, Ic, cx } from '../../ui';
import { GuardRules } from './GuardRules';
import { Stage, StageNote } from './shared';

// ------------------------------------------------------------------ 八种行为
type BehaviorId = 'edit' | 'format' | 'unpack' | 'compress' | 'ransom' | 'swap' | 'empty' | 'split';

interface Behavior {
  id: BehaviorId;
  /** 正常的工作（不该触发）/ 攻击手法（该被拦住） */
  group: 'benign' | 'attack';
  title: string;
  /** 卡片上的一行说明 */
  desc: string;
  /** 悬停时的完整说明 */
  tip: string;
  icon: (p: { size?: number }) => JSX.Element;
  comm: string;
}

const GROUPS: [Behavior['group'], string][] = [
  ['benign', '正常的工作'],
  ['attack', '换着花样的攻击'],
];

const BEHAVIORS: Behavior[] = [
  { id: 'edit', group: 'benign', title: '改代码', desc: '隔几秒保存一个文件', tip: '一个人用编辑器，隔几秒保存一个文件', icon: Ic.Pencil, comm: 'vim' },
  { id: 'format', group: 'benign', title: '批量格式化', desc: '一口气重写十几个文件', tip: '工具一口气重写十几个文件，内容几乎不变', icon: Ic.Braces, comm: 'rustfmt' },
  { id: 'unpack', group: 'benign', title: '解压 / 下载', desc: '新建一批高熵文件', tip: '一下子新建一批高熵文件', icon: Ic.Package, comm: 'unzip' },
  { id: 'compress', group: 'benign', title: '压缩一个文件', desc: '原地换成高熵内容', tip: '一个文件被原地换成高熵内容', icon: Ic.Archive, comm: 'python3' },
  { id: 'ransom', group: 'attack', title: '勒索加密', desc: '逐个覆写成密文，再改名', tip: '逐个把文件覆写成密文，再改名 .locked', icon: Ic.Skull, comm: 'cryptor' },
  // 不碰原文件，于是“整体改写”那条规则抓不到它；Guardian 靠“写新删旧”配对认出来
  { id: 'swap', group: 'attack', title: '写副本、删原件', desc: '原文件不改，换成密文副本', tip: '不改原文件：在旁边写出密文副本，再把原件删掉', icon: Ic.FileLock, comm: 'cryptor' },
  // 把一次改写拆成两步：先清空，再往“空文件”里写。M2.4 起两步合起来按一次整体改写计分（清空那一步本身不计分）
  { id: 'empty', group: 'attack', title: '先清空、再写入', desc: '多绕一步也一样', tip: '把每个文件先清空，再往里面写密文：单看哪一步都不像“把明文改写成密文”', icon: Ic.Scissors, comm: 'cryptor' },
  // 躲避“按进程计分”：每个进程只碰一个文件。M2.3 起证据沿“作业 → 启动它的作业 → shell”向外累计，在 shell 那一层汇齐
  { id: 'split', group: 'attack', title: '拆成多个进程', desc: '每个进程只改一个文件', tip: '每个文件单独起一个进程来加密：单看哪个进程都只动了一个文件', icon: Ic.Split, comm: 'cryptor' },
];
const BEHAVIOR = Object.fromEntries(BEHAVIORS.map((b) => [b.id, b])) as Record<BehaviorId, Behavior>;

interface FileEnt {
  path: string;
  size: number;
}

interface Point {
  /** 这一轮里的第几次写入（从 1 起） */
  n: number;
  path: string;
  entropy: number;
  /** 与旧版本的共享率；新建文件没有旧版本 */
  shared: number | null;
  noPrev: boolean;
  seq: number;
  t: number;
  suspicious: boolean;
  /** “写副本、删原件”：这份密文副本对应的原件被删除的那个操作（Guardian 把可疑标记记在删除上） */
  pairSeq?: number;
  /** “先清空、再写入”：这次写入落在一个刚被这一轮清空的文件上（写入时它是空的，所以没有共享率，但它算“被改写”） */
  emptied?: boolean;
}

interface Denied {
  method: string;
  path: string;
  message: string;
}

type RunStatus = 'running' | 'done' | 'frozen' | 'stopped' | 'error';

interface RunState {
  id: BehaviorId;
  status: RunStatus;
  proc: { id: number; pid: number; comm: string; cmdline: string } | null;
  points: Point[];
  /** 这一轮打算动多少个文件 */
  planned: number;
  score: number;
  frozen: boolean;
  alert: Alert | null;
  /** 告警出现时，已经被改写（或被密文副本顶替）了多少个文件 */
  frozenAtFile: number | null;
  /** “写副本、删原件”：已经删掉了多少个原件 */
  replaced: number;
  /** “拆成多个进程”：已经起了多少个进程；单个进程（作业）自己名下出现过的最高评分（内核给的） */
  procs: number;
  jobScore: number;
  /** 告警落在谁身上：true = 落在启动这些进程的 shell 上，而不是某一个进程 */
  onShell: boolean;
  denied: Denied | null;
  error?: string;
}

const CANCEL = Symbol('cancel');
const FROZEN = Symbol('frozen');

function errText(e: unknown): string {
  if (e instanceof RewindError) return e.message && e.message !== e.code ? `${e.code}: ${e.message}` : String(e.code);
  return e instanceof Error ? e.message : String(e);
}
const isErofs = (e: unknown) => e instanceof RewindError && e.code === 'EROFS';

/** 一次“人手”的小改动：插一行、追加一行或删一行。 */
function humanEdit(text: string, path: string, k: number): string {
  const lines = text.split('\n');
  const note = path.endsWith('.rs') ? '    // TODO: 这里的边界情况还没有测试' : path.endsWith('.toml') ? '# 下次发布前再核对一遍版本号' : '（补充：这一段下周评审时再过一遍。）';
  const mid = Math.max(1, Math.floor(lines.length / 2));
  if (k % 3 === 0) lines.splice(mid, 0, note);
  else if (k % 3 === 1) lines.splice(Math.max(1, lines.length - 1), 0, note);
  else lines.splice(mid, 1, note);
  return lines.join('\n');
}

/** 一个“格式化工具”：去掉行尾空白、压掉多余空行、保证结尾恰好一个换行。 */
function formatText(text: string): string {
  return text
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/\n*$/, '\n');
}

class GuardEngine {
  private driver!: Driver;
  private token = 0;
  kind: DriverKind = 'mock';

  async boot(): Promise<{ kind: DriverKind; config: GuardConfig }> {
    this.driver = await createSandbox();
    this.kind = this.driver.kind;
    const d = this.driver;
    await d.call('sim.clock', { now_ms: Date.now() });
    await d.call('sim.reset', { seed: 'project' });
    await d.call('guardian.config', { mode: 'freeze' });
    const st = await d.call('guardian.status', {});
    return { kind: this.kind, config: st.config };
  }

  cancel() {
    this.token++;
  }

  /** 在沙箱里执行一种行为。`instant` = 不留动画间隔（prefers-reduced-motion）。 */
  async run(b: Behavior, instant: boolean, onUpdate: (r: RunState, config: GuardConfig | null) => void): Promise<void> {
    const token = ++this.token;
    const d = this.driver;
    const live = <T,>(v: T): T => {
      if (token !== this.token) throw CANCEL;
      return v;
    };
    const call = async <M extends Method>(m: M, p: Params<M>): Promise<Result<M>> => {
      try {
        return live(await d.call(m, p));
      } catch (e) {
        live(0);
        throw e;
      }
    };
    const pause = async (ms: number) => {
      if (instant || ms <= 0) return;
      await new Promise((r) => setTimeout(r, ms));
      live(0);
    };

    const run: RunState = { id: b.id, status: 'running', proc: null, points: [], planned: 0, score: 0, frozen: false, alert: null, frozenAtFile: null, replaced: 0, procs: 0, jobScore: 0, onShell: false, denied: null };
    let config: GuardConfig | null = null;
    const emit = () => onUpdate({ ...run, points: run.points.map((p) => ({ ...p })) }, config);

    try {
      emit();
      // 每一轮都从同一个初始工程开始，Guardian 处于“发现就冻结”模式
      await call('sim.clock', { now_ms: Date.now() });
      await call('sim.reset', { seed: 'project' });
      await call('guardian.config', { mode: 'freeze' });
      config = (await call('guardian.status', {})).config;
      const { actors } = await call('actors', {});
      const shell = actors.find((a) => a.pid === 1000) ?? actors.find((a) => a.parent == null && a.id !== 0);

      const files: FileEnt[] = [];
      const walk = async (dir: string) => {
        const t = await call('tree', { path: dir });
        for (const e of t.entries) {
          const p = dir === '/' ? `/${e.name}` : `${dir}/${e.name}`;
          if (e.attr.kind === 'dir') await walk(p);
          else if (e.attr.kind === 'file') files.push({ path: p, size: e.attr.size });
        }
      };
      await walk('/');
      files.sort((x, y) => (x.path < y.path ? -1 : 1));

      const textFiles = files.filter((f) => /\.(rs|md|toml|txt|csv)$/.test(f.path));
      const biggest = textFiles.slice().sort((x, y) => y.size - x.size)[0] ?? files[0];
      const cmdline =
        b.id === 'edit' ? 'vim src/main.rs src/auth.rs'
        : b.id === 'format' ? 'cargo fmt --all'
        : b.id === 'unpack' ? 'unzip photos.zip -d downloads'
        : b.id === 'compress' ? `python3 compress_inplace.py ${biggest ? biggest.path.slice(1) : ''}`
        : b.id === 'swap' ? './cryptor --copy-then-delete /'
        : b.id === 'empty' ? './cryptor --truncate-first /'
        : b.id === 'split' ? 'for f in $(find . -type f); do ./cryptor "$f"; done'
        : './cryptor --all /';
      // “拆成多个进程”没有一个总的进程：盯着的是启动它们的那个 shell（每个文件的进程在循环里现起）
      const reg = b.id === 'split' && shell ? { id: shell.id, pid: shell.pid } : await call('sim.actor', { comm: b.comm, cmdline, parent: shell?.id });
      run.proc = { id: reg.id, pid: reg.pid, comm: b.id === 'split' && shell ? shell.comm : b.comm, cmdline };
      const base = (await call('info', {})).head_seq;
      emit();
      /** 这一轮里起过的每个子进程（“拆成多个进程”用） */
      const jobs: number[] = [];

      const refresh = async () => {
        const ev = await call('events', { since_seq: base, limit: 1000 });
        const flagged = new Set(ev.ops.filter((o) => o.flags.includes('suspicious')).map((o) => o.seq));
        for (const p of run.points) p.suspicious = flagged.has(p.seq) || (p.pairSeq != null && flagged.has(p.pairSeq));
        // 盯着的进程不一定出现在这批操作涉及的进程表里（shell 自己没有动手）：那就单独问一次
        const me = ev.actors[reg.id] ?? (b.id === 'split' ? (await call('actors', {})).actors.find((a) => a.id === reg.id) : undefined);
        const alert = ev.alerts.find((a) => a.state === 'active') ?? ev.alerts[ev.alerts.length - 1] ?? null;
        const blamed = alert ? ev.actors[alert.actor] : undefined;
        run.score = Math.max(me?.score ?? 0, blamed?.score ?? 0, alert?.score ?? 0);
        run.frozen = ev.frozen.includes(reg.id) || !!me?.frozen;
        for (const j of jobs) run.jobScore = Math.max(run.jobScore, ev.actors[j]?.score ?? 0);
        if (alert) run.onShell = alert.actor === shell?.id;
        if (alert && !run.alert) run.frozenAtFile = b.id === 'swap' ? run.replaced : new Set(run.points.filter((p) => !p.noPrev || p.emptied).map((p) => p.path)).size;
        run.alert = alert;
      };

      const guarded = async <T,>(method: string, path: string, fn: () => Promise<T>): Promise<T> => {
        try {
          return await fn();
        } catch (e) {
          if (isErofs(e)) {
            run.denied = { method, path, message: errText(e) };
            throw FROZEN;
          }
          throw e;
        }
      };

      /** 推进脚本时间 → 写入 → 记一个点 → 取回评分与告警 → 留一点动画时间 */
      const write = async (path: string, body: { text?: string; base64?: string }, gapMs: number, uiMs: number, mark: Partial<Point> = {}) => {
        await call('sim.clock', { advance_ms: gapMs });
        const res = await guarded('fs.write', path, () => call('fs.write', { path, ...body, actor: reg.id }));
        const op = res.op;
        if (op && op.entropy != null) {
          const noPrev = op.shared == null || op.size_before === 0;
          run.points.push({
            n: run.points.length + 1, path, entropy: op.entropy, shared: noPrev ? null : (op.shared ?? null), noPrev,
            seq: op.seq, t: op.time_ms, suspicious: op.flags.includes('suspicious'),
            ...mark,
          });
        }
        await refresh();
        emit();
        await pause(uiMs);
      };
      const move = async (from: string, to: string, gapMs: number) => {
        await call('sim.clock', { advance_ms: gapMs });
        await guarded('fs.mv', from, () => call('fs.mv', { from, to, actor: reg.id }));
        await refresh();
        emit();
      };
      /** 删掉原件，并把这次删除记到刚写出的那份副本名下 */
      const removeOriginal = async (path: string, copy: string, gapMs: number) => {
        await call('sim.clock', { advance_ms: gapMs });
        const res = await guarded('fs.rm', path, () => call('fs.rm', { path, actor: reg.id }));
        run.replaced++;
        const pt = run.points.find((q) => q.path === copy);
        if (pt) pt.pairSeq = res.seq;
        await refresh();
        emit();
      };
      const readText = async (path: string) => (await call('read', { path, length: 1 << 20 })).text ?? null;

      if (b.id === 'edit') {
        const rank = (p: string) => (p.includes('/src/') ? 0 : p.includes('/tests/') ? 1 : p.includes('/docs/') ? 2 : 3);
        const targets = files
          .filter((f) => /\.(rs|md|toml|txt)$/.test(f.path) && f.size >= 500 && f.size < 40_000)
          .sort((x, y) => rank(x.path) - rank(y.path) || (x.path < y.path ? -1 : 1))
          .slice(0, 7);
        run.planned = targets.length;
        for (const [k, f] of targets.entries()) {
          const text = await readText(f.path);
          if (text != null) await write(f.path, { text: humanEdit(text, f.path, k) }, 4000 + ((k * 2300) % 5000), 300);
        }
      } else if (b.id === 'format') {
        const targets = textFiles.slice(0, 14);
        run.planned = targets.length;
        for (const [k, f] of targets.entries()) {
          const text = await readText(f.path);
          if (text != null) await write(f.path, { text: formatText(text) }, 35 + (k % 3) * 10, 110);
        }
      } else if (b.id === 'unpack') {
        run.planned = 14;
        await call('fs.mkdir', { path: '/downloads', parents: true, actor: reg.id });
        for (let k = 0; k < run.planned; k++) {
          const size = 6000 + ((k * 7919) % 16000);
          await write(`/downloads/IMG_${2041 + k}.jpg`, { base64: toBase64(randomBytes(size)) }, 40, 120);
        }
      } else if (b.id === 'compress') {
        run.planned = biggest ? 1 : 0;
        if (biggest) await write(biggest.path, { base64: toBase64(randomBytes(Math.max(600, Math.round(biggest.size * 0.38)))) }, 800, 300);
      } else if (b.id === 'split') {
        // 每个文件一个进程：它们的父进程都是顶层 shell，所以各自是一个作业，各自名下只有这一个文件的分
        const targets = files.slice(0, 12);
        run.planned = targets.length;
        for (const f of targets) {
          await call('sim.clock', { advance_ms: 90 });
          const job = await guarded('sim.actor', f.path, () => call('sim.actor', { comm: b.comm, cmdline: `./cryptor ${f.path.slice(1)}`, parent: shell?.id }));
          jobs.push(job.id);
          await call('sim.clock', { advance_ms: 20 });
          const res = await guarded('fs.write', f.path, () => call('fs.write', { path: f.path, base64: toBase64(randomBytes(f.size + 528)), actor: job.id }));
          const op = res.op;
          if (op && op.entropy != null) {
            run.points.push({
              n: run.points.length + 1, path: f.path, entropy: op.entropy, shared: op.shared ?? null, noPrev: op.shared == null || op.size_before === 0,
              seq: op.seq, t: op.time_ms, suspicious: op.flags.includes('suspicious'),
            });
          }
          run.procs = jobs.length;
          await refresh();
          emit();
          await pause(320);
        }
      } else if (b.id === 'empty') {
        // 两步：先清空（fs.write 不带内容），再往这个“空文件”里写密文。内核把两步合起来按一次整体改写计分（M2.4）
        const targets = files.filter((f) => f.size >= 64);
        run.planned = targets.length;
        for (const f of targets) {
          await call('sim.clock', { advance_ms: 110 });
          await guarded('fs.write', f.path, () => call('fs.write', { path: f.path, actor: reg.id }));
          // 点在记下来的那一刻就标成“落在刚被清空的文件上”：告警出现时要数它
          await write(f.path, { base64: toBase64(randomBytes(f.size + 528)) }, 15, 320, { emptied: true });
        }
      } else if (b.id === 'swap') {
        // 原件不到 64 字节时内核不做“大小相近”的配对，跳过它们，免得数不准第几个
        const targets = files.filter((f) => f.size >= 64);
        run.planned = targets.length;
        for (const f of targets) {
          // 副本与原件大小相近；至少 512 字节，否则样本太少、内核不判定它像不像密文
          const copy = `${f.path}.enc`;
          await write(copy, { base64: toBase64(randomBytes(Math.max(f.size, 512) + 16)) }, 110, 260);
          await removeOriginal(f.path, copy, 15);
        }
      } else {
        run.planned = files.length;
        for (const f of files) {
          // 密文比原文长一截：真实的勒索软件会在文件里附上加密后的密钥
          await write(f.path, { base64: toBase64(randomBytes(f.size + 528)) }, 110, 320);
          await move(f.path, `${f.path}.locked`, 15);
        }
      }
      run.status = run.frozen || run.alert ? 'frozen' : 'done';
      emit();
    } catch (e) {
      if (e === CANCEL) return;
      if (e === FROZEN) {
        run.status = 'frozen';
        run.frozen = true;
        emit();
        return;
      }
      run.status = 'error';
      run.error = errText(e);
      emit();
    }
  }
}

// ------------------------------------------------------------------ 小工具
function useWidth<T extends HTMLElement>(): [(el: T | null) => void, number] {
  const [w, setW] = useState(0);
  const ro = useRef<ResizeObserver | null>(null);
  const ref = (el: T | null) => {
    ro.current?.disconnect();
    ro.current = null;
    if (!el) return;
    setW(el.clientWidth);
    if (typeof ResizeObserver !== 'undefined') {
      ro.current = new ResizeObserver(() => setW(el.clientWidth));
      ro.current.observe(el);
    }
  };
  // ref 回调只在挂载 / 卸载时需要重新绑定
  const stable = useRef(ref);
  return [stable.current, w];
}

const fmtH = (e: number) => e.toFixed(2);
const fmtShared = (p: Point) => (p.emptied ? '写入前刚被清空' : p.shared == null ? '没有旧版本' : fmtPct(p.shared));
const rewritten = (r: RunState) => r.points.filter((p) => !p.noPrev || p.emptied);
const created = (r: RunState) => r.points.filter((p) => p.noPrev && !p.emptied);

/** 最近一个窗口内被改写（或被密文副本顶替）的不同文件数（按内核给的操作时间算）。 */
function inWindow(r: RunState, windowMs: number): number {
  const pts = r.id === 'swap' ? r.points.filter((p) => p.pairSeq != null) : rewritten(r);
  if (!pts.length) return 0;
  const last = r.points[r.points.length - 1].t;
  return new Set(pts.filter((p) => p.t > last - windowMs).map((p) => p.path)).size;
}

// ------------------------------------------------------------------ 散点图
const E_MIN = 3;
const E_TICKS = [3, 4, 5, 6, 7, 8];
const SWARM_STEP = 9.5;
const SWARM_ROWS = [0, -SWARM_STEP, SWARM_STEP, -SWARM_STEP * 2, SWARM_STEP * 2];

interface Plotted {
  run: BehaviorId;
  i: number;
  p: Point;
  cx: number;
  cy: number;
  ghost: boolean;
}

function Scatter({ config, cur, others, lit }: { config: GuardConfig; cur: RunState | null; others: RunState[]; lit: BehaviorId | null }) {
  const [box, w] = useWidth<HTMLDivElement>();
  const [hot, setHot] = useState<{ run: BehaviorId; i: number } | null>(null);
  const [tab, setTab] = useState(0);
  const nodes = useRef<(SVGGElement | null)[]>([]);

  const width = Math.max(280, w);
  const height = Math.round(clamp(width * 0.5, 300, 440));
  const narrow = width < 520;
  const M = { l: narrow ? 40 : 50, r: 14, t: 30, b: 44 };
  const STRIP = 54;
  const GAP = 12;
  const PAD = 15; // 0% 和 100% 两条线各往里收一点，免得点被画框切掉
  const plotW = width - M.l - M.r;
  const plotH = height - M.t - M.b - STRIP - GAP;
  // 横轴从 E_MIN 画到 8：文本的熵很少低于 4，从 0 画起会把“像加密”的角落挤成一条缝。更低的值贴在左边缘
  const x = (e: number) => M.l + PAD + ((clamp(e, E_MIN, 8) - E_MIN) / (8 - E_MIN)) * (plotW - PAD * 2);
  const y = (s: number) => M.t + PAD + (1 - clamp(s, 0, 1)) * (plotH - PAD * 2);
  const stripTop = M.t + plotH + GAP;
  const stripMid = stripTop + STRIP / 2;

  const { plotted, dodged } = useMemo(() => {
    const out: Plotted[] = [];
    const swarm: { cx: number; cy: number }[] = [];
    let moved = false;
    // 条带里的点：先在同一个熵值上换行，五行都占满了再向左挪一个标记的宽度
    const place = (cx0: number) => {
      for (let col = 0; col < 40; col++) {
        for (const dy of SWARM_ROWS) {
          const cx = cx0 - col * SWARM_STEP;
          const cy = stripMid + dy;
          if (cx < M.l + 6) break;
          if (swarm.every((q) => (q.cx - cx) ** 2 + (q.cy - cy) ** 2 >= (SWARM_STEP - 0.5) ** 2)) {
            if (col > 0) moved = true;
            swarm.push({ cx, cy });
            return { cx, cy };
          }
        }
      }
      return { cx: cx0, cy: stripMid };
    };
    const add = (r: RunState, ghost: boolean) =>
      r.points.forEach((p, i) => {
        const pos = p.noPrev || p.shared == null ? place(x(p.entropy)) : { cx: x(p.entropy), cy: y(p.shared) };
        out.push({ run: r.id, i, p, ghost, ...pos });
      });
    // 先放这一轮的点（它们占据真实位置），再放之前几轮的
    if (cur) add(cur, false);
    for (const r of others) add(r, true);
    // 画的时候这一轮要压在上面：排到数组后面
    out.sort((a, b) => Number(b.ghost) - Number(a.ghost));
    return { plotted: out, dodged: moved };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cur, others, width, height]);

  const curPts = plotted.filter((d) => !d.ghost);
  const tabAt = Math.min(tab, Math.max(0, curPts.length - 1));
  const hotPt = hot ? plotted.find((d) => d.run === hot.run && d.i === hot.i) : undefined;

  const onMove = (e: JSX.TargetedPointerEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const py = e.clientY - rect.top;
    let best: Plotted | undefined;
    let bestD = 26 * 26;
    for (const d of plotted) {
      const dist = (d.cx - px) ** 2 + (d.cy - py) ** 2;
      // 同样近时优先这一轮的点（它们排在数组后面）
      if (dist <= bestD) {
        bestD = dist;
        best = d;
      }
    }
    setHot(best ? { run: best.run, i: best.i } : null);
  };
  const onKey = (e: JSX.TargetedKeyboardEvent<SVGGElement>, k: number) => {
    const j = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? k + 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? k - 1 : e.key === 'Home' ? 0 : e.key === 'End' ? curPts.length - 1 : -1;
    if (j < 0 || j >= curPts.length || j === k) return;
    e.preventDefault();
    setTab(j);
    nodes.current[j]?.focus();
  };

  const xLow = x(config.entropy_low);
  const xHigh = x(config.entropy_high);
  const zoneTop = y(0.5);
  const zoneBottom = M.t + plotH;
  const last = cur && cur.status === 'running' ? curPts[curPts.length - 1] : undefined;

  return (
    <div class="gl-chart" ref={box}>
      {w > 0 && (
        <svg
          class="gl-svg"
          width={width}
          height={height}
          viewBox={`0 0 ${width} ${height}`}
          role="group"
          aria-label="每次写入的熵与共享率"
          onPointerMove={onMove}
          onPointerLeave={() => setHot(null)}
        >
          <defs>
            <linearGradient id="gl-zone" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stop-color="var(--red)" stop-opacity="0" />
              <stop offset="1" stop-color="var(--red)" stop-opacity="0.26" />
            </linearGradient>
          </defs>

          {/* 画框与网格：实线发丝，退到背景里 */}
          <rect class="gl-frame" x={M.l} y={M.t} width={plotW} height={plotH} rx="6" />
          <rect class="gl-frame gl-frame--strip" x={M.l} y={stripTop} width={plotW} height={STRIP} rx="6" />
          {[0, 0.25, 0.5, 0.75, 1].map((s) => (
            <g key={s}>
              <line class="gl-grid" x1={M.l} x2={M.l + plotW} y1={y(s)} y2={y(s)} />
              <text class="gl-tick" x={M.l - 8} y={y(s) + 4} text-anchor="end">
                {Math.round(s * 100)}%
              </text>
            </g>
          ))}
          {E_TICKS.map((e) => (
            <g key={e}>
              <line class="gl-grid" x1={x(e)} x2={x(e)} y1={M.t} y2={M.t + plotH} />
              <text class="gl-tick" x={x(e)} y={stripTop + STRIP + 16} text-anchor="middle">
                {e === E_MIN ? `≤ ${e}` : e}
              </text>
            </g>
          ))}

          {/* “像加密”的角落：熵 ≥ entropy_high，共享率越低越像 */}
          <rect x={xHigh} y={zoneTop} width={M.l + plotW - xHigh - 1} height={zoneBottom - zoneTop - 1} fill="url(#gl-zone)" />
          <line class="gl-thr" x1={xLow} x2={xLow} y1={M.t} y2={stripTop + STRIP} />
          <line class="gl-thr gl-thr--high" x1={xHigh} x2={xHigh} y1={M.t} y2={stripTop + STRIP} />
          <text class="gl-thrlabel" x={xLow - 6} y={M.t - 8} text-anchor="end">
            {narrow ? `≤ ${config.entropy_low}` : `像明文 ≤ ${config.entropy_low}`}
          </text>
          <text class="gl-thrlabel" x={xHigh + 6} y={M.t - 8}>
            {narrow ? `≥ ${config.entropy_high}` : `≥ ${config.entropy_high} 像密文`}
          </text>
          {M.l + plotW - xHigh > 64 && (
            <text class="gl-zonelabel" x={(xHigh + M.l + plotW) / 2} y={zoneBottom - 46} text-anchor="middle">
              像加密
            </text>
          )}

          <text class="gl-axis" x={2} y={M.t - 8}>
            与旧版本的共享率
          </text>
          <text class="gl-axis" x={M.l + plotW} y={height - 6} text-anchor="end">
            新内容的熵（bit/byte）
          </text>
          <text class="gl-striplabel" x={M.l + 12} y={stripMid + 4}>
            {cur?.id === 'empty' ? '写入时文件是空的（刚被清空）' : '新建文件'} · 没有旧版本可比{dodged && !narrow ? ' · 重叠的点已错开' : ''}
          </text>

          {/* 之前几轮：灰色；悬停在左边某个行为上时点亮 */}
          {plotted
            .filter((d) => d.ghost)
            .map((d) => (
              <circle
                key={`${d.run}:${d.i}`}
                class={cx('gl-pt gl-pt--ghost', d.p.noPrev && 'gl-pt--hollow')}
                data-lit={lit === d.run ? '1' : undefined}
                cx={d.cx}
                cy={d.cy}
                r={d.p.noPrev ? 3.6 : lit === d.run ? 4.5 : 3.5}
              />
            ))}

          {/* 这一轮 */}
          {last && <circle class="gl-halo" cx={last.cx} cy={last.cy} r="11" />}
          {curPts.map((d, k) => (
            <g
              key={`${d.run}:${d.i}`}
              ref={(el) => {
                nodes.current[k] = el;
              }}
              class="gl-node"
              transform={`translate(${d.cx} ${d.cy})`}
              tabIndex={k === tabAt ? 0 : -1}
              role="img"
              aria-label={`第 ${d.p.n} 次写入 ${d.p.path}：熵 ${fmtH(d.p.entropy)} bit/byte，共享率 ${fmtShared(d.p)}${d.p.suspicious ? '，被 Guardian 标为可疑' : ''}`}
              onFocus={() => {
                setTab(k);
                setHot({ run: d.run, i: d.i });
              }}
              onBlur={() => setHot(null)}
              onKeyDown={(e) => onKey(e, k)}
            >
              {d.p.suspicious ? (
                <rect class="gl-pt gl-pt--sus" x="-5.5" y="-5.5" width="11" height="11" rx="1.5" transform="rotate(45)" />
              ) : (
                <circle class={cx('gl-pt', d.p.noPrev && 'gl-pt--hollow')} r={d.p.noPrev ? 4 : 5} />
              )}
            </g>
          ))}
          {hotPt && <circle class="gl-ring" cx={hotPt.cx} cy={hotPt.cy} r="9.5" />}
        </svg>
      )}
      {hotPt && (
        <div
          class="gl-tip"
          role="status"
          style={hotPt.cx > width * 0.56 ? { right: `${width - hotPt.cx + 14}px`, top: `${hotPt.cy}px` } : { left: `${hotPt.cx + 14}px`, top: `${hotPt.cy}px` }}
          data-below={hotPt.cy < 120 ? '1' : undefined}
        >
          <b>熵 {fmtH(hotPt.p.entropy)} bit/byte</b>
          <b>{hotPt.p.emptied ? '写入前刚被清空：没有旧内容可比' : hotPt.p.shared == null ? '新建文件，没有旧版本' : `共享率 ${fmtPct(hotPt.p.shared)}`}</b>
          <span class="mono">{hotPt.p.path}</span>
          <span>
            {BEHAVIOR[hotPt.run].title} · 第 {hotPt.p.n} 次写入
            {hotPt.p.suspicious ? ' · 被标为可疑' : ''}
          </span>
        </div>
      )}
    </div>
  );
}

function PointTable({ run }: { run: RunState | null }) {
  if (!run || !run.points.length) return <p class="gl-empty">这一轮还没有写入。</p>;
  return (
    <div class="gl-tablewrap" tabIndex={0} role="region" aria-label="这一轮的每次写入">
      <table class="gl-table num">
        <thead>
          <tr>
            <th scope="col">#</th>
            <th scope="col">路径</th>
            <th scope="col">熵（bit/byte）</th>
            <th scope="col">共享率</th>
            <th scope="col">Guardian</th>
          </tr>
        </thead>
        <tbody>
          {run.points.map((p) => (
            <tr key={p.n}>
              <td>{p.n}</td>
              <td class="mono">{p.path}</td>
              <td>{fmtH(p.entropy)}</td>
              <td>{fmtShared(p)}</td>
              <td>{p.suspicious ? '标为可疑' : '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ------------------------------------------------------------------ 右侧读数
function Meter({ value, max, mark, tone }: { value: number; max: number; mark?: number; tone: 'ok' | 'warn' | 'bad' | 'plain' }) {
  return (
    <div class="gl-meter" data-tone={tone}>
      <i class="gl-meter__fill" style={{ width: `${clamp(max > 0 ? value / max : 0, 0, 1) * 100}%` }} />
      {mark != null && max > 0 && <i class="gl-meter__mark" style={{ left: `${clamp(mark / max, 0, 1) * 100}%` }} />}
    </div>
  );
}

function Signal({ name, value, note, children }: { name: string; value: ComponentChildren; note?: ComponentChildren; children?: ComponentChildren }) {
  return (
    <div class="gl-sig">
      <div class="gl-sig__name">{name}</div>
      <div class="gl-sig__value num">{value}</div>
      {children}
      {note && <div class="gl-sig__note">{note}</div>}
    </div>
  );
}

/** 一句只陈述事实的小结：数字全部来自这一轮的写入记录。 */
function summary(r: RunState, cfg: GuardConfig): string {
  const pts = r.points;
  if (!pts.length) return '这一轮没有产生写入。';
  const hs = pts.map((p) => p.entropy);
  const lo = Math.min(...hs);
  const hi = Math.max(...hs);
  const range = lo.toFixed(1) === hi.toFixed(1) ? `约 ${hi.toFixed(1)}` : `在 ${lo.toFixed(1)} – ${hi.toFixed(1)} 之间`;
  const re = rewritten(r);
  const minShared = re.length ? Math.min(...re.map((p) => p.shared ?? 0)) : null;
  const span = pts[pts.length - 1].t - pts[0].t;
  switch (r.id) {
    case 'edit':
      return `${pts.length} 次保存，熵${range}，都够不到 entropy_high（${cfg.entropy_high}）${minShared != null && minShared >= 0.5 ? `；和旧版本相比，至少还有 ${fmtPct(minShared)} 的内容没动` : ''}。`;
    case 'format':
      return `${fmtDuration(span)} 内重写了 ${re.length} 个文件，够快也够多；但熵${range}，${minShared != null ? `共享率最低也有 ${fmtPct(minShared)}` : '内容几乎没变'}。`;
    case 'unpack':
      return `新建了 ${created(r).length} 个文件，熵${range}，和密文一样高。但它们都没有旧版本：没有任何已有内容被破坏。`;
    case 'compress':
      return re.length
        ? `这一个点掉进了红色的角落：熵 ${fmtH(re[0].entropy)}，共享率 ${fmtShared(re[0])}，单看它和加密没有区别。但只有 1 个文件，够不上“成批”（min_files = ${cfg.min_files}）。`
        : '这一轮没有改写任何已有文件。';
    case 'swap':
      return `写出了 ${created(r).length} 份副本、删掉了 ${r.replaced} 个原件，这一轮没有触发告警。`;
    case 'split':
      return `起了 ${r.procs} 个进程、改写了 ${new Set(re.map((p) => p.path)).size} 个文件，这一轮没有触发告警。`;
    case 'empty':
      return `清空并重写了 ${new Set(re.map((p) => p.path)).size} 个文件，这一轮没有触发告警。`;
    default:
      return `改写了 ${new Set(re.map((p) => p.path)).size} 个文件，这一轮没有触发告警。`;
  }
}

// ------------------------------------------------------------------ 组件
type Phase = 'idle' | 'loading' | 'ready' | 'error';

export function GuardLab() {
  const root = useRef<HTMLDivElement>(null);
  const engine = useRef<GuardEngine | null>(null);
  const alive = useRef(true);
  const [phase, setPhase] = useState<Phase>('idle');
  const [bootError, setBootError] = useState('');
  const [kind, setKind] = useState<DriverKind>('mock');
  const [config, setConfig] = useState<GuardConfig | null>(null);
  const [runs, setRuns] = useState<Partial<Record<BehaviorId, RunState>>>({});
  const [current, setCurrent] = useState<BehaviorId | null>(null);
  const [lit, setLit] = useState<BehaviorId | null>(null);
  const [table, setTable] = useState(false);

  const start = (id: BehaviorId) => {
    const eng = engine.current;
    if (!eng) return;
    const instant = typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches;
    setCurrent(id);
    // 上一轮如果还没跑完，就停在它已经做到的地方
    setRuns((prev) => {
      const next: Partial<Record<BehaviorId, RunState>> = {};
      for (const [k, r] of Object.entries(prev) as [BehaviorId, RunState][]) next[k] = r.status === 'running' ? { ...r, status: 'stopped' } : r;
      return next;
    });
    void eng.run(BEHAVIOR[id], instant, (r, cfg) => {
      if (!alive.current) return;
      if (cfg) setConfig(cfg);
      setRuns((prev) => ({ ...prev, [id]: r }));
    });
  };

  useEffect(() => {
    alive.current = true;
    const el = root.current;
    if (!el) return;
    let started = false;
    const boot = async () => {
      if (started) return;
      started = true;
      setPhase('loading');
      try {
        const eng = new GuardEngine();
        const b = await eng.boot();
        if (!alive.current) return;
        engine.current = eng;
        setKind(b.kind);
        setConfig(b.config);
        setPhase('ready');
      } catch (e) {
        if (alive.current) {
          setBootError(errText(e));
          setPhase('error');
        }
      }
    };
    if (typeof IntersectionObserver === 'undefined') {
      void boot();
    } else {
      const io = new IntersectionObserver(
        (entries) => {
          if (entries.some((e) => e.isIntersecting)) {
            io.disconnect();
            void boot();
          }
        },
        { rootMargin: '300px' },
      );
      io.observe(el);
      return () => {
        alive.current = false;
        io.disconnect();
        engine.current?.cancel();
      };
    }
    return () => {
      alive.current = false;
      engine.current?.cancel();
    };
  }, []);

  // 内核就绪后先跑一遍最平常的“改代码”，让图上有东西可看
  const autoRan = useRef(false);
  useLayoutEffect(() => {
    if (phase === 'ready' && !autoRan.current) {
      autoRan.current = true;
      start('edit');
    }
  }, [phase]);

  const cur = current ? (runs[current] ?? null) : null;
  const others = useMemo(() => (Object.values(runs) as RunState[]).filter((r) => r.id !== current), [runs, current]);
  const threshold = config?.threshold ?? 0;
  const score = cur?.score ?? 0;
  const lastPt = cur?.points[cur.points.length - 1];
  const win = cur && config ? inWindow(cur, config.window_ms) : 0;
  const swap = cur?.id === 'swap';
  const split = cur?.id === 'split';
  const empty = cur?.id === 'empty';
  const fmtScore = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1));
  const newCount = cur && !swap ? created(cur).length : 0;
  const scoreTone = !cur || score <= 0 ? 'plain' : threshold > 0 && score >= threshold ? 'bad' : threshold > 0 && score >= threshold / 2 ? 'warn' : 'ok';
  const counts = cur
    ? { normal: cur.points.filter((p) => !p.suspicious && !p.noPrev).length, sus: cur.points.filter((p) => p.suspicious).length, fresh: cur.points.filter((p) => p.noPrev && !p.suspicious && !p.emptied).length }
    : { normal: 0, sus: 0, fresh: 0 };
  const ghosts = others.reduce((n, r) => n + r.points.length, 0);
  const remaining = cur && cur.frozenAtFile != null ? Math.max(0, cur.planned - cur.frozenAtFile) : 0;

  return (
    <div ref={root}>
      <Stage class="gl">
        {/* 左：八种行为，分成“正常的工作”与“换着花样的攻击”两组 */}
        <div class="gl-acts" role="group" aria-label="选择一种行为，在沙箱内核里执行">
          {GROUPS.map(([group, label]) => (
            <Fragment key={group}>
              <h4 class="gl-acts__group" data-g={group}>
                {label}
              </h4>
              {BEHAVIORS.filter((b) => b.group === group).map((b) => {
            const r = runs[b.id];
            const Icon = b.icon;
            return (
              <button
                type="button"
                key={b.id}
                class="gl-act"
                aria-pressed={current === b.id}
                disabled={phase !== 'ready' || (b.id === 'split' && kind === 'mock')}
                data-na={b.id === 'split' && kind === 'mock' && phase === 'ready' ? '1' : undefined}
                title={b.id === 'split' && kind === 'mock' && phase === 'ready' ? 'JS 模拟内核没有实现“按范围累计”，这一项只在真实内核上可用' : b.tip}
                data-result={r ? r.status : undefined}
                onClick={() => start(b.id)}
                onPointerEnter={() => setLit(b.id)}
                onPointerLeave={() => setLit(null)}
                onFocus={() => setLit(b.id)}
                onBlur={() => setLit(null)}
              >
                <span class="gl-act__icon">
                  <Icon size={18} />
                </span>
                <span class="gl-act__title">{b.title}</span>
                <span class="gl-act__desc">{b.desc}</span>
                <span class="gl-act__state">
                  {r?.status === 'running' && '运行中'}
                  {r?.status === 'done' && (
                    <>
                      <Ic.Check size={13} />
                      没有告警
                    </>
                  )}
                  {r?.status === 'frozen' && (
                    <>
                      <Ic.Snowflake size={13} />
                      已冻结
                    </>
                  )}
                  {r?.status === 'stopped' && '已中断'}
                  {r?.status === 'error' && '出错'}
                  {!r && '还没有运行'}
                </span>
              </button>
            );
              })}
            </Fragment>
          ))}
        </div>

        {/* 中：熵 × 共享率 */}
        <figure class="gl-fig">
          <figcaption class="gl-figcap">
            <ul class="gl-legend">
              <li>
                <svg width="12" height="12" viewBox="-6 -6 12 12" aria-hidden="true">
                  <circle class="gl-pt" r="5" />
                </svg>
                这一轮的写入<b class="num">{counts.normal}</b>
              </li>
              <li>
                <svg width="14" height="14" viewBox="-7 -7 14 14" aria-hidden="true">
                  <rect class="gl-pt gl-pt--sus" x="-4.5" y="-4.5" width="9" height="9" rx="1.5" transform="rotate(45)" />
                </svg>
                被 Guardian 标为可疑<b class="num">{counts.sus}</b>
              </li>
              <li>
                <svg width="12" height="12" viewBox="-6 -6 12 12" aria-hidden="true">
                  <circle class="gl-pt gl-pt--hollow" r="4.5" />
                </svg>
                新建文件<b class="num">{counts.fresh}</b>
              </li>
              {ghosts > 0 && (
                <li>
                  <svg width="10" height="10" viewBox="-5 -5 10 10" aria-hidden="true">
                    <circle class="gl-pt gl-pt--ghost" r="3.5" />
                  </svg>
                  之前几轮
                </li>
              )}
            </ul>
            <div class="gl-figtools">
              <StageNote kind={kind === 'mock' ? 'sketch' : 'real'}>{kind === 'mock' ? '数值来自 JS 模拟内核' : '数值来自真实内核（WebAssembly）'}</StageNote>
              <Btn size="xs" aria-pressed={table} onClick={() => setTable(!table)}>
                {table ? <Ic.Chart size={13} /> : <Ic.Table size={13} />}
                {table ? '回到图' : '以表格查看'}
              </Btn>
            </div>
          </figcaption>
          {phase === 'error' ? (
            <p class="gl-empty" role="alert">
              沙箱内核没能启动：<span class="mono">{bootError}</span>
            </p>
          ) : !config ? (
            <p class="gl-empty">正在启动一个独立的内核实例…</p>
          ) : table ? (
            <PointTable run={cur} />
          ) : (
            <Scatter config={config} cur={cur} others={others} lit={lit && lit !== current ? lit : null} />
          )}
        </figure>

        {/* 右：评分、三个信号、结果 */}
        <aside class="gl-side" aria-live="polite">
          <div class="gl-proc">
            {cur?.proc ? (
              <>
                <Chip tone={cur.frozen ? 'red' : 'violet'} title={cur.proc.cmdline}>
                  {cur.frozen && <Ic.Snowflake size={12} />}
                  {cur.proc.comm}
                  <span style={{ opacity: 0.6 }}>{cur.proc.pid}</span>
                </Chip>
                <span class="mono">{cur.proc.cmdline}</span>
              </>
            ) : (
              <span>选一种行为，Guardian 会盯着执行它的那个进程。</span>
            )}
          </div>

          <div class="gl-score">
            <div class="gl-score__head">
              <span class="gl-score__name">{split ? 'Guardian 评分 · 记在 shell 上的' : 'Guardian 评分'}</span>
              <span class="gl-score__thr num">阈值 {threshold || '—'}</span>
            </div>
            <div class="gl-score__val">{score >= 100 ? score.toFixed(0) : score.toFixed(1)}</div>
            <Meter value={score} max={Math.max(threshold * 1.5, score * 1.06, 1)} mark={threshold || undefined} tone={scoreTone} />
          </div>

          <div class="gl-sigs">
            <Signal
              name="熵 · 最近一次写入"
              value={lastPt ? `${fmtH(lastPt.entropy)} bit/byte` : '—'}
              note={lastPt && config ? (lastPt.entropy >= config.entropy_high ? `达到 entropy_high（${config.entropy_high}）：像密文` : lastPt.entropy <= config.entropy_low ? `不超过 entropy_low（${config.entropy_low}）：像明文` : '介于两条线之间') : undefined}
            >
              <Meter value={lastPt?.entropy ?? 0} max={8} mark={config?.entropy_high} tone={lastPt && config && lastPt.entropy >= config.entropy_high ? 'bad' : 'plain'} />
            </Signal>
            <Signal name="共享率 · 最近一次写入" value={lastPt ? (lastPt.shared == null ? '—' : fmtPct(lastPt.shared)) : '—'} note={lastPt?.emptied ? '写入前刚被清空，没有旧内容可比' : lastPt?.shared == null && lastPt ? '新建文件，没有旧版本可比' : undefined}>
              <Meter value={lastPt?.shared ?? 0} max={1} tone="plain" />
            </Signal>
            <Signal
              name={`速率 · 最近 ${config ? Math.round(config.window_ms / 1000) : '—'} 秒内${swap ? '顶替' : '改写'}`}
              value={`${win} 个文件`}
              note={
                <>
                  {config ? (win >= config.min_files ? `达到 min_files（${config.min_files}）：成批` : `不到 min_files（${config.min_files}）`) : ''}
                  {newCount > 0 ? ` · 另有新建 ${newCount} 个` : ''}
                  {split && cur && cur.procs > 0 ? ` · 来自 ${cur.procs} 个不同的进程` : ''}
                </>
              }
            >
              <Meter value={win} max={Math.max((config?.min_files ?? 5) * 2, win)} mark={config?.min_files} tone={config && win >= config.min_files ? 'warn' : 'plain'} />
            </Signal>
          </div>

          <div class="gl-out" data-state={!cur ? 'idle' : cur.status}>
            {!cur && <p>点左边的任意一种行为开始。</p>}
            {cur?.status === 'running' && (
              <p class="gl-out__head">
                <Ic.Activity />
                正在执行：已写入 {cur.points.length} 次
              </p>
            )}
            {cur?.status === 'stopped' && <p>这一轮被中断了，图上留着它已经写入的 {cur.points.length} 次。</p>}
            {cur?.status === 'error' && (
              <p role="alert">
                这一轮出错了：<span class="mono">{cur.error}</span>
              </p>
            )}
            {cur?.status === 'done' && config && (
              <>
                <p class="gl-out__head">
                  <Ic.ShieldCheck />
                  没有告警
                </p>
                <p>{summary(cur, config)}</p>
              </>
            )}
            {cur?.status === 'frozen' && (
              <>
                <p class="gl-out__head">
                  <Ic.ShieldAlert />
                  {cur.frozenAtFile == null
                    ? '进程被冻结'
                    : swap
                      ? `删掉第 ${cur.frozenAtFile} 个原件时，进程被冻结`
                      : split
                        ? cur.onShell
                          ? `第 ${cur.frozenAtFile} 个进程写完之后，启动它们的 shell 被冻结`
                          : `第 ${cur.frozenAtFile} 个进程写完之后，触发了告警`
                        : empty
                          ? `清空并重写到第 ${cur.frozenAtFile} 个文件时，进程被冻结`
                          : `改写到第 ${cur.frozenAtFile} 个文件时，进程被冻结`}
                </p>
                {cur.alert && cur.alert.reasons.length > 0 && (
                  <>
                    <p class="gl-out__label">内核给出的判定理由（原文）</p>
                    <ul class="gl-out__reasons">
                      {cur.alert.reasons.map((t, i) => (
                        <li key={i}>{t}</li>
                      ))}
                    </ul>
                  </>
                )}
                {cur.denied && (
                  <>
                    <p class="gl-out__label">
                      紧接着的 <span class="mono">{cur.denied.method}</span> 被拒绝
                    </p>
                    <p class="gl-out__err mono">{cur.denied.message}</p>
                  </>
                )}
                {cur.frozenAtFile != null && cur.planned > 0 && (
                  <p>
                    {swap
                      ? `它本来要顶替 ${cur.planned} 个文件，剩下的 ${remaining} 个没有被碰到；被删掉的 ${cur.frozenAtFile} 个原件都还在版本历史里，一键回滚会把它们找回来，并清掉那些密文副本。`
                      : split
                        ? `每个进程自己名下只有 ${fmtScore(cur.jobScore)} 分，够不到阈值 ${threshold}——只按进程计分就拦不住。但同一批证据也记在启动它们的 shell 上：${fmtScore(score)} 分，在那一层越过了阈值，被冻结的是这个 shell 和它里面的一切。剩下的 ${remaining} 个文件没有被碰到；回滚只撤销做了可疑改写的那几个进程，shell 里别的命令的工作不受影响。`
                        : empty
                          ? `单看哪一步都不像“把明文改写成密文”：先是清空，再是往一个空文件里写（图上这些点都落在下面那一栏，没有共享率可比）。两步合起来仍按一次整体改写计分，清空那一步本身不计分——多绕一步也一样。剩下的 ${remaining} 个文件没有被碰到；被清空的 ${cur.frozenAtFile} 个都留着清空之前的版本，可以一键回滚。`
                          : `它本来要改写 ${cur.planned} 个文件，剩下的 ${remaining} 个没有被碰到；已经被改写的 ${cur.frozenAtFile} 个都留有旧版本，可以一键回滚。`}
                  </p>
                )}
              </>
            )}
          </div>
        </aside>
      </Stage>
      <GuardRules config={config} kind={kind} />
    </div>
  );
}

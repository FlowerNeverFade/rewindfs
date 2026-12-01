/**
 * CDC 互动演示：改几个字，对比“定长分块”与“内容定义分块”各要重存多少。
 *
 * · CDC 一行是内核的真实输出：每次编辑都 `fs.write` 进一个独立的沙箱内核，再用 `chunks` 取切块结果；
 * · 定长一行同样由内核切：`cdc.split {fixed}`（SPEC 4.6 的纯函数），块长取内容定义分块的平均块长。
 * 两种模式自动选择：内核接受小块参数（平均 256 B）时是“显微镜模式”，整段文字按块着色；
 * 否则退回“大文件模式”，用约 200 KB 的文件、只编辑正中间的一小段。
 */
import './cdclab.css';
import type { JSX } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { Driver, DriverKind, FsConfig } from '../../api/types';
import { RewindError } from '../../api/types';
import { createSandbox } from '../../drivers';
import { bytesEqual, hash64, prng, utf8 } from '../../lib/bytes';
import { fixedSplit } from '../../lib/cdc';
import { fmtBytes, fmtPct, fmtRatio } from '../../lib/format';
import { Btn, Ic, cx } from '../../ui';
import { Stage, StageNote } from './shared';

/** 零宽空格：垫在着色层末尾，让以换行结尾的文字与 textarea 一样多出最后一行。 */
const ZWSP = String.fromCharCode(0x200b);

// ------------------------------------------------------------------ 素材
const MICRO_TEXT = [
  '# 内容定义分块（CDC）是怎么找切点的',
  '',
  '## 定长分块的毛病',
  '',
  '定长分块每隔固定的字节数切一刀。它很简单，但有一个要命的毛病：',
  '只要在文件前面插入哪怕一个字节，后面所有的内容都会整体向后挪一格，',
  '于是每一块的内容都变了，哈希也全变了，之前存过的块一个都对不上。',
  '这就是“边界偏移”问题：明明只改了一个字，却要把整个文件重新存一遍。',
  '',
  '## 让内容自己决定在哪里切',
  '',
  '内容定义分块不看“位置”，只看“内容”。它拿一个很小的滑动窗口从头扫到尾，',
  '边扫边算一个滚动哈希；当哈希的某几位恰好全是 0 时，就在这里切一刀：',
  '',
  '    fn next_cut(data: &[u8], min: usize, mask: u32, max: usize) -> usize {',
  '        let end = data.len().min(max);',
  '        let mut fp: u32 = 0;',
  '        for i in min..end {',
  '            fp = (fp << 1).wrapping_add(GEAR[data[i] as usize]);',
  '            if fp & mask == 0 {',
  '                return i + 1; // 切点只取决于它前面这一小段内容',
  '            }',
  '        }',
  '        end',
  '    }',
  '',
  '掩码里有几个 1，决定了平均多久切一刀：13 个 1 对应平均 8 KiB，14 个 1 对应平均 16 KiB。',
  'min 和 max 负责兜底：块不能太小，否则索引比数据还占地方；也不能太大，否则一处改动要重存太多。',
  'RewindFS 默认的块长是最小 4 KiB、平均 16 KiB、最大 64 KiB；',
  '这个演示为了让你看得清楚，换成了平均 256 字节的小块。',
  '',
  '## 为什么改动传不远',
  '',
  '切点由附近的内容决定，所以插入或删除只会影响它所在的那一块，偶尔再带上相邻的一两块；',
  '再往后，滑动窗口里的内容和以前一模一样，切点也就落在和以前一模一样的地方。',
  '后面那些块的哈希不变，仓库里已经有了，不需要再存一遍。',
  '',
  '它也不是魔法。为了让块长更均匀，FastCDC 会跳过每一块开头的一小段不检查，',
  '块还短的时候用更严格的条件，块已经很长了就放宽。所以一处改动有时要过两三个切点才重新对齐，',
  '你多试几次就能碰到。但不管文件有多大，被牵连的始终只是改动附近的那几块；',
  '而定长分块要重存的，是改动位置之后的全部内容。',
  '',
  '## 切完之后',
  '',
  '每一块先算 BLAKE3 哈希。这个哈希既是内容的指纹，也是它在仓库里的地址。用几行示意代码来说：',
  '',
  '    for chunk in chunks {',
  '        let hash = blake3::hash(chunk);',
  '        if !index.contains(&hash) {',
  '            segment.append(&hash, &lz4::compress(chunk)); // 仓库里没有，才真的写盘',
  '            index.insert(hash);',
  '        }',
  '        version.chunks.push(hash); // 一个版本只记“由哪些块组成”',
  '    }',
  '',
  '所以一个版本本身很小：它只是一串哈希。两个版本共享的块在磁盘上只有一份，',
  '丢掉其中一个版本也不会影响另一个；只有当一个块不再被任何版本引用时，',
  '回收历史（gc）才会真正把它从段文件里清掉。',
  '',
  '## 这对 RewindFS 意味着什么',
  '',
  'RewindFS 的每一次保存都是一个新版本。正因为绝大多数块能和上一个版本共享，',
  '“保留每一个版本”才不至于把磁盘撑爆：改一行代码，多存的只是改动附近的那一小段，',
  '而不是整个文件。相同的内容永远只存一份；把同一个文件复制一百遍，数据也还是只有那一份。',
  '',
  '现在轮到你了：在这段文字的任何地方改几个字，看看上面两行色块各有多少变成橙色。',
  '',
].join('\n');

/** 大文件模式的素材：约 200 KB 的确定性日志，正中间一小段可编辑。 */
function bigText(): { head: string; mid: string; tail: string } {
  const r = prng(0x10c5);
  const verbs = ['GET', 'GET', 'GET', 'POST', 'PUT', 'DELETE'];
  const paths = ['/orders', '/users', '/orders/export', '/login', '/healthz', '/reports/weekly'];
  const lines: string[] = [];
  let t = Date.UTC(2026, 10, 28, 8, 0, 0);
  for (let i = 0; i < 2750; i++) {
    t += 200 + ((r() * 4000) | 0);
    const ts = new Date(t).toISOString().slice(0, 19);
    const id = 50000 + ((r() * 9000) | 0);
    const status = r() < 0.94 ? 200 : r() < 0.5 ? 404 : 500;
    lines.push(`${ts} ${verbs[(r() * verbs.length) | 0]} ${paths[(r() * paths.length) | 0]}/${id} ${status} ${1 + ((r() * 240) | 0)}ms req=${((r() * 0xffffffff) >>> 0).toString(16).padStart(8, '0')}`);
  }
  const a = Math.floor(lines.length / 2) - 5;
  const b = a + 10;
  return {
    head: lines.slice(0, a).join('\n') + '\n',
    mid: lines.slice(a, b).join('\n') + '\n',
    tail: lines.slice(b).join('\n') + '\n',
  };
}

// ------------------------------------------------------------------ 内核一侧
interface Block {
  offset: number;
  len: number;
  hash: string;
  /** 不在上一版本里（需要重新存储） */
  fresh: boolean;
}

interface Snap {
  /** 第几次保存（1 = 原文） */
  version: number;
  size: number;
  cdc: Block[];
  fixed: Block[];
  /** 相对上一版本第一个不同的字节位置；原文为 null */
  editAt: number | null;
  /** 相对上一版本：去掉公共前后缀之后，删掉 / 写入了多少字节 */
  removed: number;
  inserted: number;
  /** 内核报告的“去重后真正新增的唯一字节数”（fs.write 返回的 op.new_bytes） */
  kernelNew: number;
  /** 沙箱里全部版本的逻辑大小 / 去重后大小（stats） */
  logical: number;
  unique: number;
}

interface Boot {
  micro: boolean;
  kind: DriverKind;
  config: FsConfig;
}

const PATH_MICRO = '/cdc-notes.md';
const PATH_BIG = '/access.log';

function errText(e: unknown): string {
  if (e instanceof RewindError) return e.message && e.message !== e.code ? `${e.code}: ${e.message}` : String(e.code);
  return e instanceof Error ? e.message : String(e);
}

/** 沙箱内核上的一个文件：每次 commit 写入全文并取回真实的切块结果。 */
class CdcEngine {
  private driver!: Driver;
  private actor = 0;
  private path = PATH_MICRO;
  private fixedSize = 256;
  private prev: Uint8Array | null = null;
  private prevFixed = new Set<string>();
  private version = 0;

  async boot(): Promise<Boot> {
    this.driver = await createSandbox();
    const d = this.driver;
    await d.call('sim.clock', { now_ms: Date.now() });
    let micro = false;
    try {
      // 用很小的分块参数（SPEC 4.6：sim.reset 的 chunk），几百字的文本就能切出十几块；内核不认时退回大文件模式
      await d.call('sim.reset', { seed: 'empty', chunk: { min: 64, avg: 256, max: 1024 } });
      micro = (await d.call('info', {})).config.chunk_avg === 256;
    } catch {
      micro = false;
    }
    if (!micro) await d.call('sim.reset', { seed: 'empty' });
    const info = await d.call('info', {});
    this.fixedSize = info.config.chunk_avg;
    this.path = micro ? PATH_MICRO : PATH_BIG;
    this.actor = (await d.call('sim.actor', { comm: 'editor', cmdline: `editor ${this.path.slice(1)}` })).id;
    this.prev = null;
    this.prevFixed = new Set();
    this.version = 0;
    return { micro, kind: d.kind, config: info.config };
  }

  /** 把全文保存为一个新版本；内容与上一版本相同则返回 null。 */
  async commit(text: string): Promise<Snap | null> {
    const d = this.driver;
    const bytes = utf8(text);
    if (this.prev && bytesEqual(this.prev, bytes)) return null;
    await d.call('sim.clock', { advance_ms: 500 });
    const w = await d.call('fs.write', { path: this.path, text, actor: this.actor });
    const c = await d.call('chunks', { path: this.path });
    const stats = await d.call('stats', {});
    const first = this.prev == null;
    const cdc: Block[] = c.chunks.map((k) => ({ offset: k.offset, len: k.len, hash: k.hash, fresh: !first && !k.shared }));
    // 定长分块的对照组也交给内核切（cdc.split 是纯函数，不触碰文件系统）；老内核没有这个方法时在前端切
    let fixedRaw: { offset: number; len: number; hash: string }[];
    try {
      fixedRaw = (await d.call('cdc.split', { text, fixed: this.fixedSize })).chunks;
    } catch {
      fixedRaw = fixedSplit(bytes.length, this.fixedSize).map((s) => ({ ...s, hash: hash64(bytes, s.offset, s.offset + s.len) }));
    }
    const fixed: Block[] = fixedRaw.map((s) => ({ offset: s.offset, len: s.len, hash: s.hash, fresh: !first && !this.prevFixed.has(s.hash) }));
    let editAt: number | null = null;
    let removed = 0;
    let inserted = 0;
    if (this.prev) {
      const old = this.prev;
      const n = Math.min(old.length, bytes.length);
      const cont = (b: number | undefined) => b != null && (b & 0xc0) === 0x80;
      let pre = 0;
      while (pre < n && old[pre] === bytes[pre]) pre++;
      // 公共前后缀都退到字符边界上，免得把一个汉字算成“改了半个”
      while (pre > 0 && (cont(bytes[pre]) || cont(old[pre]))) pre--;
      let suf = 0;
      while (suf < n - pre && old[old.length - 1 - suf] === bytes[bytes.length - 1 - suf]) suf++;
      while (suf > 0 && (cont(bytes[bytes.length - suf]) || cont(old[old.length - suf]))) suf--;
      editAt = pre;
      removed = old.length - pre - suf;
      inserted = bytes.length - pre - suf;
    }
    this.prev = bytes;
    this.prevFixed = new Set(fixed.map((b) => b.hash));
    this.version++;
    // 版本攒多了就回收更早的历史，免得大文件模式下沙箱越用越大
    if (this.version % 150 === 0) {
      try {
        await d.call('gc', { keep_seq: 8 });
      } catch {
        /* 回收失败不影响演示 */
      }
    }
    return {
      version: this.version,
      size: bytes.length,
      cdc,
      fixed,
      editAt,
      removed,
      inserted,
      kernelNew: w.op?.new_bytes ?? 0,
      logical: stats.logical_history_bytes,
      unique: stats.unique_bytes,
    };
  }
}

// ------------------------------------------------------------------ 工具
const freshBytes = (blocks: Block[]) => blocks.reduce((n, b) => n + (b.fresh ? b.len : 0), 0);
const freshCount = (blocks: Block[]) => blocks.reduce((n, b) => n + (b.fresh ? 1 : 0), 0);

/** 把文字按“字节偏移的切点”切成若干段；切点落在一个多字节字符中间时，整个字符归前一段。 */
function sliceByBytes(text: string, ends: number[]): string[] {
  const out: string[] = [];
  let start = 0;
  let bi = 0;
  let pos = 0;
  let i = 0;
  while (i < text.length && bi < ends.length) {
    while (bi < ends.length && ends[bi] <= pos) {
      out.push(text.slice(start, i));
      start = i;
      bi++;
    }
    const cp = text.codePointAt(i)!;
    pos += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
    i += cp > 0xffff ? 2 : 1;
  }
  if (bi < ends.length) {
    out.push(text.slice(start));
    bi++;
  } else if (start < text.length) {
    // 切块结果比文字旧了一拍（内核还没回来）：多出来的尾巴先并进最后一段
    if (out.length) out[out.length - 1] += text.slice(start);
    else out.push(text.slice(start));
  }
  while (bi++ < ends.length) out.push('');
  return out;
}

/** 文字正中间附近的一个“自然断点”（行尾或句号之后）。 */
function midBreak(text: string): number {
  const mid = Math.floor(text.length / 2);
  for (let d = 0; d < 160; d++) {
    for (const i of [mid + d, mid - d]) {
      if (i > 0 && i < text.length && (text[i - 1] === '\n' || text[i - 1] === '。')) return i;
    }
  }
  return mid;
}

const nBytes = (n: number) => (n < 1024 ? `${n} 个字节` : fmtBytes(n));

function verdict(s: Snap, micro: boolean): string {
  if (s.editAt == null) {
    return `原文 ${fmtBytes(s.size)}，内核把它切成了 ${s.cdc.length} 块。在${micro ? '下面的文字里' : '下面这一段里'}改几个字，或者点上面的按钮。`;
  }
  const what =
    s.removed === 0 ? `插入 ${nBytes(s.inserted)}` : s.inserted === 0 ? `删除 ${nBytes(s.removed)}` : `把 ${nBytes(s.removed)}换成了 ${nBytes(s.inserted)}`;
  const f = freshBytes(s.fixed);
  const c = freshBytes(s.cdc);
  const fp = s.size ? f / s.size : 0;
  const cp = s.size ? c / s.size : 0;
  let tail = '';
  if (s.kernelNew < c) {
    tail =
      s.kernelNew === 0
        ? ' 而且这些块更早的版本里存过，内核这次实际新写入 0 字节。'
        : ` 其中一部分更早的版本里存过，内核这次实际只新写入 ${fmtBytes(s.kernelNew)}。`;
  }
  if (f === 0 && c === 0) return `${what}：两种切法都没有新块。`;
  if (f > c * 1.5) return `${what}：定长分块要重存 ${fmtBytes(f)}（${fmtPct(fp)}），内容定义分块只重存 ${fmtBytes(c)}（${fmtPct(cp)}）。${tail}`;
  const both = `定长 ${fmtBytes(f)}，CDC ${fmtBytes(c)}`;
  if (s.removed === s.inserted) return `${what}：长度没变，后面的内容没有错位，两种切法都只重存被改到的那一块（${both}）。插入或删除几个字，差别才会出来。${tail}`;
  if (s.size > 0 && s.editAt / s.size > 0.75) return `${what}：改动离文件末尾很近，后面本来就没剩多少内容，两种切法差不多（${both}）。往前挪一挪再试。${tail}`;
  return `${what}：这一次两种切法差不多（${both}）。换个位置再试一次。${tail}`;
}

// ------------------------------------------------------------------ 色块条
function Strip({
  row,
  version,
  blocks,
  size,
  editAt,
  hover,
  onHover,
}: {
  row: 'fixed' | 'cdc';
  version: number;
  blocks: Block[];
  size: number;
  editAt: number | null;
  hover: number | null;
  onHover: (i: number | null) => void;
}) {
  const [active, setActive] = useState(0);
  const cur = Math.min(active, Math.max(0, blocks.length - 1));
  const onKey = (e: JSX.TargetedKeyboardEvent<HTMLButtonElement>, i: number) => {
    const j = e.key === 'ArrowRight' ? i + 1 : e.key === 'ArrowLeft' ? i - 1 : e.key === 'Home' ? 0 : e.key === 'End' ? blocks.length - 1 : -1;
    if (j < 0 || j >= blocks.length || j === i) return;
    e.preventDefault();
    setActive(j);
    (e.currentTarget.parentElement?.children[j] as HTMLElement | undefined)?.focus();
  };
  const tip = hover != null ? blocks[hover] : undefined;
  return (
    <div class="cdc-track" data-row={row}>
      <div class="cdc-track__blocks" role="group" aria-label={row === 'fixed' ? '定长分块的各个块' : '内容定义分块的各个块'}>
        {blocks.map((b, i) => (
          <button
            type="button"
            key={`${version}:${i}`}
            class="cdc-block"
            data-fresh={b.fresh ? '1' : undefined}
            data-hot={hover === i ? '1' : undefined}
            style={{ left: `${(b.offset / size) * 100}%`, width: `calc(${(b.len / size) * 100}% - 2px)` }}
            tabIndex={i === cur ? 0 : -1}
            aria-label={`第 ${i + 1} 块，${fmtBytes(b.len)}，${b.fresh ? '本次新增' : '与上一版本共享'}`}
            onPointerEnter={() => onHover(i)}
            onPointerLeave={() => onHover(null)}
            onFocus={() => {
              setActive(i);
              onHover(i);
            }}
            onBlur={() => onHover(null)}
            onKeyDown={(e) => onKey(e, i)}
          />
        ))}
        {size === 0 && <span class="cdc-track__empty">空文件：没有块</span>}
      </div>
      {editAt != null && size > 0 && <i class="cdc-track__edit" style={{ left: `${Math.min(1, editAt / size) * 100}%` }} aria-hidden="true" />}
      {tip && (
        <div class="cdc-tip" role="status" style={{ left: `${((tip.offset + tip.len / 2) / size) * 100}%` }} data-edge={tip.offset / size < 0.12 ? 'l' : (tip.offset + tip.len) / size > 0.88 ? 'r' : undefined}>
          <b>
            第 {hover! + 1} 块 · {fmtBytes(tip.len)}
          </b>
          <span>
            偏移 {tip.offset.toLocaleString('en-US')} · <span class="mono">{tip.hash.slice(0, 10)}</span>
          </span>
          <span>{tip.fresh ? '本次新增，要写进仓库' : '与上一版本共享，不用再存'}</span>
        </div>
      )}
    </div>
  );
}

function RowHead({ title, sub, blocks, size, initial }: { title: string; sub: JSX.Element | string; blocks: Block[]; size: number; initial: boolean }) {
  const f = freshBytes(blocks);
  return (
    <div class="cdc-rowhead">
      <div class="cdc-rowhead__name">
        <b>{title}</b>
        <span>{sub}</span>
      </div>
      <div class="cdc-rowhead__stat num">
        {initial ? (
          <span>共 {blocks.length} 块</span>
        ) : (
          <>
            <span>
              新增 <b>{freshCount(blocks)}</b> / {blocks.length} 块
            </span>
            <span>
              重存 <b>{fmtBytes(f)}</b>
              <i>{size ? fmtPct(f / size) : '0%'}</i>
            </span>
          </>
        )}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ 组件
type Phase = 'idle' | 'loading' | 'ready' | 'error';

export function CdcLab() {
  const root = useRef<HTMLDivElement>(null);
  const engine = useRef<CdcEngine | null>(null);
  const [phase, setPhase] = useState<Phase>('idle');
  const [error, setError] = useState('');
  const [boot, setBoot] = useState<Boot | null>(null);
  const [doc, setDoc] = useState({ head: '', mid: MICRO_TEXT, tail: '' });
  const original = useRef(doc);
  const [snap, setSnap] = useState<Snap | null>(null);
  const [hover, setHover] = useState<{ row: 'fixed' | 'cdc'; i: number } | null>(null);
  const counter = useRef(0);

  // 提交队列：输入很快时只保存最新的一份，rAF 节流，前一次没回来不发下一次
  const pending = useRef<string | null>(null);
  const busy = useRef(false);
  const raf = useRef(0);
  const alive = useRef(true);

  const pump = async () => {
    raf.current = 0;
    if (busy.current || pending.current == null || !engine.current) return;
    const text = pending.current;
    pending.current = null;
    busy.current = true;
    try {
      const s = await engine.current.commit(text);
      if (s && alive.current) setSnap(s);
    } catch (e) {
      if (alive.current) {
        setError(errText(e));
        setPhase('error');
      }
    } finally {
      busy.current = false;
      if (pending.current != null && alive.current) raf.current = requestAnimationFrame(pump);
    }
  };
  const save = (d: { head: string; mid: string; tail: string }) => {
    pending.current = d.head + d.mid + d.tail;
    if (!raf.current && !busy.current) raf.current = requestAnimationFrame(pump);
  };
  const update = (d: { head: string; mid: string; tail: string }, commit = true) => {
    setDoc(d);
    if (commit) save(d);
  };

  // 进入视口时才启动沙箱内核
  useEffect(() => {
    alive.current = true;
    const el = root.current;
    if (!el) return;
    const start = async () => {
      setPhase('loading');
      try {
        const eng = new CdcEngine();
        const b = await eng.boot();
        if (!alive.current) return;
        engine.current = eng;
        const d = b.micro ? { head: '', mid: MICRO_TEXT, tail: '' } : bigText();
        original.current = d;
        setBoot(b);
        setDoc(d);
        const s = await eng.commit(d.head + d.mid + d.tail);
        if (!alive.current) return;
        setSnap(s);
        setPhase('ready');
      } catch (e) {
        if (alive.current) {
          setError(errText(e));
          setPhase('error');
        }
      }
    };
    if (typeof IntersectionObserver === 'undefined') {
      void start();
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          io.disconnect();
          void start();
        }
      },
      { rootMargin: '400px' },
    );
    io.observe(el);
    return () => {
      alive.current = false;
      io.disconnect();
      if (raf.current) cancelAnimationFrame(raf.current);
    };
  }, []);

  const micro = boot?.micro ?? true;
  const ready = phase === 'ready' && snap != null && boot != null;

  // 快捷操作
  const ops = {
    head: () => {
      const n = ++counter.current;
      const s = micro ? `【在开头新加的第 ${n} 句话。】\n` : `# note ${n}: inserted at the very beginning\n`;
      update(micro ? { ...doc, mid: s + doc.mid } : { ...doc, head: s + doc.head });
    },
    middle: () => {
      const n = ++counter.current;
      const s = micro ? `（这是插在中间的第 ${n} 句话。）` : `# note ${n}: inserted in the middle\n`;
      const at = midBreak(doc.mid);
      update({ ...doc, mid: doc.mid.slice(0, at) + s + doc.mid.slice(at) });
    },
    tail: () => {
      const n = ++counter.current;
      const s = micro ? `末尾追加的第 ${n} 行。\n` : `# note ${n}: appended at the end\n`;
      update(micro ? { ...doc, mid: doc.mid + s } : { ...doc, tail: doc.tail + s });
    },
    cut: () => {
      const at = midBreak(doc.mid);
      const span = Math.min(micro ? 90 : 150, Math.floor(doc.mid.length / 3));
      const from = Math.max(0, at - Math.floor(span / 2));
      update({ ...doc, mid: doc.mid.slice(0, from) + doc.mid.slice(from + span) });
    },
    restore: () => update(original.current),
  };
  const dirty = doc.head !== original.current.head || doc.mid !== original.current.mid || doc.tail !== original.current.tail;

  // 文字着色：把内核给出的块边界（字节偏移）落到当前文字上
  const segments = useMemo(() => {
    if (!snap || !micro) return null;
    const parts = sliceByBytes(doc.mid, snap.cdc.map((b) => b.offset + b.len));
    return parts.map((text, i) => ({ text, fresh: snap.cdc[i]?.fresh ?? false, i }));
  }, [snap, doc.mid, micro]);

  const cfg = boot?.config;
  const midStart = utf8(doc.head).length;

  return (
    <div ref={root}>
      <Stage class="cdc">
        <div class="cdc-top">
          <div class="cdc-ops" role="group" aria-label="快捷编辑">
            <Btn size="sm" variant="primary" disabled={!ready} onClick={ops.head}>
              <Ic.Plus />
              在开头插入一句
            </Btn>
            <Btn size="sm" disabled={!ready} onClick={ops.middle}>
              <Ic.Plus />
              在中间插入一句
            </Btn>
            <Btn size="sm" disabled={!ready} onClick={ops.tail}>
              <Ic.Plus />
              在末尾追加一句
            </Btn>
            <Btn size="sm" disabled={!ready || doc.mid.length < 12} onClick={ops.cut}>
              <Ic.Scissors />
              删掉中间一段
            </Btn>
            <Btn size="sm" variant="ghost" disabled={!ready || !dirty} onClick={ops.restore}>
              <Ic.Reset />
              恢复原文
            </Btn>
          </div>
          {boot && (
            <StageNote kind={boot.kind === 'mock' ? 'sketch' : 'real'}>
              {boot.kind === 'mock' ? '两行都由 JS 模拟内核切出' : '两行都由真实内核（WebAssembly）切出'}
            </StageNote>
          )}
        </div>

        {phase === 'error' && (
          <p class="cdc-error" role="alert">
            <Ic.Warn />
            沙箱内核出错：<span class="mono">{error}</span>
          </p>
        )}

        <div class="cdc-rows" data-loading={ready ? undefined : '1'} onPointerLeave={() => setHover(null)}>
          <RowHead
            title="定长分块"
            sub={
              <>
                每 {fmtBytes(cfg?.chunk_avg ?? 256, 0)} 切一刀，与下面一行的平均块长相同
              </>
            }
            blocks={snap?.fixed ?? []}
            size={snap?.size ?? 0}
            initial={!snap || snap.editAt == null}
          />
          <Strip
            row="fixed"
            version={snap?.version ?? 0}
            blocks={snap?.fixed ?? []}
            size={snap?.size ?? 0}
            editAt={snap?.editAt ?? null}
            hover={hover?.row === 'fixed' ? hover.i : null}
            onHover={(i) => setHover(i == null ? null : { row: 'fixed', i })}
          />
          <RowHead
            title="内容定义分块"
            sub={
              cfg ? (
                <>
                  切点跟着内容走 · 块长 {fmtBytes(cfg.chunk_min, 0)} – {fmtBytes(cfg.chunk_max, 0)}，平均 {fmtBytes(cfg.chunk_avg, 0)} · 来自内核的{' '}
                  <span class="mono">chunks</span> 接口
                </>
              ) : (
                '切点跟着内容走'
              )
            }
            blocks={snap?.cdc ?? []}
            size={snap?.size ?? 0}
            initial={!snap || snap.editAt == null}
          />
          <Strip
            row="cdc"
            version={snap?.version ?? 0}
            blocks={snap?.cdc ?? []}
            size={snap?.size ?? 0}
            editAt={snap?.editAt ?? null}
            hover={hover?.row === 'cdc' ? hover.i : null}
            onHover={(i) => setHover(i == null ? null : { row: 'cdc', i })}
          />
          <div class="cdc-ruler num" aria-hidden="true">
            {[0, 0.25, 0.5, 0.75, 1].map((f) => (
              <span key={f} style={{ left: `${f * 100}%` }} data-end={f === 1 ? '1' : f === 0 ? '0' : undefined}>
                {f === 0 ? '文件开头' : f === 1 ? `${fmtBytes(snap?.size ?? 0)}` : fmtBytes((snap?.size ?? 0) * f)}
              </span>
            ))}
            {snap?.editAt != null && snap.size > 0 && (
              <em style={{ left: `${Math.min(1, snap.editAt / snap.size) * 100}%` }} data-edge={snap.editAt / snap.size > 0.9 ? 'r' : snap.editAt / snap.size < 0.1 ? 'l' : undefined}>
                从这里开始不一样
              </em>
            )}
          </div>
        </div>

        <p class="cdc-verdict" aria-live="polite">
          {phase === 'loading' || phase === 'idle' ? '正在启动一个独立的内核实例…' : snap ? verdict(snap, micro) : ''}
        </p>

        <div class="cdc-bottom">
          <div class="cdc-edit">
            <div class="cdc-edit__cap">
              {micro ? (
                <>
                  <b>直接在这里改</b>
                  <span>每次改动都会保存成一个新版本；文字下面的底色就是内核切出来的块。</span>
                </>
              ) : (
                <>
                  <b>直接在这里改</b>
                  <span>
                    这是一个约 {fmtBytes(snap?.size ?? 0, 0)} 的日志文件正中间的一段（从第 {midStart.toLocaleString('en-US')} 字节起），前后的内容没有显示。
                  </span>
                </>
              )}
            </div>
            <div class="cdc-editor" data-plain={micro ? undefined : '1'}>
              {micro && (
                <div class="cdc-editor__back" aria-hidden="true">
                  {segments?.map((s) => (
                    <span
                      key={s.i}
                      class={cx('cdc-seg', s.i % 2 ? 'cdc-seg--b' : 'cdc-seg--a')}
                      data-fresh={s.fresh ? '1' : undefined}
                      data-hot={hover?.row === 'cdc' && hover.i === s.i ? '1' : undefined}
                    >
                      {s.text}
                    </span>
                  )) ?? doc.mid}
                  {ZWSP}
                </div>
              )}
              <textarea
                class="cdc-editor__input"
                value={doc.mid}
                disabled={!ready}
                spellcheck={false}
                autocomplete="off"
                autocapitalize="off"
                wrap="soft"
                rows={micro ? undefined : 11}
                aria-label={micro ? '演示文本：在这里改几个字' : '日志文件正中间的一段：在这里改几个字'}
                onInput={(e) => update({ ...doc, mid: e.currentTarget.value }, !(e as unknown as InputEvent).isComposing)}
                onCompositionEnd={(e) => update({ ...doc, mid: e.currentTarget.value })}
              />
            </div>
          </div>

          <aside class="cdc-side">
            <ul class="cdc-legend">
              <li>
                <i data-k="shared" />
                <span>
                  <b>与上一版本共享</b>仓库里已经有了，这次不用再存
                </span>
              </li>
              <li>
                <i data-k="fresh" />
                <span>
                  <b>本次新增</b>内容变了的块，要写进仓库
                </span>
              </li>
            </ul>
            <dl class="cdc-facts">
              <div>
                <dt>已保存的版本</dt>
                <dd class="num">{snap?.version ?? '—'}</dd>
              </div>
              <div>
                <dt>全部版本加起来</dt>
                <dd class="num">{snap ? fmtBytes(snap.logical) : '—'}</dd>
              </div>
              <div>
                <dt>去重后实际要存</dt>
                <dd class="num">
                  {snap ? fmtBytes(snap.unique) : '—'}
                  {snap && snap.unique > 0 && snap.version > 1 && <i>{fmtRatio(snap.logical / snap.unique)}</i>}
                </dd>
              </div>
            </dl>
            <p class="cdc-hint">
              <Ic.Lightbulb />
              <span>试一试：打一个字，再把它删掉。第二次保存不会多占一个字节 —— 那一块更早的版本里存过，哈希一对就认出来了。</span>
            </p>
          </aside>
        </div>
      </Stage>
    </div>
  );
}

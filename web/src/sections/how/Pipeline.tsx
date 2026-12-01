/**
 * 写入流水线：同一根数据条一路变形 ——
 * 脏区间 → 4 MiB 逻辑区 → FastCDC 切块 → BLAKE3 → 去重查表 → LZ4 → 追加进段文件 → 事务日志。
 *
 * 纯示意（不依赖内核）：块长与哈希由确定性伪随机数生成。为了看得清，一个区只画 14 块。
 * 画法：所有元素都是绝对定位的 div，位置用千分比表示；换一步只是换一组位置，过渡交给 CSS。
 * 文案里跨行的中文一律写成字符串，避免 JSX 在换行处补空格。
 */
import './pipeline.css';
import type { ComponentChildren } from 'preact';
import { useEffect, useRef } from 'preact/hooks';
import { prng } from '../../lib/bytes';
import { Stage, StageNote, StepperBar, useStepper } from './shared';

const C = ({ children }: { children: ComponentChildren }) => <span class="code">{children}</span>;

// ------------------------------------------------------------------ 示意数据（确定性）
const N_CHUNKS = 14;
/** 被脏区间碰到、因而内容变了的块 */
const NEW = [4, 8, 9];

interface Chunk {
  /** 在区内的起止位置（0–1） */
  a: number;
  b: number;
  kib: number;
  hash: string;
  isNew: boolean;
  /** LZ4 之后的大小 */
  packed: number;
}

const CHUNKS: Chunk[] = (() => {
  const r = prng(0x52574e44);
  const sizes = Array.from({ length: N_CHUNKS }, () => 8.5 + r() * r() * 24);
  const total = sizes.reduce((n, v) => n + v, 0);
  const hex = () => Math.floor(r() * 0xffffff).toString(16).padStart(6, '0');
  let acc = 0;
  return sizes.map((kib, i) => {
    const a = acc / total;
    acc += kib;
    return { a, b: acc / total, kib, hash: hex(), isNew: NEW.includes(i), packed: kib * (0.36 + r() * 0.1) };
  });
})();

const span = (i: number, k: number) => CHUNKS[i].a + (CHUNKS[i].b - CHUNKS[i].a) * k;
/** 两段脏区间（区内的 0–1 位置）：一段落在第 5 块中间，一段跨在第 9、10 块的边界上 */
const DIRTY: [number, number][] = [
  [span(4, 0.3), span(4, 0.55)],
  [span(8, 0.62), span(9, 0.36)],
];

const SEG_OLD: { x: number; w: number }[] = (() => {
  const r = prng(0x5e6f11e);
  const out: { x: number; w: number }[] = [];
  let x = 0;
  while (x < 640) {
    const w = 14 + r() * 34;
    out.push({ x, w: w - 2 });
    x += w;
  }
  return out;
})();
const SEG_TAIL = SEG_OLD[SEG_OLD.length - 1].x + SEG_OLD[SEG_OLD.length - 1].w + 2;

const kib = (n: number) => `${n.toFixed(1)}K`;
const SUM_NEW = NEW.reduce((n, i) => n + CHUNKS[i].kib, 0);
const SUM_PACKED = NEW.reduce((n, i) => n + CHUNKS[i].packed, 0);

// ------------------------------------------------------------------ 版式（x 用千分比，y 用像素）
/** 整个文件视图：三个区（4 + 4 + 1.5 MiB） */
const FILE = { r0: [0, 421], r1: [421, 842], r2: [842, 1000] } as const;
/** 放大到区 1 之后：两侧的区收成窄条 */
const ZOOM = { r0: [0, 30], r1: [40, 960], r2: [970, 1000] } as const;

const Y = { bar: 44, barH: 48, hash: 100, status: 121, seg: 222, segH: 48 };

const pct = (x: number) => `${x / 10}%`;
const box = (x0: number, x1: number, top: number, height?: number) => ({
  left: pct(x0),
  width: pct(x1 - x0),
  top: `${top}px`,
  ...(height != null ? { height: `${height}px` } : {}),
});

interface Station {
  name: string;
  title: string;
  body: ComponentChildren;
}

const STATIONS: Station[] = [
  {
    name: '脏区间',
    title: '写缓冲只记下“改了哪里”',
    body: (
      <>
        {'两次 '}
        <C>write()</C>
        {' 落在一个 9.5 MiB 的文件中部。内核把数据收进写缓冲，只记下两段脏区间（偏移和长度），不碰磁盘。'}
        {'等到 close、fsync、缓冲超限或空闲超时，才开始下面的提交。'}
      </>
    ),
  },
  {
    name: '4 MiB 逻辑区',
    title: '按 4 MiB 定长分区，只处理脏的那个',
    body: '文件按 4 MiB 定长切成逻辑区，每个区独立处理。两段脏区间都落在区 1 里，所以只有它需要重新切块；区 0 和区 2 没有被碰到，新版本直接沿用它们的块列表。',
  },
  {
    name: 'FastCDC 切块',
    title: '切点跟着内容走，所以块不等长',
    body: (
      <>
        {'在区内用滚动哈希扫一遍，哈希值满足条件的位置就是切点。切点由内容决定，而不是由偏移决定，'}
        {'所以块长不等：最短 4 KiB，平均 16 KiB，最长 64 KiB。为了看得清，这里一个区只画 14 块，真实的 4 MiB 区大约有 256 块。'}
      </>
    ),
  },
  {
    name: 'BLAKE3',
    title: '哈希就是块的地址',
    body: '每一块算一个 BLAKE3 哈希。这个哈希就是块在仓库里的地址：内容相同，地址必然相同。图上只显示哈希的前 6 位。',
  },
  {
    name: '去重查表',
    title: '查得到的块，一个字节都不用再存',
    body: (
      <>
        {'拿哈希去内存索引里查。查到了，说明仓库里已经有这块数据，引用它就行；查不到的才是新块。'}
        {`这次 ${N_CHUNKS} 块里只有 ${NEW.length} 块是新的，正是被脏区间碰到的那几块。`}
      </>
    ),
  },
  {
    name: 'LZ4 压缩',
    title: '只压新块',
    body: '已有的块到上一步就结束了。剩下的新块用 LZ4 压缩：它的压缩率不算最高，但速度快，适合放在写入路径上。虚线框是压缩前的大小。',
  },
  {
    name: '追加进段文件',
    title: '追加到段文件末尾，旧数据原地不动',
    body: (
      <>
        {'压缩后的新块追加到段文件 '}
        <C>chunks-000001.seg</C>
        {' 的末尾，每条记录带 CRC 校验；内存索引里记下“哈希 → 段文件里的位置”。'}
        {'只追加、不覆盖：旧版本引用的块不会被原地改写，所以旧版本一直读得出来。'}
      </>
    ),
  },
  {
    name: '事务日志',
    title: '记一条带 seq 的事务，新版本才算数',
    body: (
      <>
        {'最后往事务日志追加一条记录：全局序号 seq、哪个 inode、新版本的块列表、是谁写的。'}
        {'这条记录写完，新版本才正式存在；崩溃之后重放日志，就能回到最后一个完整的事务。这个 seq，就是下一节里的“时间”。'}
      </>
    ),
  },
];

const prefersReduced = () => typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches;

export function Pipeline() {
  const s = useStepper(STATIONS.length, { intervalMs: 3800 });
  const st = s.step;
  const zoomed = st >= 2;
  const L = zoomed ? ZOOM : FILE;
  const r1w = L.r1[1] - L.r1[0];
  const gap = zoomed ? 2.2 : 0;
  const rail = useRef<HTMLOListElement>(null);
  const scroller = useRef<HTMLDivElement>(null);

  // 窄屏：站名一排放不下时，让当前站保持在视野里
  useEffect(() => {
    const el = rail.current?.children[st] as HTMLElement | undefined;
    const wrap = rail.current;
    if (!el || !wrap || wrap.scrollWidth <= wrap.clientWidth + 4) return;
    wrap.scrollTo({ left: el.offsetLeft - wrap.clientWidth / 2 + el.offsetWidth / 2, behavior: prefersReduced() ? 'auto' : 'smooth' });
  }, [st]);

  // 窄屏：画布可横向滚动，把这一步的看点滚到视野中间
  useEffect(() => {
    const el = scroller.current;
    if (!el || el.scrollWidth <= el.clientWidth + 4) return;
    const focus = st <= 1 ? (FILE.r1[0] + FILE.r1[1]) / 2000 : st <= 5 ? (ZOOM.r1[0] + span(6, 0.5) * (ZOOM.r1[1] - ZOOM.r1[0])) / 1000 : st === 6 ? (SEG_TAIL + 40) / 1000 : 0;
    el.scrollTo({ left: Math.max(0, focus * el.scrollWidth - el.clientWidth / 2), behavior: prefersReduced() ? 'auto' : 'smooth' });
  }, [st]);

  // 新块在段文件里的落点（按压缩后的宽度依次排在末尾）
  let tail = SEG_TAIL;
  const landing = new Map<number, [number, number]>();
  for (const i of NEW) {
    const w = (CHUNKS[i].b - CHUNKS[i].a) * (ZOOM.r1[1] - ZOOM.r1[0]) * (CHUNKS[i].packed / CHUNKS[i].kib) - 2;
    landing.set(i, [tail, tail + w]);
    tail += w + 2;
  }
  const writePtr = st >= 6 ? tail : SEG_TAIL;

  return (
    <Stage class="pl">
      <div ref={s.ref}>
        <div class="pl-top">
          <ol class="pl-rail" ref={rail} aria-label="写入流水线的八站">
            {STATIONS.map((x, i) => (
              <li key={x.name} class="pl-rail__item" data-done={i < st ? '1' : undefined}>
                <button type="button" class="pl-rail__btn" aria-current={i === st ? 'step' : undefined} onClick={() => s.go(i)}>
                  <span class="pl-rail__no num">{i + 1}</span>
                  {x.name}
                </button>
              </li>
            ))}
          </ol>
          <StageNote kind="sketch">示意</StageNote>
        </div>

        <div class="pl-scroll" ref={scroller}>
          <div class="pl-canvas" data-step={st} data-zoom={zoomed ? '1' : undefined}>
            {/* 行标题 */}
            <div class="pl-cap" style={{ top: '8px' }}>
              <span class="mono">/project/data/orders.csv</span>
              <span class="pl-cap__dim">{zoomed ? '放大：区 1（偏移 4 MiB – 8 MiB）' : '整个文件，9.5 MiB'}</span>
            </div>
            <div class="pl-legend" style={{ top: '8px' }}>
              <span class="pl-key" data-k="dirty" data-on={st <= 4 ? '1' : undefined}>
                脏区间
              </span>
              <span class="pl-key" data-k="old" data-on={st >= 4 ? '1' : undefined}>
                仓库里已有的块
              </span>
              <span class="pl-key" data-k="new" data-on={st >= 4 ? '1' : undefined}>
                新块
              </span>
              <span class="pl-key" data-k="ref" data-on={st >= 5 ? '1' : undefined}>
                {st === 5 ? '压缩前的大小' : '块列表里的引用，数据在段文件里'}
              </span>
            </div>

            {/* 第 1 步的整根数据条（垫在下面，盖住分段之间的亚像素接缝） */}
            <div class="pl-filebg" data-on={st === 0 ? '1' : undefined} style={box(0, 1000, Y.bar, Y.barH)} />
            {/* 区 0 / 区 2：没被碰到，放大后收成两侧的窄条 */}
            {(['r0', 'r2'] as const).map((k) => (
              <div key={k} class="pl-region" data-side={k} data-state={st === 0 ? 'plain' : zoomed ? 'stub' : 'idle'} style={box(L[k][0], L[k][1], Y.bar, Y.barH)}>
                <span class="pl-region__label">
                  {k === 'r0' ? '区 0' : '区 2'}
                  <em>未修改，沿用旧块列表</em>
                </span>
              </div>
            ))}
            {/* 区 1 的外框：第 2 步点名它是唯一要处理的区 */}
            <div class="pl-focus" data-on={st === 1 ? '1' : undefined} style={box(L.r1[0], L.r1[1], Y.bar - 5, Y.barH + 10)}>
              <span>区 1：有脏区间，重新切块</span>
            </div>

            {/* 文件偏移刻度（只在整文件视图里） */}
            {[
              [0, '0'],
              [421, '4 MiB'],
              [842, '8 MiB'],
              [1000, '9.5 MiB'],
            ].map(([x, label], i) => (
              <span
                key={i}
                class="pl-off num"
                data-on={!zoomed && (st === 1 || i === 0 || i === 3) ? '1' : undefined}
                data-edge={i === 0 ? 'l' : i === 3 ? 'r' : undefined}
                style={{ left: pct(x as number), top: `${Y.bar + Y.barH + 12}px` }}
              >
                {label}
              </span>
            ))}

            {/* 引用留痕：新块飞走之后，文件的块列表里仍然有这一格（指向段文件里的新块） */}
            {NEW.map((i) => {
              const c = CHUNKS[i];
              return (
                <div
                  key={`ghost${i}`}
                  class="pl-ghost"
                  data-on={st >= 5 ? '1' : undefined}
                  style={box(L.r1[0] + c.a * r1w + gap / 2, L.r1[0] + c.b * r1w - gap / 2, Y.bar, Y.barH)}
                />
              );
            })}

            {/* 数据条本身：14 个块。前两步首尾相接，看上去是一整根 */}
            {CHUNKS.map((c, i) => {
              const x0 = L.r1[0] + c.a * r1w + gap / 2;
              const x1 = L.r1[0] + c.b * r1w - gap / 2;
              const state = st < 2 ? 'solid' : st < 4 ? 'cut' : c.isNew ? 'new' : 'old';
              let style = box(x0, x1, Y.bar, Y.barH);
              if (c.isNew && st === 5) style = box(x0, x0 + (x1 - x0) * (c.packed / c.kib), Y.bar, Y.barH);
              if (c.isNew && st >= 6) {
                const [a, b] = landing.get(i)!;
                style = box(a, b, Y.seg, Y.segH);
              }
              return (
                <div key={i} class="pl-chunk" data-state={state} data-first={i === 0 ? '1' : undefined} data-last={i === N_CHUNKS - 1 ? '1' : undefined} style={style}>
                  {c.isNew && st >= 5 && <span class="pl-chunk__size num">{kib(c.packed)}</span>}
                </div>
              );
            })}

            {/* 脏区间：前两步盖在数据条上；切块之后收成块上方的一道标记 */}
            {DIRTY.map(([a, b], i) => (
              <div
                key={`dirty${i}`}
                class="pl-dirty"
                data-mode={zoomed ? 'mark' : 'fill'}
                data-fade={st >= 5 ? '1' : undefined}
                style={box(L.r1[0] + a * r1w, L.r1[0] + b * r1w, zoomed ? Y.bar - 10 : Y.bar, zoomed ? 5 : Y.barH)}
              />
            ))}
            <span class="pl-dirty-tip" data-on={st === 0 ? '1' : undefined} style={{ left: pct(L.r1[0] + DIRTY[0][0] * r1w), top: `${Y.bar + Y.barH + 12}px` }}>
              两段脏区间：数据还在写缓冲里
            </span>

            {/* 每块下方：短哈希、查表结果 */}
            {CHUNKS.map((c, i) => {
              const x0 = ZOOM.r1[0] + c.a * (ZOOM.r1[1] - ZOOM.r1[0]);
              const x1 = ZOOM.r1[0] + c.b * (ZOOM.r1[1] - ZOOM.r1[0]);
              return (
                <div key={`meta${i}`} class="pl-meta" style={{ left: pct(x0), width: pct(x1 - x0) }}>
                  <span class="pl-hash mono" data-on={st >= 3 ? '1' : undefined} data-new={st >= 4 && c.isNew ? '1' : undefined} style={{ top: `${Y.hash}px` }}>
                    {c.hash}
                  </span>
                  <span class="pl-status" data-on={st >= 4 ? '1' : undefined} data-new={c.isNew ? '1' : undefined} style={{ top: `${Y.status}px` }}>
                    {c.isNew ? (
                      '新块'
                    ) : (
                      <>
                        已有<span class="pl-wide">，跳过</span>
                      </>
                    )}
                  </span>
                </div>
              );
            })}

            {/* 第 3 步：三个长度参数 */}
            <div class="pl-note" data-on={st === 2 ? '1' : undefined} style={{ top: `${Y.hash + 4}px`, left: pct(ZOOM.r1[0]) }}>
              <span>
                最短 <b class="num">4 KiB</b>
              </span>
              <span>
                平均 <b class="num">16 KiB</b>
              </span>
              <span>
                最长 <b class="num">64 KiB</b>
              </span>
              <span class="pl-note__dim">块的边界由内容决定</span>
            </div>
            {/* 第 5 步起：这次提交的小结 */}
            <div class="pl-tally" data-on={st >= 4 ? '1' : undefined} style={{ top: `${Y.status + 34}px`, left: pct(ZOOM.r1[0]) }}>
              <span>
                查表 <b class="num">{N_CHUNKS}</b> 次
              </span>
              <span>
                已有 <b class="num">{N_CHUNKS - NEW.length}</b> 块
              </span>
              <span data-new="1">
                新块 <b class="num">{NEW.length}</b> 个，共 <b class="num">{kib(SUM_NEW)}</b>
              </span>
              <span data-new="1" data-on={st >= 5 ? '1' : undefined} class="pl-tally__late">
                压缩后 <b class="num">{kib(SUM_PACKED)}</b>
              </span>
            </div>

            {/* 段文件 */}
            <div class="pl-cap" style={{ top: `${Y.seg - 30}px` }}>
              <span class="mono">store/chunks-000001.seg</span>
              <span class="pl-cap__dim">块仓库的段文件：只在末尾追加</span>
            </div>
            <div class="pl-seg" data-on={st >= 6 ? '1' : undefined} style={box(0, 1000, Y.seg - 6, Y.segH + 12)} />
            {SEG_OLD.map((b, i) => (
              <div key={`seg${i}`} class="pl-segblk" style={box(b.x, b.x + b.w, Y.seg, Y.segH)} />
            ))}
            <div class="pl-ptr" data-on={st >= 6 ? '1' : undefined} style={{ left: pct(writePtr), top: `${Y.seg - 6}px`, height: `${Y.segH + 12}px` }}>
              <span>写指针</span>
            </div>

          </div>
        </div>

        {/* 事务日志：不随画布横向滚动 */}
        <div class="pl-walwrap">
          <div class="pl-cap">
            <span class="mono">store/journal-000001.log</span>
            <span class="pl-cap__dim">事务日志：每个操作一条，带全局序号</span>
          </div>
          <div class="pl-wal mono">
            <div class="pl-wal__line">
              <b>seq=1041</b> create ino=31 /project/notes.tmp actor=bash(1000)
            </div>
            <div class="pl-wal__line">
              <b>seq=1042</b> write{'  '}ino=12 /project/src/auth.rs chunks=1 (+1 new) actor=vim(1019)
            </div>
            <div class="pl-wal__line" data-fresh="1" data-on={st >= 7 ? '1' : undefined}>
              <b>seq=1043</b> write{'  '}ino=27 /project/data/orders.csv region=1 chunks={N_CHUNKS} (+{NEW.length} new) actor=python3(1052)
            </div>
          </div>
        </div>

        <StepperBar s={s} title={STATIONS[st].title} labels={STATIONS.map((x) => x.name)}>
          {STATIONS[st].body}
        </StepperBar>
      </div>
    </Stage>
  );
}

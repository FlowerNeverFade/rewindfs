/**
 * 一次 write() 的处理过程：请求从应用进程出发，穿过内核，到达用户态的 rewind 守护进程，再原路返回。
 * 上半是用户态、下半是内核态；橙色光点沿路径移动，每穿过一次边界就点亮一个编号。
 * 纯示意，不依赖内核；也不出现任何未经实测的耗时数字。
 *
 * 文案写法：JSX 里跨行的文字会被拼上一个空格（中文句子中间会多出空隙），
 * 所以正文一律写成字符串表达式，行内代码用 <C>。
 */
import './journey.css';
import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { Ic, cx } from '../../ui';
import { Stage, StepperBar, useStepper } from './shared';

type Pt = readonly [number, number];

const W = 1600;
const H = 500;
/** 用户态 / 内核态分界线 */
const BOUNDARY = 250;
/** 内核带里的去程 / 回程车道，守护进程内部的车道，应用进程方框的下沿 */
const LANE_OUT = 304;
const LANE_BACK = 440;
const LANE_DAEMON = 206;
const APP_BOTTOM = 196;

/** 请求走过的折线。 */
const ROUTE: Pt[] = [
  [260, APP_BOTTOM], //    0 应用进程（出发）
  [260, LANE_OUT], //      1 系统调用入口
  [570, LANE_OUT], //      2 VFS
  [855, LANE_OUT], //      3 fuse.ko
  [1100, LANE_OUT], //     4 /dev/fuse
  [1100, LANE_DAEMON], //  5 进入守护进程
  [1150, LANE_DAEMON], //  6 fuser 事件循环
  [1450, LANE_DAEMON], //  7 RewindFS 内核
  [1240, LANE_DAEMON], //  8 回到 fuser，准备回复
  [1240, LANE_BACK], //    9 回复下行
  [1100, LANE_BACK], //   10 /dev/fuse
  [855, LANE_BACK], //    11 fuse.ko
  [570, LANE_BACK], //    12 VFS
  [120, LANE_BACK], //    13 系统调用返回
  [120, APP_BOTTOM], //   14 应用进程（到达）
];

const CUM: number[] = (() => {
  const out = [0];
  for (let i = 1; i < ROUTE.length; i++) {
    out.push(out[i - 1] + Math.hypot(ROUTE[i][0] - ROUTE[i - 1][0], ROUTE[i][1] - ROUTE[i - 1][1]));
  }
  return out;
})();
const TOTAL = CUM[CUM.length - 1];
const toD = (pts: readonly Pt[]) => 'M' + pts.map((p) => p.join(' ')).join('L');
const ROUTE_D = toD(ROUTE);
/** fuse.ko 之后的这一圈是 FUSE 独有的（原生文件系统不出内核） */
const EXTRA_D = toD(ROUTE.slice(3, 12));

function pointAt(len: number): Pt {
  const l = Math.max(0, Math.min(TOTAL, len));
  let i = 1;
  while (i < CUM.length - 1 && CUM[i] < l) i++;
  const seg = CUM[i] - CUM[i - 1] || 1;
  const k = (l - CUM[i - 1]) / seg;
  return [ROUTE[i - 1][0] + (ROUTE[i][0] - ROUTE[i - 1][0]) * k, ROUTE[i - 1][1] + (ROUTE[i][1] - ROUTE[i - 1][1]) * k];
}

/** 路径与分界线的四个交点（按经过的先后）。② ③ 是 FUSE 相比原生多出来的。 */
const CROSSINGS = [
  { x: 260, len: CUM[0] + (BOUNDARY - APP_BOTTOM), extra: false },
  { x: 1100, len: CUM[4] + (LANE_OUT - BOUNDARY), extra: true },
  { x: 1240, len: CUM[8] + (BOUNDARY - LANE_DAEMON), extra: true },
  { x: 120, len: CUM[13] + (LANE_BACK - BOUNDARY), extra: false },
];
/** 两次进程切换：守护进程线程被唤醒（请求刚进入用户态）、应用线程被唤醒（回复回到 fuse.ko）。 */
const SWITCH_Y = 226;
const SWITCHES = [
  { x: 1100, y: SWITCH_Y, len: CUM[4] + (LANE_OUT - SWITCH_Y) },
  { x: 855, y: LANE_BACK, len: CUM[11] },
];

type NodeId = 'app' | 'syscall' | 'vfs' | 'fuseko' | 'devfuse' | 'fuser' | 'core';

const C = ({ children }: { children: ComponentChildren }) => <span class="code">{children}</span>;

interface Step {
  /** 光点停在 ROUTE 的第几个点 */
  stop: number;
  on: NodeId[];
  label: string;
  title: string;
  body: ComponentChildren;
  /** 这一步用到的对策（RELIEFS 的下标） */
  relief?: number[];
}

const STEPS: Step[] = [
  {
    stop: 0,
    on: ['app'],
    label: '调用 write()',
    title: '应用调用 write()',
    body: (
      <>
        {'vim 存盘、'}
        <C>cp</C>
        {' 拷文件、AI Agent 改代码，最后都落到同一个系统调用上。'}
        {'应用不知道、也不需要知道脚下是 FUSE：对它来说，这只是一个普通的挂载点。'}
      </>
    ),
  },
  {
    stop: 1,
    on: ['syscall'],
    label: '陷入内核',
    title: '陷入内核：第 1 次切换',
    body: '系统调用让 CPU 从用户态切到内核态。这一次是所有文件系统都要付的，原生文件系统也不例外。',
  },
  {
    stop: 2,
    on: ['vfs'],
    label: 'VFS',
    title: 'VFS 认出这是一个 FUSE 挂载点',
    body: (
      <>
        {'VFS 按挂载点把请求分给具体的文件系统，这里是 '}
        <C>fuse.ko</C>
        {'。如果是读操作或路径查找，并且内核的页缓存、dentry 缓存里已经有答案，'}
        {'请求走到这里就直接返回，后面的路一步都不用走。'}
      </>
    ),
    relief: [1],
  },
  {
    stop: 3,
    on: ['fuseko', 'app'],
    label: 'fuse.ko 排队',
    title: 'fuse.ko 把它包成一条 FUSE 请求',
    body: (
      <>
        <C>fuse.ko</C>
        {' 自己不存任何数据。它把这次写入装成一条 '}
        <C>WRITE</C>
        {' 请求（inode 号、偏移、数据）放进请求队列，然后让应用线程睡下，等用户态的回复。'}
      </>
    ),
  },
  {
    stop: 6,
    on: ['devfuse', 'fuser'],
    label: '进入守护进程',
    title: '经 /dev/fuse 回到用户态：第 2 次切换',
    body: (
      <>
        {'rewind 守护进程的事件循环线程一直阻塞在对 '}
        <C>/dev/fuse</C>
        {' 的 '}
        <C>read()</C>
        {' 上。内核把请求拷进它的缓冲区并唤醒它。'}
        {'原生文件系统没有这一段：这里多了一次内核态到用户态的切换、一次进程切换和一次数据拷贝。'}
      </>
    ),
    relief: [0],
  },
  {
    stop: 7,
    on: ['fuser', 'core'],
    label: 'RewindFS 处理',
    title: 'fuser 解码，RewindFS 内核处理',
    body: (
      <>
        {'fuser 解析请求头并调用 '}
        <C>Filesystem::write()</C>
        {'。适配层先把发起请求的 pid 归因到一个进程（Actor），再交给内核。'}
        {'内核此刻只把数据收进写缓冲、记下这段脏区间；切块、去重、压缩留到提交时再做，所以可以马上回复。'}
      </>
    ),
    relief: [3],
  },
  {
    stop: 10,
    on: ['fuser', 'devfuse'],
    label: '回复',
    title: '把回复写回 /dev/fuse：第 3 次切换',
    body: (
      <>
        {'守护进程把结果写回 '}
        <C>/dev/fuse</C>
        {'，这又是一次系统调用，于是再从用户态进入内核态。'}
        {'这是 FUSE 多出来的第二次切换，和上一次正好一来一回。'}
      </>
    ),
  },
  {
    stop: 11,
    on: ['fuseko', 'app'],
    label: '唤醒应用',
    title: 'fuse.ko 唤醒应用线程',
    body: (
      <>
        <C>fuse.ko</C>
        {' 按请求编号找到那条还在等待的请求，把结果填回去并唤醒应用线程：第二次进程切换。守护进程的线程则回到 '}
        <C>read()</C>
        {' 上，等下一条请求。'}
      </>
    ),
  },
  {
    stop: 14,
    on: ['app'],
    label: '返回用户态',
    title: '返回用户态：第 4 次切换',
    body: (
      <>
        {'系统调用返回，应用拿到写入的字节数，继续往下执行。从它的角度看，这只是一次慢了一点的普通 '}
        <C>write()</C>
        {'。'}
      </>
    ),
  },
  {
    stop: 14,
    on: [],
    label: '代价与对策',
    title: 'FUSE 的固定代价，以及压低它的四个办法',
    body:
      '按这条请求走过的路数下来，边界被穿过 4 次，原生文件系统只有 2 次；另有 2 次进程切换和一次额外的数据拷贝，' +
      '守护进程一侧还多做了 read、write 两次系统调用。这是把文件系统写成普通进程的固定代价，RewindFS 用下面四件事把它压低。',
    relief: [0, 1, 2, 3],
  },
];

const RELIEFS: { icon: ComponentChildren; title: string; body: ComponentChildren }[] = [
  {
    icon: <Ic.Split size={18} />,
    title: 'N 个事件循环线程',
    body: (
      <>
        {'多个线程同时等在 '}
        <C>/dev/fuse</C>
        {' 上，请求并行处理，一条慢请求不会堵住别的进程。'}
      </>
    ),
  },
  {
    icon: <Ic.Layers size={18} />,
    title: '让内核缓存挡在前面',
    body: '页缓存与 dentry / attr 缓存命中时，重复的读和路径查找在 VFS 就返回，根本不进用户态。',
  },
  {
    icon: <Ic.Crosshair size={18} />,
    title: '倒带后精确失效',
    body: (
      <>
        {'restore / undo 改了内容之后，用 '}
        <C>NOTIFY_INVAL_*</C>
        {' 只让受影响的缓存失效：读不到旧数据，其余缓存照常有效。'}
      </>
    ),
  },
  {
    icon: <Ic.Archive size={18} />,
    title: '写缓冲合并小写',
    body: '每次 write() 只把数据收进写缓冲就回复；昂贵的切块、哈希、压缩、落盘合并到提交时做一次。',
  },
];

const prefersReduced = () => typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches;
const ease = (k: number) => (k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2);

function Node({
  id,
  x,
  y,
  w,
  h,
  title,
  sub,
  mono,
  on,
  children,
}: {
  id: NodeId;
  x: number;
  y: number;
  w: number;
  h: number;
  title: string;
  sub?: string;
  mono?: boolean;
  on: boolean;
  children?: ComponentChildren;
}) {
  return (
    <g class="jn-node" data-id={id} data-on={on ? '1' : undefined}>
      <rect x={x} y={y} width={w} height={h} rx={12} />
      <text class={cx('jn-node__title', mono && 'jn-mono')} x={x + 18} y={y + 34}>
        {title}
      </text>
      {sub && (
        <text class="jn-node__sub" x={x + 18} y={y + 60}>
          {sub}
        </text>
      )}
      {children}
    </g>
  );
}

export function Journey() {
  const s = useStepper(STEPS.length, { intervalMs: 4200 });
  const step = STEPS[s.step];
  const target = CUM[step.stop];
  const [len, setLen] = useState(target);
  const lenRef = useRef(len);
  const scroller = useRef<HTMLDivElement>(null);

  // 光点沿路径移动到这一步的停靠点；减少动效时直接到位
  useEffect(() => {
    const from = lenRef.current;
    if (from === target) return;
    if (prefersReduced()) {
      lenRef.current = target;
      setLen(target);
      return;
    }
    const dur = Math.min(1500, 260 + Math.abs(target - from) * 0.9);
    const t0 = performance.now();
    let raf = requestAnimationFrame(function tick(now: number) {
      const k = Math.min(1, (now - t0) / dur);
      const v = from + (target - from) * ease(k);
      lenRef.current = v;
      setLen(v);
      if (k < 1) raf = requestAnimationFrame(tick);
    });
    return () => cancelAnimationFrame(raf);
  }, [target]);

  // 窄屏时示意图可横向滚动：让光点保持在视野里
  useEffect(() => {
    const el = scroller.current;
    if (!el || el.scrollWidth <= el.clientWidth + 4) return;
    const x = (pointAt(target)[0] / W) * el.scrollWidth;
    el.scrollTo({ left: Math.max(0, x - el.clientWidth / 2), behavior: prefersReduced() ? 'auto' : 'smooth' });
  }, [target]);

  const [dx, dy] = pointAt(len);
  const crossed = CROSSINGS.filter((c) => len >= c.len - 0.5).length;
  const switched = SWITCHES.filter((w) => len >= w.len - 0.5).length;
  const last = s.step === STEPS.length - 1;
  const on = (id: NodeId) => step.on.includes(id);
  const packet = len < CUM[3] - 1 ? 'write()' : len <= CUM[7] + 1 ? 'WRITE 请求' : '回复';
  const appWaiting = len >= CUM[3] - 1 && len < CUM[11] - 1;
  const daemonBusy = len >= CROSSINGS[1].len && len < CUM[10] - 1;
  const justCrossed = (i: number) => !last && crossed === i + 1 && len - CROSSINGS[i].len < 150;
  // 标签放在不压住方框的一侧：回程车道上放到下方；靠右边缘、以及最后一段上行时翻到左侧
  const tagBelow = dy > LANE_BACK - 8;
  const tagLeft = dx > 1380 || dx < 200;
  const showTag = len > 2 && len < TOTAL - 2;

  return (
    <Stage class="jn">
      <div ref={s.ref}>
        <div class="jn-scroll" ref={scroller}>
          <svg class="jn-svg" viewBox={`0 20 ${W} ${H - 20}`} role="img" aria-label="write() 请求在用户态与内核态之间往返的路径示意图">
            {/* 两条带：上用户态，下内核态 */}
            <rect class="jn-kernel" x={0} y={BOUNDARY} width={W} height={H - BOUNDARY - 14} rx={14} />
            <line class="jn-boundary" x1={0} y1={BOUNDARY} x2={W} y2={BOUNDARY} />
            <text class="jn-band" x={20} y={BOUNDARY - 14}>
              用户态
            </text>
            <text class="jn-band" x={20} y={BOUNDARY + 30}>
              内核态
            </text>

            {/* 用户态：应用进程（左）与 rewind 守护进程（右） */}
            <rect class="jn-daemon" x={972} y={36} width={606} height={196} rx={14} />
            <text class="jn-daemon__title" x={992} y={66}>
              rewind 守护进程
            </text>
            <text class="jn-state" x={1558} y={66} text-anchor="end" data-live={daemonBusy ? '1' : undefined}>
              {daemonBusy ? '线程正在处理这条请求' : '线程阻塞在 read(/dev/fuse)'}
            </text>
            <Node id="app" x={60} y={76} w={300} h={120} title="应用进程" sub="vim、cp、AI Agent……" on={on('app')}>
              <text class="jn-state" x={78} y={164} data-wait={appWaiting ? '1' : undefined}>
                {appWaiting ? '线程睡眠，等待回复' : len >= TOTAL - 1 && s.step > 0 ? 'write() 已返回' : 'write(fd, buf, len)'}
              </text>
            </Node>
            <Node id="fuser" x={1000} y={84} w={300} h={86} title="fuser 事件循环" sub="解码请求，归因到进程" on={on('fuser')} />
            <Node id="core" x={1350} y={84} w={200} h={86} title="RewindFS 内核" sub="数据先进写缓冲" on={on('core')} />

            {/* 内核态 */}
            <Node id="syscall" x={150} y={324} w={250} h={90} title="系统调用入口" sub="sys_write" on={on('syscall')} />
            <Node id="vfs" x={470} y={324} w={200} h={90} title="VFS" sub="页缓存、dentry 缓存" on={on('vfs')} />
            <Node id="fuseko" x={750} y={324} w={210} h={90} title="fuse.ko" sub="请求队列" mono on={on('fuseko')} />
            <Node id="devfuse" x={1010} y={324} w={180} h={90} title="/dev/fuse" sub="字符设备" mono on={on('devfuse')} />

            {/* 车道与各节点之间的短接线 */}
            <path
              class="jn-stub"
              d={
                `M260 ${LANE_OUT}V324M570 ${LANE_OUT}V324M855 ${LANE_OUT}V324M1100 ${LANE_OUT}V324` +
                `M220 ${LANE_BACK}V414M570 ${LANE_BACK}V414M855 ${LANE_BACK}V414M1100 ${LANE_BACK}V414` +
                `M1150 ${LANE_DAEMON}V170M1450 ${LANE_DAEMON}V170`
              }
            />
            {/* 整条路径（底）与已走过的部分（亮） */}
            <path class="jn-route" d={ROUTE_D} />
            <path class="jn-route jn-route--done" d={ROUTE_D} stroke-dasharray={`${len} ${TOTAL + 10}`} />
            {last && <path class="jn-route jn-route--extra" d={EXTRA_D} />}
            {/* 方向：去程向右，回程向左 */}
            <path
              class="jn-arrow"
              d={
                `M430 ${LANE_OUT - 6}l10 6-10 6M705 ${LANE_OUT - 6}l10 6-10 6M980 ${LANE_OUT - 6}l10 6-10 6` +
                `M1185 ${LANE_DAEMON - 6}l10 6-10 6M1352 ${LANE_DAEMON - 6}l10 6-10 6M1338 ${LANE_DAEMON - 6}l-10 6 10 6` +
                `M990 ${LANE_BACK - 6}l-10 6 10 6M715 ${LANE_BACK - 6}l-10 6 10 6M440 ${LANE_BACK - 6}l-10 6 10 6` +
                `M254 272l6 10 6-10M1094 282l6-10 6 10M1234 290l6 10 6-10M114 300l6-10 6 10`
              }
            />

            {/* 路径上的两处进程切换 */}
            {SWITCHES.map((w, i) => (
              <rect
                key={i}
                class="jn-pip jn-pip--proc jn-pip--onroute"
                data-lit={switched > i ? '1' : undefined}
                x={-7}
                y={-7}
                width={14}
                height={14}
                rx={2.5}
                transform={`translate(${w.x} ${w.y}) rotate(45)`}
              />
            ))}

            {/* 分界线上的四个穿越点 */}
            {CROSSINGS.map((c, i) => (
              <g
                key={i}
                class="jn-cross"
                transform={`translate(${c.x} ${BOUNDARY})`}
                data-lit={crossed > i ? '1' : undefined}
                data-extra={c.extra ? '1' : undefined}
                data-flash={justCrossed(i) ? '1' : undefined}
              >
                <line class="jn-cross__flash" x1={-90} x2={90} />
                <circle class="jn-cross__ring" r={15} />
                <circle class="jn-cross__dot" r={15} />
                <text y={6} text-anchor="middle">
                  {i + 1}
                </text>
              </g>
            ))}

            {/* 与原生文件系统的对照：随请求前进逐个点亮 */}
            <g class="jn-tally" data-final={last ? '1' : undefined}>
              <text class="jn-tally__head" x={410} y={92}>
                同一次 write() 穿过用户态 / 内核态边界的次数
              </text>
              <text class="jn-tally__label" x={410} y={134}>
                原生文件系统
              </text>
              {[0, 1].map((i) => (
                <circle key={i} class="jn-pip" data-lit="1" cx={562 + i * 30} cy={128} r={9.5} />
              ))}
              <text class="jn-tally__value" x={762} y={134}>
                2 次切换
              </text>

              <text class="jn-tally__label" x={410} y={178}>
                经过 FUSE
              </text>
              {CROSSINGS.map((c, i) => (
                <circle key={i} class="jn-pip" data-lit={crossed > i ? '1' : undefined} data-extra={c.extra ? '1' : undefined} cx={562 + i * 30} cy={172} r={9.5} />
              ))}
              {[0, 1].map((i) => (
                <rect
                  key={i}
                  class="jn-pip jn-pip--proc"
                  data-lit={switched > i ? '1' : undefined}
                  x={-8}
                  y={-8}
                  width={16}
                  height={16}
                  rx={3}
                  transform={`translate(${696 + i * 30} 172) rotate(45)`}
                />
              ))}
              <text class="jn-tally__value" x={762} y={178}>
                {crossed} 次切换{switched > 0 ? ` + ${switched} 次进程切换` : ''}
              </text>
              <g class="jn-tally__note" data-show={crossed >= 3 ? '1' : undefined}>
                <path d="M583 190v8h48v-8" />
                <text x={607} y={220} text-anchor="middle">
                  FUSE 多出来的一来一回
                </text>
              </g>
            </g>

            {/* 最后一步：点明多绕的是哪一圈 */}
            {last && (
              <g class="jn-extra-note">
                <text class="jn-extra-note__title" x={1280} y={350}>
                  多绕的就是这一圈
                </text>
                <text x={1280} y={378}>
                  原生文件系统不出内核，
                </text>
                <text x={1280} y={401}>
                  在 VFS 下面就把事情做完了。
                </text>
              </g>
            )}

            {/* 请求本身 */}
            <g class="jn-packet" transform={`translate(${dx.toFixed(1)} ${dy.toFixed(1)})`}>
              <circle class="jn-packet__glow" r={17} />
              <circle class="jn-packet__core" r={8} />
              {showTag && (
                <text class="jn-packet__tag" x={tagLeft ? -18 : 18} y={tagBelow ? 30 : -14} text-anchor={tagLeft ? 'end' : 'start'}>
                  {packet}
                </text>
              )}
            </g>
          </svg>
        </div>

        <div class="jn-relief">
          <h4 class="jn-relief__head">RewindFS 怎么把这一圈的代价压下去</h4>
          <ul class="jn-relief__list">
            {RELIEFS.map((r, i) => (
              <li key={i} class="jn-relief__item" data-on={step.relief?.includes(i) ? '1' : undefined}>
                <span class="jn-relief__icon">{r.icon}</span>
                <div>
                  <div class="jn-relief__title">{r.title}</div>
                  <p class="jn-relief__body">{r.body}</p>
                </div>
              </li>
            ))}
          </ul>
        </div>

        <StepperBar s={s} title={step.title} labels={STEPS.map((x) => x.label)}>
          {step.body}
        </StepperBar>
      </div>
    </Stage>
  );
}

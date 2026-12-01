/**
 * Hero：一句口号、一条会呼吸的时间轴、两个去处。
 * 标题背后的青色描边是它的“旧版本”——版本堆栈的母题；全页唯一的入场动画就是它们从标题背后展开。
 */
import './hero.css';
import { useSession } from '../../core/boot';
import { wasmInfo } from '../../drivers';
import { fmtBytes } from '../../lib/format';
import { Ic, LogoMark } from '../../ui';
import { HeroTape } from './Tape';

const TAGS = ['Rust + FUSE（fuser 0.19）', 'MVCC 版本链', 'FastCDC 去重 + LZ4 压缩', '按进程审计与撤销', 'Guardian 异常写入熔断'];

function goto(e: MouseEvent, selector: string) {
  const el = document.querySelector(selector);
  if (!el) return;
  e.preventDefault();
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  el.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
}

/** 如实说明这个页面里跑的是什么。 */
function KernelLine() {
  const session = useSession();
  const status = session?.status.value;
  let tone = 'wait';
  let text = '正在启动内核…';
  if (session && status === 'ready') {
    if (session.kind === 'wasm') {
      tone = 'real';
      text = `这个页面里跑的就是它的内核：Rust 编译成 WebAssembly${wasmInfo ? `，${fmtBytes(wasmInfo.bytes, 0)}` : ''}，断网也能用。`;
    } else if (session.kind === 'live') {
      tone = 'real';
      text = '这个页面正连着一个真实挂载的 RewindFS，下面显示的是它此刻的状态。';
    } else {
      tone = 'mock';
      text = '这个页面里跑的是用 JS 写的模拟内核（这次构建没有内联真实内核），行为与真实内核的接口一致。';
    }
  } else if (status === 'error') {
    tone = 'mock';
    text = '内核没能启动，下面的演示暂时不可用。';
  }
  return (
    <p class="hero__kernel" data-tone={tone}>
      <i aria-hidden="true" />
      {text}
    </p>
  );
}

export function Hero() {
  return (
    <section class="hero" id="hero">
      <div class="hero__inner">
        <p class="hero__brand">
          <LogoMark size={38} />
          <span class="hero__brand-name">RewindFS</span>
          <span class="hero__brand-cn">溯时文件系统</span>
        </p>

        <h1 class="hero__title" aria-label="给文件系统一颗后悔药">
          <span class="hero__line" data-text="给文件系统" aria-hidden="true">
            给文件系统
          </span>
          <span class="hero__line" data-text="一颗后悔药" aria-hidden="true">
            一颗后悔药
          </span>
        </h1>

        <div class="hero__side">
          <p class="hero__lead">
            RewindFS 是一个用 Rust 写的 FUSE 文件系统。每次保存自动成为一个版本，每个操作都记在发起它的进程名下。
            <span>删错的目录、失控的 AI Agent、正在加密文件的勒索软件，都可以倒回去。</span>
          </p>
          <p class="hero__en" lang="en">
            The filesystem with an undo button.
          </p>
          <div class="hero__cta">
            <a class="btn btn--primary btn--lg" href="#playground" onClick={(e) => goto(e, '.pg-cockpit, #playground')}>
              <Ic.Terminal size={18} />
              亲手试试
            </a>
            <a class="btn btn--lg" href="#how" onClick={(e) => goto(e, '#how')}>
              它是怎么工作的
            </a>
          </div>
          <KernelLine />
        </div>

        <ul class="hero__tags" aria-label="技术要点">
          {TAGS.map((t) => (
            <li key={t}>{t}</li>
          ))}
        </ul>
      </div>
      <HeroTape />
    </section>
  );
}

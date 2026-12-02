import './nav.css';
import { useEffect, useState } from 'preact/hooks';
import { dashboard, sessionSig } from '../../core/boot';
import { wasmInfo } from '../../drivers';
import { REPO } from '../../data/project';
import { fmtBytes } from '../../lib/format';
import { GitHubMark, Wordmark } from '../../ui';

const LINKS: [href: string, label: string][] = [
  ['#problem', '为什么需要它'],
  ['#playground', '亲手试试'],
  ['#how', '它是怎么工作的'],
  ['#evidence', '实测证据'],
  ['#arch', '架构'],
];
/** 实时仪表盘：没有首屏和“为什么需要它”，驾驶舱就是第一屏 */
const DASH_LINKS: [href: string, label: string][] = [
  ['#playground', '仪表盘'],
  ['#how', '它是怎么工作的'],
  ['#evidence', '实测证据'],
  ['#arch', '架构'],
];

export function Nav() {
  const [scrolled, setScrolled] = useState(false);
  const dash = dashboard.value;
  useEffect(() => {
    const on = () => setScrolled(window.scrollY > 24);
    on();
    window.addEventListener('scroll', on, { passive: true });
    return () => window.removeEventListener('scroll', on);
  }, []);
  return (
    <header class="nav" data-scrolled={scrolled ? '1' : undefined}>
      <a class="nav__brand" href={dash ? '#playground' : '#hero'} aria-label={dash ? 'RewindFS 仪表盘' : 'RewindFS 首页'}>
        <Wordmark size={17} />
      </a>
      <nav class="nav__links" aria-label="页面导航">
        {(dash ? DASH_LINKS : LINKS).map(([href, label]) => (
          <a key={href} href={href}>
            {label}
          </a>
        ))}
      </nav>
      {/* 源码仓库：新窗口打开；页面本身不发请求，点了才访问 */}
      <a class="nav__gh" href={REPO.url} target="_blank" rel="noreferrer" aria-label="GitHub 上的源码（在新窗口打开）">
        <GitHubMark size={16} />
        <span class="nav__gh-text">GitHub</span>
      </a>
      <DriverBadge />
    </header>
  );
}

/** 页面角落如实标注当前驱动：真实内核（wasm）/ JS 模拟（mock）/ 实时挂载（live）。 */
export function DriverBadge() {
  const s = sessionSig.value;
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const close = (e: Event) => {
      if (!(e.target as HTMLElement).closest?.('.drv')) setOpen(false);
    };
    document.addEventListener('pointerdown', close);
    return () => document.removeEventListener('pointerdown', close);
  }, [open]);

  if (!s) {
    return (
      <div class="drv" data-kind="loading">
        <span class="drv__btn">
          <i class="drv__dot" />
          正在启动内核
        </span>
      </div>
    );
  }
  const info = s.info.value;
  const error = s.error.value;
  const text =
    s.kind === 'wasm' ? '真实内核 · WebAssembly' : s.kind === 'live' ? `实时 · ${info?.mountpoint ?? '已连接'}` : 'mock 内核（JS 模拟）';
  const lost = s.kind === 'live' && s.lostSince.value != null;
  const here = location.href.replace(/[?#].*$/, '');
  return (
    <div class="drv" data-kind={error ? 'error' : s.kind}>
      <button type="button" class="drv__btn" aria-expanded={open} onClick={() => setOpen(!open)}>
        <i class="drv__dot" />
        <span class="drv__text">{lost ? '实时 · 连接已断开' : error ? '内核连接异常' : text}</span>
        <span class="drv__short">{lost ? '已断开' : error ? '异常' : s.kind === 'wasm' ? '真实内核' : s.kind === 'live' ? '实时' : 'mock 内核'}</span>
      </button>
      {open && (
        <div class="drv__pop" role="dialog" aria-label="当前驱动">
          <p class="drv__lead">
            {s.kind === 'wasm' && '页面里的文件系统是真实的 Rust 内核（rewind-core），编译成 WebAssembly 后内联在这个 HTML 里。'}
            {s.kind === 'mock' && '当前运行的是 JS 写的模拟内核：接口与真实内核相同，存储统计为近似值。'}
            {s.kind === 'live' && '页面由 rewind 守护进程托管，所有数据来自真实挂载的文件系统；“恢复”“撤销”“回滚”作用于真实数据。'}
          </p>
          {s.fallback && <p class="drv__warn">{s.fallback}</p>}
          {error && <p class="drv__warn">{error}</p>}
          <dl class="kv">
            <dt>驱动</dt>
            <dd class="mono">{s.kind}</dd>
            <dt>内核版本</dt>
            <dd class="mono">{info?.version ?? '—'}</dd>
            <dt>head seq</dt>
            <dd class="mono">{s.head.value}</dd>
            {s.kind === 'wasm' && wasmInfo && (
              <>
                <dt>wasm 体积</dt>
                <dd class="mono">{fmtBytes(wasmInfo.bytes)}</dd>
              </>
            )}
            {info?.mountpoint && (
              <>
                <dt>挂载点</dt>
                <dd class="mono">{info.mountpoint}</dd>
              </>
            )}
            {info?.store && (
              <>
                <dt>存储目录</dt>
                <dd class="mono">{info.store}</dd>
              </>
            )}
            {info?.endpoint && (
              <>
                <dt>API</dt>
                <dd class="mono">{info.endpoint}/api</dd>
              </>
            )}
            {info && (
              <>
                <dt>分块</dt>
                <dd class="mono">
                  {fmtBytes(info.config.chunk_min, 0)} / {fmtBytes(info.config.chunk_avg, 0)} / {fmtBytes(info.config.chunk_max, 0)} · {info.config.codec}
                </dd>
              </>
            )}
          </dl>
          {s.kind === 'live' ? (
            <p class="drv__switch">
              <a href={`${here}?driver=wasm`}>看展示版（浏览器里的演示内核，带三个一键场景）</a>
            </p>
          ) : (
            <p class="drv__switch">
              切换：
              <a href={`${here}?driver=wasm`}>wasm</a>
              <a href={`${here}?driver=mock`}>mock</a>
              <a href={`${here}?driver=live`}>live</a>
            </p>
          )}
        </div>
      )}
    </div>
  );
}

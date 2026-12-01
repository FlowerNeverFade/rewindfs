/**
 * 第 6 部分“架构与代码地图”：SPEC 第 3 节的架构图，做成可悬停 / 点击的交互图。
 * 悬停（或键盘聚焦）预览一个模块，点击固定；右侧显示它的职责、关键数据结构、对应源码路径。
 * 模块内容全部来自 src/data/architecture.ts。
 */
import './arch.css';
import { Related } from './Related';
import type { ComponentChildren } from 'preact';
import { useRef, useState } from 'preact/hooks';
import type { Session } from '../../core/session';
import { sessionSig } from '../../core/boot';
import { HOSTS, LAYERS, MODULE_BY_ID, NEIGHBORS, type ArchModule, type SourceRef } from '../../data/architecture';
import { wasmInfo } from '../../drivers';
import { fmtNum } from '../../lib/format';
import { Ic, cx } from '../../ui';

const DEFAULT_MODULE = 'travel';

const ARROW_KEYS: Record<string, [number, number]> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
};

/** 模块卡片上显示的文件名：只取“主要源码”且已确认存在的那个（预期路径不上图，只在详情里标注）。 */
function fileHint(m: ArchModule): string | null {
  const first = m.sources[0];
  if (m.noFile || !first || first.tentative || first.external) return null;
  const hit = /^crates\/[^/]+\/src\/(.+)$/.exec(first.path);
  return hit ? hit[1] : null;
}

function DownArrow({ up }: { up?: boolean }) {
  return (
    <svg class="ar-arrow" width="12" height="30" viewBox="0 0 12 30" aria-hidden="true">
      {up ? <path d="M6 30V7M6 0l4.5 8h-9z" /> : <path d="M6 0v23M6 30l4.5-8h-9z" />}
    </svg>
  );
}

function RightArrow({ width = 22 }: { width?: number }) {
  return (
    <svg class="ar-arrow" width={width} height="12" viewBox={`0 0 ${width} 12`} aria-hidden="true">
      <path d={`M0 6h${width - 7}M${width} 6l-8 4.5v-9z`} />
    </svg>
  );
}

function Num({ n }: { n: number }) {
  return <i class="ar-num">{n}</i>;
}

function SourceLine({ s }: { s: SourceRef }) {
  return (
    <li>
      <span class="mono">{s.path}</span>
      {s.tentative && (
        <em class="ar-tag" title="这个文件写这张图时还不存在，路径是按 SPEC 的职责划分推测的">
          预期
        </em>
      )}
      {s.external === 'linux' && <em class="ar-tag">Linux 内核源码树</em>}
      {s.external === 'fuser' && <em class="ar-tag">fuser</em>}
    </li>
  );
}

const kib = (n: number) => (n < 1024 ? `${n} B` : `${+(n / 1024).toFixed(1)} KiB`);

/** “rewind-wasm”与“这个网页”两个模块的实况：读内联的 wasm 和正在运行的内核，不写死任何数字。 */
function LiveFacts({ id, session }: { id: string; session: Session | null }) {
  const info = session?.info.value;
  const rows: [string, string][] = [];
  if (id === 'web') {
    rows.push(['当前驱动', !session ? '正在启动' : session.kind === 'wasm' ? 'wasm（真实内核）' : session.kind === 'live' ? 'live（真实挂载点）' : 'mock（JS 模拟内核）']);
    if (info) rows.push(['内核版本', info.version]);
  } else {
    rows.push(['内联的 rewind_core.wasm', wasmInfo ? `${fmtNum(wasmInfo.bytes)} 字节` : '本次构建没有内联']);
    if (session?.kind === 'wasm' && info) {
      rows.push(['内核版本', info.version]);
      rows.push(['分块参数', `min ${kib(info.config.chunk_min)} / avg ${kib(info.config.chunk_avg)} / max ${kib(info.config.chunk_max)}`]);
    } else if (session) {
      rows.push(['此刻', `页面没有在用它（当前驱动：${session.kind}）`]);
    }
  }
  return (
    <>
      <h4>此刻</h4>
      <dl class="ar-detail__live">
        {rows.map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd class="mono">{v}</dd>
          </div>
        ))}
      </dl>
    </>
  );
}

export function Architecture() {
  const [locked, setLocked] = useState(DEFAULT_MODULE);
  const [peek, setPeek] = useState<string | null>(null);
  /** 窄屏下详情是贴底的一小条，默认只显示标题与一句话说明；这个开关展开全部 */
  const [open, setOpen] = useState(false);
  const mapRef = useRef<HTMLDivElement>(null);
  const active = peek ?? locked;
  const near = new Set(NEIGHBORS[active]);
  const m = MODULE_BY_ID[active];

  const session = sessionSig.value;
  const driver = !session
    ? { kind: 'loading', text: '正在启动内核' }
    : session.kind === 'wasm'
      ? { kind: 'wasm', text: '此刻运行的是真实内核' }
      : session.kind === 'live'
        ? { kind: 'live', text: '此刻连着真实挂载点' }
        : { kind: 'mock', text: '此刻运行的是 JS 模拟内核' };

  const unpeek = (id: string) => setPeek((p) => (p === id ? null : p));

  const mod = (id: string, opts: { class?: string; extra?: ComponentChildren } = {}) => {
    const it = MODULE_BY_ID[id];
    const hint = fileHint(it);
    return (
      <button
        type="button"
        class={cx('ar-mod', opts.class)}
        data-id={id}
        data-state={id === active ? 'active' : near.has(id) ? 'near' : 'far'}
        aria-pressed={locked === id}
        aria-controls="ar-detail"
        onClick={() => setLocked(id)}
        onMouseEnter={() => setPeek(id)}
        onMouseLeave={() => unpeek(id)}
        onFocus={() => setPeek(id)}
        onBlur={() => unpeek(id)}
      >
        <span class="ar-mod__title">
          {it.num && <Num n={it.num} />}
          <span class={it.mono ? 'mono' : undefined}>{it.title}</span>
        </span>
        {hint && <span class="ar-mod__file mono">{hint}</span>}
        {opts.extra}
      </button>
    );
  };

  /** 连线：两端里有当前模块时提亮。 */
  const lit = (...ends: string[]) => (ends.includes(active) ? '1' : undefined);

  const onKeyDown = (e: KeyboardEvent) => {
    const dir = ARROW_KEYS[e.key];
    const cur = (e.target as HTMLElement).closest<HTMLElement>('.ar-mod');
    if (!dir || !cur || !mapRef.current) return;
    const a = cur.getBoundingClientRect();
    const ax = a.left + a.width / 2;
    const ay = a.top + a.height / 2;
    let best: HTMLElement | null = null;
    let bestScore = Infinity;
    for (const el of mapRef.current.querySelectorAll<HTMLElement>('.ar-mod')) {
      if (el === cur) continue;
      const b = el.getBoundingClientRect();
      const dx = b.left + b.width / 2 - ax;
      const dy = b.top + b.height / 2 - ay;
      const along = dx * dir[0] + dy * dir[1];
      if (along <= 6) continue;
      // 垂直于移动方向的偏移：两个模块在那个方向上有重叠就不算偏
      const gap = dir[0] ? Math.max(0, Math.max(a.top, b.top) - Math.min(a.bottom, b.bottom)) : Math.max(0, Math.max(a.left, b.left) - Math.min(a.right, b.right));
      const score = along + gap * 3;
      if (score < bestScore) {
        bestScore = score;
        best = el;
      }
    }
    if (best) {
      e.preventDefault();
      best.focus();
    }
  };

  return (
    <section class="sec" id="arch">
      <div class="sec__inner">
        <header class="sec__head">
          <h2 class="sec__title">架构与代码地图</h2>
          <p class="sec__lead">
            {'从一次系统调用到落盘，中间经过的每一层都在这张图上。把鼠标移到一个模块上，看它的职责、关键数据结构和对应的源码；点击可以固定。'}
          </p>
        </header>

        <div class="ar">
          {/* eslint-disable-next-line jsx-a11y/no-static-element-interactions */}
          <div class="ar-map" ref={mapRef} onKeyDown={onKeyDown}>
            <p class="ar-how">
              <Ic.Keyboard size={14} />
              {'方向键移动，回车固定'}
            </p>

            <div class="ar-row">
              {mod('procs', {
                class: 'ar-mod--row',
                extra: (
                  <span class="ar-minis">
                    {['bash', 'vim', 'cargo', 'AI Agent'].map((p) => (
                      <span class="chip chip--violet" key={p}>
                        {p}
                      </span>
                    ))}
                    <span class="chip chip--red">勒索软件</span>
                  </span>
                ),
              })}
            </div>

            <div class="ar-flow" data-lit={lit('procs', 'vfs')}>
              <DownArrow />
              <span>
                {'系统调用 '}
                <code>open / read / write / unlink / rename …</code>
              </span>
            </div>

            <div class="ar-band ar-band--kernel">
              <p class="ar-band__tag">
                {'内核态'}
                <span>Linux</span>
              </p>
              <div class="ar-chain">
                {mod('vfs')}
                <span class="ar-hop" data-lit={lit('vfs', 'fusekmod')}>
                  <RightArrow />
                </span>
                {mod('fusekmod')}
                <span class="ar-hop" data-lit={lit('fusekmod', 'queue')}>
                  <RightArrow />
                </span>
                {mod('queue')}
                <span class="ar-hop" data-lit={lit('queue', 'devfuse')}>
                  <RightArrow />
                </span>
                {mod('devfuse')}
                <span class="ar-chain__gap" />
                {mod('pagecache')}
              </div>
            </div>

            <div class="ar-flows">
              <div class="ar-flow" data-lit={lit('devfuse', 'adapter')}>
                <DownArrow />
                <span>
                  {'FUSE 协议（ABI 7.x）'}
                  <code>LOOKUP / GETATTR / READ / WRITE …</code>
                </span>
              </div>
              <div class="ar-flow ar-flow--up" data-lit={lit('inval', 'pagecache', 'devfuse')}>
                <span>
                  <code>NOTIFY_INVAL_*</code>
                </span>
                <DownArrow up />
              </div>
            </div>

            <div class="ar-user">
              <div class="ar-band ar-band--user">
                <div class="ar-crate">
                  <p class="ar-band__tag">
                    {'用户态'}
                    <span>rewind 守护进程，一个普通进程</span>
                  </p>
                  <p class="ar-crate__head">
                    <b class="mono">rewind-fuse</b>
                    <span>fuser 适配层、守护进程、命令行</span>
                  </p>
                  <div class="ar-grid">
                    {mod('adapter')}
                    {mod('inomap')}
                    {mod('attrib')}
                    {mod('vdir')}
                    {mod('inval')}
                    {mod('cli')}
                    {mod('http', { class: 'ar-mod--wide' })}
                  </div>
                </div>

                <div class="ar-ctx" data-lit={lit('adapter', 'inomap', 'ns', 'wbuf')}>
                  <DownArrow />
                  <span>
                    {'函数调用，每次带上 '}
                    <code>{'Ctx { now, actor }'}</code>
                  </span>
                </div>

                <div class="ar-crate">
                  <p class="ar-crate__head">
                    <b class="mono">rewind-core</b>
                    <span>
                      {'纯 Rust，'}
                      <code>#![forbid(unsafe_code)]</code>
                      {'，可编译为 WebAssembly'}
                    </span>
                  </p>
                  <div class="ar-grid">
                    {mod('ns')}
                    {mod('wbuf')}
                    {mod('cas')}
                    {mod('wal')}
                    {mod('travel')}
                    {mod('guardian')}
                    {mod('api', { class: 'ar-mod--wide' })}
                  </div>
                </div>
              </div>

              <div class="ar-side">
                <div class="ar-side__cell ar-side__cell--web">
                  <p class="ar-side__tag">浏览器</p>
                  <div class="ar-side__box">
                    <span class="ar-side__in" data-lit={lit('http', 'web')}>
                      <RightArrow width={34} />
                    </span>
                    {mod('web', {
                      extra: (
                        <span class="ar-driver" data-kind={driver.kind}>
                          <i />
                          {driver.text}
                        </span>
                      ),
                    })}
                  </div>
                </div>
                <div class="ar-side__link" data-lit={lit('wasm', 'web')}>
                  <svg class="ar-arrow" width="12" height="9" viewBox="0 0 12 9" aria-hidden="true">
                    <path d="M6 0.5l4.5 8h-9z" />
                  </svg>
                  <i />
                </div>
                <div class="ar-side__cell ar-side__cell--wasm">
                  <i class="ar-side__stem" data-lit={lit('wasm', 'web')} />
                  <div class="ar-side__box">
                    <span class="ar-side__in" data-lit={lit('api', 'wasm')}>
                      <RightArrow width={34} />
                    </span>
                    {mod('wasm')}
                  </div>
                </div>
              </div>
            </div>

            <div class="ar-flow" data-lit={lit('cas', 'wal', 'backend')}>
              <DownArrow />
              <span>
                {'只需要追加写与随机读 '}
                <code>append / read_at / sync</code>
              </span>
            </div>

            <div class="ar-row">
              {mod('backend', {
                class: 'ar-mod--row',
                extra: (
                  <span class="ar-minis">
                    {['DirBackend', 'MemBackend', 'FaultyBackend'].map((n) => (
                      <code class="ar-mini" key={n}>
                        {n}
                      </code>
                    ))}
                  </span>
                ),
              })}
            </div>

            <div class="ar-flow" data-lit={lit('backend', 'store')}>
              <DownArrow />
              <span>{'DirBackend：宿主文件系统上的普通文件'}</span>
            </div>

            <div class="ar-row">
              {mod('store', {
                class: 'ar-mod--row',
                extra: (
                  <span class="ar-minis">
                    {['chunks-*.seg', 'journal-*.log', 'MANIFEST'].map((n) => (
                      <code class="ar-mini" key={n}>
                        {n}
                      </code>
                    ))}
                  </span>
                ),
              })}
            </div>
          </div>

          <aside class="ar-detail" id="ar-detail" aria-label="模块详情" data-open={open ? '1' : undefined}>
            <p class="ar-detail__where">
              <span>{LAYERS[m.layer].name}</span>
              <span>{LAYERS[m.layer].where}</span>
              {peek && peek !== locked && <em>预览中，点击固定</em>}
            </p>
            <h3 class="ar-detail__title">
              {m.num && <Num n={m.num} />}
              <span class={m.mono ? 'mono' : undefined}>{m.title}</span>
            </h3>
            <p class="ar-detail__sum">{m.summary}</p>
            <button type="button" class="ar-detail__more" aria-expanded={open} onClick={() => setOpen(!open)}>
              {open ? <Ic.ChevronDown size={14} /> : <Ic.ChevronRight size={14} />}
              {open ? '收起' : '职责、数据结构与源码'}
            </button>

            {(m.id === 'wasm' || m.id === 'web') && <LiveFacts id={m.id} session={session} />}

            <h4>职责</h4>
            <ul class="ar-detail__duties">
              {m.duties.map((d) => (
                <li key={d}>{d}</li>
              ))}
            </ul>

            <h4>关键数据结构</h4>
            <dl class="ar-detail__structs">
              {m.structures.map((s) => (
                <div key={s.name}>
                  <dt class="mono">{s.name}</dt>
                  <dd>{s.note}</dd>
                </div>
              ))}
            </dl>

            {m.sources.length > 0 && (
              <>
                <h4>源码</h4>
                <ul class="ar-detail__src">
                  {m.sources.map((s) => (
                    <SourceLine key={s.path} s={s} />
                  ))}
                </ul>
              </>
            )}

            <h4>直接相连</h4>
            <div class="ar-detail__links">
              {NEIGHBORS[m.id].map((id) => {
                const o = MODULE_BY_ID[id];
                return (
                  <button type="button" key={id} class="ar-link" onClick={() => setLocked(id)}>
                    {o.num && <Num n={o.num} />}
                    <span class={o.mono ? 'mono' : undefined}>{o.title}</span>
                  </button>
                );
              })}
            </div>
          </aside>
        </div>

        <div class="ar-hosts">
          <div class="ar-hosts__text">
            <h3 class="h3">同一份内核，三个去处</h3>
            <p>
              <span class="code">rewind-core</span>
              {' 不读系统时钟，也不知道“进程”是什么：时间和操作者都由调用方通过 '}
              <span class="code">Ctx</span>
              {' 传进来，存储则藏在 '}
              <span class="code">Backend</span>
              {' 后面。所以同一份代码可以原样放进三个地方。'}
            </p>
          </div>
          <div class="ar-hosts__table">
            <table>
              <thead>
                <tr>
                  <th scope="col">运行在</th>
                  <th scope="col">存储后端</th>
                  <th scope="col">时间从哪来</th>
                  <th scope="col">进程从哪来</th>
                </tr>
              </thead>
              <tbody>
                {HOSTS.map((h) => (
                  <tr key={h.where}>
                    <th scope="row">
                      {h.where}
                      <span class="mono">{h.crate}</span>
                    </th>
                    <td>{h.backend}</td>
                    <td>{h.clock}</td>
                    <td>{h.actors}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        <Related />
      </div>
    </section>
  );
}

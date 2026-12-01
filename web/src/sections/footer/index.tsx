/** 第 7 部分“页脚”：课程信息、小组成员、技术栈、致谢、构建信息。安静、克制。 */
import './footer.css';
import type { ComponentChildren } from 'preact';
import { fmtDateTime } from '../../lib/format';
import { TodoFlag, Wordmark } from '../../ui';

const STACK: [what: string, how: ComponentChildren][] = [
  [
    '文件系统内核',
    <>
      {'Rust，rewind-core 全程 '}
      <code>#![forbid(unsafe_code)]</code>
    </>,
  ],
  ['FUSE 适配层', 'fuser 0.19'],
  ['浏览器里的内核', 'WebAssembly（wasm32，纯 C ABI，不依赖 wasm-bindgen）'],
  ['这个网页', 'TypeScript、Preact、Vite，构建成单个可离线打开的 HTML'],
];

/**
 * fuser 与 fuse-rs 的关系按调研稿 background.md 第 5 节核实过的说法写：
 * fuser 的 README 自述是“originally forked from the fuse crate with the intention of continuing development”，
 * 原仓库没有指认它为继任者，所以这里不写“官方继任”，只写“分叉出来、延续开发的社区分支”。
 */
const THANKS: [name: string, role: string][] = [
  ['fuser / fuse-rs', 'FUSE 协议的 Rust 实现。fuser 是 2020 年从 fuse-rs 分叉出来、延续开发至今的社区分支；内核发来的每一个请求，都经它的 Filesystem trait 到达 RewindFS。'],
  ['FastCDC', 'Xia 等人在 USENIX ATC 2016 提出的内容定义分块算法；内核里的分块器照这篇论文实现。'],
  ['BLAKE3', '每个数据块的地址：32 字节的内容哈希，相同内容只存一份靠的就是它。'],
  ['LZ4', '数据块落盘之前的压缩，用的是纯 Rust 实现 lz4_flex。'],
];

export function Footer() {
  const built = Date.parse(__BUILD_TIME__);
  return (
    <footer class="ft" id="footer">
      <div class="sec__inner ft__grid">
        <div class="ft__brand">
          <Wordmark size={21} />
          <p class="ft__slogan">给文件系统一颗后悔药</p>
          <p class="ft__tagline">The filesystem with an undo button.</p>
        </div>

        <div class="ft__col">
          <h2 class="ft__h">课程</h2>
          <p>操作系统课程小组作业</p>
          <p class="ft__topic">
            {'题目“Rust 与 FUSE 文件系统的融合：基于 '}
            <span class="ft__nowrap">fuse-rs</span>
            {' 的用户空间文件系统应用案例”'}
          </p>
          {/* 全站唯一留着的待填项：课程名称、学院班级、成员与学号、指导教师、日期，用户给出之后填在这里 */}
          <p class="ft__members">
            <TodoFlag>【待填】</TodoFlag>
            <span>小组信息：学院班级、成员与学号、指导教师、日期</span>
          </p>
        </div>

        <div class="ft__col">
          <h2 class="ft__h">技术栈</h2>
          <dl class="ft__list">
            {STACK.map(([what, how]) => (
              <div key={what}>
                <dt>{what}</dt>
                <dd>{how}</dd>
              </div>
            ))}
          </dl>
        </div>

        <div class="ft__col">
          <h2 class="ft__h">致谢</h2>
          <dl class="ft__list">
            {THANKS.map(([name, role]) => (
              <div key={name}>
                <dt class="mono">{name}</dt>
                <dd>{role}</dd>
              </div>
            ))}
          </dl>
        </div>
      </div>

      <div class="sec__inner ft__base">
        <p>这个页面是一个单文件 HTML：字体、图标和文件系统内核都在里面，不请求任何外部资源。</p>
        <p>
          {'构建于 '}
          <time dateTime={__BUILD_TIME__}>{Number.isFinite(built) ? fmtDateTime(built) : __BUILD_TIME__}</time>
        </p>
      </div>
    </footer>
  );
}

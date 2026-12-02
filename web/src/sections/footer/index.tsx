/**
 * 第 7 部分“页脚”：课程、学院与专业、小组成员、源码仓库、技术栈、致谢。安静、克制；不放构建时间之类的说明小字。
 * 这些信息来自 src/data/project.json（与其它交付物的写法统一）。网页随仓库公开，不放指导教师的姓名；班级、学号也不放。
 */
import './footer.css';
import type { ComponentChildren } from 'preact';
import { Fragment } from 'preact';
import { COURSE, MAJOR, REPO, SCHOOL, TEAM, memberSep, memberText } from '../../data/project';
import { GitHubMark, Wordmark } from '../../ui';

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
  ['这个网页', 'TypeScript、Preact、Vite，构建成单个可离线打开的 HTML：字体、图标和文件系统内核都在里面，不请求任何外部资源'],
];

/**
 * fuser 与 fuse-rs 的关系按背景调研稿（不随仓库发布）第 5 节核实过的说法写：
 * fuser 的 README 自述是“originally forked from the fuse crate with the intention of continuing development”，
 * 原仓库没有指认它为继任者，所以这里不写“官方继任”，只写“分叉出来、延续开发的社区分支”。
 */
const THANKS: [name: string, role: string][] = [
  ['fuser / fuse-rs', 'FUSE 协议的 Rust 实现。fuser 是 2020 年从 fuse-rs 分叉出来、延续开发至今的社区分支；内核发来的每一个请求，都经它的 Filesystem trait 到达 RewindFS。'],
  ['FastCDC', 'Xia 等人在 USENIX ATC 2016 提出的内容定义分块算法；内核里的分块器照这篇论文实现。'],
  ['BLAKE3', '每个数据块的地址：32 字节的内容哈希，相同内容只存一份靠的就是它。'],
  ['LZ4', '数据块落盘之前的压缩，用的是纯 Rust 实现 lz4_flex。'],
];

/** 仓库地址的显示：在“github.com/”后面留一个折行点，窄的时候不在名字中间断开 */
function RepoLabel() {
  const [host, ...path] = REPO.label.split('/');
  return (
    <span>
      {host}/
      <wbr />
      {path.join('/')}
    </span>
  );
}

export function Footer() {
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
          {/* 课程 · 学院 · 专业：一行写，窄的时候在分隔符处折行 */}
          <p>
            {[COURSE, SCHOOL, MAJOR].map((t, i) => (
              <Fragment key={t}>
                {i > 0 && ' · '}
                <span class="ft__nowrap">{t}</span>
              </Fragment>
            ))}
          </p>
          <p class="ft__topic">
            {'题目“Rust 与 FUSE 文件系统的融合：基于 '}
            <span class="ft__nowrap">fuse-rs</span>
            {' 的用户空间文件系统应用案例”'}
          </p>
          <dl class="ft__list ft__about">
            <div>
              <dt>小组成员</dt>
              {/* 每个人的名字（连同角色）不从中间断行；分隔符是正文里的字符，复制出来与其它交付物的写法一致 */}
              <dd class="ft__team">
                {TEAM.map((m, i) => (
                  <Fragment key={m.name}>
                    {i > 0 && memberSep(TEAM[i - 1])}
                    <span class="ft__nowrap">{memberText(m)}</span>
                  </Fragment>
                ))}
              </dd>
            </div>
            <div>
              <dt>源码</dt>
              <dd>
                <a class="ft__repo" href={REPO.url} target="_blank" rel="noreferrer">
                  <GitHubMark size={15} />
                  <RepoLabel />
                </a>
              </dd>
            </div>
          </dl>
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
    </footer>
  );
}

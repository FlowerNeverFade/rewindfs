/**
 * 第 2 部分“问题”：为什么需要它 —— 手滑、AI Agent、勒索软件三类事故。
 * 每类事故一行：左边说清楚传统文件系统为什么救不了，右边用一条小磁带画出它的“操作签名”。
 * 每行下面是三条有出处的真实事件 / 数据，来自 src/data/background.ts（某类为空时显示醒目的 TODO(research) 占位）。
 * 出处不挂在每张卡片底部：本节末尾有一个默认收起的“资料来源”，点开才列出来。
 */
import './problem.css';
import type { ComponentChildren } from 'preact';
import { BACKGROUND, type Fact, type IncidentId } from '../../data/background';
import { Disclosure, Ic, TodoFlag } from '../../ui';
import { Glyph, Tape, type Signature, type TickKind } from './Tape';
import { agent, ransomware, slip } from './signatures';

interface Incident {
  id: IncidentId;
  name: string;
  /** 事故是怎么开始的：一条命令 */
  cmd: string;
  why: ComponentChildren;
  signature: Signature;
  /** 磁带的文字描述（读屏用） */
  tapeLabel: string;
  /** 在 RewindFS 上怎么收场 */
  fix: { cmd: string; note: string };
}

const C = ({ children }: { children: ComponentChildren }) => <span class="code">{children}</span>;

const INCIDENTS: Incident[] = [
  {
    id: 'slip',
    name: '手滑',
    cmd: '$ rm -rf project',
    // 注意：中文段落在 JSX 里不能折行（折行处会被渲染成一个空格），所以每段写成一行
    why: (
      <>
        {'一条敲错的命令、一个写错路径的脚本，一次回车就能清空整个目录。对文件系统来说，'}
        <C>unlink</C>
        {' 是一次完全合法的请求：目录项被摘掉，数据块被标记为空闲，随时会被新数据覆盖。回收站只管图形界面里的删除，命令行和程序里的删除不经过它。'}
      </>
    ),
    signature: slip,
    tapeLabel: '示意图：你的 shell 轨道上先是零星的新建与保存，随后在极短的时间里连续删除了一长串文件和目录，紧挨着“现在”。',
    fix: { cmd: 'rewind restore project --at 10s', note: '整个目录回到 10 秒前的样子。' },
  },
  {
    id: 'agent',
    name: 'AI Agent 暴走',
    cmd: '$ ai-agent "把鉴权改成 JWT，顺便整理目录"',
    why: (
      <>
        {'AI 编程 Agent 以你的身份运行，一次任务能改几十个文件，也可能顺手删掉一个它认为多余的目录。文件系统不记录每次修改是哪个进程做的，它的改动和你同时保存的修改混在一起，事后分不开。git 只管已经提交的内容：还没提交的修改、被忽略的文件、仓库之外的目录，都不在它的保护范围里。'}
      </>
    ),
    signature: agent,
    tapeLabel: '示意图：ai-agent 的轨道上先是密集的修改和新建，随后连续删除；同一段时间里，你自己的轨道上也有几次保存。',
    fix: { cmd: 'rewind undo --actor 4242', note: '只撤销这棵进程树做的事，你的修改原样保留。' },
  },
  {
    id: 'ransomware',
    name: '勒索软件',
    cmd: '$ ./fonts-setup.sh',
    why: (
      <>
        {'勒索软件把文件逐个读出、加密、原地写回，再改掉扩展名。在文件系统看来，这只是一连串权限检查全部通过的 '}
        <C>write</C>
        {' 和 '}
        <C>rename</C>
        {'，旧内容在被覆写的那一刻就没有了。定时备份只能回到上一次备份的时刻，而挂在本机上的备份盘同样是它够得着的文件。'}
      </>
    ),
    signature: ransomware,
    tapeLabel: '示意图：恶意脚本的轨道上规律地重复“用高熵内容覆写文件，再改名”，直到被 Guardian 冻结；之后它的写入全部被拒绝。',
    fix: { cmd: 'rewind guard rollback 1', note: '进程树已被冻结；被覆写的文件全部回到加密之前。' },
  },
];

const KEY: [k: TickKind | 'head', label: string][] = [
  ['create', '新建'],
  ['write', '写入'],
  ['delete', '删除'],
  ['rename', '改名'],
  ['sus', '可疑写入'],
  ['denied', '被拒绝'],
  ['head', '现在'],
];

/** 数字与紧跟的单位之间不折行：“300 GB”“57,235 条”“37.5 万美元”。 */
const keepUnits = (text: string) => text.replace(/(\d) (?=\S)/g, '$1\u00a0');

function Facts({ list }: { list: Fact[] }) {
  if (list.length === 0) {
    return (
      <p class="pb-facts pb-facts--todo">
        <TodoFlag>TODO(research)</TodoFlag>
        <span>真实事件与数据待补，只收录有出处的事实。</span>
      </p>
    );
  }
  return (
    <ul class="pb-facts" aria-label="真实事件与数据">
      {list.map((f) => (
        <li key={f.claim}>
          <p>{keepUnits(f.claim)}</p>
        </li>
      ))}
    </ul>
  );
}

/** 本节末尾的“资料来源”：每类事故下面那几条事实依次出自哪里。链接只在点击时才会访问。 */
function Sources() {
  const groups = INCIDENTS.filter((it) => BACKGROUND[it.id].length > 0);
  if (groups.length === 0) return null;
  return (
    <Disclosure class="pb-sources" id="problem-sources" summary="资料来源">
      <p>每类事故下面的几条事实，依次出自下面这些公开资料；数字与原文一致。链接只在点击时才会访问。</p>
      <dl class="pb-src">
        {groups.map((it) => (
          <div key={it.id}>
            <dt>{it.name}</dt>
            <dd>
              <ol>
                {BACKGROUND[it.id].map((f) => (
                  <li key={f.claim}>
                    <a href={f.url} target="_blank" rel="noreferrer" title={f.url}>
                      {f.source}
                    </a>
                    {`，${f.date}`}
                  </li>
                ))}
              </ol>
            </dd>
          </div>
        ))}
      </dl>
    </Disclosure>
  );
}

export function Problem() {
  return (
    <section class="sec" id="problem">
      <div class="sec__inner">
        <header class="sec__head">
          <h2 class="sec__title">文件系统只记得“现在”</h2>
          <p class="sec__lead">
            {'手滑的一条命令、失控的 AI Agent、勒索软件：起因各不相同，在磁盘上留下的结果却一样——旧内容被改掉的那一刻，就再也找不回来。下面把这三类事故画在时间轴上，每个刻度是一次操作。'}
          </p>
        </header>

        <div class="pb-key">
          <ul aria-label="图例">
            {KEY.map(([k, label]) => (
              <li key={k}>
                <Glyph k={k} />
                {label}
              </li>
            ))}
          </ul>
        </div>

        <div class="pb-rows">
          {INCIDENTS.map((it) => (
            <article class="pb-row" key={it.id} id={`problem-${it.id}`}>
              <div class="pb-row__text">
                <h3 class="pb-row__name">{it.name}</h3>
                <p class="pb-row__cmd mono">{it.cmd}</p>
                <p class="pb-row__why">{it.why}</p>
              </div>
              <figure class="pb-deck">
                <div class="pb-deck__tape">
                  <Tape signature={it.signature} label={it.tapeLabel} />
                </div>
                <figcaption class="pb-fix">
                  <Ic.Rewind size={15} />
                  <code>{it.fix.cmd}</code>
                  <span>{it.fix.note}</span>
                </figcaption>
              </figure>
              <Facts list={BACKGROUND[it.id]} />
            </article>
          ))}
        </div>

        <div class="pb-close">
          <p class="pb-close__then">传统文件系统只保存“现在”；备份是定时的、事后的、粗粒度的。</p>
          <p class="pb-close__now">RewindFS 让文件系统自己记住每一个版本、每一次操作是谁做的。</p>
          <p class="pb-close__next">
            {'发现异常自动熔断，任意文件、目录或某个进程的全部改动都能倒带。'}
            <a href="#playground">这三类事故都可以在下面的驾驶舱里亲手重演</a>
            {'。'}
          </p>
        </div>

        <Sources />
      </div>
    </section>
  );
}

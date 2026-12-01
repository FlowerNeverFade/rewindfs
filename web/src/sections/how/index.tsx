import './how.css';
import { Chapter } from './shared';
import { Journey } from './Journey';
import { Pipeline } from './Pipeline';
import { CdcLab } from './CdcLab';
import { Mvcc } from './Mvcc';
import { GuardLab } from './GuardLab';

const CHAPTERS: [id: string, label: string][] = [
  ['how-journey', '一次 write() 的旅程'],
  ['how-pipeline', '写入流水线'],
  ['how-cdc', '内容定义分块'],
  ['how-mvcc', '版本链与生存区间'],
  ['how-guardian', 'Guardian 怎么判断'],
];

export function HowItWorks() {
  return (
    <section class="sec sec--band" id="how">
      <div class="sec__inner">
        <header class="sec__head">
          <h2 class="sec__title">它是怎么工作的</h2>
          <p class="sec__lead">
            跟着一次 <span class="code">write()</span> 走完全程：先穿过 Linux 内核到达用户态的 RewindFS，再被切块、去重、压缩、记入日志；然后看它凭什么能回到任意时刻，又凭什么认得出勒索软件。
          </p>
        </header>
        <nav class="how-toc" aria-label="本节目录">
          {CHAPTERS.map(([id, label]) => (
            <a key={id} href={`#${id}`}>
              {label}
            </a>
          ))}
        </nav>

        <Chapter
          id="how-journey"
          title="一次 write() 的旅程"
          lead={
            <>
              FUSE 让文件系统可以写成一个普通进程。代价是：每个请求都要从内核绕到用户态再回来。一步一步看这条路，以及 RewindFS 怎么把绕路的次数压到最少。
            </>
          }
        >
          <Journey />
        </Chapter>

        <Chapter
          id="how-pipeline"
          title="写入流水线"
          lead={
            <>
              数据到了 RewindFS 内核之后并不直接落盘。它先在写缓冲里攒着，提交时才经过切块、哈希、去重、压缩，最后连同一条事务记录一起追加到磁盘上。
            </>
          }
        >
          <Pipeline />
        </Chapter>

        <Chapter
          id="how-cdc"
          title="内容定义分块：改几个字，只多存一两块"
          lead={
            <>
              每次保存都是一个新版本，听上去很费空间。关键在于怎么切块：按固定长度切，前面插入一个字，后面所有块都会错位；按内容切，切点跟着内容走，只有被改到的那一块是新的。在下面亲手试一下。
            </>
          }
        >
          <CdcLab />
        </Chapter>

        <Chapter
          id="how-mvcc"
          title="不需要做快照：版本链与生存区间"
          lead={
            <>
              RewindFS 从不“拍快照”。每个文件是一条版本链，每个目录项记着自己从哪个 seq 出生、到哪个 seq 消失。想看任意时刻的文件系统，只要拿那个 seq 去过滤 —— 所以“快照”的代价是 O(1)：记住一个整数。
            </>
          }
        >
          <Mvcc />
        </Chapter>

        <Chapter
          id="how-guardian"
          title="Guardian 怎么认出勒索软件"
          lead={
            <>
              加密会留下三个藏不住的痕迹：新内容的熵接近 8 bit/byte，和旧内容几乎没有共同之处，而且是成批发生的。Guardian 把这些信号合成一个评分，记在发起写入的那棵进程树名下；超过阈值就熔断它——此后它的写入一律被拒绝。换几种行为试试，看评分怎么走。
            </>
          }
        >
          <GuardLab />
        </Chapter>
      </div>
    </section>
  );
}

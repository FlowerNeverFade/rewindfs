/**
 * 真实负载那一轮里守护进程用了多少内存：一段话，数字全部来自数据。
 * 这是一个不利的数字——历史全部留着，常驻内存一路涨——所以写在图的正下方，不放进脚注。
 */
import type { DaemonMemory } from '../../../data/results';
import { fmtNum } from '../../../lib/format';

/** 常驻内存一律按 MiB 写（与“资源开销”那张表、评测报告同一个单位），不换算成 GiB */
export const fmtMib = (mb: number) => `${fmtNum(mb)} MiB`;

/** “连续跑完 5 类负载各 3 遍”：遍数除得尽才这样写，否则只说一共跑了多少次 */
function runsText(runs: number | null, kinds: number): string {
  if (runs == null) return '连续跑完全部负载';
  return kinds > 0 && runs % kinds === 0 ? `连续跑完 ${kinds} 类负载各 ${runs / kinds} 遍` : `连续跑完全部负载共 ${fmtNum(runs)} 次`;
}

/**
 * kinds：这一轮有几类负载（图里画了几行）。
 * 只有最后一次确实比第一次高，才说“涨到”，并把它与“元数据全部常驻内存”连起来；否则只报两个数。
 */
export function DaemonMemoryNote({ m, kinds }: { m: DaemonMemory; kinds: number }) {
  const { first_mb: first, last_mb: last } = m.rewindfs;
  const grew = last > first;
  const cache = m.cache_limit_mb != null ? `，其中块缓存至多占 ${fmtMib(m.cache_limit_mb)}` : '';
  return (
    <p class="ev-wl__why" id="ev-daemon-memory">
      <b>这一轮里守护进程用了多少内存：</b>
      每类对象只有一个守护进程，{runsText(m.runs, kinds)}。RewindFS 的历史全部留着
      {m.versions != null && `（负载本身累计 ${fmtNum(m.versions)} 个版本）`}，
      {grew
        ? `常驻内存从第一次负载结束时的 ${fmtMib(first)} 涨到最后的 ${fmtMib(last)}${cache}`
        : `常驻内存在第一次负载结束时是 ${fmtMib(first)}，最后是 ${fmtMib(last)}${cache}`}
      {m.passthrough && `；透传对照组全程 ${fmtNum(m.passthrough.min_mb)}–${fmtMib(m.passthrough.max_mb)}`}。
      {grew && '这是“元数据全部常驻内存”这个设计的直接后果，见上面的“资源开销”。'}
    </p>
  );
}

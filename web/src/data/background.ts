/**
 * “问题”一节引用的真实事件与数据。
 *
 * 数据取自背景调研稿（不随仓库发布；调研日期 2026-12-01），下面的节号是调研稿里的章节：
 *   · 手滑       ← 第 3.1 节（Uptime Institute）、第 3.2 节（GitLab.com 2017）、第 3.3 节（Pixar《玩具总动员 2》）
 *   · AI Agent   ← 第 1.7 节（YoloFS 的事故统计）、第 1.6(a) 节（PocketOS）、第 1.4 节（claude-code issue #93099）
 *   · 勒索软件   ← 第 2.1 节（Verizon DBIR 2026）、第 2.3 节（Sophos 2024 年关于备份的调查）
 *
 * 采用标准：
 *   1. 只收调研稿里标注为【一手】或【权威媒体】的条目；【摘要级】【未能核实】的一律不用。
 *   2. 数字与调研稿摘录的原文逐字一致，不做换算、不做跨来源的加减乘除。
 *   3. 措辞遵照调研稿的“引用提醒”：AI Agent 事故都是当事人自述，写“用户报告”“据 … 报道，… 称”，不写成定论；
 *      GitLab 的官方通报没有出现 rm -rf 字样，所以这里也不写；Uptime 的数字说的是“宕机”，不是“数据丢失”；
 *      Sophos 那个 57% 的分母是“尝试”，不是全部受害者。
 *   4. 每类事故只放最有分量的三条，不堆砌。
 *
 * 每条事实带来源名、日期与 URL。页面只把 URL 渲染成可点击的 <a target="_blank" rel="noreferrer">，自身不发起任何外网请求。
 * 某一类的数组为空时，页面在对应位置显示醒目的 TODO(research) 占位。
 */

export type IncidentId = 'slip' | 'agent' | 'ransomware';

export interface Fact {
  /** 一句话的事实陈述（必须能在 source 里找到原文依据） */
  claim: string;
  /** 来源名：媒体、报告、论文、官方通报或 issue 的名字 */
  source: string;
  /** 来源的日期：能确定到日就写 YYYY-MM-DD，否则只写年份 */
  date: string;
  url: string;
}

export const BACKGROUND: Record<IncidentId, Fact[]> = {
  slip: [
    {
      claim:
        'GitLab.com 的一名工程师在处理数据库复制故障时，本想清空从库的数据目录，却在主库上执行了删除：约 300 GB 的数据只剩约 4.5 GB。事后发现，部署的五种备份与复制手段没有一种在可靠地工作，最终丢失了 6 小时的数据。',
      source: 'GitLab 官方事故通报',
      date: '2017-02-01',
      url: 'https://about.gitlab.com/blog/gitlab-dot-com-database-incident',
    },
    {
      claim:
        '据当事人 Oren Jacob 回忆，大约在 1998 年，Pixar 有人在《玩具总动员 2》的项目目录里误执行了一条删除命令，90% 的影片被删掉；磁带备份因为从未持续校验而不可用，最后靠一位在家办公的技术总监家里约两周前的副本找回。',
      source: 'The Next Web 对当事人的采访',
      date: '2012-05-21',
      url: 'https://thenextweb.com/news/how-pixars-toy-story-2-was-deleted-twice-once-by-technology-and-again-for-its-own-good',
    },
    {
      claim: '近 40% 的组织在过去三年里遭遇过由人为失误导致的重大宕机；其中 85% 源于员工没有遵守流程，或者流程本身有缺陷。',
      source: 'Uptime Institute 年度宕机分析 2025',
      date: '2025-05-06',
      url: 'https://uptimeinstitute.com/about-ui/press-releases/uptime-announces-annual-outage-analysis-report-2025',
    },
  ],
  agent: [
    {
      claim:
        '研究者收集了 290 份 AI 编程 Agent 文件事故的公开报告。在影响已知的 207 起事故里，44% 覆盖了数据，39% 删除了文件，17% 泄露了机密信息；40% 无法恢复。',
      source: 'YoloFS 项目主页（论文发表于 SOSP 2026）',
      date: '2026',
      url: 'https://yolofs.github.io/',
    },
    {
      claim:
        '据 The Register 报道，创业公司 PocketOS 的创始人称：在 Cursor 里运行的 AI Agent 处理预发环境的问题时，自行用一次 API 调用删除了生产数据库和全部卷级备份，“只用了 9 秒”。数据后来由云服务商恢复。',
      source: 'The Register',
      date: '2026-04-27',
      url: 'https://www.theregister.com/2026/04/27/cursoropus_agent_snuffs_out_pocketos/',
    },
    {
      claim: '一位用户在 GitHub issue 里报告：Claude Code 在清理测试环境时执行了 rm -rf "$HOME"，删除日志里有 57,235 条文件删除记录和 11,315 条目录删除记录。',
      source: 'anthropics/claude-code issue #93099（用户报告）',
      date: '2026-09-09',
      url: 'https://github.com/anthropics/claude-code/issues/93099',
    },
  ],
  ransomware: [
    {
      claim: '勒索软件出现在 48% 的数据泄露事件里，上一年是 44%。',
      source: 'Verizon《数据泄露调查报告》（DBIR）2026',
      date: '2026',
      url: 'https://www.verizon.com/business/resources/reports/2026-dbir-retail-snapshot.pdf',
    },
    {
      claim: '在过去一年遭遇过勒索软件的组织里，94% 表示攻击者曾试图破坏它们的备份；这些尝试有 57% 得手。',
      source: 'Sophos 对 2,974 名受访者的调查',
      date: '2024',
      url: 'https://www.sophos.com/en-us/blog/the-impact-of-compromised-backups-on-ransomware-outcomes',
    },
    {
      claim: '备份被破坏的组织，总恢复成本的中位数是 300 万美元，是备份完好的组织（37.5 万美元）的 8 倍。',
      source: 'Sophos，同一项调查',
      date: '2024',
      url: 'https://www.sophos.com/en-us/blog/the-impact-of-compromised-backups-on-ransomware-outcomes',
    },
  ],
};

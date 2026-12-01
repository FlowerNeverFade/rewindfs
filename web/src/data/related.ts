/**
 * 相关工作：与 RewindFS 最接近的几项前人 / 同期工作，以及差别。
 *
 * 事实（形态、发表处、做法）取自背景调研稿（不随仓库发布）第 6 节与 8.3 节，只用了标注为【一手】的条目；
 * 三个维度的“是 / 部分 / 否”沿用该节末尾的对比表 —— 那张表是调研者根据公开资料做的归纳，不是第三方结论，
 * 页面上也是这样注明的。“部分”= 有类似能力但形态不同。不出现“首个 / 唯一”这类说法（SPEC 8.4）。
 */

export type Level = 'yes' | 'partial' | 'no';

export interface RelatedWork {
  id: string;
  name: string;
  /** 发表处 / 年份 */
  venue: string;
  /** 形态 */
  form: string;
  versioning: [Level, string?];
  audit: [Level, string?];
  guard: [Level, string?];
  /** 它做了什么，以及 RewindFS 与它的差别 */
  note: string;
  source: { label: string; url: string };
  self?: boolean;
}

export const RELATED: RelatedWork[] = [
  {
    id: 'elephant',
    name: 'Elephant',
    venue: 'SOSP 1999',
    form: '内核文件系统（研究原型）',
    versioning: ['yes'],
    audit: ['no'],
    guard: ['no'],
    note: '思路上的先驱：文件系统自动保留文件的重要版本，用“路径名 + 时间”访问旧版本。它是 FreeBSD 内核里的原型，没有内容寻址去重、进程审计和异常检测。',
    source: { label: 'Santry 等，SOSP 1999', url: 'https://doi.org/10.1145/319151.319159' },
  },
  {
    id: 'wayback',
    name: 'Wayback',
    venue: 'USENIX ATC 2004',
    form: 'FUSE（用户态）',
    versioning: ['yes', '每次写'],
    audit: ['no'],
    guard: ['no'],
    note: '技术路线最接近的前人工作：用户态、FUSE、每次写入自动产生新版本。它用 undo 日志实现，没有去重和压缩，也没有审计和检测。',
    source: { label: 'Cornell 等，USENIX ATC 2004', url: 'https://www.usenix.org/legacy/event/usenix04/tech/freenix/cornell/cornell_html/' },
  },
  {
    id: 'snapshots',
    name: 'ZFS / Btrfs 快照',
    venue: '已在生产中广泛使用',
    form: '内核文件系统',
    versioning: ['no', '定时或手动快照'],
    audit: ['no'],
    guard: ['no'],
    note: '快照是定时或手动打的点，两次快照之间的改动找不回；粒度是数据集或子卷，不记录是谁改的。',
    source: { label: 'OpenZFS 文档', url: 'https://openzfs.github.io/openzfs-docs/man/master/8/zfs-snapshot.8.html' },
  },
  {
    id: 'nilfs2',
    name: 'NILFS2',
    venue: 'Linux 2.6.30（2009）',
    form: '内核文件系统',
    versioning: ['partial', '数秒级检查点'],
    audit: ['no'],
    guard: ['no'],
    note: '日志结构文件系统，每隔几秒或每次同步写自动生成检查点。粒度是整卷的检查点而不是单个文件的版本，需要独占一个分区。',
    source: { label: 'Linux 内核文档', url: 'https://docs.kernel.org/filesystems/nilfs2.html' },
  },
  {
    id: 'shieldfs',
    name: 'ShieldFS',
    venue: 'ACSAC 2016',
    form: 'Windows 文件系统驱动',
    versioning: ['partial', '短期影子副本'],
    audit: ['yes', '按进程建模'],
    guard: ['yes', '检测后回滚'],
    note: '“检测到勒索行为就回滚该进程的改动”的学术先例，用写操作的熵等多个行为特征联合判断。Guardian 的熔断加回滚沿用了这个思路。',
    source: { label: 'Continella 等，ACSAC 2016', url: 'https://conand.me/publications/continella-shieldfs-2016.pdf' },
  },
  {
    id: 'yolofs',
    name: 'YoloFS',
    venue: 'SOSP 2026',
    form: 'Linux 内核模块',
    versioning: ['partial', '每条命令一个快照'],
    audit: ['partial', '命令级'],
    guard: ['yes', '按规则询问用户'],
    note: '面向单次 AI Agent 会话：改动先进暂存区，审阅后再提交。RewindFS 在用户态，对所有进程持续版本化，并用熵和批量行为检测异常写入。',
    source: { label: 'Zhong 等，SOSP 2026', url: 'https://arxiv.org/abs/2604.13536' },
  },
  {
    id: 'contextfs',
    name: 'ContextFS / AgentVFS',
    venue: '2026 年开源',
    form: 'FUSE（用户态）',
    versioning: ['partial', '显式检查点'],
    audit: ['yes', 'eBPF 等'],
    guard: ['partial', '脚本裁决'],
    note: '技术栈最接近：FUSE、BLAKE3 内容寻址、审计日志。它是显式打检查点再回滚，不是每次写入自动成为一个版本。',
    source: { label: 'thustorage/ContextFS', url: 'https://github.com/thustorage/ContextFS' },
  },
  {
    id: 'rewindfs',
    name: 'RewindFS',
    venue: '本作品',
    form: 'FUSE（fuser，用户态）',
    versioning: ['yes', '每次提交'],
    audit: ['yes', '进程树'],
    guard: ['yes', '熔断 + 回滚'],
    note: '把这几条线合在一处：写级版本化、内容定义分块去重、按进程树审计与撤销、异常写入熔断。代价是 FUSE 的用户态切换开销；扩展属性、文件打洞等接口尚未实现。',
    source: { label: '架构见上图', url: '#arch' },
    self: true,
  },
];

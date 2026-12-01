/**
 * Guardian 的计分规则 —— “它是怎么工作的”里那张表的数据。
 *
 * 出处：`crates/rewind-core/src/guardian.rs` 的 `Guardian::observe` 与 `cipher_like`（M2.1 定下分值，M2.4 补了“先清空再写入”）。
 * 这些分值是内核源码里的常量，API 不直接给出；为了不让页面上的数字和内核悄悄脱节，
 * `tests/guardian-rules.test.ts` 会在真实内核（rewind_core.wasm）上把每一行实际做一遍，核对内核算出的评分。
 * 换了内核之后 `npm test` 不过，就来改这里。
 *
 * 阈值、窗口、最少文件数：交互的部分直接读内核的 `guardian.status().config`；
 * `GUARD_DEFAULTS` 是内核的默认值，只给不连着内核的地方用（“实测证据”里那条“至少几个文件才触发”的参考线），同样由那份测试钉在内核上。
 * 名称与说明文档 / PPT 里的“Guardian 的判定”一图保持一致（整体改写、头部丢失、部分覆盖、写新删旧、改写后改名）。
 */

/** 内核的默认触发条件（`GuardConfig::default()`）：窗口内总分达到 threshold，且涉及不少于 min_files 个不同的文件。 */
export const GUARD_DEFAULTS = {
  threshold: 8,
  min_files: 5,
  window_ms: 10_000,
} as const;

export interface GuardRule {
  id: 'overwrite' | 'overwrite-opaque' | 'header-lost' | 'partial' | 'replace-delete' | 'rename-after';
  name: string;
  /** 什么情况下记这一笔 */
  when: string;
  score: number;
}

export const GUARD_RULES: GuardRule[] = [
  {
    id: 'overwrite',
    name: '整体改写',
    // “先清空再写入”也算（M2.4 起；清空那一步本身不计分）
    when: '已有文件被像密文的内容整个换掉（与旧版本共享不到 25%；先清空、再写入也算），旧内容是明文或认得出类型的文件',
    score: 3,
  },
  {
    id: 'replace-delete',
    name: '写新删旧',
    when: '在原文件旁边写出一个大小相近、像密文的新文件，再把原文件删掉（或改名盖掉它）',
    score: 2.5,
  },
  {
    id: 'header-lost',
    name: '头部丢失',
    when: '只覆盖了一部分，但文件头从认得出的类型变成了认不出',
    score: 2,
  },
  {
    id: 'partial',
    name: '部分覆盖',
    when: '明文文件里一次写进 4 KiB 以上像密文的内容，其余部分没动',
    score: 1.5,
  },
  {
    id: 'overwrite-opaque',
    name: '整体改写（高熵 → 高熵）',
    when: '旧内容本来就是认不出类型的高熵数据：把一堆随机数换成另一堆，多半是正常程序',
    score: 1,
  },
  {
    id: 'rename-after',
    name: '改写后改名',
    when: '窗口内已经被计分的文件随后被改名（比如加上 .locked）',
    score: 0.5,
  },
];

/** “像密文”的判定（`cipher_like`）与明确不计分的情形。 */
export const CIPHER_LIKE = {
  /** 写入不足这么多字节：样本太少，不判定 */
  minBytes: 512,
  /** 不足这么多字节时，熵的门槛放宽 `relax` */
  fullBytes: 2048,
  relax: 0.3,
};

export const GUARD_EXEMPT: string[] = [
  '新内容带着合法的文件头（gzip、zip、png、zlib……）：压缩包和图片本来就是高熵的',
  `一次写入不足 ${CIPHER_LIKE.minBytes} 字节：样本太少，熵估不准`,
  // “预分配后填充”一项依据 SPEC 4.6（M2.4）；仿真接口造不出只有空洞的文件，测试里覆盖的是“新建空文件后写入”
  '新建文件本身，以及往预分配好、还没写过内容的文件里填数据：没有任何已有内容被破坏',
  '删除本作业自己刚写出来的高熵文件（临时文件、缓存、下载分片）',
  '批量删除：只提示、不熔断——rm -rf 再正常不过，而且删掉的都找得回来',
];

/**
 * 已知的盲区之一：只有两个字节特征的文件头。
 *
 * 内核靠文件开头的 magic number 认类型（`crates/rewind-core/src/entropy.rs` 的 `sniff`）；新内容带着合法的容器文件头时，
 * 高熵被当作正常现象、这一次改写不计分（`cipher_like`）。绝大多数文件头有三个字节以上的特征，随机内容撞上的概率可以忽略；
 * 但有三种只看两个字节：gzip（1F 8B，1 种）、MP3 帧同步（FF E0…FE，31 种）、zlib（CM = 8、窗口 ≤ 32K、两字节能被 31 整除，66 种）。
 * 合计 98 种：`node scripts/probe-blindspot.mjs` 在真实内核上把 65,536 种开头全部做了一遍，数出来的就是这个数；
 * `tests/guardian-rules.test.ts` 里有抽样的回归测试。
 */
export const TWO_BYTE_HEADERS = {
  count: 98,
  of: 65536,
  kinds: ['zlib', 'gzip', 'MP3'],
} as const;

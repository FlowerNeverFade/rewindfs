// 批量产出界面截图（1920×1080），供文档 / PPT / 视频使用，并生成一份清单 README.md。
// 用法：node scripts/shots.mjs [dist/index.html | URL] [输出目录]      默认输出到 web/shots/（不入库）
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gotoCockpit, launch, open, ready, runScenario, sleep, toUrl } from './lib/browser.mjs';
import { saveShotList, writeShotsReadme } from './lib/shots-readme.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const target = process.argv[2] ?? resolve(here, '../dist/index.html');
const outDir = resolve(process.argv[3] ?? resolve(here, '../shots'));
mkdirSync(outDir, { recursive: true });

const list = [];
const browser = await launch();
const shot = async (page, name, what, opts = {}) => {
  await page.screenshot({ path: resolve(outDir, name), ...opts });
  list.push([name, what]);
  console.log('  ' + name);
};
/** 把某个元素滚到导航栏下方 */
const scrollTo = async (page, selector, offset = 66) => {
  await page.evaluate(
    (selector, offset) => {
      const el = document.querySelector(selector);
      if (el) window.scrollTo({ top: el.getBoundingClientRect().top + scrollY - offset, behavior: 'instant' });
    },
    selector,
    offset,
  );
  await sleep(500);
};
const clickText = (page, scope, text) =>
  page.evaluate(
    (scope, text) => {
      const b = [...document.querySelectorAll(`${scope} button, ${scope} [role="tab"]`)].find((x) => x.textContent.includes(text));
      b?.click();
      return !!b;
    },
    scope,
    text,
  );

try {
  // ---------------------------------------------------------------- 首屏、问题、驾驶舱
  {
    const { page } = await open(browser, toUrl(target));
    const st = await ready(page);
    console.log(`驱动：${st.kind}`);
    await sleep(5200);
    await shot(page, '01-hero.png', '首屏：口号、版本堆栈标题、会呼吸的时间轴（三类事故各自被倒带）');
    await scrollTo(page, '#problem', 40);
    await shot(page, '02-problem.png', '“问题”一节：三类事故的操作签名，每类下面三条真实的事件或数据（出处在本节末尾，默认收起）');
    {
      // 点开本节末尾的“资料来源”
      await page.evaluate(() => document.querySelector('#problem-sources summary')?.click());
      await sleep(300);
      await page.evaluate(() => {
        const el = document.getElementById('problem-sources');
        if (el) window.scrollTo({ top: el.getBoundingClientRect().bottom + scrollY - innerHeight + 60, behavior: 'instant' });
      });
      await sleep(500);
      await shot(page, '02b-problem-sources.png', '“问题”一节末尾：点开“资料来源”之后（默认收起；每条事实一个出处链接，链接只在点击时才会访问）');
      await page.evaluate(() => document.querySelector('#problem-sources summary')?.click());
      await sleep(200);
    }
    await gotoCockpit(page);
    await sleep(600);
    await shot(page, '03-cockpit.png', '驾驶舱初始状态：文件树 / 文件查看器 / 终端 / 操作流 / Guardian / 时间轴');
    // 游标拖到过去
    const head = await page.evaluate(() => window.rewind.head.value);
    await page.evaluate((seq) => window.rewind.setView(seq), head - 14);
    await sleep(900);
    await shot(page, '04-cockpit-past.png', '把游标拖到过去：文件树变回那一刻并标出与现在的差异，游标上出现“把一切恢复到这一刻”');
    await page.evaluate(() => window.rewind.setView(null));
    await clickText(page, '#pg-side', '存储');
    await page.evaluate(() => window.rewind.select('/project/data/orders.csv'));
    await sleep(900);
    await shot(page, '05-cockpit-storage.png', '存储面板：整份保存 vs 去重 vs 压缩（内核 stats 的真实数字）与选中文件的块布局');
    await page.evaluate(() => document.querySelector('[data-act="fsck"]')?.click());
    await sleep(900);
    await page.evaluate(() => document.querySelector('[data-act="fsck"]')?.scrollIntoView({ block: 'end' }));
    await sleep(300);
    await shot(page, '06-cockpit-fsck.png', '存储面板下半：块大小分布与数据自检（内核逐块重算校验和）');
    await page.close();
  }

  // ---------------------------------------------------------------- 三个场景
  const scenes = {
    slip: {
      2: ['10-slip-rm.png', '场景一 · rm -rf project：时间轴上一排向下的红色刻度'],
      4: ['11-slip-rewind.png', '场景一 · 游标拖回删除之前：文件树回到那一刻（绿色 = 现在已不存在）'],
      5: ['12-slip-restore.png', '场景一 · rewind restore project --at 10s：橙色弧线从现在跳回过去'],
      6: ['13-slip-done.png', '场景一 · 全部回来：版本列表里多了“删除”和“恢复”两个版本'],
    },
    agent: {
      2: ['20-agent-working.png', '场景二 · AI Agent 的进程树（紫色轨道）与人的操作交错'],
      3: ['21-agent-deleted.png', '场景二 · Agent 删掉了整个 src/'],
      5: ['22-agent-blame.png', '场景二 · 操作流按进程树筛选，等待点击“撤销它做的一切”'],
      6: ['23-agent-undone.png', '场景二 · 只撤销 Agent 的改动：撤销 104 个操作、保留 1 个——人写的那几行原封未动，压在人的版本下面的那次修改不硬撤，终端里如实列出（带 ! 的一行）'],
    },
    ransom: {
      2: ['30-ransom-encrypting.png', '场景三 · 逐个加密：评分条上升，操作流里熵 ≈ 8、共享 0%'],
      3: ['31-ransom-frozen.png', '场景三 · 熔断：告警卡片（内核给出的判定理由），进程树被冻结'],
      4: ['32-ransom-ciphertext.png', '场景三 · 被加密的文件：十六进制视图与完好的旧版本'],
      6: ['33-ransom-rolledback.png', '场景三 · 一键回滚之后：丢失文件 0'],
    },
  };
  for (const [id, beats] of Object.entries(scenes)) {
    const { page } = await open(browser, toUrl(target));
    await ready(page);
    await gotoCockpit(page);
    const r = await runScenario(page, id, {
      speed: 2,
      onBeat: async (i) => {
        const s = beats[i + 1];
        if (s) await shot(page, s[0], s[1]);
      },
    });
    if (!r.ok) console.log(`  !! 场景 ${id} 没演完：${r.error}`);
    await page.close();
  }

  // ---------------------------------------------------------------- 原理、证据、架构、页脚
  {
    const { page } = await open(browser, toUrl(target));
    await ready(page);
    // 把某一章的步进器推进到第 n 步（从 0 起）
    const stepTo = (chapter, n) =>
      page.evaluate((chapter, n) => document.querySelectorAll(`${chapter} .how-steps__dots [role="tab"], ${chapter} .how-steps__dots button`)[n]?.click(), chapter, n);
    await scrollTo(page, '#how-journey', 70);
    await stepTo('#how-journey', 5);
    await sleep(900);
    await shot(page, '40-how-journey.png', '原理 · 一次 write() 的处理过程：FUSE 请求在内核与用户态之间的往返');
    await scrollTo(page, '#how-pipeline', 70);
    await stepTo('#how-pipeline', 4);
    await sleep(900);
    await shot(page, '41-how-pipeline.png', '原理 · 写入流水线：写缓冲 → 切块 → 哈希 → 去重 → 压缩 → 段文件 → 日志');
    await scrollTo(page, '#how-cdc', 70);
    await sleep(2200);
    await clickText(page, '#how-cdc', '在中间插入一句');
    await sleep(1400);
    await shot(page, '42-how-cdc.png', '原理 · 内容定义分块实验台：插入一句话后，定长分块与内容定义分块各要重存多少（两行都由内核切出）');
    await scrollTo(page, '#how-mvcc', 70);
    await sleep(700);
    await shot(page, '43-how-mvcc.png', '原理 · 版本链与 [born, died) 生存区间：看任意时刻 = 拿一个 seq 去过滤');
    await scrollTo(page, '#how-guardian', 70);
    await sleep(2200);
    await clickText(page, '#how-guardian', '勒索加密');
    await sleep(8000);
    await shot(page, '44-how-guardian.png', '原理 · Guardian 实验台（四种正常的工作、四种攻击手法）：熵 × 共享率散点、评分与内核给出的冻结理由');
    await clickText(page, '#how-guardian', '写副本、删原件');
    await sleep(7000);
    await shot(page, '45-how-guardian-swap.png', '原理 · Guardian 实验台的另一种手法：不改原文件，写出密文副本再删原件（靠“写新删旧”配对认出来）');
    await clickText(page, '#how-guardian', '先清空、再写入');
    await sleep(7500);
    await shot(page, '48-how-guardian-empty.png', '原理 · Guardian 实验台 · 先清空、再写入：把一次改写拆成两步也一样，按整体改写计分，第 5 个文件处熔断（M2.4）');
    await clickText(page, '#how-guardian', '拆成多个进程');
    await sleep(7000);
    await shot(page, '47-how-guardian-split.png', '原理 · Guardian 实验台 · 拆成多个进程：每个进程只改一个文件、各自只有 3 分，证据在启动它们的 shell 上汇齐，第 5 个处熔断（M2.3 的按范围累计）');
    await scrollTo(page, '.gr', 70);
    await sleep(500);
    await shot(page, '46-how-guardian-rules.png', '原理 · Guardian 的计分规则表、告警条件、不计分的情形与已知的盲区（每一条都由测试在真实内核上核对）');
    await scrollTo(page, '#evidence', 50);
    await sleep(900);
    await shot(page, '50-evidence.png', '实测证据 · 开头：导语，以及“正确性与崩溃一致性”账本的上半部分（数据没定稿时这里还会有一条状态横幅；测试环境收在本节末尾）');
    await scrollTo(page, '#ev-checks', 68);
    await shot(page, '52-evidence-checks.png', '实测证据 · 正确性与崩溃一致性：五项测试的规模、核对次数与发现的不一致（账本）');
    {
      const fixesWaiting = await page.evaluate(() => document.getElementById('ev-fixes')?.classList.contains('ev-region--wait'));
      await scrollTo(page, '#ev-fixes', 68);
      await shot(
        page,
        '52b-evidence-fixes.png',
        fixesWaiting
          ? '实测证据 · “发现、修复、复测”证据带：仍在等数据（评测全部定稿后才显示），下面是时间旅行与资源开销'
          : '实测证据 · “发现、修复、复测”证据带：每个问题一张小卡片，同一项测试在修复之前的版本与当前版本上各量到多少',
      );
    }
    await scrollTo(page, '#ev-timetravel', 68);
    await shot(page, '53-evidence-timetravel.png', '实测证据 · 时间旅行的耗时（恢复 / 按进程撤销 / 列出差异 / 打标签，随文件数）与资源开销表（说明里点出真实负载那一轮结束时的内存）');
    {
      // 点开这两块标题旁的“怎么测的”：测法出现在图的下面
      await page.evaluate(() => document.querySelectorAll('#ev-timetravel .ev-how, #ev-resources .ev-how').forEach((b) => b.click()));
      await sleep(300);
      await scrollTo(page, '#ev-timetravel', 68);
      await shot(page, '53b-evidence-how.png', '实测证据 · 点开两块标题旁的“怎么测的”之后：测法出现在图的下面（默认不显示，每张图都有）');
      await page.evaluate(() => document.querySelectorAll('#ev-timetravel .ev-how, #ev-resources .ev-how').forEach((b) => b.click()));
      await sleep(200);
    }
    await scrollTo(page, '#ev-space', 68);
    await shot(page, '54-evidence-space.png', '实测证据 · 分块方式对比（五份语料 × 五种方式的合计倍数）与逐版本增长（挂载后的实测）');
    await scrollTo(page, '#ev-guardian', 68);
    await shot(page, '55-evidence-guardian.png', '实测证据 · Guardian：各种批量改写的写法（拦住几次、拦住之前改写了多少、冻结哪一层、恢复后丢失）与良性负载的误报');
    // 表格视图：以 Guardian 为例（每张图都有）
    await clickText(page, '#ev-guardian .ev-region__head', '表格');
    await sleep(400);
    await shot(page, '56-evidence-guardian-table.png', '实测证据 · Guardian 的表格视图：每张图都能切到表格，所有数值都在里面');
    await clickText(page, '#ev-guardian .ev-region__head', '图表');
    await sleep(300);
    const waiting = await page.evaluate(() => [...document.querySelectorAll('#ev-throughput, #ev-workloads, #ev-threads')].filter((el) => el.classList.contains('ev-region--wait')).length);
    await scrollTo(page, '#ev-throughput', 68);
    if (waiting) {
      await shot(page, '57-evidence-perf.png', `实测证据 · 性能几块仍在等数据（${waiting} 块显示“等待数据 · TODO(bench)”，不放任何数字）；右上是已经定稿的“写入流水线各阶段的吞吐”小表`);
    } else {
      await shot(page, '57-evidence-perf.png', '实测证据 · 开销分解（内存组）：每项操作比原生慢多少倍，其中多少是 FUSE 机制本身、多少是 RewindFS 自己的工作；右边是写入流水线各阶段的吞吐');
      if (await clickText(page, '#ev-throughput .ev-oh__switch', '磁盘组')) {
        await sleep(400);
        await shot(page, '58-evidence-perf-nvme.png', '实测证据 · 开销分解（磁盘组）：存储在 NVMe 上的 ext4，带真实的读盘与 fsync 代价');
        await clickText(page, '#ev-throughput .ev-oh__switch', '内存组');
        await sleep(200);
      }
      await scrollTo(page, '#ev-workloads', 68);
      await shot(page, '59-evidence-workloads.png', '实测证据 · 真实工具的耗时（相对原生的倍数）与“线程数 × 调度提示”的对照实验');
    }
    const hasReplay = await page.evaluate(() => !!document.querySelector('.rp, #rp-title'));
    if (hasReplay) {
      await scrollTo(page, '.rp, #rp-title', 90);
      await page.evaluate(() => [...document.querySelectorAll('.rp button')].find((b) => /播放/.test(b.textContent + (b.getAttribute('aria-label') ?? '')))?.click());
      await sleep(4200);
      await shot(page, '51-replay.png', '真机回放：在真实挂载点上录制的终端；下面是本节末尾默认收起的“测试条件与原始数据”');
    }
    {
      // 点开本节末尾的“测试条件与原始数据”
      await page.evaluate(() => document.querySelector('#ev-conditions summary')?.click());
      await sleep(300);
      await scrollTo(page, '#ev-conditions', 90);
      await shot(page, '51b-evidence-conditions.png', '实测证据末尾：点开“测试条件与原始数据”之后（默认收起）——测试机、被测版本、数据文件、各段录制的文件名与录制时间');
      await page.evaluate(() => document.querySelector('#ev-conditions summary')?.click());
      await sleep(200);
    }
    await scrollTo(page, '#arch', 50);
    await sleep(900);
    await shot(page, '60-arch.png', '架构与代码地图：点模块看职责与源码位置');
    await scrollTo(page, '#related', 70);
    await sleep(500);
    await shot(page, '62-related.png', '相关工作对比表（Elephant / Wayback / NILFS2 / ShieldFS / YoloFS / ContextFS）；各行的出处在左边默认收起的“资料来源”里');
    {
      await page.evaluate(() => document.querySelector('#related-sources summary')?.click());
      await sleep(300);
      await scrollTo(page, '#related', 70);
      await shot(page, '62b-related-sources.png', '相关工作：点开“资料来源”之后（默认收起；表里每一行一个出处链接）');
      await page.evaluate(() => document.querySelector('#related-sources summary')?.click());
      await sleep(200);
    }
    await page.evaluate(() => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' }));
    await sleep(700);
    await shot(page, '61-footer.png', '页脚：课程与小组成员、源码仓库、技术栈与致谢（没有构建时间之类的说明小字）；导航栏右侧也有 GitHub 链接');
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
    await sleep(400);
    await shot(page, '90-full-page.png', '整页长图（1920 宽）', { fullPage: true });
    await page.close();
  }

  // ---------------------------------------------------------------- 其它尺寸
  {
    const { page } = await open(browser, toUrl(target), { width: 1366, height: 768 });
    await ready(page);
    await sleep(3000);
    await shot(page, '80-hero-1366.png', '首屏 @ 1366×768');
    await gotoCockpit(page);
    await shot(page, '81-cockpit-1366.png', '驾驶舱 @ 1366×768');
    await page.close();
    const m = await open(browser, toUrl(target), { width: 390, height: 844, scale: 2 });
    await ready(m.page);
    await sleep(3000);
    await shot(m.page, '82-hero-390.png', '首屏 @ 手机宽度（390×844，2×）');
    await gotoCockpit(m.page);
    await shot(m.page, '83-cockpit-390.png', '驾驶舱 @ 手机宽度：时间轴在上，面板纵向堆叠');
    await m.page.close();
  }
} finally {
  await browser.close();
}

saveShotList(outDir, 'shots.json', {}, list);
const total = writeShotsReadme(outDir);
console.log(`\n${list.length} 张截图 → ${outDir}（清单 README.md 共 ${total} 项）`);

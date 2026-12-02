// 在真实浏览器（本机 Chrome）里对构建产物做一遍完整的自检。默认检查 dist/index.html（file:// 打开）。
// 用法：node scripts/verify.mjs [dist/index.html | URL] [--speed 4] [--no-live] [--only a,b]
// 检查项：
//   boot     双击打开：内核就绪、七个部分都在、整页滚一遍后控制台零报错、无任何外网请求；
//            终版一处占位都不留；页脚的课程与小组成员、导航栏与页脚的源码链接与 src/data/project.json 一致
//   evidence “实测证据”：结论句里的数字与 src/data/results.json 一致、没定稿的组只显示“等待数据”、
//            表格视图可切换、口径用语（不写“全部拦截 / 零误报”）、各宽度下不溢出
//   notes    页面上不留成行的小字附注：默认状态下页面文字里没有出处、文件路径、构建信息；
//            “资料来源”“测试条件与原始数据”默认收起，每张图的测法点“怎么测的”才出现，展开后是正文字号
//   terminal 终端命令逐条执行（含重定向、走进过去、rewind 子命令、Tab 补全、历史）
//   timeline 键盘拖动游标 →“把一切恢复到这一刻”
//   slip / agent / ransom  三个一键场景演到底，并核对最终状态
//   mock     ?driver=mock 兜底驱动
//   sizes    1366×768 与 390×844：能打开、无横向溢出、零报错
//   motion   prefers-reduced-motion
//   live     起一个模拟守护进程，验证实时模式（同源 POST /api + 令牌）
// 任何一项失败，退出码为 1。
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fsSummary, gotoCockpit, launch, open, ready, runScenario, sleep, toUrl, typeCommand } from './lib/browser.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const target = argv.find((a) => !a.startsWith('--') && argv[argv.indexOf(a) - 1] !== '--speed' && argv[argv.indexOf(a) - 1] !== '--only') ?? resolve(here, '../dist/index.html');
const opt = (name, dflt) => (argv.includes(`--${name}`) ? argv[argv.indexOf(`--${name}`) + 1] : dflt);
const SPEED = Number(opt('speed', '4'));
const ONLY = opt('only', '')?.split(',').filter(Boolean) ?? [];
const want = (name) => !ONLY.length || ONLY.includes(name);
if (!/^https?:/.test(target) && !existsSync(target)) {
  console.error(`找不到 ${target}：先运行 npm run build`);
  process.exit(1);
}

const results = [];
const check = (group, name, ok, detail = '') => {
  results.push({ group, name, ok: !!ok, detail });
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${group} · ${name}${detail ? `  —  ${detail}` : ''}`);
};
const clean = (group, problems, label = '控制台零报错、无外网请求') => check(group, label, problems.length === 0, [...new Set(problems)].slice(0, 4).join(' | '));
const overflow = (page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
const BAD = /未找到命令|EINVAL|ENOENT|undefined|NaN|\[object/;

const browser = await launch();
try {
  // ------------------------------------------------------------------ boot
  if (want('boot')) {
    const { page, problems } = await open(browser, toUrl(target));
    const st = await ready(page);
    check('boot', '内核就绪', st.status === 'ready', `驱动 = ${st.kind}${st.error ? `，错误：${st.error}` : ''}`);
    const ids = ['hero', 'problem', 'playground', 'how', 'evidence', 'arch', 'footer'];
    const missing = await page.evaluate((ids) => ids.filter((id) => !document.getElementById(id)), ids);
    check('boot', '七个部分都在', missing.length === 0, missing.join(', '));
    // 整页慢慢滚一遍，让懒启动的实验台都跑起来
    const height = await page.evaluate(() => document.documentElement.scrollHeight);
    for (let y = 0; y < height; y += 700) {
      await page.evaluate((y) => window.scrollTo({ top: y, behavior: 'instant' }), y);
      await sleep(260);
    }
    await sleep(1500);
    const stuck = await page.evaluate(() => ['how-cdc', 'how-guardian'].filter((id) => document.getElementById(id)?.textContent.includes('正在启动一个独立的内核实例')));
    check('boot', '原理一节的两个实验台已启动', stuck.length === 0, stuck.join(', '));
    const badge = await page.evaluate(() => document.querySelector('.drv')?.dataset.kind);
    check('boot', '页面角落标明当前驱动', badge === st.kind, `角标 = ${badge}`);
    check('boot', '无横向溢出', (await overflow(page)) <= 1);
    {
      // 整页清点占位：终版一处都不留（评测数字、调研事实、小组信息都已经填上）
      const marks = await page.evaluate(() => {
        const text = document.body.innerText;
        const count = (re) => (text.match(re) ?? []).length;
        return {
          todo: count(/TODO\s*\(/g),
          sample: count(/示例数据|待测|预发布|待录制/g),
          fill: count(/待填/g),
          flags: [...document.querySelectorAll('.todo-flag')].map((f) => f.textContent.trim()),
        };
      });
      const status = JSON.parse(readFileSync(resolve(here, '../src/data/results.json'), 'utf8')).summary_status;
      if (status === 'complete')
        check('boot', '终版：全页没有任何占位（TODO、示例数据、【待填】都是 0）', marks.todo === 0 && marks.sample === 0 && marks.fill === 0 && marks.flags.length === 0, JSON.stringify(marks));
    }
    {
      // 课程、小组成员与源码仓库：页面上写的就是 src/data/project.json 里的那一份（成员的拼法与 project.ts 相同）
      const project = JSON.parse(readFileSync(resolve(here, '../src/data/project.json'), 'utf8'));
      const team = project.team.map((m, i) => `${i ? (project.team[i - 1].role ? '· ' : ' · ') : ''}${m.role ? `${m.name}（${m.role}）` : m.name}`).join('');
      const got = await page.evaluate((url) => {
        const footer = document.getElementById('footer');
        const links = [...document.querySelectorAll('a')]
          .filter((a) => a.href.replace(/\/$/, '') === url)
          .map((a) => ({ where: a.closest('#footer') ? 'footer' : a.closest('.nav') ? 'nav' : 'other', target: a.target, rel: a.rel, text: a.innerText.trim(), name: a.getAttribute('aria-label') ?? a.innerText.trim() }));
        return { footer: (footer?.innerText ?? '').replace(/\s+/g, ' '), links };
      }, project.repo.url);
      const affiliation = [project.course, project.school, project.major].join(' · ');
      check('boot', '页脚写着课程、学院、专业与小组成员（与 project.json 一致，成员一行与其它交付物逐字相同）', got.footer.includes(affiliation) && got.footer.includes(team), `${affiliation}；${team}`);
      check('boot', '页脚不放指导教师、班级与学号', !/指导教师|班级|学号/.test(got.footer));
      const where = got.links.map((l) => l.where).sort().join(',');
      check(
        'boot',
        '导航栏与页脚各有一个源码仓库的链接：新窗口打开、不带 referrer，名字里有“GitHub”或仓库地址',
        where === 'footer,nav' && got.links.every((l) => l.target === '_blank' && /noreferrer/.test(l.rel)) && got.links.some((l) => l.where === 'footer' && l.text.includes(project.repo.label)) && got.links.some((l) => l.where === 'nav' && /GitHub/.test(l.name)),
        JSON.stringify(got.links),
      );
    }
    clean('boot', problems);
    await page.close();
  }

  // ------------------------------------------------------------------ 实测证据
  if (want('evidence')) {
    // 页面上该出现什么，从构建用的那份数据里算（这里不写死任何实测数字）
    const data = JSON.parse(readFileSync(resolve(here, '../src/data/results.json'), 'utf8'));
    const n = (v) => Math.round(v).toLocaleString('en-US');
    const GROUPS = { checks: 'ev-checks', fixes: 'ev-fixes', timetravel: 'ev-timetravel', resources: 'ev-resources', space: 'ev-space', growth: 'ev-growth', guardian: 'ev-guardian', throughput: 'ev-throughput', micro: 'ev-micro', workloads: 'ev-workloads', threads: 'ev-threads' };
    const pending = data.pending ?? [];
    // 线程数、写入流水线这两块是可选的：既没有数据、也不在等数据时整块不出现
    const OPTIONAL = ['threads', 'micro'].filter((k) => !data[k] && !pending.includes(k));
    const { page, problems } = await open(browser, toUrl(target));
    await ready(page);
    await page.evaluate(() => document.getElementById('evidence').scrollIntoView({ behavior: 'instant' }));
    await sleep(600);
    const dom = await page.evaluate((GROUPS) => {
      const sec = document.getElementById('evidence');
      const text = (sel) => sec.querySelector(sel)?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
      const regions = {};
      for (const [key, id] of Object.entries(GROUPS)) {
        const el = document.getElementById(id);
        regions[key] = el
          ? {
              wait: el.classList.contains('ev-region--wait'),
              missing: !!el.querySelector('.ev-missing'),
              title: el.querySelector('.ev-region__title')?.textContent?.replace(/\s+/g, ' ').trim() ?? '',
              slots: el.querySelectorAll('.ev-slot:not(.ev-slot--note)').length,
              digits: (el.querySelector('.ev-wait')?.textContent ?? '').match(/\d/g)?.length ?? 0,
              hasSeg: !!el.querySelector('.ev-region__head .seg'),
              flags: [...el.querySelectorAll('.ev-region__bar .todo-flag')].map((f) => f.textContent.trim()),
            }
          : null;
      }
      return {
        regions,
        all: sec.textContent,
        banners: [...sec.querySelectorAll('.ev-banner')].map((b) => b.textContent.replace(/\s+/g, ' ').trim()),
        benign: text('.ev-gd__benign .ev-subhead'),
        formRows: sec.querySelectorAll('.ev-gf__row').length,
        undetected: [...sec.querySelectorAll('.ev-gf__row[data-state="never"]')].map((r) => r.textContent.replace(/\s+/g, ' ').trim()),
        benignRows: sec.querySelectorAll('.ev-gd__benign .ev-benign tbody tr').length,
        falseAlarmRows: sec.querySelectorAll('.ev-gd__benign .ev-status[data-s="warn"]').length,
        ledgerRows: sec.querySelectorAll('.ev-ck__row').length,
        replay: !!sec.querySelector('.rp'),
      };
    }, GROUPS);

    const absent = Object.entries(dom.regions).filter(([k, v]) => !v && !OPTIONAL.includes(k)).map(([k]) => k);
    const extra = OPTIONAL.filter((k) => dom.regions[k]);
    check('evidence', '各分区和真机回放都在', absent.length === 0 && extra.length === 0 && dom.replay, [...absent, ...extra.map((k) => `${k}（不该出现）`)].join(', '));
    const wrongState = Object.keys(GROUPS).filter((k) => dom.regions[k] && dom.regions[k].wait !== pending.includes(k));
    // 临时数据：数字是真的、但还会被整体替换 → 顶部有横幅原样写出原因，每张有数据的图上都带标记
    {
      const withData = Object.keys(GROUPS).filter((k) => dom.regions[k] && !dom.regions[k].wait && !dom.regions[k].missing);
      const flagged = withData.filter((k) => dom.regions[k].flags.some((f) => f.includes('临时数据')));
      if (data.provisional) {
        check('evidence', '临时数据：横幅原样写出原因，每张有数据的图上都带标记', dom.banners.some((b) => b.includes(data.provisional)) && flagged.length === withData.length, `带标记 ${flagged.length} / ${withData.length}`);
        check('evidence', '临时数据：页面不把它说成“定稿”', !dom.banners.some((b) => b.includes('已经是定稿')), dom.banners.join(' | ').slice(0, 80));
      } else {
        check('evidence', '没有“临时数据”标记（数据不是临时的）', flagged.length === 0 && !dom.all.includes('临时数据'), flagged.join(', '));
      }
    }
    check('evidence', '没定稿的组显示“等待数据”，定稿的组显示数据', wrongState.length === 0, `等待中的组应为：${pending.join('、') || '（无）'}；不符：${wrongState.join(', ')}`);
    const leaking = pending.filter((k) => dom.regions[k]?.digits);
    check('evidence', '“等待数据”的分区里没有任何数字', leaking.length === 0, leaking.join(', '));
    const noData = Object.keys(GROUPS).filter((k) => !pending.includes(k) && dom.regions[k]?.missing);
    check('evidence', '定稿的组都画出来了（没有“没有测”的空状态）', noData.length === 0, noData.join(', '));
    // 终版（summary 的 status = complete）：不应再有任何“等待数据 / 临时数据 / 示例数据”
    if (data.summary_status === 'complete') {
      const leftovers = ['TODO(bench)', '等待数据', '临时数据', '示例数据', 'TODO(research)'].filter((w) => dom.all.includes(w));
      check('evidence', '终版：没有任何等待 / 临时 / 示例数据的标记', pending.length === 0 && !data.provisional && !data.placeholder && leftovers.length === 0, leftovers.join('、'));
    }
    const slots = Object.keys(GROUPS).filter((k) => dom.regions[k]?.slots);
    check('evidence', data.placeholder ? '示例数据阶段：结论句里的数字位是 TODO(bench)' : '结论句里没有残留的 TODO(bench) 数字位', data.placeholder ? slots.length > 0 : slots.length === 0, slots.join(', '));
    check(
      'evidence',
      '横幅如实说明哪些组还在等数据',
      pending.length ? dom.banners.some((b) => /等待数据/.test(b) && /还没有定稿/.test(b)) : !dom.banners.some((b) => /等待数据/.test(b)),
      dom.banners.join(' | ').slice(0, 90),
    );

    if (data.checks && !pending.includes('checks')) {
      const row = (id) => data.checks.rows.find((r) => r.id === id);
      const total = data.checks.rows.flatMap((r) => r.failures.map((f) => f.value)).reduce((a, b) => a + b, 0);
      const t = dom.regions.checks.title;
      const want3 = ['difftest', 'powerloss', 'crash'].filter((id) => row(id)).map((id) => n(row(id).scale.value));
      check('evidence', '正确性：结论句里的规模与不一致总数来自数据', want3.every((x) => t.includes(x)) && t.includes(`${n(total)} 处`), t);
      check('evidence', '正确性：账本每项测试一行', dom.ledgerRows === data.checks.rows.length, `${dom.ledgerRows} 行 / ${data.checks.rows.length} 项`);
    }
    if (data.guardian && !pending.includes('guardian')) {
      const f = data.guardian.forms;
      const always = f.filter((x) => x.trials != null && x.detected === x.trials).length;
      const never = f.filter((x) => x.detected === 0);
      const fa = data.guardian.benign.filter((b) => b.false_alarm).length;
      const t = dom.regions.guardian.title;
      check('evidence', 'Guardian：结论句写的是“几种里几种每次都被拦住”', t.includes(`${f.length} 种写法里 ${always} 种每次都被拦住`), t);
      check('evidence', 'Guardian：检测不到的写法写进结论句，并在图里照样列出', never.length === 0 ? !/检测不到/.test(t) : /检测不到/.test(t) && never.every((x) => t.includes(x.label)) && dom.undetected.length === never.length && dom.undetected.every((r) => /没有告警/.test(r)), dom.undetected.join(' | ').slice(0, 90));
      check('evidence', 'Guardian：每种写法、每种良性负载各一行', dom.formRows === f.length && dom.benignRows === data.guardian.benign.length, `${dom.formRows} / ${f.length}，${dom.benignRows} / ${data.guardian.benign.length}`);
      check('evidence', 'Guardian：误报的负载如实标出', dom.benign.includes(`误报 ${fa} 种`) && dom.falseAlarmRows === fa, dom.benign);
    }
    if (data.fixes && !pending.includes('fixes')) {
      const cards = await page.evaluate(() => [...document.querySelectorAll('#ev-fixes .ev-fx__item')].map((c) => c.textContent.replace(/\s+/g, ' ').trim()));
      const items = data.fixes.items;
      const withCount = items.filter((it) => it.before.value != null);
      const okNumbers = withCount.every((it) => cards.some((c) => c.includes(it.what) && c.includes(n(it.before.value)) && c.includes(n(it.after.value))));
      check('evidence', '修复前后对照：每项一张卡片，两边的数来自数据', cards.length === items.length && okNumbers, `${cards.length} 张 / ${items.length} 项`);
      // 口径：Guardian 各项的“修复之前”只说告警条数与被改写的文件数，不说“恢复后丢失”
      const guardBefore = await page.evaluate(() => [...document.querySelectorAll('#ev-fixes .ev-fx__item')].filter((c) => c.querySelector('.ev-fx__tag')?.textContent === 'Guardian').map((c) => c.querySelector('.ev-fx__side[data-k="before"]')?.textContent ?? ''));
      check('evidence', '修复前后对照：Guardian 各项的“修复之前”不写“恢复后丢失”', guardBefore.every((t) => !/恢复后丢失|没恢复|没有恢复/.test(t)), guardBefore.find((t) => /恢复后丢失|没恢复/.test(t)) ?? '');
    }
    if (data.micro && !pending.includes('micro')) {
      const cells = await page.evaluate(() => [...document.querySelectorAll('#ev-micro tbody td')].map((c) => c.textContent.replace(/\s+/g, ' ').trim()));
      const want = data.micro.rows.flatMap((r) => data.micro.patterns.map((p) => r.values[p.id])).filter((v) => v != null).map(n);
      check('evidence', '写入流水线：表里的每个数来自数据（各次重复的中位数）', want.length > 0 && want.every((v) => cells.some((c) => c.endsWith(v))), `${want.length} 个数`);
    }
    if (data.timetravel && !pending.includes('timetravel')) {
      const top = data.timetravel.rows.at(-1);
      const t = dom.regions.timetravel.title;
      check('evidence', '时间旅行：结论句取最大规模那一行', t.includes(`${n(top.files)} 个文件`) && (top.restore_new_data_bytes !== 0 || t.includes('0 字节')), t);
    }
    // 口径：不夸大（评测结论明确不能这样写的说法，以及同义的说法）
    const overclaim = ['全部拦截', '全部拦住', '全部检出', '零误报', '无误报', '没有误报', '100%', '只慢'].filter((w) => dom.all.includes(w));
    check('evidence', '没有“全部拦截 / 零误报 / 只慢百分之几”这类说法', overclaim.length === 0, overclaim.join('、'));
    {
      // “比 FUSE 快”只能出现在否定句里（“不说明它‘比 FUSE 快’”“不是它‘比 FUSE 快’”）
      const all = (dom.all.match(/比 FUSE 快/g) ?? []).length;
      const negated = (dom.all.match(/(不说明它|不是它)“比 FUSE 快”/g) ?? []).length;
      check('evidence', '“比 FUSE 快”只出现在否定句里', all === negated, `${negated} / ${all} 处是否定句`);
    }
    if (data.workloads && !pending.includes('workloads')) {
      // 真实负载：相对透传对照组，最好的那一项可能小于 1 —— 结论句写的是“从 …（哪个负载）到 …（哪个负载）”
      const rel = data.workloads.rows.map((x) => ({ label: x.label, v: x.values.rewindfs / x.values.passthrough })).filter((x) => Number.isFinite(x.v));
      const lo = rel.reduce((a, b) => (b.v < a.v ? b : a));
      const hi = rel.reduce((a, b) => (b.v > a.v ? b : a));
      const t = dom.regions.workloads.title;
      check('evidence', '真实负载：结论句点名相对透传最好与最差的两个负载', t.includes(lo.label) && t.includes(hi.label) && t.includes(lo.v.toFixed(2)), t);
    }
    if (data.workloads?.daemon_memory && !pending.includes('workloads')) {
      // 这一轮里守护进程的常驻内存是一个不利的数字：页面上要有，两处的数都来自数据
      const m = data.workloads.daemon_memory;
      const [para, resSub] = await page.evaluate(() => [document.getElementById('ev-daemon-memory')?.textContent ?? '', document.querySelector('#ev-resources .ev-region__sub')?.textContent ?? '']);
      const want = [
        `${n(m.rewindfs.first_mb)} MiB`,
        `${n(m.rewindfs.last_mb)} MiB`,
        ...(m.versions != null ? [`${n(m.versions)} 个版本`] : []),
        ...(m.cache_limit_mb != null ? [`${n(m.cache_limit_mb)} MiB`] : []),
        ...(m.passthrough ? [`${n(m.passthrough.min_mb)}–${n(m.passthrough.max_mb)} MiB`] : []),
      ];
      check('evidence', '真实负载：图下写着这一轮里守护进程的常驻内存，数字来自数据', want.every((w) => para.includes(w)), para.slice(0, 110));
      check('evidence', '资源开销：说明里点出了真实负载那一轮结束时的内存', resSub.includes(`${n(m.rewindfs.last_mb)} MiB`), resSub.slice(-64));
    }
    if (data.throughput && !pending.includes('throughput')) {
      const rows = data.throughput.backends[0].rows;
      const notSlower = rows.filter((x) => x.values.rewindfs != null && x.values.passthrough / x.values.rewindfs < 0.97);
      const why = await page.evaluate(() => document.querySelector('#ev-throughput .ev-oh__why')?.textContent ?? '');
      check('evidence', '开销分解：RewindFS 的点落在透传左边的项带着说明（不是“比 FUSE 快”）', notSlower.length === 0 ? why === '' : notSlower.every((x) => why.includes(x.label)) && /不是测量误差/.test(why), why.slice(0, 60));
      const plotRows = await page.evaluate(() => document.querySelectorAll('#ev-throughput .ev-oh__row').length);
      check('evidence', '开销分解：每项操作一行，可以切到另一组存储', plotRows === rows.length && (await page.evaluate(() => document.querySelectorAll('#ev-throughput .ev-oh__switch .seg button').length)) === data.throughput.backends.length, `${plotRows} 行 / ${rows.length} 项`);
    }
    if (data.threads && !pending.includes('threads')) {
      const t = dom.regions.threads.title;
      const h = data.threads.hint;
      check('evidence', '线程数与调度提示：结论句里的频率与吞吐来自数据', !!h && t.includes(n(h.freq_mhz.off)) && t.includes(n(h.freq_mhz.on)) && t.includes(n(h.seqread.on)), t);
    }

    // 每张图的表格视图：切过去有表格，切回来还是图
    const withTable = Object.keys(GROUPS).filter((k) => dom.regions[k]?.hasSeg);
    const tableFail = [];
    for (const k of withTable) {
      const id = GROUPS[k];
      await page.evaluate((id) => document.querySelectorAll(`#${id} .ev-region__head .seg button`)[1]?.click(), id);
      await sleep(120);
      const rows = await page.evaluate((id) => document.querySelectorAll(`#${id} .ev-region__body[data-view="table"] table tbody tr`).length, id);
      await page.evaluate((id) => document.querySelectorAll(`#${id} .ev-region__head .seg button`)[0]?.click(), id);
      await sleep(80);
      const back = await page.evaluate((id) => document.querySelector(`#${id} .ev-region__body`)?.dataset.view, id);
      if (!rows || back !== 'chart') tableFail.push(`${k}（${rows} 行，回到 ${back}）`);
    }
    check('evidence', `表格视图可切换（${withTable.length} 张图）`, withTable.length > 0 && tableFail.length === 0, tableFail.join(', '));

    // 键盘：图里的标记能用方向键逐个读到，提示会出现
    const tip = await page.evaluate(async () => {
      const mark = document.querySelector('#ev-space [data-mark]');
      if (!mark) return null;
      mark.focus();
      await new Promise((r) => setTimeout(r, 80));
      return document.querySelector('#ev-space .ev-tip')?.textContent ?? '';
    });
    check('evidence', '图上的标记可以用键盘聚焦，并给出读数提示', !!tip && /×/.test(tip), String(tip).slice(0, 50));
    clean('evidence', problems);
    await page.close();

    // 各种宽度下都不溢出、表格不需要横向滚动
    for (const [w, h] of [[1920, 1080], [1366, 768], [800, 900], [390, 844]]) {
      const p2 = await open(browser, toUrl(target), { width: w, height: h });
      await ready(p2.page);
      await p2.page.evaluate(() => document.getElementById('evidence').scrollIntoView({ behavior: 'instant' }));
      await sleep(500);
      const spill = await p2.page.evaluate(() => {
        const out = [];
        for (const region of document.querySelectorAll('#evidence .ev-region')) {
          const rr = region.getBoundingClientRect();
          for (const el of region.querySelectorAll('*')) {
            const r = el.getBoundingClientRect();
            if (!r.width || !r.height || el.closest('.ev-tip')) continue;
            if (getComputedStyle(el).clipPath !== 'none') continue;
            if (r.right > rr.right + 1.5 || r.left < rr.left - 1.5) {
              out.push(`#${region.id} ${el.tagName.toLowerCase()}.${String(el.className).split(' ')[0]}`);
              break;
            }
          }
          for (const wrap of region.querySelectorAll('.ev-tablewrap')) if (wrap.scrollWidth > wrap.clientWidth + 1) out.push(`#${region.id} 表格要横向滚动`);
        }
        return out;
      });
      check('evidence', `${w}×${h}：图表不溢出自己的分区`, spill.length === 0, spill.slice(0, 3).join(' | '));
      await p2.page.close();
    }
  }

  // ------------------------------------------------------------------ 附注：不留成行的小字，出处与测法按需展开
  if (want('notes')) {
    const data = JSON.parse(readFileSync(resolve(here, '../src/data/results.json'), 'utf8'));
    const pending = Array.isArray(data.pending) ? data.pending : [];
    const REGIONS = { checks: 'ev-checks', fixes: 'ev-fixes', timetravel: 'ev-timetravel', resources: 'ev-resources', space: 'ev-space', growth: 'ev-growth', guardian: 'ev-guardian', throughput: 'ev-throughput', micro: 'ev-micro', workloads: 'ev-workloads', threads: 'ev-threads' };
    const { page, problems } = await open(browser, toUrl(target));
    await ready(page);
    const height = await page.evaluate(() => document.documentElement.scrollHeight);
    for (let y = 0; y < height; y += 900) {
      await page.evaluate((y) => window.scrollTo({ top: y, behavior: 'instant' }), y);
      await sleep(120);
    }
    const bodySize = await page.evaluate(() => parseFloat(getComputedStyle(document.body).fontSize));
    const sizeOf = (sel) => page.evaluate((sel) => Math.min(...[...document.querySelectorAll(sel)].map((e) => parseFloat(getComputedStyle(e).fontSize))), sel);
    const click = async (sel) => {
      await page.evaluate((sel) => document.querySelector(sel)?.click(), sel);
      await sleep(150);
    };

    // 1. 默认状态：页面文字里没有出处、文件路径、版本哈希、构建信息（渲染出来的文字，和去掉脚本样式之后 DOM 里的全部文字，两种取法都查）
    const PROVENANCE = /来源：|数据来源|出处|依据：|summary\.json|bench\/results|构建于|git [0-9a-f]{7}|\.cast(?![a-z])|录制于|asciicast/g;
    const textOf = () =>
      page.evaluate(() => {
        const clone = document.body.cloneNode(true);
        clone.querySelectorAll('script, style, template').forEach((e) => e.remove());
        return { rendered: document.body.innerText, dom: clone.textContent ?? '' };
      });
    const base = await textOf();
    const found = (t) => [...new Set(t.match(PROVENANCE) ?? [])];
    check('notes', '默认状态：页面文字里没有出处、文件路径与构建信息', found(base.rendered).length === 0 && found(base.dom).length === 0, [...new Set([...found(base.rendered), ...found(base.dom)])].join('、'));

    // 2. 以前放这类小字的元素都不在了
    const GONE = ['.ev-region__note', '.ev-env', '.rl__fine', '.rl-src', '.ft__base', '.rp-cap', '.rp-meta', '.rp-item__meta', '.pb-facts cite', '.pb-key p', '#footer time', '.rp-fig figcaption'];
    const left = await page.evaluate((sels) => sels.filter((sel) => document.querySelector(sel)), GONE);
    check('notes', '图下、卡片底部、页脚的小字附注都不在了', left.length === 0, left.join(', '));

    // 3. 展开块默认收起，内容不在页面里；摘要是正文字号
    const blocks = await page.evaluate(() =>
      [...document.querySelectorAll('details.more')].map((d) => ({ id: d.id, open: d.open, body: !!d.querySelector('.more__body'), sum: d.querySelector('summary')?.textContent.trim() ?? '', size: parseFloat(getComputedStyle(d.querySelector('summary')).fontSize) })),
    );
    check('notes', '“资料来源”“测试条件与原始数据”默认都收起，摘要是正文字号', blocks.length === 3 && blocks.every((b) => !b.open && !b.body && b.size >= bodySize), blocks.map((b) => `${b.id}「${b.sum}」${b.size}px`).join('，'));

    // 4. “问题”一节：卡片上不带出处，点开“资料来源”才列出来，一条事实一个链接
    {
      const facts = await page.evaluate(() => document.querySelectorAll('#problem .pb-facts li').length);
      await click('#problem-sources summary');
      const src = await page.evaluate(() => [...document.querySelectorAll('#problem-sources .pb-src a')].map((a) => a.href));
      check('notes', '问题：点开“资料来源”，每条事实一个出处链接', facts > 0 && src.length === facts && src.every((h) => /^https:\/\//.test(h)), `${src.length} 个链接 / ${facts} 条事实`);
      check('notes', '问题：展开后的内容是正文字号', (await sizeOf('#problem-sources .more__body p, #problem-sources .more__body li, #problem-sources .more__body dt')) >= bodySize);
      await click('#problem-sources summary');
    }

    // 5. 相关工作：行尾不带出处，点开“资料来源”才列出来，一行一个链接
    {
      const rows = await page.evaluate(() => document.querySelectorAll('#related tbody tr:not([data-self])').length);
      await click('#related-sources summary');
      const src = await page.evaluate(() => [...document.querySelectorAll('#related-sources .rl-srcs a')].map((a) => a.href));
      check('notes', '相关工作：点开“资料来源”，表里每一行一个出处链接', rows > 0 && src.length === rows && src.every((h) => /^https:\/\//.test(h)), `${src.length} 个链接 / ${rows} 行`);
      check('notes', '相关工作：展开后的内容是正文字号', (await sizeOf('#related-sources .more__body p, #related-sources .more__body li')) >= bodySize);
      await click('#related-sources summary');
    }

    // 6. 实测证据：测试机、被测版本、数据文件、各段录制的出处收在本节末尾；导语里的链接能把它点开
    {
      await click('#evidence .ev-lead__link');
      await sleep(300);
      const cond = await page.evaluate(() => ({ open: document.getElementById('ev-conditions')?.open ?? false, text: document.querySelector('#ev-conditions .more__body')?.textContent ?? '', casts: document.querySelectorAll('#ev-conditions .ev-cond__casts li').length }));
      const recs = await page.evaluate(() => document.querySelectorAll('#evidence .rp-list li').length);
      const env = data.environment ?? {};
      const wantText = [env.cpu, env.memory, env.os, env.kernel, env.rewindfs, env.rewindfs_tag ? `（仓库标签 ${env.rewindfs_tag}）` : null, data.source, ...(data.generated_at ? [data.generated_at.slice(0, 10)] : [])].filter(Boolean);
      const lacking = wantText.filter((w) => !cond.text.includes(w));
      check('notes', '实测证据：导语里的链接点开“测试条件与原始数据”，测试机、被测版本、数据文件都在里面', cond.open && lacking.length === 0, lacking.join(' | '));
      check('notes', '实测证据：各段录制的文件名与录制时间也收在这里', recs > 0 && cond.casts === recs && (cond.text.match(/\.cast/g) ?? []).length === recs && /录制于/.test(cond.text), `${cond.casts} 段 / 列表里 ${recs} 段`);
      check('notes', '实测证据：展开后的内容是正文字号', (await sizeOf('#ev-conditions .more__body p, #ev-conditions .more__body li, #ev-conditions .more__body dd, #ev-conditions .more__body dt')) >= bodySize);
      await click('#ev-conditions summary');
      check('notes', '收起之后内容从页面里拿掉', await page.evaluate(() => !document.querySelector('#ev-conditions .more__body') && !document.getElementById('ev-conditions').open));
    }

    // 7. 每张图：测法不常驻，点“怎么测的”才出现在图的下面，字号与这一块的正文相同；再点一次收起
    {
      const withNote = Object.entries(REGIONS).filter(([k]) => typeof data[k]?.note === 'string' && data[k].note && !pending.includes(k));
      const bad = [];
      for (const [k, id] of withNote) {
        const before = await page.evaluate((id) => ({ btn: document.querySelector(`#${id} .ev-how`)?.getAttribute('aria-expanded') ?? null, shown: !!document.querySelector(`#${id} .ev-region__how`) }), id);
        await click(`#${id} .ev-how`);
        const open = await page.evaluate((id) => {
          const how = document.querySelector(`#${id} .ev-region__how`);
          const sub = document.querySelector(`#${id} .ev-region__sub`);
          return { btn: document.querySelector(`#${id} .ev-how`)?.getAttribute('aria-expanded') ?? null, text: how?.textContent ?? '', size: how ? parseFloat(getComputedStyle(how).fontSize) : 0, sub: sub ? parseFloat(getComputedStyle(sub).fontSize) : 0, controls: document.querySelector(`#${id} .ev-how`)?.getAttribute('aria-controls') === how?.id };
        }, id);
        await click(`#${id} .ev-how`);
        const after = await page.evaluate((id) => !!document.querySelector(`#${id} .ev-region__how`), id);
        if (before.btn !== 'false' || before.shown || open.btn !== 'true' || !open.text.includes(data[k].note) || open.size < open.sub || open.size < 14 || !open.controls || after) bad.push(`${k}（${JSON.stringify({ before, size: open.size, sub: open.sub, after })}）`);
      }
      check('notes', `每张图的测法点“怎么测的”才出现，字号与正文相同（${withNote.length} 张图）`, withNote.length > 0 && bad.length === 0, bad.join(' | '));
      const cache = data.workloads?.daemon_memory?.cache_limit_mb;
      if (data.resources?.note && cache != null) check('notes', '资源开销：“怎么测的”里的块缓存上限与数据一致', data.resources.note.includes(`块缓存默认上限 ${cache} MiB`) && (data.resources.note.match(/块缓存默认上限/g) ?? []).length === 1, data.resources.note.slice(-50));
    }

    // 8. 读图必需的话在正文里，字号不小于这一块的正文
    {
      const body = await page.evaluate(() => {
        const t = (sel) => document.querySelector(sel)?.textContent ?? '';
        const sizes = [...document.querySelectorAll('#evidence .ev-gd__why, #evidence .ev-oh__why, #evidence .ev-wl__why, #evidence .ev-ck__name p')].map((e) => parseFloat(getComputedStyle(e).fontSize));
        return { guardian: t('#ev-guardian .ev-region__sub'), resources: t('#ev-resources .ev-region__sub'), cost: t('#ev-guardian-cost'), compat: t('#ev-workloads-compat'), min: Math.min(...sizes), n: sizes.length, sub: parseFloat(getComputedStyle(document.querySelector('#evidence .ev-region__sub')).fontSize), replay: t('#evidence .rp-lead') };
      });
      check('notes', '图下的几段说明与账本里每项测试的说明都是正文字号', body.n > 0 && body.min >= body.sub, `${body.n} 段，最小 ${body.min}px，正文 ${body.sub}px`);
      if (data.guardian && !pending.includes('guardian')) {
        check('notes', 'Guardian：两列的含义写在正文里', /拦住之前改写的文件数/.test(body.guardian) && /恢复后丢失/.test(body.guardian), body.guardian.slice(40, 110));
        if ((data.guardian.cost ?? []).length) {
          const r = data.guardian.cost.map((c) => c.on_over_off).filter((v) => typeof v === 'number');
          const pct = (v) => `${v < 1 ? '−' : '+'}${Math.abs((v - 1) * 100).toFixed(1)}%`;
          check('notes', 'Guardian：开着的代价写在图下的正文里，范围来自数据', body.cost.includes(pct(Math.min(...r))) && body.cost.includes(pct(Math.max(...r))), body.cost.slice(0, 80));
        }
      }
      if (data.resources && !pending.includes('resources') && data.resources.rss_bytes_per_file != null) check('notes', '资源开销：“是上界”写在正文里', /是上界/.test(body.resources), body.resources.slice(40, 110));
      if (data.workloads && !pending.includes('workloads')) check('notes', '真实负载：“同时是兼容性测试”那一句只在检查全部通过时出现', data.workloads.consistent ? /三类对象完全一致/.test(body.compat) : body.compat === '', body.compat.slice(0, 60));
      check('notes', '真机回放：“未经剪辑，只压缩了等待”写在导语里，终端下面没有图注', /未经剪辑/.test(body.replay) && /停顿/.test(body.replay), body.replay.slice(-40));
    }

    // 9. 全部展开之后再收起，页面回到默认状态：文字里仍然没有那些出处
    const again = await textOf();
    check('notes', '全部收起之后，页面文字回到默认状态', found(again.rendered).length === 0 && found(again.dom).length === 0, [...new Set([...found(again.rendered), ...found(again.dom)])].join('、'));
    check('notes', '无横向溢出', (await overflow(page)) <= 1);
    clean('notes', problems);
    await page.close();
  }

  // ------------------------------------------------------------------ terminal + timeline
  if (want('terminal') || want('timeline')) {
    const { page, problems } = await open(browser, toUrl(target));
    await ready(page);
    await gotoCockpit(page);
    if (want('terminal')) {
      const run = (cmd) => typeCommand(page, cmd);
      const expect = async (cmd, re, label = cmd) => {
        const out = await run(cmd);
        check('terminal', label, re.test(out) && !/未找到命令/.test(out), re.test(out) ? '' : out.slice(0, 160).replace(/\n/g, ' ⏎ '));
      };
      const plain = async (cmd) => {
        const out = await run(cmd);
        check('terminal', cmd, !BAD.test(out), BAD.test(out) ? out.slice(0, 160).replace(/\n/g, ' ⏎ ') : '');
      };
      await expect('pwd', /^\/project$/);
      await expect('ls -la', /README\.md[\s\S]*src/);
      await run('cd src');
      await expect('cat main.rs', /fn main/);
      await run('cd ..');
      await run('echo hello > a.txt');
      await run('echo more >> a.txt');
      await expect('cat a.txt', /^hello\nmore$/, 'echo > 与 >> 重定向');
      await plain('touch b.txt');
      await plain('mkdir -p x/y');
      await plain('cp a.txt x/y/');
      await plain('cp -r x x2');
      await plain('mv b.txt c.txt');
      await expect('tree x2', /a\.txt/);
      await plain('rm c.txt');
      await plain('rm -rf x2');
      await expect('ls', /^(?![\s\S]*x2)[\s\S]*a\.txt/, 'rm / rm -rf 生效');
      await expect('rewind status', /版本|seq/);
      await plain('rewind log -n 5');
      await expect('rewind versions a.txt', /@\d+/);
      await plain('rewind diff 10s');
      await plain('rewind actors');
      await plain('rewind guard status');
      await expect('rewind fsck', /自检通过/);
      const before = await page.evaluate(() => window.rewind.head.value);
      await run('rm -rf src');
      await expect('ls', /^(?![\s\S]*src\/)/, 'rm -rf src 之后 src/ 不见了');
      await expect(`cd /.rewind/at/@${before}/project`, /已进入/, 'cd 进 .rewind/at/<时刻>');
      await expect('ls', /src\//, '过去的目录里 src/ 还在');
      await expect('rm README.md', /只读/, '过去是只读的');
      await expect('cd /project', /已回到现在/);
      await expect(`rewind restore src --at @${before}`, /恢复了/, 'rewind restore');
      await expect('ls src', /main\.rs/, '恢复后 src/main.rs 回来了');
      await expect('help', /rewind/);
      // Tab 补全与历史
      await page.click('.pg-term__input input');
      await page.keyboard.type('rew');
      await page.keyboard.press('Tab');
      await sleep(120);
      let v = await page.$eval('.pg-term__input input', (el) => el.value);
      check('terminal', 'Tab 补全命令', v === 'rewind ', `输入框 = "${v}"`);
      await page.keyboard.type('res');
      await page.keyboard.press('Tab');
      await sleep(120);
      v = await page.$eval('.pg-term__input input', (el) => el.value);
      check('terminal', 'Tab 补全子命令', v === 'rewind restore ', `输入框 = "${v}"`);
      await page.keyboard.down('Control');
      await page.keyboard.press('u');
      await page.keyboard.up('Control');
      await page.keyboard.press('ArrowUp');
      await sleep(80);
      v = await page.$eval('.pg-term__input input', (el) => el.value);
      check('terminal', '↑ 调出历史', v === 'help', `输入框 = "${v}"`);
      await page.keyboard.down('Control');
      await page.keyboard.press('u');
      await page.keyboard.up('Control');
      await run('clear');
      const left = await page.$$eval('.pg-term__out .pg-term__line', (els) => els.length);
      check('terminal', 'clear 清屏', left <= 1, `剩 ${left} 行`);
    }
    if (want('timeline')) {
      const head = await page.evaluate(() => window.rewind.head.value);
      await page.focus('.pg-tl__head');
      for (let i = 0; i < 6; i++) await page.keyboard.press('ArrowLeft');
      await sleep(300);
      const view = await page.evaluate(() => window.rewind.view.value);
      check('timeline', '← 键把游标移到过去', view === head - 6, `view = ${view}，head = ${head}`);
      const legend = await page.$('.pg-tree__legend');
      check('timeline', '文件树切换成“那一刻”并标出差异', !!legend);
      await page.click('[data-act="restore-here"]');
      await page.waitForFunction(() => !document.querySelector('.pg-term__input[data-busy="1"]'), { timeout: 20000 });
      await sleep(400);
      const after = await page.evaluate(() => ({ view: window.rewind.view.value, head: window.rewind.head.value, marks: window.rewind.marks.value.length }));
      check('timeline', '“把一切恢复到这一刻”', after.view === null && after.head > head && after.marks >= 1, JSON.stringify(after));
      await page.focus('.pg-tl__head');
      await page.keyboard.press('Home');
      await page.keyboard.press('End');
      await sleep(150);
      check('timeline', 'Home / End', (await page.evaluate(() => window.rewind.view.value)) === null);
    }
    clean(want('terminal') ? 'terminal' : 'timeline', problems);
    await page.close();
  }

  // ------------------------------------------------------------------ 三个场景
  const scenario = async (id, query, verdict) => {
    const { page, problems } = await open(browser, toUrl(target, query));
    await ready(page);
    await gotoCockpit(page);
    const r = await runScenario(page, id, { speed: SPEED });
    check(id, `场景演到底（${r.beats} 拍）`, r.ok, r.error ?? '');
    if (r.ok) {
      await sleep(300);
      const sum = await fsSummary(page);
      const diff = await page.evaluate(async () => {
        const d = await window.rewind.call('diff', { from: window.rewindDemo.state().seedHead });
        return d.changes.map((c) => `${c.change} ${c.path}`);
      });
      await verdict(sum, diff, page);
    }
    clean(id, problems);
    await page.close();
  };
  if (want('slip')) {
    await scenario('slip', '', (sum, diff) => {
      check('slip', '删掉的 20 项全部找回，与开始时没有任何差别', diff.length === 0 && sum.files === 18, `驱动 ${sum.driver}，差异 ${diff.length} 处，文件 ${sum.files}`);
    });
  }
  if (want('agent')) {
    await scenario('agent', '', async (sum, diff, page) => {
      const only = diff.length === 1 && /modified \/project\/docs\/design\.md/.test(diff[0]);
      check('agent', '撤销之后只剩 design.md 与开始时不同', only && sum.files === 18, `差异：${diff.join('; ') || '无'}`);
      // Agent 与 alice 交错改了 design.md：只退到 alice 最后留下的状态，压在下面的那次修改如实报告（M2.3）
      const u = await page.evaluate(async () => {
        const s = window.rewind;
        const r = s.lastUndo.value;
        const text = (await s.call('read', { path: '/project/docs/design.md', length: 1 << 20 })).text ?? '';
        return {
          undone: r?.undone_ops, kept: r?.skipped_ops, conflicts: r?.conflicts ?? [],
          tailGone: !text.includes('agent 生成'), aliceKept: /评审意见（alice）/.test(text) && /周五演示前/.test(text), buried: text.includes('agent: 鉴权一节'),
          narration: document.querySelector('.pg-sb__body')?.textContent ?? '',
          term: [...document.querySelectorAll('.pg-term__line')].map((l) => l.textContent).join('\n'),
        };
      });
      check('agent', '撤销结果给出两个数：撤销 N 个、保留 M 个', u.undone > 90 && u.kept === 1 && u.conflicts.length === 1, `撤销 ${u.undone}，保留 ${u.kept}，冲突 ${u.conflicts.length} 处`);
      check('agent', 'alice 的修改原样保留，Agent 末尾那一节被撤掉', u.tailGone && u.aliceKept);
      check('agent', '压在 alice 版本下面的那次修改没有被硬撤，并如实列出', u.buried && /design\.md/.test(u.conflicts[0]?.path ?? '') && u.term.includes(u.conflicts[0]?.reason ?? '\u0000'), (u.conflicts[0]?.reason ?? '').slice(0, 60));
      check('agent', '解说里的数字与内核返回一致', u.narration.includes(`撤销 ${u.undone} 个操作，保留 ${u.kept} 个`), u.narration.slice(0, 40));
    });
  }
  if (want('ransom')) {
    await scenario('ransom', '', (sum, diff) => {
      const rolled = sum.alerts.length === 1 && /^ransomware:rolled_back:/.test(sum.alerts[0]);
      check('ransom', '被冻结（告警已回滚）', rolled && sum.frozen >= 1, `告警 ${sum.alerts.join(',')}，冻结 ${sum.frozen}`);
      check('ransom', '回滚后丢失文件 0', diff.length === 0 && sum.files === 18, `差异 ${diff.length} 处，文件 ${sum.files}`);
    });
  }

  // ------------------------------------------------------------------ mock 兜底
  if (want('mock')) {
    const { page, problems } = await open(browser, toUrl(target, 'driver=mock'));
    const st = await ready(page);
    check('mock', '?driver=mock 强制使用 JS 模拟内核', st.status === 'ready' && st.kind === 'mock', `驱动 = ${st.kind}`);
    await gotoCockpit(page);
    const r = await runScenario(page, 'ransom', { speed: SPEED });
    const sum = r.ok ? await fsSummary(page) : null;
    check('mock', '模拟内核上的勒索场景', r.ok && sum.files === 18 && /rolled_back/.test(sum.alerts[0] ?? ''), r.error ?? `告警 ${sum?.alerts.join(',')}`);
    clean('mock', problems);
    await page.close();
  }

  // ------------------------------------------------------------------ 其它尺寸与减少动效
  if (want('sizes')) {
    for (const [w, h] of [[1366, 768], [390, 844]]) {
      const { page, problems } = await open(browser, toUrl(target), { width: w, height: h });
      const st = await ready(page);
      const height = await page.evaluate(() => document.documentElement.scrollHeight);
      for (let y = 0; y < height; y += 600) {
        await page.evaluate((y) => window.scrollTo({ top: y, behavior: 'instant' }), y);
        await sleep(120);
      }
      const of = await overflow(page);
      check('sizes', `${w}×${h} 能打开且无横向溢出`, st.status === 'ready' && of <= 1, of > 1 ? `横向多出 ${of}px` : '');
      clean('sizes', problems, `${w}×${h} 控制台零报错`);
      await page.close();
    }
  }
  if (want('motion')) {
    const { page, problems } = await open(browser, toUrl(target), { reducedMotion: true });
    const st = await ready(page);
    await gotoCockpit(page);
    const r = await runScenario(page, 'slip', { speed: SPEED });
    check('motion', '减少动效下仍可演示', st.status === 'ready' && r.ok, r.error ?? '');
    clean('motion', problems);
    await page.close();
  }

  // ------------------------------------------------------------------ 实时模式
  if (want('live') && !argv.includes('--no-live') && !/^https?:/.test(target)) {
    const port = 7900 + Math.floor(Math.random() * 80);
    const child = spawn(process.execPath, [resolve(here, '../node_modules/tsx/dist/cli.mjs'), resolve(here, 'mock-daemon.ts'), '--port', String(port), '--token', 'verify', '--quiet'], {
      cwd: resolve(here, '..'),
      stdio: 'ignore',
    });
    try {
      let up = false;
      for (let i = 0; i < 60 && !up; i++) {
        await sleep(250);
        up = await fetch(`http://127.0.0.1:${port}/`).then((r) => r.ok, () => false);
      }
      check('live', '模拟守护进程启动', up);
      if (up) {
        const { page, problems } = await open(browser, `http://127.0.0.1:${port}/?token=verify`);
        const st = await ready(page);
        check('live', '带令牌打开 → 自动进入实时模式', st.status === 'ready' && st.kind === 'live', `驱动 = ${st.kind}`);
        await gotoCockpit(page);
        const bar = await page.evaluate(() => ({ scenario: !!document.querySelector('[data-scenario]'), live: !!document.querySelector('.pg-sb--live') }));
        check('live', '实时模式下没有模拟场景', bar.live && !bar.scenario);
        const dash = await page.evaluate(() => ({
          hero: !!document.querySelector('#hero'),
          top: Math.round(document.querySelector('.pg-cockpit').getBoundingClientRect().top + scrollY),
          label: document.querySelector('.pg-sb--live')?.textContent ?? '',
          mnt: window.rewind.info.value?.mountpoint ?? '',
        }));
        check('live', '仪表盘布局：驾驶舱在第一屏，没有首屏', !dash.hero && dash.top < 200, `驾驶舱顶部 y = ${dash.top}`);
        check('live', '状态栏标明“实时模式 · 已连接到 <挂载点>”', dash.label.includes('实时模式') && dash.label.includes('已连接到') && !!dash.mnt && dash.label.includes(dash.mnt), dash.label.slice(0, 50));
        await page.evaluate(() => [...document.querySelectorAll('#pg-side [role="tab"]')].find((b) => b.textContent.includes('时延'))?.click());
        const lat = await page.waitForFunction(() => document.querySelectorAll('.pg-lat__row').length >= 3, { timeout: 8000 }).then(() => true, () => false);
        check('live', '时延面板列出各类请求的 p50 / p99', lat);
        await page.evaluate(() => [...document.querySelectorAll('#pg-side [role="tab"]')].find((b) => b.textContent.includes('Guardian'))?.click());
        // 作用于真实数据的按钮要点两次：把游标拖回过去，点一次“恢复”只是上膛，什么都不该发生
        const before = await page.evaluate(() => window.rewind.head.value);
        await page.evaluate((s) => window.rewind.setView(s), Math.max(1, before - 3));
        await page.waitForSelector('[data-act="restore-here"]', { timeout: 5000 });
        await page.click('[data-act="restore-here"]');
        await sleep(300);
        const armed = await page.evaluate(() => ({
          armed: document.querySelector('[data-act="restore-here"]')?.getAttribute('data-armed') === '1',
          restored: window.rewind.ops.value.some((o) => o.kind === 'restore' && o.seq > 0 && o.time_ms > Date.now() - 3000),
        }));
        check('live', '“恢复到这一刻”第一次点击只是请求确认，不执行', armed.armed && !armed.restored);
        await page.evaluate(() => window.rewind.setView(null));
        const a = await page.evaluate(() => window.rewind.head.value);
        await sleep(3600);
        const b = await page.evaluate(() => window.rewind.head.value);
        check('live', '别的进程的操作实时出现', b > a, `seq ${a} → ${b}`);
        const out = await typeCommand(page, 'rewind status');
        check('live', '控制台里的 rewind 命令可用', /seq|版本/.test(out));
        const denied = await typeCommand(page, 'rm -rf src');
        check('live', '文件操作被明确拒绝（应在挂载点里做）', /真实挂载/.test(denied), denied.slice(0, 80));
        clean('live', problems);
        await page.close();
        // 不带令牌：不探测 /api，直接用浏览器内核，控制台同样干净
        const plain = await open(browser, `http://127.0.0.1:${port}/`);
        const st2 = await ready(plain.page);
        check('live', '同一地址不带令牌 → 浏览器内核，且不产生探测报错', st2.kind !== 'live' && plain.problems.length === 0, `驱动 = ${st2.kind} ${plain.problems.slice(0, 2).join(' | ')}`);
        const notice = await plain.page.evaluate(() => document.querySelector('.pg-notice')?.textContent ?? '');
        check('live', '不带令牌时醒目提示“下面不是你的挂载点”', /不是你的挂载点/.test(notice) && /令牌/.test(notice), notice.slice(0, 40));
        await plain.page.close();
        // 令牌不对：守护进程回 401，页面不能冒充实时模式（这一次请求在控制台留下一条 401 是预期的）
        const wrong = await open(browser, `http://127.0.0.1:${port}/?token=wrong`);
        const st3 = await ready(wrong.page);
        const notice3 = await wrong.page.evaluate(() => document.querySelector('.pg-notice')?.textContent ?? '');
        check('live', '令牌不对 → 不冒充实时模式，并说明原因', st3.kind !== 'live' && /不接受地址里的令牌/.test(notice3), `驱动 = ${st3.kind}`);
        await wrong.page.close();
      }
    } finally {
      child.kill();
    }
  }
} finally {
  await browser.close();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length} / ${results.length} 项通过`);
if (failed.length) {
  console.log('未通过：\n' + failed.map((f) => `  ${f.group} · ${f.name}  ${f.detail}`).join('\n'));
  process.exit(1);
}

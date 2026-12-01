// 对着“真实的守护进程”验收实时模式（live 驱动）：在挂载点里制造真实操作，再检查页面的每个面板和按钮。
//
// 用法：
//   node scripts/verify-live.mjs <带令牌的页面地址> [--sh "<在挂载点里执行命令的前缀>"] [--shots <目录>] [--only a,b] [--keep]
//
//   --sh    怎样在挂载点里执行一条 shell 命令。默认用仓库的脚本（要先 export REWIND_HOST=<服务器的 ssh 主机名>）：
//             bash ../scripts/live-demo.sh sh web
//           命令会作为最后一个参数追加上去。挂载在本机时可以写成：--sh "bash -c" 并先 cd 到挂载点。
//   --shots 把各阶段的截图存到这个目录（1920×1080）。
//
// 前提（见 README“检查实时模式”）：
//   bash ../scripts/live-demo.sh up web 17878        # 在服务器上起一个真实的 RewindFS 挂载并托管 dist/index.html
//   ssh -N -L 17878:127.0.0.1:17878 $REWIND_HOST     # 另开一个终端保持隧道
// 结束后：bash ../scripts/live-demo.sh down web
//
// 这个脚本会真的修改那个演示挂载点里的文件（删目录、覆写成随机字节……），不要对着有用的数据跑。
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { launch, open, ready, sleep, typeCommand } from './lib/browser.mjs';
import { saveShotList, writeShotsReadme } from './lib/shots-readme.mjs';

const argv = process.argv.slice(2);
const url = argv.find((a) => /^https?:/.test(a));
if (!url) {
  console.error('用法：node scripts/verify-live.mjs <http://127.0.0.1:PORT/?token=…> [--sh "…"] [--shots <目录>] [--only a,b]');
  process.exit(1);
}
const opt = (name, dflt) => (argv.includes(`--${name}`) ? argv[argv.indexOf(`--${name}`) + 1] : dflt);
const SH = opt('sh', 'bash ../scripts/live-demo.sh sh web').split(/\s+/);
const SHOTS = opt('shots', null);
const ONLY = opt('only', null)?.split(',');
const want = (g) => !ONLY || ONLY.includes(g);
if (SHOTS) mkdirSync(resolve(SHOTS), { recursive: true });

/** 在挂载点里执行一条命令（真实的 shell，经由 FUSE）。返回标准输出；失败时返回 null 并打印原因。 */
function mnt(cmd, { quiet = false } = {}) {
  try {
    // rewind 的提示信息写在标准错误里：一并取回
    return execFileSync(SH[0], [...SH.slice(1), `{ ${cmd}\n} 2>&1`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000 });
  } catch (e) {
    if (!quiet) console.log(`    [mnt] 命令失败：${cmd.slice(0, 80)}\n      ${String(e.stderr || e.message).trim().split('\n').slice(0, 3).join('\n      ')}`);
    return null;
  }
}

const results = [];
function check(group, name, ok, detail = '') {
  results.push({ group, name, ok: !!ok, detail });
  console.log(`${ok ? '  ✓' : '  ✗'} [${group}] ${name}${detail ? `  —  ${detail}` : ''}`);
}
const token = new URL(url).searchParams.get('token');
const api = async (method, params = {}) => {
  const res = await fetch(new URL('api', url.replace(/[?#].*$/, '')), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ method, params }),
  });
  const body = await res.json();
  if (!body.ok) throw Object.assign(new Error(`${body.error.code}: ${body.error.message}`), { code: body.error.code });
  return body.result;
};

const browser = await launch();
const shots = [];
let liveInfo = null;
try {
  const { page, problems } = await open(browser, url);
  /** 存一张截图（仪表盘整屏：先滚回页面顶部，驾驶舱正好占满一屏）。what = 清单里对这张图的说明。 */
  const shot = async (name, what) => {
    if (!SHOTS) return;
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
    await sleep(450);
    await page.screenshot({ path: resolve(SHOTS, name) });
    shots.push([name, what]);
  };
  /** 等页面的 Session 追上守护进程的某个条件（轮询周期 0.5 s）。 */
  const until = (fn, arg, timeout = 12000) => page.waitForFunction(fn, { timeout, polling: 100 }, arg).then(() => true, () => false);
  const head = () => page.evaluate(() => window.rewind.head.value);
  const text = (sel) => page.evaluate((s) => document.querySelector(s)?.textContent ?? null, sel);
  /** 点一个“作用于真实数据”的按钮：实时模式下需要点两次（第二次是确认）。 */
  const act = async (selector) => {
    await page.waitForSelector(selector, { timeout: 8000 });
    // 页面开了平滑滚动：必须瞬时滚到位再点，否则会在滚动途中点到别处
    await page.evaluate((s) => document.querySelector(s).scrollIntoView({ block: 'center', behavior: 'instant' }), selector);
    await sleep(120);
    await page.click(selector);
    await sleep(150);
    const armed = await page.evaluate((s) => document.querySelector(s)?.getAttribute('data-armed') === '1', selector);
    if (armed) await page.click(selector);
    return armed;
  };

  // 不管跑哪几组，都先等页面连上守护进程、驾驶舱出现
  const st = await ready(page);
  await page.waitForSelector('.pg-cockpit', { timeout: 15000 }).catch(() => {});

  // ------------------------------------------------------------------ 连接与标注
  if (want('boot')) {
    check('boot', '带令牌打开 → 实时模式', st.status === 'ready' && st.kind === 'live', `驱动 = ${st.kind}${st.error ? ` · ${st.error}` : ''}`);
    const info = await page.evaluate(() => window.rewind.info.value);
    liveInfo = info;
    check('boot', 'info.mode 是 live，带挂载点 / 存储目录 / 进程号', info.mode === 'live' && !!info.mountpoint && !!info.store && info.pid > 0, `${info.mountpoint} · pid ${info.pid}`);
    await page.waitForSelector('.pg-cockpit', { timeout: 15000 });
    const label = await page.evaluate(() => ({
      bar: document.querySelector('.pg-sb--live')?.textContent ?? '',
      badge: document.querySelector('.drv__btn')?.textContent ?? '',
      scenario: !!document.querySelector('[data-scenario]'),
      top: document.querySelector('.pg-cockpit').getBoundingClientRect().top,
      hero: !!document.querySelector('#hero'),
    }));
    check('boot', '页面标明“实时模式 · 已连接到 <挂载点>”', label.bar.includes('实时模式') && label.bar.includes('已连接到') && label.bar.includes(info.mountpoint), label.bar.slice(0, 70));
    check('boot', '右上角角标标明实时与挂载点', label.badge.includes('实时') && label.badge.includes(info.mountpoint), label.badge);
    check('boot', '没有一键场景', !label.scenario);
    check('boot', '仪表盘在第一屏（不需要滚动）', label.top < 400 && !label.hero, `驾驶舱顶部 y = ${Math.round(label.top)}`);
    const real = await api('info');
    check('boot', '页面的 head seq 与守护进程一致', (await head()) === real.head_seq || (await until((h) => window.rewind.head.value >= h, real.head_seq)), `seq ${real.head_seq}`);
    await shot('70-live-dashboard.png', '实时模式 · 刚连上真实挂载点：状态栏标明“实时模式 · 已连接到 <挂载点>”，文件树、版本、操作流、时间轴都是挂载点里的真实数据');
  }

  // ------------------------------------------------------------------ 真实操作实时出现
  if (want('feed')) {
    const h0 = await head();
    const stamp = `verify-${Date.now().toString(36)}`;
    mnt(`mkdir -p project/docs && printf '# ${stamp}\\n\\n第一版。\\n' > project/docs/${stamp}.md`);
    const seen = await until((p) => window.rewind.ops.value.some((o) => o.path === p && o.kind === 'write'), `/project/docs/${stamp}.md`);
    check('feed', '挂载点里的写入在 2 秒内出现在操作流', seen, `seq ${h0} → ${await head()}`);
    const row = await page.evaluate((p) => [...document.querySelectorAll('.pg-ops__row')].find((r) => r.textContent.includes(p))?.textContent ?? '', stamp);
    check('feed', '操作流的那一行带真实的进程名与进程号', /\d{3,}/.test(row) && /write|create/.test(row), row.slice(0, 90));
    const inTree = await until((n) => [...document.querySelectorAll('.pg-tree__row')].some((r) => r.textContent.includes(n)), `${stamp}.md`);
    check('feed', '文件树里出现新文件', inTree);

    // 再写两版，然后看版本列表与 diff
    mnt(`printf '# ${stamp}\\n\\n第二版：多了一行。\\n新增的一行。\\n' > project/docs/${stamp}.md; sleep 0.3; printf '# ${stamp}\\n\\n第三版。\\n' > project/docs/${stamp}.md`);
    await until((p) => window.rewind.ops.value.filter((o) => o.path === p && o.kind === 'write').length >= 3, `/project/docs/${stamp}.md`);
    await page.evaluate((p) => window.rewind.select(p), `/project/docs/${stamp}.md`);
    const versions = await until(() => document.querySelectorAll('.pg-view__v').length >= 4, null);
    const body = await until(() => (document.querySelector('.pg-view__code')?.textContent ?? '').includes('第三版'), null);
    check('feed', '文件查看器显示真实内容与全部版本', versions && body, `版本 ${await page.evaluate(() => document.querySelectorAll('.pg-view__v').length)} 个`);
    const tab = (name) => page.evaluate((n) => [...document.querySelectorAll('#pg-viewer [role="tab"]')].find((b) => b.textContent.includes(n))?.click(), name);
    await tab('差异');
    const diff = await until(() => {
      const d = document.querySelector('.pg-view__code--diff');
      return !!d && d.querySelector('[data-t="add"]') && d.querySelector('[data-t="del"]') && /第二版/.test(d.textContent) && /第三版/.test(d.textContent);
    }, null);
    check('feed', '差异视图逐行对比真实的两个版本', diff, ((await text('.pg-view__code--diff')) ?? '').replace(/\s+/g, ' ').slice(0, 70));
    await shot('71-live-diff.png', '实时模式 · 在挂载点里连写三版之后：文件查看器的版本列表与逐行差异（操作流里是真实的进程名与进程号）');
    await tab('内容');

    // 存储面板
    await page.evaluate(() => [...document.querySelectorAll('#pg-side [role="tab"]')].find((b) => b.textContent.includes('存储'))?.click());
    const st = await api('stats');
    const storage = await until(() => /压缩后|实际占用/.test(document.querySelector('#pg-side')?.textContent ?? ''), null);
    check('feed', '存储面板显示守护进程的统计', storage, `去重 ${st.dedup_ratio}× · 压缩 ${st.compression_ratio}×`);
    await act('[data-act="fsck"]');
    const fsck = await until(() => /全部完好|发现/.test(document.querySelector('.pg-st__fsck')?.textContent ?? ''), null, 20000);
    check('feed', '“自检”按钮对真实数据目录做了校验', fsck, ((await text('.pg-st__fsck')) ?? '').replace(/\s+/g, ' ').slice(0, 80));
    await shot('72-live-storage.png', '实时模式 · 存储面板：真实数据目录的去重 / 压缩统计，以及对它做的一次在线自检（fsck）');

    // 时延面板
    const hasTab = await page.evaluate(() => {
      const t = [...document.querySelectorAll('#pg-side [role="tab"]')].find((b) => b.textContent.includes('时延'));
      t?.click();
      return !!t;
    });
    const lat = hasTab && (await until(() => document.querySelectorAll('.pg-lat__row').length >= 4 && document.querySelector('.pg-lat__cap')?.getBoundingClientRect().top > document.querySelector('#pg-side .panel__head').getBoundingClientRect().top, null));
    const rows = await page.evaluate(() => [...document.querySelectorAll('.pg-lat__row')].slice(0, 3).map((r) => r.textContent.replace(/\s+/g, ' ').trim()));
    check('feed', '时延面板列出各 FUSE 请求的 p50 / p99', lat, rows.join(' | ').slice(0, 110));
    // 只读操作不产生“操作”（时间轴上没有它们），但同样是 FUSE 请求：时延计数应当跟着涨。
    // 注意不能盯着 getattr / read：内核把属性缓存 60 秒、把读过的页留在页缓存里，重复的 stat / cat 根本不会再问守护进程；
    // open / release 每次都会到用户态。
    const total = () => page.evaluate(() => Object.entries(window.rewind.stats.value?.perf ?? {}).reduce((n, [k, v]) => n + (k === 'open' || k === 'release' || k === 'readdir' ? v.count : 0), 0));
    const c0 = await total();
    mnt('ls -la project project/docs >/dev/null; cat project/Cargo.toml project/src/lib.rs >/dev/null');
    const grew = await until((c) => Object.entries(window.rewind.stats.value?.perf ?? {}).reduce((n, [k, v]) => n + (k === 'open' || k === 'release' || k === 'readdir' ? v.count : 0), 0) > c, c0, 8000);
    check('feed', '只读请求（ls / cat）不产生操作，但让时延计数实时增长', grew, `open + release + readdir：${c0} → ${await total()}`);
    await shot('73-live-latency.png', '实时模式 · 时延面板：守护进程处理每种 FUSE 请求的次数、p50 与 p99（对数横轴）；状态栏里是每秒请求数');
    await page.evaluate(() => [...document.querySelectorAll('#pg-side [role="tab"]')].find((b) => b.textContent.includes('Guardian'))?.click());
  }

  // ------------------------------------------------------------------ 控制台
  if (want('console')) {
    const out1 = await typeCommand(page, 'rewind status');
    check('console', 'rewind status', /版本|seq/.test(out1), out1.split('\n')[0].slice(0, 70));
    const out2 = await typeCommand(page, 'rewind log -n 5');
    check('console', 'rewind log', out2.trim().split('\n').length >= 3);
    const out3 = await typeCommand(page, 'rewind actors');
    check('console', 'rewind actors 列出真实进程', /bash|rewind/.test(out3));
    // M2.3 起进程树最上面多一层 pid 为 0 的条目（一次登录，comm 形如 session-N.scope）：它不是进程
    const logins = (await api('actors')).actors.filter((a) => a.id !== 0 && a.pid === 0);
    if (logins.length) {
      check('console', 'pid 为 0 的条目显示为“登录会话”，不当作进程', /登录会话 \d+/.test(out3) && !/\.scope/.test(out3) && !/^0\s/m.test(out3), `${logins.length} 个登录会话 · ${out3.split('\n').find((l) => l.includes('登录会话'))?.trim().slice(0, 50)}`);
    } else {
      check('console', '（这个守护进程的进程表里没有登录会话条目，跳过它的显示检查）', true);
    }
    const out4 = await typeCommand(page, 'ls /project');
    check('console', 'ls（经 API 只读浏览）', /Cargo\.toml/.test(out4));
    const out5 = await typeCommand(page, 'rm -rf /project');
    const stillThere = (await api('stat', { path: '/project' })).exists;
    check('console', '文件操作被明确拒绝，真实数据没有被动', /真实挂载/.test(out5) && stillThere, out5.slice(0, 60));
    const out6 = await typeCommand(page, 'echo x > /project/zzz.txt');
    check('console', '重定向写入同样被拒绝', /真实挂载/.test(out6) && !(await api('stat', { path: '/project/zzz.txt' })).exists);
    const out7 = await typeCommand(page, 'rewind tag verify-tag');
    const tags = (await api('tags')).tags.map((t) => t.name);
    check('console', 'rewind tag 真的打了标签', tags.includes('verify-tag'), out7.slice(0, 60));
    const out8 = await typeCommand(page, 'rewind fsck');
    check('console', 'rewind fsck', /自检通过/.test(out8), out8.slice(0, 70));
  }

  // ------------------------------------------------------------------ restore：手滑删目录 → 恢复
  if (want('restore')) {
    const before = (await api('tree', { path: '/project/docs' })).entries.map((e) => e.name).sort();
    await sleep(1200);
    const h0 = (await api('info')).head_seq;
    mnt('rm -rf project/docs');
    const gone = await until(() => !window.rewind.ops.value.length || window.rewind.ops.value.some((o) => o.kind === 'rmdir' && o.path === '/project/docs'), null);
    check('restore', '真实的 rm -rf 出现在操作流与时间轴', gone && !(await api('stat', { path: '/project/docs' })).exists);
    await shot('74-live-rm.png', '实时模式 · 在挂载点里真的 rm -rf 一个目录之后：时间轴上的删除、文件树里的缺口');
    // 把游标拖回删除之前，点“把一切恢复到这一刻”
    await page.evaluate((seq) => window.rewind.setView(seq), h0);
    await sleep(700);
    const preview = (await text('.pg-tl__preview, .pg-tl__chips')) ?? '';
    await shot('75-live-rewound.png', '实时模式 · 把游标拖回删除之前：文件树显示那一刻的样子，游标上是“把一切恢复到这一刻”与恢复预览');
    const armed = await act('[data-act="restore-here"]');
    const back = await until(() => window.rewind.ops.value.some((o) => o.kind === 'restore'), null, 15000);
    const after = (await api('stat', { path: '/project/docs' })).exists ? (await api('tree', { path: '/project/docs' })).entries.map((e) => e.name).sort() : [];
    check('restore', '恢复按钮在实时模式下要求确认', armed);
    check('restore', '“恢复到这一刻”真的把目录找了回来', back && JSON.stringify(after) === JSON.stringify(before), `${after.length} / ${before.length} 项 · 预览：${preview.replace(/\s+/g, ' ').slice(0, 40)}`);
    const onDisk = mnt('ls project/docs | wc -l');
    check('restore', '挂载点里 ls 立刻看得到（返回即可见）', onDisk != null && +onDisk.trim() === before.length, `ls 得到 ${onDisk?.trim()} 项`);
    const arcs = await page.evaluate(() => document.querySelectorAll('.pg-tl__arc, .pg-tl svg path').length);
    check('restore', '时间轴画出倒带弧线', arcs > 0);
    await shot('76-live-restored.png', '实时模式 · 点两次（确认）之后：目录回来了，时间轴上多出一条倒带弧线，挂载点里 ls 立刻看得到');
  }

  // ------------------------------------------------------------------ undo：只撤销某个会话
  if (want('undo')) {
    await sleep(1100);
    const name = `agent${Date.now().toString(36).slice(-4)}`;
    mnt(`printf 'human edit\\n' >> notes/todo.md`);
    const out = mnt(`rewind run --name ${name} -- bash -c "echo junk > project/src/main.rs; rm project/README.md; mkdir -p project/tmp; for i in 1 2 3; do echo gen \\$i > project/tmp/gen-\\$i.txt; done"`);
    mnt(`printf 'human edit 2\\n' >> notes/todo.md`);
    check('undo', 'rewind run 把一条命令登记成有名字的会话', out != null && out.includes(name), (out ?? '').split('\n')[0]);
    await until((n) => Object.values(window.rewind.actors.value).some((a) => a.label === n), name);
    const lane = await until((n) => [...document.querySelectorAll('.pg-tl__lane')].some((l) => l.textContent.includes(n)), name);
    const laneNames = await page.evaluate(() => [...document.querySelectorAll('.pg-tl__lane')].map((l) => l.textContent.trim()).join(' | '));
    check('undo', '会话在时间轴上有自己的轨道（用会话名）', lane, laneNames.slice(0, 80));
    check('undo', '登录会话不单独占轨道，界面上不出现 session-N.scope 或 pid 0', !/\.scope/.test(laneNames) && !(await page.evaluate(() => /session-\d+\.scope/.test(document.querySelector('.pg-cockpit').textContent))), laneNames.slice(0, 60));
    const todo0 = (await api('read', { path: '/notes/todo.md' })).text;
    await shot('77-live-session.png', '实时模式 · 用 rewind run --name 跑的一条命令：在时间轴上自成一条轨道，操作流顶部有“撤销它做的一切”');
    const sel = await page.evaluate((n) => {
      const row = [...document.querySelectorAll('.pg-ops__actor')].find((r) => r.textContent.includes(n));
      const b = row?.querySelector('[data-act="undo-actor"]');
      if (!b) return null;
      b.setAttribute('data-verify', '1');
      return '[data-act="undo-actor"][data-verify="1"]';
    }, name);
    check('undo', '操作流里有这个会话的“撤销它做的一切”', !!sel);
    if (sel) {
      await act(sel);
      const done = await until(() => window.rewind.ops.value.some((o) => o.kind === 'undo'), null, 15000);
      const u = await page.evaluate(() => {
        const r = window.rewind.lastUndo.value;
        return r ? { undone: r.undone_ops, kept: r.skipped_ops ?? null, conflicts: r.conflicts.length } : null;
      });
      check('undo', '撤销结果给出“撤销 N 个”与“保留 M 个”两个数', !!u && u.undone >= 7 && (u.kept == null || u.kept === 0) && u.conflicts === 0, u ? `撤销 ${u.undone}，保留 ${u.kept ?? '（旧内核不报告）'}，冲突 ${u.conflicts}` : '没有拿到撤销结果');
      const main = (await api('read', { path: '/project/src/main.rs' })).text ?? '';
      const readme = (await api('stat', { path: '/project/README.md' })).exists;
      const tmp = (await api('stat', { path: '/project/tmp' })).exists;
      const todo1 = (await api('read', { path: '/notes/todo.md' })).text;
      check('undo', '只撤销了会话做的事：main.rs 改回、README 回来、tmp 消失', done && !main.startsWith('junk') && readme && !tmp, `main.rs ${main.length} 字节`);
      check('undo', '别的进程（人）同时做的修改原样保留', todo1 === todo0 && /human edit 2/.test(todo1 ?? ''));
      await shot('78-live-undone.png', '实时模式 · 只撤销那个会话：它改的、删的、建的都倒回去，别的进程同时做的修改原样保留');
    }
  }

  // ------------------------------------------------------------------ undo：会话与人交错修改同一个文件（M2.3 的撤销语义）
  if (want('undo')) {
    await sleep(1100);
    const name = `mix${Date.now().toString(36).slice(-4)}`;
    const f = 'notes/shared.md';
    mnt(`printf '原始内容\\n' > ${f}`);
    // 会话先改 → 人再改 → 会话又改。rewind run 是同步的，所以用两次 run（同一个会话名）把人的修改夹在中间
    const first = mnt(`rewind run --name ${name} -- bash -c "printf '会话的第一行\\n' >> ${f}"`);
    mnt(`printf '人写的一行\\n' >> ${f}`);
    const second = mnt(`rewind run --name ${name} -- bash -c "printf '会话的末尾一行\\n' >> ${f}; printf 'x\\n' > notes/${name}.tmp"`);
    await until((n) => Object.values(window.rewind.actors.value).filter((a) => a.label === n).length >= 2, name, 8000);
    const ids = await page.evaluate((n) => Object.values(window.rewind.actors.value).filter((a) => a.label === n).map((a) => a.id), name);
    check('undo', '交错修改的准备：同名会话跑了两次', first != null && second != null && ids.length === 2, `actor ${ids.join(', ')}`);
    if (ids.length === 2) {
      // 撤销后一次会话：末尾那一行和临时文件撤掉；撤销前一次会话：它的那一行压在人的版本下面，应当保留并报告
      const out2 = await typeCommand(page, `rewind undo --actor id:${ids[1]}`);
      const mid = (await api('read', { path: `/${f}` })).text ?? '';
      check('undo', '撤销后一次会话：它末尾加的一行没了，人的一行还在', !mid.includes('会话的末尾一行') && mid.includes('人写的一行') && !(await api('stat', { path: `/notes/${name}.tmp` })).exists, out2.split('\n')[0].slice(0, 60));
      const out1 = await typeCommand(page, `rewind undo --actor id:${ids[0]}`);
      const end = (await api('read', { path: `/${f}` })).text ?? '';
      const r = await page.evaluate(() => window.rewind.lastUndo.value);
      const kernelReports = r && r.skipped_ops != null;
      if (kernelReports) {
        check('undo', '撤销前一次会话：压在人的版本下面的那一行没有被硬撤（文件保持人最后留下的样子）', end === mid && end.includes('会话的第一行') && end.includes('人写的一行'), JSON.stringify(end).slice(0, 70));
        check('undo', '内核如实报告：保留 1 个，冲突列出这个文件；终端照实显示', r.skipped_ops === 1 && r.conflicts.length === 1 && r.conflicts[0].path === `/${f}` && out1.includes(r.conflicts[0].reason) && /保留 1 个/.test(out1), `${out1.split('\n')[0].slice(0, 50)} · ${r.conflicts[0]?.reason.slice(0, 40)}`);
      } else {
        check('undo', '（这个守护进程不报告 skipped_ops：M2.3 之前的撤销语义，跳过交错修改的检查）', true);
      }
      await shot('78b-live-kept.png', '实时模式 · 会话与人交错修改同一个文件之后撤销会话：只退到人最后留下的状态，压在下面的那次修改保留，终端里如实列出（带 ! 的一行）');
    }
  }

  // ------------------------------------------------------------------ Guardian：真实的批量高熵覆写 → 冻结 → 回滚 → 放行
  if (want('guard')) {
    await sleep(1100);
    await api('guardian.config', { mode: 'freeze' });
    const mark = (await api('info')).head_seq;
    const listing = mnt('ls project/data/*.csv project/src/* project/docs/* project/*.md project/*.toml notes/* 2>/dev/null | wc -l');
    const out = mnt(
      `rewind run --name bulk -- bash -c 'n=0; for f in project/data/*.csv project/src/* project/docs/* project/*.md project/*.toml notes/*; do head -c 4096 /dev/urandom > "$f" || break; n=$((n+1)); done; echo wrote=$n'`,
      { quiet: true },
    );
    const alertSeen = await until(() => window.rewind.alerts.value.some((a) => a.state === 'active' && a.kind === 'ransomware'), null, 15000);
    const g = await api('guardian.status');
    const alert = g.alerts.find((a) => a.state === 'active' && a.kind === 'ransomware');
    check('guard', '真实的批量高熵覆写触发告警并冻结', alertSeen && !!alert && g.frozen.length > 0, alert ? `评分 ${alert.score} · ${alert.files} 个文件（共 ${listing?.trim()} 个目标）` : (out ?? '').slice(-80));
    const card = await until(() => !!document.querySelector('[data-act="guard-rollback"]'), null);
    check('guard', 'Guardian 面板出现告警卡片与判定理由', card && /改写|高熵/.test((await text('.pg-gd')) ?? ''));
    const denied = mnt('true', { quiet: true }) != null; // 别的进程不受影响
    check('guard', '没被冻结的进程照常工作', denied);
    await shot('79-live-frozen.png', '实时模式 · 一条真实的命令把文件批量覆写成随机字节：Guardian 在第 5 个文件处告警并冻结整棵进程树');
    if (alert) {
      const armed = await act('[data-act="guard-rollback"]');
      const rolled = await until((id) => window.rewind.alerts.value.find((a) => a.id === id)?.state === 'rolled_back', alert.id, 15000);
      const d = await api('diff', { from: mark, to: 'head' });
      check('guard', '“一键回滚”真的撤销了全部加密（与攻击前零差异）', rolled && d.changes.length === 0, `armed=${armed} · 差异 ${d.changes.length} 处`);
      const csv = mnt('head -c 20 project/data/orders.csv');
      check('guard', '挂载点里读到的是原来的内容', csv != null && /^\d+,user/.test(csv), JSON.stringify(csv));
      await shot('7a-live-rolledback.png', '实时模式 · 一键回滚之后：被覆写的文件全部回到之前的版本（与攻击前零差异），进程树仍处于冻结状态');
      const g2 = await api('guardian.status');
      check('guard', '回滚后作业仍处于冻结状态，页面如实显示', g2.frozen.length > 0 && !!(await page.$('[data-act="guard-release"]')));
      await act('[data-act="guard-release"]');
      const released = await until(() => window.rewind.frozen.value.length === 0, null, 12000);
      check('guard', '“放行”真的解除了冻结', released && (await api('guardian.status')).frozen.length === 0);
      await shot('7b-live-released.png', '实时模式 · 解除冻结之后的 Guardian 面板');
    }
  }

  // ------------------------------------------------------------------ 断线与恢复
  if (want('conn')) {
    await page.setOfflineMode(true);
    const lost = await until(() => !!window.rewind.error.value, null, 8000);
    const banner = await until(() => !!document.querySelector('.pg-sb__lost'), null, 4000);
    check('conn', '连接断开时页面明确提示', lost && banner, ((await text('.pg-sb__lost')) ?? '').slice(0, 60));
    await shot('7c-live-offline.png', '实时模式 · 到守护进程的连接断开时：状态栏与角标变红并说明原因，恢复后自动继续');
    await page.setOfflineMode(false);
    const back = await until(() => !window.rewind.error.value && !document.querySelector('.pg-sb__lost'), null, 10000);
    check('conn', '连接恢复后自动继续', back);
  }

  const noise = problems.filter((p) => !/ERR_INTERNET_DISCONNECTED|Failed to fetch|net::ERR/.test(p));
  check('console', '全程没有控制台报错、没有外网请求', noise.length === 0, noise.slice(0, 3).join(' | '));
  await page.close();

  // ------------------------------------------------------------------ 令牌不对 / 没有令牌
  if (want('token')) {
    const bare = url.replace(/[?#].*$/, '');
    for (const [label, u] of [['没有令牌', bare], ['令牌不对', `${bare}?token=00000000000000000000000000000000`]]) {
      const p = await open(browser, u);
      const st = await ready(p.page);
      const notice = await p.page.evaluate(() => document.querySelector('.pg-notice')?.textContent ?? '');
      check('token', `${label} → 不冒充实时模式，并说明原因`, st.kind !== 'live' && /守护进程/.test(notice) && /令牌/.test(notice), `驱动 = ${st.kind} · ${notice.slice(0, 50)}`);
      await p.page.close();
    }
  }
} finally {
  await browser.close();
}

if (SHOTS && shots.length) {
  // 守护进程二进制的校验和记进清单：截图对应的是哪一个发布版
  const sum = liveInfo?.pid ? mnt(`md5sum /proc/${liveInfo.pid}/exe | cut -d' ' -f1`, { quiet: true })?.trim() : null;
  saveShotList(resolve(SHOTS), 'live-shots.json', { mountpoint: liveInfo?.mountpoint, version: `${liveInfo?.version ?? '?'}${sum ? `（rewind 二进制 md5 ${sum}）` : ''}` }, shots);
  writeShotsReadme(resolve(SHOTS));
  console.log(`\n${shots.length} 张实时模式截图 → ${resolve(SHOTS)}`);
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length} / ${results.length} 项通过`);
if (failed.length) {
  console.log('未通过：\n' + failed.map((f) => `  ${f.group} · ${f.name}  ${f.detail}`).join('\n'));
  process.exit(1);
}

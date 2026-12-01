// 在真实浏览器里演一个场景，并在每一拍结束时截图 —— 场景的冒烟测试，也用来产出素材。
// 用法：node scripts/play.mjs <url|file> <slip|agent|ransom> <outDir> [--speed 3] [--width 1920] [--height 1080]
// 退出码：场景没演完，或页面有 console.error / 未捕获异常时为 2。
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import puppeteer from 'puppeteer-core';

const [target, scenario, outDir, ...rest] = process.argv.slice(2);
if (!target || !scenario || !outDir) {
  console.error('usage: node scripts/play.mjs <url|file> <scenario> <outDir> [--speed N] [--width W] [--height H]');
  process.exit(1);
}
const opt = { speed: 3, width: 1920, height: 1080 };
for (let i = 0; i < rest.length; i++) {
  if (rest[i] === '--speed') opt.speed = +rest[++i];
  else if (rest[i] === '--width') opt.width = +rest[++i];
  else if (rest[i] === '--height') opt.height = +rest[++i];
}
const url = /^(https?|file):/.test(target) ? target : pathToFileURL(resolve(target)).href;
mkdirSync(resolve(outDir), { recursive: true });

const browser = await puppeteer.launch({
  executablePath: process.env.CHROME_PATH ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  headless: true,
  args: ['--no-sandbox', '--allow-file-access-from-files', '--force-color-profile=srgb', '--hide-scrollbars'],
});
const page = await browser.newPage();
await page.setViewport({ width: opt.width, height: opt.height });
const problems = [];
page.on('console', (m) => m.type() === 'error' && problems.push(`console.error: ${m.text()}`));
page.on('pageerror', (e) => problems.push(`uncaught: ${e.message}`));
page.on('response', (r) => r.status() >= 400 && problems.push(`HTTP ${r.status()}: ${r.url().slice(0, 140)}`));

await page.goto(url, { waitUntil: 'load' });
await page.evaluate(() => document.fonts.ready);
await page.waitForFunction(() => window.rewindDemo, { timeout: 20000 });
await page.evaluate(() => {
  const el = document.querySelector('.pg-cockpit');
  window.scrollTo(0, el.getBoundingClientRect().top + scrollY - 66);
});
await page.evaluate(
  (id, speed) => {
    window.rewindDemo.player.speed.value = speed;
    void window.rewindDemo.start(id);
  },
  scenario,
  opt.speed,
);

const shot = (name) => page.screenshot({ path: resolve(outDir, `${scenario}-${name}.png`) });
let last = -1;
const t0 = Date.now();
for (;;) {
  const st = await page.evaluate(() => window.rewindDemo.state());
  if (st.phase === 'failed') {
    problems.push(`scenario failed at beat ${st.index + 1}: ${st.error}`);
    await shot('failed');
    break;
  }
  // 一拍演完（进入停留 / 等待用户 / 结束）时截图
  if (st.index !== last && ['holding', 'waiting', 'done'].includes(st.phase)) {
    await new Promise((r) => setTimeout(r, 380));
    await shot(String(st.index + 1).padStart(2, '0'));
    console.log(`beat ${st.index + 1}: ${st.phase}`);
    last = st.index;
    // “等用户点按钮”的拍子：像用户一样真的去点
    if (st.phase === 'waiting') {
      const selector = await page.evaluate(() => {
        const p = window.rewindDemo.player;
        return p.scenario.value.beats[p.index.value].waitFor.selector;
      });
      await page.click(selector);
    }
  }
  if (st.phase === 'done') break;
  if (Date.now() - t0 > 240000) {
    problems.push('timeout');
    await shot('timeout');
    break;
  }
  await new Promise((r) => setTimeout(r, 60));
}

const summary = await page.evaluate(async () => {
  const s = window.rewind;
  const st = await s.call('stats', {});
  const g = await s.call('guardian.status', {});
  return {
    driver: s.kind,
    head: st.head_seq,
    files: st.files_live,
    alerts: g.alerts.map((a) => `${a.kind}:${a.state}:${a.files}`),
    frozen: g.frozen.length,
  };
});
console.log('final:', JSON.stringify(summary));
await browser.close();
if (problems.length) {
  console.log('PROBLEMS:\n  ' + [...new Set(problems)].join('\n  '));
  process.exit(2);
}
console.log('scenario ok, console clean');

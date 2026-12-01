// 用本机 Chrome 打开一个地址并截图，同时汇报控制台报错 —— 开发时的“眼睛”。
// 用法：
//   node scripts/snap.mjs <url|file> <out.png> [--width 1920] [--height 1080] [--full]
//        [--selector ".css"] [--wait 800] [--eval "js"]... [--click ".css"]... [--scale 1] [--reduced-motion]
// 步骤按出现顺序执行：--eval / --click / --wait 可以多次出现并交错。
// 退出码：页面有 console.error / 未捕获异常 / 请求失败时为 2（截图仍会保存）。
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import puppeteer from 'puppeteer-core';

const argv = process.argv.slice(2);
if (argv.length < 2) {
  console.error('usage: node scripts/snap.mjs <url|file> <out.png> [options]');
  process.exit(1);
}
const [target, out] = argv;
const opt = { width: 1920, height: 1080, full: false, selector: null, scale: 1, reduced: false };
const steps = [];
for (let i = 2; i < argv.length; i++) {
  const a = argv[i];
  const next = () => argv[++i];
  if (a === '--width') opt.width = +next();
  else if (a === '--height') opt.height = +next();
  else if (a === '--scale') opt.scale = +next();
  else if (a === '--full') opt.full = true;
  else if (a === '--reduced-motion') opt.reduced = true;
  else if (a === '--selector') opt.selector = next();
  else if (a === '--wait') steps.push(['wait', +next()]);
  else if (a === '--eval') steps.push(['eval', next()]);
  else if (a === '--click') steps.push(['click', next()]);
  else if (a === '--type') steps.push(['type', next()]);
  else if (a === '--key') steps.push(['key', next()]);
  else if (a === '--scroll') steps.push(['scroll', next()]);
  else throw new Error(`unknown option: ${a}`);
}

const url = /^(https?|file):/.test(target) ? target : pathToFileURL(resolve(target)).href;
const chrome = process.env.CHROME_PATH ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const browser = await puppeteer.launch({
  executablePath: chrome,
  headless: true,
  args: ['--no-sandbox', '--allow-file-access-from-files', '--force-color-profile=srgb', '--hide-scrollbars'],
});
const page = await browser.newPage();
await page.setViewport({ width: opt.width, height: opt.height, deviceScaleFactor: opt.scale });
if (opt.reduced) await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);

const problems = [];
page.on('console', (m) => {
  const t = m.type();
  if (t === 'error') problems.push(`console.error: ${m.text()}`);
  else if (t === 'warn' || t === 'warning') console.log(`[warn] ${m.text()}`);
  else if (process.env.SNAP_VERBOSE) console.log(`[${t}] ${m.text()}`);
});
page.on('pageerror', (e) => problems.push(`uncaught: ${e.message}`));
page.on('response', (r) => r.status() >= 400 && problems.push(`HTTP ${r.status()}: ${r.url().slice(0, 140)}`));
page.on('requestfailed', (r) => problems.push(`request failed: ${r.url().slice(0, 120)} (${r.failure()?.errorText})`));
// 离线承诺：除了页面自身（及开发服务器），不应有任何外网请求
page.on('request', (r) => {
  const u = r.url();
  if (/^https?:/.test(u) && !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(u)) problems.push(`external request: ${u.slice(0, 120)}`);
});

await page.goto(url, { waitUntil: 'load', timeout: 60000 });
await page.evaluate(() => document.fonts.ready);
await new Promise((r) => setTimeout(r, 400));
for (const [kind, arg] of steps) {
  if (kind === 'wait') await new Promise((r) => setTimeout(r, arg));
  else if (kind === 'eval') {
    const v = await page.evaluate(arg);
    if (v !== undefined) console.log(`[eval] ${typeof v === 'string' ? v : JSON.stringify(v)}`);
  } else if (kind === 'click') await page.click(arg);
  else if (kind === 'type') await page.keyboard.type(arg, { delay: 12 });
  else if (kind === 'key') await page.keyboard.press(arg);
  else if (kind === 'scroll') await page.evaluate((sel) => document.querySelector(sel)?.scrollIntoView({ block: 'start', behavior: 'instant' }), arg);
}

mkdirSync(dirname(resolve(out)), { recursive: true });
if (opt.selector) {
  const el = await page.$(opt.selector);
  if (!el) problems.push(`selector not found: ${opt.selector}`);
  else await el.screenshot({ path: resolve(out) });
} else {
  await page.screenshot({ path: resolve(out), fullPage: opt.full });
}
await browser.close();
console.log(`saved ${out}`);
if (problems.length) {
  console.log(`PROBLEMS (${problems.length}):\n  ` + [...new Set(problems)].join('\n  '));
  process.exit(2);
}
console.log('console clean');

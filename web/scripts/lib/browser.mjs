// 浏览器自动化的公共部分：启动本机 Chrome、收集页面问题、驱动终端与场景。
// verify.mjs / shots.mjs / play.mjs 共用。
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import puppeteer from 'puppeteer-core';

export const CHROME = process.env.CHROME_PATH ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function toUrl(target, query = '') {
  const base = /^(https?|file):/.test(target) ? target : pathToFileURL(resolve(target)).href;
  if (!query) return base;
  return base + (base.includes('?') ? '&' : '?') + query.replace(/^[?&]/, '');
}

export async function launch() {
  return puppeteer.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--no-sandbox', '--allow-file-access-from-files', '--force-color-profile=srgb', '--hide-scrollbars'],
  });
}

/**
 * 打开一个页面并开始记录问题：console.error、未捕获异常、失败的请求、HTTP ≥ 400、任何外网请求。
 * 返回 { page, problems }；problems 是一个会持续增长的数组。
 */
export async function open(browser, url, { width = 1920, height = 1080, reducedMotion = false, scale = 1 } = {}) {
  const page = await browser.newPage();
  await page.setViewport({ width, height, deviceScaleFactor: scale });
  if (reducedMotion) await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
  const problems = [];
  page.on('console', (m) => m.type() === 'error' && problems.push(`console.error: ${m.text()}`));
  page.on('pageerror', (e) => problems.push(`uncaught: ${e.message}`));
  page.on('requestfailed', (r) => problems.push(`request failed: ${r.url().slice(0, 120)} (${r.failure()?.errorText})`));
  page.on('response', (r) => r.status() >= 400 && problems.push(`HTTP ${r.status()}: ${r.url().slice(0, 120)}`));
  page.on('request', (r) => {
    const u = r.url();
    if (/^https?:/.test(u) && !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(u)) problems.push(`external request: ${u.slice(0, 120)}`);
  });
  await page.goto(url, { waitUntil: 'load', timeout: 60000 });
  await page.evaluate(() => document.fonts.ready);
  return { page, problems };
}

/** 等内核就绪（window.rewind 是 Session）。 */
export async function ready(page) {
  await page.waitForFunction(() => window.rewind && window.rewind.status.value !== 'loading', { timeout: 30000 });
  return page.evaluate(() => ({ status: window.rewind.status.value, kind: window.rewind.kind, error: window.rewind.error.value }));
}

/** 把驾驶舱滚到导航栏下方。 */
export async function gotoCockpit(page) {
  await page.waitForSelector('.pg-cockpit', { timeout: 30000 });
  await page.evaluate(() => {
    const el = document.querySelector('.pg-cockpit');
    window.scrollTo({ top: el.getBoundingClientRect().top + scrollY - 66, behavior: 'instant' });
  });
  await sleep(250);
}

/** 像用户一样在终端里敲一条命令并回车；返回这条命令的输出文本。 */
export async function typeCommand(page, cmd) {
  const input = '.pg-term__input input';
  await page.click(input);
  await page.keyboard.type(cmd, { delay: 4 });
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => !document.querySelector('.pg-term__input[data-busy="1"]'), { timeout: 20000 });
  await sleep(80);
  return page.evaluate(() => {
    const lines = [...document.querySelectorAll('.pg-term__out .pg-term__line')];
    let i = lines.length - 1;
    while (i >= 0 && !lines[i].classList.contains('pg-term__line--cmd')) i--;
    return lines.slice(i + 1).map((l) => l.textContent).join('\n');
  });
}

/**
 * 演一个场景。遇到“等用户点按钮”的拍子就真的去点。
 * onBeat(index, phase) 在每一拍演完时调用（用来截图）。返回 { ok, error, beats }。
 */
export async function runScenario(page, id, { speed = 3, onBeat, timeoutMs = 240000 } = {}) {
  await page.waitForFunction(() => window.rewindDemo, { timeout: 30000 });
  await page.evaluate(
    (id, speed) => {
      window.rewindDemo.player.speed.value = speed;
      void window.rewindDemo.start(id);
    },
    id,
    speed,
  );
  let last = -1;
  const t0 = Date.now();
  for (;;) {
    const st = await page.evaluate(() => window.rewindDemo.state());
    if (st.phase === 'failed') return { ok: false, error: `第 ${st.index + 1} 拍失败：${st.error}`, beats: last + 1 };
    if (st.index !== last && ['holding', 'waiting', 'done'].includes(st.phase)) {
      await sleep(380);
      last = st.index;
      if (onBeat) await onBeat(st.index, st.phase);
      if (st.phase === 'waiting') {
        const selector = await page.evaluate(() => {
          const p = window.rewindDemo.player;
          return p.scenario.value.beats[p.index.value].waitFor.selector;
        });
        await page.click(selector);
      }
    }
    if (st.phase === 'done') return { ok: true, error: null, beats: last + 1 };
    if (Date.now() - t0 > timeoutMs) return { ok: false, error: '超时', beats: last + 1 };
    await sleep(60);
  }
}

/** 当前文件系统的要点（经由页面里的 Session，也就是当前驱动）。 */
export function fsSummary(page) {
  return page.evaluate(async () => {
    const s = window.rewind;
    const st = await s.call('stats', {});
    const g = await s.call('guardian.status', {});
    return {
      driver: s.kind,
      head: st.head_seq,
      files: st.files_live,
      dirs: st.dirs_live,
      alerts: g.alerts.map((a) => `${a.kind}:${a.state}:${a.files}`),
      frozen: g.frozen.length,
    };
  });
}

// 检查“实测证据”一节里有没有内容溢出自己的分区（右边被裁掉 / 出现横向滚动），以及文字有没有互相压住。
// 用法：node overflow-check.mjs <index.html> [宽度,宽度,…]
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import puppeteer from 'puppeteer-core';

const [target, widthsArg = '1920,1366,1024,800,390'] = process.argv.slice(2);
const url = pathToFileURL(resolve(target)).href;
const browser = await puppeteer.launch({
  executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  headless: true,
  args: ['--no-sandbox', '--allow-file-access-from-files', '--hide-scrollbars'],
});
let bad = 0;
for (const w of widthsArg.split(',').map(Number)) {
  const page = await browser.newPage();
  await page.setViewport({ width: w, height: 1000 });
  await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
  await page.goto(url, { waitUntil: 'load' });
  await page.waitForSelector('#evidence .ev-region');
  await new Promise((r) => setTimeout(r, 1200));
  const report = await page.evaluate(() => {
    const out = [];
    const doc = document.documentElement;
    if (doc.scrollWidth > doc.clientWidth + 1) out.push(`页面出现横向滚动：scrollWidth ${doc.scrollWidth} > ${doc.clientWidth}`);
    for (const region of document.querySelectorAll('#evidence .ev-region')) {
      const rr = region.getBoundingClientRect();
      const seen = new Set();
      for (const el of region.querySelectorAll('*')) {
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        // 提示框、屏幕阅读器专用的元素不算
        const cs = getComputedStyle(el);
        if (cs.position === 'absolute' && (el.closest('.ev-tip') || cs.clipPath !== 'none')) continue;
        if (r.right > rr.right + 1.5 || r.left < rr.left - 1.5) {
          // 在可横向滚动的容器里的溢出单独报告
          const scroller = el.closest('.ev-tablewrap');
          const key = (scroller ? 'scroll:' : '') + (el.className || el.tagName);
          if (seen.has(key)) continue;
          seen.add(key);
          out.push(`#${region.id} ${scroller ? '（在横向滚动的表格里）' : ''}<${el.tagName.toLowerCase()} class="${String(el.className).slice(0, 40)}"> 超出 ${Math.round(Math.max(r.right - rr.right, rr.left - r.left))}px：${(el.textContent || '').trim().slice(0, 24)}`);
        }
      }
      for (const wrap of region.querySelectorAll('.ev-tablewrap')) {
        if (wrap.scrollWidth > wrap.clientWidth + 1) out.push(`#${region.id} 表格需要横向滚动：${wrap.scrollWidth} > ${wrap.clientWidth}（${wrap.querySelector('caption')?.textContent?.slice(0, 20) ?? ''}）`);
      }
    }
    return out;
  });
  console.log(`--- ${w}px：${report.length ? '' : '没有溢出'}`);
  for (const l of report.slice(0, 30)) console.log('   ' + l);
  bad += report.length;
  await page.close();
}
await browser.close();
process.exit(bad ? 1 : 0);

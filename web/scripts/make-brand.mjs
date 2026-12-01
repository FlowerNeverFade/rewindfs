// 生成 RewindFS 品牌资产 → rewindfs/assets/brand/
//   logo.svg / logo-mark.svg / logo-mono.svg / wordmark.svg（及浅色、中文版）/ favicon.svg / favicon.ico / png/*
// Logo 几何只有一个来源：web/src/brand/logo.ts。字标的文字全部转成轮廓，
// 这样 PPT / Word / 视频里不依赖任何字体也能原样显示。
// 用法：node scripts/make-brand.mjs [--no-png]
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Blob, Face, Font, Buffer as HbBuffer, Variation, shape } from 'harfbuzzjs';
import fontverter from 'fontverter';
import { BRAND, LOGO_BOX, markInner } from '../src/brand/logo.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = resolve(root, '../assets/brand');
const pngDir = join(outDir, 'png');
mkdirSync(pngDir, { recursive: true });

// ---------------------------------------------------------------- 文字 → 轮廓
async function loadFont(path, variations = {}) {
  let bytes = readFileSync(path);
  if (!path.endsWith('.ttf') && !path.endsWith('.otf')) bytes = await fontverter.convert(bytes, 'sfnt');
  const face = new Face(new Blob(new Uint8Array(bytes)), 0);
  const font = new Font(face);
  const vars = Object.entries(variations).map(([tag, v]) => new Variation(tag, v));
  if (vars.length) font.setVariations(vars);
  return { font, upem: face.upem ?? face.getUnitsPerEM?.() ?? 1000 };
}

/** 把一段文字排成轮廓，返回 {d, width}（d 已换算到 SVG 坐标，基线在 y=0，起点 x=0）。 */
function outline({ font, upem }, text, size, tracking = 0) {
  const buf = new HbBuffer();
  buf.addText(text);
  buf.guessSegmentProperties();
  shape(font, buf);
  const glyphs = buf.getGlyphInfosAndPositions();
  const s = size / upem;
  let x = 0;
  let d = '';
  const fmt = (n) => (Math.round(n * 100) / 100).toString();
  glyphs.forEach((g, i) => {
    const raw = font.glyphToPath(g.codepoint);
    const ox = x + (g.xOffset ?? 0) * s;
    const oy = -(g.yOffset ?? 0) * s;
    const tokens = raw.match(/[MLQCZ]|-?\d+(?:\.\d+)?(?:e-?\d+)?/gi) ?? [];
    let isX = true;
    for (const t of tokens) {
      if (/^[a-z]$/i.test(t)) {
        d += t.toUpperCase();
        isX = true;
      } else {
        const v = parseFloat(t);
        d += (isX ? fmt(ox + v * s) : fmt(oy - v * s)) + (isX ? ' ' : ' ');
        isX = !isX;
      }
    }
    x += g.xAdvance * s + (i < glyphs.length - 1 ? tracking : 0);
  });
  return { d: d.trim(), width: x };
}

const inter = (w) => join(root, `node_modules/@fontsource/inter/files/inter-latin-${w}-normal.woff`);
const fRegular = await loadFont(inter(500));
const fBold = await loadFont(inter(800));
const notoPath = ['C:/Windows/Fonts/NotoSansSC-VF.ttf', process.env.NOTO_SC_PATH].find((p) => p && existsSync(p));
const fCn = notoPath ? await loadFont(notoPath, { wght: 500 }) : null;

// ---------------------------------------------------------------- SVG 拼装
const svgOpen = (w, h, title) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-label="${title}"><title>${title}</title>`;

function markOnly(paint, opts = {}) {
  return svgOpen(LOGO_BOX, LOGO_BOX, 'RewindFS') + markInner({ paint, ...opts }) + '</svg>';
}

/** 徽标：深色圆角底 + 渐变图形（应用图标 / 头像 / favicon 用） */
function badge({ arcWidth, scale = 0.74, triScale = 1, border = true } = {}) {
  const off = (LOGO_BOX * (1 - scale)) / 2;
  return (
    svgOpen(LOGO_BOX, LOGO_BOX, 'RewindFS') +
    (border
      ? `<rect x="1" y="1" width="62" height="62" rx="14" fill="${BRAND.bg0}" stroke="${BRAND.line}" stroke-width="1"/>`
      : `<rect width="64" height="64" rx="14" fill="${BRAND.bg0}"/>`) +
    `<g transform="translate(${off} ${off - 0.6}) scale(${scale})">${markInner({ paint: 'gradient', arcWidth, triScale })}</g>` +
    '</svg>'
  );
}

/** 横排字标：图形 + “Rewind”（正文字重）+ “FS”（主色加粗） */
function wordmark({ theme, cn = false }) {
  const dark = theme === 'dark';
  const textColor = dark ? BRAND.text0 : BRAND.lightText;
  const fsColor = dark ? BRAND.primary : BRAND.lightPrimary;
  const size = cn ? 34 : 38;
  const tracking = -size * 0.012;
  const a = outline(fRegular, 'Rewind', size, tracking);
  const b = outline(fBold, 'FS', size, tracking);
  const gap = 14;
  const textX = LOGO_BOX + gap;
  const capH = size * 0.727;
  const wordW = a.width + tracking + b.width;
  let baseline = 33 + capH / 2;
  let extra = '';
  if (cn && fCn) {
    // 中文名字距拉开到与英文字标等宽，叠在下方
    const cnSize = 13.6;
    const chars = '溯时文件系统';
    const natural = outline(fCn, chars, cnSize, 0).width;
    const track = (wordW - natural) / (chars.length - 1);
    const c = outline(fCn, chars, cnSize, track);
    baseline = 31.5;
    const cnBase = baseline + 21.5;
    extra = `<path transform="translate(${textX} ${cnBase})" fill="${dark ? '#A9B4D0' : '#4B5563'}" d="${c.d}"/>`;
  }
  const W = Math.ceil(textX + wordW + 6);
  return (
    svgOpen(W, LOGO_BOX, cn ? 'RewindFS 溯时文件系统' : 'RewindFS') +
    markInner({ paint: dark ? 'gradient' : BRAND.lightPrimary, gradientId: 'rw-g' }) +
    `<path transform="translate(${textX} ${baseline})" fill="${textColor}" d="${a.d}"/>` +
    `<path transform="translate(${(textX + a.width + tracking).toFixed(2)} ${baseline})" fill="${fsColor}" d="${b.d}"/>` +
    extra +
    '</svg>'
  );
}

const files = {
  'logo.svg': badge(),
  'logo-mark.svg': markOnly('gradient'),
  'logo-mark-light.svg': markOnly(BRAND.lightPrimary),
  'logo-mono.svg': markOnly('#111827'),
  'logo-mono-white.svg': markOnly('#FFFFFF'),
  'wordmark.svg': wordmark({ theme: 'dark' }),
  'wordmark-light.svg': wordmark({ theme: 'light' }),
  'lockup-cn.svg': wordmark({ theme: 'dark', cn: true }),
  'lockup-cn-light.svg': wordmark({ theme: 'light', cn: true }),
  // 小尺寸专用：弧线更粗、图形更满，16px 下仍可辨认
  'favicon.svg': badge({ arcWidth: 7, scale: 0.86, triScale: 1.1, border: false }),
};
for (const [name, svg] of Object.entries(files)) writeFileSync(join(outDir, name), svg + '\n');
console.log(`[brand] 写出 ${Object.keys(files).length} 个 SVG → ${outDir}`);

// 网页自己内联用的 favicon（data URI）
mkdirSync(join(root, 'src/assets'), { recursive: true });
writeFileSync(join(root, 'src/assets/favicon.svg'), files['favicon.svg'] + '\n');

if (process.argv.includes('--no-png')) process.exit(0);

// ---------------------------------------------------------------- PNG / ICO
const { default: puppeteer } = await import('puppeteer-core');
const chrome = process.env.CHROME_PATH ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const browser = await puppeteer.launch({ executablePath: chrome, headless: true, args: ['--no-sandbox'] });
const page = await browser.newPage();

async function render(svg, width, height, bg = null) {
  await page.setViewport({ width, height, deviceScaleFactor: 1 });
  const sized = svg.replace(/width="[\d.]+" height="[\d.]+"/, `width="${width}" height="${height}"`);
  await page.setContent(
    `<!doctype html><html><body style="margin:0;background:${bg ?? 'transparent'}">${sized}</body></html>`,
  );
  return await page.screenshot({ omitBackground: !bg, clip: { x: 0, y: 0, width, height } });
}
const dims = (svg) => {
  const m = svg.match(/viewBox="0 0 ([\d.]+) ([\d.]+)"/);
  return [parseFloat(m[1]), parseFloat(m[2])];
};

const pngJobs = [
  ['logo.svg', 512],
  ['logo.svg', 192],
  ['logo-mark.svg', 512],
  ['logo-mark-light.svg', 512],
  ['logo-mono.svg', 512],
  ['logo-mono-white.svg', 512],
  ['wordmark.svg', 1200],
  ['wordmark-light.svg', 1200],
  ['lockup-cn.svg', 1200],
  ['lockup-cn-light.svg', 1200],
];
for (const [name, width] of pngJobs) {
  const [w, h] = dims(files[name]);
  const height = Math.round((width * h) / w);
  const png = await render(files[name], width, height);
  writeFileSync(join(pngDir, name.replace('.svg', `-${width}.png`)), png);
}

// favicon.ico：16 / 32 / 48 三个尺寸，条目直接存 PNG
const icoSizes = [16, 32, 48];
const icoPngs = [];
for (const s of icoSizes) icoPngs.push(await render(files['favicon.svg'], s, s));
const header = Buffer.alloc(6 + 16 * icoSizes.length);
header.writeUInt16LE(0, 0);
header.writeUInt16LE(1, 2);
header.writeUInt16LE(icoSizes.length, 4);
let offset = header.length;
icoSizes.forEach((s, i) => {
  const e = 6 + i * 16;
  header.writeUInt8(s, e);
  header.writeUInt8(s, e + 1);
  header.writeUInt8(0, e + 2);
  header.writeUInt8(0, e + 3);
  header.writeUInt16LE(1, e + 4);
  header.writeUInt16LE(32, e + 6);
  header.writeUInt32LE(icoPngs[i].length, e + 8);
  header.writeUInt32LE(offset, e + 12);
  offset += icoPngs[i].length;
});
writeFileSync(join(outDir, 'favicon.ico'), Buffer.concat([header, ...icoPngs]));
writeFileSync(join(pngDir, 'favicon-32.png'), icoPngs[1]);

// 自查用的拼版：所有资产在深 / 浅底上各放一遍
const sheet = (bg, names) =>
  `<div style="background:${bg};padding:36px 40px;display:flex;gap:44px;align-items:center;flex-wrap:wrap">` +
  names.map((n) => `<div style="height:${n.startsWith('fav') ? 16 : 64}px">${files[n].replace(/width="[\d.]+" height="[\d.]+"/, 'height="100%"')}</div>`).join('') +
  '</div>';
await page.setViewport({ width: 1500, height: 520, deviceScaleFactor: 2 });
await page.setContent(
  '<!doctype html><html><body style="margin:0">' +
    sheet(BRAND.bg0, ['logo.svg', 'logo-mark.svg', 'logo-mono-white.svg', 'wordmark.svg', 'lockup-cn.svg', 'favicon.svg']) +
    sheet('#FFFFFF', ['logo.svg', 'logo-mark-light.svg', 'logo-mono.svg', 'wordmark-light.svg', 'lockup-cn-light.svg', 'favicon.svg']) +
    `<div style="background:${BRAND.bg1};padding:24px 40px;display:flex;gap:28px;align-items:center">` +
    [16, 20, 24, 32, 48].map((s) => `<div style="width:${s}px;height:${s}px">${files['favicon.svg'].replace(/width="[\d.]+" height="[\d.]+"/, 'width="100%" height="100%"')}</div>`).join('') +
    [16, 20, 24, 32, 48].map((s) => `<div style="width:${s}px;height:${s}px">${files['logo-mark.svg'].replace(/width="[\d.]+" height="[\d.]+"/, 'width="100%" height="100%"')}</div>`).join('') +
    '</div></body></html>',
);
const sheetPath = resolve(root, '.preview/brand-sheet.png'); // 自查用的拼版，不入库
mkdirSync(dirname(sheetPath), { recursive: true });
writeFileSync(sheetPath, await page.screenshot({ fullPage: true }));
await browser.close();
console.log(`[brand] PNG / ICO 已生成；自查拼版：${sheetPath}`);

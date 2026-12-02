// 生成一个极小的符号字体（src/assets/fonts/rewind-symbols.woff2）。
//
// 为什么需要它：真实的 rewind 命令行会打印 ✔（成功）、○（旧版本），“真机回放”把这些终端输出原样显示在页面上。
// JetBrains Mono 没有这几个字形（它有 ✓ ✗ ●，没有 ✔ ✘ ○），中文字体里要么没有、要么是全角的，
// 于是它们会落到访问者机器上的系统字体：有的显示成彩色表情，有的是别的符号，等宽对齐也会乱。
// 系统里带这些字形的字体（如 Segoe UI Symbol）不能再分发，所以这里自己画：折线加上线宽，或一个圆环；
// 进宽与 JetBrains Mono 相同（600 / 1000），放在等宽字体栈里不破坏对齐。
//
// 用法：node scripts/make-symbol-font.mjs      （npm run fonts / npm run build 会自动调用）
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import fontverter from 'fontverter';
import opentype from 'opentype.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'src/assets/fonts');
mkdirSync(outDir, { recursive: true });

// 与 JetBrains Mono 对齐的度量（单位：1/1000 em）
const UPM = 1000;
const ADVANCE = 600;
const ASCENDER = 1020;
const DESCENDER = -300;

/**
 * 把一条折线加粗成一个多边形（斜接拐角、平头端点）。
 * pts：[[x, y], …]（字体坐标，y 向上）；w：线宽。
 */
function stroke(pts, w) {
  const h = w / 2;
  const unit = ([x, y]) => {
    const l = Math.hypot(x, y);
    return [x / l, y / l];
  };
  const left = [];
  const right = [];
  for (let i = 0; i < pts.length; i++) {
    const prev = pts[i - 1];
    const cur = pts[i];
    const next = pts[i + 1];
    const d0 = prev ? unit([cur[0] - prev[0], cur[1] - prev[1]]) : null;
    const d1 = next ? unit([next[0] - cur[0], next[1] - cur[1]]) : null;
    // 端点：沿线段方向的法线；拐角：两条边法线的角平分线，长度按夹角放大（斜接）
    let nx;
    let ny;
    let scale = 1;
    if (d0 && d1) {
      const n0 = [-d0[1], d0[0]];
      const n1 = [-d1[1], d1[0]];
      const m = unit([n0[0] + n1[0], n0[1] + n1[1]]);
      scale = 1 / (m[0] * n0[0] + m[1] * n0[1]);
      [nx, ny] = m;
    } else {
      const d = d0 ?? d1;
      [nx, ny] = [-d[1], d[0]];
    }
    left.push([cur[0] + nx * h * scale, cur[1] + ny * h * scale]);
    right.push([cur[0] - nx * h * scale, cur[1] - ny * h * scale]);
  }
  return [...left, ...right.reverse()];
}

function pathOf(polys) {
  const p = new opentype.Path();
  for (const poly of polys) {
    poly.forEach(([x, y], i) => (i === 0 ? p.moveTo(Math.round(x), Math.round(y)) : p.lineTo(Math.round(x), Math.round(y))));
    p.close();
  }
  return p;
}

const glyph = (name, unicode, polys) => new opentype.Glyph({ name, unicode, advanceWidth: ADVANCE, path: pathOf(polys) });

/** 圆环：外圆与内圆方向相反（非零环绕规则下中间是空的）。用四段三次贝塞尔近似圆。 */
function ring(cx, cy, r, w) {
  const p = new opentype.Path();
  const K = 0.5522847498;
  const circle = (rad, cw) => {
    const k = rad * K;
    const s = cw ? 1 : -1;
    p.moveTo(cx + rad, cy);
    p.curveTo(cx + rad, cy - s * k, cx + k, cy - s * rad, cx, cy - s * rad);
    p.curveTo(cx - k, cy - s * rad, cx - rad, cy - s * k, cx - rad, cy);
    p.curveTo(cx - rad, cy + s * k, cx - k, cy + s * rad, cx, cy + s * rad);
    p.curveTo(cx + k, cy + s * rad, cx + rad, cy + s * k, cx + rad, cy);
    p.close();
  };
  circle(r, true);
  circle(r - w, false);
  return p;
}

// ✔ / ✓：左短右长的对勾，落在 x 高度附近（与小写字母等高，和旁边的英文一起读不突兀）
const CHECK = [[92, 300], [238, 120], [512, 560]];
// ✗ / ✘：两条交叉的斜线
const CROSS_A = [[120, 120], [480, 560]];
const CROSS_B = [[120, 560], [480, 120]];

// ○：与 JetBrains Mono 的 ●（U+25CF）同圆心、同外径，这样 `rewind versions` 里一列 ○ / ● 大小一致。
// 取不到那个字形时用一组接近的默认值。
let dot = { cx: 300, cy: 365, r: 218 };
try {
  const full = join(root, 'node_modules/jetbrains-mono/fonts/webfonts/JetBrainsMono-Regular.woff2');
  const sfnt = await fontverter.convert(readFileSync(full), 'truetype');
  const jb = opentype.parse(sfnt.buffer.slice(sfnt.byteOffset, sfnt.byteOffset + sfnt.byteLength));
  const b = jb.charToGlyph('\u25CF').getBoundingBox();
  if (b.x2 > b.x1) dot = { cx: (b.x1 + b.x2) / 2, cy: (b.y1 + b.y2) / 2, r: (b.x2 - b.x1) / 2 };
} catch {
  /* 没装完整版字体：用默认值 */
}

const glyphs = [
  new opentype.Glyph({ name: '.notdef', unicode: 0, advanceWidth: ADVANCE, path: new opentype.Path() }),
  new opentype.Glyph({ name: 'whitecircle', unicode: 0x25cb, advanceWidth: ADVANCE, path: ring(dot.cx, dot.cy, dot.r, 62) }),
  glyph('checkmark', 0x2713, [stroke(CHECK, 78)]),
  glyph('heavycheckmark', 0x2714, [stroke(CHECK, 104)]),
  glyph('ballotx', 0x2717, [stroke(CROSS_A, 78), stroke(CROSS_B, 78)]),
  glyph('heavyballotx', 0x2718, [stroke(CROSS_A, 104), stroke(CROSS_B, 104)]),
];

// opentype.js 会把“现在”写进字体的 head 表（created / modified），同样的字形每次生成的字节都不一样，
// 连带着整个 dist/index.html 每次构建都变。生成期间把时钟固定在一个常数上：同样的输入，同样的字节。
const FIXED_TIME = Date.UTC(2026, 11, 1);
const RealDate = globalThis.Date;
let otf;
try {
  globalThis.Date = class extends RealDate {
    constructor(...args) {
      super(...(args.length ? args : [FIXED_TIME]));
    }
    static now() {
      return FIXED_TIME;
    }
  };
  const font = new opentype.Font({
    familyName: 'RewindFS Symbols',
    styleName: 'Regular',
    unitsPerEm: UPM,
    ascender: ASCENDER,
    descender: DESCENDER,
    designer: 'RewindFS',
    description: 'Hand-drawn status marks used in RewindFS terminal recordings.',
    glyphs,
  });
  otf = Buffer.from(font.toArrayBuffer());
} finally {
  globalThis.Date = RealDate;
}
const woff2 = await fontverter.convert(otf, 'woff2');
writeFileSync(join(outDir, 'rewind-symbols.woff2'), woff2);
console.log(`[fonts] 符号字体：${glyphs.length - 1} 个字形（${glyphs.slice(1).map((g) => String.fromCodePoint(g.unicode)).join(' ')}）→ ${woff2.length} 字节`);

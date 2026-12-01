// 页面里会显示、但不在 src/ 里的文字（真机录制的终端输出、真实内核里的中文提示与示例文件内容），内联的字体有没有它们的字形？
// 没有的字符会落到访问者机器上的系统字体：有的机器显示成彩色表情，有的显示成别的符号，等宽对齐也会乱。
//
// 用法：node scripts/check-glyphs.mjs            检查 ../bench/results/demos/*.cast 与 public/rewind_core.wasm 里出现的全部字符
//       node scripts/check-glyphs.mjs "✔⚠→"      检查给定的字符
// 退出码：有字符不在任何内联字体里时为 1（并列出它们）。
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import fontverter from 'fontverter';
import opentype from 'opentype.js';
import { kernelText } from './lib/kernel-text.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const FONTS = {
  'JetBrains Mono': 'src/assets/fonts/jetbrains-mono-latin-var.woff2',
  'JetBrains Mono Symbols': 'src/assets/fonts/jetbrains-mono-symbols.woff2',
  'RewindFS Symbols': 'src/assets/fonts/rewind-symbols.woff2',
  'Noto Sans SC': 'src/assets/fonts/noto-sans-sc-subset.woff2',
  Inter: 'src/assets/fonts/inter-latin-var.woff2',
};

/** 一个字体文件实际包含哪些码位（woff2 先解成 sfnt 再读 cmap）。 */
async function coverage(path) {
  const sfnt = await fontverter.convert(readFileSync(resolve(here, '..', path)), 'truetype');
  const font = opentype.parse(sfnt.buffer.slice(sfnt.byteOffset, sfnt.byteOffset + sfnt.byteLength));
  const set = new Set();
  for (const cp of Object.keys(font.tables.cmap.glyphIndexMap)) set.add(Number(cp));
  return set;
}

/** 录制（asciicast v2）的输出事件里出现过的全部字符 → 出现在哪几段里 */
function castChars() {
  const dir = resolve(here, '../../bench/results/demos');
  const seen = new Map();
  let files = [];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith('.cast'));
  } catch {
    /* 目录不存在：没有录制 */
  }
  for (const f of files) {
    for (const line of readFileSync(resolve(dir, f), 'utf8').split('\n').slice(1)) {
      if (!line.trim()) continue;
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      if (ev[1] !== 'o') continue;
      for (const ch of String(ev[2])) {
        const cp = ch.codePointAt(0);
        if (cp < 0x20 || cp === 0x7f) continue;
        if (!seen.has(ch)) seen.set(ch, new Set());
        seen.get(ch).add(f.replace(/\.cast$/, ''));
      }
    }
  }
  return seen;
}

const KERNEL = '内核';
/** 录制里的字符，加上内核里的中文片段（见 lib/kernel-text.mjs） */
function allChars() {
  const seen = castChars();
  for (const run of kernelText(resolve(here, '../public/rewind_core.wasm'))) {
    for (const ch of run) {
      if (!seen.has(ch)) seen.set(ch, new Set());
      seen.get(ch).add(KERNEL);
    }
  }
  return seen;
}

const given = process.argv[2];
const chars = given ? new Map([...given].map((c) => [c, new Set(['命令行'])])) : allChars();
const cov = {};
for (const [name, path] of Object.entries(FONTS)) cov[name] = await coverage(path);
// 终端用的是等宽字体栈：JetBrains Mono 没有的字符由 Noto Sans SC 的子集接手（见 src/styles/tokens.css 的 --font-mono）
const missing = [];
const wide = [];
let nonAscii = 0;
// 终端把这些区段的字符当成占两格的宽字符（CJK 文字与全角标点）；其余的都应当是一格宽
const isWide = (cp) => (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe30 && cp <= 0xfe4f) || (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6);
const MONO = ['JetBrains Mono', 'JetBrains Mono Symbols', 'RewindFS Symbols'];
for (const [ch, where] of chars) {
  const cp = ch.codePointAt(0);
  if (cp > 0x7e) nonAscii++;
  const by = Object.keys(FONTS).filter((n) => n !== 'Inter' && cov[n].has(cp));
  if (!by.length) missing.push({ ch, cp, where: [...where] });
  // 一格宽的字符如果只有中文字体能提供（全角字形），会挤占后一个格子（只对终端里的字符有意义；内核的提示显示在面板里，不讲究格子）
  else if (!isWide(cp) && !by.some((n) => MONO.includes(n)) && !(where.size === 1 && where.has(KERNEL))) wide.push({ ch, cp, where: [...where] });
}
console.log(`检查了 ${chars.size} 个不同的字符（其中非 ASCII ${nonAscii} 个）；内联字体：${Object.entries(cov).map(([n, s]) => `${n} ${s.size} 个码位`).join('，')}`);
if (missing.length) {
  console.log('下面这些字符不在内联字体里，会落到系统字体：');
  for (const m of missing) console.log(`  ${m.ch}  U+${m.cp.toString(16).toUpperCase().padStart(4, '0')}  出现在：${m.where.join('、')}`);
  process.exit(1);
}
if (wide.length) {
  console.log('下面这些一格宽的字符只有中文字体能提供（全角字形，会挤占后一个格子）：');
  for (const m of wide) console.log(`  ${m.ch}  U+${m.cp.toString(16).toUpperCase().padStart(4, '0')}  出现在：${m.where.join('、')}`);
  process.exit(1);
}
console.log('全部字符都有内联字形，一格宽的字符都由等宽字体提供。');

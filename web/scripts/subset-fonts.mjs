// 生成内嵌字体：
//   · Noto Sans SC —— 从本机的可变字体里只抽出页面实际用到的汉字（否则 17 MB 没法内联）
//   · Inter / JetBrains Mono —— 直接取 fontsource 的 latin 子集
//   · JetBrains Mono 的等宽符号 —— fontsource 的 latin 子集不带箭头、≥、●、⚠、制表符这些终端里常见的符号，
//     从完整版（npm 包 jetbrains-mono，OFL-1.1）里只抽出用到的那些。没有它们，这些符号会由中文字体提供（全角，会挤占后一个格子）
// 用法：node scripts/subset-fonts.mjs [--if-available]
//   --if-available：找不到 Noto Sans SC 源字体时不报错（保留仓库里已有的子集文件）
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, statSync, copyFileSync } from 'node:fs';
import { dirname, join, resolve, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { kernelText } from './lib/kernel-text.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'src/assets/fonts');
const lenient = process.argv.includes('--if-available');
mkdirSync(outDir, { recursive: true });

// ---- Latin：直接复制 -------------------------------------------------------
const copies = [
  ['node_modules/@fontsource-variable/inter/files/inter-latin-wght-normal.woff2', 'inter-latin-var.woff2'],
  ['node_modules/@fontsource-variable/jetbrains-mono/files/jetbrains-mono-latin-wght-normal.woff2', 'jetbrains-mono-latin-var.woff2'],
];
for (const [from, to] of copies) {
  const src = join(root, from);
  if (existsSync(src)) copyFileSync(src, join(outDir, to));
  else if (!existsSync(join(outDir, to))) throw new Error(`缺少字体源文件：${from}（先 npm install）`);
}

// ---- 等宽符号：完整版 JetBrains Mono 里有、latin 子集里没有的那些 ---------------
// 终端里常见的符号：即使现在的录制里没出现，也一并带上（新的录制到位后不用再想起这件事）
const TERMINAL_SYMBOLS = '←↑→↓↔⇒≤≥≠≈±÷∞•…●◦■□▲▼◀▶◆◇▸▾⚠✓✗─│┌┐└┘├┤┬┴┼═║╔╗╚╝█▌▐░▒▓';
{
  const full = join(root, 'node_modules/jetbrains-mono/fonts/webfonts/JetBrainsMono-Regular.woff2');
  const out = join(outDir, 'jetbrains-mono-symbols.woff2');
  if (existsSync(full)) {
    const { default: fontverter } = await import('fontverter');
    const { default: opentype } = await import('opentype.js');
    const cmap = async (file) => {
      const sfnt = await fontverter.convert(readFileSync(file), 'truetype');
      return opentype.parse(sfnt.buffer.slice(sfnt.byteOffset, sfnt.byteOffset + sfnt.byteLength)).tables.cmap.glyphIndexMap;
    };
    const have = await cmap(full);
    const latin = await cmap(join(outDir, 'jetbrains-mono-latin-var.woff2'));
    const wanted = new Set([...collectChars(), ...TERMINAL_SYMBOLS]);
    const text = [...wanted].filter((ch) => {
      const cp = ch.codePointAt(0);
      return cp > 0x7f && have[cp] != null && latin[cp] == null;
    });
    const { default: subsetFont } = await import('subset-font');
    const buf = await subsetFont(readFileSync(full), text.join(''), { targetFormat: 'woff2' });
    writeFileSync(out, buf);
    console.log(`[fonts] JetBrains Mono 等宽符号：${text.length} 个（${text.sort().join('')}）→ ${(buf.length / 1024).toFixed(1)} KB`);
  } else if (!existsSync(out)) {
    throw new Error('缺少字体源文件：node_modules/jetbrains-mono（先 npm install）');
  }
}

// ---- 中文：按用字子集化 -----------------------------------------------------
const candidates = [
  process.env.NOTO_SC_PATH,
  'C:/Windows/Fonts/NotoSansSC-VF.ttf',
  '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
  '/usr/share/fonts/truetype/noto/NotoSansSC-VF.ttf',
].filter(Boolean);
const source = candidates.find((p) => existsSync(p));
const target = join(outDir, 'noto-sans-sc-subset.woff2');

function walk(dir, exts, acc = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) {
      if (name === 'node_modules' || name === 'dist' || name === 'fonts') continue;
      walk(p, exts, acc);
    } else if (exts.includes(extname(name))) acc.push(p);
  }
  return acc;
}

function collectChars() {
  const files = [
    ...walk(join(root, 'src'), ['.ts', '.tsx', '.css', '.json', '.md', '.html']),
    join(root, 'index.html'),
  ];
  // 规格与品牌手册里的中文也可能被页面引用（术语），一并收进来
  const extra = ['../docs/BRAND.md', '../docs/SPEC.md'];
  for (const e of extra) {
    const p = resolve(root, e);
    if (existsSync(p)) files.push(p);
  }
  const set = new Set();
  for (const f of files) {
    if (!existsSync(f)) continue;
    for (const ch of readFileSync(f, 'utf8')) {
      const cp = ch.codePointAt(0);
      if (cp > 0x7f) set.add(ch);
    }
  }
  // 真实内核里的中文：告警理由、冲突原因、示例工程里的文件内容……运行时显示在页面上，但不在 src/ 里
  for (const run of kernelText(join(root, 'public/rewind_core.wasm'))) for (const ch of run) set.add(ch);
  // 真机录制（asciicast）里的中文会显示在“真机回放”区块。事件数据是 JSON 字符串（可能用转义序列写中文），解析后再收
  const demos = resolve(root, '../bench/results/demos');
  if (existsSync(demos)) {
    for (const name of readdirSync(demos).filter((n) => n.endsWith('.cast'))) {
      for (const line of readFileSync(join(demos, name), 'utf8').split('\n')) {
        try {
          const ev = JSON.parse(line);
          const text = Array.isArray(ev) ? String(ev[2] ?? '') : String(ev.title ?? '');
          for (const ch of text) if (ch.codePointAt(0) > 0x7f) set.add(ch);
        } catch {
          /* 坏行跳过 */
        }
      }
    }
  }
  // 常用标点、符号与数字（全角 / 半角），保证动态文本里也不会掉字
  const always =
    '，。、；：？！“”‘’（）《》〈〉【】〔〕「」『』…—·～￥％＋－＝／＜＞　' +
    '零一二三四五六七八九十百千万亿年月日时分秒前后左右上下大小多少新旧已未是否有无个次条项字节块版本文件目录进程操作恢复撤销删除修改新增冻结放行回滚告警正常异常';
  for (const ch of always) set.add(ch);
  return [...set].sort().join('');
}

if (!source) {
  const msg = '未找到 Noto Sans SC 源字体（可用环境变量 NOTO_SC_PATH 指定）';
  if (lenient && existsSync(target)) {
    console.log(`[fonts] ${msg}；沿用已有的 ${target}`);
    process.exit(0);
  }
  if (lenient) {
    console.warn(`[fonts] ${msg}；页面将退回系统中文字体`);
    // 写一个空文件占位会让 @font-face 失效并自然回退，比让构建失败更合适
    if (!existsSync(target)) writeFileSync(target, new Uint8Array());
    process.exit(0);
  }
  throw new Error(msg);
}

const text = collectChars();
const { default: subsetFont } = await import('subset-font');
const input = readFileSync(source);
const t0 = Date.now();
const out = await subsetFont(input, text, {
  targetFormat: 'woff2',
  // 只保留页面用到的字重区间（正文 400 → 标题 900）
  variationAxes: { wght: { min: 400, max: 900, default: 400 } },
});
writeFileSync(target, out);
const cjk = [...text].filter((c) => c.codePointAt(0) >= 0x4e00 && c.codePointAt(0) <= 0x9fff).length;
console.log(
  `[fonts] Noto Sans SC 子集：${[...text].length} 个字符（其中汉字 ${cjk}）→ ${(out.length / 1024).toFixed(0)} KB，用时 ${Date.now() - t0} ms`,
);

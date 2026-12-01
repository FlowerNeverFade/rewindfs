// 在真实内核（public/rewind_core.wasm）上实测 Guardian 的一处已知盲区：
// 新内容的开头恰好是一个只有两个字节特征的文件头（zlib / gzip / MP3）时，这一次改写不计分。
//
// 做法：对两个字节的全部 65,536 种取值，各做一次“把一个明文文件整体改写成随机字节”，只把开头两个字节换成这一种取值，
// 读回内核给这个作业算出的评分——计了分（整体改写的分值）还是没计分（0）。
// 输出：不计分的开头一共多少种、按首字节分组列出，以及它们被内核认成了什么类型。
//
// 用法：node scripts/probe-blindspot.mjs            （全部 65,536 种，约一两分钟）
//       node scripts/probe-blindspot.mjs --json     （只输出一行 JSON，给别的脚本用）
// 页面上“已知的盲区”一段里的 “98 / 65536” 就是这个脚本数出来的；tests/guardian-rules.test.ts 里有一份抽样的回归测试。
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { instance } = await WebAssembly.instantiate(readFileSync(resolve(root, 'public/rewind_core.wasm')), {});
const ex = instance.exports;
const enc = new TextEncoder();
const dec = new TextDecoder();
function call(method, params = {}) {
  const req = enc.encode(JSON.stringify({ method, params }));
  const p = ex.rw_alloc(req.length);
  new Uint8Array(ex.memory.buffer, p, req.length).set(req);
  const packed = BigInt.asUintN(64, ex.rw_call(p, req.length));
  ex.rw_free(p, req.length);
  const rp = Number(packed >> 32n);
  const rl = Number(packed & 0xffffffffn);
  const text = dec.decode(new Uint8Array(ex.memory.buffer, rp, rl));
  ex.rw_free(rp, rl);
  const resp = JSON.parse(text);
  if (!resp.ok) throw Object.assign(new Error(`${method}: ${resp.error.message}`), { code: resp.error.code });
  return resp.result;
}

// 固定种子的伪随机数：同一台机器、同一份内核，每次跑出来的结果相同
let seed = 0x9e3779b9;
const rnd = () => {
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  return (seed >>> 0) & 0xff;
};
const SIZE = 4096; // 远大于 cipher_like 要求的 2048 字节：熵的估计是可靠的
const body = new Uint8Array(SIZE);
const plain = 'the quick brown fox jumps over the lazy dog\n'.repeat(Math.ceil(SIZE / 44)).slice(0, SIZE);
const PATH = '/probe/victim.txt';
const WINDOW_MS = call('guardian.status').config.window_ms;

let now = 1_800_000_000_000;
let shell = 0;
let job = 0;
function fresh() {
  call('sim.clock', { now_ms: now });
  shell = call('sim.reset', { seed: 'empty' }).actor ?? call('actors').actors.find((a) => a.pid !== 0)?.id;
  job = call('sim.actor', { comm: 'tool', cmdline: './tool', parent: shell }).id;
  call('fs.mkdir', { path: '/probe', parents: true, actor: shell });
}
const scoreOf = () => call('actors').actors.find((a) => a.id === job)?.score ?? 0;

fresh();
const exempt = [];
let scored = 0;
const scores = new Set();
const t0 = Date.now();
for (let b0 = 0; b0 < 256; b0++) {
  // 每换一个首字节就重置一次内核：历史不会越积越多
  fresh();
  for (let b1 = 0; b1 < 256; b1++) {
    // 时钟前进到上一轮的窗口之外：每一轮的评分只来自这一次改写
    now += WINDOW_MS + 1000;
    call('sim.clock', { now_ms: now });
    call('fs.write', { path: PATH, text: plain, actor: shell });
    for (let i = 0; i < SIZE; i++) body[i] = rnd();
    body[0] = b0;
    body[1] = b1;
    call('fs.write', { path: PATH, base64: Buffer.from(body).toString('base64'), actor: job });
    const s = scoreOf();
    scores.add(Math.round(s * 10) / 10);
    if (Math.abs(s) < 1e-9) exempt.push([b0, b1]);
    else scored++;
  }
}
const hex = (n) => n.toString(16).toUpperCase().padStart(2, '0');
// 每一种不计分的开头，内核把它认成了什么（在 versions 里看不到类型，这里按内核的规则重新归类，只用于展示）
const kind = ([b0, b1]) => (b0 === 0x1f && b1 === 0x8b ? 'gzip' : b0 === 0xff ? 'mp3' : 'zlib');
const byKind = {};
for (const p of exempt) (byKind[kind(p)] ??= []).push(p);
const result = {
  total: 65536,
  exempt: exempt.length,
  scored,
  by_kind: Object.fromEntries(Object.entries(byKind).map(([k, v]) => [k, v.length])),
  scores_seen: [...scores].sort((a, b) => a - b),
};
if (process.argv.includes('--json')) {
  console.log(JSON.stringify(result));
} else {
  console.log(`全部 ${result.total} 种两个字节的开头：计分 ${scored} 种，不计分 ${exempt.length} 种（${((exempt.length / 65536) * 100).toFixed(3)}%），用时 ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  console.log(`出现过的评分：${result.scores_seen.join(' / ')}`);
  for (const [k, v] of Object.entries(byKind)) {
    const groups = {};
    for (const [b0, b1] of v) (groups[hex(b0)] ??= []).push(hex(b1));
    console.log(`  ${k}：${v.length} 种 —— ` + Object.entries(groups).map(([a, bs]) => `${a} {${bs.length > 12 ? `${bs[0]}…${bs[bs.length - 1]} 共 ${bs.length} 个` : bs.join(' ')}}`).join('  '));
  }
}

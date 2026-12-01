/** 字节工具：UTF-8 / base64、香农熵、快速哈希、LZ4 体积估算。mock 内核与前端可视化共用。 */

const enc = new TextEncoder();
const strictDec = new TextDecoder('utf-8', { fatal: true });
const looseDec = new TextDecoder('utf-8');

export const utf8 = (s: string): Uint8Array => enc.encode(s);
export const fromUtf8Loose = (b: Uint8Array): string => looseDec.decode(b);

/** 合法 UTF-8 则返回字符串，否则 null。 */
export function tryUtf8(b: Uint8Array): string | null {
  try {
    return strictDec.decode(b);
  } catch {
    return null;
  }
}

export function toBase64(b: Uint8Array): string {
  let s = '';
  const step = 0x8000;
  for (let i = 0; i < b.length; i += step) {
    s += String.fromCharCode.apply(null, b.subarray(i, i + step) as unknown as number[]);
  }
  return btoa(s);
}

export function fromBase64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** 香农熵，单位 bit/byte（0–8）。空输入返回 0。 */
export function entropy(b: Uint8Array): number {
  const n = b.length;
  if (n === 0) return 0;
  const hist = new Uint32Array(256);
  for (let i = 0; i < n; i++) hist[b[i]]++;
  let h = 0;
  for (let i = 0; i < 256; i++) {
    const c = hist[i];
    if (c) {
      const p = c / n;
      h -= p * Math.log2(p);
    }
  }
  return h;
}

/**
 * 64 位非加密哈希（两路 32 位混合），输出 16 位十六进制。
 * 真实内核用 BLAKE3；mock 只需要“相同内容 → 相同地址”这一性质。
 */
export function hash64(b: Uint8Array, start = 0, end = b.length): string {
  let h1 = 0x811c9dc5 | 0;
  let h2 = 0x9747b28c | 0;
  for (let i = start; i < end; i++) {
    const x = b[i];
    h1 = Math.imul(h1 ^ x, 0x01000193);
    h2 = Math.imul(h2 + x, 0x85ebca6b);
    h2 = (h2 << 13) | (h2 >>> 19);
  }
  h1 ^= end - start;
  h1 ^= h1 >>> 16;
  h1 = Math.imul(h1, 0x85ebca6b);
  h1 ^= h1 >>> 13;
  h2 ^= h1;
  h2 ^= h2 >>> 16;
  h2 = Math.imul(h2, 0xc2b2ae35);
  h2 ^= h2 >>> 15;
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
}

const lzTable = new Int32Array(1 << 12);

/**
 * 估算一个块经 LZ4 压缩后的字节数（贪心匹配，只算长度不产出数据）。
 * 文本约 2–3 倍，高熵数据 ≈ 原长 —— 足够让 mock 的“压缩后”数字有真实的形状。
 */
export function lz4Size(src: Uint8Array, start = 0, end = src.length): number {
  const n = end - start;
  if (n < 13) return n + 1;
  lzTable.fill(-1);
  const read32 = (i: number) => src[i] | (src[i + 1] << 8) | (src[i + 2] << 16) | (src[i + 3] << 24);
  const tokenExtra = (len: number) => (len >= 15 ? 1 + Math.floor((len - 15) / 255) : 0);
  let i = start;
  let anchor = start;
  let out = 0;
  const limit = end - 12;
  while (i < limit) {
    const seq = read32(i);
    const h = Math.imul(seq, 0x9e3779b1) >>> 20;
    const ref = lzTable[h];
    lzTable[h] = i;
    if (ref >= start && i - ref < 65535 && read32(ref) === seq) {
      let m = 4;
      const maxM = end - 5 - i;
      while (m < maxM && src[ref + m] === src[i + m]) m++;
      const lit = i - anchor;
      out += 1 + tokenExtra(lit) + lit + 2 + tokenExtra(m - 4);
      i += m;
      anchor = i;
    } else {
      i++;
    }
  }
  const lit = end - anchor;
  out += 1 + tokenExtra(lit) + lit;
  return Math.min(out, n + 1);
}

export function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** 确定性伪随机数（mulberry32），用于种子数据与图形。 */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 生成 n 个随机字节（场景里“加密”用）：优先 crypto，退回 Math.random。 */
export function randomBytes(n: number): Uint8Array {
  const out = new Uint8Array(n);
  const c = (globalThis as { crypto?: Crypto }).crypto;
  if (c?.getRandomValues) {
    for (let i = 0; i < n; i += 65536) c.getRandomValues(out.subarray(i, Math.min(n, i + 65536)));
  } else {
    for (let i = 0; i < n; i++) out[i] = (Math.random() * 256) | 0;
  }
  return out;
}

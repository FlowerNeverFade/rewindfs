/**
 * 内容定义分块（CDC）的 JS 实现 —— FastCDC 的近似：gear 滚动哈希 + 归一化切点 + 跳过最小块。
 * 用途：① mock 内核的分块；② “CDC 互动演示”里与定长分块做对比；③ 相似度草图。
 * 真实内核用的是 Rust 的 FastCDC，切点不会与这里逐字节一致，但行为（局部修改只影响局部块）相同。
 */
import { prng } from './bytes';

const GEAR = (() => {
  const r = prng(0x5eed1e55);
  const t = new Int32Array(256);
  for (let i = 0; i < 256; i++) t[i] = (r() * 4294967296) | 0;
  return t;
})();

export interface CdcParams {
  min: number;
  avg: number;
  max: number;
}

export interface Span {
  offset: number;
  len: number;
}

function masks(avg: number): [number, number] {
  const bits = Math.max(4, Math.round(Math.log2(avg)));
  // 归一化分块：到达平均长度之前用更“难”的掩码（多 1 位），之后用更“易”的（少 1 位），
  // 让块长更集中在 avg 附近。取高位，使切点依赖更长的滑动窗口。
  const top = (n: number) => (n >= 32 ? -1 : ~((1 << (32 - n)) - 1)) | 0;
  return [top(Math.min(31, bits + 1)), top(Math.max(1, bits - 1))];
}

/** 对 data[start, end) 做 CDC，返回各块的 (offset, len)。 */
export function cdcSplit(data: Uint8Array, p: CdcParams, start = 0, end = data.length): Span[] {
  const out: Span[] = [];
  const [maskS, maskL] = masks(p.avg);
  let pos = start;
  while (pos < end) {
    const remain = end - pos;
    if (remain <= p.min) {
      out.push({ offset: pos, len: remain });
      break;
    }
    const hardEnd = pos + Math.min(remain, p.max);
    const normEnd = pos + Math.min(remain, p.avg);
    let fp = 0;
    let i = pos + p.min;
    let cut = -1;
    for (; i < normEnd; i++) {
      fp = ((fp << 1) + GEAR[data[i]]) | 0;
      if ((fp & maskS) === 0) {
        cut = i + 1;
        break;
      }
    }
    if (cut < 0) {
      for (; i < hardEnd; i++) {
        fp = ((fp << 1) + GEAR[data[i]]) | 0;
        if ((fp & maskL) === 0) {
          cut = i + 1;
          break;
        }
      }
    }
    if (cut < 0) cut = hardEnd;
    out.push({ offset: pos, len: cut - pos });
    pos = cut;
  }
  return out;
}

/** 定长分块：每 size 字节一刀。 */
export function fixedSplit(length: number, size: number): Span[] {
  const out: Span[] = [];
  for (let pos = 0; pos < length; pos += size) out.push({ offset: pos, len: Math.min(size, length - pos) });
  return out;
}

/** 先按逻辑区（region）定长切，再在每个区内独立做 CDC —— 与内核的写入流水线一致。 */
export function regionCdc(data: Uint8Array, regionSize: number, p: CdcParams): { regions: number; spans: Span[] } {
  const spans: Span[] = [];
  let regions = 0;
  for (let r = 0; r < data.length; r += regionSize) {
    regions++;
    for (const s of cdcSplit(data, p, r, Math.min(data.length, r + regionSize))) spans.push(s);
  }
  return { regions, spans };
}

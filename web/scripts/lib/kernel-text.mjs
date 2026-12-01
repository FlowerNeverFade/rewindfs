// 真实内核（public/rewind_core.wasm）里的中文：告警理由、冲突原因、示例工程里的文件内容……
// 它们在运行时显示在页面上，但不在 src/ 里，扫描源码收不到。字体子集化与字形检查都要把它们算进去。
import { existsSync, readFileSync } from 'node:fs';

/** 中文字符与全角标点：CJK 符号和标点（U+3000–303F）、统一表意文字（U+4E00–9FFF）、全角形式（U+FF00–FFEF） */
const CJK_RUN = /[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]{2,}/g;

/**
 * 把 wasm 按 UTF-8 解码，取出其中连续两个以上的中文字符 / 全角标点
 * （落单的一个多半是二进制数据碰巧凑成的合法编码，不算）。文件不存在时返回空数组。
 */
export function kernelText(wasmPath) {
  if (!existsSync(wasmPath)) return [];
  const text = new TextDecoder('utf-8', { fatal: false }).decode(readFileSync(wasmPath));
  return text.match(CJK_RUN) ?? [];
}

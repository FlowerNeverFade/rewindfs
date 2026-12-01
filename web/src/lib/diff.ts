/** 行级 diff（Myers O(ND)），在前端完成 —— 内核只负责给出两个版本的内容。 */

export type DiffTag = 'eq' | 'add' | 'del';

export interface DiffLine {
  tag: DiffTag;
  text: string;
  /** 在旧 / 新文件中的行号（从 1 起）；不适用时为 0 */
  a: number;
  b: number;
}

export interface DiffHunk {
  aStart: number;
  bStart: number;
  lines: DiffLine[];
}

export interface DiffResult {
  lines: DiffLine[];
  added: number;
  removed: number;
  /** 输入过大时退化为“整体替换”，此时为 true */
  coarse: boolean;
}

export function splitLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

export function diffLines(aText: string, bText: string): DiffResult {
  const a = splitLines(aText);
  const b = splitLines(bText);
  // 去掉公共前后缀：绝大多数编辑只动中间一小段
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const am = a.slice(pre, a.length - suf);
  const bm = b.slice(pre, b.length - suf);

  const out: DiffLine[] = [];
  let ai = 1;
  let bi = 1;
  const eq = (t: string) => out.push({ tag: 'eq', text: t, a: ai++, b: bi++ });
  const del = (t: string) => out.push({ tag: 'del', text: t, a: ai++, b: 0 });
  const add = (t: string) => out.push({ tag: 'add', text: t, a: 0, b: bi++ });
  for (let i = 0; i < pre; i++) eq(a[i]);

  let coarse = false;
  const script = am.length * bm.length > 4_000_000 ? null : myers(am, bm);
  if (!script) {
    coarse = am.length > 0 && bm.length > 0;
    am.forEach(del);
    bm.forEach(add);
  } else {
    let x = 0;
    let y = 0;
    for (const step of script) {
      if (step === 0) eq(am[x++]), y++;
      else if (step === 1) del(am[x++]);
      else add(bm[y++]);
    }
  }
  for (let i = a.length - suf; i < a.length; i++) eq(a[i]);
  let added = 0;
  let removed = 0;
  for (const l of out) {
    if (l.tag === 'add') added++;
    else if (l.tag === 'del') removed++;
  }
  return { lines: out, added, removed, coarse };
}

/** 返回编辑脚本：0 = 相同，1 = 删除（来自 a），2 = 新增（来自 b）。 */
function myers(a: string[], b: string[]): number[] | null {
  const n = a.length;
  const m = b.length;
  if (n === 0) return new Array(m).fill(2);
  if (m === 0) return new Array(n).fill(1);
  const max = n + m;
  const off = max;
  let v = new Int32Array(2 * max + 2);
  const trace: Int32Array[] = [];
  for (let d = 0; d <= max; d++) {
    if (d > 6000) return null;
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[off + k - 1] < v[off + k + 1])) x = v[off + k + 1];
      else x = v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[off + k] = x;
      if (x >= n && y >= m) {
        const script: number[] = [];
        let cx = n;
        let cy = m;
        for (let dd = d; dd > 0; dd--) {
          const pv = trace[dd];
          const kk = cx - cy;
          const down = kk === -dd || (kk !== dd && pv[off + kk - 1] < pv[off + kk + 1]);
          const pk = down ? kk + 1 : kk - 1;
          const px = pv[off + pk];
          const py = px - pk;
          while (cx > px && cy > py) {
            script.push(0);
            cx--;
            cy--;
          }
          if (down) {
            script.push(2);
            cy--;
          } else {
            script.push(1);
            cx--;
          }
        }
        while (cx > 0 && cy > 0) {
          script.push(0);
          cx--;
          cy--;
        }
        return script.reverse();
      }
    }
    v = v.slice();
  }
  return null;
}

/** 把完整的行序列折叠成带上下文的若干片段（统一 diff 的 @@ 块）。 */
export function toHunks(lines: DiffLine[], context = 3): DiffHunk[] {
  const hunks: DiffHunk[] = [];
  const changed = lines.map((l) => l.tag !== 'eq');
  let i = 0;
  while (i < lines.length) {
    if (!changed[i]) {
      i++;
      continue;
    }
    const start = Math.max(0, i - context);
    let end = i;
    let last = i;
    while (end < lines.length && end - last <= context * 2) {
      if (changed[end]) last = end;
      end++;
    }
    const stop = Math.min(lines.length, last + context + 1);
    const slice = lines.slice(start, stop);
    const first = slice.find((l) => l.a > 0);
    const firstB = slice.find((l) => l.b > 0);
    hunks.push({ aStart: first?.a ?? 0, bStart: firstB?.b ?? 0, lines: slice });
    i = stop;
  }
  return hunks;
}

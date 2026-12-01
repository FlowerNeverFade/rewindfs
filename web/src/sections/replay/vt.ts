/**
 * 一个够用的终端模拟器 —— 纯逻辑，没有 DOM。
 *
 * 只为一件事服务：回放在服务器上录下来的真实 shell 会话（asciicast v2 的 "o" 事件）。
 * 实现的是 xterm 行为里真实会话用得到的那一部分：
 *   - 可打印字符（CJK 等宽字符占 2 格）、行尾的“延迟换行”、\r \n \b \t；
 *   - CSI：SGR、光标移动、擦除、插入 / 删除字符与行、滚动区、?25 / ?7 / ?1049；
 *   - OSC / DCS 等字符串序列整段吃掉；ESC 7 / 8 存取光标；ESC ( 0 的制表符字符集。
 * 没有回滚缓冲区：光标在滚动区最后一行再换行时，滚动区整体上滚一行，顶上那行丢弃。
 *
 * 行是“写时复制”的：`lines()` 和 `snapshot()` 交出去的行对象此后永远不会被改写。
 * 所以渲染层可以按引用判断一行有没有变，快照也只是一组引用，很便宜。
 */

/** 默认前景 / 背景色 */
export const DEFAULT_COLOR = -1;
/** fg / bg ≥ 这个值时是真彩色：`RGB_COLOR | 0xRRGGBB`；0–255 是调色板下标 */
export const RGB_COLOR = 0x1000000;

export const BOLD = 1;
export const DIM = 2;
export const ITALIC = 4;
export const UNDERLINE = 8;
export const INVERSE = 16;
export const STRIKE = 32;
export const HIDDEN = 64;

export interface Cell {
  /** 这一格显示的字符（可能带组合符号）；宽字符的右半格是空串 */
  readonly ch: string;
  /** 1 = 普通字符，2 = 宽字符的左半格，0 = 宽字符的右半格 */
  readonly w: 0 | 1 | 2;
  /** 前景色：DEFAULT_COLOR、0–255 的调色板下标，或 RGB_COLOR | 0xRRGGBB */
  readonly fg: number;
  readonly bg: number;
  /** BOLD | DIM | … 的位或 */
  readonly attrs: number;
}
export type Row = readonly Cell[];

interface SavedCursor {
  readonly x: number;
  readonly y: number;
  readonly fg: number;
  readonly bg: number;
  readonly attrs: number;
  readonly graphics: boolean;
}

/** `snapshot()` 的结果：只读，交给 `restore()` 用。 */
export interface VTSnapshot {
  readonly screen: readonly Row[];
  readonly stash: readonly Row[] | null;
  readonly x: number;
  readonly y: number;
  readonly pending: boolean;
  readonly fg: number;
  readonly bg: number;
  readonly attrs: number;
  readonly top: number;
  readonly bottom: number;
  readonly visible: boolean;
  readonly autowrap: boolean;
  readonly insert: boolean;
  readonly graphics: boolean;
  readonly saved: readonly [SavedCursor | null, SavedCursor | null];
  readonly last: string;
  readonly st: number;
  readonly buf: string;
}

/** 行数组上记一个“代”：等于终端当前的代才允许原地改，否则先复制。 */
type OwnedRow = Cell[] & { gen?: number };

const BLANK: Cell = Object.freeze<Cell>({ ch: ' ', w: 1, fg: DEFAULT_COLOR, bg: DEFAULT_COLOR, attrs: 0 });
const blankOf = (bg: number): Cell => (bg === DEFAULT_COLOR ? BLANK : { ch: ' ', w: 1, fg: DEFAULT_COLOR, bg, attrs: 0 });

// 解析器状态
const GROUND = 0;
const ESC = 1;
const ESC_SKIP = 2; // 再吃掉一个字符（ESC # 8、ESC ) B 之类）
const ESC_G0 = 3; // ESC ( 之后的那个字符决定 G0 字符集
const CSI = 4;
const OSC = 5; // ESC ] …，到 BEL 或 ST 为止
const OSC_ESC = 6;
const STR = 7; // DCS / SOS / PM / APC，到 ST 为止
const STR_ESC = 8;

/** CSI 参数区的长度上限：超过就当作垃圾丢掉，防止坏数据把缓冲区撑大 */
const CSI_MAX = 128;

/**
 * DEC 特殊图形字符集（ESC ( 0）：0x5f–0x7e 这 32 个码位映射到制表符等。
 * 用码点写，免得这些符号被字体子集脚本当成页面文案扫进去。
 */
const GRAPHICS = String.fromCharCode(
  0x20, 0x25c6, 0x2592, 0x2409, 0x240c, 0x240d, 0x240a, 0xb0, 0xb1, 0x2424, 0x240b, 0x2518, 0x2510, 0x250c, 0x2514, 0x253c,
  0x23ba, 0x23bb, 0x2500, 0x23bc, 0x23bd, 0x251c, 0x2524, 0x2534, 0x252c, 0x2502, 0x2264, 0x2265, 0x3c0, 0x2260, 0xa3, 0xb7,
);

// ---------------------------------------------------------------- 字符宽度
// 区间成对排列（起、止，含两端），升序。

/** 不占格的组合符号、零宽字符、变体选择符 */
const ZERO_WIDTH: readonly number[] = [
  0x0300, 0x036f, 0x0483, 0x0489, 0x0591, 0x05bd, 0x0610, 0x061a, 0x064b, 0x065f, 0x1ab0, 0x1aff, 0x1dc0, 0x1dff,
  0x200b, 0x200f, 0x2028, 0x202e, 0x2060, 0x2064, 0x20d0, 0x20ff, 0x3099, 0x309a, 0xfe00, 0xfe0f, 0xfe20, 0xfe2f,
  0xfeff, 0xfeff, 0xe0100, 0xe01ef,
];

/** East Asian Wide / Fullwidth，以及默认按 emoji 呈现的符号 —— 与 glibc wcwidth 的口径一致（“模糊宽度”算 1 格） */
const WIDE: readonly number[] = [
  0x1100, 0x115f, 0x231a, 0x231b, 0x2329, 0x232a, 0x23e9, 0x23ec, 0x23f0, 0x23f0, 0x23f3, 0x23f3, 0x25fd, 0x25fe,
  0x2614, 0x2615, 0x2648, 0x2653, 0x267f, 0x267f, 0x2693, 0x2693, 0x26a1, 0x26a1, 0x26aa, 0x26ab, 0x26bd, 0x26be,
  0x26c4, 0x26c5, 0x26ce, 0x26ce, 0x26d4, 0x26d4, 0x26ea, 0x26ea, 0x26f2, 0x26f3, 0x26f5, 0x26f5, 0x26fa, 0x26fa,
  0x26fd, 0x26fd, 0x2705, 0x2705, 0x270a, 0x270b, 0x2728, 0x2728, 0x274c, 0x274c, 0x274e, 0x274e, 0x2753, 0x2755,
  0x2757, 0x2757, 0x2795, 0x2797, 0x27b0, 0x27b0, 0x27bf, 0x27bf, 0x2b1b, 0x2b1c, 0x2b50, 0x2b50, 0x2b55, 0x2b55,
  0x2e80, 0x303e, 0x3041, 0x33ff, 0x3400, 0x4dbf, 0x4e00, 0x9fff, 0xa000, 0xa4cf, 0xa960, 0xa97f, 0xac00, 0xd7a3,
  0xf900, 0xfaff, 0xfe10, 0xfe19, 0xfe30, 0xfe6f, 0xff00, 0xff60, 0xffe0, 0xffe6, 0x16fe0, 0x16fe4, 0x17000, 0x18cff,
  0x1b000, 0x1b2ff, 0x1f004, 0x1f004, 0x1f0cf, 0x1f0cf, 0x1f18e, 0x1f18e, 0x1f191, 0x1f19a, 0x1f200, 0x1f202,
  0x1f210, 0x1f23b, 0x1f240, 0x1f248, 0x1f250, 0x1f251, 0x1f260, 0x1f265, 0x1f300, 0x1f64f, 0x1f680, 0x1f6ff,
  0x1f7e0, 0x1f7eb, 0x1f900, 0x1f9ff, 0x1fa70, 0x1faff, 0x20000, 0x2fffd, 0x30000, 0x3fffd,
];

function inRanges(table: readonly number[], cp: number): boolean {
  let lo = 0;
  let hi = table.length / 2 - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cp < table[mid * 2]) hi = mid - 1;
    else if (cp > table[mid * 2 + 1]) lo = mid + 1;
    else return true;
  }
  return false;
}

/** 一个码点在终端里占几格：0（组合符号）、1 或 2（CJK、全角、emoji）。 */
export function charWidth(cp: number): 0 | 1 | 2 {
  if (cp < 0x300) return 1;
  if (inRanges(ZERO_WIDTH, cp)) return 0;
  if (cp < 0x1100) return 1;
  return inRanges(WIDE, cp) ? 2 : 1;
}

/**
 * 256 色调色板 16–255 号与真彩色的原始 RGB（0xRRGGBB）。
 * 默认色和 0–15 号由主题决定（见 replay.css），这里返回 null。
 */
export function rgbOf(color: number): number | null {
  if (color >= RGB_COLOR) return color & 0xffffff;
  if (color < 16 || color > 255) return null;
  if (color >= 232) {
    const g = 8 + (color - 232) * 10;
    return (g << 16) | (g << 8) | g;
  }
  const n = color - 16;
  const level = (v: number) => (v === 0 ? 0 : 55 + v * 40);
  return (level(Math.floor(n / 36)) << 16) | (level(Math.floor(n / 6) % 6) << 8) | level(n % 6);
}

const num = (v: string | undefined): number => (v ? parseInt(v, 10) || 0 : 0);

function rowText(row: Row): string {
  let s = '';
  for (const c of row) s += c.ch;
  return s.replace(/ +$/, '');
}

// ---------------------------------------------------------------- 终端

export class VT {
  readonly cols: number;
  readonly rows: number;

  private screen: OwnedRow[];
  /** 备用屏打开期间，主屏存在这里 */
  private stash: OwnedRow[] | null = null;
  private gen = 1;

  private x = 0;
  private y = 0;
  /** 刚写满最后一列：光标停在最后一列，下一个可打印字符才真正换行（xterm 的“延迟换行”） */
  private pending = false;
  private fg = DEFAULT_COLOR;
  private bg = DEFAULT_COLOR;
  private attrs = 0;
  /** 滚动区的首、末行（含） */
  private top = 0;
  private bottom: number;
  private visible = true;
  private autowrap = true;
  private insert = false;
  private graphics = false;
  /** ESC 7 存下的光标：主屏、备用屏各一份 */
  private saved: [SavedCursor | null, SavedCursor | null] = [null, null];
  /** 上一个打印出来的字符（CSI b 重复它） */
  private last = '';

  private st = GROUND;
  private buf = '';

  constructor(cols: number, rows: number) {
    this.cols = Math.max(2, Math.floor(cols) || 2);
    this.rows = Math.max(1, Math.floor(rows) || 1);
    this.bottom = this.rows - 1;
    this.screen = this.blankScreen();
  }

  // ------------------------------------------------------------ 读

  get cursorX(): number {
    return this.x;
  }
  get cursorY(): number {
    return this.y;
  }
  get cursorVisible(): boolean {
    return this.visible;
  }
  /** 当前是不是备用屏（vim、less 之类的全屏程序） */
  get altScreen(): boolean {
    return this.stash !== null;
  }

  cell(x: number, y: number): Cell {
    return this.screen[y][x];
  }

  /**
   * 当前屏幕的各行。交出去的行对象被“冻结”：之后的写入会先复制再改，
   * 所以两次调用之间某一行的引用没变，就说明它的内容没变。
   */
  lines(): readonly Row[] {
    this.gen++;
    return this.screen.slice();
  }

  /** 第 y 行的文本（去掉行尾空格） */
  lineText(y: number): string {
    return rowText(this.screen[y]);
  }

  /** 整屏文本：恒为 rows 行，每行去掉行尾空格 */
  text(): string {
    return this.screen.map(rowText).join('\n');
  }

  /** 屏幕上是不是什么都没有（全是默认背景的空格） */
  isBlank(): boolean {
    for (const row of this.screen) {
      for (const c of row) if (c.ch !== ' ' || c.bg !== DEFAULT_COLOR || c.attrs & INVERSE) return false;
    }
    return true;
  }

  // ------------------------------------------------------------ 快照

  snapshot(): VTSnapshot {
    this.gen++;
    return {
      screen: this.screen.slice(),
      stash: this.stash ? this.stash.slice() : null,
      x: this.x,
      y: this.y,
      pending: this.pending,
      fg: this.fg,
      bg: this.bg,
      attrs: this.attrs,
      top: this.top,
      bottom: this.bottom,
      visible: this.visible,
      autowrap: this.autowrap,
      insert: this.insert,
      graphics: this.graphics,
      saved: [this.saved[0], this.saved[1]],
      last: this.last,
      st: this.st,
      buf: this.buf,
    };
  }

  restore(s: VTSnapshot): void {
    this.gen++;
    this.screen = s.screen.slice() as OwnedRow[];
    this.stash = s.stash ? (s.stash.slice() as OwnedRow[]) : null;
    this.x = s.x;
    this.y = s.y;
    this.pending = s.pending;
    this.fg = s.fg;
    this.bg = s.bg;
    this.attrs = s.attrs;
    this.top = s.top;
    this.bottom = s.bottom;
    this.visible = s.visible;
    this.autowrap = s.autowrap;
    this.insert = s.insert;
    this.graphics = s.graphics;
    this.saved = [s.saved[0], s.saved[1]];
    this.last = s.last;
    this.st = s.st;
    this.buf = s.buf;
  }

  /** 回到开机状态（ESC c） */
  reset(): void {
    this.stash = null;
    this.screen = this.blankScreen();
    this.x = 0;
    this.y = 0;
    this.pending = false;
    this.fg = DEFAULT_COLOR;
    this.bg = DEFAULT_COLOR;
    this.attrs = 0;
    this.top = 0;
    this.bottom = this.rows - 1;
    this.visible = true;
    this.autowrap = true;
    this.insert = false;
    this.graphics = false;
    this.saved = [null, null];
    this.last = '';
    this.st = GROUND;
    this.buf = '';
  }

  // ------------------------------------------------------------ 写

  /** 喂一段终端输出。转义序列可以跨多次调用（解析状态会保留）。 */
  write(data: string): void {
    const n = data.length;
    let i = 0;
    while (i < n) {
      const c = data.charCodeAt(i);
      switch (this.st) {
        case GROUND:
          if (c >= 0x20 && c < 0x7f) {
            this.put(data[i], 1);
            i++;
          } else if (c < 0x20 || c === 0x7f) {
            this.control(c);
            i++;
          } else if (c < 0xa0) {
            i++; // C1 控制字符：不显示
          } else {
            let s = data[i];
            let cp = c;
            if (c >= 0xd800 && c <= 0xdbff && i + 1 < n) {
              const d = data.charCodeAt(i + 1);
              if (d >= 0xdc00 && d <= 0xdfff) {
                cp = (c - 0xd800) * 0x400 + (d - 0xdc00) + 0x10000;
                s = data.slice(i, i + 2);
              }
            }
            i += s.length;
            const w = charWidth(cp);
            if (w === 0) this.combine(s);
            else this.put(s, w);
          }
          break;

        case ESC:
          i++;
          if (c < 0x20) {
            // 序列中间夹着的控制字符照常执行；CAN / SUB 取消序列
            if (c === 0x18 || c === 0x1a) this.st = GROUND;
            else this.control(c);
          } else this.esc(c);
          break;

        case ESC_SKIP:
          i++;
          this.st = GROUND;
          break;

        case ESC_G0:
          i++;
          this.graphics = c === 0x30; // '0' = DEC 特殊图形；'B' 等 = 普通 ASCII
          this.st = GROUND;
          break;

        case CSI:
          i++;
          if (c >= 0x40 && c <= 0x7e) {
            this.st = GROUND;
            this.csi(c);
          } else if (c >= 0x20 && c <= 0x3f) {
            if (this.buf.length < CSI_MAX) this.buf += data[i - 1];
            else this.st = GROUND;
          } else if (c === 0x1b) this.st = ESC;
          else if (c === 0x18 || c === 0x1a) this.st = GROUND;
          else if (c < 0x20) this.control(c);
          break;

        case OSC:
          i++;
          if (c === 0x07 || c === 0x9c || c === 0x18 || c === 0x1a) this.st = GROUND;
          else if (c === 0x1b) this.st = OSC_ESC;
          break;

        case STR:
          i++;
          if (c === 0x9c || c === 0x18 || c === 0x1a) this.st = GROUND;
          else if (c === 0x1b) this.st = STR_ESC;
          break;

        case OSC_ESC:
        case STR_ESC:
          if (c === 0x5c) {
            i++; // ESC \ = ST，字符串结束
            this.st = GROUND;
          } else this.st = ESC; // 不是 ST：当作一个新的转义序列，这个字符交给 ESC 状态
          break;

        default:
          this.st = GROUND;
      }
    }
  }

  // ------------------------------------------------------------ 内部：行与格

  private blankScreen(): OwnedRow[] {
    return Array.from({ length: this.rows }, () => this.newRow(BLANK));
  }

  private newRow(fill: Cell): OwnedRow {
    const row: OwnedRow = new Array<Cell>(this.cols).fill(fill);
    row.gen = this.gen;
    return row;
  }

  /** 取第 y 行用于改写：别人还拿着引用的行先复制一份 */
  private own(y: number): OwnedRow {
    let row = this.screen[y];
    if (row.gen !== this.gen) {
      row = row.slice();
      row.gen = this.gen;
      this.screen[y] = row;
    }
    return row;
  }

  /** 擦除用的空格：带当前背景色（xterm 的 BCE） */
  private blank(): Cell {
    return blankOf(this.bg);
  }

  /** 第 x 格要被覆盖：如果它是宽字符的一半，把另一半变成空格 */
  private split(row: OwnedRow, x: number): void {
    const c = row[x];
    if (c.w === 0) {
      if (x > 0) row[x - 1] = blankOf(row[x - 1].bg);
    } else if (c.w === 2 && x + 1 < this.cols) row[x + 1] = blankOf(c.bg);
  }

  /** 插入 / 删除之后，把落单的半个宽字符变成空格 */
  private repair(row: OwnedRow): void {
    for (let x = 0; x < row.length; x++) {
      const c = row[x];
      if (c.w === 2) {
        if (x + 1 < row.length && row[x + 1].w === 0) x++;
        else row[x] = blankOf(c.bg);
      } else if (c.w === 0) row[x] = blankOf(c.bg);
    }
  }

  // ------------------------------------------------------------ 内部：打印

  private put(s: string, w: 1 | 2): void {
    if (this.graphics && w === 1 && s.length === 1) {
      const k = s.charCodeAt(0) - 0x5f;
      if (k >= 0 && k < GRAPHICS.length) s = GRAPHICS[k];
    }
    if (this.pending) {
      this.pending = false;
      if (this.autowrap) {
        this.x = 0;
        this.index();
      }
    }
    if (w === 2 && this.x === this.cols - 1) {
      // 最后一列放不下宽字符：先换行（不自动换行时退一格）
      if (this.autowrap) {
        this.x = 0;
        this.index();
      } else this.x = this.cols - 2;
    }
    if (this.insert) this.insertChars(w);

    const row = this.own(this.y);
    this.split(row, this.x);
    row[this.x] = { ch: s, w, fg: this.fg, bg: this.bg, attrs: this.attrs };
    if (w === 2) {
      this.split(row, this.x + 1);
      row[this.x + 1] = { ch: '', w: 0, fg: this.fg, bg: this.bg, attrs: this.attrs };
    }
    this.last = s;

    const next = this.x + w;
    if (next >= this.cols) {
      this.x = this.cols - 1;
      this.pending = this.autowrap;
    } else this.x = next;
  }

  /** 组合符号：并进光标前面那一格 */
  private combine(s: string): void {
    let x = this.pending ? this.x : this.x - 1;
    if (x < 0) return;
    const row = this.own(this.y);
    if (row[x].w === 0 && x > 0) x--;
    const c = row[x];
    if (c.ch.length < 16) row[x] = { ch: c.ch + s, w: c.w, fg: c.fg, bg: c.bg, attrs: c.attrs };
  }

  private control(c: number): void {
    switch (c) {
      case 0x08: // BS
        this.pending = false;
        if (this.x > 0) this.x--;
        break;
      case 0x09: // HT：每 8 列一个制表位
        if (!this.pending) this.x = Math.min(this.cols - 1, (this.x & ~7) + 8);
        break;
      case 0x0a: // LF
      case 0x0b: // VT
      case 0x0c: // FF
        this.pending = false;
        this.index();
        break;
      case 0x0d: // CR
        this.pending = false;
        this.x = 0;
        break;
      case 0x1b:
        this.st = ESC;
        break;
      default: // BEL、NUL、DEL 等：忽略
        break;
    }
  }

  // ------------------------------------------------------------ 内部：滚动

  /** 下移一行；在滚动区最后一行时改为滚动区上滚 */
  private index(): void {
    if (this.y === this.bottom) this.scrollUp(1);
    else if (this.y < this.rows - 1) this.y++;
  }

  /** 上移一行；在滚动区第一行时改为滚动区下滚 */
  private reverseIndex(): void {
    if (this.y === this.top) this.scrollDown(1);
    else if (this.y > 0) this.y--;
  }

  private scrollUp(n: number): void {
    const count = Math.min(n, this.bottom - this.top + 1);
    for (let k = 0; k < count; k++) {
      this.screen.splice(this.top, 1);
      this.screen.splice(this.bottom, 0, this.newRow(this.blank()));
    }
  }

  private scrollDown(n: number): void {
    const count = Math.min(n, this.bottom - this.top + 1);
    for (let k = 0; k < count; k++) {
      this.screen.splice(this.bottom, 1);
      this.screen.splice(this.top, 0, this.newRow(this.blank()));
    }
  }

  // ------------------------------------------------------------ 内部：擦除与插删

  /** 把第 y 行的 [x0, x1) 擦成空格 */
  private erase(y: number, x0: number, x1: number): void {
    const from = Math.max(0, x0);
    const to = Math.min(this.cols, x1);
    if (from >= to) return;
    const row = this.own(y);
    if (row[from].w === 0 && from > 0) row[from - 1] = blankOf(row[from - 1].bg);
    if (to < this.cols && row[to].w === 0) row[to] = blankOf(row[to].bg);
    row.fill(this.blank(), from, to);
  }

  private eraseLine(mode: number): void {
    this.pending = false;
    if (mode === 0) this.erase(this.y, this.x, this.cols);
    else if (mode === 1) this.erase(this.y, 0, this.x + 1);
    else if (mode === 2) this.erase(this.y, 0, this.cols);
  }

  private eraseDisplay(mode: number): void {
    this.pending = false;
    if (mode === 0) {
      this.erase(this.y, this.x, this.cols);
      for (let y = this.y + 1; y < this.rows; y++) this.screen[y] = this.newRow(this.blank());
    } else if (mode === 1) {
      for (let y = 0; y < this.y; y++) this.screen[y] = this.newRow(this.blank());
      this.erase(this.y, 0, this.x + 1);
    } else if (mode === 2) {
      for (let y = 0; y < this.rows; y++) this.screen[y] = this.newRow(this.blank());
    }
    // mode 3 只清回滚缓冲区；这里没有回滚缓冲区，屏幕不动（与 xterm 一致）
  }

  private insertChars(n: number): void {
    const count = Math.min(n, this.cols - this.x);
    if (count <= 0) return;
    const row = this.own(this.y);
    row.splice(this.x, 0, ...new Array<Cell>(count).fill(this.blank()));
    row.length = this.cols;
    this.repair(row);
  }

  private deleteChars(n: number): void {
    const count = Math.min(n, this.cols - this.x);
    if (count <= 0) return;
    const row = this.own(this.y);
    row.splice(this.x, count);
    while (row.length < this.cols) row.push(this.blank());
    this.repair(row);
  }

  private insertLines(n: number): void {
    if (this.y < this.top || this.y > this.bottom) return;
    const count = Math.min(n, this.bottom - this.y + 1);
    for (let k = 0; k < count; k++) {
      this.screen.splice(this.bottom, 1);
      this.screen.splice(this.y, 0, this.newRow(this.blank()));
    }
    this.x = 0;
  }

  private deleteLines(n: number): void {
    if (this.y < this.top || this.y > this.bottom) return;
    const count = Math.min(n, this.bottom - this.y + 1);
    for (let k = 0; k < count; k++) {
      this.screen.splice(this.y, 1);
      this.screen.splice(this.bottom, 0, this.newRow(this.blank()));
    }
    this.x = 0;
  }

  // ------------------------------------------------------------ 内部：光标存取与备用屏

  private saveCursor(): void {
    this.saved[this.stash ? 1 : 0] = { x: this.x, y: this.y, fg: this.fg, bg: this.bg, attrs: this.attrs, graphics: this.graphics };
  }

  private restoreCursor(): void {
    const s = this.saved[this.stash ? 1 : 0];
    this.pending = false;
    if (!s) {
      this.x = 0;
      this.y = 0;
      return;
    }
    this.x = Math.min(s.x, this.cols - 1);
    this.y = Math.min(s.y, this.rows - 1);
    this.fg = s.fg;
    this.bg = s.bg;
    this.attrs = s.attrs;
    this.graphics = s.graphics;
  }

  private enterAlt(): void {
    if (this.stash) return;
    this.stash = this.screen;
    this.screen = this.blankScreen();
  }

  private leaveAlt(): void {
    if (!this.stash) return;
    this.screen = this.stash;
    this.stash = null;
  }

  // ------------------------------------------------------------ 内部：转义序列

  private esc(c: number): void {
    this.st = GROUND;
    switch (c) {
      case 0x5b: // [
        this.st = CSI;
        this.buf = '';
        break;
      case 0x5d: // ]
        this.st = OSC;
        break;
      case 0x50: // P（DCS）
      case 0x58: // X（SOS）
      case 0x5e: // ^（PM）
      case 0x5f: // _（APC）
        this.st = STR;
        break;
      case 0x28: // (
        this.st = ESC_G0;
        break;
      case 0x29: // ) * + - . /：指定 G1–G3 字符集，用不到
      case 0x2a:
      case 0x2b:
      case 0x2d:
      case 0x2e:
      case 0x2f:
      case 0x23: // #
      case 0x25: // %
      case 0x20: // 空格
        this.st = ESC_SKIP;
        break;
      case 0x37: // 7
        this.saveCursor();
        break;
      case 0x38: // 8
        this.restoreCursor();
        break;
      case 0x44: // D：下移一行
        this.pending = false;
        this.index();
        break;
      case 0x45: // E：下一行行首
        this.pending = false;
        this.x = 0;
        this.index();
        break;
      case 0x4d: // M：上移一行
        this.pending = false;
        this.reverseIndex();
        break;
      case 0x63: // c
        this.reset();
        break;
      default: // = > \ 等：忽略
        break;
    }
  }

  private csi(final: number): void {
    let s = this.buf;
    this.buf = '';
    let prefix = '';
    if (s.length > 0) {
      const c0 = s.charCodeAt(0);
      if (c0 >= 0x3c && c0 <= 0x3f) {
        prefix = s[0]; // < = > ?：私有序列
        s = s.slice(1);
      }
    }
    let end = s.length;
    while (end > 0 && s.charCodeAt(end - 1) <= 0x2f) end--;
    const inter = s.slice(end); // 中间字符（空格、! 等）
    s = s.slice(0, end);

    if (prefix === '?') {
      if (!inter && (final === 0x68 || final === 0x6c)) this.decMode(s.split(';').map(num), final === 0x68);
      return;
    }
    if (prefix || inter) return; // CSI > c、CSI SP q 之类：与画面无关

    if (final === 0x6d) {
      this.sgr(s);
      return;
    }

    const p = s === '' ? [] : s.split(';').map(num);
    const n = Math.max(1, p[0] || 0); // 多数序列的参数缺省或为 0 时取 1
    switch (final) {
      case 0x40: // @：插入空格
        this.pending = false;
        this.insertChars(n);
        break;
      case 0x41: // A：上移（不越过滚动区顶）
        this.pending = false;
        this.y = Math.max(this.y >= this.top ? this.top : 0, this.y - n);
        break;
      case 0x42: // B
      case 0x65: // e
        this.pending = false;
        this.y = Math.min(this.y <= this.bottom ? this.bottom : this.rows - 1, this.y + n);
        break;
      case 0x43: // C
      case 0x61: // a
        this.pending = false;
        this.x = Math.min(this.cols - 1, this.x + n);
        break;
      case 0x44: // D
        this.pending = false;
        this.x = Math.max(0, this.x - n);
        break;
      case 0x45: // E：下移 n 行并回行首
        this.pending = false;
        this.y = Math.min(this.y <= this.bottom ? this.bottom : this.rows - 1, this.y + n);
        this.x = 0;
        break;
      case 0x46: // F：上移 n 行并回行首
        this.pending = false;
        this.y = Math.max(this.y >= this.top ? this.top : 0, this.y - n);
        this.x = 0;
        break;
      case 0x47: // G
      case 0x60: // `
        this.pending = false;
        this.x = Math.min(this.cols - 1, n - 1);
        break;
      case 0x48: // H
      case 0x66: // f
        this.pending = false;
        this.y = Math.min(this.rows - 1, n - 1);
        this.x = Math.min(this.cols - 1, Math.max(1, p[1] || 0) - 1);
        break;
      case 0x4a: // J
        this.eraseDisplay(p[0] || 0);
        break;
      case 0x4b: // K
        this.eraseLine(p[0] || 0);
        break;
      case 0x4c: // L
        this.pending = false;
        this.insertLines(n);
        break;
      case 0x4d: // M
        this.pending = false;
        this.deleteLines(n);
        break;
      case 0x50: // P
        this.pending = false;
        this.deleteChars(n);
        break;
      case 0x53: // S
        this.scrollUp(n);
        break;
      case 0x54: // T（带多个参数的是鼠标追踪，不管）
        if (p.length <= 1) this.scrollDown(n);
        break;
      case 0x58: // X：擦掉 n 个字符，光标不动
        this.pending = false;
        this.erase(this.y, this.x, this.x + n);
        break;
      case 0x62: // b：重复上一个字符
        if (this.last) {
          const w = charWidth(this.last.codePointAt(0) ?? 0x20) === 2 ? 2 : 1;
          for (let k = Math.min(n, this.cols * this.rows); k > 0; k--) this.put(this.last, w);
        }
        break;
      case 0x64: // d
        this.pending = false;
        this.y = Math.min(this.rows - 1, n - 1);
        break;
      case 0x68: // h
      case 0x6c: // l
        if (p.includes(4)) this.insert = final === 0x68;
        break;
      case 0x72: {
        // r：滚动区；参数不合法时忽略
        const top = Math.max(1, p[0] || 0) - 1;
        const bottom = Math.min(this.rows, p[1] || this.rows) - 1;
        if (top < bottom) {
          this.top = top;
          this.bottom = bottom;
          this.pending = false;
          this.x = 0;
          this.y = 0;
        }
        break;
      }
      case 0x73: // s
        this.saveCursor();
        break;
      case 0x75: // u
        this.restoreCursor();
        break;
      default: // n（状态查询）、c（设备属性）、t（窗口操作）等：忽略
        break;
    }
  }

  private decMode(modes: number[], on: boolean): void {
    for (const m of modes) {
      switch (m) {
        case 7:
          this.autowrap = on;
          if (!on) this.pending = false;
          break;
        case 25:
          this.visible = on;
          break;
        case 47:
        case 1047:
          if (on) this.enterAlt();
          else this.leaveAlt();
          break;
        case 1048:
          if (on) this.saveCursor();
          else this.restoreCursor();
          break;
        case 1049:
          if (on) {
            this.saveCursor();
            this.enterAlt();
          } else {
            this.leaveAlt();
            this.restoreCursor();
          }
          break;
        default: // ?1、?12、?1000 系（鼠标）、?2004（括号粘贴）等：忽略
          break;
      }
    }
  }

  private sgr(s: string): void {
    const parts = s === '' ? ['0'] : s.split(';');
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (part.includes(':')) {
        this.sgrColon(part);
        continue;
      }
      const p = num(part);
      if (p === 38 || p === 48 || p === 58) {
        // 38;5;n / 38;2;r;g;b（58 是下划线颜色：照样吃掉参数，但不用）
        const mode = num(parts[i + 1]);
        let color: number | null = null;
        if (mode === 5) {
          color = num(parts[i + 2]) & 255;
          i += 2;
        } else if (mode === 2) {
          color = RGB_COLOR | ((num(parts[i + 2]) & 255) << 16) | ((num(parts[i + 3]) & 255) << 8) | (num(parts[i + 4]) & 255);
          i += 4;
        } else i += 1;
        if (color !== null) {
          if (p === 38) this.fg = color;
          else if (p === 48) this.bg = color;
        }
        continue;
      }
      this.sgrOne(p);
    }
  }

  /** 冒号写法：38:5:n、38:2:r:g:b、38:2::r:g:b、4:3（下划线样式） */
  private sgrColon(part: string): void {
    const sub = part.split(':').map(num);
    const p = sub[0];
    if (p === 4) {
      if (sub[1] === 0) this.attrs &= ~UNDERLINE;
      else this.attrs |= UNDERLINE;
      return;
    }
    if (p !== 38 && p !== 48) return;
    let color: number;
    if (sub[1] === 5 && sub.length >= 3) color = sub[2] & 255;
    else if (sub[1] === 2 && sub.length >= 5) {
      const [r, g, b] = sub.slice(-3);
      color = RGB_COLOR | ((r & 255) << 16) | ((g & 255) << 8) | (b & 255);
    } else return;
    if (p === 38) this.fg = color;
    else this.bg = color;
  }

  private sgrOne(p: number): void {
    switch (p) {
      case 0:
        this.fg = DEFAULT_COLOR;
        this.bg = DEFAULT_COLOR;
        this.attrs = 0;
        break;
      case 1:
        this.attrs |= BOLD;
        break;
      case 2:
        this.attrs |= DIM;
        break;
      case 3:
        this.attrs |= ITALIC;
        break;
      case 4:
      case 21: // 双下划线：按下划线画
        this.attrs |= UNDERLINE;
        break;
      case 7:
        this.attrs |= INVERSE;
        break;
      case 8:
        this.attrs |= HIDDEN;
        break;
      case 9:
        this.attrs |= STRIKE;
        break;
      case 22:
        this.attrs &= ~(BOLD | DIM);
        break;
      case 23:
        this.attrs &= ~ITALIC;
        break;
      case 24:
        this.attrs &= ~UNDERLINE;
        break;
      case 27:
        this.attrs &= ~INVERSE;
        break;
      case 28:
        this.attrs &= ~HIDDEN;
        break;
      case 29:
        this.attrs &= ~STRIKE;
        break;
      case 39:
        this.fg = DEFAULT_COLOR;
        break;
      case 49:
        this.bg = DEFAULT_COLOR;
        break;
      default:
        if (p >= 30 && p <= 37) this.fg = p - 30;
        else if (p >= 40 && p <= 47) this.bg = p - 40;
        else if (p >= 90 && p <= 97) this.fg = p - 90 + 8;
        else if (p >= 100 && p <= 107) this.bg = p - 100 + 8;
        // 5 / 6 / 25 / 26（闪烁等）、53 / 55（上划线）：忽略
        break;
    }
  }
}

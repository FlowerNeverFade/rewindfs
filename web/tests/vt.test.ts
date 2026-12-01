import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { casts } from 'virtual:rewind-casts';
import { CastPlayback, DEFAULT_IDLE_LIMIT, firstFrameTime, parseCast, type Cast } from '../src/sections/replay/cast';
import { BOLD, DEFAULT_COLOR, DIM, INVERSE, RGB_COLOR, UNDERLINE, VT, charWidth, rgbOf } from '../src/sections/replay/vt';

const ESC = '\x1b';
const CSI = `${ESC}[`;
const BEL = '\x07';
const ST = `${ESC}\\`;

/** 新开一台终端并写入若干段输出 */
function term(cols: number, rows: number, ...chunks: string[]): VT {
  const vt = new VT(cols, rows);
  for (const c of chunks) vt.write(c);
  return vt;
}

/** 去掉末尾空行后的屏幕文本 */
const screen = (vt: VT) => vt.text().replace(/\n+$/, '');

describe('VT：换行与上滚', () => {
  it('\\r\\n 换到下一行行首；单独的 \\n 只下移、不回行首', () => {
    const vt = term(20, 4, 'ab\r\ncd\nef');
    expect(vt.lineText(0)).toBe('ab');
    expect(vt.lineText(1)).toBe('cd');
    expect(vt.lineText(2)).toBe('  ef');
    expect([vt.cursorX, vt.cursorY]).toEqual([4, 2]);
  });

  it('光标在最后一行再换行：整屏上滚一行，最上面那行丢掉', () => {
    const vt = term(10, 3, '1\r\n2\r\n3');
    expect(vt.text()).toBe('1\n2\n3');
    vt.write('\r\n4');
    expect(vt.text()).toBe('2\n3\n4');
    expect([vt.cursorX, vt.cursorY]).toEqual([1, 2]);
    vt.write('\r\n\r\n');
    expect(vt.text()).toBe('4\n\n');
  });

  it('写满一行后光标停在最后一列，下一个字符才折到下一行', () => {
    const vt = term(5, 3, 'abcde');
    expect(vt.lineText(0)).toBe('abcde');
    expect([vt.cursorX, vt.cursorY]).toEqual([4, 0]);
    vt.write('f');
    expect(vt.lineText(1)).toBe('f');
    expect([vt.cursorX, vt.cursorY]).toEqual([1, 1]);
  });

  it('写满一行后紧跟 \\r\\n 不会多空出一行', () => {
    const vt = term(5, 3, 'abcde\r\nfg');
    expect(vt.text()).toBe('abcde\nfg\n');
  });

  it('readline 的折行写法：写满一行后发“空格 + \\r”，再接着写', () => {
    const vt = term(5, 3, 'abcd', 'e \r', '.', 'x');
    expect(vt.text()).toBe('abcde\n.x\n');
    expect([vt.cursorX, vt.cursorY]).toEqual([2, 1]);
  });

  it('在最后一行自动折行也会上滚', () => {
    const vt = term(3, 2, 'abc', 'def', 'g');
    expect(vt.text()).toBe('def\ng');
  });

  it('滚动区（CSI r）：只有区内的行上滚', () => {
    const vt = term(10, 5, 'top\r\nA\r\nB\r\nC\r\nbottom');
    vt.write(`${CSI}2;4r${CSI}4;1H\nD`);
    expect(vt.text()).toBe('top\nB\nC\nD\nbottom');
    // ESC M 在区顶反向滚动
    vt.write(`${CSI}2;1H${ESC}MZ`);
    expect(vt.text()).toBe('top\nZ\nB\nC\nbottom');
  });
});

describe('VT：\\r 覆写与基本控制字符', () => {
  it('\\r 回到行首后覆写，不清掉后面的内容', () => {
    expect(term(20, 2, 'hello\rHE').lineText(0)).toBe('HEllo');
    expect(term(20, 2, ' 10%\r 20%\r100%').lineText(0)).toBe('100%');
  });

  it('\\b 左移一格（到行首为止），\\t 跳到下一个 8 的倍数列', () => {
    expect(term(20, 2, 'abc\b\bX').lineText(0)).toBe('aXc');
    expect(term(20, 2, '\b\bab').lineText(0)).toBe('ab');
    const vt = term(20, 2, 'a\tb\t\t\tc');
    expect(vt.lineText(0)).toBe('a       b          c');
    expect(vt.cursorX).toBe(19);
  });

  it('BEL、NUL、DEL 不显示也不移动光标', () => {
    const vt = term(20, 2, `a${BEL}b\x00c\x7fd`);
    expect(vt.lineText(0)).toBe('abcd');
    expect(vt.cursorX).toBe(4);
  });
});

describe('VT：SGR 颜色与属性', () => {
  it('基本 16 色、亮色、背景色与复位', () => {
    const vt = term(20, 2, `${CSI}31mR${CSI}0mN${CSI}92mG${CSI}41;97mB${CSI}103mY${CSI}mD`);
    expect(vt.cell(0, 0)).toMatchObject({ ch: 'R', fg: 1, bg: DEFAULT_COLOR, attrs: 0 });
    expect(vt.cell(1, 0)).toMatchObject({ ch: 'N', fg: DEFAULT_COLOR, bg: DEFAULT_COLOR });
    expect(vt.cell(2, 0).fg).toBe(10);
    expect(vt.cell(3, 0)).toMatchObject({ fg: 15, bg: 1 });
    expect(vt.cell(4, 0)).toMatchObject({ fg: 15, bg: 11 });
    expect(vt.cell(5, 0)).toMatchObject({ ch: 'D', fg: DEFAULT_COLOR, bg: DEFAULT_COLOR, attrs: 0 });
  });

  it('一条序列里的多个参数：粗体 + 前景 + 背景', () => {
    const c = term(20, 2, `${CSI}01;34;42mD`).cell(0, 0);
    expect(c.fg).toBe(4);
    expect(c.bg).toBe(2);
    expect(c.attrs & BOLD).toBe(BOLD);
  });

  it('256 色（38;5;n / 48;5;n）按下标存，原始色值可查', () => {
    const vt = term(20, 2, `${CSI}38;5;208mo${CSI}48;5;80mc${CSI}38;5;3;1my`);
    expect(vt.cell(0, 0).fg).toBe(208);
    expect(vt.cell(1, 0).bg).toBe(80);
    expect(vt.cell(2, 0)).toMatchObject({ fg: 3, attrs: BOLD });
    expect(rgbOf(208)).toBe(0xff8700);
    expect(rgbOf(80)).toBe(0x5fd7d7);
    expect(rgbOf(16)).toBe(0x000000);
    expect(rgbOf(231)).toBe(0xffffff);
    expect(rgbOf(232)).toBe(0x080808);
    expect(rgbOf(255)).toBe(0xeeeeee);
    expect(rgbOf(1)).toBeNull();
    expect(rgbOf(DEFAULT_COLOR)).toBeNull();
  });

  it('真彩色（38;2;r;g;b / 48;2;…，含冒号写法）按原值存', () => {
    const vt = term(20, 2, `${CSI}38;2;255;122;61mo${CSI}48;2;1;2;3mb${CSI}0m${CSI}38:2::10:20:30mc${CSI}48:5:99md`);
    expect(vt.cell(0, 0).fg).toBe(RGB_COLOR | 0xff7a3d);
    expect(rgbOf(vt.cell(0, 0).fg)).toBe(0xff7a3d);
    expect(vt.cell(1, 0)).toMatchObject({ fg: RGB_COLOR | 0xff7a3d, bg: RGB_COLOR | 0x010203 });
    expect(vt.cell(2, 0)).toMatchObject({ fg: RGB_COLOR | 0x0a141e, bg: DEFAULT_COLOR });
    expect(vt.cell(3, 0).bg).toBe(99);
    // 真彩色的黑也不是“默认色”
    expect(rgbOf(RGB_COLOR)).toBe(0);
  });

  it('39 / 49 只复位颜色；22–27 逐项关掉属性', () => {
    const vt = term(20, 2, `${CSI}1;2;3;4;7;31;44ma${CSI}39mb${CSI}49mc${CSI}22md${CSI}23;24me${CSI}27mf`);
    const all = BOLD | DIM | 4 /* ITALIC */ | UNDERLINE | INVERSE;
    expect(vt.cell(0, 0)).toMatchObject({ fg: 1, bg: 4, attrs: all });
    expect(vt.cell(1, 0)).toMatchObject({ fg: DEFAULT_COLOR, bg: 4, attrs: all });
    expect(vt.cell(2, 0)).toMatchObject({ fg: DEFAULT_COLOR, bg: DEFAULT_COLOR, attrs: all });
    expect(vt.cell(3, 0).attrs).toBe(all & ~(BOLD | DIM));
    expect(vt.cell(4, 0).attrs).toBe(INVERSE);
    expect(vt.cell(5, 0).attrs).toBe(0);
  });

  it('带私有前缀的 “m” 不是 SGR（CSI > 4 ; 2 m 是按键模式）', () => {
    const c = term(20, 2, `${CSI}>4;2mX`).cell(0, 0);
    expect(c).toMatchObject({ ch: 'X', fg: DEFAULT_COLOR, attrs: 0 });
  });

  it('转义序列被拆在两次 write 之间也能接上', () => {
    const vt = term(20, 2, `a${ESC}`, '[3', '1', 'mb');
    expect(vt.lineText(0)).toBe('ab');
    expect(vt.cell(1, 0).fg).toBe(1);
  });
});

describe('VT：K / J 擦除', () => {
  it('K：光标到行尾（0）、行首到光标（1）、整行（2），光标不动', () => {
    expect(term(20, 2, `abcdef${CSI}3D${CSI}K`).lineText(0)).toBe('abc');
    expect(term(20, 2, `abcdef${CSI}3G${CSI}1K`).lineText(0)).toBe('   def');
    const vt = term(20, 2, `abcdef${CSI}3G${CSI}2K`);
    expect(vt.lineText(0)).toBe('');
    expect([vt.cursorX, vt.cursorY]).toEqual([2, 0]);
    vt.write('x');
    expect(vt.lineText(0)).toBe('  x');
  });

  it('J：光标到屏尾（0）、屏首到光标（1）、整屏（2），光标不动', () => {
    const fill = 'aaaa\r\nbbbb\r\ncccc\r\ndddd';
    expect(term(10, 4, fill, `${CSI}2;3H${CSI}J`).text()).toBe('aaaa\nbb\n\n');
    expect(term(10, 4, fill, `${CSI}2;3H${CSI}0J`).text()).toBe('aaaa\nbb\n\n');
    expect(term(10, 4, fill, `${CSI}3;2H${CSI}1J`).text()).toBe('\n\n  cc\ndddd');
    const vt = term(10, 4, fill, `${CSI}3;2H${CSI}2J`);
    expect(vt.isBlank()).toBe(true);
    expect([vt.cursorX, vt.cursorY]).toEqual([1, 2]);
  });

  it('J 3 只清回滚缓冲区：屏幕不变', () => {
    expect(term(10, 2, `ab\r\ncd${CSI}3J`).text()).toBe('ab\ncd');
  });

  it('clear 的输出（H + 2J + 3J）把屏幕清空、光标回左上角', () => {
    const vt = term(10, 3, `ab\r\ncd\r\nef${CSI}H${CSI}2J${CSI}3J$ `);
    expect(vt.text()).toBe('$\n\n');
    expect([vt.cursorX, vt.cursorY]).toEqual([2, 0]);
  });

  it('擦出来的空格带当前背景色', () => {
    const vt = term(6, 2, `ab${CSI}44m${CSI}K`);
    expect(vt.cell(1, 0).bg).toBe(DEFAULT_COLOR);
    expect(vt.cell(2, 0)).toMatchObject({ ch: ' ', bg: 4 });
    expect(vt.cell(5, 0).bg).toBe(4);
    expect(vt.isBlank()).toBe(false);
  });

  it('grep --color 的写法：每次换色都跟一个 K', () => {
    const vt = term(40, 2, `${CSI}32m${CSI}K2${CSI}m${CSI}K${CSI}36m${CSI}K:${CSI}m${CSI}K    ${CSI}01;31m${CSI}Kprintln${CSI}m${CSI}K!("hello");\r\n`);
    expect(vt.lineText(0)).toBe('2:    println!("hello");');
    expect(vt.cell(0, 0).fg).toBe(2);
    expect(vt.cell(1, 0).fg).toBe(6);
    expect(vt.cell(6, 0)).toMatchObject({ ch: 'p', fg: 1, attrs: BOLD });
    expect(vt.cell(13, 0)).toMatchObject({ ch: '!', fg: DEFAULT_COLOR, attrs: 0 });
  });

  it('X 擦掉 n 个字符；@ 插入空格；P 删除字符', () => {
    expect(term(20, 2, `abcdef${CSI}2G${CSI}3X`).lineText(0)).toBe('a   ef');
    const vt = term(8, 2, `abcdef${CSI}3G${CSI}2@`);
    expect(vt.lineText(0)).toBe('ab  cdef');
    vt.write('XY');
    expect(vt.lineText(0)).toBe('abXYcdef');
    vt.write(`${CSI}1G${CSI}2P`);
    expect(vt.lineText(0)).toBe('XYcdef');
    // 插入把行尾的字符挤出去
    expect(term(4, 2, `abcd${CSI}1G${CSI}@`).lineText(0)).toBe(' abc');
  });

  it('L 插入行、M 删除行', () => {
    const vt = term(10, 4, 'a\r\nb\r\nc\r\nd');
    vt.write(`${CSI}2;1H${CSI}L`);
    expect(vt.text()).toBe('a\n\nb\nc');
    vt.write(`${CSI}1;1H${CSI}2M`);
    expect(vt.text()).toBe('b\nc\n\n');
  });
});

describe('VT：光标定位', () => {
  it('H / f 按“行;列”定位（从 1 起），缺省回左上角，越界夹到边上', () => {
    const vt = term(10, 5, `${CSI}3;5HX`);
    expect(vt.cell(4, 2).ch).toBe('X');
    vt.write(`${CSI}HY`);
    expect(vt.cell(0, 0).ch).toBe('Y');
    vt.write(`${CSI}2;2fZ`);
    expect(vt.cell(1, 1).ch).toBe('Z');
    vt.write(`${CSI}99;99H`);
    expect([vt.cursorX, vt.cursorY]).toEqual([9, 4]);
    vt.write(`${CSI};4H`);
    expect([vt.cursorX, vt.cursorY]).toEqual([3, 0]);
  });

  it('A / B / C / D 相对移动，到边为止', () => {
    const vt = term(10, 5, `${CSI}3;5H`);
    vt.write(`${CSI}A`);
    expect([vt.cursorX, vt.cursorY]).toEqual([4, 1]);
    vt.write(`${CSI}2B`);
    expect([vt.cursorX, vt.cursorY]).toEqual([4, 3]);
    vt.write(`${CSI}3C`);
    expect([vt.cursorX, vt.cursorY]).toEqual([7, 3]);
    vt.write(`${CSI}5D`);
    expect([vt.cursorX, vt.cursorY]).toEqual([2, 3]);
    vt.write(`${CSI}99A${CSI}99D`);
    expect([vt.cursorX, vt.cursorY]).toEqual([0, 0]);
    vt.write(`${CSI}99B${CSI}99C`);
    expect([vt.cursorX, vt.cursorY]).toEqual([9, 4]);
  });

  it('G 定列、d 定行', () => {
    const vt = term(10, 5, `abc${CSI}4d${CSI}7GX`);
    expect(vt.cell(6, 3).ch).toBe('X');
    vt.write(`${CSI}G${CSI}dY`);
    expect(vt.cell(0, 0).ch).toBe('Y');
  });

  it('用上移 + 回行首重画同一行（进度条的常见写法）', () => {
    const vt = term(20, 4, 'job\r\n[#   ] 25%\r\n', `${CSI}1A\r${CSI}K[####] 100%\r\n`);
    expect(vt.text()).toBe('job\n[####] 100%\n\n');
  });

  it('ESC 7 / ESC 8 存取光标位置和属性', () => {
    const vt = term(10, 3, `${CSI}2;3H${CSI}31m${ESC}7`, `${CSI}H${CSI}0mab`, `${ESC}8X`);
    expect(vt.cell(2, 1)).toMatchObject({ ch: 'X', fg: 1 });
    expect(vt.lineText(0)).toBe('ab');
  });

  it('?25l / ?25h 控制光标显隐；?2004h 等其它私有模式不影响画面', () => {
    const vt = term(10, 2, `${CSI}?2004h${CSI}?25l`);
    expect(vt.cursorVisible).toBe(false);
    vt.write(`${CSI}?25h${CSI}?1h${CSI}?12l${CSI}?2004lok`);
    expect(vt.cursorVisible).toBe(true);
    expect(vt.lineText(0)).toBe('ok');
  });

  it('?1049h 进备用屏（清屏），?1049l 退出后主屏和光标都还在', () => {
    const vt = term(10, 3, 'main\r\n$ ');
    vt.write(`${CSI}?1049h`);
    expect(vt.altScreen).toBe(true);
    expect(vt.isBlank()).toBe(true);
    vt.write(`${CSI}H${CSI}2Jvim\r\n~\r\n~`);
    expect(vt.text()).toBe('vim\n~\n~');
    vt.write(`${CSI}?1049l`);
    expect(vt.altScreen).toBe(false);
    expect(vt.text()).toBe('main\n$\n');
    expect([vt.cursorX, vt.cursorY]).toEqual([2, 1]);
  });
});

describe('VT：宽字符', () => {
  it('charWidth：CJK、全角标点、emoji 占 2 格，组合符号 0 格，其余 1 格', () => {
    const cp = (s: string) => s.codePointAt(0)!;
    expect(charWidth(cp('a'))).toBe(1);
    expect(charWidth(cp('中'))).toBe(2);
    expect(charWidth(cp('：'))).toBe(2);
    expect(charWidth(cp('，'))).toBe(2);
    expect(charWidth(cp('あ'))).toBe(2);
    expect(charWidth(cp('한'))).toBe(2);
    expect(charWidth(0x3000)).toBe(2); // 全角空格
    expect(charWidth(0x1f600)).toBe(2);
    expect(charWidth(0x2500)).toBe(1); // 制表符 ─：“模糊宽度”按 1 格
    expect(charWidth(0x2192)).toBe(1); // →
    expect(charWidth(0x2713)).toBe(1); // ✓
    expect(charWidth(0xe9)).toBe(1);
    expect(charWidth(0x301)).toBe(0);
    expect(charWidth(0x200d)).toBe(0);
    expect(charWidth(0xfe0f)).toBe(0);
  });

  it('一个宽字符占两格：左半格放字符，右半格是占位', () => {
    const vt = term(10, 2, '中a');
    expect(vt.cell(0, 0)).toMatchObject({ ch: '中', w: 2 });
    expect(vt.cell(1, 0)).toMatchObject({ ch: '', w: 0 });
    expect(vt.cell(2, 0)).toMatchObject({ ch: 'a', w: 1 });
    expect(vt.cursorX).toBe(3);
    expect(vt.lineText(0)).toBe('中a');
  });

  it('中英混排时列位置按格数算', () => {
    const vt = term(40, 2, '# 录制器自检：真实 bash，真实输出');
    expect(vt.lineText(0)).toBe('# 录制器自检：真实 bash，真实输出');
    expect(vt.cell(2, 0).ch).toBe('录');
    expect(vt.cell(12, 0)).toMatchObject({ ch: '：', w: 2 });
    expect(vt.cell(18, 0).ch).toBe(' ');
    expect(vt.cell(19, 0).ch).toBe('b');
    expect(vt.cell(23, 0).ch).toBe('，');
    // 2 + 8 个宽字符 + 1 + 4 + 5 个宽字符 = 2 + 16 + 5 + 10
    expect(vt.cursorX).toBe(33);
  });

  it('行尾只剩一格放不下宽字符：整个折到下一行', () => {
    const vt = term(5, 2, 'abcd中');
    expect(vt.lineText(0)).toBe('abcd');
    expect(vt.cell(0, 1)).toMatchObject({ ch: '中', w: 2 });
    expect([vt.cursorX, vt.cursorY]).toEqual([2, 1]);
  });

  it('宽字符正好写满一行：同样是延迟换行', () => {
    const vt = term(4, 2, 'ab中');
    expect([vt.cursorX, vt.cursorY]).toEqual([3, 0]);
    vt.write('c');
    expect(vt.text()).toBe('ab中\nc');
  });

  it('覆盖宽字符的一半，另一半变成空格', () => {
    const left = term(10, 2, '中文\rx');
    expect(left.cell(0, 0)).toMatchObject({ ch: 'x', w: 1 });
    expect(left.cell(1, 0)).toMatchObject({ ch: ' ', w: 1 });
    expect(left.cell(2, 0)).toMatchObject({ ch: '文', w: 2 });
    const right = term(10, 2, `中文${CSI}2Gy`);
    expect(right.cell(0, 0)).toMatchObject({ ch: ' ', w: 1 });
    expect(right.cell(1, 0)).toMatchObject({ ch: 'y', w: 1 });
    expect(right.lineText(0)).toBe(' y文');
  });

  it('擦除、删除切到宽字符中间时不留半个字', () => {
    const erased = term(10, 2, `中文字${CSI}4G${CSI}K`);
    expect(erased.lineText(0)).toBe('中');
    expect(erased.cell(2, 0)).toMatchObject({ ch: ' ', w: 1 });
    const deleted = term(10, 2, `a中b${CSI}1G${CSI}2P`);
    expect(deleted.cell(0, 0)).toMatchObject({ ch: ' ', w: 1 });
    expect(deleted.lineText(0)).toBe(' b');
  });

  it('组合符号并进前一格，不占列', () => {
    const vt = term(10, 2, `e${String.fromCharCode(0x301)}x`);
    expect(vt.cell(0, 0).ch).toBe(`e${String.fromCharCode(0x301)}`);
    expect(vt.cell(1, 0).ch).toBe('x');
    expect(vt.cursorX).toBe(2);
  });
});

describe('VT：OSC 等字符串序列被忽略', () => {
  it('OSC 以 BEL 结尾（设置窗口标题）', () => {
    const vt = term(20, 2, `${ESC}]0;user@host: ~/proj${BEL}hi`);
    expect(vt.lineText(0)).toBe('hi');
    expect(vt.cursorX).toBe(2);
  });

  it('OSC 以 ESC \\ 结尾（超链接）', () => {
    const vt = term(20, 2, `${ESC}]8;;http://example.invalid/${ST}link${ESC}]8;;${ST}!`);
    expect(vt.lineText(0)).toBe('link!');
  });

  it('OSC 拆在几次 write 之间', () => {
    const vt = term(20, 2, `a${ESC}]0;ti`, 'tle', `${ESC}`, '\\b', `${ESC}]2;x`, `${BEL}c`);
    expect(vt.lineText(0)).toBe('abc');
  });

  it('OSC 里的回车、换行、退格不会被执行', () => {
    const vt = term(20, 3, `x${ESC}]0;a\r\nb\b\tc${BEL}y`);
    expect(vt.text()).toBe('xy\n\n');
    expect([vt.cursorX, vt.cursorY]).toEqual([2, 0]);
  });

  it('OSC 没收尾就来了新的 ESC：字符串作废，新序列照常生效（与 xterm 一致）', () => {
    const vt = term(20, 2, `x${ESC}]0;abc${CSI}31my`);
    expect(vt.lineText(0)).toBe('xy');
    expect(vt.cell(1, 0).fg).toBe(1);
  });

  it('DCS / APC 到 ST 为止整段吃掉', () => {
    const vt = term(20, 2, `a${ESC}P1$r0m${ST}b${ESC}_payload${BEL}still${ST}c`);
    expect(vt.lineText(0)).toBe('abc');
  });

  it('字符集指定（ESC ( B）、键盘模式（ESC = / ESC >）不显示', () => {
    expect(term(20, 2, `${ESC}(B${ESC}=ok${ESC}>${ESC})0!`).lineText(0)).toBe('ok!');
  });

  it('ESC ( 0 切到制表符字符集，ESC ( B 切回', () => {
    const vt = term(20, 2, `${ESC}(0lqk${ESC}(Blqk`);
    expect(vt.lineText(0)).toBe(`${String.fromCharCode(0x250c, 0x2500, 0x2510)}lqk`);
  });
});

describe('VT：快照与按引用比较', () => {
  it('restore 回到快照时刻，之后的写入不影响快照', () => {
    const vt = term(10, 3, `${CSI}31mred\r\nline2`);
    const snap = vt.snapshot();
    const before = vt.text();
    vt.write(`\r\nline3\r\nline4${CSI}H${CSI}44mXX`);
    expect(vt.text()).not.toBe(before);
    vt.restore(snap);
    expect(vt.text()).toBe(before);
    expect([vt.cursorX, vt.cursorY]).toEqual([5, 1]);
    vt.write('!');
    expect(vt.cell(5, 1)).toMatchObject({ ch: '!', fg: 1, bg: DEFAULT_COLOR });
    // 同一个快照可以反复用
    vt.restore(snap);
    expect(vt.text()).toBe(before);
  });

  it('快照保留写了一半的转义序列', () => {
    const vt = term(10, 2, `a${ESC}[3`);
    const snap = vt.snapshot();
    vt.write('2mb');
    expect(vt.cell(1, 0).fg).toBe(2);
    vt.restore(snap);
    vt.write('5mc');
    expect(vt.cell(1, 0)).toMatchObject({ ch: 'c', fg: 5 });
  });

  it('lines()：没变的行引用不变，变了的行换成新对象，交出去的行不会被改写', () => {
    const vt = term(10, 3, 'a\r\nb\r\nc');
    const first = vt.lines();
    vt.write(`${CSI}2;2HX`);
    const second = vt.lines();
    expect(second[0]).toBe(first[0]);
    expect(second[1]).not.toBe(first[1]);
    expect(second[2]).toBe(first[2]);
    expect(first[1][1].ch).toBe(' ');
    expect(second[1][1].ch).toBe('X');
    // 上滚：行对象整体上移
    vt.write(`${CSI}3;1H\n`);
    const third = vt.lines();
    expect(third[0]).toBe(second[1]);
    expect(third[1]).toBe(second[2]);
  });
});

// ---------------------------------------------------------------- asciicast

const HEADER = '{"version": 2, "width": 20, "height": 4, "timestamp": 1796122173, "title": "t", "idle_time_limit": 2.0}';
const ev = (t: number, data: string, code = 'o') => JSON.stringify([t, code, data]);

describe('asciicast v2 解析', () => {
  it('读出头和 "o" 事件，其它事件类型不处理', () => {
    const cast = parseCast([HEADER, ev(0.5, 'a'), ev(0.6, 'x', 'i'), ev(0.7, 'b'), ev(0.8, '80x24', 'r'), ''].join('\n'))!;
    expect(cast).not.toBeNull();
    expect([cast.cols, cast.rows]).toEqual([20, 4]);
    expect(cast.header.timestamp).toBe(1796122173);
    expect(cast.header.title).toBe('t');
    expect(cast.events.map((e) => e.data)).toEqual(['a', 'b']);
    expect(cast.skipped).toBe(0);
  });

  it('坏行跳过、不抛错', () => {
    const text = [HEADER, ev(0.1, 'a'), '[0.2, "o", "trunc', 'not json', '{"a":1}', '["x","o","y"]', '[0.3,"o",5]', '[0.4]', ev(0.5, 'b')].join('\n');
    const cast = parseCast(text)!;
    expect(cast.events.map((e) => e.data)).toEqual(['a', 'b']);
    expect(cast.skipped).toBe(6);
  });

  it('按 idle_time_limit 压缩等待；没有就按 2 秒', () => {
    const body = [ev(0.5, 'a'), ev(1.0, 'b'), ev(6.0, 'c'), ev(6.5, 'd'), ev(16.5, 'e')];
    const limited = parseCast([HEADER, ...body].join('\n'))!;
    expect(limited.idleLimit).toBe(2);
    expect(limited.events.map((e) => +e.t.toFixed(6))).toEqual([0.5, 1, 3, 3.5, 5.5]);
    expect(limited.duration).toBeCloseTo(5.5, 9);
    expect(limited.rawDuration).toBe(16.5);

    const tight = parseCast(['{"version":2,"width":20,"height":4,"idle_time_limit":0.25}', ...body].join('\n'))!;
    expect(tight.events.map((e) => +e.t.toFixed(6))).toEqual([0.25, 0.5, 0.75, 1, 1.25]);

    const none = parseCast(['{"version":2,"width":20,"height":4}', ...body].join('\n'))!;
    expect(none.idleLimit).toBe(DEFAULT_IDLE_LIMIT);
    expect(none.events.map((e) => +e.t.toFixed(6))).toEqual([0.5, 1, 3, 3.5, 5.5]);
    expect(none.header.timestamp).toBeUndefined();
  });

  it('时间倒退的行按“没有等待”处理，时间轴始终单调', () => {
    const cast = parseCast([HEADER, ev(1, 'a'), ev(0.5, 'b'), ev(1.5, 'c')].join('\n'))!;
    expect(cast.events.map((e) => e.t)).toEqual([1, 1, 1.5]);
  });

  it('容忍 BOM、CRLF 和空行', () => {
    const cast = parseCast(`${String.fromCharCode(0xfeff)}\r\n${HEADER}\r\n\r\n${ev(0.1, 'a')}\r\n${ev(0.2, 'b')}\r\n`)!;
    expect(cast.events.length).toBe(2);
    expect(cast.skipped).toBe(0);
  });

  it('头不合法时返回 null', () => {
    expect(parseCast('')).toBeNull();
    expect(parseCast('hello\n[0,"o","a"]')).toBeNull();
    expect(parseCast('{"version":1,"width":80,"height":24}')).toBeNull();
    expect(parseCast('{"version":2,"height":24}')).toBeNull();
    expect(parseCast('{"version":2,"width":0,"height":24}')).toBeNull();
    expect(parseCast('[0,"o","a"]')).toBeNull();
  });

  it('没有任何输出事件也是合法的录制', () => {
    const cast = parseCast(HEADER)!;
    expect(cast.events.length).toBe(0);
    expect(cast.duration).toBe(0);
    expect(firstFrameTime(cast)).toBe(0);
  });
});

describe('回放：seek 与快照', () => {
  // 320 个事件：每个事件写一行，足够滚屏、跨好几个快照
  const lines = Array.from({ length: 320 }, (_, i) => ev(i * 0.1, `${CSI}3${i % 8}mline ${i}${CSI}0m\r\n`));
  const cast: Cast = parseCast([HEADER, ...lines].join('\n'))!;

  /** 参照：从头写到第 n 个事件 */
  const fresh = (n: number) => {
    const vt = new VT(cast.cols, cast.rows);
    for (let i = 0; i < n; i++) vt.write(cast.events[i].data);
    return vt;
  };

  it('indexAt：时刻 t 之前（含 t）的事件数', () => {
    const pb = new CastPlayback(cast);
    expect(pb.indexAt(-1)).toBe(0);
    expect(pb.indexAt(0)).toBe(1);
    expect(pb.indexAt(cast.events[10].t)).toBe(11);
    expect(pb.indexAt(cast.events[10].t - 1e-9)).toBe(10);
    expect(pb.indexAt(1e9)).toBe(320);
  });

  it('往后、往前、来回跳，画面都和从头重放一致', () => {
    const pb = new CastPlayback(cast, 50);
    expect(pb.seek(-1)).toBe(false);
    for (const n of [1, 2, 49, 50, 51, 320, 319, 100, 99, 0, 250, 251, 7, 320, 0]) {
      pb.seekIndex(n);
      expect(pb.position).toBe(n);
      const ref = fresh(n);
      expect(pb.vt.text()).toBe(ref.text());
      expect([pb.vt.cursorX, pb.vt.cursorY]).toEqual([ref.cursorX, ref.cursorY]);
      expect(pb.vt.cell(0, 0)).toEqual(ref.cell(0, 0));
    }
  });

  it('每隔若干事件存一个快照，重复经过不会重复存', () => {
    const pb = new CastPlayback(cast, 50);
    expect(pb.snapshotCount).toBe(1);
    pb.seekIndex(120);
    expect(pb.snapshotCount).toBe(3); // 0、50、100
    pb.seekIndex(10);
    pb.seekIndex(120);
    expect(pb.snapshotCount).toBe(3);
    pb.seekIndex(320);
    expect(pb.snapshotCount).toBe(7); // 再加 150、200、250、300
  });

  it('seek 的返回值：画面没动就是 false', () => {
    const pb = new CastPlayback(cast);
    expect(pb.seek(0.05)).toBe(true);
    expect(pb.seek(0.09)).toBe(false);
    expect(pb.seek(0.1)).toBe(true);
    expect(pb.seek(0.05)).toBe(true);
    expect(pb.position).toBe(1);
  });

  it('firstFrameTime：画面第一次有内容的时刻', () => {
    const c = parseCast([HEADER, ev(0.2, '\r\n'), ev(0.4, `${CSI}0m`), ev(0.9, '$ '), ev(1.5, 'ls')].join('\n'))!;
    expect(firstFrameTime(c)).toBeCloseTo(0.9, 9);
  });
});

// ---------------------------------------------------------------- 真实录制

const SELFTEST = fileURLToPath(new URL('../../bench/results/demos/selftest.cast', import.meta.url));
const hasSelftest = existsSync(SELFTEST);

describe('真实录制：selftest.cast', () => {
  const real = hasSelftest ? it : it.skip;

  real('走完整段录制，最后一屏的内容正确', () => {
    const cast = parseCast(readFileSync(SELFTEST, 'utf8'))!;
    expect(cast).not.toBeNull();
    expect(cast.skipped).toBe(0);
    expect(cast.events.length).toBeGreaterThan(10);
    expect(cast.duration).toBeGreaterThan(0);
    expect(cast.duration).toBeLessThanOrEqual(cast.rawDuration + 1e-9);

    const pb = new CastPlayback(cast);
    pb.seek(cast.duration);
    expect(pb.position).toBe(cast.events.length);
    const vt = pb.vt;
    const text = vt.text();
    expect(text).toContain('step 3');
    expect(text).toContain('溯时文件系统');

    // 网格不变量：行数、每行格数、光标都在界内；宽字符左右半格成对
    const rows = vt.lines();
    expect(rows.length).toBe(cast.rows);
    for (const row of rows) {
      expect(row.length).toBe(cast.cols);
      row.forEach((c, x) => {
        if (c.w === 2) expect(row[x + 1]?.w).toBe(0);
        if (c.w === 0) expect(row[x - 1]?.w).toBe(2);
      });
    }
    expect(vt.cursorX).toBeLessThan(cast.cols);
    expect(vt.cursorY).toBeLessThan(cast.rows);

    // 录制里用到的东西都得认对：256 色提示符、中文按两格排、readline 在行尾的折行
    const y = text.split('\n').findIndex((l) => l.includes('录制器自检'));
    expect(y).toBeGreaterThanOrEqual(0);
    const row = rows[y];
    expect(row[0]).toMatchObject({ ch: 'r', fg: 208 });
    const x = row.findIndex((c) => c.ch === '录');
    expect(row[x]).toMatchObject({ w: 2, fg: DEFAULT_COLOR });
    expect(row[x + 2].ch).toBe('制');
    const wrapped = text.split('\n').findIndex((l) => l.length === cast.cols && l.endsWith('sleep 0'));
    if (wrapped >= 0) expect(vt.lineText(wrapped + 1)).toBe('.4; done');
  });

  real('中途的任意时刻：seek 的结果和从头重放一致', () => {
    const cast = parseCast(readFileSync(SELFTEST, 'utf8'))!;
    const pb = new CastPlayback(cast, 16);
    const n = cast.events.length;
    for (const k of [n, 0, n >> 1, n >> 2, n - 1, 3, n - 20, n]) {
      const target = Math.max(0, Math.min(n, k));
      pb.seekIndex(target);
      const ref = new VT(cast.cols, cast.rows);
      for (let i = 0; i < target; i++) ref.write(cast.events[i].data);
      expect(pb.vt.text()).toBe(ref.text());
    }
    // 封面帧：第一帧非空画面，出现在很靠前的位置
    const poster = firstFrameTime(cast);
    pb.seek(poster);
    expect(pb.vt.isBlank()).toBe(false);
    expect(poster).toBeLessThan(cast.duration);
  });

  real('录制器自检不进页面：virtual:rewind-casts 里没有它', () => {
    expect(casts.find((c) => c.name === 'selftest')).toBeUndefined();
  });
});

describe('构建期内联：真实挂载上录的几段', () => {
  for (const name of ['mount', 'demo1-slip', 'demo2-agent', 'demo3-ransom']) {
    const path = fileURLToPath(new URL(`../../bench/results/demos/${name}.cast`, import.meta.url));
    (existsSync(path) ? it : it.skip)(`virtual:rewind-casts 里有 ${name}.cast 的原文`, () => {
      const buf = readFileSync(path);
      const entry = casts.find((c) => c.name === name);
      expect(entry).toBeDefined();
      expect(entry!.text).toBe(buf.toString('utf8'));
      expect(entry!.bytes).toBe(buf.length);
    });
  }
});

describe('构建期内联：virtual:rewind-casts', () => {
  it('导出按文件名排序的 { name, text, bytes }[]（目录不存在或为空时是空数组）', () => {
    expect(Array.isArray(casts)).toBe(true);
    const names = casts.map((c) => c.name);
    expect(names).toEqual([...names].sort());
    for (const c of casts) {
      expect(c.name).not.toMatch(/\.cast$/);
      expect(typeof c.text).toBe('string');
      expect(c.bytes).toBeGreaterThan(0);
    }
  });
});

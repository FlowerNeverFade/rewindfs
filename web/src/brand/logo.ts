/**
 * RewindFS 标志的几何定义（唯一来源）。
 *
 * 图形 = 一条逆时针的圆弧箭头（时间回溯）包住两个向左的实心三角 ◀◀（倒带键）。
 * 画布 64×64；网页内联组件与 `scripts/make-brand.ts` 生成的 SVG / PNG / ICO 都从这里取路径，
 * 保证所有交付物里的 Logo 是同一个。
 */

export const LOGO_BOX = 64;

/** 圆弧：圆心 (32, 33)、半径 23，从 10:30 方向逆时针绕到 12:40 方向（约 295°）。 */
export const LOGO_ARC = 'M15.74 16.74A23 23 0 1 0 39.87 11.39';
export const LOGO_ARC_WIDTH = 5;

/** 箭头：位于圆弧末端、指向左（逆时针方向）的三角。 */
export const LOGO_HEAD = 'M28.6 7.3 42.3 4.6 37.4 18.2Z';

/** 倒带键 ◀◀：左三角是“当前要回去的版本”，右三角是它身后叠着的旧版本层。 */
export const LOGO_TRI_FRONT = 'M18.4 33 31.4 22.5V43.5Z';
export const LOGO_TRI_BACK = 'M32 33 45 22.5V43.5Z';

export const BRAND = {
  primary: '#FF7A3D',
  primary2: '#FFB86B',
  bg0: '#0A0E1A',
  bg1: '#111729',
  line: '#2A3350',
  text0: '#EEF2FF',
  /** 浅色主题（文档插图、打印） */
  lightPrimary: '#E85D1F',
  lightText: '#111827',
} as const;

export interface MarkOptions {
  /** 'gradient' = 主渐变；'mono' = currentColor；其余视为一个纯色值 */
  paint?: 'gradient' | 'mono' | string;
  /** 右侧三角（旧版本层）的不透明度 */
  backOpacity?: number;
  /** 渐变 id（同一页面内多次内联时需唯一） */
  gradientId?: string;
  arcWidth?: number;
  /** 小尺寸（favicon）时把 ◀◀ 放大一点，保证 16px 下可辨认 */
  triScale?: number;
}

/** 返回标志图形的 SVG 片段（不含外层 <svg>），供脚本与组件共用。 */
export function markInner(opts: MarkOptions = {}): string {
  const { paint = 'gradient', backOpacity = 0.55, gradientId = 'rw-g', arcWidth = LOGO_ARC_WIDTH, triScale = 1 } = opts;
  const tri = triScale === 1 ? '' : ` transform="translate(31.7 33) scale(${triScale}) translate(-31.7 -33)"`;
  const fill = paint === 'gradient' ? `url(#${gradientId})` : paint === 'mono' ? 'currentColor' : paint;
  const defs =
    paint === 'gradient'
      ? `<defs><linearGradient id="${gradientId}" x1="8" y1="8" x2="56" y2="58" gradientUnits="userSpaceOnUse">` +
        `<stop offset="0" stop-color="${BRAND.primary}"/><stop offset="1" stop-color="${BRAND.primary2}"/></linearGradient></defs>`
      : '';
  return (
    defs +
    `<path d="${LOGO_ARC}" fill="none" stroke="${fill}" stroke-width="${arcWidth}" stroke-linecap="round"/>` +
    `<path d="${LOGO_HEAD}" fill="${fill}" stroke="${fill}" stroke-width="1.6" stroke-linejoin="round"/>` +
    `<g${tri}><path d="${LOGO_TRI_FRONT}" fill="${fill}" stroke="${fill}" stroke-width="1.6" stroke-linejoin="round"/>` +
    `<path d="${LOGO_TRI_BACK}" fill="${fill}" stroke="${fill}" stroke-width="1.6" stroke-linejoin="round" opacity="${backOpacity}"/></g>`
  );
}

export function markSvg(opts: MarkOptions & { size?: number; title?: string } = {}): string {
  const { size = LOGO_BOX, title = 'RewindFS' } = opts;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${LOGO_BOX} ${LOGO_BOX}" width="${size}" height="${size}" role="img" aria-label="${title}">` +
    `<title>${title}</title>${markInner(opts)}</svg>`
  );
}

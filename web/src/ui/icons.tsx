/**
 * 图标：统一用 lucide 的线性图标，1.5px 描边（BRAND.md 第 5 节）。
 * 只在这里从 lucide-preact 引入；各处用 `<Ic.Play />` 的形式，保证粗细、大小一致。
 */
import type { ComponentChildren, JSX } from 'preact';
import * as L from 'lucide-preact';
import { LOGO_ARC, LOGO_ARC_WIDTH, LOGO_BOX, LOGO_HEAD, LOGO_TRI_BACK, LOGO_TRI_FRONT } from '../brand/logo';

export interface IconProps {
  size?: number;
  class?: string;
  style?: JSX.CSSProperties | string;
  'aria-label'?: string;
}

type LucideCmp = (props: Record<string, unknown>) => JSX.Element;

const wrap = (Cmp: unknown) => {
  const C = Cmp as LucideCmp;
  return ({ size = 16, ...rest }: IconProps) => (
    <C size={size} strokeWidth={1.5} aria-hidden={rest['aria-label'] ? undefined : true} {...rest} />
  );
};

export const Ic = {
  Play: wrap(L.Play),
  Pause: wrap(L.Pause),
  Step: wrap(L.StepForward),
  Reset: wrap(L.RotateCcw),
  Rewind: wrap(L.Rewind),
  FastForward: wrap(L.FastForward),
  Undo: wrap(L.Undo2),
  History: wrap(L.ClockArrowLeft),
  Clock: wrap(L.Clock),
  Timer: wrap(L.Timer),
  Folder: wrap(L.Folder),
  FolderOpen: wrap(L.FolderOpen),
  FolderTree: wrap(L.FolderTree),
  File: wrap(L.File),
  FileText: wrap(L.FileText),
  FileCode: wrap(L.FileCode),
  FileLock: wrap(L.FileLock),
  FileDiff: wrap(L.FileDiff),
  Terminal: wrap(L.SquareTerminal),
  Activity: wrap(L.Activity),
  Shield: wrap(L.Shield),
  ShieldAlert: wrap(L.ShieldExclamationPoint),
  ShieldCheck: wrap(L.ShieldCheck),
  ShieldOff: wrap(L.ShieldOff),
  Lock: wrap(L.Lock),
  LockOpen: wrap(L.LockOpen),
  Snowflake: wrap(L.Snowflake),
  Database: wrap(L.Database),
  HardDrive: wrap(L.HardDrive),
  Layers: wrap(L.Layers),
  Blocks: wrap(L.Blocks),
  Boxes: wrap(L.Boxes),
  Diff: wrap(L.Diff),
  Cpu: wrap(L.Cpu),
  Bot: wrap(L.Bot),
  Bug: wrap(L.Bug),
  Skull: wrap(L.Skull),
  User: wrap(L.User),
  Network: wrap(L.Network),
  Workflow: wrap(L.Workflow),
  Gauge: wrap(L.Gauge),
  Warn: wrap(L.TriangleExclamationPoint),
  AlertCircle: wrap(L.CircleExclamationPoint),
  CheckCircle: wrap(L.CircleCheck),
  Check: wrap(L.Check),
  X: wrap(L.X),
  Ban: wrap(L.Ban),
  ChevronRight: wrap(L.ChevronRight),
  ChevronDown: wrap(L.ChevronDown),
  ChevronLeft: wrap(L.ChevronLeft),
  ArrowRight: wrap(L.ArrowRight),
  ArrowLeft: wrap(L.ArrowLeft),
  ArrowDown: wrap(L.ArrowDown),
  ArrowUp: wrap(L.ArrowUp),
  Search: wrap(L.Search),
  Filter: wrap(L.Funnel),
  Trash: wrap(L.Trash),
  Pencil: wrap(L.Pencil),
  Save: wrap(L.Save),
  Eye: wrap(L.Eye),
  Info: wrap(L.Info),
  Help: wrap(L.CircleQuestionMark),
  Zap: wrap(L.Zap),
  Binary: wrap(L.Binary),
  Hash: wrap(L.Hash),
  Fingerprint: wrap(L.FingerprintPattern),
  Tag: wrap(L.Tag),
  Table: wrap(L.Table),
  Chart: wrap(L.ChartColumn),
  Copy: wrap(L.Copy),
  Plus: wrap(L.Plus),
  Minus: wrap(L.Minus),
  Refresh: wrap(L.RefreshCw),
  Radio: wrap(L.Radio),
  Package: wrap(L.Package),
  Scissors: wrap(L.Scissors),
  Archive: wrap(L.Archive),
  Scroll: wrap(L.ScrollText),
  Split: wrap(L.Split),
  Code: wrap(L.Code),
  Braces: wrap(L.Braces),
  Book: wrap(L.BookOpen),
  Keyboard: wrap(L.Keyboard),
  Pointer: wrap(L.MousePointerClick),
  Hand: wrap(L.Hand),
  External: wrap(L.ExternalLink),
  Server: wrap(L.Server),
  Monitor: wrap(L.Monitor),
  Microchip: wrap(L.Microchip),
  Memory: wrap(L.MemoryStick),
  Swap: wrap(L.ArrowLeftRight),
  Target: wrap(L.Target),
  Sparkles: wrap(L.Sparkles),
  Lightbulb: wrap(L.Lightbulb),
  Menu: wrap(L.Menu),
  Maximize: wrap(L.Maximize2),
  Enter: wrap(L.CornerDownLeft),
  Bookmark: wrap(L.Bookmark),
  Crosshair: wrap(L.Crosshair),
  Stack: wrap(L.SquareStack),
  Link: wrap(L.Link),
  Dot: wrap(L.Dot),
  Square: wrap(L.Square),
};

export type IconName = keyof typeof Ic;

let logoSeq = 0;

/** RewindFS 标志图形（几何来自 src/brand/logo.ts，与 assets/brand 下的文件完全一致）。 */
export function LogoMark({ size = 28, mono = false, class: cls }: { size?: number; mono?: boolean; class?: string }) {
  const id = `rw-logo-${++logoSeq}`;
  const paint = mono ? 'currentColor' : `url(#${id})`;
  return (
    <svg viewBox={`0 0 ${LOGO_BOX} ${LOGO_BOX}`} width={size} height={size} class={cls} role="img" aria-label="RewindFS">
      {!mono && (
        <defs>
          <linearGradient id={id} x1="8" y1="8" x2="56" y2="58" gradientUnits="userSpaceOnUse">
            <stop offset="0" stop-color="#FF7A3D" />
            <stop offset="1" stop-color="#FFB86B" />
          </linearGradient>
        </defs>
      )}
      <path d={LOGO_ARC} fill="none" stroke={paint} stroke-width={LOGO_ARC_WIDTH} stroke-linecap="round" />
      <path d={LOGO_HEAD} fill={paint} stroke={paint} stroke-width="1.6" stroke-linejoin="round" />
      <path d={LOGO_TRI_FRONT} fill={paint} stroke={paint} stroke-width="1.6" stroke-linejoin="round" />
      <path d={LOGO_TRI_BACK} fill={paint} stroke={paint} stroke-width="1.6" stroke-linejoin="round" opacity="0.55" />
    </svg>
  );
}

/**
 * GitHub 的标志（Octicons 的 mark-github）：只用在指向本项目源码仓库的链接上，不改形状、不改比例。
 * 是实心图形，不是 lucide 那样的线性图标（lucide 不收品牌标志）；颜色跟随文字（currentColor）。
 */
const GITHUB_MARK =
  'M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z';

export function GitHubMark({ size = 16, class: cls }: { size?: number; class?: string }) {
  return (
    <svg viewBox="0 0 16 16" width={size} height={size} class={cls} fill="currentColor" aria-hidden="true" focusable="false">
      <path d={GITHUB_MARK} />
    </svg>
  );
}

/** 字标：Rewind（正文字重）+ FS（主色加粗）。 */
export function Wordmark({ size = 20, children }: { size?: number; children?: ComponentChildren }) {
  return (
    <span class="wordmark" style={{ fontSize: `${size}px` }}>
      <LogoMark size={Math.round(size * 1.45)} />
      <span class="wordmark__text">
        Rewind<b>FS</b>
      </span>
      {children}
    </span>
  );
}

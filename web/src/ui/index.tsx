/** 通用组件（样式见 src/styles/ui.css）。各部分只从这里取按钮、面板、徽标，保证全站一致。 */
import type { ComponentChildren, JSX } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { Actor, OpKind } from '../api/types';
import { isLoginSession, kindClass, KIND_LABEL, loginLabel } from '../lib/format';

import { Ic } from './icons';

export { GitHubMark, Ic, LogoMark, Wordmark } from './icons';
export type { IconName } from './icons';

const cx = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(' ');
export { cx };

// ------------------------------------------------------------------ 按钮
type BtnVariant = 'default' | 'primary' | 'ghost' | 'danger' | 'ok';
type BtnSize = 'lg' | 'md' | 'sm' | 'xs';

export interface BtnProps extends Omit<JSX.HTMLAttributes<HTMLButtonElement>, 'size' | 'icon'> {
  variant?: BtnVariant;
  size?: BtnSize;
  /** 只有图标（正方形按钮）；此时必须给 aria-label 或 data-tip */
  iconOnly?: boolean;
  pulse?: boolean;
  disabled?: boolean;
  type?: 'button' | 'submit';
}

export function Btn({ variant = 'default', size = 'md', iconOnly, pulse, class: cls, children, type = 'button', ...rest }: BtnProps) {
  return (
    <button
      type={type}
      class={cx(
        'btn',
        variant !== 'default' && `btn--${variant}`,
        size !== 'md' && `btn--${size}`,
        iconOnly && 'btn--icon',
        cls as string,
      )}
      data-pulse={pulse ? '1' : undefined}
      {...rest}
    >
      {children}
    </button>
  );
}

/**
 * 两步确认：实时模式下，“恢复 / 撤销 / 回滚”这些按钮改的是用户真实的文件，第一次点只是“上膛”
 * （按钮变成确认字样），几秒内再点一次才执行；模拟驱动里不需要确认（`enabled = false`），一点就做。
 * 上膛状态用 `data-armed="1"` 暴露出来，样式与自动化脚本都读它。
 */
export function useConfirm(enabled: boolean, run: () => void, ms = 4500): { armed: boolean; onClick: () => void } {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const t = setTimeout(() => setArmed(false), ms);
    return () => clearTimeout(t);
  }, [armed, ms]);
  return {
    armed,
    onClick: () => {
      if (enabled && !armed) setArmed(true);
      else {
        setArmed(false);
        run();
      }
    },
  };
}

export interface ConfirmBtnProps extends Omit<BtnProps, 'onClick'> {
  /** 是否需要两步确认（实时模式为 true） */
  confirm: boolean;
  onConfirm: () => void;
  /** 上膛之后按钮上的字 */
  armedLabel?: ComponentChildren;
}

export function ConfirmBtn({ confirm, onConfirm, armedLabel = '再点一次确认', children, ...rest }: ConfirmBtnProps) {
  const c = useConfirm(confirm, onConfirm);
  return (
    <Btn {...rest} data-armed={c.armed ? '1' : undefined} aria-live="polite" onClick={c.onClick}>
      {c.armed ? armedLabel : children}
    </Btn>
  );
}

// ------------------------------------------------------------------ 面板
export interface PanelProps {
  id?: string;
  title?: ComponentChildren;
  icon?: ComponentChildren;
  tools?: ComponentChildren;
  /** 标题栏里紧跟标题的内容（如标签页） */
  head?: ComponentChildren;
  children?: ComponentChildren;
  class?: string;
  bodyClass?: string;
  /** 解说聚焦：橙色描边 + 外发光 */
  spot?: boolean;
  /** 'past' = 正在看历史（青色描边） */
  tone?: 'past';
  style?: JSX.CSSProperties;
  /** 内容整体换了一份（比如切了标签页）时换一个值：滚动位置回到顶部 */
  bodyKey?: string;
}

export function Panel({ id, title, icon, tools, head, children, class: cls, bodyClass, spot, tone, style, bodyKey }: PanelProps) {
  const body = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (body.current) body.current.scrollTop = 0;
  }, [bodyKey]);
  return (
    <section id={id} class={cx('panel', cls)} data-spot={spot ? '1' : undefined} data-tone={tone} style={style}>
      {(title || tools || head) && (
        <header class="panel__head">
          {title && (
            <h3 class="panel__title">
              {icon}
              {title}
            </h3>
          )}
          {head}
          {tools && <div class="panel__tools">{tools}</div>}
        </header>
      )}
      <div class={cx('panel__body', bodyClass)} ref={body}>
        {children}
      </div>
    </section>
  );
}

// ------------------------------------------------------------------ 徽标
type ChipTone = 'plain' | 'violet' | 'orange' | 'cyan' | 'green' | 'red' | 'yellow';

export function Chip({
  tone = 'plain',
  solid,
  children,
  class: cls,
  ...rest
}: { tone?: ChipTone; solid?: boolean; children?: ComponentChildren; class?: string } & JSX.HTMLAttributes<HTMLSpanElement>) {
  return (
    <span class={cx('chip', `chip--${tone}`, solid && 'chip--solid', cls)} {...rest}>
      {children}
    </span>
  );
}

/** 进程徽标：紫色 = 进程 / Actor。Actor 0 是 RewindFS 自己（橙色）。 */
export function ActorChip({ actor, onClick, showPid = true }: { actor: Actor | undefined; onClick?: () => void; showPid?: boolean }) {
  if (!actor) return <span class="chip chip--plain">?</span>;
  const system = actor.id === 0;
  // 真实挂载上 pid 为 0 的条目是一次登录，不是进程：不显示进程号
  const login = isLoginSession(actor);
  const body = (
    <>
      {system ? 'RewindFS' : login ? loginLabel(actor.comm) : actor.label && actor.label !== actor.comm ? `${actor.comm}·${actor.label}` : actor.comm}
      {!system && !login && showPid && <span style={{ opacity: 0.6 }}>{actor.pid}</span>}
    </>
  );
  const cls = cx('chip', system ? 'chip--orange' : actor.frozen ? 'chip--red' : 'chip--violet');
  const tip = system ? '由 RewindFS 自己执行（restore / undo）' : login ? `一次登录（不是进程）：${actor.cmdline || actor.comm}` : actor.cmdline || actor.comm;
  return onClick ? (
    <button type="button" class={cls} onClick={onClick} title={tip}>
      {body}
    </button>
  ) : (
    <span class={cls} title={tip}>
      {body}
    </span>
  );
}

export function Kind({ kind }: { kind: OpKind }) {
  return (
    <span class="kind" data-k={kindClass(kind)} title={KIND_LABEL[kind]}>
      {kind}
    </span>
  );
}

// ------------------------------------------------------------------ 分段控件 / 标签页
export interface Option<T extends string> {
  value: T;
  label: ComponentChildren;
  tip?: string;
  badge?: number;
}

export function Seg<T extends string>({
  value,
  options,
  onChange,
  label,
}: {
  value: T;
  options: Option<T>[];
  onChange: (v: T) => void;
  label: string;
}) {
  return (
    <div class="seg" role="group" aria-label={label}>
      {options.map((o) => (
        <button type="button" key={o.value} class="seg__item" aria-pressed={o.value === value} title={o.tip} onClick={() => onChange(o.value)}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Tabs<T extends string>({
  value,
  options,
  onChange,
  label,
}: {
  value: T;
  options: Option<T>[];
  onChange: (v: T) => void;
  label: string;
}) {
  return (
    <div class="tabs" role="tablist" aria-label={label}>
      {options.map((o) => (
        <button type="button" key={o.value} role="tab" class="tabs__tab" aria-selected={o.value === value} title={o.tip} onClick={() => onChange(o.value)}>
          {o.label}
          {!!o.badge && <span class="tabs__badge">{o.badge}</span>}
        </button>
      ))}
    </div>
  );
}

// ------------------------------------------------------------------ 展开块
/**
 * 默认收起的一块：一行摘要，点开才有内容。
 * 用来放“出自哪里、在什么条件下测的”这类按需查看的信息：它们不以小字常驻在页面上，但要找得到。
 * 内容只在展开之后才渲染，所以收起时页面的文字里没有它们；展开后用正文字号（.more__body）。
 * 可以由外面控制开合（open / onToggle），比如从别处的链接点开它。
 */
export function Disclosure({
  id,
  summary,
  children,
  class: cls,
  open,
  onToggle,
}: {
  id?: string;
  summary: ComponentChildren;
  children: ComponentChildren;
  class?: string;
  open?: boolean;
  onToggle?: (open: boolean) => void;
}) {
  const [inner, setInner] = useState(false);
  const isOpen = open ?? inner;
  return (
    <details
      class={cx('more', cls)}
      id={id}
      open={isOpen}
      onToggle={(e) => {
        const now = (e.currentTarget as HTMLDetailsElement).open;
        if (now === isOpen) return;
        setInner(now);
        onToggle?.(now);
      }}
    >
      <summary class="more__sum">
        <Ic.ChevronRight size={16} />
        <span>{summary}</span>
      </summary>
      {isOpen && <div class="more__body">{children}</div>}
    </details>
  );
}

/** 占位标记：真实数据 / 调研事实到位前必须醒目，替换后自动消失。 */
export function TodoFlag({ children }: { children: ComponentChildren }) {
  return <span class="todo-flag">{children}</span>;
}

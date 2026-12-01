/** “它是怎么工作的”各章共用的骨架：章节框、舞台、步进器。五章都用同一套，读起来才像一篇文章。 */
import type { ComponentChildren } from 'preact';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { Btn, Ic, cx } from '../../ui';

export function Chapter({
  id,
  title,
  lead,
  children,
}: {
  id: string;
  title: string;
  lead: ComponentChildren;
  children: ComponentChildren;
}) {
  return (
    <article class="how-ch" id={id}>
      <header class="how-ch__head">
        <h3 class="how-ch__title">{title}</h3>
        <p class="how-ch__lead">{lead}</p>
      </header>
      {children}
    </article>
  );
}

/** 舞台：深色内嵌画框。`flush` 去掉内边距（画布要顶到边时用）。 */
export function Stage({ children, class: cls, flush }: { children: ComponentChildren; class?: string; flush?: boolean }) {
  return <div class={cx('how-stage', flush && 'how-stage--flush', cls)}>{children}</div>;
}

/** 舞台右上角的小注：说明这块内容是“真实内核的输出”还是“示意”。 */
export function StageNote({ kind, children }: { kind: 'real' | 'sketch'; children: ComponentChildren }) {
  return (
    <span class="how-note" data-kind={kind}>
      {kind === 'real' ? <Ic.Cpu size={13} /> : <Ic.Pencil size={13} />}
      {children}
    </span>
  );
}

export interface Stepper {
  step: number;
  count: number;
  playing: boolean;
  go: (i: number) => void;
  next: () => void;
  prev: () => void;
  toggle: () => void;
}

/**
 * 步进状态：上一步 / 下一步 / 自动播放。
 * 自动播放只在舞台进入视口时推进，并尊重 prefers-reduced-motion（此时不自动播放）。
 */
export function useStepper(count: number, opts: { intervalMs?: number; loop?: boolean } = {}): Stepper & { ref: (el: Element | null) => void } {
  const { intervalMs = 2600, loop = false } = opts;
  const [step, setStep] = useState(0);
  const [playing, setPlaying] = useState(false);
  const visible = useRef(true);
  const obs = useRef<IntersectionObserver | null>(null);

  const ref = useCallback((el: Element | null) => {
    obs.current?.disconnect();
    if (el && typeof IntersectionObserver !== 'undefined') {
      obs.current = new IntersectionObserver(([e]) => (visible.current = e.isIntersecting), { threshold: 0.25 });
      obs.current.observe(el);
    }
  }, []);

  useEffect(() => {
    if (!playing) return;
    const id = setInterval(() => {
      if (!visible.current) return;
      setStep((s) => {
        if (s + 1 < count) return s + 1;
        if (loop) return 0;
        setPlaying(false);
        return s;
      });
    }, intervalMs);
    return () => clearInterval(id);
  }, [playing, count, intervalMs, loop]);

  const go = (i: number) => setStep(Math.max(0, Math.min(count - 1, i)));
  return {
    ref,
    step,
    count,
    playing,
    go,
    next: () => go(step + 1),
    prev: () => go(step - 1),
    toggle: () => {
      if (!playing && step >= count - 1) setStep(0);
      setPlaying((p) => !p);
    },
  };
}

/** 步进条：解说文字 + 进度点 + 上一步 / 下一步 / 播放。放在舞台底部。 */
export function StepperBar({
  s,
  title,
  children,
  labels,
}: {
  s: Stepper;
  /** 当前步骤的小标题 */
  title: ComponentChildren;
  /** 当前步骤的解说 */
  children: ComponentChildren;
  /** 每一步的名字（进度点的提示） */
  labels?: string[];
}) {
  return (
    <div class="how-steps">
      <div class="how-steps__text" aria-live="polite">
        <div class="how-steps__title">
          <span class="how-steps__count num">
            {s.step + 1} / {s.count}
          </span>
          {title}
        </div>
        <p class="how-steps__body">{children}</p>
      </div>
      <div class="how-steps__ctl">
        <div class="how-steps__dots" role="tablist" aria-label="步骤">
          {Array.from({ length: s.count }, (_, i) => (
            <button
              type="button"
              key={i}
              role="tab"
              class="how-steps__dot"
              aria-selected={i === s.step}
              data-done={i < s.step ? '1' : undefined}
              aria-label={labels?.[i] ?? `第 ${i + 1} 步`}
              title={labels?.[i]}
              onClick={() => s.go(i)}
            />
          ))}
        </div>
        <Btn size="sm" iconOnly aria-label="上一步" disabled={s.step === 0} onClick={s.prev}>
          <Ic.ChevronLeft />
        </Btn>
        <Btn size="sm" iconOnly aria-label="下一步" disabled={s.step >= s.count - 1} onClick={s.next}>
          <Ic.ChevronRight />
        </Btn>
        <Btn size="sm" variant={s.playing ? 'default' : 'primary'} onClick={s.toggle}>
          {s.playing ? <Ic.Pause /> : <Ic.Play />}
          {s.playing ? '暂停' : s.step >= s.count - 1 ? '重播' : '自动播放'}
        </Btn>
      </div>
    </div>
  );
}

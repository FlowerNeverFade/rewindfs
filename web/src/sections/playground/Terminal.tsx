/** 模拟终端的界面：滚动输出 + 一行输入。逻辑在 core/shell.ts 与 core/console.ts。 */
import './terminal.css';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { getConsole } from '../../core/console';
import type { Session } from '../../core/session';
import { Ic, Panel, cx } from '../../ui';
import { isSpot } from './state';

const SUGGEST_SIM = ['ls -la', 'rm -rf src', 'rewind restore src --at 10s', 'rewind log -n 8', 'cd /.rewind/at/5m/project', 'rewind status'];
const SUGGEST_LIVE = ['rewind status', 'rewind log -n 12', 'rewind actors', 'rewind guard status'];

export function Terminal({ session }: { session: Session }) {
  const con = getConsole(session);
  const scroller = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [histIdx, setHistIdx] = useState<number | null>(null);
  const [options, setOptions] = useState<string[]>([]);
  const draft = useRef('');

  const lines = con.lines.value;
  const value = con.input.value;
  const typing = con.typing.value;
  const busy = con.busy.value;
  const tick = con.tick.value;
  const past = con.shell.past;

  // 有新输出就滚到底
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [tick, value, options]);

  useEffect(() => setOptions([]), [tick]);

  const submit = () => {
    const cmd = con.input.value;
    con.input.value = '';
    setHistIdx(null);
    setOptions([]);
    if (cmd.trim()) void con.run(cmd);
    else con.print([...con.prompt()]);
  };

  const onKeyDown = async (e: KeyboardEvent) => {
    if (typing) {
      e.preventDefault();
      return;
    }
    const hist = con.shell.history;
    if (e.key === 'Enter') {
      e.preventDefault();
      submit();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (!hist.length) return;
      if (histIdx == null) draft.current = con.input.value;
      const i = histIdx == null ? hist.length - 1 : Math.max(0, histIdx - 1);
      setHistIdx(i);
      con.input.value = hist[i];
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (histIdx == null) return;
      const i = histIdx + 1;
      if (i >= hist.length) {
        setHistIdx(null);
        con.input.value = draft.current;
      } else {
        setHistIdx(i);
        con.input.value = hist[i];
      }
    } else if (e.key === 'Tab') {
      e.preventDefault();
      const r = await con.shell.complete(con.input.value);
      con.input.value = r.line;
      setOptions(r.options);
    } else if (e.key === 'l' && e.ctrlKey) {
      e.preventDefault();
      con.clear();
    } else if (e.key === 'c' && e.ctrlKey && !window.getSelection()?.toString()) {
      e.preventDefault();
      con.print([...con.prompt(), { t: con.input.value + '^C' }]);
      con.input.value = '';
      setHistIdx(null);
    } else if (e.key === 'u' && e.ctrlKey) {
      e.preventDefault();
      con.input.value = '';
    }
  };

  const focusInput = (e: MouseEvent) => {
    // 点终端空白处聚焦输入框；选中文字（准备复制）时不打扰
    if (window.getSelection()?.toString()) return;
    if ((e.target as HTMLElement).closest('button')) return;
    input.current?.focus({ preventScroll: true });
  };

  const prompt = con.prompt();
  return (
    <Panel
      id="pg-term"
      class={cx('pg-term', past && 'is-past')}
      spot={isSpot('term')}
      tone={past ? 'past' : undefined}
      icon={<Ic.Terminal />}
      title={session.sim ? '终端' : '控制台'}
      tools={
        <span class="pg-term__hint">
          <kbd>Tab</kbd> 补全 <kbd>↑</kbd> 历史 <kbd>Ctrl</kbd>+<kbd>L</kbd> 清屏
        </span>
      }
      bodyClass="pg-term__body"
    >
      <div class="pg-term__scroll" ref={scroller} onClick={focusInput}>
        <div class="pg-term__out" role="log" aria-label="终端输出">
          {lines.map((l) => (
            <div key={l.id} class={cx('pg-term__line', l.cls && `pg-term__line--${l.cls}`)}>
              {l.spans.length
                ? l.spans.map((sp, i) =>
                    sp.c ? (
                      <span key={i} class={sp.c.split(' ').map((c) => `t-${c}`).join(' ')}>
                        {sp.t}
                      </span>
                    ) : (
                      sp.t
                    ),
                  )
                : ' '}
            </div>
          ))}
        </div>
        {options.length > 0 && <div class="pg-term__line t-dim pg-term__opts">{options.join('   ')}</div>}
        <label class="pg-term__input" data-busy={busy ? '1' : undefined}>
          <span class="pg-term__prompt" aria-hidden="true">
            {prompt.map((sp, i) => (
              <span key={i} class={sp.c?.split(' ').map((c) => `t-${c}`).join(' ')}>
                {sp.t}
              </span>
            ))}
          </span>
          <input
            ref={input}
            type="text"
            value={value}
            readOnly={typing}
            spellcheck={false}
            autocomplete="off"
            autocapitalize="off"
            autocorrect="off"
            aria-label="终端输入"
            data-typing={typing ? '1' : undefined}
            onInput={(e) => {
              con.input.value = (e.target as HTMLInputElement).value;
              setHistIdx(null);
              setOptions([]);
            }}
            onKeyDown={onKeyDown}
          />
        </label>
      </div>
      <div class="pg-term__suggest">
        <span class="faint">试试</span>
        {(session.sim ? SUGGEST_SIM : SUGGEST_LIVE).map((cmd) => (
          <button
            type="button"
            key={cmd}
            class="pg-term__chip"
            disabled={typing}
            onClick={() => {
              con.input.value = cmd;
              input.current?.focus({ preventScroll: true });
            }}
          >
            {cmd}
          </button>
        ))}
      </div>
    </Panel>
  );
}

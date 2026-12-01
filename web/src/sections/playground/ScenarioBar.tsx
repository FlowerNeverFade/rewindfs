/** 驾驶舱顶部：三个一键场景 + 播放控制 + 分步解说。 */
import './scenariobar.css';
import type { ComponentChildren } from 'preact';
import type { Player, Scenario } from '../../core/player';
import type { Session } from '../../core/session';
import { fmtBytes, fmtRatio } from '../../lib/format';
import { Btn, Ic, cx, type IconName } from '../../ui';
import { SCENARIOS } from './scenarios';

/** 把解说里用反引号包住的片段渲染成等宽代码。 */
function rich(text: string): ComponentChildren {
  return text.split('`').map((part, i) =>
    i % 2 ? (
      <code key={i} class="code">
        {part}
      </code>
    ) : (
      part
    ),
  );
}

function StatStrip({ session }: { session: Session }) {
  const st = session.stats.value;
  if (!st) return null;
  return (
    <dl class="pg-sb__stats" title="右下角“存储”标签页里有详细数字">
      <div>
        <dt>版本</dt>
        <dd class="num">{st.versions_total}</dd>
      </div>
      <div>
        <dt>全部版本</dt>
        <dd class="num">{fmtBytes(st.logical_history_bytes)}</dd>
      </div>
      <div>
        <dt>实际占用</dt>
        <dd class="num">{fmtBytes(st.stored_bytes)}</dd>
      </div>
      <div data-accent="1">
        <dt>节省</dt>
        <dd class="num">{fmtRatio(st.overall_ratio)}</dd>
      </div>
    </dl>
  );
}

export function ScenarioBar({ session, player }: { session: Session; player: Player }) {
  const sc = player.scenario.value as Scenario | null;
  const idx = player.index.value;
  const phase = player.phase.value;
  const paused = player.paused.value;
  const vars = player.vars.value;
  const countdown = player.countdown.value;
  const active = sc != null && phase !== 'idle';
  const beat = active && idx >= 0 ? sc.beats[idx] : null;
  const done = phase === 'done';

  const body = beat ? (typeof beat.body === 'function' ? beat.body(vars as never) : beat.body) : '';

  return (
    <div class="pg-sb" data-active={active ? '1' : undefined}>
      <div class="pg-sb__row">
        <div class="pg-sb__picks" role="group" aria-label="一键场景">
          {SCENARIOS.map((s) => {
            const Icon = Ic[s.icon as IconName] ?? Ic.Play;
            const on = sc?.id === s.id && active;
            return (
              <button
                type="button"
                key={s.id}
                class={cx('pg-sb__pick', on && 'is-on')}
                data-scenario={s.id}
                aria-pressed={on}
                onClick={() => void player.start(s)}
                title={on ? '从头重播这个场景' : `播放：${s.blurb}`}
              >
                <span class="pg-sb__pick-icon">
                  <Icon size={18} />
                </span>
                <span class="pg-sb__pick-text">
                  <b>{s.name}</b>
                  <span>{s.blurb}</span>
                </span>
                {on && !done && (
                  <span class="pg-sb__pick-prog" aria-hidden="true">
                    <i style={{ width: `${((idx + 1) / s.beats.length) * 100}%` }} />
                  </span>
                )}
              </button>
            );
          })}
        </div>

        <div class="pg-sb__ctl">
          {active && !done && phase !== 'failed' && (
            <>
              <Btn size="sm" data-act="scenario-toggle" onClick={() => player.toggle()} aria-label={paused ? '继续播放' : '暂停'}>
                {paused ? <Ic.Play size={14} /> : <Ic.Pause size={14} />}
                {paused ? '继续' : '暂停'}
              </Btn>
              <Btn size="sm" data-act="scenario-step" onClick={() => player.step()} title="只演下一步，然后停住">
                <Ic.Step size={14} />
                下一步
              </Btn>
            </>
          )}
          <Btn size="sm" data-act="scenario-reset" onClick={() => void player.reset()} title="停止场景，把文件系统恢复成一开始的样子">
            <Ic.Reset size={14} />
            重置
          </Btn>
        </div>
        <StatStrip session={session} />
      </div>

      <div class="pg-sb__say" aria-live="polite">
        {phase === 'failed' ? (
          <>
            <span class="pg-sb__badge" data-tone="err">
              出错了
            </span>
            <p class="pg-sb__body">场景没有演完：{player.error.value}。点“重置”回到初始状态。</p>
          </>
        ) : beat ? (
          <>
            <span class="pg-sb__badge num">
              {idx + 1} / {sc!.beats.length}
            </span>
            <div class="pg-sb__text">
              <h4 class="pg-sb__title">{beat.title}</h4>
              <p class="pg-sb__body">{rich(body)}</p>
            </div>
            {phase === 'waiting' && beat.waitFor && (
              <span class="pg-sb__wait">
                <Ic.Pointer size={15} />
                点“{beat.waitFor.hint}”
                {countdown != null && <span class="faint num">（{countdown} 秒后替你点）</span>}
              </span>
            )}
            {done && (
              <span class="pg-sb__wait pg-sb__wait--done">
                <Ic.Check size={15} />
                演示结束，现在换你来——终端、时间轴都可以随便动
              </span>
            )}
          </>
        ) : phase === 'preparing' ? (
          <p class="pg-sb__body faint">正在把文件系统重置回初始工程…</p>
        ) : (
          <>
            <span class="pg-sb__badge" data-tone="idle">
              <Ic.Hand size={14} />
            </span>
            <p class="pg-sb__body">
              选上面的一个场景，看它出事，再看它被倒回去。或者直接动手：在终端里敲命令、拖动最下面的时间轴、点文件看它的每一个版本。弄乱了就点“重置”。
            </p>
          </>
        )}
      </div>
    </div>
  );
}

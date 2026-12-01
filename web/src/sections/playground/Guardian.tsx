/**
 * Guardian 面板：各进程的实时评分条、告警卡片（判定理由、涉及文件、样例路径）、一键回滚 / 放行。
 * 评分、阈值、判定理由全部来自内核（guardian.status / events / actors），这里只负责呈现。
 */
import './guardian.css';
import { useMemo } from 'preact/hooks';
import type { Actor, Alert, GuardMode } from '../../api/types';
import { getConsole } from '../../core/console';
import type { Session } from '../../core/session';
import { basename, fmtAgo } from '../../lib/format';
import { ActorChip, ConfirmBtn, Ic, Seg, cx } from '../../ui';
import { ui } from './state';

const MODE_TIP: Record<GuardMode, string> = {
  off: '关闭：不做检测',
  alert: '告警：只提示，不阻止',
  freeze: '冻结：判定后进程树的后续写入一律拒绝（EROFS）',
  rollback: '回滚：冻结并自动撤销它做的一切',
};

function ScoreBar({ score, threshold, frozen }: { score: number; threshold: number; frozen: boolean }) {
  const max = threshold * 1.5;
  const level = frozen || score >= threshold ? 'critical' : score >= threshold * 0.5 ? 'warning' : 'ok';
  return (
    <div class="pg-gd__bar" data-level={level} role="meter" aria-valuemin={0} aria-valuemax={max} aria-valuenow={Math.min(score, max)} aria-label="Guardian 评分">
      <i style={{ width: `${Math.min(100, (score / max) * 100)}%` }} />
      <b style={{ left: `${(threshold / max) * 100}%` }} title={`阈值 ${threshold}`} />
    </div>
  );
}

function AlertCard({ session, alert }: { session: Session; alert: Alert }) {
  const actors = session.actors.value;
  const now = session.now.value;
  const result = ui.rollbacks.value[alert.id];
  const con = getConsole(session);
  const actor = actors[alert.actor];
  const kids = session.subtree(alert.actor).length - 1;
  const real = !session.sim;
  // 被判定的进程属于哪个有名字的会话（rewind run --name）：沿父链找最近的那个
  let named: Actor | undefined;
  for (let cur: Actor | undefined = actor?.parent != null ? actors[actor.parent] : undefined, g = 0; cur && g < 32; cur = cur.parent != null ? actors[cur.parent] : undefined, g++) {
    // 模拟驱动里终端所在的 shell 也带着名字（alice）：它是“我”，不是一次 rewind run 会话
    if (cur.id === session.shellActor.value) break;
    if (cur.label != null) {
      named = cur;
      break;
    }
  }
  const stillFrozen = !!actor?.frozen || session.frozen.value.includes(alert.actor);
  // 内核的告警只有一个状态：回滚之后再放行，它就只剩 released 了。这条告警有没有被回滚过，
  // 要么是本页点的（result），要么从操作流里认：告警之后出现过一条针对这个进程的 undo。
  const undoTag = actor ? `actor:${actor.comm}[${actor.pid}]` : null;
  const wasRolledBack =
    alert.kind === 'ransomware' && (alert.state === 'rolled_back' || !!result || (undoTag != null && session.ops.value.some((o) => o.kind === 'undo' && o.seq > alert.last_seq && o.path === undoTag)));
  const shown: 'active' | 'saved' | 'released' = alert.state === 'active' ? 'active' : wasRolledBack ? 'saved' : 'released';
  const rollback = async () => {
    session.lastUndo.value = null;
    await con.run(`rewind guard rollback ${alert.id}`);
    const r = session.lastUndo.value as import('../../api/types').UndoResult | null;
    if (r) ui.rollbacks.value = { ...ui.rollbacks.value, [alert.id]: { restored: r.changes.length, skipped: r.conflicts.length } };
  };
  return (
    <article class="pg-gd__alert" data-state={shown === 'saved' ? 'rolled_back' : alert.state}>
      <header class="pg-gd__ahead">
        {shown === 'active' ? <Ic.ShieldAlert size={18} /> : shown === 'saved' ? <Ic.ShieldCheck size={18} /> : <Ic.Shield size={18} />}
        <div class="pg-gd__atitle">
          <b>{alert.kind === 'ransomware' ? '疑似勒索加密' : '批量删除（只提示）'}</b>
          <span class="num">
            告警 #{alert.id} · {fmtAgo(alert.time_ms, now)}
          </span>
        </div>
        {alert.state === 'active' ? (
          <div class="pg-gd__actions">
            <ConfirmBtn
              confirm={real}
              size="sm"
              variant="primary"
              pulse
              data-act="guard-rollback"
              data-alert={alert.id}
              onConfirm={() => void rollback()}
              armedLabel="再点一次：撤销它的全部改动"
            >
              <Ic.Rewind size={14} />
              一键回滚
            </ConfirmBtn>
            <ConfirmBtn
              confirm={real}
              size="sm"
              data-act="guard-release"
              onConfirm={() => void con.run(`rewind guard release ${alert.id}`)}
              armedLabel="再点一次：放行"
              title="这是误报：解除冻结，保留它的改动"
            >
              放行
            </ConfirmBtn>
          </div>
        ) : (
          <span class="pg-gd__state">{shown === 'saved' ? (stillFrozen ? '已回滚' : '已回滚 · 已解除冻结') : '已放行'}</span>
        )}
      </header>

      {shown === 'saved' ? (
        <div class="pg-gd__saved">
          {result && (
            <div class="pg-gd__zero" data-lost={result.skipped > 0 ? '1' : undefined}>
              <span class="pg-gd__zero-n">{result.skipped}</span>
              <span>丢失文件</span>
            </div>
          )}
          <p>
            {!result
              ? // 回滚不是在这个页面上点的（命令行、另一个页面，或刷新之前）：这里没有那次回滚的明细，不替它报数
                `这条告警已被回滚：它涉及的 ${alert.files} 个文件的改动已撤销。明细见操作流里的那条 undo。`
              : result.skipped > 0
                ? `${result.skipped} 个文件在被改写之后又被别的进程动过，没有自动恢复——它们的旧版本仍在版本列表里。其余文件已恢复。`
                : `${alert.files} 个被改写的文件已全部恢复到被攻击之前的版本（本次回滚共改回 ${result.restored} 处）。`}
            {stillFrozen ? ' 这棵进程树仍处于冻结状态，写不进任何东西。' : ' 冻结已解除。'}
          </p>
          {stillFrozen && (
            <ConfirmBtn
              confirm={real}
              size="xs"
              data-act="guard-release"
              onConfirm={() => void con.run(`rewind guard release ${alert.id}`)}
              armedLabel="再点一次：解除冻结"
              title="允许这棵进程树重新写入（已撤销的改动不会回来）"
            >
              解除冻结
            </ConfirmBtn>
          )}
        </div>
      ) : (
        <>
          <div class="pg-gd__who">
            {named && (
              <>
                <span class="faint">会话</span>
                <ActorChip actor={named} showPid={false} onClick={() => (ui.filterActor.value = named!.id)} />
              </>
            )}
            <ActorChip actor={actor} />
            {kids > 0 && <span class="faint">及 {kids} 个子进程</span>}
            {actor?.frozen && (
              <span class="pg-gd__frozen">
                <Ic.Snowflake size={12} />
                已冻结
              </span>
            )}
            <span class="pg-gd__score num">
              评分 <b>{alert.score.toFixed(1)}</b>
            </span>
            <span class="num">
              涉及 <b>{alert.files}</b> 个文件
            </span>
          </div>
          <ul class="pg-gd__reasons">
            {alert.reasons.map((r, i) => (
              <li key={i}>{r}</li>
            ))}
          </ul>
          {alert.sample_paths.length > 0 && (
            <div class="pg-gd__paths">
              {alert.sample_paths.slice(0, 6).map((p) => (
                <span key={p} class="code" title={p}>
                  {basename(p)}
                </span>
              ))}
              {alert.sample_paths.length > 6 && <span class="faint">…</span>}
            </div>
          )}
        </>
      )}
    </article>
  );
}

export function GuardianPane({ session }: { session: Session }) {
  const actors = session.actors.value;
  const alerts = session.alerts.value;
  const guard = session.guard.value;
  const threshold = guard?.config.threshold ?? 8;

  // 评分条：有告警的、被冻结的、当前评分最高的几个进程树
  const watched = useMemo(() => {
    const ids = new Set<number>();
    for (const a of alerts) if (a.state === 'active') ids.add(a.actor);
    // 子进程的分数已经计入作业的根，这里只列根（内核在 Actor.root 里给出；没有就沿父链找）
    const rootOf = (a: Actor): Actor => {
      let root = (a.root != null && a.root !== 0 && actors[a.root]) || a;
      if (root === a) for (let g = 0; g < 16 && root.parent != null && actors[root.parent]?.parent != null; g++) root = actors[root.parent];
      return root;
    };
    const roots = new Map<number, Actor>();
    for (const a of Object.values(actors)) {
      if (a.id === 0 || !(a.score > 0.05 || a.frozen)) continue;
      const r = rootOf(a);
      roots.set(r.id, r);
    }
    // M2.3 起证据沿“作业 → 启动它的作业 → …”向外累计：里层的作业还没触发时，外层（比如你自己的 shell）带着同一批证据、
    // 显示同样的评分。那不是另一个嫌疑人 —— 只要它下面有一个作业的评分不低于它，就只列里层的那个。
    // 外层的评分更高（证据分散在好几个里层作业上，要在外层才汇得齐）时才列出外层。
    const under = (inner: Actor, outer: Actor) => {
      for (let cur = inner.parent != null ? actors[inner.parent] : undefined, g = 0; cur && g < 64; cur = cur.parent != null ? actors[cur.parent] : undefined, g++) {
        if (cur.id === outer.id) return true;
      }
      return false;
    };
    const list = [...roots.values()].filter((r) => r.frozen || ids.has(r.id) || ![...roots.values()].some((c) => c.id !== r.id && c.score >= r.score - 0.01 && under(c, r)));
    for (const r of list.sort((x, y) => y.score - x.score)) {
      ids.add(r.id);
      if (ids.size >= 4) break;
    }
    return [...ids].map((id) => actors[id]).filter(Boolean);
  }, [actors, alerts]);

  const shown = alerts.slice().reverse().slice(0, 4);
  const setMode = async (mode: GuardMode) => {
    await session.call('guardian.config', { mode });
    await session.refreshGuard();
  };

  return (
    <div class="pg-gd">
      <div class="pg-gd__top">
        <span class="pg-gd__label">发现异常时</span>
        <Seg
          label="Guardian 模式"
          value={guard?.mode ?? 'freeze'}
          onChange={(m) => void setMode(m)}
          options={[
            { value: 'alert', label: '只告警', tip: MODE_TIP.alert },
            { value: 'freeze', label: '冻结', tip: MODE_TIP.freeze },
            { value: 'rollback', label: '自动回滚', tip: MODE_TIP.rollback },
            { value: 'off', label: '关闭', tip: MODE_TIP.off },
          ]}
        />
      </div>

      <div class="pg-gd__scores">
        {watched.length === 0 ? (
          <div class="pg-gd__calm">
            <Ic.ShieldCheck size={18} />
            <div>
              <b>一切正常</b>
              <span>
                正在看每一次写入：新内容的熵、与旧版本还剩多少相同、短时间内改写了多少文件。
                {guard && (
                  <>
                    {' '}
                    评分达到 <b class="num">{guard.config.threshold}</b> 且涉及不少于 <b class="num">{guard.config.min_files}</b> 个文件时触发。
                  </>
                )}
              </span>
            </div>
          </div>
        ) : (
          watched.map((a) => (
            <div key={a.id} class={cx('pg-gd__proc', a.frozen && 'is-frozen')}>
              <div class="pg-gd__procline">
                <ActorChip actor={a} onClick={() => (ui.filterActor.value = a.id)} />
                {a.frozen && (
                  <span class="pg-gd__frozen">
                    <Ic.Snowflake size={12} />
                    已冻结
                  </span>
                )}
                <span class="pg-gd__num num">
                  {a.score.toFixed(1)}
                  <span class="faint"> / {threshold}</span>
                </span>
              </div>
              <ScoreBar score={a.score} threshold={threshold} frozen={a.frozen} />
            </div>
          ))
        )}
      </div>

      <div class="pg-gd__alerts">
        {shown.map((a) => (
          <AlertCard key={a.id} session={session} alert={a} />
        ))}
      </div>
    </div>
  );
}

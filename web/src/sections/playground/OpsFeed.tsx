/**
 * 操作流（审计日志）：谁、何时、对哪个路径做了什么、写了多少字节、熵与共享率。
 * 可按进程 / 路径 / 类型过滤；点一行把时间轴游标移到那一刻；每个进程旁有“撤销它做的一切”。
 */
import './ops.css';
import { useMemo, useRef, useLayoutEffect } from 'preact/hooks';
import type { Actor, Op } from '../../api/types';
import { getConsole } from '../../core/console';
import type { Session } from '../../core/session';
import { fmtBytes, fmtClock, isLoginSession, kindClass, KIND_CLASS_LABEL, loginLabel, type KindClass } from '../../lib/format';
import { ActorChip, Btn, ConfirmBtn, Ic, Kind, Panel, cx } from '../../ui';
import { derive, isSpot, ui } from './state';

const MAX_ROWS = 260;
const KINDS: KindClass[] = ['create', 'write', 'rename', 'delete', 'rewind'];

function depthOf(actors: Record<number, Actor>, id: number): number {
  let d = 0;
  for (let cur = actors[id]; cur?.parent != null && d < 6; cur = actors[cur.parent]) d++;
  return d;
}

export function OpsFeed({ session }: { session: Session }) {
  const ops = session.ops.value;
  const actors = session.actors.value;
  const at = session.at.value;
  const past = session.isPast.value;
  const fActor = ui.filterActor.value;
  const fPath = ui.filterPath.value.trim();
  const fKind = ui.filterKind.value;
  const { lanes } = derive(session).lanes.value;
  const scroller = useRef<HTMLDivElement>(null);

  const subtree = useMemo(() => (fActor != null ? new Set(session.subtree(fActor)) : null), [fActor, actors]);
  const { rows, total } = useMemo(() => {
    const out: Op[] = [];
    let total = 0;
    for (let i = ops.length - 1; i >= 0; i--) {
      const op = ops[i];
      if (subtree && !subtree.has(op.actor)) continue;
      if (fKind !== 'all' && kindClass(op.kind) !== fKind) continue;
      if (fPath && !op.path.includes(fPath) && !(op.path2 ?? '').includes(fPath)) continue;
      total++;
      if (out.length < MAX_ROWS) out.push(op);
    }
    return { rows: out, total };
  }, [ops, subtree, fKind, fPath]);

  // 游标在过去时，把“那一刻”滚进视野
  useLayoutEffect(() => {
    if (!past) return;
    const el = scroller.current?.querySelector<HTMLElement>('[data-cursor="1"]');
    el?.scrollIntoView({ block: 'nearest' });
  }, [at, past]);

  // 可以单独追责的进程：有自己轨道的进程树 + 当前过滤的进程
  const candidates = useMemo(() => {
    const ids = new Set(lanes.filter((l) => l.id > 0).map((l) => l.id));
    if (fActor != null) ids.add(fActor);
    return [...ids].map((id) => actors[id]).filter(Boolean);
  }, [lanes, fActor, actors]);

  // 下拉框里的进程：自己做过操作的，加上进程树的根（它自己可能一个操作都没做，全是子进程做的）和当前选中的
  const options = useMemo(() => {
    const keep = new Set<number>(candidates.map((a) => a.id));
    for (const a of Object.values(actors)) if (a.id !== 0 && a.ops > 0) keep.add(a.id);
    return [...keep].map((id) => actors[id]).filter(Boolean).sort((a, b) => a.pid - b.pid);
  }, [actors, candidates]);

  const filtering = fActor != null || fKind !== 'all' || fPath !== '';
  // 实时模式下只载入最近的一段历史
  const truncated = !session.sim && ops.length > 0 && ops[0].seq > (session.info.value?.horizon_seq ?? 0) + 1;
  const target = fActor != null ? actors[fActor] : undefined;
  // 真实系统里进程号会被重复使用，所以实时模式下按内核的编号指定（与 rewind run 结束时给出的提示一致）
  const undo = (a: Actor) => void getConsole(session).run(`rewind undo --actor ${session.sim ? a.pid : `id:${a.id}`}`);

  let cursorMarked = false;
  return (
    <Panel
      id="pg-ops"
      class="pg-ops"
      spot={isSpot('ops')}
      icon={<Ic.Activity />}
      title="操作流"
      tools={
        <>
          <span class="pg-ops__total num" title={truncated ? `只载入了最近 ${ops.length} 个操作（@${ops[0].seq} 之后）；更早的可以在控制台用 rewind log 查` : undefined}>
            {filtering ? `${total} / ${ops.length}` : truncated ? `最近 ${ops.length} 个 · 共 ${session.head.value}` : `${ops.length} 个操作`}
          </span>
          {filtering && (
            <Btn
              size="xs"
              onClick={() => {
                ui.filterActor.value = null;
                ui.filterKind.value = 'all';
                ui.filterPath.value = '';
              }}
            >
              <Ic.X size={12} />
              清除过滤
            </Btn>
          )}
        </>
      }
      bodyClass="pg-ops__body"
    >
      <div class="pg-ops__filters">
        <select
          class="field"
          aria-label="按进程过滤"
          value={fActor == null ? '' : String(fActor)}
          onChange={(e) => {
            const v = (e.target as HTMLSelectElement).value;
            ui.filterActor.value = v === '' ? null : +v;
          }}
        >
          <option value="">全部进程</option>
          {options.map((a) => (
            <option key={a.id} value={a.id}>
              {isLoginSession(a) ? loginLabel(a.comm) : `${a.comm}${a.label ? `（${a.label}）` : ''} · ${a.pid}`}
            </option>
          ))}
        </select>
        <select class="field" aria-label="按类型过滤" value={fKind} onChange={(e) => (ui.filterKind.value = (e.target as HTMLSelectElement).value as 'all')}>
          <option value="all">全部类型</option>
          {KINDS.map((k) => (
            <option key={k} value={k}>
              {KIND_CLASS_LABEL[k]}
            </option>
          ))}
        </select>
        <input
          class="field pg-ops__path"
          type="search"
          placeholder="路径包含…"
          aria-label="按路径过滤"
          value={ui.filterPath.value}
          onInput={(e) => (ui.filterPath.value = (e.target as HTMLInputElement).value)}
        />
      </div>

      {candidates.length > 0 && (
        <div class="pg-ops__actors">
          {candidates.map((a) => {
            const n = session.subtree(a.id).reduce((sum, id) => sum + (actors[id]?.ops ?? 0), 0);
            return (
              <div key={a.id} class={cx('pg-ops__actor', target?.id === a.id && 'is-active')} data-frozen={a.frozen ? '1' : undefined}>
                <ActorChip actor={a} onClick={() => (ui.filterActor.value = ui.filterActor.value === a.id ? null : a.id)} />
                <span class="faint num">{n} 个操作</span>
                {a.frozen && (
                  <span class="pg-ops__frozen">
                    <Ic.Snowflake size={12} />
                    已冻结
                  </span>
                )}
                <ConfirmBtn
                  confirm={!session.sim}
                  size="xs"
                  variant="primary"
                  data-act="undo-actor"
                  data-pid={a.pid}
                  disabled={n === 0}
                  onConfirm={() => undo(a)}
                  armedLabel="再点一次：撤销"
                >
                  <Ic.Undo size={12} />
                  撤销它做的一切
                </ConfirmBtn>
              </div>
            );
          })}
        </div>
      )}

      <div class="pg-ops__list" ref={scroller} role="list" aria-label="操作列表">
        {rows.length === 0 && <div class="empty">{filtering ? '没有符合条件的操作' : '还没有任何操作'}</div>}
        {rows.map((op) => {
          const future = op.seq > at;
          const isCursor = !future && !cursorMarked && past;
          if (isCursor) cursorMarked = true;
          const a = actors[op.actor];
          const denied = op.flags.includes('denied');
          const suspicious = op.flags.includes('suspicious');
          const hot = op.entropy != null && op.entropy >= 7.2;
          return (
            <button
              type="button"
              role="listitem"
              key={op.seq}
              class={cx('pg-ops__row', future && 'is-future', isCursor && 'is-cursor')}
              data-cursor={isCursor ? '1' : undefined}
              data-flag={denied ? 'denied' : suspicious ? 'suspicious' : undefined}
              title="把时间轴游标移到这一刻"
              onClick={() => session.setView(op.seq)}
            >
              <span class="pg-ops__seq num">@{op.seq}</span>
              <span class="pg-ops__time num">{fmtClock(op.time_ms)}</span>
              <span class="pg-ops__who" style={{ paddingLeft: `${Math.max(0, depthOf(actors, op.actor) - 1) * 9}px` }}>
                <ActorChip actor={a} />
              </span>
              <Kind kind={op.kind} />
              <span class="pg-ops__pathcell" data-plain={op.kind === 'undo' || op.kind === 'tag' ? '1' : undefined} title={op.path + (op.path2 ? ` → ${op.path2}` : '')}>
                <bdi>
                  {/* undo 的 path 是 "actor:<命令>[<pid>]"：它不是路径，去掉前缀，按普通文字从右边截断 */}
                  {op.kind === 'undo' ? op.path.replace(/^actor:/, '') : op.path}
                  {op.kind === 'rename' && op.path2 && <span class="faint"> → {op.path2.slice(op.path2.lastIndexOf('/') + 1)}</span>}
                  {(op.kind === 'restore' || op.kind === 'undo') && op.path2 && <span class="faint"> {op.path2}</span>}
                </bdi>
              </span>
              <span class="pg-ops__nums num">
                {denied ? (
                  <span class="pg-ops__tag" data-t="denied">
                    已拒绝 EROFS
                  </span>
                ) : op.kind === 'write' ? (
                  <>
                    <span>+{fmtBytes(op.bytes, 0)}</span>
                    {op.entropy != null && (
                      <span class={cx(hot && 'pg-ops__hot')} title="新内容的香农熵（bit/byte）；接近 8 说明像密文或压缩数据">
                        熵 {op.entropy.toFixed(1)}
                      </span>
                    )}
                    {op.shared != null && (
                      <span class={cx(op.shared < 0.1 && hot && 'pg-ops__hot')} title="与上一版本共享的内容比例">
                        共享 {(op.shared * 100).toFixed(0)}%
                      </span>
                    )}
                    {suspicious && (
                      <span class="pg-ops__tag" data-t="suspicious">
                        可疑
                      </span>
                    )}
                  </>
                ) : suspicious ? (
                  <span class="pg-ops__tag" data-t="suspicious">
                    可疑
                  </span>
                ) : null}
              </span>
            </button>
          );
        })}
        {total > rows.length && <div class="pg-ops__more">只显示最近 {rows.length} 条；用上面的过滤器缩小范围</div>}
      </div>
    </Panel>
  );
}

/** 驾驶舱各面板共享的界面状态（与内核无关的那部分）。 */
import { computed, signal } from '@preact/signals';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { KindClass } from '../../lib/format';
import type { Op } from '../../api/types';
import { computeLanes } from '../../core/lanes';
import { describe, type Session } from '../../core/session';

export type PanelId = 'tree' | 'term' | 'viewer' | 'ops' | 'guard' | 'storage' | 'timeline';

export const ui = {
  /** 右下角的标签页 */
  rightTab: signal<'guard' | 'storage' | 'latency'>('guard'),
  viewerTab: signal<'content' | 'diff'>('content'),
  /** 差异视图的基准：上一版本 / 现在 / 指定 seq */
  diffBase: signal<'prev' | 'head' | number>('prev'),
  filterActor: signal<number | null>(null),
  filterPath: signal(''),
  filterKind: signal<'all' | KindClass>('all'),
  /** 场景解说正在聚焦的面板 */
  spot: signal<PanelId[]>([]),
  /** 目录的展开状态（未记录的按默认深度处理） */
  expanded: signal<Record<string, boolean>>({}),
  /** 时间轴显示范围：0 = 全部，否则只看最近 N 个操作 */
  zoom: signal(0),
  /** 一键回滚的结果：alert id → 恢复 / 未能恢复的文件数 */
  rollbacks: signal<Record<number, { restored: number; skipped: number }>>({}),
};

export function resetUi() {
  ui.rightTab.value = 'guard';
  ui.viewerTab.value = 'content';
  ui.diffBase.value = 'prev';
  ui.filterActor.value = null;
  ui.filterPath.value = '';
  ui.filterKind.value = 'all';
  ui.spot.value = [];
  ui.expanded.value = {};
  ui.zoom.value = 0;
  ui.rollbacks.value = {};
}

export const isSpot = (id: PanelId) => ui.spot.value.includes(id);

/** 由会话状态派生、多个面板共用的数据。每个 Session 只算一份。 */
export interface Derived {
  lanes: ReturnType<typeof computed<ReturnType<typeof computeLanes>>>;
  /** 最近一次写入被判为可疑、且之后没有被恢复的 inode */
  tainted: ReturnType<typeof computed<Set<number>>>;
}

const derivedCache = new WeakMap<Session, Derived>();

export function derive(session: Session): Derived {
  let d = derivedCache.get(session);
  if (d) return d;
  d = {
    lanes: computed(() =>
      computeLanes(
        session.actors.value,
        session.ops.value,
        session.alerts.value,
        session.sim ? { self: session.shellActor.value || undefined } : { daemonPid: session.info.value?.pid ?? -1, restLabel: '其它进程', allLabel: '全部进程', jobLanes: false },
      ),
    ),
    tainted: computed(() => {
      const bad = new Set<number>();
      let lastRewind = 0;
      const ops = session.ops.value;
      for (const op of ops) {
        if (op.kind === 'restore' || op.kind === 'undo') lastRewind = op.seq;
        else if (op.kind === 'write') {
          if (op.flags.includes('suspicious')) bad.add(op.ino);
          else bad.delete(op.ino);
        }
      }
      // 一次倒带之后：只保留倒带之后才被污染的
      if (lastRewind) {
        const after = new Set<number>();
        for (const op of ops) if (op.seq > lastRewind && op.kind === 'write' && op.flags.includes('suspicious')) after.add(op.ino);
        return after;
      }
      return bad;
    }),
  };
  derivedCache.set(session, d);
  return d;
}

/** 取数：依赖变化时重新请求；旧请求的结果自动丢弃；新结果到来前保留上一份（不闪烁）。 */
export function useQuery<T>(fn: () => Promise<T>, deps: unknown[]): { data: T | undefined; error: string | null; loading: boolean } {
  const [state, setState] = useState<{ data: T | undefined; error: string | null; loading: boolean }>({ data: undefined, error: null, loading: true });
  const token = useRef(0);
  useEffect(() => {
    const mine = ++token.current;
    fn().then(
      (data) => mine === token.current && setState({ data, error: null, loading: false }),
      (e) => mine === token.current && setState({ data: undefined, error: describe(e), loading: false }),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  return state;
}

/** 操作所涉及的全部路径（改名有两个）。 */
export function opPaths(op: Op): string[] {
  return op.kind === 'rename' && op.path2 ? [op.path, op.path2] : [op.path];
}

/**
 * 文件树：显示时间轴所选时刻的目录树。
 * 游标在过去时，与“现在”逐项比较：绿 = 那时有、现在没有（恢复会找回），黄 = 内容与现在不同，
 * 红删除线 = 那时还没有（恢复会移除）。游标在现在时，刚发生的改动会闪一下，被删除的条目停留片刻再消失。
 */
import './tree.css';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { Seq, TreeEntry } from '../../api/types';
import type { Session } from '../../core/session';
import { fmtBytes, joinPath } from '../../lib/format';
import { Ic, Panel, cx } from '../../ui';
import { derive, isSpot, ui, useQuery } from './state';

interface Row {
  path: string;
  name: string;
  depth: number;
  entry: TreeEntry;
  open: boolean;
  /** 过去视图：相对现在的状态；现在视图：ghost = 刚被删除 */
  status?: 'added' | 'modified' | 'deleted' | 'ghost';
  flash?: 'create' | 'write';
  tainted?: boolean;
}

const MAX_ROWS = 600;
const GHOST_MS = 2600;
const FLASH_MS = 1400;

function defaultOpen(path: string, depth: number): boolean {
  return depth <= 1 && !/\/(node_modules|target|\.git)$/.test(path);
}

export function FileTree({ session }: { session: Session }) {
  const at = session.at.value;
  const past = session.isPast.value;
  const rev = session.rev.value;
  const head = session.head.value;
  const expanded = ui.expanded.value;
  const selected = session.selected.value;
  const tainted = derive(session).tainted.value;

  const isOpen = (path: string, depth: number) => expanded[path] ?? defaultOpen(path, depth);

  const { data, error } = useQuery(async () => {
    const rows: Row[] = [];
    const compare: Seq | undefined = past ? head : undefined;
    const walk = async (dir: string, depth: number) => {
      const { entries } = await session.call('tree', { path: dir, at, compare });
      entries.sort((a, b) => Number(b.attr.kind === 'dir') - Number(a.attr.kind === 'dir') || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const entry of entries) {
        if (rows.length >= MAX_ROWS) return;
        const path = joinPath(dir, entry.name);
        const dirLike = entry.attr.kind === 'dir';
        const open = dirLike && isOpen(path, depth);
        rows.push({ path, name: entry.name, depth, entry, open, status: entry.status && entry.status !== 'same' ? entry.status : undefined });
        // “那时还没有”的目录在所看的时刻并不存在，不再往下展开
        if (open && entry.status !== 'deleted') await walk(path, depth + 1);
      }
    };
    await walk('/', 0);
    return { rows, at, past };
  }, [at, past, rev, expanded, past ? head : 0]);

  // 现在视图：新出现 / 被改写的条目闪一下，被删除的条目作为“幽灵”停留片刻
  const prev = useRef<{ rows: Row[]; epoch: number } | null>(null);
  const [fx, setFx] = useState<{ ghosts: Map<string, { row: Row; after: string | null; until: number }>; flashes: Map<string, { kind: 'create' | 'write'; until: number }> }>({
    ghosts: new Map(),
    flashes: new Map(),
  });
  useEffect(() => {
    if (!data) return;
    const epoch = session.epoch.value;
    const before = prev.current;
    prev.current = { rows: data.rows, epoch };
    if (data.past || !before || before.epoch !== epoch) {
      if (fx.ghosts.size || fx.flashes.size) setFx({ ghosts: new Map(), flashes: new Map() });
      return;
    }
    const now = Date.now();
    const cur = new Map(data.rows.map((r) => [r.path, r]));
    const old = new Map(before.rows.map((r) => [r.path, r]));
    const ghosts = new Map([...fx.ghosts].filter(([p, g]) => g.until > now && !cur.has(p)));
    const flashes = new Map([...fx.flashes].filter(([, f]) => f.until > now));
    let changed = ghosts.size !== fx.ghosts.size || flashes.size !== fx.flashes.size;
    let lastAlive: string | null = null;
    for (const r of before.rows) {
      if (cur.has(r.path)) lastAlive = r.path;
      else if (!ghosts.has(r.path) && ghosts.size < 80) {
        ghosts.set(r.path, { row: r, after: lastAlive, until: now + GHOST_MS });
        changed = true;
      }
    }
    for (const r of data.rows) {
      const o = old.get(r.path);
      if (!o) {
        // 父目录刚展开时出现的子项不算“新建”
        const parent = r.path.slice(0, r.path.lastIndexOf('/')) || '/';
        const parentWasOpen = parent === '/' || old.get(parent)?.open;
        if (parentWasOpen) {
          flashes.set(r.path, { kind: 'create', until: now + FLASH_MS });
          changed = true;
        }
      } else if (r.entry.attr.kind !== 'dir' && (o.entry.attr.versions !== r.entry.attr.versions || o.entry.attr.mtime_ms !== r.entry.attr.mtime_ms)) {
        flashes.set(r.path, { kind: 'write', until: now + FLASH_MS });
        changed = true;
      }
    }
    if (changed) setFx({ ghosts, flashes });
  }, [data]);
  useEffect(() => {
    if (!fx.ghosts.size && !fx.flashes.size) return;
    const next = Math.min(...[...fx.ghosts.values()].map((g) => g.until), ...[...fx.flashes.values()].map((f) => f.until));
    const id = setTimeout(() => {
      const now = Date.now();
      setFx({
        ghosts: new Map([...fx.ghosts].filter(([, g]) => g.until > now)),
        flashes: new Map([...fx.flashes].filter(([, f]) => f.until > now)),
      });
    }, Math.max(30, next - Date.now() + 20));
    return () => clearTimeout(id);
  }, [fx]);

  const rows = useMemo(() => {
    if (!data) return [];
    const out: Row[] = [];
    const ghostsAfter = new Map<string | null, Row[]>();
    if (!data.past) {
      for (const g of fx.ghosts.values()) ghostsAfter.set(g.after, [...(ghostsAfter.get(g.after) ?? []), { ...g.row, status: 'ghost', open: false }]);
    }
    out.push(...(ghostsAfter.get(null) ?? []));
    for (const r of data.rows) {
      const f = !data.past ? fx.flashes.get(r.path) : undefined;
      out.push({ ...r, flash: f?.kind, tainted: !data.past && tainted.has(r.entry.attr.ino) });
      const gs = ghostsAfter.get(r.path);
      if (gs) out.push(...gs);
    }
    return out;
  }, [data, fx, tainted]);

  const counts = useMemo(() => {
    const c = { added: 0, modified: 0, deleted: 0 };
    for (const r of data?.rows ?? []) if (r.entry.attr.kind !== 'dir' && r.status && r.status !== 'ghost') c[r.status]++;
    return c;
  }, [data]);

  const toggle = (r: Row) => {
    ui.expanded.value = { ...ui.expanded.value, [r.path]: !r.open };
  };
  const activate = (r: Row) => {
    if (r.status === 'ghost') return;
    if (r.entry.attr.kind === 'dir') toggle(r);
    else session.selected.value = { path: r.path, ino: r.entry.attr.ino };
  };
  const onKey = (e: KeyboardEvent, i: number) => {
    const move = (j: number) => (e.currentTarget as HTMLElement).parentElement?.querySelectorAll<HTMLElement>('.pg-tree__row')[j]?.focus();
    const r = rows[i];
    if (e.key === 'ArrowDown') move(i + 1);
    else if (e.key === 'ArrowUp') move(i - 1);
    else if (e.key === 'ArrowRight' && r.entry.attr.kind === 'dir' && !r.open) toggle(r);
    else if (e.key === 'ArrowLeft' && r.entry.attr.kind === 'dir' && r.open) toggle(r);
    else if (e.key === 'Enter' || e.key === ' ') activate(r);
    else return;
    e.preventDefault();
  };

  const stats = session.stats.value;
  return (
    <Panel
      id="pg-tree"
      class="pg-tree"
      spot={isSpot('tree')}
      tone={past ? 'past' : undefined}
      icon={<Ic.FolderTree />}
      title="文件"
      tools={
        past ? (
          <span class="pg-tree__at">
            <Ic.History size={13} />
            seq {at}
          </span>
        ) : (
          stats && <span class="pg-tree__count num">{stats.files_live} 个文件</span>
        )
      }
      bodyClass="pg-tree__body"
    >
      {past && (
        <ul class="pg-tree__legend">
          <li data-s="added" title="这一刻有、现在没有：恢复到这一刻会把它找回来">
            <i />
            现在已不存在 <b class="num">{counts.added}</b>
          </li>
          <li data-s="modified" title="内容与现在不同：恢复会改回这一刻的内容">
            <i />
            与现在不同 <b class="num">{counts.modified}</b>
          </li>
          <li data-s="deleted" title="这一刻还没有它：恢复到这一刻会把它移除">
            <i />
            那时还没有 <b class="num">{counts.deleted}</b>
          </li>
        </ul>
      )}
      {error && <div class="empty">{error}</div>}
      <div class="pg-tree__list" role="tree" aria-label={past ? `seq ${at} 时的文件树` : '文件树'}>
        {rows.map((r, i) => {
          const dir = r.entry.attr.kind === 'dir';
          const sel = !dir && selected != null && (selected.ino === r.entry.attr.ino || selected.path === r.path);
          return (
            <div
              key={(r.status === 'ghost' ? 'g:' : '') + r.path}
              class={cx('pg-tree__row', sel && 'is-selected')}
              role="treeitem"
              tabIndex={sel || (i === 0 && !selected) ? 0 : -1}
              aria-expanded={dir ? r.open : undefined}
              aria-selected={sel}
              aria-level={r.depth + 1}
              data-status={r.status}
              data-flash={r.flash}
              data-tainted={r.tainted ? '1' : undefined}
              data-path={r.path}
              style={{ paddingLeft: `${8 + r.depth * 15}px` }}
              onClick={() => activate(r)}
              onKeyDown={(e) => onKey(e, i)}
            >
              <span class="pg-tree__twist">{dir && (r.open ? <Ic.ChevronDown size={13} /> : <Ic.ChevronRight size={13} />)}</span>
              <span class="pg-tree__icon">
                {dir ? r.open ? <Ic.FolderOpen size={15} /> : <Ic.Folder size={15} /> : r.tainted ? <Ic.FileLock size={15} /> : <Ic.File size={15} />}
              </span>
              <span class="pg-tree__name">{r.name}</span>
              {!dir && r.entry.attr.versions > 1 && r.status !== 'ghost' && (
                <span class="pg-tree__ver num" title={`${r.entry.attr.versions} 个版本`}>
                  {r.entry.attr.versions}
                </span>
              )}
              {!dir && <span class="pg-tree__size num">{fmtBytes(r.entry.attr.size, 0)}</span>}
            </div>
          );
        })}
        {data && rows.length === 0 && <div class="empty">{past ? '这一刻文件系统还是空的' : '空的。在终端里 mkdir、echo > 试试'}</div>}
      </div>
    </Panel>
  );
}

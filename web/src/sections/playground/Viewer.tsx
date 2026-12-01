/**
 * 文件查看器：内容预览、版本列表、任意两个版本的行级 diff（diff 在前端做）、恢复到此版本。
 * 用 inode 认文件：改名之后还是同一条版本链。
 */
import './viewer.css';
import { useMemo } from 'preact/hooks';
import type { Seq, VersionInfo } from '../../api/types';
import { getConsole } from '../../core/console';
import type { Session } from '../../core/session';
import { fromBase64 } from '../../lib/bytes';
import { diffLines, toHunks } from '../../lib/diff';
import { basename, fmtAgo, fmtBytes, fmtClock, kindClass, shq } from '../../lib/format';
import { ActorChip, Btn, Chip, ConfirmBtn, Ic, Kind, Panel, Tabs, cx } from '../../ui';
import { isSpot, ui, useQuery } from './state';

interface Content {
  exists: boolean;
  text: string | null;
  bytes: Uint8Array | null;
  size: number;
  truncated: boolean;
  path: string;
}

async function load(session: Session, ino: number, fallbackPath: string, seq: Seq, versions: VersionInfo[]): Promise<Content> {
  // 这个 inode 在 seq 时刻是否存在
  let v: VersionInfo | undefined;
  for (const x of versions) if (x.seq <= seq) v = x;
  if (!v || !v.exists) return { exists: false, text: null, bytes: null, size: 0, truncated: false, path: fallbackPath };
  // 它那时叫什么：先试已知路径，对不上（被改过名）再从操作记录里找
  const candidates = [fallbackPath];
  for (const op of session.ops.value) {
    if (op.ino !== ino || op.seq > seq) continue;
    if (op.kind === 'rename' && op.path2) candidates.unshift(op.path2);
    else if (op.kind === 'create' || op.kind === 'write') candidates.unshift(op.path);
  }
  for (const path of [...new Set(candidates)]) {
    try {
      const st = await session.call('stat', { path, at: seq });
      if (!st.exists || st.attr?.ino !== ino) continue;
      const r = await session.call('read', { path, at: seq, length: 256 * 1024 });
      return {
        exists: true,
        text: r.binary ? null : (r.text ?? ''),
        bytes: r.binary ? fromBase64(r.base64 ?? '') : null,
        size: r.size,
        truncated: !r.eof,
        path,
      };
    } catch {
      /* 试下一个候选路径 */
    }
  }
  return { exists: false, text: null, bytes: null, size: v.size, truncated: false, path: fallbackPath };
}

function HexView({ bytes, size }: { bytes: Uint8Array; size: number }) {
  const rows = [];
  for (let off = 0; off < Math.min(bytes.length, 16 * 40); off += 16) {
    const row = bytes.subarray(off, off + 16);
    rows.push(
      <div key={off} class="pg-view__hex">
        <span class="faint">{off.toString(16).padStart(6, '0')}</span>
        <span>{[...row].map((b) => b.toString(16).padStart(2, '0')).join(' ')}</span>
        <span class="faint">{[...row].map((b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : '·')).join('')}</span>
      </div>,
    );
  }
  return (
    <>
      {rows}
      {size > 16 * 40 && <div class="pg-view__more">… 共 {fmtBytes(size)}</div>}
    </>
  );
}

export function Viewer({ session }: { session: Session }) {
  const sel = session.selected.value;
  const at = session.at.value;
  const past = session.isPast.value;
  const head = session.head.value;
  const rev = session.rev.value;
  const tab = ui.viewerTab.value;
  const base = ui.diffBase.value;
  const actors = session.actors.value;
  const now = session.now.value;

  const vq = useQuery(async () => (sel ? await session.call('versions', { ino: sel.ino }) : null), [sel?.ino, rev]);
  const versions = vq.data?.versions ?? [];
  const current = useMemo(() => {
    let v: VersionInfo | undefined;
    for (const x of versions) if (x.seq <= at) v = x;
    return v;
  }, [versions, at]);
  const idx = current ? versions.indexOf(current) : -1;
  const prevVersion = idx > 0 ? versions[idx - 1] : undefined;

  const baseSeq: Seq | null = base === 'prev' ? (prevVersion ? prevVersion.seq : null) : base === 'head' ? head : base;
  const cq = useQuery(async () => {
    if (!sel || !vq.data) return null;
    const cur = await load(session, sel.ino, vq.data.path, at, versions);
    const other = tab === 'diff' && baseSeq != null ? await load(session, sel.ino, vq.data.path, baseSeq, versions) : null;
    return { cur, other, baseSeq };
  }, [sel?.ino, at, vq.data, tab, baseSeq]);

  const diff = useMemo(() => {
    const d = cq.data;
    if (!d || tab !== 'diff' || !d.other) return null;
    if (d.cur.text == null && d.cur.exists) return { binary: true as const };
    if (d.other.text == null && d.other.exists) return { binary: true as const };
    // 统一成“从旧到新”：基准比当前所看的时刻更晚时调换方向
    const older = d.baseSeq! <= at ? d.other : d.cur;
    const newer = d.baseSeq! <= at ? d.cur : d.other;
    const r = diffLines(older.text ?? '', newer.text ?? '');
    return { binary: false as const, ...r, hunks: toHunks(r.lines, 3), fromSeq: Math.min(d.baseSeq!, at), toSeq: Math.max(d.baseSeq!, at) };
  }, [cq.data, tab, at]);

  if (!sel) {
    return (
      <Panel id="pg-viewer" class="pg-view" spot={isSpot('viewer')} icon={<Ic.FileText />} title="文件查看器" bodyClass="pg-view__body">
        <div class="empty">
          <Ic.Pointer size={22} />
          在左边的文件树里点一个文件
          <span>可以看它的内容、每一个版本，以及任意两个版本之间改了什么</span>
        </div>
      </Panel>
    );
  }

  const cur = cq.data?.cur;
  const path = cur?.path ?? vq.data?.path ?? sel.path;
  const con = getConsole(session);
  const restoreVersion = (seq: Seq) => void con.run(`rewind restore ${shq(path)} --at @${seq}`);
  const jump = (v: VersionInfo) => {
    session.setView(v.seq);
  };
  const lines = cur?.text != null ? cur.text.split('\n') : [];
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const SHOW = 600;

  return (
    <Panel
      id="pg-viewer"
      class="pg-view"
      spot={isSpot('viewer')}
      tone={past ? 'past' : undefined}
      icon={<Ic.FileText />}
      title={
        <span class="pg-view__path" title={path}>
          {basename(path)}
        </span>
      }
      head={
        <Tabs
          label="查看方式"
          value={tab}
          onChange={(v) => (ui.viewerTab.value = v)}
          options={[
            { value: 'content', label: '内容' },
            { value: 'diff', label: '差异' },
          ]}
        />
      }
      tools={
        <>
          {current && (
            <span class="pg-view__meta num">
              {current.exists ? fmtBytes(current.size) : '已删除'}
              {current.entropy != null && current.exists && (
                <span class={cx(current.entropy >= 7.2 && 'pg-view__hot')} title="最近一次写入内容的香农熵（bit/byte）">
                  {' '}
                  · 熵 {current.entropy.toFixed(1)}
                </span>
              )}
            </span>
          )}
          {past ? <Chip tone="cyan">seq {at}</Chip> : <Chip tone="orange">现在</Chip>}
        </>
      }
      bodyClass="pg-view__body"
    >
      <div class="pg-view__main">
        {tab === 'diff' && (
          <div class="pg-view__bar">
            <span class="faint">对比</span>
            <select
              class="field"
              aria-label="对比基准"
              value={String(base)}
              onChange={(e) => {
                const v = (e.target as HTMLSelectElement).value;
                ui.diffBase.value = v === 'prev' || v === 'head' ? v : +v;
              }}
            >
              <option value="prev">上一个版本{prevVersion ? `（@${prevVersion.seq}）` : ''}</option>
              <option value="head">现在（@{head}）</option>
              {versions
                .slice()
                .reverse()
                .map((v) => (
                  <option key={v.seq} value={v.seq}>
                    @{v.seq} · {fmtClock(v.time_ms)} · {v.kind}
                  </option>
                ))}
            </select>
            {diff && !diff.binary && (
              <>
                <span class="mono faint">
                  @{diff.fromSeq} → @{diff.toSeq}
                </span>
                <span class="pg-view__stat" data-s="add">
                  +{diff.added}
                </span>
                <span class="pg-view__stat" data-s="del">
                  −{diff.removed}
                </span>
              </>
            )}
          </div>
        )}

        <div class="pg-view__scroll" tabIndex={0} aria-label="文件内容">
          {!cur ? null : tab === 'content' ? (
            !cur.exists ? (
              <div class="empty">
                <Ic.Ban size={20} />
                {current && !current.exists ? `这个文件在 seq ${current.seq} 被删除了` : '这一刻它还不存在'}
                <span>右边的版本列表里，任何一个存在的版本都可以恢复</span>
              </div>
            ) : cur.bytes ? (
              <div class="pg-view__code pg-view__code--hex">
                <div class="pg-view__binary">
                  <Ic.Binary size={15} />
                  二进制内容{current?.entropy != null && current.entropy >= 7.2 ? '，熵接近上限 —— 看起来像密文' : ''}
                </div>
                <HexView bytes={cur.bytes} size={cur.size} />
              </div>
            ) : lines.length === 0 ? (
              <div class="empty">（空文件）</div>
            ) : (
              <div class="pg-view__code">
                {lines.slice(0, SHOW).map((l, i) => (
                  <div key={i} class="pg-view__ln">
                    <span class="pg-view__no">{i + 1}</span>
                    <span class="pg-view__tx">{l || ' '}</span>
                  </div>
                ))}
                {(lines.length > SHOW || cur.truncated) && <div class="pg-view__more">… 只显示前 {Math.min(SHOW, lines.length)} 行（共 {fmtBytes(cur.size)}）</div>}
              </div>
            )
          ) : baseSeq == null ? (
            <div class="empty">这是它的第一个版本，没有更早的可比</div>
          ) : !diff ? null : diff.binary ? (
            <div class="empty">
              <Ic.Binary size={20} />
              至少一侧是二进制内容，无法逐行比较
            </div>
          ) : diff.added + diff.removed === 0 ? (
            <div class="empty">
              <Ic.Check size={20} />
              两个版本的内容完全相同
            </div>
          ) : (
            <div class="pg-view__code pg-view__code--diff">
              {diff.hunks.map((h, hi) => (
                <div key={hi}>
                  <div class="pg-view__hunk">
                    @@ −{h.aStart} +{h.bStart} @@
                  </div>
                  {h.lines.map((l, i) => (
                    <div key={i} class="pg-view__ln" data-t={l.tag}>
                      <span class="pg-view__no">{l.a || ''}</span>
                      <span class="pg-view__no">{l.b || ''}</span>
                      <span class="pg-view__sign">{l.tag === 'add' ? '+' : l.tag === 'del' ? '−' : ''}</span>
                      <span class="pg-view__tx">{l.text || ' '}</span>
                    </div>
                  ))}
                </div>
              ))}
              {diff.coarse && <div class="pg-view__more">文件太大，已按“整体替换”显示</div>}
            </div>
          )}
        </div>
      </div>

      <aside class="pg-view__versions" aria-label="版本列表">
        <div class="pg-view__vhead">
          版本 <b class="num">{versions.length}</b>
        </div>
        <ol class="pg-view__vlist">
          {versions
            .slice()
            .reverse()
            .map((v) => {
              const isCur = v === current;
              const k = kindClass(v.kind);
              return (
                <li key={v.seq} class={cx('pg-view__v', isCur && 'is-current')} data-k={k} data-gone={v.exists ? undefined : '1'}>
                  <button type="button" class="pg-view__vbtn" onClick={() => jump(v)} title="把时间轴游标移到这个版本">
                    <span class="pg-view__vseq num">@{v.seq}</span>
                    <Kind kind={v.kind} />
                    <span class="pg-view__vsize num">{v.exists ? fmtBytes(v.size, 0) : '—'}</span>
                    <span class="pg-view__vwho">
                      <ActorChip actor={actors[v.actor]} showPid={false} />
                      <span class="faint">{fmtAgo(v.time_ms, now)}</span>
                    </span>
                  </button>
                  {isCur && v.exists && v.seq !== versions[versions.length - 1].seq && (
                    <ConfirmBtn confirm={!session.sim} size="xs" variant="primary" data-act="restore-version" onConfirm={() => restoreVersion(v.seq)} armedLabel="再点一次：恢复">
                      <Ic.Rewind size={12} />
                      恢复到此版本
                    </ConfirmBtn>
                  )}
                </li>
              );
            })}
        </ol>
      </aside>
    </Panel>
  );
}

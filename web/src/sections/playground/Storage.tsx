/**
 * 存储面板：逻辑大小 vs 去重后 vs 压缩后、去重率、块大小分布、选中文件的块布局。
 * 数字全部来自内核的 `stats` 与 `chunks`。
 */
import './storage.css';
import { useMemo, useState } from 'preact/hooks';
import type { ChunkInfo } from '../../api/types';
import type { Session } from '../../core/session';
import { describe } from '../../core/session';
import { basename, fmtBytes, fmtRatio, joinPath } from '../../lib/format';
import { Btn, Ic } from '../../ui';
import { useQuery } from './state';

function Bars({ session }: { session: Session }) {
  const st = session.stats.value;
  if (!st) return null;
  const max = Math.max(1, st.logical_history_bytes);
  const rows: [key: string, label: string, hint: string, bytes: number, note?: string][] = [
    ['logical', '逻辑大小', '所有版本大小之和：如果每个版本都整份保存', st.logical_history_bytes],
    ['unique', '去重后', '相同内容的块只算一次', st.unique_bytes, `去重 ${fmtRatio(st.dedup_ratio)}`],
    ['stored', '压缩后', 'LZ4 压缩之后实际落盘的字节数', st.stored_bytes, `压缩 ${fmtRatio(st.compression_ratio)}`],
  ];
  return (
    <div class="pg-st__bars">
      <div class="pg-st__hero">
        <span class="pg-st__hero-n">{fmtRatio(st.overall_ratio)}</span>
        <span class="pg-st__hero-l">
          {st.versions_total} 个版本，只占整份保存的 <b>{((st.stored_bytes / max) * 100).toFixed(0)}%</b>
        </span>
      </div>
      <div class="pg-st__rows">
        {rows.map(([key, label, hint, bytes, note]) => (
          <div key={key} class="pg-st__row" data-k={key} title={hint}>
            <span class="pg-st__label">{label}</span>
            <span class="pg-st__track">
              <i style={{ width: `${Math.max(0.6, (bytes / max) * 100)}%` }} />
            </span>
            <span class="pg-st__val num">{fmtBytes(bytes)}</span>
            <span class="pg-st__note num">{note}</span>
          </div>
        ))}
      </div>
      <div class="pg-st__foot num">
        当前可见文件 {fmtBytes(st.logical_live_bytes)} · {st.chunks} 个唯一块 · 日志 {fmtBytes(st.journal_bytes)}
      </div>
    </div>
  );
}

const KERNEL_BUCKET = 4096;
/** 桶边界要写准：不足 1 KiB 的写字节数，其余保留到两位小数 */
const size = (n: number) => (n < 1024 ? `${n} B` : `${+(n / 1024).toFixed(2)} KiB`);

function Histogram({ session }: { session: Session }) {
  const st = session.stats.value;
  const cfg = session.info.value?.config;
  const rev = session.rev.value;
  const [hover, setHover] = useState<number | null>(null);
  // 内核的直方图每桶 4 KiB。浏览器演示用的是小分块（最大 4 KiB），全都落在第一桶里看不出分布，
  // 这时改为把当前各文件的块（chunks 接口，按哈希去重）按更细的桶统计。
  const fine = !!cfg && cfg.chunk_max <= 2 * KERNEL_BUCKET;
  const q = useQuery(async () => {
    if (!fine || !cfg) return null;
    const width = cfg.chunk_max / 16;
    const hist = new Array<number>(16).fill(0);
    const seen = new Set<string>();
    const walk = async (dir: string) => {
      const { entries } = await session.call('tree', { path: dir });
      for (const e of entries) {
        const path = joinPath(dir, e.name);
        if (e.attr.kind === 'dir') await walk(path);
        else if (e.attr.kind === 'file' && e.attr.size > 0) {
          const c = await session.call('chunks', { path });
          for (const k of c.chunks) {
            if (seen.has(k.hash)) continue;
            seen.add(k.hash);
            hist[Math.min(15, Math.floor(k.len / width))]++;
          }
        }
      }
    };
    await walk('/');
    return { hist, width };
  }, [fine, rev, cfg?.chunk_max]);
  if (!st) return null;
  const hist = fine ? (q.data?.hist ?? new Array<number>(16).fill(0)) : st.chunk_size_hist;
  const width = fine ? (q.data?.width ?? (cfg?.chunk_max ?? 4096) / 16) : KERNEL_BUCKET;
  const max = Math.max(1, ...hist);
  const total = hist.reduce((x, y) => x + y, 0);
  const range = (i: number) => (i === 15 ? `≥ ${size(15 * width)}` : `${size(i * width)} – ${size((i + 1) * width)}`);
  const shown = hover ?? hist.indexOf(Math.max(...hist));
  return (
    <div class="pg-st__hist">
      <div class="pg-st__subhead">
        <span>{fine ? '块大小分布（当前文件）' : '块大小分布'}</span>
        <span class="faint num">
          {total > 0 ? (
            <>
              {range(shown)}：<b>{hist[shown]}</b> 块
            </>
          ) : (
            '还没有数据块'
          )}
        </span>
      </div>
      <div class="pg-st__cols" role="img" aria-label={`块大小分布直方图，共 ${total} 个块`} onPointerLeave={() => setHover(null)}>
        {hist.map((n, i) => (
          <button
            type="button"
            key={i}
            class="pg-st__col"
            aria-label={`${range(i)}：${n} 块`}
            data-on={i === shown ? '1' : undefined}
            onPointerEnter={() => setHover(i)}
            onFocus={() => setHover(i)}
            onBlur={() => setHover(null)}
          >
            <i style={{ height: `${n ? Math.max(4, (n / max) * 100) : 0}%` }} />
          </button>
        ))}
      </div>
      <div class="pg-st__haxis num">
        {[0, 4, 8, 12].map((i) => (
          <span key={i}>{size(i * width)}</span>
        ))}
        <span>≥ {size(15 * width)}</span>
      </div>
      {cfg && (
        <p class="pg-st__cfg">
          FastCDC 切块：最小 {fmtBytes(cfg.chunk_min, 0)}、平均 {fmtBytes(cfg.chunk_avg, 0)}、最大 {fmtBytes(cfg.chunk_max, 0)}。
          {fine && session.sim ? '这是浏览器演示用的小分块，几 KiB 的文件也能切出好几块；真实挂载的默认值是 4 KiB / 16 KiB / 64 KiB。' : '不足最小长度的文件自成一块。'}
        </p>
      )}
    </div>
  );
}

/** 自检：让内核逐块重算校验和，当场证明数据完好。 */
function Fsck({ session }: { session: Session }) {
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState<{ seq: number; ok: boolean; inodes: number; versions: number; chunks: number; errors: string[] } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const run = async () => {
    setBusy(true);
    setErr(null);
    try {
      const r = await session.call('fsck', { data: true });
      setRes({ seq: session.head.value, ok: r.ok, inodes: r.inodes, versions: r.versions, chunks: r.chunks_checked, errors: r.errors });
    } catch (e) {
      setErr(describe(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div class="pg-st__fsck">
      <div class="pg-st__subhead">
        <span>数据自检</span>
        <Btn size="xs" data-act="fsck" disabled={busy} onClick={run}>
          <Ic.ShieldCheck size={12} />
          {busy ? '校验中' : res ? '再校验一次' : '现在校验'}
        </Btn>
      </div>
      {err ? (
        <p class="pg-st__cfg pg-st__fsckres" data-ok="0">
          这个内核不支持自检：{err}
        </p>
      ) : res ? (
        <p class="pg-st__cfg pg-st__fsckres" data-ok={res.ok ? '1' : '0'}>
          {res.ok ? <Ic.Check size={14} /> : <Ic.Warn size={14} />}
          <span class="num">
            seq {res.seq}：{res.inodes} 个 inode、{res.versions} 个版本，逐块校验了 {res.chunks} 个数据块，
            {res.ok ? '全部完好。' : `发现 ${res.errors.length} 处问题：${res.errors[0] ?? ''}`}
          </span>
        </p>
      ) : (
        <p class="pg-st__cfg">让内核把每个版本的每个数据块重新算一遍校验和。删过、恢复过、被加密又回滚过之后，都可以来验一下。</p>
      )}
    </div>
  );
}

/** 块布局：一排等高不等宽的色块。与上一版本共享的块用青色（来自过去），新块用橙色高亮。 */
function ChunkMap({ session }: { session: Session }) {
  const sel = session.selected.value;
  const at = session.at.value;
  const rev = session.rev.value;
  const [hover, setHover] = useState<number | null>(null);
  const q = useQuery(async () => {
    if (!sel) return null;
    try {
      return await session.call('chunks', { path: sel.path, at });
    } catch {
      return null;
    }
  }, [sel?.path, at, rev]);
  const data = q.data;
  const summary = useMemo(() => {
    if (!data) return null;
    let fresh = 0;
    let freshBytes = 0;
    let stored = 0;
    for (const c of data.chunks) {
      stored += c.stored_len;
      if (!c.shared) {
        fresh++;
        freshBytes += c.len;
      }
    }
    return { fresh, freshBytes, stored };
  }, [data]);

  if (!sel) {
    return (
      <div class="pg-st__chunks">
        <div class="pg-st__subhead">
          <span>文件的块布局</span>
        </div>
        <p class="pg-st__cfg">在文件树里选一个文件，看它被切成了哪些块、哪些块与上一版本共用。</p>
      </div>
    );
  }
  const chunks: ChunkInfo[] = data?.chunks ?? [];
  const h = hover != null ? chunks[hover] : null;
  return (
    <div class="pg-st__chunks">
      <div class="pg-st__subhead">
        <span>
          块布局 <span class="mono">{basename(sel.path)}</span>
        </span>
        {data && summary && (
          <span class="faint num">
            {chunks.length} 块 · {fmtBytes(data.size)} → {fmtBytes(summary.stored)}
          </span>
        )}
      </div>
      {!data ? (
        <p class="pg-st__cfg">这一刻它不存在。</p>
      ) : chunks.length === 0 ? (
        <p class="pg-st__cfg">空文件，没有数据块。</p>
      ) : (
        <>
          <div class="pg-st__map" onPointerLeave={() => setHover(null)}>
            {chunks.map((c, i) => (
              <button
                type="button"
                key={c.offset}
                class="pg-st__chunk"
                data-shared={c.shared ? '1' : '0'}
                data-on={i === hover ? '1' : undefined}
                style={{ flexGrow: c.len }}
                aria-label={`第 ${i + 1} 块：${fmtBytes(c.len)}，${c.shared ? '与上一版本共享' : '新块'}`}
                onPointerEnter={() => setHover(i)}
                onFocus={() => setHover(i)}
                onBlur={() => setHover(null)}
              />
            ))}
          </div>
          <div class="pg-st__maplegend">
            {h ? (
              <span class="num">
                #{hover! + 1} · 偏移 {fmtBytes(h.offset)} · {fmtBytes(h.len)} → 压缩后 {fmtBytes(h.stored_len)} · <span class="mono">{h.hash}</span> ·{' '}
                {h.shared ? '与上一版本共享' : '新块'}
              </span>
            ) : (
              <>
                <span data-s="1">
                  <i />
                  与上一版本共享
                </span>
                <span data-s="0">
                  <i />
                  这个版本新写入
                </span>
                {summary && (
                  <span class="faint num">
                    {summary.fresh === 0
                      ? '没有新块'
                      : `${summary.fresh} 个新块，${fmtBytes(summary.freshBytes)}（${((summary.freshBytes / Math.max(1, data.size)) * 100).toFixed(0)}%）`}
                  </span>
                )}
              </>
            )}
          </div>
        </>
      )}
    </div>
  );
}

export function StoragePane({ session }: { session: Session }) {
  if (!session.stats.value) {
    return (
      <div class="empty">
        <Ic.Database size={20} />
        正在读取存储统计
      </div>
    );
  }
  return (
    <div class="pg-st">
      <Bars session={session} />
      <ChunkMap session={session} />
      <Histogram session={session} />
      <Fsck session={session} />
    </div>
  );
}

/**
 * 第 5 部分“实测证据”：全部由 `src/data/results.json` 驱动（schema 见 `src/data/results.ts`），
 * 结论句里的每个数都是从数据里当场算出来的，没有一个写死在这里。
 *
 * 顺序：先是“对不对”（正确性与崩溃一致性），再是“回到过去有多快、要多少资源”，
 * 然后是“留着全部历史要占多少空间”、“Guardian 拦得住什么、拦不住什么”，最后是代价（性能）与真机回放。
 * 评测汇总里还没有定稿的组显示“等待数据 · TODO(bench)”，不放任何数字；
 * 数据是真实的测量、但已经知道还会被整体替换时（results.json 的 provisional），每张图都带“临时数据”标记。
 *
 * 页面上不留小字附注：读图必需的话写在每一块的正文里；“怎么测的”点标题旁的按钮才展开（Region 的 note）；
 * 测试机、被测版本、数据文件、各段录制的出处收在本节末尾默认收起的“测试条件与原始数据”里。
 */
import './evidence.css';
import type { ComponentChildren } from 'preact';
import { useState } from 'preact/hooks';
import { GUARD_DEFAULTS } from '../../data/guardian';
import {
  SYS_NATIVE, SYS_PASSTHROUGH, SYS_REWIND, failureTotal, isPlaceholder, overhead, relative, results, spaceRatios,
  type BenchSystem, type ComparisonRow, type GroupKey, type GuardianCost, type Results, type SpaceRow, type TimeTravelRow,
} from '../../data/results';
import { fmtBytes, fmtDuration, fmtNum, fmtPct, fmtRatio } from '../../lib/format';
import { Disclosure, Seg, TodoFlag } from '../../ui';
import { Replay, recordingFacts } from '../replay/Replay';
import { ChecksLedger, ChecksTable } from './charts/Checks';
import { FixesStrip, FixesTable } from './charts/Fixes';
import { GROWTH_LEGEND, GrowthCharts, GrowthTable, chartRows } from './charts/Growth';
import { BenignTable, GuardianForms, GuardianFormsTable, MultiAlertNote, MultiAlertTable, WeakSignatureNote, formState } from './charts/Guardian';
import { LineChart, type LineSeries } from './charts/LineChart';
import { METHOD_COLORS, MethodBars, MethodTables, bestOther } from './charts/MethodBars';
import { MicroTable, slowestStage } from './charts/Micro';
import { OVERHEAD_LEGEND, OverheadChart, OverheadTable, fmtTimes } from './charts/Overhead';
import { RatioBars, sysColor } from './charts/RatioBars';
import { DaemonMemoryNote, fmtMib } from './charts/DaemonMemory';
import { ResourceTable } from './charts/Resources';
import { THREADS_LEGEND, ThreadsPanels, ThreadsTable } from './charts/Threads';
import { DataTable, Region, Slot, type Col } from './charts/kit';
import { extent, fmtFull } from './charts/scale';

/** 数据还会被整体替换时，每张图上带的标记 */
const PROVISIONAL_FLAG = '临时数据 · TODO(bench)';

const MIB = 1024 * 1024;

const range = (ext: [number, number] | null, fmt: (v: number) => string): string | null =>
  ext ? (fmt(ext[0]) === fmt(ext[1]) ? fmt(ext[0]) : `${fmt(ext[0])}–${fmt(ext[1])}`) : null;

/** 相对变化的写法：−2.5% / +4.1% */
const signedPct = (v: number) => `${v < 0 ? '−' : '+'}${Math.abs(v * 100).toFixed(1)}%`;

/** 两个时长写成一个范围：单位相同时只写一次（“1.9–2.8 ms”）。 */
function durRange(a: number, b: number): string {
  const x = fmtDuration(a);
  const y = fmtDuration(b);
  if (x === y) return x;
  const [xv, xu] = x.split(' ');
  const yu = y.split(' ')[1];
  return xu && xu === yu ? `${xv}–${y}` : `${x}–${y}`;
}

const shortOf = (s: BenchSystem | undefined, fallback: string) => s?.short ?? s?.label ?? fallback;

/** 各组的名字：没有数据时当标题用，横幅里列“还在等哪几组”时也用。 */
const TOPIC: Record<GroupKey, string> = {
  checks: '正确性与崩溃一致性',
  fixes: '发现、修复、复测',
  timetravel: '时间旅行的耗时',
  resources: '资源开销',
  space: '分块方式对比',
  growth: '逐版本增长',
  guardian: 'Guardian：拦得住什么，拦不住什么',
  throughput: '开销分解：慢在哪里',
  micro: '写入流水线各阶段的吞吐',
  workloads: '真实负载耗时',
  threads: '线程数与调度提示',
};

/** 结论句里“这几项测试的规模”各自怎么说（没列在这里的测试不进标题，只在账本里）。 */
const CHECK_PHRASE: Record<string, (n: string) => string> = {
  difftest: (n) => `${n} 步差分测试`,
  powerloss: (n) => `${n} 个掉电点`,
  crash: (n) => `${n} 轮崩溃后核对`,
};

/** 结论句里的一个分句：尽量整句不拆行，换行只发生在分句之间。 */
function C({ children }: { children: ComponentChildren }) {
  return <span class="ev-clause">{children}</span>;
}

export function Evidence() {
  const r: Results = results;
  const sys = (id: string) => r.systems.find((s) => s.id === id);
  const baseline = sys(SYS_NATIVE) ? SYS_NATIVE : r.systems[0]?.id ?? SYS_NATIVE;
  const focus = sys(SYS_REWIND) ? SYS_REWIND : r.systems[r.systems.length - 1]?.id ?? SYS_REWIND;
  const hasPassthrough = !!sys(SYS_PASSTHROUGH);
  const waiting = (k: GroupKey) => r.pending.includes(k);
  const flag = !__FINAL_BUILD__ && r.provisional ? PROVISIONAL_FLAG : undefined;
  // 本节末尾的“测试条件与原始数据”：导语里的链接也能把它点开
  const [condOpen, setCondOpen] = useState(false);
  const casts = recordingFacts();
  const env = r.environment;
  const envItems: [string, string | undefined][] = [
    ['CPU', env.cpu],
    ['内存', env.memory],
    ['磁盘', env.disk],
    ['系统', env.os],
    ['内核', env.kernel],
    ['原生文件系统', env.native_fs],
    // 记录里的提交号在公开仓库里查不到（仓库改写过历史），后面写上对应的标签
    ['RewindFS', env.rewindfs && env.rewindfs_tag ? `${env.rewindfs}（仓库标签 ${env.rewindfs_tag}）` : env.rewindfs],
  ];
  const sysLegend = r.systems.map((s) => ({ label: s.label, color: sysColor(s.id, focus, baseline) }));

  // ---------------------------------------------------------------- 正确性与崩溃一致性
  const ck = r.checks;
  const ckPh = isPlaceholder(r, ck);
  const ckTotals = (ck?.rows ?? []).map(failureTotal);
  const ckKnown = ckTotals.filter((v): v is number => v != null);
  const ckTotal = ckKnown.length ? ckKnown.reduce((n, v) => n + v, 0) : null;
  const ckPhrases = (ck?.rows ?? []).flatMap((row) => (CHECK_PHRASE[row.id] && row.scale.value != null ? [CHECK_PHRASE[row.id](fmtNum(row.scale.value))] : []));

  // ---------------------------------------------------------------- 修复前后对照
  const fx = r.fixes;
  const fxPh = isPlaceholder(r, fx);
  const fxCounted = (fx?.items ?? []).filter((it) => it.before.value != null && it.after.value != null);
  const fxCleared = fxCounted.filter((it) => (it.after.value as number) < (it.before.value as number));

  // ---------------------------------------------------------------- 时间旅行
  const tt = r.timetravel;
  const ttPh = isPlaceholder(r, tt);
  const ttRows = tt?.rows ?? [];
  const ttLast = ttRows[ttRows.length - 1];
  const lineOf = (id: string, label: string, color: string, pick: (row: TimeTravelRow) => number | null): LineSeries => ({
    id,
    label,
    color,
    points: ttRows.flatMap((row) => {
      const y = pick(row);
      return y != null && y > 0 ? [{ x: row.files, y }] : [];
    }),
  });
  // 四条线的颜色取品牌语义：橙 = 倒带，紫 = 按进程，黄 = 改动，青 = 过去的一个时刻。
  // 四色两两之间在红 / 绿色弱下的 ΔE ≥ 13、正常视觉下 ≥ 17（validate_palette.js，--pairs all，底色 #0a0e1a）
  const ttSeries = [
    lineOf('restore', '恢复整棵树', 'var(--primary)', (row) => row.restore_ms),
    lineOf('undo', '按进程撤销', 'var(--violet)', (row) => row.undo_ms),
    lineOf('diff', '列出差异', 'var(--yellow)', (row) => row.diff_ms),
    lineOf('tag', '打标签', 'var(--cyan)', (row) => row.tag_ms),
  ].filter((s) => s.points.length > 0);
  const tagExt = extent(ttRows.map((row) => row.tag_ms));
  const undoShare = ttLast?.undo_files != null && ttLast.files > 0 ? ttLast.undo_files / ttLast.files : null;
  const ttNote: Record<string, string | undefined> = {
    restore: '全部文件',
    undo: undoShare != null ? `其中 ${fmtPct(undoShare)} 的文件` : undefined,
    diff: undoShare != null ? '同样那些改动' : undefined,
    tag: '与文件数无关',
  };

  // ---------------------------------------------------------------- 资源开销
  const rc = r.resources;
  const rcPh = isPlaceholder(r, rc);
  const rcLast = rc?.rows[rc.rows.length - 1];

  // ---------------------------------------------------------------- 分块方式对比
  const sp = r.space;
  const spPh = isPlaceholder(r, sp);
  const spFocus = sp?.methods.find((m) => m.focus);
  // 每份语料上：RewindFS 的方式 ÷ 其余方式里最好的那一种
  const spCmp = (sp?.rows ?? []).flatMap((row) => {
    const mine = spFocus ? spaceRatios(row, spFocus.id).overall : null;
    const other = sp ? bestOther(row, sp.methods) : null;
    return mine != null && other ? [{ row, mine, other, lead: mine / other.overall }] : [];
  });
  const spMost = spCmp.length ? spCmp.reduce((a, b) => (b.lead > a.lead ? b : a)) : null;
  const spLeast = spCmp.length > 1 ? spCmp.reduce((a, b) => (b.lead < a.lead ? b : a)) : null;
  // 分区的代价：与不分区的 FastCDC 相比，合计倍数低了多少（只有部分语料测了这个对照；与评测报告同一口径）
  const spRegionLoss = (sp?.rows ?? []).flatMap((row: SpaceRow) => {
    const a = spFocus ? spaceRatios(row, spFocus.id).overall : null;
    const b = spaceRatios(row, 'fastcdc-noregion').overall;
    return a != null && b != null && b > 0 ? [1 - a / b] : [];
  });
  const spLossExt = extent(spRegionLoss);

  // ---------------------------------------------------------------- 逐版本增长
  const gw = r.growth;
  const gwPh = isPlaceholder(r, gw);
  const gwRows = gw ? chartRows(gw) : [];
  const gwLead = gwRows[0];
  const gwFirst = gwLead?.points[0];
  const gwLast = gwLead?.points[gwLead.points.length - 1];

  // ---------------------------------------------------------------- Guardian
  const gd = r.guardian;
  const gdPh = isPlaceholder(r, gd);
  const forms = gd?.forms ?? [];
  const always = forms.filter((f) => formState(f) === 'always');
  const sometimes = forms.filter((f) => formState(f) === 'sometimes');
  const never = forms.filter((f) => formState(f) === 'never');
  const beforeMax = forms.map((f) => f.files_before_denial?.max).filter((v): v is number => v != null);
  const gdMaxBefore = beforeMax.length ? Math.max(...beforeMax) : null;
  const lostVals = forms.map((f) => f.files_lost).filter((v): v is number => v != null);
  const gdMaxLost = lostVals.length ? Math.max(...lostVals) : null;
  const trialVals = forms.map((f) => f.trials).filter((v): v is number => v != null);
  const gdTrials = trialVals.length === forms.length ? trialVals.reduce((n, v) => n + v, 0) : null;
  const benign = gd?.benign ?? [];
  const falseAlarms = benign.filter((b) => b.false_alarm === true);
  const benignKnown = benign.filter((b) => b.false_alarm != null).length;
  const costExt = extent((gd?.cost ?? []).map((c) => c.on_over_off));
  // “怎么测的”：评测汇总给的测法，加上代价那一项是怎么量的（代价本身的数字写在图下的正文里）
  const gdNote =
    [gd?.note, costExt && gd && gd.cost_reps != null ? `Guardian 开与关的代价：两种配置各 ${gd.cost_reps} 次交替测量，取中位数。` : null].filter(Boolean).join('') || undefined;

  // ---------------------------------------------------------------- 性能：开销分解、真实负载、线程数与调度提示
  const tp = r.throughput;
  const tpPh = isPlaceholder(r, tp);
  const [backendId, setBackendId] = useState(tp?.backends[0]?.id ?? '');
  const tpBackend = tp?.backends.find((b) => b.id === backendId) ?? tp?.backends[0];
  const tpParts = (tpBackend?.rows ?? []).map(overhead);
  const tpTotals = extent(tpParts.map((o) => o.total));
  const tpShares = tpParts.map((o) => o.fuseShare).filter((v): v is number => v != null);
  const tpFuseMajor = tpShares.filter((v) => v >= 0.5).length;
  // RewindFS 不比透传慢的几项（点落在透传的左边或与它重合）：不是“比 FUSE 快”，要带一句说明
  const tpNotSlower = (tpBackend?.rows ?? []).filter((_, i) => tpParts[i].own != null && (tpParts[i].own as number) < 0.97);
  // RewindFS 自己最吃亏的一项：相对透传对照组慢得最多的那一行
  const tpWorst = (tpBackend?.rows ?? []).reduce<{ id: string; label: string; total: number; own: number } | null>((best, row, i) => {
    const { own, total } = tpParts[i];
    return own != null && total != null && (!best || own > best.own) ? { id: row.id, label: row.label, total, own } : best;
  }, null);
  const perfSwitch = tp && tpBackend && (
    <div class="ev-oh__switch">
      {tp.backends.length > 1 && (
        <Seg label="看哪一组存储" value={tpBackend.id} onChange={setBackendId} options={tp.backends.map((b) => ({ value: b.id, label: b.label }))} />
      )}
      <span>
        {tp.backends.length === 1 && <b>{tpBackend.label}：</b>}
        {tpBackend.detail}
      </span>
    </div>
  );
  const mc = r.micro;
  const mcPh = isPlaceholder(r, mc);
  const mcFirst = mc?.patterns[0];
  const mcSlow = mc && mcFirst ? slowestStage(mc, mcFirst.id) : null;
  const wl = r.workloads;
  const wlPh = isPlaceholder(r, wl);
  const wlVsNative = wl ? extent(wl.rows.map((row) => relative(row, focus, baseline))) : null;
  // 相对透传对照组：最好和最差的各是哪一个负载（最好的那个可能小于 1，所以不能写成“只慢百分之几到百分之几”）
  const wlPass = (wl && hasPassthrough ? wl.rows : []).flatMap((row) => {
    const v = relative(row, focus, SYS_PASSTHROUGH);
    return v != null ? [{ row, v }] : [];
  });
  const wlPassMin = wlPass.length ? wlPass.reduce((a, b) => (b.v < a.v ? b : a)) : null;
  const wlPassMax = wlPass.length ? wlPass.reduce((a, b) => (b.v > a.v ? b : a)) : null;
  // 真实负载那一轮里守护进程的常驻内存：不利的数字，两处都写——“真实负载耗时”的图下面写全，“资源开销”的说明里点出来
  const dm = wl && !wlPh ? wl.daemon_memory : null;
  const rcMaxRss = Math.max(0, ...(rc?.rows ?? []).flatMap((row) => [row.rss_mb_after_build, row.rss_mb_after_rounds]).filter((v): v is number => v != null));
  const dmBeyondTable = !!dm && !!rc && dm.rewindfs.last_mb > rcMaxRss;
  const th = r.threads;
  const thPh = isPlaceholder(r, th);
  const thHint = th?.hint;
  const thFreq = thHint && thHint.freq_mhz.off != null && thHint.freq_mhz.on != null ? thHint.freq_mhz : null;
  const thRead = thHint && thHint.seqread.off != null && thHint.seqread.on != null ? thHint.seqread : null;
  // 没有解决的部分：提示开着的时候，哪个线程数下单路顺序读最快；如果不是默认的线程数，如实写出来
  const thRead1 = th?.panels.find((p) => p.id === 'seqread_1');
  const thBest = (thRead1?.on ?? []).reduce<{ workers: number; value: number } | null>((best, q) => (q.value != null && (!best || q.value > best.value) ? { workers: q.workers, value: q.value } : best), null);
  const thDefault = thRead1?.on.find((q) => q.workers === th?.workers_default)?.value ?? null;
  const thUnsolved = thBest && thDefault != null && th?.workers_default != null && thBest.workers !== th.workers_default && thBest.value > thDefault * 1.03 ? { best: thBest, dflt: thDefault } : null;
  // 线程数那一块是可选的：既没有数据、也不在等数据时整块不出现
  const showThreads = !!th || waiting('threads');
  const compareCols = (withRatio: 'pct' | 'x'): Col<ComparisonRow>[] => [
    { label: '负载', cell: (row) => (row.detail ? `${row.detail} ${row.label}` : row.label) },
    { label: '单位', cell: (row) => row.unit || '—' },
    ...r.systems.map((s): Col<ComparisonRow> => ({ label: s.label, num: true, cell: (row) => fmtFull(row.values[s.id]) })),
    ...r.systems
      .filter((s) => s.id !== focus)
      .map(
        (s): Col<ComparisonRow> => ({
          label: `${shortOf(sys(focus), 'RewindFS')} ÷ ${shortOf(s, s.id)}`,
          num: true,
          cell: (row) => {
            const v = relative(row, focus, s.id);
            return v == null ? '—' : withRatio === 'pct' ? fmtPct(v) : fmtRatio(v);
          },
        }),
      ),
  ];
  // 写入流水线那张小表是可选的：既没有数据、也不在等数据时不出现，开销分解独占一行
  const showMicro = !!mc || waiting('micro');

  const groups = [ck, fx, tt, rc, sp, gw, gd, tp, mc, wl, th];
  const phFlags = groups.filter((g) => g != null).map((g) => isPlaceholder(r, g));
  const anyPlaceholder = phFlags.some(Boolean);
  const allPlaceholder = phFlags.length > 0 && phFlags.every(Boolean);
  const pendingTopics = r.pending.map((k) => `“${TOPIC[k]}”`);

  return (
    <section class="sec" id="evidence">
      <div class="sec__inner">
        <header class="sec__head">
          <h2 class="sec__title">实测证据</h2>
          <p class="sec__lead">
            {'同一台服务器、同一版内核上测出来的结果，数字全部取自评测汇总。先看它对不对、崩溃之后丢不丢数据，再看回到过去有多快、留着全部历史要占多少空间、Guardian 拦得住什么又拦不住什么，最后是代价：它比原生文件系统慢多少，慢在哪里。想知道某张图是怎么量的，点它标题旁的“怎么测的”；测试机与被测版本在'}
            <a class="ev-lead__link" href="#ev-conditions" onClick={() => setCondOpen(true)}>
              本节末尾
            </a>
            {'。'}
          </p>
        </header>

        {!__FINAL_BUILD__ && anyPlaceholder && (
          <div class="ev-banner" role="note">
            <TodoFlag>示例数据 · TODO(bench)</TodoFlag>
            {allPlaceholder ? (
              <p>
                以下图表只用来看版式，数字还没有定稿，不能引用；定稿的结果来自 <span class="code">bench/results/</span>。
              </p>
            ) : (
              <p>
                带这个标记的图表里的数字还没有定稿，不能引用；其余图表已经是 <span class="code">bench/results/</span> 里的实测结果。
              </p>
            )}
          </div>
        )}
        {!__FINAL_BUILD__ && !allPlaceholder && r.provisional && (
          <div class="ev-banner" role="note">
            <TodoFlag>{PROVISIONAL_FLAG}</TodoFlag>
            <p>{r.provisional}</p>
          </div>
        )}
        {!__FINAL_BUILD__ && !allPlaceholder && r.pending.length > 0 && (
          <div class="ev-banner" role="note">
            <TodoFlag>等待数据 · TODO(bench)</TodoFlag>
            <p>
              {pendingTopics.join('、')}
              {r.pending.length > 1 ? `这 ${r.pending.length} 组` : '这一组'}的评测还没有定稿，这里暂时不放数字。
              {!r.provisional && phFlags.length > 0 && '其余各组已经是定稿的实测结果。'}
            </p>
          </div>
        )}

        <div class="ev-grid">
          <Region
            id="ev-checks"
            span={12}
            lead
            topic={TOPIC.checks}
            missing={!ck}
            pending={waiting('checks')}
            placeholder={ckPh}
            flag={flag}
            title={
              ck?.headline ?? (
                <>
                  {ckPhrases.map((p, i) => (
                    <C key={p}>
                      {p}
                      {i < ckPhrases.length - 1 ? '、' : '：'}
                    </C>
                  ))}
                  <C>
                    发现的不一致共 <Slot ph={ckPh}>{ckTotal != null ? `${fmtNum(ckTotal)} 处` : null}</Slot>
                  </C>
                </>
              )
            }
            sub={`${ck?.rows.length ?? 0} 项测试分两路：一路经过真实的 FUSE 挂载，拿 tmpfs 当参照；另一路不经过 FUSE，直接链接内核库、用自己的参考实现。崩溃测试核对的是：fsync 成功返回过的数据，重启之后必须还在，也不能出现从未写过的内容。`}
            note={ck?.note}
            chart={ck && <ChecksLedger rows={ck.rows} />}
            table={ck && <ChecksTable rows={ck.rows} />}
          />

          <Region
            id="ev-fixes"
            span={12}
            topic={TOPIC.fixes}
            missing={!fx}
            pending={waiting('fixes')}
            wait="这里将是一条“发现、修复、复测”的证据带：评测与使用中抓到的问题，用同一个复现脚本或同一项测试，分别跑在修复之前的版本和当前版本上。"
            placeholder={fxPh}
            flag={flag}
            title={
              fx?.headline ?? (
                <>
                  <C>评测与使用中抓到的问题，</C>
                  <C>
                    <Slot ph={fxPh}>{`${fx?.items.length ?? 0} 项`}</Slot>都用同一项测试复测过：
                  </C>
                  <C>修复之前 → 当前版本</C>
                </>
              )
            }
            sub={
              <>
                这些问题是内核自带的测试没有抓到，由独立的评测、真实使用或对数据的复核抓到的。
                {!fxPh && fxCounted.length > 0 && `其中 ${fxCounted.length} 项有一个最要紧的计数，${fxCleared.length} 项在当前版本上降了下来；其余的是性能指标，列出之前与之后。`}
                每张卡片两边的版本号，是那一次测量所用的版本。
              </>
            }
            note={fx?.note}
            chart={fx && <FixesStrip items={fx.items} />}
            table={fx && <FixesTable items={fx.items} />}
          />

          <Region
            id="ev-timetravel"
            span={7}
            topic={TOPIC.timetravel}
            missing={!tt || ttSeries.length === 0}
            pending={waiting('timetravel')}
            placeholder={ttPh}
            flag={flag}
            title={
              tt?.headline ?? (
                <>
                  <C>{ttLast ? `${fmtNum(ttLast.files)} 个文件被删光之后，` : '整棵树被删光之后，'}</C>
                  <C>
                    恢复用时 <Slot ph={ttPh}>{ttLast?.restore_ms != null ? fmtDuration(ttLast.restore_ms) : null}</Slot>
                    {ttLast?.restore_new_data_bytes != null && '，'}
                  </C>
                  {ttLast?.restore_new_data_bytes != null && (
                    <C>
                      新写入的数据 <Slot ph={ttPh}>{ttLast.restore_new_data_bytes === 0 ? '0 字节' : fmtBytes(ttLast.restore_new_data_bytes)}</Slot>
                    </C>
                  )}
                </>
              )
            }
            sub={
              <>
                恢复不拷贝数据，只是把目录项重新指向已有的数据块，所以耗时跟着文件数走。
                {tagExt && `打一个标签在 ${ttRows.length} 个规模下都是 ${durRange(tagExt[0], tagExt[1])}：`}
                没有“拍快照”这个操作，任何一个时刻本来就能回去，标签只是给它起个名字。
              </>
            }
            legend={ttSeries.map((s) => ({ label: s.label, color: s.color, shape: 'line' as const, note: ttNote[s.id] }))}
            note={tt?.note}
            chart={
              <LineChart series={ttSeries} xLabel="挂载点里的文件数" yLabel="耗时" fmtX={(x) => `${fmtNum(x)} 个文件`} fmtY={fmtDuration} xKind="count" height={430} />
            }
            table={
              <DataTable<TimeTravelRow>
                caption="不同文件数下各种“回到过去”的操作的耗时（中位数）"
                rows={ttRows}
                cols={[
                  { label: '文件数', num: true, cell: (row) => fmtNum(row.files) },
                  { label: '打标签', num: true, cell: (row) => (row.tag_ms != null ? fmtDuration(row.tag_ms) : '—') },
                  { label: '恢复整棵树', num: true, cell: (row) => (row.restore_ms != null ? fmtDuration(row.restore_ms) : '—') },
                  { label: '恢复速度（文件 / 秒）', num: true, cell: (row) => (row.restore_files_per_sec != null ? fmtNum(row.restore_files_per_sec) : '—') },
                  { label: '恢复新写入的数据', num: true, cell: (row) => (row.restore_new_data_bytes != null ? (row.restore_new_data_bytes === 0 ? '0 字节' : fmtBytes(row.restore_new_data_bytes)) : '—') },
                  { label: '按进程撤销', num: true, cell: (row) => (row.undo_ms != null ? fmtDuration(row.undo_ms) : '—') },
                  { label: '撤销涉及的文件', num: true, cell: (row) => (row.undo_files != null ? fmtNum(row.undo_files) : '—') },
                  { label: '列出差异', num: true, cell: (row) => (row.diff_ms != null ? fmtDuration(row.diff_ms) : '—') },
                  { label: '恢复单个文件', num: true, cell: (row) => (row.restore_one_ms != null ? fmtDuration(row.restore_one_ms) : '—') },
                ]}
              />
            }
          />

          <Region
            id="ev-resources"
            span={5}
            topic={TOPIC.resources}
            missing={!rc}
            pending={waiting('resources')}
            placeholder={rcPh}
            flag={flag}
            title={
              rc?.headline ?? (
                <>
                  <C>元数据全部常驻内存：</C>
                  <C>{rcLast ? `${fmtNum(rcLast.files)} 个文件建好之后，` : ''}</C>
                  <C>
                    守护进程占 <Slot ph={rcPh}>{rcLast?.rss_mb_after_build != null ? fmtBytes(rcLast.rss_mb_after_build * MIB) : null}</Slot>
                  </C>
                </>
              )
            }
            sub={
              <>
                这是设计上的取舍，也是目前最大的局限：内存跟着文件数和版本数一起涨。
                {rc?.rss_bytes_per_file != null && !rcPh && `按最小与最大两个规模之差估算，每多一个文件约多占 ${fmtBytes(rc.rss_bytes_per_file)}（含块缓存里的内容，是上界）。`}
                {dm &&
                  !rcPh &&
                  `${dmBeyondTable ? '表外还有一个更大的数：' : ''}真实工具负载那一轮${dm.versions != null ? `留下 ${fmtNum(dm.versions)} 个版本，` : ''}结束时守护进程占 ${fmtMib(dm.rewindfs.last_mb)}（见下面的“真实负载耗时”）。`}
              </>
            }
            note={rc?.note}
            chart={rc && <ResourceTable rows={rc.rows} />}
          />

          <Region
            id="ev-space"
            span={7}
            topic={TOPIC.space}
            missing={!sp}
            pending={waiting('space')}
            placeholder={spPh}
            flag={flag}
            title={
              sp?.headline ??
              (spMost ? (
                <>
                  <C>
                    {spFocus?.label ?? 'RewindFS'} 领先最多的是“{spMost.row.label}”：<Slot ph={spPh}>{fmtRatio(spMost.mine)}</Slot> 对{' '}
                    <Slot ph={spPh}>{fmtRatio(spMost.other.overall)}</Slot>
                    {spLeast && spLeast !== spMost && '；'}
                  </C>
                  {spLeast && spLeast !== spMost && (
                    <C>
                      {spLeast.lead >= 1 ? '领先最少的是' : '反而落后的是'}“{spLeast.row.label}”：<Slot ph={spPh}>{fmtRatio(spLeast.mine)}</Slot> 对{' '}
                      <Slot ph={spPh}>{fmtRatio(spLeast.other.overall)}</Slot>
                    </C>
                  )}
                </>
              ) : (
                TOPIC.space
              ))
            }
            sub="倍数 = 所有版本加起来的大小 ÷ 实际落盘的大小；“对”的另一边是其余几种方式里最好的那一种。大文件中间插入或删除内容，后面的字节整体平移，定长分块能认出来的重复块就少得多；一大堆小文件、每次只改少数几个时，没改动的文件整个重复，文件级去重就已经拿到了绝大部分好处。"
            legend={[
              { label: spFocus?.label ?? 'RewindFS', color: METHOD_COLORS.focus, note: 'RewindFS 实际使用的方式' },
              { label: '其余方式', color: METHOD_COLORS.other, note: '对照' },
            ]}
            note={sp?.note}
            chart={
              sp && (
                <>
                  <MethodBars group={sp} />
                  {/* 分区是有代价的：这是一个结果，写在图下的正文里，不收进“怎么测的” */}
                  {spLossExt && !spPh && (
                    <p class="ev-sp__why" id="ev-space-region">
                      <b>分区的代价：</b>
                      {`RewindFS 先把文件切成定长的区，再在每个区里做内容定义分块。与不分区的 FastCDC 相比，合计倍数低了 ${range(spLossExt, (v) => fmtPct(v, 1))}（${spRegionLoss.length} 份语料测了这个对照，数字见表格视图）。`}
                    </p>
                  )}
                </>
              )
            }
            table={sp && <MethodTables group={sp} />}
          />

          <Region
            id="ev-growth"
            span={5}
            topic={TOPIC.growth}
            missing={!gw}
            pending={waiting('growth')}
            placeholder={gwPh}
            flag={flag}
            title={
              gw?.headline ?? (
                <>
                  <C>{gwLead ? `${gwLead.label}写进去 ${gwLead.points.length} 个版本：` : '一版接一版写进去：'}</C>
                  <C>
                    逻辑大小 <Slot ph={gwPh}>{gwLast?.logical_bytes != null ? fmtBytes(gwLast.logical_bytes) : null}</Slot>，
                  </C>
                  <C>
                    数据目录 <Slot ph={gwPh}>{gwLast?.store_bytes != null ? fmtBytes(gwLast.store_bytes) : null}</Slot>
                  </C>
                </>
              )
            }
            sub={
              <>
                挂载之后的实测，每写完一个版本读一次统计。
                {!gwPh && gwFirst?.store_bytes != null && gwLast?.store_bytes != null && gwLead && gwLead.points.length > 1
                  ? `从第 1 版到第 ${gwLead.points.length} 版，数据目录从 ${fmtBytes(gwFirst.store_bytes)} 长到 ${fmtBytes(gwLast.store_bytes)}，去重之后的数据几乎不再增加。`
                  : ''}
                同样的内容打成 tar 之后，一个文件变长，后面所有字节都跟着平移，能认出来的重复就少了。
              </>
            }
            legend={GROWTH_LEGEND}
            note={gw?.note}
            chart={gw && <GrowthCharts group={gw} />}
            table={gw && <GrowthTable group={gw} />}
          />

          <Region
            id="ev-guardian"
            span={12}
            topic={TOPIC.guardian}
            missing={!gd}
            pending={waiting('guardian')}
            placeholder={gdPh}
            flag={flag}
            title={
              gd?.headline ?? (
                <>
                  <C>
                    {forms.length} 种写法里 <Slot ph={gdPh}>{`${always.length} 种`}</Slot>每次都被拦住，
                  </C>
                  {gdMaxBefore != null && (
                    <C>
                      拦住之前最多改写 <Slot ph={gdPh}>{`${fmtNum(gdMaxBefore)} 个`}</Slot>文件；
                    </C>
                  )}
                  {sometimes.length > 0 && (
                    <C>
                      <Slot ph={gdPh}>{`${sometimes.length} 种`}</Slot>不是每次都拦住，
                    </C>
                  )}
                  {never.length > 0 && (
                    <C>
                      <Slot ph={gdPh}>{`${never.length} 种`}</Slot>检测不到（{never.map((f) => f.label).join('、')}），
                    </C>
                  )}
                  {gdMaxLost != null && (
                    <C>
                      {gdTrials != null ? `全部 ${fmtNum(gdTrials)} 次试验` : '所有试验'}恢复之后，丢失的文件{gdMaxLost === 0 ? '都是' : '最多'}{' '}
                      <Slot ph={gdPh}>{`${fmtNum(gdMaxLost)} 个`}</Slot>
                    </C>
                  )}
                </>
              )
            }
            sub={`“写法”变化的是数据怎样送进文件、由谁来写、写得多快；每种重复几次，每次用全新的挂载。“拦住之前改写的文件数”数到第一次写入被拒绝为止；“恢复后丢失”是恢复之后仍与参考副本不一致的文件数。${never.length > 0 ? '检测不到的写法没有告警，被改写的文件事后用 restore 找回。' : ''}同一套阈值下再跑正常的负载，看它会不会误伤。`}
            note={gdNote}
            chart={
              gd && (
                <div class="ev-gd">
                  <div class="ev-gd__forms">
                    {forms.length > 0 ? <GuardianForms rows={forms} minFiles={GUARD_DEFAULTS.min_files} /> : <p class="ev-inline-missing">各种写法的检出结果没有测。</p>}
                    {gd.multi_alert && <MultiAlertNote m={gd.multi_alert} />}
                    {gd.weak_signature && <WeakSignatureNote w={gd.weak_signature} />}
                    {costExt && (
                      <p class="ev-gd__why" id="ev-guardian-cost">
                        <b>开着 Guardian 的代价：</b>
                        {`与关着相比，${gd.cost.length} 项写入与元数据负载的吞吐变化在 ${signedPct(costExt[0] - 1)} 到 ${signedPct(costExt[1] - 1)} 之间：有的略慢，有的略快。`}
                      </p>
                    )}
                  </div>
                  <div class="ev-gd__benign">
                    {benign.length > 0 ? (
                      <>
                        <h4 class="ev-subhead">
                          正常的负载会不会被误伤
                          <span>
                            {benign.length} 种负载
                            {gd.benign_ops_total != null && `、${fmtNum(gd.benign_ops_total)} 次变更操作`}，误报{' '}
                            <Slot ph={gdPh}>{benignKnown > 0 ? `${falseAlarms.length} 种` : null}</Slot>
                          </span>
                        </h4>
                        <BenignTable rows={benign} />
                        {falseAlarms.map((b) => (
                          <p class="ev-gd__why" key={b.id}>
                            <b>被误报的“{b.label}”：</b>
                            {b.detail}
                            {b.alert_reasons.length > 0 && <> Guardian 给出的理由：{b.alert_reasons.join('；')}。</>}
                          </p>
                        ))}
                      </>
                    ) : (
                      <p class="ev-inline-missing">良性负载的误报情况没有测。</p>
                    )}
                  </div>
                </div>
              )
            }
            table={
              gd && (
                <>
                  {forms.length > 0 && <GuardianFormsTable rows={forms} />}
                  {gd.multi_alert && gd.multi_alert.after_each_rollback.length > 0 && <MultiAlertTable m={gd.multi_alert} />}
                  {benign.length > 0 && <BenignTable rows={benign} detailed />}
                  {gd.cost.length > 0 && (
                    <DataTable<GuardianCost>
                      caption={`Guardian 开与关：同一项负载的吞吐之比（开 ÷ 关${gd.cost_reps != null ? `，各 ${gd.cost_reps} 次交替测量的中位数` : ''}）`}
                      rows={gd.cost}
                      cols={[
                        { label: '负载', cell: (c) => c.label },
                        { label: '开 ÷ 关', num: true, cell: (c) => (c.on_over_off != null ? c.on_over_off.toFixed(3) : '—') },
                        { label: '变化', num: true, cell: (c) => (c.on_over_off != null ? signedPct(c.on_over_off - 1) : '—') },
                      ]}
                    />
                  )}
                </>
              )
            }
          />

          <Region
            id="ev-throughput"
            span={showMicro ? 7 : 12}
            topic={TOPIC.throughput}
            missing={!tp}
            pending={waiting('throughput')}
            wait="这里将是开销分解：同一批操作在原生文件系统、只做转发的 FUSE 透传和 RewindFS 上各跑一遍，看 RewindFS 比原生慢多少倍，其中多少是 FUSE 机制本身的代价、多少是 RewindFS 自己的工作。"
            placeholder={tpPh}
            flag={flag}
            title={
              tp?.headline ?? (
                <>
                  <C>
                    {tpBackend?.label ?? ''}里，RewindFS 比原生文件系统慢 <Slot ph={tpPh}>{range(tpTotals, fmtTimes)}</Slot>；
                  </C>
                  {tpShares.length > 0 && (
                    <C>
                      {tpShares.length} 项操作里 <Slot ph={tpPh}>{`${tpFuseMajor} 项`}</Slot>，多花的时间一半以上来自 FUSE 机制本身
                    </C>
                  )}
                </>
              )
            }
            sub={
              <>
                每一行从最左边的 1×（原生）出发：紫色那一段是把请求转进用户态、再转回来的代价，任何 FUSE 文件系统都要付；橙色那一段才是 RewindFS
                为“每次保存都留一个版本”多做的事。两段画在对数轴上，长短不能直接相加比较，所以右边另有一栏：每次操作多花的时间里，FUSE 机制占多少。
                {!tpPh && tpWorst && (
                  <>
                    在透传之上，RewindFS 自己最吃亏的是“{tpWorst.label}”：比透传慢 {fmtTimes(tpWorst.own)}，比原生慢 {fmtTimes(tpWorst.total)}
                    {tpWorst.id === 'rand_write_sync' ? '——每一次 fsync 都是一次完整的提交，这是“每次保存都是一个可以回去的版本”的直接代价。' : '。'}
                  </>
                )}
              </>
            }
            legend={OVERHEAD_LEGEND}
            note={tp?.note}
            chart={
              tp &&
              tpBackend && (
                <>
                  {perfSwitch}
                  <OverheadChart rows={tpBackend.rows} />
                  {tpNotSlower.length > 0 && (
                    <p class="ev-oh__why">
                      <b>{tpNotSlower.map((x) => `“${x.label}”`).join('、')}这{tpNotSlower.length > 1 ? ` ${tpNotSlower.length} 项` : '一项'}，RewindFS 的点落在透传的左边：</b>
                      不是测量误差，也不说明它“比 FUSE 快”。透传对照组的每个请求最终都要在后备文件系统上再做一次同样的系统调用，而 RewindFS
                      的元数据常驻内存，这些请求只是一次查表，或者一次更新加一条稍后成批落盘的日志。对照组量的是“FUSE 往返 + 一次后备文件系统调用”；RewindFS
                      的代价在数据路径和提交上。
                    </p>
                  )}
                </>
              )
            }
            table={
              tp &&
              tpBackend && (
                <>
                  {perfSwitch}
                  <OverheadTable rows={tpBackend.rows} caption={`${tpBackend.label}：各项操作在三类对象上的吞吐（越高越好）与减速倍数`} />
                </>
              )
            }
          />

          {showMicro && (
            <Region
              id="ev-micro"
              span={5}
              topic={TOPIC.micro}
              missing={!mc}
              pending={waiting('micro')}
              wait="这里将是内核库的微基准：分块、哈希、压缩、落盘各自的单线程吞吐。"
              placeholder={mcPh}
              flag={flag}
              title={
                mc?.headline ??
                (mcSlow && mcFirst ? (
                  <>
                    <C>RewindFS 自己的工作里，</C>
                    <C>
                      最慢的一环是“{mcSlow.label}”：{mcFirst.label}上 <Slot ph={mcPh}>{`${fmtNum(mcSlow.values[mcFirst.id] as number)} ${mcSlow.unit}`}</Slot>
                    </C>
                  </>
                ) : (
                  TOPIC.micro
                ))
              }
              sub={`把“橙色那一段”拆开来量：不经过 FUSE，直接调用内核库，一个线程。文本数据要真的去压；随机数据压不动，LZ4 自己很快就放过去，实际写入时更是先看熵、直接跳过压缩，所以两列差得很远。${
                mc && !mcPh && mc.lz4_ratio.length > 0 ? `LZ4 的压缩率：${mc.lz4_ratio.map((q) => `${q.label} ${q.ratio.toFixed(2)}×`).join('，')}。` : ''
              }`}
              note={mc?.note}
              chart={mc && <MicroTable group={mc} />}
            />
          )}

          <Region
            id="ev-workloads"
            span={showThreads ? 7 : 12}
            topic={TOPIC.workloads}
            missing={!wl}
            pending={waiting('workloads')}
            wait="这里将是真实工具的耗时：解包源码树、git、cargo build、sqlite、cp，在三类对象上各跑几遍。"
            placeholder={wlPh}
            flag={flag}
            title={
              wl?.headline ?? (
                <>
                  <C>
                    真实工具在 RewindFS 上的耗时是原生内存盘的 <Slot ph={wlPh}>{range(wlVsNative, fmtTimes)}</Slot>
                    {wlPassMin && wlPassMax && '；'}
                  </C>
                  {wlPassMin && wlPassMax && (
                    <C>
                      相对透传对照组，从 <Slot ph={wlPh}>{`${fmtTimes(wlPassMin.v)}（${wlPassMin.row.label}）`}</Slot>到{' '}
                      <Slot ph={wlPh}>{`${fmtTimes(wlPassMax.v)}（${wlPassMax.row.label}）`}</Slot>
                    </C>
                  )}
                </>
              )
            }
            sub={
              <>
                条长是相对原生的倍数（原生 = 1×），条端写实测的墙上时间：越短越好。紫条与灰条之间是 FUSE 机制的代价，橙条比紫条多出来的才是 RewindFS 自己的。
                {!wlPh && wlPassMin && wlPassMin.v < 1 && `“${wlPassMin.row.label}”上橙条比紫条还短一点：对照组的每个请求都要在后备文件系统上再做一次真正的系统调用，RewindFS 的元数据在内存里——不是它“比 FUSE 快”。`}
              </>
            }
            legend={sysLegend}
            note={wl?.note}
            chart={
              wl && (
                <>
                  <RatioBars rows={wl.rows} systems={r.systems} focus={focus} baseline={baseline} />
                  {wl.consistent && !wlPh && (
                    <p class="ev-wl__why" id="ev-workloads-compat">
                      <b>这同时是兼容性测试：</b>
                      每个负载的结果逐项核对过（目录树、git 提交哈希、程序输出、sqlite 查询），三类对象完全一致。
                    </p>
                  )}
                  {dm && <DaemonMemoryNote m={dm} kinds={wl.rows.length} />}
                </>
              )
            }
            table={
              wl && (
                <>
                  <DataTable caption="真实负载在三类对象上的耗时（越低越好）" cols={compareCols('x')} rows={wl.rows} />
                  {dm && <DaemonMemoryNote m={dm} kinds={wl.rows.length} />}
                </>
              )
            }
          />

          {showThreads && (
            <Region
              id="ev-threads"
              span={5}
              topic={TOPIC.threads}
              missing={!th}
              pending={waiting('threads')}
              wait="这里将是一组对照实验：FUSE 事件循环的线程数，乘以调度提示的开与关，看它们对核心频率、单路顺序读和并发随机读的影响。"
              placeholder={thPh}
              flag={flag}
              title={
                th?.headline ??
                (thFreq || thRead ? (
                  <>
                    <C>{th?.workers_default != null ? `默认的 ${th.workers_default} 个线程下，` : ''}加上调度提示：</C>
                    {thFreq && (
                      <C>
                        核心频率 <Slot ph={thPh}>{`${fmtNum(thFreq.off as number)} → ${fmtNum(thFreq.on as number)} MHz`}</Slot>
                        {thRead && '，'}
                      </C>
                    )}
                    {thRead && (
                      <C>
                        单路顺序读 <Slot ph={thPh}>{`${fmtNum(thRead.off as number)} → ${fmtNum(thRead.on as number)} ${thRead.unit}`}</Slot>
                      </C>
                    )}
                  </>
                ) : (
                  TOPIC.threads
                ))
              }
              sub={
                <>
                  服务器按负载调频{th && th.governors.length ? `（${th.governors.join('、')}）` : ''}：FUSE
                  请求被轮流派给守护进程的各个线程，每个线程都不够忙，所在的核心就一直停在低频。守护进程给自己的线程加上调度提示（uclamp.min）之后，核心才升到高频。
                  {!thPh && thUnsolved && th && (
                    <>
                      没有解决的部分：提示开着时，{thUnsolved.best.workers} 个线程的单路顺序读（{fmtNum(thUnsolved.best.value)} {thRead1?.unit}）仍然快于默认的 {th.workers_default} 个线程（{fmtNum(thUnsolved.dflt)}{' '}
                      {thRead1?.unit}）——线程数是并发与单路之间的取舍，提示只是缓解。
                    </>
                  )}
                </>
              }
              legend={THREADS_LEGEND}
              note={th?.note}
              chart={th && <ThreadsPanels group={th} />}
              table={th && <ThreadsTable group={th} />}
            />
          )}

          <Replay />
        </div>

        <Disclosure class="ev-cond" id="ev-conditions" summary="测试条件与原始数据" open={condOpen} onToggle={setCondOpen}>
          <dl class="ev-cond__env" aria-label="测试环境">
            {envItems
              .filter(([, v]) => v)
              .map(([k, v]) => (
                <div key={k}>
                  <dt>{k}</dt>
                  <dd>{v}</dd>
                </div>
              ))}
          </dl>
          {env.notes && <p>{env.notes}。</p>}
          <p>
            {'这一节的数字全部取自评测汇总 '}
            <span class="code">{r.source}</span>
            {/* 生成日期只在已有实测数据时才有意义 */}
            {!allPlaceholder && r.generated_at ? `（生成于 ${r.generated_at.slice(0, 10)}）` : ''}
            {'：转换时只搬运、不推算，比率与倍数由页面从原始计数算出。各图的测法，点标题旁的“怎么测的”。'}
          </p>
          {casts.length > 0 && (
            <>
              <p>
                {`“真机回放”的 ${casts.length} 段是${casts.every((c) => c.mounted) ? '在这台服务器的真实挂载点上' : '在这台服务器上'}录下的终端（asciicast v2），未经剪辑，只压缩了等待时间：`}
              </p>
              <ul class="ev-cond__casts">
                {casts.map((c) => (
                  <li key={c.name}>
                    {`${c.title}：`}
                    <span class="code">{c.file}</span>
                    {c.when && (
                      <>
                        {'，录制于 '}
                        <time dateTime={c.when.iso}>{c.when.text}</time>
                      </>
                    )}
                    {`，时长 ${c.duration}`}
                    {c.rawDuration && `（录制时 ${c.rawDuration}）`}
                  </li>
                ))}
              </ul>
            </>
          )}
        </Disclosure>
      </div>
    </section>
  );
}

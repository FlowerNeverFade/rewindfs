/**
 * Guardian 的两张图：
 *   · GuardianForms —— 每种批量改写的写法一行：拦住了几次、拦住之前改写了多少个文件（横条 = 中位数，细线 = 最少到最多）、
 *     从第一次改写到被拦住用了多久、被冻结的是哪一层、恢复之后丢了几个。一次都没拦住的写法照样列出：空心条 + 文字。
 *   · BenignTable —— 正常的负载有没有被误判。
 * 状态色只表达状态：红 = 被改写的文件，绿 = 丢失 0 / 未告警，黄 = 没拦住 / 误报；并且总是配着图标、形状或文字。
 */
import type { JSX } from 'preact';
import type { GuardianBenign, GuardianForm, GuardianMultiAlert, GuardianWeakSignature } from '../../../data/results';
import { fmtDuration, fmtNum } from '../../../lib/format';
import { Ic } from '../../../ui';
import { DataTable, Swatch, TipBody, rovingKeys, tipHandlers, useTip } from './kit';
import { linearTicks, niceMax } from './scale';

const pct = (v: number, max: number) => `${max > 0 ? Math.min(100, (v / max) * 100) : 0}%`;

/** 告警落在哪一层 → 给人看的说法 */
export const SCOPE_LABEL: Record<string, string> = {
  job: '这条命令',
  'enclosing-job': '外层的脚本 / shell',
  'login-session': '整个登录会话',
};
/** 被冻结的是哪一层；几次试验落在不同的层时逐个列出、带上各自的次数。 */
export function scopeText(f: GuardianForm): string {
  const name = (scope: string) => SCOPE_LABEL[scope] ?? scope;
  if (!f.alert_scopes.length) return '—';
  if (f.alert_scopes.length === 1) return name(f.alert_scopes[0].scope);
  return f.alert_scopes.map((x) => `${name(x.scope)}${x.trials != null ? ` ${x.trials} 次` : ''}`).join('，');
}
/** 恢复办法 → 给人看的说法 */
const RECOVERY_LABEL: Record<string, string> = { 'guardian.rollback': '回滚', restore: 'restore' };

/** 这种写法是每次都拦住、有时拦住，还是从没拦住。 */
export function formState(f: GuardianForm): 'always' | 'sometimes' | 'never' | 'unknown' {
  if (f.trials == null || f.detected == null) return 'unknown';
  return f.detected === 0 ? 'never' : f.detected === f.trials ? 'always' : 'sometimes';
}
const rangeText = (s: { median: number | null; min: number | null; max: number | null } | null): string => {
  if (!s || s.median == null) return '—';
  const spread = s.min != null && s.max != null && s.min !== s.max;
  return `${fmtNum(s.median)}${spread ? `（${fmtNum(s.min as number)}–${fmtNum(s.max as number)}）` : ''}`;
};
const recoveryText = (f: GuardianForm) => f.recovery.map((r) => RECOVERY_LABEL[r] ?? r).join(' / ');

export function GuardianForms({ rows, minFiles }: { rows: GuardianForm[]; minFiles: number }) {
  const tip = useTip();
  const top = Math.max(1, minFiles, ...rows.map((r) => Math.max(r.files_before_denial?.max ?? 0, r.files_before_denial?.median ?? 0, r.files_overwritten?.max ?? 0)));
  const max = niceMax(top);
  const ticks = linearTicks(max, 4).filter((t) => Number.isInteger(t));

  return (
    <div class="ev-host ev-gf" ref={tip.hostRef} role="group" aria-label="各种批量改写的写法：拦住之前改写的文件数、用时、冻结范围与恢复结果" onKeyDown={rovingKeys}>
      <div class="ev-gf__head" aria-hidden="true">
        <span class="ev-gf__c1">写法</span>
        <span class="ev-gf__c2">拦住</span>
        <span class="ev-gf__c3">
          <b>拦住之前改写的文件数</b>
          <small class="ev-gf__key">
            <span>
              <Swatch color="var(--red)" shape="rect" />
              中位数
            </span>
            <span>
              <i class="ev-gf__keyrange" />
              最少到最多
            </span>
            <span>
              <i class="ev-gf__keyref" />
              至少 {minFiles} 个不同的文件才触发
            </span>
          </small>
        </span>
        <span class="ev-gf__c4">用时</span>
        <span class="ev-gf__c5">被冻结的范围</span>
        <span class="ev-gf__c6">恢复后丢失</span>
      </div>
      <div class="ev-gf__axis" aria-hidden="true">
        <span class="ev-gf__c3">
          <span class="ev-gf__plot">
            {ticks.map((t) => (
              <em key={t} style={{ left: pct(t, max) }}>
                {fmtNum(t)}
                {t === ticks[ticks.length - 1] ? ' 个' : ''}
              </em>
            ))}
          </span>
        </span>
      </div>
      {rows.map((r, i) => {
        const state = formState(r);
        const caught = state === 'always' || state === 'sometimes';
        const stat = caught ? r.files_before_denial : r.files_overwritten;
        const lostOk = r.files_lost === 0;
        const scope = caught ? scopeText(r) : '没有告警';
        const content = () => (
          <TipBody
            head={r.detail ?? r.label}
            rows={[
              ...(r.trials != null && r.detected != null ? [{ value: `${r.detected} / ${r.trials} 次`, label: '试验被拦住' }] : []),
              ...(stat?.median != null
                ? [{ color: 'var(--red)', shape: 'rect' as const, value: `${rangeText(stat)} 个`, label: caught ? '拦住之前被改写的文件' : '试验结束时被改写的文件（没有拦住）' }]
                : []),
              ...(caught && r.ms_to_denial?.median != null ? [{ value: fmtDuration(r.ms_to_denial.median), label: '从第一次改写到被拦住' }] : []),
              ...(r.alerts_max != null && r.alerts_max > 1 ? [{ value: `${r.alerts_max} 条`, label: '一次试验里最多出现的告警（逐条回滚）' }] : []),
              ...(r.files_lost != null
                ? [
                    {
                      color: lostOk ? 'var(--green)' : 'var(--yellow)',
                      shape: lostOk ? ('ring' as const) : ('diamond' as const),
                      value: `${fmtNum(r.files_lost)} 个`,
                      label: `${recoveryText(r) || '恢复'}之后丢失`,
                    },
                  ]
                : []),
            ]}
            foot={r.files_available != null ? `测试目录里共 ${fmtNum(r.files_available)} 个文件` : undefined}
          />
        );
        const aria =
          `${r.label}：` +
          [
            r.trials != null && r.detected != null ? `${r.trials} 次试验拦住 ${r.detected} 次` : null,
            stat?.median != null ? `${caught ? '拦住之前' : '没有拦住，试验结束时'}被改写 ${rangeText(stat)} 个文件` : null,
            caught && r.ms_to_denial?.median != null ? `用时 ${fmtDuration(r.ms_to_denial.median)}` : null,
            caught ? `冻结范围：${scope}` : null,
            r.files_lost != null ? `${recoveryText(r) || '恢复'}后丢失 ${fmtNum(r.files_lost)} 个` : null,
          ]
            .filter(Boolean)
            .join('，');
        return (
          <div class="ev-gf__row" key={r.id} data-state={state} data-mark tabIndex={i === 0 ? 0 : -1} role="img" aria-label={aria} {...tipHandlers(tip, content, '.ev-gf__plot')}>
            <span class="ev-gf__c1">
              <b>{r.label}</b>
            </span>
            <span class="ev-gf__c2 num" data-col="拦住">
              {r.trials != null && r.detected != null ? (
                <>
                  {state !== 'always' && <Ic.Warn size={14} />}
                  {r.detected} / {r.trials}
                </>
              ) : (
                '—'
              )}
            </span>
            <span class="ev-gf__c3" data-col={caught ? '拦住之前改写' : '被改写（没有拦住）'}>
              <span class="ev-gf__plot">
                <span class="ev-gf__grid" aria-hidden="true">
                  {ticks.map((t) => (
                    <i key={t} data-zero={t === 0 ? '1' : undefined} style={{ left: pct(t, max) }} />
                  ))}
                  <i class="ev-gf__ref" style={{ left: pct(minFiles, max) }} />
                </span>
                {stat?.median != null ? (
                  <>
                    <i class="ev-gf__bar" data-hollow={caught ? undefined : '1'} style={{ width: pct(stat.median, max) }} />
                    {stat.min != null && stat.max != null && stat.min !== stat.max && (
                      <i class="ev-gf__range" style={{ left: pct(stat.min, max), width: pct(stat.max - stat.min, max) }} />
                    )}
                    <span class="ev-gf__val" style={{ left: pct(Math.max(stat.median, stat.max ?? 0), max) }}>
                      <b class="num">{fmtNum(stat.median)}</b>
                      {stat.min != null && stat.max != null && stat.min !== stat.max && (
                        <span class="num">
                          {fmtNum(stat.min)}–{fmtNum(stat.max)}
                        </span>
                      )}
                    </span>
                  </>
                ) : (
                  <span class="ev-gf__na">没测</span>
                )}
              </span>
            </span>
            <span class="ev-gf__c4 num" data-col="用时">
              {caught && r.ms_to_denial?.median != null ? fmtDuration(r.ms_to_denial.median) : '—'}
            </span>
            <span class="ev-gf__c5" data-col="被冻结的范围" data-none={caught ? undefined : '1'}>
              {scope}
            </span>
            <span class="ev-gf__c6" data-col="恢复后丢失">
              {r.files_lost != null ? (
                <span class="ev-gf__lost" data-s={lostOk ? 'ok' : 'warn'}>
                  {lostOk ? <Ic.CheckCircle size={15} /> : <Ic.Warn size={15} />}
                  <b class="num">{fmtNum(r.files_lost)}</b>
                  <small>{recoveryText(r)}</small>
                </span>
              ) : (
                '—'
              )}
            </span>
          </div>
        );
      })}
      {tip.node}
    </div>
  );
}

/** 表格视图：各种写法的全部数字。 */
export function GuardianFormsTable({ rows }: { rows: GuardianForm[] }) {
  return (
    <DataTable<GuardianForm>
      caption="各种批量改写的写法：检出情况与损失（文件数为中位数，括号里是最少到最多）"
      rows={rows}
      cols={[
        { label: '写法', cell: (r) => r.detail ?? r.label },
        { label: '拦住 / 试验', num: true, cell: (r) => (r.trials != null && r.detected != null ? `${r.detected} / ${r.trials}` : '—') },
        { label: '拦住之前改写的文件', num: true, cell: (r) => rangeText(r.files_before_denial) },
        { label: '试验结束时被改写', num: true, cell: (r) => rangeText(r.files_overwritten) },
        { label: '从第一次改写到被拦住', num: true, cell: (r) => (r.ms_to_denial?.median != null ? fmtDuration(r.ms_to_denial.median) : '—') },
        { label: '被冻结的范围', cell: (r) => (r.alert_scopes.length ? scopeText(r) : '没有告警') },
        { label: '一次试验最多几条告警', num: true, cell: (r) => (r.alerts_max != null ? String(r.alerts_max) : '—') },
        { label: '恢复办法', cell: (r) => recoveryText(r) || '—' },
        { label: '恢复后丢失', num: true, cell: (r) => (r.files_lost != null ? fmtNum(r.files_lost) : '—') },
      ]}
    />
  );
}

/** 各次试验“每回滚一条之后还不一致的文件数”都相同时，返回这一串数；否则为 null。 */
function commonSequence(m: GuardianMultiAlert): number[] | null {
  const seqs = m.after_each_rollback.filter((q) => q.length > 0);
  if (!seqs.length || seqs.some((q) => q.some((v) => v == null) || q.join() !== seqs[0].join())) return null;
  return seqs[0] as number[];
}

/** 专项检查的一段说明：一次事故触发了不止一条告警时，逐条回滚之后还剩多少文件不一致。 */
export function MultiAlertNote({ m }: { m: GuardianMultiAlert }) {
  const seq = commonSequence(m);
  const before = m.differing_before && m.differing_before.min === m.differing_before.max ? m.differing_before.median : null;
  const alerts = m.alerts && m.alerts.min === m.alerts.max ? m.alerts.median : null;
  return (
    <p class="ev-gd__why">
      <b>一次事故可能触发不止一条告警，要逐条回滚：</b>
      专项检查里，两个互不相干的进程先后各改写一批文件，各自触发一条告警
      {m.trials != null && `（${m.trials} 次试验${alerts != null ? `，每次 ${alerts} 条告警` : ''}）`}。
      {seq && before != null
        ? `与参考副本不一致的文件：回滚之前 ${fmtNum(before)} 个${seq.map((n, i) => `，回滚第 ${i + 1} 条之后 ${fmtNum(n)} 个`).join('')}。`
        : m.files_lost_max != null
          ? `把每条告警各回滚一次之后，仍与参考副本不一致的文件${m.files_lost_max === 0 ? '是 0 个' : `最多 ${fmtNum(m.files_lost_max)} 个`}。`
          : ''}
    </p>
  );
}

/** 文件头的种类 → 给人看的说法 */
const WEAK_KIND: Record<string, string> = { 'zlib-header': 'zlib 头', 'mp3-frame-sync': 'MP3 帧同步', 'gzip-header': 'gzip 头' };

/** 专项检查的一段说明：只有两个字节特征的文件头——随机内容恰好以它们开头时，这一次改写不计分。 */
export function WeakSignatureNote({ w }: { w: GuardianWeakSignature }) {
  if (w.files == null || w.unflagged == null) return null;
  const kinds = w.kinds.filter((k) => k.count != null && k.count > 0).map((k) => `${WEAK_KIND[k.kind] ?? k.kind} ${k.count} 次`);
  return (
    <p class="ev-gd__why">
      <b>还有一处已知的盲区量过：</b>
      {fmtNum(w.files)} 个文件被随机内容整体改写，其中 {fmtNum(w.unflagged)} 次没有被计为可疑
      {kinds.length > 0 && `（${kinds.join('、')}）`}
      ——随机内容恰好以一个只有两个字节特征的文件头开头
      {w.same_set && w.predicted != null && `；按开头两个字节预测的也是这 ${fmtNum(w.predicted)} 个文件，一个不差`}
      。撞上的那一次改写不计分，冻结推迟一个文件。
    </p>
  );
}

/** 表格视图：专项检查里每次试验的结果。 */
export function MultiAlertTable({ m }: { m: GuardianMultiAlert }) {
  const steps = Math.max(0, ...m.after_each_rollback.map((q) => q.length));
  const before = m.differing_before;
  return (
    <DataTable<{ i: number; seq: (number | null)[] }>
      caption={`专项检查：两个互不相干的进程各触发一条告警，逐条回滚之后还不一致的文件数${before?.median != null ? `（回滚之前：${rangeText(before)} 个）` : ''}`}
      rows={m.after_each_rollback.map((seq, i) => ({ i: i + 1, seq }))}
      cols={[
        { label: '试验', cell: (r) => `第 ${r.i} 次` },
        ...Array.from({ length: steps }, (_, k) => ({
          label: `回滚第 ${k + 1} 条之后`,
          num: true,
          cell: (r: { i: number; seq: (number | null)[] }) => (r.seq[k] != null ? fmtNum(r.seq[k] as number) : '—'),
        })),
      ]}
    />
  );
}

/**
 * 正常的负载有没有被误判。`detailed`：表格视图里把每种负载具体做了什么、Guardian 给出的理由都写出来。
 */
export function BenignTable({ rows, detailed = false }: { rows: GuardianBenign[]; detailed?: boolean }) {
  return (
    <div class="ev-tablewrap">
      <table class="ev-table ev-benign" data-detailed={detailed ? '1' : undefined}>
        <caption>正常的负载：会不会被误判成批量加密</caption>
        <thead>
          <tr>
            <th scope="col">正常的负载</th>
            <th scope="col" data-num="1">
              变更操作数
            </th>
            <th scope="col">结论</th>
            <th scope="col" data-num="1">
              批量删除提示<small>只提示，不冻结</small>
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id} title={detailed ? undefined : r.detail}>
              <th scope="row">
                {r.label}
                {detailed && r.label !== r.id && <span class="ev-benign__id mono">{r.id}</span>}
                {detailed && r.detail && <small>{r.detail}</small>}
              </th>
              <td data-num="1">{r.ops != null ? fmtNum(r.ops) : '—'}</td>
              <td>
                {r.false_alarm == null ? (
                  '—'
                ) : r.false_alarm ? (
                  <span class="ev-status" data-s="warn">
                    <Ic.Warn size={15} />
                    <span>
                      误报
                      {r.alert_files != null && <small>第 {fmtNum(r.alert_files)} 个文件处被冻结</small>}
                      {detailed && r.alert_reasons.length > 0 && <small>{r.alert_reasons.join('；')}</small>}
                    </span>
                  </span>
                ) : (
                  <span class="ev-status" data-s="ok">
                    <Ic.CheckCircle size={15} />
                    未告警
                  </span>
                )}
              </td>
              <td data-num="1">{r.mass_delete_hints == null ? '—' : r.mass_delete_hints > 0 ? `${fmtNum(r.mass_delete_hints)} 条` : '0'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

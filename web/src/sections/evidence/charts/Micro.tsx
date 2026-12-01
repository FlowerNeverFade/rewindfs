/**
 * 写入流水线各阶段的单线程吞吐（内核库的微基准，不经过 FUSE）：一张小表。
 * 行是阶段，列是数据种类；每一列里最慢的那个单独阶段标出来——它就是“RewindFS 自己的工作”里最花时间的一环。
 */
import type { MicroGroup, MicroRow } from '../../../data/results';
import { fmtNum } from '../../../lib/format';

/** 某种数据上最慢的单独阶段（不含“合起来的路径”）。 */
export function slowestStage(group: MicroGroup, pattern: string): MicroRow | null {
  let best: MicroRow | null = null;
  for (const r of group.rows) {
    const v = r.values[pattern];
    if (!r.stage || v == null) continue;
    if (!best || v < (best.values[pattern] as number)) best = r;
  }
  return best;
}

export function MicroTable({ group }: { group: MicroGroup }) {
  const slow = Object.fromEntries(group.patterns.map((p) => [p.id, slowestStage(group, p.id)?.id]));
  const unit = group.rows.find((r) => r.unit)?.unit ?? '';
  const parts: [string, MicroRow[]][] = [
    ['单独的阶段', group.rows.filter((r) => r.stage)],
    ['合起来的路径', group.rows.filter((r) => !r.stage)],
  ];
  return (
    <div class="ev-tablewrap">
      <table class="ev-table ev-micro">
        <caption>写入流水线各阶段的单线程吞吐{unit && `（${unit}）`}</caption>
        <thead>
          <tr>
            <th scope="col">{unit ? `吞吐（${unit}）` : '吞吐'}</th>
            {group.patterns.map((p) => (
              <th scope="col" data-num="1" key={p.id}>
                {p.label}
              </th>
            ))}
          </tr>
        </thead>
        {parts
          .filter(([, rows]) => rows.length > 0)
          .map(([name, rows]) => (
            <tbody key={name}>
              <tr class="ev-res__group">
                <th scope="colgroup" colSpan={group.patterns.length + 1}>
                  {name}
                </th>
              </tr>
              {rows.map((r) => (
                <tr key={r.id}>
                  <th scope="row">
                    {r.label}
                    {r.detail && <small>{r.detail}</small>}
                  </th>
                  {group.patterns.map((p) => {
                    const v = r.values[p.id];
                    const slowest = slow[p.id] === r.id;
                    return (
                      <td data-num="1" key={p.id} data-slow={slowest ? '1' : undefined} title={slowest ? '这一列里最慢的单独阶段' : undefined}>
                        {slowest && <span class="ev-micro__mark">最慢</span>}
                        {v != null ? fmtNum(v) : '—'}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          ))}
      </table>
    </div>
  );
}

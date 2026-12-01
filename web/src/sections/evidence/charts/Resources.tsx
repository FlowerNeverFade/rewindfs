/**
 * 资源开销：只有三个规模、九个指标，表格比图更直接。
 * 规模横着排（一列一个规模），指标竖着排：窄栏里也放得下，横向读一行就是“随规模怎么涨”。
 */
import type { ResourceRow } from '../../../data/results';
import { fmtBytes, fmtDuration, fmtNum } from '../../../lib/format';

const MIB = 1024 * 1024;

interface Metric {
  label: string;
  /** 缩进一级：是上一行的补充 */
  sub?: boolean;
  /** 这一行是这张表要说的重点 */
  strong?: boolean;
  cell: (r: ResourceRow) => string;
}

const dash = (v: number | null, fmt: (v: number) => string) => (v != null ? fmt(v) : '—');

const METRICS: { group: string; rows: Metric[] }[] = [
  {
    group: '内存',
    rows: [
      { label: '建好之后，守护进程的常驻内存', strong: true, cell: (r) => dash(r.rss_mb_after_build, (v) => fmtBytes(v * MIB)) },
      { label: '那时的版本数', sub: true, cell: (r) => dash(r.versions_after_build, fmtNum) },
      { label: '三轮“删光—恢复—改写—撤销”之后', strong: true, cell: (r) => dash(r.rss_mb_after_rounds, (v) => fmtBytes(v * MIB)) },
      { label: '那时的版本数', sub: true, cell: (r) => dash(r.versions_after_rounds, fmtNum) },
    ],
  },
  {
    group: '磁盘',
    rows: [{ label: '建好之后，事务日志的大小', cell: (r) => dash(r.journal_bytes_after_build, fmtBytes) }],
  },
  {
    group: '重新挂载',
    rows: [
      { label: '正常卸载之后', cell: (r) => dash(r.mount_clean_secs, (v) => fmtDuration(v * 1000)) },
      { label: 'kill -9 之后（要重放日志）', cell: (r) => dash(r.mount_kill9_secs, (v) => fmtDuration(v * 1000)) },
    ],
  },
  {
    group: '遍历整棵树（第二遍，内核缓存已热）',
    rows: [
      { label: '当前目录树', cell: (r) => dash(r.walk_live_warm_secs, (v) => fmtDuration(v * 1000)) },
      { label: '历史视图', cell: (r) => dash(r.walk_history_warm_secs, (v) => fmtDuration(v * 1000)) },
    ],
  },
];

export function ResourceTable({ rows }: { rows: ResourceRow[] }) {
  return (
    <div class="ev-tablewrap">
      <table class="ev-table ev-res">
        <caption>不同文件数下守护进程的内存、日志、挂载与遍历耗时</caption>
        <thead>
          <tr>
            <th scope="col">挂载点里的文件数</th>
            {rows.map((r) => (
              <th scope="col" data-num="1" key={r.files}>
                {fmtNum(r.files)}
              </th>
            ))}
          </tr>
        </thead>
        {METRICS.map((g) => (
          <tbody key={g.group}>
            <tr class="ev-res__group">
              <th scope="colgroup" colSpan={rows.length + 1}>
                {g.group}
              </th>
            </tr>
            {g.rows.map((m, i) => (
              <tr key={i} data-sub={m.sub ? '1' : undefined} data-strong={m.strong ? '1' : undefined}>
                <th scope="row">{m.label}</th>
                {rows.map((r) => (
                  <td data-num="1" key={r.files}>
                    {m.cell(r)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        ))}
      </table>
    </div>
  );
}

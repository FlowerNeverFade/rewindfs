/**
 * 相关工作：一张如实的对比表（数据见 src/data/related.ts）。
 * “是 / 部分 / 否”同时用形状和文字表示，不只靠颜色。
 */
import './related.css';
import { RELATED, type Level } from '../../data/related';

const LEVEL_TEXT: Record<Level, string> = { yes: '是', partial: '部分', no: '否' };

function Cell({ v }: { v: [Level, string?] }) {
  const [level, detail] = v;
  return (
    <td class="rl-cell" data-level={level}>
      <span class="rl-mark" aria-hidden="true" />
      <span class="rl-level">{LEVEL_TEXT[level]}</span>
      {detail && <span class="rl-detail">{detail}</span>}
    </td>
  );
}

export function Related() {
  return (
    <div class="rl" id="related">
      <div class="rl__text">
        <h3 class="h3">相关工作</h3>
        <p>
          让文件系统自己保留历史并不是新想法。这张表列出与 RewindFS 最接近的几项工作，以及它和它们的差别：RewindFS 做的是在用户态把写级版本化、内容寻址去重、按进程审计和异常写入熔断合在一起。
        </p>
        <p class="rl__fine">
          三列“是 / 部分 / 否”是我们根据各项目的论文与文档做的归纳，“部分”表示有类似能力但形态不同；每行末尾是出处。
        </p>
      </div>
      <div class="rl__table">
        <table>
          <thead>
            <tr>
              <th scope="col">系统</th>
              <th scope="col">形态</th>
              <th scope="col">持续版本化</th>
              <th scope="col">进程级审计</th>
              <th scope="col">主动拦截</th>
              <th scope="col">它做了什么，差别在哪</th>
            </tr>
          </thead>
          <tbody>
            {RELATED.map((r) => (
              <tr key={r.id} data-self={r.self ? '1' : undefined}>
                <th scope="row">
                  {r.name}
                  <span class="rl-venue">{r.venue}</span>
                </th>
                <td class="rl-form">{r.form}</td>
                <Cell v={r.versioning} />
                <Cell v={r.audit} />
                <Cell v={r.guard} />
                <td class="rl-note">
                  {r.note}
                  {!r.self && (
                    <a class="rl-src" href={r.source.url} target="_blank" rel="noreferrer">
                      {r.source.label}
                    </a>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

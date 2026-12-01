/**
 * Guardian 的计分规则：实验台下面的一张表，把“评分是怎么加出来的”交代清楚。
 *
 * 分值来自内核源码（src/data/guardian.ts 的注释里有出处），并由 tests/guardian-rules.test.ts 在真实内核上逐行核对；
 * 阈值、窗口、最少文件数直接读内核的配置。名称与说明文档 / PPT 里的同一张图一致。
 */
import './guardrules.css';
import type { DriverKind, GuardConfig } from '../../api/types';
import { GUARD_EXEMPT, GUARD_RULES, TWO_BYTE_HEADERS } from '../../data/guardian';
import { results } from '../../data/results';
import { fmtNum, fmtPct } from '../../lib/format';
import { Ic } from '../../ui';

export function GuardRules({ config, kind }: { config: GuardConfig | null; kind: DriverKind }) {
  const max = Math.max(...GUARD_RULES.map((r) => r.score));
  const win = config ? Math.round(config.window_ms / 1000) : null;
  // 评测里对这处盲区的专项检查（没有数据时这句不出现）
  const weak = results.placeholder || results.provisional ? null : (results.guardian?.weak_signature ?? null);
  return (
    <section class="gr" aria-labelledby="gr-title">
      <div class="gr__main">
        <h4 class="gr__title" id="gr-title">
          评分是怎么加出来的
        </h4>
        <p class="gr__lead">
          Guardian 先问一句：这次写入<b>像不像密文</b>——熵够高（{config ? `≥ ${config.entropy_high} bit/byte` : '接近 8 bit/byte'}），而且文件头不是压缩包、图片这类本来就高熵的格式。
          像，才按下面的情形计分；分数记在<b>作业</b>名下，也就是一条命令和它派生的整棵进程树，
          并且沿着“谁启动了它”一层层向外累计：作业、启动它的脚本、再到 shell。把活儿拆给许多进程躲不过去——证据会在启动它们的那一层汇齐。
        </p>
        <table class="gr__table">
          <thead>
            <tr>
              <th scope="col">情形</th>
              <th scope="col">什么时候记这一笔</th>
              <th scope="col" class="gr__num">
                分值
              </th>
            </tr>
          </thead>
          <tbody>
            {GUARD_RULES.map((r) => (
              <tr key={r.id}>
                <th scope="row">{r.name}</th>
                <td>{r.when}</td>
                <td class="gr__num">
                  <span class="gr__bar" aria-hidden="true">
                    <i style={{ width: `${(r.score / max) * 100}%` }} />
                  </span>
                  <b class="num">{r.score}</b>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {kind === 'mock' && <p class="gr__mock">当前运行的是 JS 模拟内核：它的评分是近似实现，上面实验台里的数值与这张表对不上；这张表描述的是真实内核。</p>}
      </div>

      <aside class="gr__side">
        <div class="gr__trip">
          <h5>
            <Ic.ShieldAlert size={16} />
            什么时候告警
          </h5>
          {config && win != null ? (
            <p>
              同一层（一个作业，或者启动了一批作业的脚本、shell）在 <b class="num">{win} 秒</b>的滑动窗口里，总分达到 <b class="num">{config.threshold}</b>，并且涉及不少于 <b class="num">{config.min_files}</b> 个不同的文件。
              两条要同时满足：只动一个文件，分再高也不算“成批”。由里向外逐层判定，最先越线的那一层被熔断。
            </p>
          ) : (
            <p>内核就绪后在这里显示它的阈值配置。</p>
          )}
          <p class="gr__then">
            告警之后怎么办由模式决定：只告警；<b>熔断</b>（默认）——这个作业此后的写入一律被拒绝；或者熔断后自动回滚。触发告警的那一次写入本身已经落盘，所以损失是“最初的几个文件”，而它们都留着旧版本。
          </p>
        </div>
        <div class="gr__skip">
          <h5>不计分的情形</h5>
          <ul>
            {GUARD_EXEMPT.map((t) => (
              <li key={t}>{t}</li>
            ))}
          </ul>
        </div>
      </aside>

      {/* 拦不住的情形也要说清楚：每一条都在真实内核上核对过（tests/guardian-rules.test.ts） */}
      <div class="gr__blind">
        <h5>
          <Ic.Warn size={16} />
          已知的盲区
        </h5>
        <ul>
          <li>
            <b>改得比窗口还慢</b>
            {win != null && config ? `隔 ${win} 秒以上才改一个文件：窗口里攒不够分，也凑不齐 ${config.min_files} 个文件。` : '改得比检测窗口还慢：窗口里攒不够分。'}
            “实测证据”里有这一行——检测不到。
          </li>
          <li>
            <b>带着合法文件头的密文</b>
            “不计分”的第一条是把双刃剑：给密文加上一个压缩包的文件头，这一次改写就不计分。不这样放过，压缩、打包、存图片都会被误报。
          </li>
          <li>
            <b>碰巧撞上文件头的随机内容</b>
            {TWO_BYTE_HEADERS.kinds.join('、')} 的文件头只有两个字节的特征。纯随机的内容有 {TWO_BYTE_HEADERS.count} / {fmtNum(TWO_BYTE_HEADERS.of)}（约{' '}
            {fmtPct(TWO_BYTE_HEADERS.count / TWO_BYTE_HEADERS.of, 2)}）的概率恰好以它们开头：这一次改写不计分，熔断推迟一个文件。
            {weak && weak.files != null && weak.unflagged != null && `评测里量过：${fmtNum(weak.files)} 个文件被随机内容改写，撞上 ${fmtNum(weak.unflagged)} 次。`}
          </li>
          <li>
            <b>编码成文本的密文</b>
            把密文再编码成 base64 之类的文本，每个字节的熵只有 6 bit 上下，够不到“像密文”的门槛{config ? `（${config.entropy_high}）` : ''}。
          </li>
        </ul>
        <p>
          这些情形下告警会缺席，或者晚到一步；但被改写的文件一个版本都没有丢，<span class="code">rewind restore</span> 能全部找回。Guardian 做的是把损失限制在最初的几个文件之内；“不丢数据”靠的是版本历史本身。
        </p>
      </div>
    </section>
  );
}

/**
 * 实时模式下驾驶舱顶部的状态栏：如实标明“实时模式 · 已连接到 <挂载点>”，
 * 给出守护进程的身份（进程号、已运行多久）、FUSE 请求的实时速率、容量概况；连接断开时变成醒目的提示。
 *
 * 这里没有一键场景：真实挂载点上的文件操作来自 FUSE（任何程序），页面只负责看和倒带。
 */
import './livebar.css';
import { useMemo } from 'preact/hooks';
import type { Session } from '../../core/session';
import { fmtBytes, fmtNum, fmtRatio, fmtUptime } from '../../lib/format';
import { Ic } from '../../ui';
import { fuseRate } from './perf';

/** 最近一分钟的 FUSE 请求速率：每秒一格的细柱。 */
function RateSpark({ session }: { session: Session }) {
  const { samples, current, total } = fuseRate(session).value;
  const W = 132;
  const H = 26;
  const N = 60;
  const max = Math.max(4, ...samples);
  const bw = W / N;
  const bars = useMemo(
    () =>
      samples.map((v, i) => {
        const h = v <= 0 ? 0 : Math.max(1.5, (v / max) * (H - 3));
        return { x: (N - samples.length + i) * bw, h };
      }),
    [samples, max, bw],
  );
  return (
    <div class="pg-lb__rate" title="守护进程每秒处理的 FUSE 请求数（最近一分钟，每秒一格）；页面自己的轮询走 HTTP，不计在内">
      <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`最近一分钟的 FUSE 请求速率，当前每秒 ${current} 次`}>
        <line class="pg-lb__base" x1="0" x2={W} y1={H - 0.5} y2={H - 0.5} />
        {bars.map((b, i) => (b.h > 0 ? <rect key={i} class="pg-lb__bar" x={b.x + 0.5} y={H - 1 - b.h} width={Math.max(1, bw - 1)} height={b.h} rx="0.6" /> : null))}
      </svg>
      <div class="pg-lb__ratetext">
        <span>FUSE 请求</span>
        <b class="num">
          {current > 0 ? `${fmtNum(current)} 次/秒` : '空闲'}
          <span class="faint"> · 共 {fmtNum(total)}</span>
        </b>
      </div>
    </div>
  );
}

function Stats({ session }: { session: Session }) {
  const st = session.stats.value;
  if (!st) return null;
  return (
    <dl class="pg-sb__stats" title="右下角“存储”标签页里有详细数字">
      <div>
        <dt>文件 / 版本</dt>
        <dd class="num">
          {fmtNum(st.files_live)} / {fmtNum(st.versions_total)}
        </dd>
      </div>
      <div>
        <dt>全部版本</dt>
        <dd class="num">{fmtBytes(st.logical_history_bytes)}</dd>
      </div>
      <div>
        <dt>实际占用</dt>
        <dd class="num">{fmtBytes(st.stored_bytes)}</dd>
      </div>
      <div data-accent="1">
        <dt>节省</dt>
        <dd class="num">{fmtRatio(st.overall_ratio)}</dd>
      </div>
    </dl>
  );
}

export function LiveBar({ session }: { session: Session }) {
  const info = session.info.value;
  const lost = session.lostSince.value;
  // 每秒随 session.now 重绘：运行时长从 info.uptime_s 续算
  const tick = session.now.value;
  const uptime = info?.uptime_s != null ? info.uptime_s * 1000 + Math.max(0, Date.now() - session.infoAt) : null;
  void tick;
  return (
    <div class="pg-sb pg-sb--live" data-lost={lost != null ? '1' : undefined}>
      <div class="pg-sb__row pg-lb__row">
        <span class="pg-sb__live" data-lost={lost != null ? '1' : undefined}>
          <i />
          实时模式
        </span>
        <p class="pg-lb__where">
          <span class="pg-lb__verb">{lost != null ? '连接已断开' : '已连接到'}</span>
          <code class="code pg-lb__mnt" title={info?.mountpoint}>
            <bdi>{info?.mountpoint ?? '（守护进程没有报告挂载点）'}</bdi>
          </code>
        </p>
        <dl class="pg-lb__meta">
          {info?.pid != null && (
            <div>
              <dt>守护进程</dt>
              <dd class="num">pid {info.pid}</dd>
            </div>
          )}
          {uptime != null && (
            <div>
              <dt>已运行</dt>
              <dd class="num">{fmtUptime(uptime)}</dd>
            </div>
          )}
          {info && (
            <div>
              <dt>内核</dt>
              <dd class="num">{info.version}</dd>
            </div>
          )}
        </dl>
        <RateSpark session={session} />
        <Stats session={session} />
      </div>
      {lost != null ? (
        <div class="pg-sb__say pg-sb__lost" role="alert">
          <Ic.Warn size={18} />
          <p>
            <b>{session.error.value ?? '连不上守护进程'}。</b> 已经 {fmtUptime(Math.max(1000, Date.now() - lost))}没有拿到新数据，页面每半秒重试一次；下面是断开前最后看到的状态，这期间的按钮都不会生效。
          </p>
        </div>
      ) : (
        <div class="pg-sb__say pg-lb__say">
          <Ic.Radio size={16} />
          <p>
            下面是这个挂载点此刻的真实状态，每半秒刷新一次。在挂载点里用任何程序读写文件，操作都会出现在这里；
            “恢复”“撤销”“回滚”改的是<b>真实数据</b>，所以按钮要点两次才执行。这里没有模拟的文件操作——要写文件，请到挂载点里去。
          </p>
        </div>
      )}
    </div>
  );
}

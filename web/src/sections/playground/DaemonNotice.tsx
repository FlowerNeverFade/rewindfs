/**
 * 同一个地址上有 RewindFS 守护进程，但页面没能连上它（地址里漏了令牌，或令牌已经失效）。
 * 这时页面运行的是浏览器里的演示内核 —— 必须醒目地说明“下面不是你的挂载点”，不能让人把演示当成自己的数据。
 * 页面最上方放一份（一打开就看到），驾驶舱上方再放一份（滚到那里时仍然看得到）。
 */
import './livebar.css';
import type { Session } from '../../core/session';
import { Ic } from '../../ui';

export function DaemonNotice({ session, top }: { session: Session | null; top?: boolean }) {
  if (!session?.daemon) return null;
  return (
    <div class={top ? 'pg-notice pg-notice--top' : 'pg-notice'} role="alert">
      <Ic.Warn size={20} />
      <p>
        <b>下面不是你的挂载点。</b>
        这个地址上有一个 RewindFS 守护进程，但{session.daemon === 'no-token' ? '地址里没有访问令牌' : '它不接受地址里的令牌（重新挂载之后令牌会变）'}，所以页面连不上它，现在运行的是浏览器里的演示内核。
        在挂载点里运行 <code class="code">rewind dashboard</code>，用它打印的完整地址（带 <code class="code">?token=</code>）重新打开，就能看到真实的状态。
      </p>
    </div>
  );
}

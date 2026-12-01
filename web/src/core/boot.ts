/** 启动：选驱动 → 建 Session。全站只有这一个 Session，放在模块级 signal 里。 */
import { signal } from '@preact/signals';
import { chooseDriver, expectLive } from '../drivers';
import { Session } from './session';

export const sessionSig = signal<Session | null>(null);

/**
 * 页面按哪种样子排版：false = 展示页（首屏、问题、驾驶舱、原理……），true = 实时仪表盘（驾驶舱在最上面）。
 * 内核就绪之前先按地址预判（带令牌的 http 地址多半是守护进程托管的），免得先闪一下展示页再跳成仪表盘；
 * 就绪之后以实际用上的驱动为准。
 */
export const dashboard = signal(typeof location !== 'undefined' && expectLive());

let booting: Promise<Session> | null = null;

export function boot(): Promise<Session> {
  booting ??= (async () => {
    const session = new Session(await chooseDriver());
    dashboard.value = session.kind === 'live';
    sessionSig.value = session;
    await session.init();
    const mnt = session.info.value?.mountpoint;
    if (session.kind === 'live' && mnt) document.title = `${mnt} · RewindFS 仪表盘`;
    // 方便在控制台里直接玩：rewind.call('stats', {})
    (globalThis as { rewind?: Session }).rewind = session;
    return session;
  })();
  return booting;
}

/** 组件里取 Session（加载完成前为 null）。 */
export function useSession(): Session | null {
  return sessionSig.value;
}

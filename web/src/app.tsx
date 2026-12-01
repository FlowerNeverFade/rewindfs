import { useEffect } from 'preact/hooks';
import type { ComponentType } from 'preact';
import { boot, dashboard, sessionSig } from './core/boot';
import { Nav } from './sections/nav/Nav';
import { Hero } from './sections/hero';
import { Problem } from './sections/problem';
import { Playground } from './sections/playground';
import { DaemonNotice } from './sections/playground/DaemonNotice';
import { HowItWorks } from './sections/how';
import { Evidence } from './sections/evidence';
import { Architecture } from './sections/arch';
import { Footer } from './sections/footer';

/** 页面自上而下的七个部分。`?only=<id>` 只渲染其中一个（开发、截图用）。 */
const SECTIONS: [id: string, Cmp: ComponentType][] = [
  ['hero', Hero],
  ['problem', Problem],
  ['playground', Playground],
  ['how', HowItWorks],
  ['evidence', Evidence],
  ['arch', Architecture],
  ['footer', Footer],
];
/**
 * 实时模式下这个页面是真实挂载点的仪表盘：打开就该看到驾驶舱，而不是先翻过首屏和“为什么需要它”。
 * 原理、实测、架构留在下面当作随手可查的说明（其中的实验台用的是浏览器里的独立内核，不碰挂载点）。
 */
const DASHBOARD = new Set(['playground', 'how', 'evidence', 'arch', 'footer']);

export function App() {
  useEffect(() => {
    void boot();
  }, []);
  const only = new URLSearchParams(location.search).get('only');
  const dash = dashboard.value;
  const list = only ? SECTIONS.filter(([id]) => only.split(',').includes(id)) : dash ? SECTIONS.filter(([id]) => DASHBOARD.has(id)) : SECTIONS;
  return (
    <>
      {!only && <Nav />}
      <main data-layout={dash ? 'dashboard' : 'showcase'}>
        {!only && <DaemonNotice session={sessionSig.value} top />}
        {list.map(([id, Cmp]) => (
          <Cmp key={id} />
        ))}
      </main>
    </>
  );
}

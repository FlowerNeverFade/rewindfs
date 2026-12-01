/**
 * Playground —— “文件系统驾驶舱”。
 * 布局像一个 IDE：左边文件树，中间上方文件查看器、下方终端，右边操作流与 Guardian / 存储，最下面是通栏的时间轴。
 * 所有面板都只通过 Session（即 call()）取数，换驱动不改代码。
 */
import './playground.css';
import { useEffect, useMemo } from 'preact/hooks';
import { dashboard, useSession } from '../../core/boot';
import { getConsole } from '../../core/console';
import { Player } from '../../core/player';
import type { Session } from '../../core/session';
import { Ic, Panel, Tabs, cx } from '../../ui';
import { FileTree } from './FileTree';
import { GuardianPane } from './Guardian';
import { OpsFeed } from './OpsFeed';
import { DaemonNotice } from './DaemonNotice';
import { LatencyPane } from './Latency';
import { LiveBar } from './LiveBar';
import { ScenarioBar } from './ScenarioBar';
import { SCENARIOS } from './scenarios';
import { isSpot, resetUi, ui, type PanelId } from './state';
import { StoragePane } from './Storage';
import { Terminal } from './Terminal';
import { Timeline } from './Timeline';
import { Viewer } from './Viewer';

const players = new WeakMap<Session, Player>();

function getPlayer(session: Session): Player {
  let p = players.get(session);
  if (!p) {
    p = new Player(session, getConsole(session), {
      resetUi,
      setSpot: (ids) => (ui.spot.value = ids as PanelId[]),
    });
    players.set(session, p);
  }
  return p;
}

function RightBottom({ session }: { session: Session }) {
  const tab = ui.rightTab.value;
  const active = session.alerts.value.filter((a) => a.state === 'active').length;
  return (
    <Panel
      id="pg-side"
      class="pg-side"
      spot={tab !== 'latency' && isSpot(tab)}
      bodyKey={tab}
      head={
        <Tabs
          label="侧栏"
          value={tab}
          onChange={(v) => (ui.rightTab.value = v)}
          options={[
            {
              value: 'guard' as const,
              label: (
                <>
                  <Ic.Shield size={14} />
                  Guardian
                </>
              ),
              badge: active,
            },
            {
              value: 'storage' as const,
              label: (
                <>
                  <Ic.Database size={14} />
                  存储
                </>
              ),
            },
            // 时延数据只有真实的守护进程才有（浏览器里的内核不经过 FUSE）
            ...(session.sim
              ? []
              : [
                  {
                    value: 'latency' as const,
                    label: (
                      <>
                        <Ic.Timer size={14} />
                        时延
                      </>
                    ),
                    tip: '守护进程处理每种 FUSE 请求的耗时',
                  },
                ]),
          ]}
        />
      }
    >
      {tab === 'guard' ? <GuardianPane session={session} /> : tab === 'latency' && !session.sim ? <LatencyPane session={session} /> : <StoragePane session={session} />}
    </Panel>
  );
}

function Cockpit({ session }: { session: Session }) {
  const player = useMemo(() => getPlayer(session), [session]);

  // 场景聚焦“存储”或“Guardian”时自动切到对应标签页
  useEffect(() => {
    const spot = ui.spot.value;
    if (spot.includes('storage')) ui.rightTab.value = 'storage';
    else if (spot.includes('guard')) ui.rightTab.value = 'guard';
  }, [ui.spot.value]);

  // 默认打开一个有历史的文件，让查看器和版本列表一开始就有内容。
  // 真实挂载点里没有固定的示例工程：挑最近被写过、现在还在的那个文件。
  useEffect(() => {
    void session.selectDefault(session.sim ? '/project/src/main.rs' : undefined);
  }, [session, session.epoch.value]);

  // 自动化入口：?scenario=slip|agent|ransom 直接开演；window.rewindDemo 供脚本驱动
  useEffect(() => {
    const q = new URLSearchParams(location.search);
    const speed = Number(q.get('speed'));
    if (speed > 0) player.speed.value = speed;
    const api = {
      player,
      scenarios: SCENARIOS.map((s) => s.id),
      start: (id: string, opts?: { paused?: boolean }) => {
        const sc = SCENARIOS.find((s) => s.id === id);
        if (!sc) throw new Error(`unknown scenario: ${id}`);
        return player.start(sc, opts);
      },
      reset: () => player.reset(),
      state: () => ({
        scenario: player.scenario.value?.id ?? null,
        index: player.index.value,
        phase: player.phase.value,
        paused: player.paused.value,
        error: player.error.value,
        seedHead: player.seedHead,
      }),
    };
    (window as unknown as { rewindDemo: typeof api }).rewindDemo = api;
    const wanted = q.get('scenario');
    if (wanted && session.sim) {
      document.getElementById('playground')?.scrollIntoView({ block: 'start' });
      void api.start(wanted);
    }
  }, [player, session]);

  return (
    <div class="pg-cockpit" data-live={session.sim ? undefined : '1'}>
      {session.sim ? <ScenarioBar session={session} player={player} /> : <LiveBar session={session} />}
      <div class="pg-grid">
        <FileTree session={session} />
        <Viewer session={session} />
        <Terminal session={session} />
        <OpsFeed session={session} />
        <RightBottom session={session} />
      </div>
      <Timeline session={session} />
    </div>
  );
}

export function Playground() {
  const session = useSession();
  const status = session?.status.value ?? 'loading';
  // 实时模式（或正要进入实时模式）下这个页面是仪表盘：不要标题和导语，驾驶舱直接顶到最上面
  const dash = dashboard.value;
  return (
    <section class={cx('sec pg', dash && 'pg--dash')} id="playground">
      <div class="pg__inner">
        {dash ? (
          <h2 class="sr-only">实时仪表盘</h2>
        ) : (
          <header class="sec__head pg__head">
            <h2 class="sec__title">亲手试试</h2>
            <p class="sec__lead">
              下面不是录好的动画。{session?.kind === 'wasm' ? '真正的 RewindFS 内核' : '一个完整的文件系统内核'}
              正在这个页面里运行：终端里的每条命令都会真的写进去，每一次写入都会成为一个可以回去的版本。
            </p>
          </header>
        )}
        {session && <DaemonNotice session={session} />}
        {status === 'ready' && session ? (
          <Cockpit session={session} />
        ) : (
          <div class="pg-boot" role="status">
            {status === 'error' ? (
              <>
                <Ic.Warn size={22} />
                <b>内核没能启动</b>
                <span>{session?.error.value}</span>
                <span class="faint">
                  可以试试 <a href="?driver=mock#playground">改用 JS 模拟内核</a>
                </span>
              </>
            ) : (
              <>
                <Ic.Cpu size={22} />
                <b>{dash ? '正在连接守护进程…' : '正在启动文件系统内核…'}</b>
              </>
            )}
          </div>
        )}
      </div>
    </section>
  );
}

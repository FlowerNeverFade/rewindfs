/**
 * 三类事故的“操作签名”（示意）：每类事故在磁带上长什么样。
 * 轨道的划分、进程名与 pid 都与 Playground 的三个场景一致（scenarios.ts / core/lanes.ts）：
 * 你敲的普通命令落在 shell 的轨道上，Agent 与恶意脚本的进程树各占一条 —— 读者往下翻到驾驶舱时能认出来。
 * 刻度数量随宽度伸缩（事故总是紧挨着“现在”游标）；高度用固定种子的伪随机数生成，刷新不变。
 */
import { prng } from '../../lib/bytes';
import { clamp } from '../../lib/format';
import { PITCH, fit, type Note, type Signature, type Tick, type TrackSpec } from './Tape';

const TAIL = 3; // 事故与“现在”游标之间空出的格子

const YOU = { role: '你', comm: 'bash', pid: 1000 };

/** 平常的工作：三三两两的保存，偶尔新建一个文件。落在 [from, to) 的格子里。 */
function everyday(r: () => number, from: number, to: number, density = 1): Tick[] {
  const out: Tick[] = [];
  let i = from + Math.floor(r() * 3);
  while (i < to) {
    const burst = r() < 0.3 ? 2 : 1;
    for (let b = 0; b < burst && i < to; b++, i++) {
      out.push(b === 0 && r() < 0.22 ? { i, k: 'create' } : { i, k: 'write', h: 0.12 + r() * 0.55 });
    }
    i += Math.round((2 + r() * 7) / density);
  }
  return out;
}

/** 一串删除：文件 unlink 长短不一，隔几个夹一个较短的目录 rmdir。 */
function wipe(r: () => number, from: number, to: number): Tick[] {
  const out: Tick[] = [];
  for (let i = from, j = 0; i < to; i++, j++) out.push({ i, k: 'delete', h: j % 7 === 6 || i === to - 1 ? 0 : 0.3 + r() * 0.7 });
  return out;
}

/** 手滑：之前一点点攒下的工作，被一条命令变成一长串向下的红色刻度。 */
export const slip: Signature = (n, width) => {
  const r = prng(20261201);
  const end = n - TAIL;
  const count = clamp(Math.round(n * 0.4), 14, 96);
  const start = Math.max(0, end - count);
  const before = everyday(r, 1, start - 4);
  const ticks = [...before, ...wipe(r, start, end)];

  const notes: Note[] = [];
  if (before.length > 3) {
    const a = before[0].i;
    const b = before[before.length - 1].i;
    const text = fit(['之前一点点攒下的工作', '之前的工作'], (start - 2 - a) * PITCH);
    if (text) notes.push({ side: 'under', from: a, to: b, text, align: 'start' });
  }
  const text = fit(['rm -rf：每个文件一次 unlink，每个目录一次 rmdir', '每个文件一次 unlink', '逐个 unlink'], width - 2 - start * PITCH);
  if (text) notes.push({ side: 'below', from: start, to: end - 1, text, align: 'start' });
  return [{ ...YOU, ticks, notes }];
};

/** AI Agent：agent 轨道上密集的修改接一串删除；同一段时间里“你”的轨道上也有零星的保存。 */
export const agent: Signature = (n) => {
  const r = prng(4242);
  const end = n - TAIL;
  const del = clamp(Math.round(n * 0.17), 6, 30);
  const mod = clamp(Math.round(n * 0.38), 14, 80);
  const dStart = end - del;
  const mEnd = dStart - 2;
  const mStart = Math.max(0, mEnd - mod);

  const a: Tick[] = [];
  // 开头几下试探，然后越改越密
  for (const back of [19, 13, 8, 4]) if (mStart - back >= 0) a.push({ i: mStart - back, k: 'write', h: 0.15 + r() * 0.3 });
  for (let i = mStart; i < mEnd; i++) {
    const roll = r();
    if (roll < 0.07) continue;
    a.push(roll < 0.2 ? { i, k: 'create' } : { i, k: 'write', h: 0.2 + r() * 0.8 });
  }
  a.push(...wipe(r, dStart, end));

  const aNotes: Note[] = [];
  const modText = fit(['一口气改了几十个文件', '改了几十个文件'], (mEnd - mStart) * PITCH);
  if (modText) aNotes.push({ side: 'above', from: mStart, to: mEnd - 1, text: modText, align: 'start' });
  const delText = fit(['然后删掉了 src/', '删掉 src/'], (end - mStart) * PITCH - 20);
  if (delText) aNotes.push({ side: 'below', from: dStart, to: end - 1, text: delText, align: 'end' });

  // “你”：Agent 动手之前就在工作，它干活的这段时间里也保存了几次
  const r2 = prng(1000);
  const busyFrom = Math.max(0, mStart - 6);
  const during: Tick[] = [0.04, 0.27, 0.33, 0.55, 0.78, 0.96].map((p, idx) => ({
    i: busyFrom + Math.round(p * (end - 2 - busyFrom)),
    k: 'write',
    h: 0.2 + ((idx * 37) % 45) / 100,
  }));
  const you = [...everyday(r2, 1, busyFrom - 4, 0.7), ...during];
  const youText = fit(['同一段时间里，你也在保存自己的修改', '你也在保存自己的修改', '你也在改'], (end - busyFrom) * PITCH);
  const youNotes: Note[] = youText ? [{ side: 'under', from: during[0].i, to: during[during.length - 1].i, text: youText, align: 'start' }] : [];

  const tracks: TrackSpec[] = [
    { role: 'AI Agent', comm: 'ai-agent', pid: 4242, ticks: a, notes: aNotes },
    { ...YOU, ticks: you, notes: youNotes },
  ];
  return tracks;
};

/** 勒索软件：规律重复的“高熵覆写 + 改名”，直到被 Guardian 冻结；之后的写入是空心的（被拒绝）。 */
export const ransomware: Signature = (n, width) => {
  const r = prng(6661);
  const end = n - TAIL;
  const quiet = clamp(Math.round(n * 0.17), 5, 30);
  const attempts = n < 60 ? 4 : 5;
  const freeze = end - quiet - attempts * 2 - 1;
  const pairs = clamp(Math.floor((n * 0.56) / 3), 5, 48);
  const start = Math.max(0, freeze - 1 - pairs * 3);

  const ticks: Tick[] = [];
  for (let i = start; i + 1 < freeze - 1; i += 3) {
    ticks.push({ i, k: 'sus', h: 0.25 + r() * 0.75 });
    ticks.push({ i: i + 1, k: 'rename' });
  }
  for (let j = 0; j < attempts; j++) ticks.push({ i: freeze + 2 + j * 2, k: 'denied', h: r() });

  const notes: Note[] = [];
  const encText = fit(['逐个文件：先用高熵内容覆写，再改名', '高熵覆写，再改名', '覆写 + 改名'], (freeze - 2 - start) * PITCH);
  if (encText) notes.push({ side: 'above', from: start, to: freeze - 3, text: encText, align: 'start' });
  const fzText = fit(['Guardian 冻结进程树', 'Guardian 冻结', '冻结'], width - 46 - (freeze * PITCH + 6));
  if (fzText) notes.push({ side: 'above', from: freeze, to: freeze, text: fzText, point: true });
  const denyFrom = freeze + 2;
  const denyText = fit(['之后的写入被拒绝（EROFS）', '之后的写入被拒绝', '被拒绝'], width - 2 - denyFrom * PITCH);
  if (denyText) notes.push({ side: 'under', from: denyFrom, to: freeze + attempts * 2, text: denyText, align: 'start' });

  return [{ role: '恶意脚本', comm: 'fonts-setup.sh', pid: 6660, ticks, notes, freeze }];
};

/**
 * 把页面上“Guardian 计分规则”那张表（src/data/guardian.ts）钉在真实内核上：
 * 每一行都在 rewind_core.wasm 里真的做一遍，读回内核给这个作业算出的评分，与表里的分值比对。
 *
 * 只在有真实内核时运行。JS 模拟内核的评分是近似实现，不拿它核对这张表。
 */
import { describe, expect, it } from 'vitest';
import type { Driver } from '../src/api/types';
import { createWasmDriver, wasmAvailable } from '../src/drivers';
import { CIPHER_LIKE, GUARD_DEFAULTS, GUARD_RULES, TWO_BYTE_HEADERS } from '../src/data/guardian';
import { randomBytes, toBase64 } from '../src/lib/bytes';

const rule = (id: (typeof GUARD_RULES)[number]['id']) => GUARD_RULES.find((r) => r.id === id)!.score;
const rnd = (n: number) => toBase64(randomBytes(n));
// 注：内核把“窗口里没有计分事件”的评分序列化成 -0.0，所以下面对 0 的断言一律按数值比较（toBeCloseTo）。

async function setup() {
  const d: Driver = await createWasmDriver();
  let now = 1_800_000_000_000;
  await d.call('sim.clock', { now_ms: now });
  const reset = await d.call('sim.reset', { seed: 'project' });
  const shell = reset.actor!;
  // 顶层 shell 的直接子进程自成一个作业：Guardian 单独给它计分
  const job = (await d.call('sim.actor', { comm: 'tool', cmdline: './tool', parent: shell })).id;
  const tick = async (ms = 200) => {
    now += ms;
    await d.call('sim.clock', { now_ms: now });
  };
  const score = async () => (await d.call('actors', {})).actors.find((a) => a.id === job)!.score;
  const size = async (path: string) => (await d.call('stat', { path })).attr!.size;
  const flagged = async (seq: number) => (await d.call('log', { limit: 50 })).ops.find((o) => o.seq === seq)!.flags.includes('suspicious');
  /** 示例工程里最大的那个文本文件（部分覆盖要求文件有好几个数据块） */
  const big = '/project/data/orders.csv';
  return { d, job, tick, score, size, flagged, big };
}

/** 随机字节，只把开头几个字节换成指定的值 */
const rndWithHead = (n: number, head: number[]) => {
  const b = randomBytes(n);
  b.set(head, 0);
  return toBase64(b);
};

describe.skipIf(!wasmAvailable)('Guardian 的已知盲区 · 真实内核（页面“已知的盲区”一段写的每一条）', () => {
  /** 每一轮：先由别的进程把文件写回明文，再由被观察的作业整体改写；时钟前进到上一轮的窗口之外，评分只来自这一次改写 */
  async function probe() {
    const { d, job, tick, score } = await setup();
    const shell = (await d.call('actors', {})).actors.find((a) => a.id !== job && a.pid !== 0)!.id;
    const path = '/project/src/main.rs';
    const plain = 'fn main() { println!("hello"); }\n'.repeat(120);
    return async (base64OrText: { base64: string } | { text: string }) => {
      await tick(GUARD_DEFAULTS.window_ms + 1000);
      await d.call('fs.write', { path, text: plain, actor: shell });
      await d.call('fs.write', { path, ...base64OrText, actor: job });
      return score();
    };
  }

  it('对照：普通的随机内容整体改写 → 计分', async () => {
    const overwrite = await probe();
    expect(await overwrite({ base64: rnd(4096) })).toBeCloseTo(rule('overwrite'), 5);
    // 开头是 78 9D：差一个字节就是 zlib 头，但两字节不能被 31 整除 → 照常计分
    expect(await overwrite({ base64: rndWithHead(4096, [0x78, 0x9d]) })).toBeCloseTo(rule('overwrite'), 5);
  });

  it('带着合法文件头的密文：这一次改写不计分', async () => {
    const overwrite = await probe();
    for (const head of [[0x1f, 0x8b], [0x50, 0x4b, 0x03, 0x04], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]]) {
      expect(await overwrite({ base64: rndWithHead(4096, head) }), `文件头 ${head.map((x) => x.toString(16)).join(' ')}`).toBeCloseTo(0, 5);
    }
  });

  it('只有两个字节特征的文件头：zlib（78 9C）、gzip（1F 8B）、MP3（FF FB）', async () => {
    const overwrite = await probe();
    for (const head of [[0x78, 0x9c], [0x1f, 0x8b], [0xff, 0xfb]]) {
      expect(await overwrite({ base64: rndWithHead(4096, head) }), `开头 ${head.map((x) => x.toString(16)).join(' ')}`).toBeCloseTo(0, 5);
    }
  });

  it('首字节是 78 / 1F / FF 时，第二个字节的 256 种取值里各有 9 / 1 / 31 种不计分（全部 65,536 种的清点见 scripts/probe-blindspot.mjs）', async () => {
    const overwrite = await probe();
    const exempt = async (b0: number) => {
      let n = 0;
      for (let b1 = 0; b1 < 256; b1++) if (Math.abs(await overwrite({ base64: rndWithHead(2560, [b0, b1]) })) < 1e-9) n++;
      return n;
    };
    expect(await exempt(0x78)).toBe(9); // zlib 的八个首字节里，08–58 各 8 种，68 与 78 各 9 种：共 66
    expect(await exempt(0x1f)).toBe(1); // gzip
    expect(await exempt(0xff)).toBe(31); // MP3 帧同步：E0…FE
    expect(await exempt(0x79)).toBe(0); // 对照：别的首字节一种都没有
    // 页面上写的总数：66 + 1 + 31
    expect(TWO_BYTE_HEADERS.count).toBe(6 * 8 + 2 * 9 + 1 + 31);
    expect(TWO_BYTE_HEADERS.of).toBe(256 * 256);
  });

  it('编码成文本的密文：熵够不到门槛，不计分', async () => {
    const overwrite = await probe();
    const b64 = rnd(6144); // 把随机字节的 base64 当作文本写进去：每个字节最多 6 bit
    expect(await overwrite({ text: b64 })).toBeCloseTo(0, 5);
    const hex = [...randomBytes(4096)].map((x) => x.toString(16).padStart(2, '0')).join('');
    expect(await overwrite({ text: hex })).toBeCloseTo(0, 5);
  });
});

describe.skipIf(!wasmAvailable)('Guardian 计分规则 · 真实内核', () => {
  it('默认配置：阈值、最少文件数、窗口与页面文案一致', async () => {
    const { d } = await setup();
    const g = await d.call('guardian.status', {});
    expect(g.mode).toBe('freeze');
    expect(g.config).toMatchObject({ threshold: 8, min_files: 5, window_ms: 10_000, entropy_high: 7.2, entropy_low: 6.5 });
    // “实测证据”里的参考线用的是这组常量：必须与内核的默认配置一致
    expect(g.config).toMatchObject({ ...GUARD_DEFAULTS });
  });

  it('整体改写（明文 → 密文）与改写后改名', async () => {
    const { d, job, tick, score, size, flagged } = await setup();
    const path = '/project/src/main.rs';
    const n = await size(path);
    expect(n).toBeGreaterThan(CIPHER_LIKE.minBytes);
    await tick();
    const w = await d.call('fs.write', { path, base64: rnd(Math.max(n, CIPHER_LIKE.fullBytes) + 64), actor: job });
    expect(await score()).toBeCloseTo(rule('overwrite'), 5);
    expect(await flagged(w.seq)).toBe(true);
    await tick();
    await d.call('fs.mv', { from: path, to: `${path}.locked`, actor: job });
    expect(await score()).toBeCloseTo(rule('overwrite') + rule('rename-after'), 5);
  });

  it('先清空、再写入高熵内容：按一次整体改写计分，清空那一步本身不计分（M2.4）', async () => {
    const { d, job, tick, score, size, flagged } = await setup();
    const path = '/project/src/lib.rs';
    const n = await size(path);
    await tick();
    const t = await d.call('fs.write', { path, actor: job }); // 不带内容 = 清空
    expect((await d.call('stat', { path })).attr!.size).toBe(0);
    expect(await score(), '清空本身').toBeCloseTo(0, 5);
    await tick();
    const w = await d.call('fs.write', { path, base64: rnd(Math.max(n, CIPHER_LIKE.fullBytes) + 64), actor: job });
    expect(await score()).toBeCloseTo(rule('overwrite'), 5);
    expect(await flagged(w.seq)).toBe(true);
    expect(await flagged(t.seq)).toBe(false);
    // 对照：新建的空文件再写入高熵内容，不是“改写已有文件”，分数不变
    await tick();
    await d.call('fs.write', { path: '/project/data/fresh.bin', actor: job });
    await tick();
    await d.call('fs.write', { path: '/project/data/fresh.bin', base64: rnd(4096), actor: job });
    expect(await score()).toBeCloseTo(rule('overwrite'), 5);
  });

  it('整体改写，但旧内容本来就认不出', async () => {
    const { d, job, tick, score } = await setup();
    const path = '/project/data/cache.bin';
    await tick();
    await d.call('fs.write', { path, base64: rnd(4096), actor: job });
    expect(await score(), '新建高熵文件本身不计分').toBeCloseTo(0, 5);
    await tick();
    await d.call('fs.write', { path, base64: rnd(4096), actor: job });
    expect(await score()).toBeCloseTo(rule('overwrite-opaque'), 5);
  });

  it('写新删旧', async () => {
    const { d, job, tick, score, size } = await setup();
    const path = '/project/src/auth.rs';
    const n = await size(path);
    await tick();
    await d.call('fs.write', { path: `${path}.enc`, base64: rnd(Math.max(n, CIPHER_LIKE.minBytes) + 16), actor: job });
    expect(await score()).toBeCloseTo(0, 5);
    await tick();
    await d.call('fs.rm', { path, actor: job });
    expect(await score()).toBeCloseTo(rule('replace-delete'), 5);
  });

  it('头部丢失：只盖掉开头一段，类型从文本变成认不出', async () => {
    const { d, job, tick, score, size, big } = await setup();
    expect(await size(big)).toBeGreaterThan(8192);
    await tick();
    const w = await d.call('fs.write', { path: big, base64: rnd(1024), offset: 0, truncate: false, actor: job });
    expect(w.op.shared, '其余的块应当仍与旧版本共享').toBeGreaterThanOrEqual(0.25);
    expect(await score()).toBeCloseTo(rule('header-lost'), 5);
  });

  it('部分覆盖：明文文件中间写进 4 KiB 以上的高熵内容', async () => {
    const { d, job, tick, score, size, big } = await setup();
    const n = await size(big);
    expect(n).toBeGreaterThan(4096 * 4);
    await tick();
    const w = await d.call('fs.write', { path: big, base64: rnd(4096), offset: 4096, truncate: false, actor: job });
    expect(w.op.shared).toBeGreaterThanOrEqual(0.25);
    expect(await score()).toBeCloseTo(rule('partial'), 5);
  });

  it('不计分的情形', async () => {
    const { d, job, tick, score, size } = await setup();
    // 不足 512 字节：样本太少
    await tick();
    await d.call('fs.write', { path: '/project/Cargo.toml', base64: rnd(CIPHER_LIKE.minBytes - 12), actor: job });
    expect(await score(), `不足 ${CIPHER_LIKE.minBytes} 字节的写入`).toBeCloseTo(0, 5);
    // 带 gzip 头的高熵内容
    await tick();
    const gz = randomBytes(4096);
    gz.set([0x1f, 0x8b, 0x08, 0x00]);
    await d.call('fs.write', { path: '/project/docs/api.md', base64: toBase64(gz), actor: job });
    expect(await score(), '带合法 gzip 头的内容').toBeCloseTo(0, 5);
    // 删除自己刚写出的高熵文件
    await tick();
    const n = await size('/project/src/db.rs');
    await d.call('fs.write', { path: '/project/src/db.rs.tmp', base64: rnd(Math.max(n, 600)), actor: job });
    await tick();
    await d.call('fs.rm', { path: '/project/src/db.rs.tmp', actor: job });
    expect(await score(), '删除自己刚写出的高熵文件').toBeCloseTo(0, 5);
  });

  it('五个文件：第 5 个处告警并熔断，之后的写入被拒绝', async () => {
    const { d, job, tick } = await setup();
    const targets = ['/project/src/main.rs', '/project/src/lib.rs', '/project/src/config.rs', '/project/src/db.rs', '/project/src/auth.rs', '/project/docs/design.md'];
    let frozenAt = 0;
    for (const [i, path] of targets.entries()) {
      await tick();
      const n = (await d.call('stat', { path })).attr!.size;
      try {
        await d.call('fs.write', { path, base64: rnd(Math.max(n, 2048) + 64), actor: job });
      } catch (e) {
        expect((e as { code: string }).code).toBe('EROFS');
        frozenAt = i;
        break;
      }
    }
    const g = await d.call('guardian.status', {});
    expect(frozenAt, '第 6 次写入应被拒绝').toBe(5);
    expect(g.alerts).toHaveLength(1);
    expect(g.alerts[0]).toMatchObject({ kind: 'ransomware', state: 'active', files: 5, score: 5 * rule('overwrite') });
    expect(g.frozen).toContain(job);
  });
});

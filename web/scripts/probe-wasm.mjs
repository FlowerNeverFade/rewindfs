// 直接在 Node 里加载 public/rewind_core.wasm，按 SPEC 第 5 节的方式调用，打印若干接口的真实返回。
// 用途：核对真实内核与前端（及 mock 驱动）对契约的理解是否一致。
// 用法：node scripts/probe-wasm.mjs [method] [json-params]     （不带参数时跑一组默认探测）
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const bytes = readFileSync(resolve(root, 'public/rewind_core.wasm'));
const { instance } = await WebAssembly.instantiate(bytes, {});
const ex = instance.exports;
const enc = new TextEncoder();
const dec = new TextDecoder();

export function call(method, params = {}) {
  const req = enc.encode(JSON.stringify({ method, params }));
  const p = ex.rw_alloc(req.length);
  new Uint8Array(ex.memory.buffer, p, req.length).set(req);
  const packed = BigInt.asUintN(64, ex.rw_call(p, req.length));
  ex.rw_free(p, req.length);
  const rp = Number(packed >> 32n);
  const rl = Number(packed & 0xffffffffn);
  const text = dec.decode(new Uint8Array(ex.memory.buffer, rp, rl));
  ex.rw_free(rp, rl);
  const resp = JSON.parse(text);
  if (!resp.ok) {
    const e = new Error(resp.error.message);
    e.code = resp.error.code;
    throw e;
  }
  return resp.result;
}

const short = (v, n = 900) => {
  const s = JSON.stringify(v);
  return s.length > n ? s.slice(0, n) + ` …(+${s.length - n})` : s;
};
const show = (label, fn, n) => {
  try {
    console.log(`\n# ${label}\n${short(fn(), n)}`);
  } catch (e) {
    console.log(`\n# ${label}\n!! ${e.code}: ${e.message}`);
  }
};

const [, , method, json] = process.argv;
if (method) {
  call('sim.clock', { now_ms: Date.now() });
  call('sim.reset', { seed: 'project' });
  show(`${method} ${json ?? '{}'}`, () => call(method, json ? JSON.parse(json) : {}), 6000);
  process.exit(0);
}

console.log('exports:', Object.keys(ex).join(', '), '| wasm bytes:', bytes.length);
show('info (fresh)', () => call('info'));
const now = Date.now();
show('sim.clock', () => call('sim.clock', { now_ms: now }));
show('sim.reset project', () => call('sim.reset', { seed: 'project' }));
show('info', () => call('info'));
show('stats', () => call('stats'), 1600);
show('actors', () => call('actors'), 2200);
show('tree /', () => call('tree', { path: '/' }), 1200);
show('tree /project', () => call('tree', { path: '/project' }).entries.map((e) => `${e.name}:${e.attr.kind}:${e.attr.size}:v${e.attr.versions}`));
show('log limit 4', () => call('log', { limit: 4 }), 2400);
show('events since 0 limit 3', () => {
  const r = call('events', { since_seq: 0, limit: 3 });
  return { head_seq: r.head_seq, n: r.ops.length, first: r.ops[0], actorsKeys: Object.keys(r.actors), alerts: r.alerts, frozen: r.frozen };
}, 1500);
show('timeline buckets 6', () => call('timeline', { buckets: 6 }), 1500);
show('versions main.rs', () => call('versions', { path: '/project/src/main.rs' }), 1800);
show('chunks orders.csv', () => call('chunks', { path: '/project/data/orders.csv' }), 1200);
show('read README (64B)', () => call('read', { path: '/project/README.md', length: 64 }));
show('guardian.status', () => call('guardian.status'), 1200);
show('resolve 10s / @3 / now', () => [call('resolve', { when: '10s' }), call('resolve', { when: '@3' }), call('resolve', { when: 'now' })]);
show('tags', () => call('tags'));
const head = call('info').head_seq;
show('tree compare (at=3, compare=head)', () => call('tree', { path: '/', at: 3, compare: 'head' }).entries.map((e) => `${e.name}:${e.status}`));
show('diff from 3', () => call('diff', { from: 3 }).summary);
show('diff from head to 3 (reverse)', () => call('diff', { from: head, to: 3 }).summary);

// 变更类
const alice = call('actors').actors.find((a) => a.pid === 1000)?.id ?? 1;
show('sim.actor child', () => call('sim.actor', { comm: 'rm', cmdline: 'rm -rf x', parent: alice }));
const kid = call('actors').actors.at(-1).id;
show('fs.write new file', () => call('fs.write', { path: '/project/new.txt', text: 'hello\n', actor: kid }), 1400);
show('fs.write append', () => call('fs.write', { path: '/project/new.txt', text: 'world\n', append: true, actor: kid }).op);
show('fs.mkdir -p', () => call('fs.mkdir', { path: '/a/b/c', parents: true, actor: kid }));
show('fs.rm dir non-recursive (empty)', () => call('fs.rm', { path: '/a/b/c', actor: kid }));
show('fs.rm dir recursive', () => call('fs.rm', { path: '/a', recursive: true, actor: kid }));
show('fs.rm /project/src recursive', () => call('fs.rm', { path: '/project/src', recursive: true, actor: kid }));
show('log after rm (limit 3)', () => call('log', { limit: 3 }).ops.map((o) => `${o.seq} ${o.kind} ${o.path} a${o.actor} ${JSON.stringify(o.flags)}`));
show('fs.mv', () => call('fs.mv', { from: '/project/README.md', to: '/project/README.txt', actor: kid }));
show('sim.clock advance', () => call('sim.clock', { advance_ms: 5000 }));
show('restore dry_run /project/src @head-before', () => call('restore', { path: '/project/src', at: head, dry_run: true }), 1500);
show('undo dry_run', () => call('undo', { actor: kid, dry_run: true }), 1800);
show('undo', () => {
  const r = call('undo', { actor: kid });
  return { seq: r.seq, undone_ops: r.undone_ops, changes: r.changes.length, conflicts: r.conflicts, sample: r.changes.slice(0, 3) };
}, 1500);
show('log after undo (limit 2)', () => call('log', { limit: 2 }).ops);
show('stat missing', () => call('stat', { path: '/nope' }));
show('read missing', () => call('read', { path: '/nope' }));
show('read dir', () => call('read', { path: '/project' }));
show('unknown method', () => call('nope'));
show('resolve garbage', () => call('resolve', { when: 'nonsense!' }));
show('versions of deleted path', () => {
  call('fs.rm', { path: '/project/README.md', actor: kid });
  return call('versions', { path: '/project/README.md' }).versions.map((v) => `${v.seq}:${v.kind}:${v.exists}`);
});
show('versions by ino', () => call('versions', { ino: call('stat', { path: '/project/Cargo.toml' }).attr.ino }).versions.length);
show('tree compare when path missing now', () => call('tree', { path: '/project/README.md', at: head, compare: 'head' }));
show('guardian.config mode', () => call('guardian.config', { mode: 'alert' }));
show('tag', () => call('tag', { name: 'probe' }));
show('gc dry', () => call('gc', { keep_seq: 10, dry_run: true }));
show('sim.reset with config (扩展)', () => call('sim.reset', { seed: 'empty', config: { chunk_min: 64, chunk_avg: 256, chunk_max: 1024 } }));
show('info after reset+config', () => call('info').config);

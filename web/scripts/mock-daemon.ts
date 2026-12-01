/**
 * 模拟守护进程：用来在没有 Linux / FUSE 的机器上验证页面的“实时模式”（live 驱动）。
 *
 * 它像真正的 `rewind mount --http` 那样：托管 dist/index.html，提供同源的 `POST /api`（Bearer 令牌），
 * 拒绝 `fs.*` / `sim.*`（真实挂载点不接受它们）。背后是浏览器用的同一个内核（public/rewind_core.wasm，
 * 没有则用 JS 模拟内核），并由一个后台“负载”每隔一会儿做一次文件操作，好让仪表盘有东西可看。
 *
 * 用法：npm run daemon -- [--port 7878] [--token abc] [--attack 20] [--quiet]
 *   --attack N   启动 N 秒后模拟一次批量加密，用来检查实时模式下的 Guardian 告警与“一键回滚”
 */
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { MockFs } from '../src/mock/mockfs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const arg = (name: string, dflt?: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? (process.argv[i + 1] ?? '') : dflt;
};
const PORT = Number(arg('port', '7878'));
const TOKEN = arg('token') || randomBytes(9).toString('base64url');
const ATTACK = arg('attack') != null ? Number(arg('attack')) : null;
const QUIET = process.argv.includes('--quiet');

type Call = (method: string, params?: Record<string, unknown>) => any;

async function makeKernel(): Promise<{ call: Call; kind: string }> {
  const wasmPath = resolve(root, 'public/rewind_core.wasm');
  if (existsSync(wasmPath)) {
    const { instance } = await WebAssembly.instantiate(readFileSync(wasmPath), {});
    const ex = instance.exports as any;
    const enc = new TextEncoder();
    const dec = new TextDecoder();
    const call: Call = (method, params = {}) => {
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
      if (!resp.ok) throw Object.assign(new Error(resp.error.message), { code: resp.error.code });
      return resp.result;
    };
    return { call, kind: 'rewind_core.wasm' };
  }
  const fs = new MockFs();
  return { call: (m, p = {}) => fs.dispatch(m as never, p as never), kind: 'JS 模拟内核' };
}

const { call, kind } = await makeKernel();
call('sim.clock', { now_ms: Date.now() });
const alice: number = call('sim.reset', { seed: 'project' }).actor ?? call('actors').actors.find((a: any) => a.pid === 1000).id;

const perf: Record<string, number[]> = {};
// 真实守护进程统计的是它处理每种 FUSE 请求的耗时。这里没有 FUSE：按后台负载做过的操作，
// 给对应的请求名记一笔“处理这次调用实际花的时间”，让时延面板有形状相同的数据可画（数值不代表真实挂载）。
const FUSE_OPS: Record<string, string[]> = {
  'fs.write': ['lookup', 'open', 'write', 'write.buffer', 'flush', 'commit', 'release'],
  'fs.rm': ['lookup', 'unlink'],
  'fs.mv': ['lookup', 'rename'],
  read: ['lookup', 'getattr', 'open', 'read', 'release'],
  tree: ['getattr', 'readdir'],
  stat: ['lookup', 'getattr'],
};
function record(method: string, us: number) {
  for (const op of FUSE_OPS[method] ?? []) {
    const jitter = op === 'commit' ? us : op === 'write' || op === 'read' ? us * 0.4 : us * (0.08 + ((perf[op]?.length ?? 0) % 7) * 0.01);
    (perf[op] ??= []).push(Math.max(0.5, jitter));
    if (perf[op].length > 4000) perf[op].shift();
  }
}
const realCall = call;
const timed: Call = (method, params = {}) => {
  const t0 = process.hrtime.bigint();
  try {
    return realCall(method, params);
  } finally {
    record(method, Number(process.hrtime.bigint() - t0) / 1000);
  }
};

// ---------------------------------------------------------------- 后台负载
let n = 0;
function workload() {
  call('sim.clock', { now_ms: Date.now() });
  n++;
  try {
    if (n % 9 === 0) {
      const tmp = `/project/build-${n}.tmp`;
      const cc = call('sim.actor', { comm: 'cargo', cmdline: 'cargo build', parent: alice }).id;
      timed('fs.write', { path: tmp, text: `artifact ${n}\n`.repeat(40), actor: cc });
      timed('fs.rm', { path: tmp, actor: cc });
    } else if (n % 4 === 0) {
      const py = call('sim.actor', { comm: 'python3', cmdline: 'python3 scripts/export_orders.py', parent: alice }).id;
      timed('fs.write', { path: '/project/data/orders.csv', text: `${60000 + n},dana,2026-12-01,${(n * 7.31).toFixed(2)}\n`, append: true, actor: py });
    } else {
      const vim = call('sim.actor', { comm: 'vim', cmdline: 'vim notes/todo.md', parent: alice }).id;
      timed('fs.write', { path: '/notes/todo.md', text: `- [ ] 待办 ${n}（${new Date().toLocaleTimeString('zh-CN')}）\n`, append: true, actor: vim });
    }
  } catch (e) {
    if (!QUIET) console.log(`[workload] ${(e as any).code ?? ''} ${(e as Error).message}`);
  }
}
const timer = setInterval(workload, 1300);

function attack() {
  const root = call('sim.actor', { comm: 'fonts-setup.sh', cmdline: './fonts-setup.sh', parent: alice }).id;
  const locker = call('sim.actor', { comm: 'locker', cmdline: '/tmp/.cache/locker --all', parent: root }).id;
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const e of call('tree', { path: dir }).entries) {
      const p = dir === '/' ? `/${e.name}` : `${dir}/${e.name}`;
      if (e.attr.kind === 'dir') walk(p);
      else if (e.attr.size >= 500) files.push(p);
    }
  };
  walk('/project');
  let i = 0;
  const step = () => {
    if (i >= files.length) return;
    call('sim.clock', { now_ms: Date.now() });
    try {
      const size = call('stat', { path: files[i] }).attr.size;
      timed('fs.write', { path: files[i], base64: randomBytes(size + 96).toString('base64'), actor: locker });
      timed('fs.mv', { from: files[i], to: `${files[i]}.locked`, actor: locker });
      i++;
      setTimeout(step, 260);
    } catch (e) {
      console.log(`[attack] 在第 ${i + 1} 个文件处被拒绝：${(e as any).code} ${(e as Error).message}`);
    }
  };
  console.log('[attack] 模拟批量加密开始');
  step();
}
if (ATTACK != null) setTimeout(attack, ATTACK * 1000);

// ---------------------------------------------------------------- HTTP
// 以下行为与真实守护进程（crates/rewind-fuse/src/http.rs）保持一致，页面两边的表现才可比：
//   · 令牌可以放在 Authorization: Bearer，也可以放在 /api?token=；没带或带错 → HTTP 401 + EACCES
//   · GET /healthz → 200 "ok"（不需要令牌）
//   · fs.* / sim.* → EPERM；daemon.flush → {ok, head_seq}
//   · info 多出 mode:"live"、mountpoint、store、endpoint、uptime_s、pid
//   · stats.perf：{请求名: {count, mean_us, p50_us, p99_us}}
const BLOCKED = /^(fs|sim)\./;
const STARTED = Date.now();
const page = () => {
  const dist = resolve(root, 'dist/index.html');
  return existsSync(dist) ? readFileSync(dist) : Buffer.from('<meta charset="utf-8"><p>还没有构建：先运行 <code>npm run build</code>。</p>');
};

const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
  const send = (status: number, type: string, body: string | Buffer) => {
    res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end(body);
  };
  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) return send(200, 'text/html; charset=utf-8', page());
  if (req.method === 'GET' && url.pathname === '/healthz') return send(200, 'text/plain', 'ok\n');
  if (req.method === 'POST' && url.pathname === '/api') {
    const given = req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7).trim() : url.searchParams.get('token');
    if (given !== TOKEN) return send(401, 'application/json; charset=utf-8', '{"ok":false,"error":{"code":"EACCES","message":"missing or wrong token"}}');
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      let out: unknown;
      try {
        const msg = JSON.parse(body);
        const method = String(msg.method);
        if (BLOCKED.test(method)) {
          throw Object.assign(new Error('fs.* / sim.* are only available in simulation mode; on a live mount, file operations go through FUSE'), { code: 'EPERM' });
        }
        call('sim.clock', { now_ms: Date.now() });
        let result: any;
        if (method === 'daemon.flush') result = { ok: true, head_seq: call('info').head_seq };
        else result = timed(method, msg.params ?? {});
        if (method === 'info') {
          result = {
            ...result,
            mode: 'live',
            mountpoint: '/mnt/rewind（模拟守护进程，不是真实挂载）',
            store: '/var/lib/rewind/store',
            endpoint: `http://127.0.0.1:${PORT}`,
            uptime_s: Math.floor((Date.now() - STARTED) / 1000),
            pid: process.pid,
          };
        }
        if (method === 'stats') {
          const p: Record<string, { count: number; mean_us: number; p50_us: number; p99_us: number }> = {};
          for (const [k, v] of Object.entries(perf)) {
            const s = [...v].sort((a, b) => a - b);
            const round = (x: number) => Math.round(x * 100) / 100;
            p[k] = { count: s.length, mean_us: round(s.reduce((a, b) => a + b, 0) / s.length), p50_us: round(s[Math.floor(s.length / 2)] ?? 0), p99_us: round(s[Math.floor(s.length * 0.99)] ?? 0) };
          }
          result = { ...result, perf: p };
        }
        out = { ok: true, result };
      } catch (e) {
        out = { ok: false, error: { code: (e as any).code ?? 'EIO', message: (e as Error).message } };
      }
      send(200, 'application/json; charset=utf-8', JSON.stringify(out));
    });
    return;
  }
  send(404, 'text/plain', 'not found\n');
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`模拟守护进程已启动（内核：${kind}）。这不是真实挂载，只用来验证页面的实时模式。`);
  console.log(`打开：http://127.0.0.1:${PORT}/?token=${TOKEN}`);
});
process.on('SIGINT', () => {
  clearInterval(timer);
  server.close(() => process.exit(0));
});

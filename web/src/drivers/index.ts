/**
 * 三种驱动，同一个 `call(method, params)`：
 *   mock —— JS 写的内存文件系统（src/mock），开发与兜底用；
 *   wasm —— 真实 Rust 内核（public/rewind_core.wasm，构建时 base64 内联）；
 *   live —— 页面由守护进程托管时，同源 POST /api 连接真实挂载点。
 * 选择顺序：URL 参数 ?driver= 强制 → 同源 /api 可用则 live → 有 wasm 则 wasm → mock。
 */
import { wasmBase64, wasmMeta } from 'virtual:rewind-wasm';
import type { Driver, DriverKind, Method, Params, Result } from '../api/types';
import { RewindError } from '../api/types';
import { fromBase64 } from '../lib/bytes';
import { MockFs } from '../mock/mockfs';

// ------------------------------------------------------------------ mock
export function createMockDriver(): Driver {
  const fs = new MockFs();
  return {
    kind: 'mock',
    label: 'mock 内核（JS 模拟）',
    canSimulate: true,
    call: (method, params) => {
      try {
        return Promise.resolve(fs.dispatch(method, params));
      } catch (e) {
        return Promise.reject(e);
      }
    },
  };
}

// ------------------------------------------------------------------ wasm
interface RewindExports {
  memory: WebAssembly.Memory;
  rw_alloc(len: number): number;
  rw_free(ptr: number, len: number): void;
  rw_call(ptr: number, len: number): bigint;
}

let wasmModule: Promise<WebAssembly.Module> | null = null;

export const wasmAvailable = wasmBase64 != null;
export const wasmInfo = wasmMeta;

function compileWasm(): Promise<WebAssembly.Module> {
  if (!wasmBase64) return Promise.reject(new RewindError('ENOENT', '构建时没有找到 public/rewind_core.wasm'));
  wasmModule ??= WebAssembly.compile(fromBase64(wasmBase64).buffer as ArrayBuffer);
  return wasmModule;
}

/** 每次调用得到一个独立的内核实例（各有各的线性内存与文件系统）。接口见 SPEC 第 5 节。 */
export async function createWasmDriver(): Promise<Driver> {
  const module = await compileWasm();
  const instance = await WebAssembly.instantiate(module, {});
  const ex = instance.exports as unknown as RewindExports;
  for (const name of ['memory', 'rw_alloc', 'rw_free', 'rw_call'] as const) {
    if (!(name in ex)) throw new RewindError('EIO', `rewind_core.wasm 缺少导出：${name}`);
  }
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const callSync = <M extends Method>(method: M, params: Params<M>): Result<M> => {
    const req = enc.encode(JSON.stringify({ method, params: params ?? {} }));
    const p = ex.rw_alloc(req.length);
    // 每次进入 wasm 之后 memory.buffer 都可能因增长而失效，必须现取现用
    new Uint8Array(ex.memory.buffer, p, req.length).set(req);
    const packed = BigInt.asUintN(64, ex.rw_call(p, req.length));
    ex.rw_free(p, req.length);
    const rp = Number(packed >> 32n);
    const rl = Number(packed & 0xffffffffn);
    const text = dec.decode(new Uint8Array(ex.memory.buffer, rp, rl));
    ex.rw_free(rp, rl);
    const resp = JSON.parse(text) as { ok: boolean; result?: Result<M>; error?: { code: string; message: string } };
    if (!resp.ok) throw new RewindError(resp.error?.code ?? 'EIO', resp.error?.message);
    return resp.result as Result<M>;
  };
  const kb = wasmMeta ? `${Math.round(wasmMeta.bytes / 1024)} KB` : '';
  return {
    kind: 'wasm',
    label: `真实内核 · WebAssembly${kb ? ` · ${kb}` : ''}`,
    canSimulate: true,
    call: (method, params) => {
      try {
        return Promise.resolve(callSync(method, params));
      } catch (e) {
        if (e instanceof RewindError) return Promise.reject(e);
        // wasm trap（内核 panic）也包成统一的错误类型
        return Promise.reject(new RewindError('EIO', `wasm: ${(e as Error).message}`));
      }
    },
  };
}

// ------------------------------------------------------------------ live
/** 令牌不被守护进程接受时的统一说法（HTTP 401，或响应体里的 EACCES）。 */
const BAD_TOKEN = '守护进程不接受这个令牌：请在挂载点里运行 rewind dashboard，用它打印的完整地址重新打开';

export function createLiveDriver(endpoint: string, token: string | null): Driver {
  return {
    kind: 'live',
    label: '实时 · 已连接真实挂载点',
    canSimulate: false,
    async call(method, params) {
      let res: Response;
      try {
        res = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
          body: JSON.stringify({ method, params: params ?? {} }),
        });
      } catch {
        // fetch 的原始报错（Failed to fetch）对用户没有信息量：统一成一句说得清原因的话
        throw new RewindError('EIO', '连不上守护进程（它可能已经卸载，或者到它的网络 / 隧道断了）');
      }
      if (res.status === 401 || res.status === 403) throw new RewindError('EACCES', BAD_TOKEN);
      let body: { ok: boolean; result?: unknown; error?: { code: string; message: string } };
      try {
        body = await res.json();
      } catch {
        throw new RewindError('EIO', `守护进程返回了非 JSON 响应（HTTP ${res.status}）`);
      }
      if (!body.ok) throw new RewindError(body.error?.code ?? 'EIO', body.error?.message);
      return body.result as never;
    },
  };
}

// ------------------------------------------------------------------ 选择
export interface DriverChoice {
  driver: Driver;
  /** 用户或自动判断想要的驱动 */
  wanted: DriverKind;
  /** 没能用上想要的驱动时，说明原因（会显示在页面角落） */
  fallback: string | null;
  /**
   * 这个地址上确实有一个 RewindFS 守护进程，但页面没能连上它（没带令牌，或令牌不对）。
   * 此时下面运行的是浏览器里的演示内核 —— 必须醒目地告诉用户“这不是你的挂载点”。
   */
  daemon?: 'no-token' | 'bad-token';
}

type Probe = 'live' | 'unauthorized' | 'absent';

/** 带令牌问一次 `info`。守护进程对没带 / 带错令牌的请求回 HTTP 401 + EACCES：那也说明“它在”。 */
async function probeApi(endpoint: string, token: string | null, timeoutMs: number): Promise<Probe> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      signal: ctl.signal,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: '{"method":"info","params":{}}',
    });
    const body = await res.json().catch(() => null);
    if (body?.ok === true && body.result?.name === 'RewindFS') return 'live';
    if (res.status === 401 || body?.error?.code === 'EACCES') return 'unauthorized';
    return 'absent';
  } catch {
    return 'absent';
  } finally {
    clearTimeout(timer);
  }
}

/** 不带令牌也能问的 `GET /healthz`（守护进程回 200 "ok"）：只用来判断“同源有没有守护进程”。 */
async function probeHealth(url: string, timeoutMs: number): Promise<boolean> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctl.signal, cache: 'no-store' });
    return res.ok && (await res.text()).trim() === 'ok';
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

const isLoopback = (host: string) => host === 'localhost' || host === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(host);

/** 页面多半由守护进程托管、会进入实时模式（据此在内核就绪之前就按仪表盘排版，避免先闪一下展示页）。 */
export function expectLive(loc: Location = location): boolean {
  const q = new URLSearchParams(loc.search);
  const forced = q.get('driver');
  if (forced) return forced === 'live';
  return (loc.protocol === 'http:' || loc.protocol === 'https:') && !!q.get('token');
}

export async function chooseDriver(loc: Location = location): Promise<DriverChoice> {
  const q = new URLSearchParams(loc.search);
  const forced = q.get('driver') as DriverKind | null;
  const token = q.get('token');
  const http = loc.protocol === 'http:' || loc.protocol === 'https:';
  const base = loc.href.replace(/[?#].*$/, '');
  const endpoint = new URL('api', base).toString();

  const tryWasm = async (wanted: DriverKind, why: string | null, daemon?: DriverChoice['daemon']): Promise<DriverChoice> => {
    if (!wasmAvailable) {
      return { driver: createMockDriver(), wanted, daemon, fallback: why ?? '本次构建没有内联 rewind_core.wasm，正在使用 JS 模拟内核' };
    }
    try {
      const driver = await createWasmDriver();
      const info = await driver.call('info', {});
      if (info.name !== 'RewindFS') throw new Error('info.name 不是 RewindFS');
      return { driver, wanted, fallback: why, daemon };
    } catch (e) {
      return { driver: createMockDriver(), wanted, daemon, fallback: `真实内核加载失败（${(e as Error).message}），已退回 JS 模拟内核` };
    }
  };
  const viaToken = async (timeoutMs: number): Promise<DriverChoice> => {
    const probe = await probeApi(endpoint, token, timeoutMs);
    if (probe === 'live') return { driver: createLiveDriver(endpoint, token), wanted: 'live', fallback: null };
    if (probe === 'unauthorized') {
      const kind = token ? 'bad-token' : 'no-token';
      return tryWasm('live', token ? '这里有一个 RewindFS 守护进程，但它不接受地址里的令牌，已改用浏览器内的内核' : '这里有一个 RewindFS 守护进程，但地址里没有令牌，已改用浏览器内的内核', kind);
    }
    return tryWasm('live', http ? '连不上同源的 /api（没有守护进程在托管这个页面），已改用浏览器内的内核' : 'file:// 打开时没有守护进程可连，已改用浏览器内的内核');
  };

  if (forced === 'mock') return { driver: createMockDriver(), wanted: 'mock', fallback: null };
  if (forced === 'wasm') return tryWasm('wasm', null);
  if (forced === 'live') return http ? viaToken(2500) : tryWasm('live', 'file:// 打开时没有守护进程可连，已改用浏览器内的内核');

  // 自动判断。守护进程托管本页时地址里带 ?token=（/api 要求令牌）：带了就去连。
  if (http && token) return viaToken(1500);
  // 没带令牌：静态托管下去探测一个不存在的 /api 只会在控制台留下一条报错，所以只在回环地址上、
  // 并且只问不需要令牌的 /healthz。问到了，说明用户打开的是守护进程的地址却漏了令牌 —— 要提醒，不能悄悄给演示。
  if (http && isLoopback(loc.hostname) && (await probeHealth(new URL('healthz', base).toString(), 800))) {
    return tryWasm('wasm', '这里有一个 RewindFS 守护进程，但地址里没有令牌，已改用浏览器内的内核', 'no-token');
  }
  return tryWasm('wasm', null);
}

/**
 * 给各个“实验台”（CDC 互动演示、Guardian 实验）用的独立内核实例：
 * 与驾驶舱互不干扰；优先真实内核，否则 mock。live 模式下同样走浏览器内的内核（真实挂载点不接受 fs.*）。
 */
export async function createSandbox(prefer: DriverKind = 'wasm'): Promise<Driver> {
  // ?driver=mock 强制整页（包括各实验台）都用 JS 模拟内核：排查问题时两边看到的是同一个内核
  if (typeof location !== 'undefined' && new URLSearchParams(location.search).get('driver') === 'mock') prefer = 'mock';
  if (prefer !== 'mock' && wasmAvailable) {
    try {
      return await createWasmDriver();
    } catch {
      /* 落到 mock */
    }
  }
  return createMockDriver();
}

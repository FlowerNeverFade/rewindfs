import { defineConfig, type Plugin } from 'vite';
import preact from '@preact/preset-vite';
import { viteSingleFile } from 'vite-plugin-singlefile';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const WASM_PATH = resolve(__dirname, 'public/rewind_core.wasm');
const VIRTUAL_ID = 'virtual:rewind-wasm';
const CASTS_DIR = resolve(__dirname, '../bench/results/demos');
const CASTS_VIRTUAL_ID = 'virtual:rewind-casts';
/** 不进页面的录制：selftest.cast 是录制工具的自检，在普通目录里录的，画面里没有 RewindFS */
const CASTS_SKIP = new Set(['selftest.cast']);

/**
 * 把 `public/rewind_core.wasm`（真实 Rust 内核）以 base64 内联进产物。
 * 文件不存在时导出 null —— 页面会自动退回 mock 驱动，并在角落如实标注。
 */
function rewindWasmInline(): Plugin {
  const resolved = '\0' + VIRTUAL_ID;
  return {
    name: 'rewind-wasm-inline',
    resolveId(id) {
      return id === VIRTUAL_ID ? resolved : null;
    },
    load(id) {
      if (id !== resolved) return null;
      if (!existsSync(WASM_PATH)) {
        return 'export const wasmBase64 = null; export const wasmMeta = null;';
      }
      const buf = readFileSync(WASM_PATH);
      const meta = { bytes: buf.length, mtime_ms: Math.round(statSync(WASM_PATH).mtimeMs) };
      return (
        `export const wasmBase64 = ${JSON.stringify(buf.toString('base64'))};` +
        `export const wasmMeta = ${JSON.stringify(meta)};`
      );
    },
    // 开发服务器：wasm 文件出现 / 更新 / 消失时，让虚拟模块失效并整页刷新
    configureServer(server) {
      server.watcher.add(resolve(__dirname, 'public'));
      const onChange = (file: string) => {
        if (resolve(file) !== WASM_PATH) return;
        const mod = server.moduleGraph.getModuleById(resolved);
        if (mod) server.moduleGraph.invalidateModule(mod);
        server.ws.send({ type: 'full-reload' });
      };
      server.watcher.on('add', onChange).on('change', onChange).on('unlink', onChange);
    },
  };
}

/**
 * 把 `../bench/results/demos/*.cast`（在服务器上录制的真实终端，asciicast v2；录制工具的自检除外）的原文内联进产物。
 * 目录不存在或里面没有 .cast 时导出空数组 —— 页面显示留位的空状态。
 */
function rewindCastsInline(): Plugin {
  const resolved = '\0' + CASTS_VIRTUAL_ID;
  return {
    name: 'rewind-casts-inline',
    resolveId(id) {
      return id === CASTS_VIRTUAL_ID ? resolved : null;
    },
    load(id) {
      if (id !== resolved) return null;
      const files = existsSync(CASTS_DIR)
        ? readdirSync(CASTS_DIR, { withFileTypes: true })
            .filter((d) => d.isFile() && d.name.endsWith('.cast') && !CASTS_SKIP.has(d.name))
            .map((d) => d.name)
            .sort()
        : [];
      const casts = files.map((f) => {
        const buf = readFileSync(resolve(CASTS_DIR, f));
        return { name: f.slice(0, -'.cast'.length), text: buf.toString('utf8'), bytes: buf.length };
      });
      return `export const casts = ${JSON.stringify(casts)};`;
    },
    // 开发服务器：录制文件出现 / 更新 / 消失时，让虚拟模块失效并整页刷新
    configureServer(server) {
      server.watcher.add(CASTS_DIR);
      const onChange = (file: string) => {
        if (dirname(resolve(file)) !== CASTS_DIR || !file.endsWith('.cast')) return;
        const mod = server.moduleGraph.getModuleById(resolved);
        if (mod) server.moduleGraph.invalidateModule(mod);
        server.ws.send({ type: 'full-reload' });
      };
      server.watcher.on('add', onChange).on('change', onChange).on('unlink', onChange);
    },
  };
}

/** 交付时应当有的几段真机录制（与 src/sections/replay/Replay.tsx 的 EXPECTED 一致） */
const EXPECTED_CASTS = ['demo1-slip', 'demo2-agent', 'demo3-ransom', 'mount'];

/**
 * 这次构建是不是“终版”：评测数据全部定稿（summary 的 status 是 complete，没有等待中的组，不是临时数据或示例数据），
 * 几段真机录制也都在、都能回放。
 * 终版里“等待数据 / 示例数据 / 待录制”这些占位界面不可能出现，用这个常量让打包器把它们连同里面的 TODO(bench) 字样一起去掉——
 * 于是产物里有没有 TODO(bench)，就等于页面上还有没有没填的数字。数据没定稿时常量是 false，占位界面照常打进去、照常显示。
 */
function isFinalBuild(): boolean {
  try {
    const path = process.env.REWIND_RESULTS ? resolve(process.env.REWIND_RESULTS) : resolve(__dirname, 'src/data/results.json');
    const r = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    const groups = Object.values(r).filter((v): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v));
    const evidence =
      r.summary_status === 'complete' &&
      r.placeholder === false &&
      !r.provisional &&
      (!Array.isArray(r.pending) || r.pending.length === 0) &&
      !groups.some((g) => g.placeholder === true);
    // 录制：文件在，头一行是 asciicast v2 的头，后面至少有一条输出事件（与页面的解析器同样的最低要求）
    const casts = EXPECTED_CASTS.every((name) => {
      const lines = readFileSync(resolve(CASTS_DIR, `${name}.cast`), 'utf8').split('\n').filter((l) => l.trim());
      const head = JSON.parse(lines[0]) as Record<string, unknown>;
      return head.version === 2 && lines.slice(1).some((l) => /^\[\s*[0-9.]+\s*,\s*"o"/.test(l.trim()));
    });
    return evidence && casts;
  } catch {
    return false;
  }
}

/** favicon 以 data URI 写进 <head>：单文件产物不留任何外部引用。 */
function inlineFavicon(): Plugin {
  return {
    name: 'rewind-inline-favicon',
    transformIndexHtml(html) {
      const svg = readFileSync(resolve(__dirname, 'src/assets/favicon.svg'));
      return html.replace('__FAVICON__', `data:image/svg+xml;base64,${svg.toString('base64')}`);
    },
  };
}

export default defineConfig({
  // 相对路径：产物既能 file:// 双击打开，也能被守护进程挂在任意前缀下
  base: './',
  // 不使用 public 目录的“原样拷贝”语义：所有资源（字体、图标、wasm）都内联进单个 HTML
  publicDir: false,
  // 多个开发服务器并行时各用各的预构建缓存目录，互不干扰
  cacheDir: process.env.VITE_CACHE_DIR ?? 'node_modules/.vite',
  plugins: [preact(), rewindWasmInline(), rewindCastsInline(), inlineFavicon(), viteSingleFile({ removeViteModuleLoader: true })],
  // 预览“实测证据”的版式：REWIND_RESULTS=<另一份 results.json> 时用它顶替 src/data/results.json。
  // 只用于把还没定稿的数据构建到别处看版式（配合 --outDir），正式构建不要设这个变量。
  resolve: process.env.REWIND_RESULTS
    ? { alias: [{ find: /^\.\/results\.json$/, replacement: resolve(process.env.REWIND_RESULTS).replace(/\\/g, '/') }] }
    : undefined,
  define: {
    __BUILD_TIME__: JSON.stringify(new Date().toISOString()),
    __FINAL_BUILD__: JSON.stringify(isFinalBuild()),
  },
  build: {
    target: 'es2022',
    cssCodeSplit: false,
    assetsInlineLimit: () => true,
    chunkSizeWarningLimit: 8000,
    reportCompressedSize: false,
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    // 开发时把 /api 代理到本地守护进程（或 scripts/mock-daemon.ts）以调试 live 驱动
    proxy: { '/api': 'http://127.0.0.1:7878' },
  },
});

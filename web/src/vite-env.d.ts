/// <reference types="vite/client" />

declare const __BUILD_TIME__: string;
/**
 * 这次构建是不是终版（评测数据全部定稿、真机录制齐全；见 vite.config.ts 的 isFinalBuild）。
 * 只用来把“等待数据 / 示例数据 / 待录制”这些占位界面从终版里去掉：写成 `!__FINAL_BUILD__ && …`，打包器会删掉整段代码。
 */
declare const __FINAL_BUILD__: boolean;

declare module 'virtual:rewind-wasm' {
  /** `public/rewind_core.wasm` 的 base64；构建时文件不存在则为 null */
  export const wasmBase64: string | null;
  export const wasmMeta: { bytes: number; mtime_ms: number } | null;
}

declare module 'virtual:rewind-casts' {
  /**
   * `../bench/results/demos/*.cast`（在服务器上录制的真实终端，asciicast v2）的原文，按文件名排序。
   * `name` 不带扩展名；构建时目录不存在或为空则是空数组。
   */
  export const casts: { name: string; text: string; bytes: number }[];
}

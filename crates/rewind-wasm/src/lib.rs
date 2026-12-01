//! rewind-wasm —— 把 RewindFS 内核导出成 WebAssembly，让浏览器里跑的是**真正的内核**。
//!
//! 没有使用 wasm-bindgen：只导出三个 C ABI 函数，JS 侧十几行胶水代码即可调用，
//! 模块没有任何 import（不需要传 importObject）。接口约定见 `docs/SPEC.md` 第 5 节。
//!
//! ```text
//! rw_alloc(len) -> ptr              在线性内存里分配 len 字节
//! rw_free(ptr, len)                 释放
//! rw_call(ptr, len) -> u64          入参是 UTF-8 JSON 请求；返回 (响应指针 << 32) | 响应长度
//! ```
//!
//! 这是整个工程里唯一需要 `unsafe` 的地方之一（另一处是 FUSE 适配层里的系统调用）：
//! 跨越 WebAssembly 边界必须用裸指针传递缓冲区。内核本身（`rewind-core`）依然是
//! `#![forbid(unsafe_code)]` 的。

use rewind_core::api::{handle_request, ApiEnv, ApiMode};
use rewind_core::cdc::ChunkParams;
use rewind_core::fs::{Fs, Options};
use std::cell::RefCell;

/// 演示用的初始时间（毫秒）。宿主页面加载后会立刻用 `sim.clock` 把它设成真实时间。
const DEFAULT_NOW_MS: i64 = 1_796_112_000_000;

struct Sim {
    fs: Fs,
    env: ApiEnv,
}

thread_local! {
    static SIM: RefCell<Option<Sim>> = const { RefCell::new(None) };
}

fn new_sim() -> Sim {
    // 演示用较小的分块参数（256 B / 1 KiB / 4 KiB），这样几 KB 的示例文件也能看到多个数据块；
    // 真实挂载的默认值是 4 KiB / 16 KiB / 64 KiB。页面上显示的参数取自 `info`，是什么就显示什么。
    let opts = Options { chunk: ChunkParams::new(256, 1024, 4096), cache_bytes: 16 << 20, threads: 1, ..Options::default() };
    let now = DEFAULT_NOW_MS * 1_000_000;
    Sim { fs: Fs::in_memory(opts, now), env: ApiEnv::new(ApiMode::Wasm, now) }
}

/// 分配 `len` 字节，返回指针。
#[no_mangle]
pub extern "C" fn rw_alloc(len: usize) -> *mut u8 {
    let mut buf = Vec::<u8>::with_capacity(len.max(1));
    let ptr = buf.as_mut_ptr();
    std::mem::forget(buf);
    ptr
}

/// 释放由 [`rw_alloc`] 或 [`rw_call`] 返回的缓冲区。
///
/// # Safety
/// `ptr` 必须来自 `rw_alloc(len)`（或 `rw_call` 返回的响应），且只能释放一次。
#[no_mangle]
pub unsafe extern "C" fn rw_free(ptr: *mut u8, len: usize) {
    if !ptr.is_null() {
        drop(Vec::from_raw_parts(ptr, 0, len.max(1)));
    }
}

/// 处理一条 JSON 请求。
///
/// # Safety
/// `ptr` 必须指向 `len` 字节的有效内存（通常由 `rw_alloc` 分配并由宿主写入请求内容）。
#[no_mangle]
pub unsafe extern "C" fn rw_call(ptr: *const u8, len: usize) -> u64 {
    let request = String::from_utf8_lossy(std::slice::from_raw_parts(ptr, len)).into_owned();
    let response = SIM.with(|cell| {
        let mut slot = cell.borrow_mut();
        let sim = slot.get_or_insert_with(new_sim);
        handle_request(&mut sim.fs, &mut sim.env, &request)
    });
    // 响应缓冲区的容量恰好等于长度，宿主用 rw_free(ptr, len) 释放。
    let bytes = response.into_bytes().into_boxed_slice();
    let len = bytes.len();
    let ptr = Box::into_raw(bytes) as *mut u8;
    ((ptr as u64) << 32) | len as u64
}

//! # rewind-core —— RewindFS 内核
//!
//! 一个**与操作系统无关**的版本化文件系统引擎：
//!
//! - 不依赖 FUSE、不读系统时钟、不知道“进程”是什么 —— 时间与操作者都由调用方传入；
//! - `#![forbid(unsafe_code)]`：整个内核没有一行 unsafe；
//! - 同一份代码既被 FUSE 守护进程（`rewind-fuse`）使用，也被编译成 WebAssembly
//!   在浏览器里运行（`rewind-wasm`），还直接跑在单元测试 / 性质测试里。
#![forbid(unsafe_code)]

pub mod backend;
pub mod cdc;
pub mod chunkstore;
pub mod entropy;
pub mod state;
pub mod types;

/// 逻辑区大小：文件按 4 MiB 切成定长的区，每个区独立做内容定义分块。
/// 版本之间未修改的区直接共享，修改某个区也不会让后面的区重新分块。
pub const REGION_SIZE: usize = 4 << 20;

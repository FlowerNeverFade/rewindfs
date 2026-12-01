//! # rewind-core —— RewindFS 内核
//!
//! 一个**与操作系统无关**的版本化文件系统引擎：
//!
//! - 不依赖 FUSE、不读系统时钟、不知道“进程”是什么 —— 时间与操作者都由调用方传入；
//! - `#![forbid(unsafe_code)]`：整个内核没有一行 unsafe；
//! - 同一份代码既被 FUSE 守护进程（`rewind-fuse`）使用，也被编译成 WebAssembly
//!   在浏览器里运行（`rewind-wasm`），还直接跑在单元测试 / 性质测试里。
//!
//! ## 模块一览（自底向上）
//!
//! | 模块 | 职责 |
//! |---|---|
//! | [`types`] | inode 号、全局序号 `Seq`、哈希、错误码、操作上下文 |
//! | [`backend`] | 存储后端抽象：内存 / 目录 / 故障注入 |
//! | [`cdc`] | FastCDC 内容定义分块 |
//! | [`entropy`] | 香农熵、文件类型识别 |
//! | [`chunkstore`] | 内容寻址块仓库：只追加段文件 + 索引 + CLOCK 缓存 + 段清理 |
//! | [`state`] | MVCC 元数据：版本链、带生存区间的目录项、事务原语 |
//! | [`wbuf`] | 写缓冲、增量重分块 |
//! | [`journal`] | 事务日志（WAL） |
//! | [`guardian`] | 异常写入检测与熔断 |
//! | [`fs`] | 文件系统引擎：事务、读写、命名空间操作 |
//! | [`timetravel`] | 时刻解析、diff、restore、按操作者 undo |
//! | [`gc`] | 历史回收、检查点、fsck |
//! | [`api`] | JSON API（CLI / HTTP / WebAssembly 共用） |
//! | [`demo`] | 演示用的示例工程（展示网页的初始内容，带一段编辑历史） |
#![forbid(unsafe_code)]

pub mod api;
pub mod backend;
pub mod cdc;
pub mod chunkstore;
pub mod demo;
pub mod entropy;
pub mod fs;
pub mod gc;
pub mod guardian;
pub mod journal;
pub mod state;
pub mod timetravel;
pub mod types;
pub mod wbuf;

pub use fs::{Fs, Options};
pub use types::{ActorId, Ctx, Errno, FsError, Hash, Ino, Kind, OpKind, Result, Seq, TimeNs, ROOT_INO};

/// 逻辑区大小：文件按 4 MiB 切成定长的区，每个区独立做内容定义分块。
/// 版本之间未修改的区直接共享，修改某个区也不会让后面的区重新分块。
pub const REGION_SIZE: usize = 4 << 20;

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

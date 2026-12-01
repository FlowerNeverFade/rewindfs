//! 基础类型：inode 号、全局序号、时间、哈希、错误码。
//!
//! 设计要点：
//! - **`Seq`（全局操作序号）就是系统内部的“时间”**。每个变更事务占一个 seq，
//!   “回到某个时刻”在内部就是“回到某个 seq”，墙上时间只是它的标签。
//! - 内核不直接读系统时钟、不知道进程是什么：时间戳与操作者（Actor）都由调用方
//!   通过 [`Ctx`] 传入。这使得同一份代码既能跑在 FUSE 守护进程里，也能编译成
//!   WebAssembly 跑在浏览器里，还能在测试中使用确定性的模拟时钟。

use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::fmt;

/// inode 号。根目录固定为 1（与 FUSE 的 `FUSE_ROOT_ID` 一致）。
pub type Ino = u64;
/// 全局单调递增的操作序号。0 表示空文件系统。
pub type Seq = u64;
/// 自 Unix 纪元以来的纳秒数。
pub type TimeNs = i64;
/// 操作者（进程）编号。0 表示“系统 / 未知”。
pub type ActorId = u32;

pub const ROOT_INO: Ino = 1;
/// 生存区间的右端点哨兵：表示“至今仍然存活”。
pub const SEQ_LIVE: Seq = u64::MAX;
pub const NAME_MAX: usize = 255;
/// 单个文件的最大长度（16 TiB）。
pub const MAX_FILE_SIZE: u64 = 1 << 44;

pub const NS_PER_MS: i64 = 1_000_000;
pub const NS_PER_SEC: i64 = 1_000_000_000;

/// 32 字节的 BLAKE3 内容哈希，同时也是数据块在仓库中的“地址”。
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct Hash(pub [u8; 32]);

/// BLAKE3 的输出本身就是均匀分布的，做哈希表的键时直接取前 8 字节即可，
/// 不需要再过一遍 SipHash（配合 [`IdHasher`] 使用）。
impl std::hash::Hash for Hash {
    fn hash<H: std::hash::Hasher>(&self, state: &mut H) {
        let mut b = [0u8; 8];
        b.copy_from_slice(&self.0[..8]);
        state.write_u64(u64::from_le_bytes(b));
    }
}

/// 恒等哈希器：键已经是高质量哈希值时使用。
#[derive(Default, Clone, Copy)]
pub struct IdHasher(u64);

impl std::hash::Hasher for IdHasher {
    fn finish(&self) -> u64 {
        self.0
    }
    fn write(&mut self, bytes: &[u8]) {
        for &b in bytes {
            self.0 = self.0.rotate_left(8) ^ b as u64;
        }
    }
    fn write_u64(&mut self, v: u64) {
        self.0 = v;
    }
}

pub type IdBuild = std::hash::BuildHasherDefault<IdHasher>;
pub type HashMapByHash<V> = std::collections::HashMap<Hash, V, IdBuild>;

impl Hash {
    pub fn of(data: &[u8]) -> Hash {
        Hash(*blake3::hash(data).as_bytes())
    }
    pub fn hex(&self) -> String {
        let mut s = String::with_capacity(64);
        for b in self.0 {
            s.push_str(&format!("{b:02x}"));
        }
        s
    }
    /// 16 个十六进制字符的短哈希，用于展示。
    pub fn short(&self) -> String {
        let mut s = String::with_capacity(16);
        for b in &self.0[..8] {
            s.push_str(&format!("{b:02x}"));
        }
        s
    }
}

impl fmt::Debug for Hash {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "#{}", self.short())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum Kind {
    File,
    Dir,
    Symlink,
    Fifo,
    Socket,
    CharDev,
    BlockDev,
}

impl Kind {
    pub fn as_str(self) -> &'static str {
        match self {
            Kind::File => "file",
            Kind::Dir => "dir",
            Kind::Symlink => "symlink",
            _ => "other",
        }
    }
}

/// 事务（操作）的类型，同时用作版本链上“这个版本是怎么来的”的标注。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum OpKind {
    Create,
    Mkdir,
    Symlink,
    Link,
    Write,
    Truncate,
    SetAttr,
    Xattr,
    Unlink,
    Rmdir,
    Rename,
    Restore,
    Undo,
    Tag,
    Gc,
}

impl OpKind {
    pub fn as_str(self) -> &'static str {
        match self {
            OpKind::Create => "create",
            OpKind::Mkdir => "mkdir",
            OpKind::Symlink => "symlink",
            OpKind::Link => "link",
            OpKind::Write => "write",
            OpKind::Truncate => "truncate",
            OpKind::SetAttr => "setattr",
            OpKind::Xattr => "xattr",
            OpKind::Unlink => "unlink",
            OpKind::Rmdir => "rmdir",
            OpKind::Rename => "rename",
            OpKind::Restore => "restore",
            OpKind::Undo => "undo",
            OpKind::Tag => "tag",
            OpKind::Gc => "gc",
        }
    }
    pub fn parse(s: &str) -> Option<OpKind> {
        Some(match s {
            "create" => OpKind::Create,
            "mkdir" => OpKind::Mkdir,
            "symlink" => OpKind::Symlink,
            "link" => OpKind::Link,
            "write" => OpKind::Write,
            "truncate" => OpKind::Truncate,
            "setattr" => OpKind::SetAttr,
            "xattr" => OpKind::Xattr,
            "unlink" => OpKind::Unlink,
            "rmdir" => OpKind::Rmdir,
            "rename" => OpKind::Rename,
            "restore" => OpKind::Restore,
            "undo" => OpKind::Undo,
            "tag" => OpKind::Tag,
            "gc" => OpKind::Gc,
            _ => return None,
        })
    }
    pub fn is_delete(self) -> bool {
        matches!(self, OpKind::Unlink | OpKind::Rmdir)
    }
}

/// 操作标志位（`OpHead::flags`）。
pub const FLAG_PARTIAL: u8 = 1; // 写缓冲超限产生的中间提交
pub const FLAG_SUSPICIOUS: u8 = 2; // 被 Guardian 判为可疑
pub const FLAG_CONT: u8 = 4; // 紧接在一次中间提交之后、属于同一次“保存”的后续提交
pub const FLAG_BY_RESTORE: u8 = 8; // 由 restore/undo 产生
pub const FLAG_ATTRS: u8 = 16; // setattr 明确指定了权限位或属主（哪怕与原值相同；区别于只改时间戳）

/// `u8` 编码的“不适用”。
pub const U8_NA: u8 = 255;

/// 错误码。数值与 Linux errno 一致，FUSE 适配层可直接回传给内核。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Errno {
    EPERM,
    ENOENT,
    EIO,
    EACCES,
    EBUSY,
    EEXIST,
    EXDEV,
    ENOTDIR,
    EISDIR,
    EINVAL,
    EFBIG,
    ENOSPC,
    EROFS,
    EMLINK,
    ERANGE,
    ENAMETOOLONG,
    ENOTEMPTY,
    ELOOP,
    ENODATA,
    ENOTSUP,
    ESTALE,
}

impl Errno {
    pub fn code(self) -> i32 {
        match self {
            Errno::EPERM => 1,
            Errno::ENOENT => 2,
            Errno::EIO => 5,
            Errno::EACCES => 13,
            Errno::EBUSY => 16,
            Errno::EEXIST => 17,
            Errno::EXDEV => 18,
            Errno::ENOTDIR => 20,
            Errno::EISDIR => 21,
            Errno::EINVAL => 22,
            Errno::EFBIG => 27,
            Errno::ENOSPC => 28,
            Errno::EROFS => 30,
            Errno::EMLINK => 31,
            Errno::ERANGE => 34,
            Errno::ENAMETOOLONG => 36,
            Errno::ENOTEMPTY => 39,
            Errno::ELOOP => 40,
            Errno::ENODATA => 61,
            Errno::ENOTSUP => 95,
            Errno::ESTALE => 116,
        }
    }
    pub fn name(self) -> &'static str {
        match self {
            Errno::EPERM => "EPERM",
            Errno::ENOENT => "ENOENT",
            Errno::EIO => "EIO",
            Errno::EACCES => "EACCES",
            Errno::EBUSY => "EBUSY",
            Errno::EEXIST => "EEXIST",
            Errno::EXDEV => "EXDEV",
            Errno::ENOTDIR => "ENOTDIR",
            Errno::EISDIR => "EISDIR",
            Errno::EINVAL => "EINVAL",
            Errno::EFBIG => "EFBIG",
            Errno::ENOSPC => "ENOSPC",
            Errno::EROFS => "EROFS",
            Errno::EMLINK => "EMLINK",
            Errno::ERANGE => "ERANGE",
            Errno::ENAMETOOLONG => "ENAMETOOLONG",
            Errno::ENOTEMPTY => "ENOTEMPTY",
            Errno::ELOOP => "ELOOP",
            Errno::ENODATA => "ENODATA",
            Errno::ENOTSUP => "ENOTSUP",
            Errno::ESTALE => "ESTALE",
        }
    }
}

#[derive(Clone, Debug)]
pub struct FsError {
    pub errno: Errno,
    pub msg: Cow<'static, str>,
}

impl FsError {
    pub const fn new(errno: Errno) -> FsError {
        FsError { errno, msg: Cow::Borrowed("") }
    }
    pub fn with(errno: Errno, msg: impl Into<Cow<'static, str>>) -> FsError {
        FsError { errno, msg: msg.into() }
    }
    pub fn message(&self) -> String {
        if self.msg.is_empty() {
            self.errno.name().to_string()
        } else {
            self.msg.to_string()
        }
    }
}

impl fmt::Display for FsError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if self.msg.is_empty() {
            write!(f, "{}", self.errno.name())
        } else {
            write!(f, "{}: {}", self.errno.name(), self.msg)
        }
    }
}

impl std::error::Error for FsError {}

impl From<Errno> for FsError {
    fn from(e: Errno) -> Self {
        FsError::new(e)
    }
}

impl From<std::io::Error> for FsError {
    fn from(e: std::io::Error) -> Self {
        let errno = match e.kind() {
            std::io::ErrorKind::NotFound => Errno::ENOENT,
            std::io::ErrorKind::StorageFull => Errno::ENOSPC,
            _ => Errno::EIO,
        };
        FsError::with(errno, format!("backend: {e}"))
    }
}

pub type Result<T> = std::result::Result<T, FsError>;

#[inline]
pub fn err<T>(errno: Errno) -> Result<T> {
    Err(FsError::new(errno))
}

/// 一次操作的上下文：何时、谁、以什么身份。
#[derive(Clone, Copy, Debug)]
pub struct Ctx {
    pub now: TimeNs,
    pub actor: ActorId,
    pub uid: u32,
    pub gid: u32,
}

impl Ctx {
    pub fn new(now: TimeNs, actor: ActorId) -> Ctx {
        Ctx { now, actor, uid: 0, gid: 0 }
    }
    pub fn with_ids(mut self, uid: u32, gid: u32) -> Ctx {
        self.uid = uid;
        self.gid = gid;
        self
    }
}

/// 把 0–8 bit/byte 的熵压成一个字节（×31，255 保留给“不适用”）。
pub fn entropy_to_u8(e: f32) -> u8 {
    (e.clamp(0.0, 8.0) * 31.0).round() as u8
}
pub fn entropy_from_u8(v: u8) -> Option<f32> {
    if v == U8_NA {
        None
    } else {
        Some(v as f32 / 31.0)
    }
}
/// 把 0–1 的比例压成一个字节（×200）。
pub fn ratio_to_u8(r: f32) -> u8 {
    (r.clamp(0.0, 1.0) * 200.0).round() as u8
}
pub fn ratio_from_u8(v: u8) -> Option<f32> {
    if v == U8_NA {
        None
    } else {
        Some(v as f32 / 200.0)
    }
}

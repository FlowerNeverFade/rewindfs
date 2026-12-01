//! 存储后端抽象。
//!
//! 内核只需要一个极小的“追加写 + 随机读”的对象接口，不关心底下是磁盘目录、
//! 内存，还是浏览器。这里提供三个实现：
//!
//! - [`MemBackend`]：纯内存，用于单元测试与 WebAssembly 演示；
//! - [`DirBackend`]：宿主文件系统上的一个目录（仅 Unix），真正挂载时使用；
//! - [`FaultyBackend`]：故障注入包装器，用来模拟“任意时刻掉电”，验证崩溃一致性。

use crate::types::*;
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

pub trait Backend: Send + Sync {
    /// 列出所有对象及其长度。
    fn list(&self) -> Result<Vec<(String, u64)>>;
    /// 从 `off` 处读满 `buf`；越界返回 `EIO`。
    fn read_at(&self, name: &str, off: u64, buf: &mut [u8]) -> Result<()>;
    /// 追加写，返回写入位置（追加前的长度）。对象不存在则创建。
    fn append(&self, name: &str, data: &[u8]) -> Result<u64>;
    /// 原子地整体替换一个对象（写临时文件再 rename）。
    fn put(&self, name: &str, data: &[u8]) -> Result<()>;
    fn truncate(&self, name: &str, len: u64) -> Result<()>;
    fn remove(&self, name: &str) -> Result<()>;
    /// 把对象刷到稳定存储（fsync）。
    fn sync(&self, name: &str) -> Result<()>;

    fn len(&self, name: &str) -> Result<u64> {
        Ok(self.list()?.into_iter().find(|(n, _)| n == name).map(|(_, l)| l).unwrap_or(0))
    }
    /// 读出整个对象；对象不存在时返回空。
    fn read_all(&self, name: &str) -> Result<Vec<u8>> {
        let len = self.len(name)? as usize;
        let mut buf = vec![0u8; len];
        if len > 0 {
            self.read_at(name, 0, &mut buf)?;
        }
        Ok(buf)
    }
}

// ───────────────────────────── 内存后端 ─────────────────────────────

#[derive(Default)]
pub struct MemBackend {
    files: Mutex<BTreeMap<String, Vec<u8>>>,
}

impl MemBackend {
    pub fn new() -> MemBackend {
        MemBackend::default()
    }
    /// 深拷贝全部内容（用于崩溃测试里的“快照 / 重启”）。
    pub fn snapshot(&self) -> BTreeMap<String, Vec<u8>> {
        self.files.lock().unwrap().clone()
    }
    pub fn from_snapshot(files: BTreeMap<String, Vec<u8>>) -> MemBackend {
        MemBackend { files: Mutex::new(files) }
    }
    pub fn total_bytes(&self) -> u64 {
        self.files.lock().unwrap().values().map(|v| v.len() as u64).sum()
    }
}

impl Backend for MemBackend {
    fn list(&self) -> Result<Vec<(String, u64)>> {
        Ok(self.files.lock().unwrap().iter().map(|(k, v)| (k.clone(), v.len() as u64)).collect())
    }
    fn read_at(&self, name: &str, off: u64, buf: &mut [u8]) -> Result<()> {
        let files = self.files.lock().unwrap();
        let f = files.get(name).ok_or(FsError::with(Errno::EIO, format!("missing object {name}")))?;
        let off = off as usize;
        let end = off.checked_add(buf.len()).ok_or(Errno::EIO)?;
        if end > f.len() {
            return Err(FsError::with(Errno::EIO, format!("short read on {name}")));
        }
        buf.copy_from_slice(&f[off..end]);
        Ok(())
    }
    fn append(&self, name: &str, data: &[u8]) -> Result<u64> {
        let mut files = self.files.lock().unwrap();
        let f = files.entry(name.to_string()).or_default();
        let off = f.len() as u64;
        f.extend_from_slice(data);
        Ok(off)
    }
    fn put(&self, name: &str, data: &[u8]) -> Result<()> {
        self.files.lock().unwrap().insert(name.to_string(), data.to_vec());
        Ok(())
    }
    fn truncate(&self, name: &str, len: u64) -> Result<()> {
        if let Some(f) = self.files.lock().unwrap().get_mut(name) {
            f.truncate(len as usize);
        }
        Ok(())
    }
    fn remove(&self, name: &str) -> Result<()> {
        self.files.lock().unwrap().remove(name);
        Ok(())
    }
    fn sync(&self, _name: &str) -> Result<()> {
        Ok(())
    }
    fn len(&self, name: &str) -> Result<u64> {
        Ok(self.files.lock().unwrap().get(name).map(|f| f.len() as u64).unwrap_or(0))
    }
}

// ───────────────────────────── 故障注入后端 ─────────────────────────────

/// 模拟掉电的后端：每个对象维护“已落盘长度”（durable）与“页缓存中的内容”（volatile）。
///
/// - `append` 只进入 volatile 部分；`sync` 之后才算 durable；
/// - 调用 [`FaultyBackend::crash`] 时，每个对象保留 `durable ..= volatile` 之间**任意**一个前缀
///   （由伪随机数决定，各对象相互独立）——这正是真实系统掉电时会发生的事：
///   没有 fsync 的数据可能写了一半，而且不同文件之间没有先后保证。
/// - 还可以设置“第 N 次写入时崩溃”，此后所有写入都被丢弃。
pub struct FaultyBackend {
    inner: Mutex<FaultyState>,
}

struct FaultyState {
    files: BTreeMap<String, FaultyFile>,
    writes: u64,
    crash_after: Option<u64>,
    crashed: bool,
    rng: u64,
}

#[derive(Clone, Default)]
struct FaultyFile {
    data: Vec<u8>,
    durable: usize,
}

impl FaultyBackend {
    pub fn new(seed: u64) -> FaultyBackend {
        FaultyBackend {
            inner: Mutex::new(FaultyState {
                files: BTreeMap::new(),
                writes: 0,
                crash_after: None,
                crashed: false,
                rng: seed | 1,
            }),
        }
    }
    /// 在第 `n` 次写入类操作（append / put / truncate / remove）时“掉电”。
    pub fn crash_after_writes(&self, n: u64) {
        self.inner.lock().unwrap().crash_after = Some(n);
    }
    pub fn writes(&self) -> u64 {
        self.inner.lock().unwrap().writes
    }
    pub fn is_crashed(&self) -> bool {
        self.inner.lock().unwrap().crashed
    }
    /// 立刻掉电，并返回“重启后磁盘上剩下的内容”。
    pub fn crash(&self) -> MemBackend {
        let mut st = self.inner.lock().unwrap();
        st.crashed = true;
        let mut out = BTreeMap::new();
        let names: Vec<String> = st.files.keys().cloned().collect();
        for name in names {
            let r = next_rand(&mut st.rng);
            let f = &st.files[&name];
            let span = f.data.len() - f.durable;
            let keep = f.durable + if span == 0 { 0 } else { (r % (span as u64 + 1)) as usize };
            out.insert(name.clone(), f.data[..keep].to_vec());
        }
        MemBackend::from_snapshot(out)
    }
    fn tick(st: &mut FaultyState) -> Tick {
        if st.crashed {
            return Tick::Dropped;
        }
        st.writes += 1;
        if let Some(n) = st.crash_after {
            if st.writes >= n {
                st.crashed = true;
                return Tick::Torn;
            }
        }
        Tick::Ok
    }
}

/// 一次写入在“掉电时间线”上的位置。
#[derive(PartialEq)]
enum Tick {
    /// 掉电之前：正常写入。
    Ok,
    /// 正是这次写入的途中掉电：可能只落下去一部分。
    Torn,
    /// 掉电之后：什么都不会再写下去。
    Dropped,
}

fn next_rand(state: &mut u64) -> u64 {
    // xorshift64*
    let mut x = *state;
    x ^= x >> 12;
    x ^= x << 25;
    x ^= x >> 27;
    *state = x;
    x.wrapping_mul(0x2545_F491_4F6C_DD1D)
}

impl Backend for FaultyBackend {
    fn list(&self) -> Result<Vec<(String, u64)>> {
        let st = self.inner.lock().unwrap();
        Ok(st.files.iter().map(|(k, v)| (k.clone(), v.data.len() as u64)).collect())
    }
    fn read_at(&self, name: &str, off: u64, buf: &mut [u8]) -> Result<()> {
        let st = self.inner.lock().unwrap();
        let f = st.files.get(name).ok_or(Errno::EIO)?;
        let off = off as usize;
        if off + buf.len() > f.data.len() {
            return err(Errno::EIO);
        }
        buf.copy_from_slice(&f.data[off..off + buf.len()]);
        Ok(())
    }
    fn append(&self, name: &str, data: &[u8]) -> Result<u64> {
        let mut st = self.inner.lock().unwrap();
        let part = match Self::tick(&mut st) {
            Tick::Ok => data.len(),
            // 撕裂写：这次写入只落下去任意长度的一个前缀。
            Tick::Torn => (next_rand(&mut st.rng) % (data.len() as u64 + 1)) as usize,
            // 掉电之后的写入不留任何痕迹（连空文件都不会创建）。
            Tick::Dropped => return Ok(st.files.get(name).map(|f| f.data.len() as u64).unwrap_or(0)),
        };
        let f = st.files.entry(name.to_string()).or_default();
        let off = f.data.len() as u64;
        f.data.extend_from_slice(&data[..part]);
        Ok(off)
    }
    fn put(&self, name: &str, data: &[u8]) -> Result<()> {
        let mut st = self.inner.lock().unwrap();
        if Self::tick(&mut st) != Tick::Ok {
            return Ok(()); // rename 是原子的：要么旧内容，要么新内容
        }
        st.files.insert(name.to_string(), FaultyFile { data: data.to_vec(), durable: data.len() });
        Ok(())
    }
    fn truncate(&self, name: &str, len: u64) -> Result<()> {
        let mut st = self.inner.lock().unwrap();
        if Self::tick(&mut st) != Tick::Ok {
            return Ok(());
        }
        if let Some(f) = st.files.get_mut(name) {
            f.data.truncate(len as usize);
            f.durable = f.durable.min(len as usize);
        }
        Ok(())
    }
    fn remove(&self, name: &str) -> Result<()> {
        let mut st = self.inner.lock().unwrap();
        if Self::tick(&mut st) != Tick::Ok {
            return Ok(());
        }
        st.files.remove(name);
        Ok(())
    }
    fn sync(&self, name: &str) -> Result<()> {
        let mut st = self.inner.lock().unwrap();
        if st.crashed {
            return Ok(());
        }
        if let Some(f) = st.files.get_mut(name) {
            f.durable = f.data.len();
        }
        Ok(())
    }
    fn len(&self, name: &str) -> Result<u64> {
        let st = self.inner.lock().unwrap();
        Ok(st.files.get(name).map(|f| f.data.len() as u64).unwrap_or(0))
    }
}

// ───────────────────────────── 目录后端（Unix） ─────────────────────────────

#[cfg(unix)]
pub use dir::DirBackend;

#[cfg(unix)]
mod dir {
    use super::*;
    use std::collections::HashMap;
    use std::fs::{self, File, OpenOptions};
    use std::io::Write;
    use std::os::unix::fs::FileExt;
    use std::path::{Path, PathBuf};

    struct Handle {
        file: File,
        len: u64,
    }

    /// 把每个对象存成目录里的一个普通文件。
    ///
    /// 读走 `pread`（无需加锁、可并发），写是追加写；句柄按名字缓存。
    pub struct DirBackend {
        root: PathBuf,
        handles: Mutex<HashMap<String, Arc<Mutex<Handle>>>>,
        readers: Mutex<HashMap<String, Arc<File>>>,
    }

    impl DirBackend {
        pub fn open(root: impl AsRef<Path>) -> Result<DirBackend> {
            let root = root.as_ref().to_path_buf();
            fs::create_dir_all(&root)?;
            Ok(DirBackend { root, handles: Mutex::new(HashMap::new()), readers: Mutex::new(HashMap::new()) })
        }
        pub fn root(&self) -> &Path {
            &self.root
        }
        fn path(&self, name: &str) -> PathBuf {
            self.root.join(name)
        }
        fn writer(&self, name: &str) -> Result<Arc<Mutex<Handle>>> {
            let mut hs = self.handles.lock().unwrap();
            if let Some(h) = hs.get(name) {
                return Ok(h.clone());
            }
            let file = OpenOptions::new().create(true).append(true).read(true).open(self.path(name))?;
            let len = file.metadata()?.len();
            let h = Arc::new(Mutex::new(Handle { file, len }));
            hs.insert(name.to_string(), h.clone());
            Ok(h)
        }
        fn reader(&self, name: &str) -> Result<Arc<File>> {
            let mut rs = self.readers.lock().unwrap();
            if let Some(f) = rs.get(name) {
                return Ok(f.clone());
            }
            let f = Arc::new(File::open(self.path(name))?);
            rs.insert(name.to_string(), f.clone());
            Ok(f)
        }
        fn forget(&self, name: &str) {
            self.handles.lock().unwrap().remove(name);
            self.readers.lock().unwrap().remove(name);
        }
    }

    impl Backend for DirBackend {
        fn list(&self) -> Result<Vec<(String, u64)>> {
            let mut out = Vec::new();
            for e in fs::read_dir(&self.root)? {
                let e = e?;
                let md = e.metadata()?;
                if md.is_file() {
                    if let Some(name) = e.file_name().to_str() {
                        if !name.ends_with(".tmp") {
                            out.push((name.to_string(), md.len()));
                        }
                    }
                }
            }
            out.sort();
            Ok(out)
        }
        fn read_at(&self, name: &str, off: u64, buf: &mut [u8]) -> Result<()> {
            let f = self.reader(name)?;
            f.read_exact_at(buf, off)
                .map_err(|e| FsError::with(Errno::EIO, format!("read {name}@{off}+{}: {e}", buf.len())))
        }
        fn append(&self, name: &str, data: &[u8]) -> Result<u64> {
            let h = self.writer(name)?;
            let mut h = h.lock().unwrap();
            let off = h.len;
            h.file.write_all(data)?;
            h.len += data.len() as u64;
            Ok(off)
        }
        fn put(&self, name: &str, data: &[u8]) -> Result<()> {
            let tmp = self.path(&format!("{name}.tmp"));
            {
                let mut f = File::create(&tmp)?;
                f.write_all(data)?;
                f.sync_all()?;
            }
            fs::rename(&tmp, self.path(name))?;
            self.forget(name);
            if let Ok(d) = File::open(&self.root) {
                let _ = d.sync_all();
            }
            Ok(())
        }
        fn truncate(&self, name: &str, len: u64) -> Result<()> {
            let h = self.writer(name)?;
            let mut h = h.lock().unwrap();
            h.file.set_len(len)?;
            h.len = len;
            Ok(())
        }
        fn remove(&self, name: &str) -> Result<()> {
            self.forget(name);
            match fs::remove_file(self.path(name)) {
                Ok(()) => Ok(()),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Err(e) => Err(e.into()),
            }
        }
        fn sync(&self, name: &str) -> Result<()> {
            let h = self.writer(name)?;
            let h = h.lock().unwrap();
            h.file.sync_data()?;
            Ok(())
        }
        fn len(&self, name: &str) -> Result<u64> {
            if let Some(h) = self.handles.lock().unwrap().get(name) {
                return Ok(h.lock().unwrap().len);
            }
            match fs::metadata(self.path(name)) {
                Ok(md) => Ok(md.len()),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(0),
                Err(e) => Err(e.into()),
            }
        }
    }
}

/// 让 `Arc<B>` 也能直接当后端用。
impl<B: Backend + ?Sized> Backend for Arc<B> {
    fn list(&self) -> Result<Vec<(String, u64)>> {
        (**self).list()
    }
    fn read_at(&self, name: &str, off: u64, buf: &mut [u8]) -> Result<()> {
        (**self).read_at(name, off, buf)
    }
    fn append(&self, name: &str, data: &[u8]) -> Result<u64> {
        (**self).append(name, data)
    }
    fn put(&self, name: &str, data: &[u8]) -> Result<()> {
        (**self).put(name, data)
    }
    fn truncate(&self, name: &str, len: u64) -> Result<()> {
        (**self).truncate(name, len)
    }
    fn remove(&self, name: &str) -> Result<()> {
        (**self).remove(name)
    }
    fn sync(&self, name: &str) -> Result<()> {
        (**self).sync(name)
    }
    fn len(&self, name: &str) -> Result<u64> {
        (**self).len(name)
    }
}

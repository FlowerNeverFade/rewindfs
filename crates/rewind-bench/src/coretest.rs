//! 内核库层面的独立差分测试（不经过 FUSE）。
//!
//! 内核作者自己的集成测试用一个“路径 → 内容”的映射当参考模型。这里换一个**完全独立的裁判**：
//! 同一串随机操作，一边通过内核库的 API 执行（本文件里的 [`Core`] 做了 VFS 该做的那部分事：
//! 路径解析、跟随符号链接、umask），另一边作用于 tmpfs 上的真实目录，然后逐步比较——
//! 返回的 errno、整棵树的结构、每个文件的内容。因为不走 FUSE、没有系统调用，
//! 每秒能跑上万步，状态空间探索得比挂载之后深得多。
//!
//! 四类检查：
//!
//! 1. **差分**：每一步之后内核的“现在”与 tmpfs 逐项一致；
//! 2. **历史**：每一步记下 `(seq, tmpfs 的状态摘要)`，最后回头检查内核在每一个 seq 上的只读视图；
//!    每隔若干步做一次 `restore`（先预演、再执行），并校验结果；
//! 3. **重启**：每隔若干步丢掉内核对象、从后端重新打开（重放日志），状态必须原样；
//! 4. **掉电**（`--crash-rounds`）：后端换成内核自带的故障注入后端，在随机的写入点掉电
//!    （未 fsync 的尾部任意截断、最后一次写可能撕裂），重新打开后必须满足：
//!    恢复出的 head ≥ 最后一次成功 `sync` 时的 head（**fsync 过的不丢**），
//!    并且恢复出的整棵树与全部历史 == 掉电前内核在同一个 seq 上的视图（**不出现半个事务**）；
//! 5. **按操作者撤销**（`--undo-rounds`）：A、B 两个操作者交错操作互不相交的对象，撤销 A 之后
//!    必须等于“只执行 B”的参考目录；再 `restore` 回撤销之前，必须等于“全部执行”的参考目录。
//!
//! 用法：`rwbench coretest --reference <tmpfs 上的空目录> --ops N --seed S [--backend mem|dir]
//!        [--store <目录>] [--restore-every M] [--reopen-every K] [--crash-rounds R] [--undo-rounds U]`

use crate::ops::*;
use crate::tree::{self, DiffOpts, Entry, HashCache, ScanOpts, Tree};
use crate::util::*;
use rewind_core::backend::{Backend, DirBackend, FaultyBackend, MemBackend};
use rewind_core::fs::SetAttr;
use rewind_core::guardian::GuardMode;
use rewind_core::wbuf::WriteBuf;
use rewind_core::{ActorId, Ctx, Fs, Ino, Kind, Options, Seq, ROOT_INO};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::Arc;

type R<T> = Result<T, i32>;

fn e(err: rewind_core::FsError) -> i32 {
    err.errno.code()
}

/// 内核库之上的一层薄薄的“VFS”：路径解析、符号链接、umask。
struct Core {
    fs: Fs,
    now: i64,
    actor: ActorId,
    base: Ino,
    umask: u32,
    /// (ino, 版本 seq) → 内容哈希。版本不变内容就不变（定期用不带缓存的扫描交叉校验）。
    hcache: HashMap<(Ino, Seq), String>,
}

fn hash32(data: &[u8]) -> String {
    blake3::hash(data).to_hex()[..32].to_string()
}
fn hash16(data: &[u8]) -> String {
    blake3::hash(data).to_hex()[..16].to_string()
}

/// 查找一个不存在的名字时该报什么：超过 NAME_MAX 的名字报 ENAMETOOLONG，否则 ENOENT。
fn missing(name: &[u8]) -> i32 {
    if name.len() > 255 {
        libc::ENAMETOOLONG
    } else {
        libc::ENOENT
    }
}

impl Core {
    fn new(fs: Fs, umask: u32) -> Core {
        Core { fs, now: 1_800_000_000_000_000_000, actor: 0, base: ROOT_INO, umask, hcache: HashMap::new() }
    }
    fn ctx(&mut self) -> Ctx {
        self.now += 1_000_000; // 每个操作前进 1 ms 的模拟时钟
        Ctx::new(self.now, self.actor).with_ids(1000, 1000)
    }
    fn kind(&self, ino: Ino) -> R<Kind> {
        self.fs.stat(ino, None).map(|s| s.kind).map_err(e)
    }
    fn parent_of(&self, ino: Ino) -> Ino {
        if ino == self.base || ino == ROOT_INO {
            return ino;
        }
        self.fs.state().inode(ino).ok().and_then(|i| i.links.iter().rev().find(|l| l.died == rewind_core::types::SEQ_LIVE).map(|l| l.parent)).unwrap_or(self.base)
    }

    /// 从目录 `cur` 出发解析 `path`。返回 (最后一个分量所在的目录, 最后一个分量的名字, 它指向的 inode)。
    /// `follow` 决定最后一个分量是符号链接时是否跟随。
    fn walk(&self, mut cur: Ino, path: &str, follow: bool, depth: u32) -> R<(Ino, Vec<u8>, Option<Ino>)> {
        if depth > 40 {
            return Err(libc::ELOOP);
        }
        let comps: Vec<&str> = path.split('/').filter(|c| !c.is_empty() && *c != ".").collect();
        if comps.is_empty() {
            return Ok((self.parent_of(cur), Vec::new(), Some(cur)));
        }
        for (i, comp) in comps.iter().enumerate() {
            let last = i + 1 == comps.len();
            if self.kind(cur)? != Kind::Dir {
                return Err(libc::ENOTDIR);
            }
            if *comp == ".." {
                cur = self.parent_of(cur);
                if last {
                    return Ok((self.parent_of(cur), Vec::new(), Some(cur)));
                }
                continue;
            }
            if comp.len() > 255 {
                if last {
                    // 名字过长是“查找这个名字”时才报的错：交给调用方（见 `missing`）。
                    return Ok((cur, comp.as_bytes().to_vec(), None));
                }
                return Err(libc::ENAMETOOLONG);
            }
            let found = self.fs.lookup(cur, comp.as_bytes(), None).ok();
            match found {
                None if last => return Ok((cur, comp.as_bytes().to_vec(), None)),
                None => return Err(libc::ENOENT),
                Some(ino) => {
                    let is_link = self.kind(ino)? == Kind::Symlink;
                    if is_link && (!last || follow) {
                        let target = self.fs.readlink(ino, None).map_err(e)?;
                        let target = String::from_utf8_lossy(&target).into_owned();
                        let (p, n, t) = self.walk(cur, &target, true, depth + 1)?;
                        if last {
                            return Ok((p, n, t));
                        }
                        cur = t.ok_or(libc::ENOENT)?;
                    } else if last {
                        return Ok((cur, comp.as_bytes().to_vec(), Some(ino)));
                    } else {
                        cur = ino;
                    }
                }
            }
        }
        unreachable!()
    }
    fn at(&self, path: &str, follow: bool) -> R<(Ino, Vec<u8>, Option<Ino>)> {
        self.walk(self.base, path, follow, 0)
    }
    fn existing(&self, path: &str, follow: bool) -> R<Ino> {
        let (_, name, ino) = self.at(path, follow)?;
        ino.ok_or(missing(&name))
    }
    fn file_for_io(&self, path: &str) -> R<Ino> {
        let ino = self.existing(path, true)?;
        match self.kind(ino)? {
            Kind::Dir => Err(libc::EISDIR),
            _ => Ok(ino),
        }
    }
    fn size(&self, ino: Ino) -> R<u64> {
        self.fs.stat(ino, None).map(|s| s.size).map_err(e)
    }

    /// 执行一条操作。返回值的含义与 `ops::exec` 一致（只比较 errno 与“附加观测”，不比较出错步骤的名字）。
    fn exec(&mut self, op: &Op) -> OpRes {
        match self.exec_inner(op) {
            Ok((ret, extra)) => OpRes { ret, extra },
            Err(errno) => OpRes { ret: -(errno as i64), extra: String::new() },
        }
    }

    fn exec_inner(&mut self, op: &Op) -> R<(i64, String)> {
        match op {
            Op::Create { path, mode } => {
                let (p, name, existing) = self.at(path, false)?;
                if existing.is_some() {
                    return Err(libc::EEXIST);
                }
                let ctx = self.ctx();
                self.fs.create(&ctx, p, &name, Kind::File, mode & !self.umask, 0, None).map_err(e)?;
                Ok((0, String::new()))
            }
            Op::Write { path, how, off, len, seed, pat } => {
                let data = make_data(pat, *seed, *len as usize);
                let ino = if how == "trunc" {
                    let (p, name, existing) = self.at(path, true)?;
                    match existing {
                        Some(ino) => {
                            if self.kind(ino)? == Kind::Dir {
                                return Err(libc::EISDIR);
                            }
                            ino
                        }
                        None => {
                            if name.is_empty() {
                                return Err(libc::EISDIR);
                            }
                            let ctx = self.ctx();
                            self.fs.create(&ctx, p, &name, Kind::File, 0o644 & !self.umask, 0, None).map_err(e)?
                        }
                    }
                } else {
                    self.file_for_io(path)?
                };
                let ctx = self.ctx();
                match how.as_str() {
                    "trunc" => {
                        self.fs.write_file(&ctx, ino, &data).map_err(e)?;
                    }
                    "append" => {
                        if !data.is_empty() {
                            let sz = self.size(ino)?;
                            self.fs.write_at(&ctx, ino, sz, &data).map_err(e)?;
                        }
                    }
                    _ => {
                        if !data.is_empty() {
                            self.fs.write_at(&ctx, ino, *off, &data).map_err(e)?;
                        }
                    }
                }
                Ok((0, format!("size={}", self.size(ino)?)))
            }
            Op::MultiWrite { path, parts, pat, .. } => {
                let ino = self.file_for_io(path)?;
                // 一次打开里的多次写 = 一个写缓冲、一次提交（与 FUSE 适配层的做法相同）。
                let mut wb = WriteBuf::new(self.size(ino)?);
                for (off, len, seed) in parts {
                    wb.write(*off, &make_data(pat, *seed, *len as usize));
                }
                if wb.is_dirty() {
                    let ctx = self.ctx();
                    self.fs.commit_buf(&ctx, ino, &wb, 0).map_err(e)?;
                }
                let back = self.fs.read_all(ino, None).map_err(e)?;
                Ok((0, format!("size={} readback={}", back.len(), hash16(&back))))
            }
            Op::Truncate { path, size } => {
                let ino = self.file_for_io(path)?;
                let ctx = self.ctx();
                self.fs.truncate(&ctx, ino, *size).map_err(e)?;
                Ok((0, String::new()))
            }
            Op::Mkdir { path, mode } => {
                let (p, name, existing) = self.at(path, false)?;
                if existing.is_some() {
                    return Err(libc::EEXIST);
                }
                let ctx = self.ctx();
                self.fs.create(&ctx, p, &name, Kind::Dir, mode & !self.umask, 0, None).map_err(e)?;
                Ok((0, String::new()))
            }
            Op::Rmdir { path } | Op::Unlink { path } => {
                let (p, name, existing) = self.at(path, false)?;
                if existing.is_none() {
                    return Err(missing(&name));
                }
                if name.is_empty() {
                    return Err(libc::EBUSY);
                }
                let ctx = self.ctx();
                self.fs.unlink(&ctx, p, &name, matches!(op, Op::Rmdir { .. })).map_err(e)?;
                Ok((0, String::new()))
            }
            Op::Rename { from, to, flags } => {
                // 与内核相同的顺序：先解析两边的父目录（路径上的 ENOTDIR / ENOENT 先报），再看源存不存在。
                let (p1, n1, e1) = self.at(from, false)?;
                let (p2, n2, e2) = self.at(to, false)?;
                if e1.is_none() {
                    return Err(missing(&n1));
                }
                if n2.len() > 255 {
                    return Err(libc::ENAMETOOLONG); // 查找新名字这一步报的错，先于下面的各项检查
                }
                if n1.is_empty() || n2.is_empty() {
                    return Err(libc::EBUSY);
                }
                // 以下几项检查在真实系统里由 VFS（do_renameat2）在调用文件系统之前完成，
                // 顺序也照它的来：NOREPLACE → EXCHANGE → “源是目标的祖先” → “目标是源的祖先”。
                let src = e1.unwrap();
                let exchange = flags & libc::RENAME_EXCHANGE != 0;
                if flags & libc::RENAME_NOREPLACE != 0 && e2.is_some() {
                    return Err(libc::EEXIST);
                }
                if exchange && e2.is_none() {
                    return Err(libc::ENOENT);
                }
                let is_anc = |core: &Core, anc: Ino, mut ino: Ino| -> bool {
                    for _ in 0..4096 {
                        if ino == anc {
                            return true;
                        }
                        if ino == core.base || ino == ROOT_INO {
                            return false;
                        }
                        ino = core.parent_of(ino);
                    }
                    false
                };
                if !(p1 == p2 && n1 == n2) {
                    if is_anc(self, src, p2) {
                        return Err(libc::EINVAL);
                    }
                    if let Some(dst) = e2 {
                        if is_anc(self, dst, p1) {
                            return Err(if exchange { libc::EINVAL } else { libc::ENOTEMPTY });
                        }
                    }
                }
                let ctx = self.ctx();
                self.fs.rename(&ctx, p1, &n1, p2, &n2, *flags).map_err(e)?;
                Ok((0, String::new()))
            }
            Op::Link { from, to } => {
                let src = self.existing(from, false)?;
                let (p2, n2, e2) = self.at(to, false)?;
                if e2.is_some() {
                    return Err(libc::EEXIST);
                }
                let ctx = self.ctx();
                self.fs.link(&ctx, src, p2, &n2).map_err(e)?;
                Ok((0, String::new()))
            }
            Op::Symlink { target, path } => {
                let (p, name, existing) = self.at(path, false)?;
                if existing.is_some() {
                    return Err(libc::EEXIST);
                }
                let ctx = self.ctx();
                self.fs.create(&ctx, p, &name, Kind::Symlink, 0o777, 0, Some(target.as_bytes())).map_err(e)?;
                Ok((0, String::new()))
            }
            Op::Chmod { path, mode } => {
                let ino = self.existing(path, true)?;
                let ctx = self.ctx();
                self.fs.setattr(&ctx, ino, SetAttr { mode: Some(*mode), ..Default::default() }).map_err(e)?;
                Ok((0, String::new()))
            }
            Op::Utimens { path, atime_ns, mtime_ns } => {
                let ino = self.existing(path, false)?;
                let ctx = self.ctx();
                let st = self.fs.setattr(&ctx, ino, SetAttr { atime: Some(*atime_ns), mtime: Some(*mtime_ns), ..Default::default() }).map_err(e)?;
                Ok((0, format!("mtime={}.{:09}", st.attr.mtime.div_euclid(1_000_000_000), st.attr.mtime.rem_euclid(1_000_000_000))))
            }
            Op::Read { path, off, len } => {
                let ino = self.file_for_io(path)?;
                let mut buf = vec![0u8; *len as usize];
                let n = self.fs.read(ino, None, *off, &mut buf).map_err(e)?;
                Ok((n as i64, hash16(&buf[..n])))
            }
            Op::Readlink { path } => {
                let ino = self.existing(path, false)?;
                let t = self.fs.readlink(ino, None).map_err(e)?;
                Ok((t.len() as i64, String::from_utf8_lossy(&t).into_owned()))
            }
            Op::OpenUnlink { path, len, seed } => {
                // “打开着被删除”的语义属于 FUSE 适配层；这里只复现它在命名空间与内容上的最终效果：
                // 这个名字被删掉；若该 inode 还有别的硬链接，它们看到的内容是前 len/2 字节。
                let (p, name, existing) = self.at(path, true)?;
                let ino = match existing {
                    Some(i) => {
                        if self.kind(i)? == Kind::Dir {
                            return Err(libc::EISDIR);
                        }
                        i
                    }
                    None => {
                        let ctx = self.ctx();
                        self.fs.create(&ctx, p, &name, Kind::File, 0o644 & !self.umask, 0, None).map_err(e)?
                    }
                };
                let data = make_data("text", *seed, *len as usize);
                let ctx = self.ctx();
                self.fs.write_file(&ctx, ino, &data[..(*len / 2) as usize]).map_err(e)?;
                // unlink 作用于调用者给出的那个名字本身（不跟随符号链接）
                let (p0, n0, _) = self.at(path, false)?;
                let ctx = self.ctx();
                self.fs.unlink(&ctx, p0, &n0, false).map_err(e)?;
                Ok((0, String::new()))
            }
            Op::MmapWrite { path, off, len, seed } => {
                let ino = self.file_for_io(path)?;
                let data = make_data("text", *seed, *len as usize);
                let mut wb = WriteBuf::new(self.size(ino)?);
                if wb.size < off + len {
                    wb.truncate(off + len);
                }
                wb.write(*off, &data);
                let ctx = self.ctx();
                self.fs.commit_buf(&ctx, ino, &wb, 0).map_err(e)?;
                Ok((0, String::new()))
            }
            Op::Fallocate { path, off, len } => {
                let ino = self.file_for_io(path)?;
                if self.size(ino)? < off + len {
                    let ctx = self.ctx();
                    self.fs.truncate(&ctx, ino, off + len).map_err(e)?;
                }
                Ok((0, format!("size={}", self.size(ino)?)))
            }
        }
    }

    /// 把内核里 `root` 之下的整棵树（`at` 时刻）拍平成与 `tree::scan` 同样的表。
    fn tree(&mut self, root: Ino, at: Option<Seq>, use_cache: bool) -> Tree {
        let mut t = Tree::default();
        let mut by_ino: BTreeMap<Ino, Vec<String>> = BTreeMap::new();
        let mut stack = vec![(root, String::new())];
        while let Some((dir, rel)) = stack.pop() {
            let items = match self.fs.readdir(dir, at) {
                Ok(i) => i,
                Err(err) => {
                    t.errors.push(format!("readdir /{rel}: {err}"));
                    continue;
                }
            };
            for it in items {
                let name = tree::esc(&it.name);
                let crel = if rel.is_empty() { name } else { format!("{rel}/{name}") };
                let st = match self.fs.stat(it.ino, at) {
                    Ok(s) => s,
                    Err(err) => {
                        t.errors.push(format!("stat /{crel}: {err}"));
                        continue;
                    }
                };
                let mut ent = Entry { kind: '?', mode: st.attr.mode & 0o7777, nlink: 0, size: 0, hash: String::new(), target: String::new(), link_group: String::new(), mtime_ns: 0, uid: 0, gid: 0 };
                match st.kind {
                    Kind::Dir => {
                        ent.kind = 'd';
                        t.dirs += 1;
                        stack.push((it.ino, crel.clone()));
                    }
                    Kind::File => {
                        ent.kind = 'f';
                        ent.size = st.size;
                        ent.nlink = st.nlink as u64;
                        if st.nlink > 1 {
                            by_ino.entry(it.ino).or_default().push(crel.clone());
                        }
                        let key = (it.ino, st.seq);
                        ent.hash = match self.hcache.get(&key).filter(|_| use_cache) {
                            Some(h) => h.clone(),
                            None => match self.fs.read_all(it.ino, at) {
                                Ok(d) => {
                                    if d.len() as u64 != st.size {
                                        t.errors.push(format!("/{crel}: read {} bytes but size is {}", d.len(), st.size));
                                    }
                                    let h = hash32(&d);
                                    self.hcache.insert(key, h.clone());
                                    h
                                }
                                Err(err) => {
                                    t.errors.push(format!("read /{crel}: {err}"));
                                    String::new()
                                }
                            },
                        };
                        t.files += 1;
                        t.bytes += st.size;
                    }
                    Kind::Symlink => {
                        ent.kind = 'l';
                        ent.mode = 0;
                        match self.fs.readlink(it.ino, at) {
                            Ok(tg) => {
                                ent.size = tg.len() as u64;
                                ent.target = tree::esc(&tg);
                            }
                            Err(err) => t.errors.push(format!("readlink /{crel}: {err}")),
                        }
                        t.symlinks += 1;
                    }
                    _ => {}
                }
                t.entries.insert(crel, ent);
            }
        }
        for (_, mut paths) in by_ino {
            if paths.len() < 2 {
                continue;
            }
            paths.sort();
            let first = paths[0].clone();
            for p in paths {
                if let Some(en) = t.entries.get_mut(&p) {
                    en.link_group = first.clone();
                }
            }
        }
        t
    }

    /// 把内核里 `root` 之下的当前内容导出到一个（空的）真实目录，用来在 restore 之后重建参考目录。
    fn export(&mut self, root: Ino, dst: &Path) -> std::io::Result<()> {
        use std::os::unix::fs::PermissionsExt;
        let mut first_path: HashMap<Ino, PathBuf> = HashMap::new();
        let mut dirs: Vec<(PathBuf, u32)> = Vec::new();
        let mut stack = vec![(root, dst.to_path_buf())];
        let io = |err: rewind_core::FsError| std::io::Error::other(err.to_string());
        while let Some((dir, path)) = stack.pop() {
            for it in self.fs.readdir(dir, None).map_err(io)? {
                use std::os::unix::ffi::OsStrExt;
                let p = path.join(std::ffi::OsStr::from_bytes(&it.name));
                let st = self.fs.stat(it.ino, None).map_err(io)?;
                match st.kind {
                    Kind::Dir => {
                        std::fs::create_dir(&p)?;
                        dirs.push((p.clone(), st.attr.mode & 0o7777));
                        stack.push((it.ino, p));
                    }
                    Kind::Symlink => {
                        let t = self.fs.readlink(it.ino, None).map_err(io)?;
                        std::os::unix::fs::symlink(std::ffi::OsStr::from_bytes(&t), &p)?;
                    }
                    _ => {
                        if let Some(f) = first_path.get(&it.ino) {
                            std::fs::hard_link(f, &p)?;
                            continue;
                        }
                        std::fs::write(&p, self.fs.read_all(it.ino, None).map_err(io)?)?;
                        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(st.attr.mode & 0o7777))?;
                        first_path.insert(it.ino, p);
                    }
                }
            }
        }
        for (p, mode) in dirs.iter().rev() {
            std::fs::set_permissions(p, std::fs::Permissions::from_mode(*mode))?;
        }
        Ok(())
    }
}

fn ref_opts() -> ScanOpts {
    ScanOpts { exclude_root: vec![], with_mtime: false, with_nlink: true, with_dir_nlink: false, with_owner: false, no_content: false }
}

fn same_result(a: &OpRes, b: &OpRes, op: &Op) -> bool {
    if a.ret < 0 || b.ret < 0 {
        return a.ret == b.ret;
    }
    match op {
        // 只有这些操作的“附加观测”在两边是同一种东西
        Op::Read { .. } | Op::Readlink { .. } | Op::Utimens { .. } | Op::MultiWrite { .. } | Op::Write { .. } | Op::Fallocate { .. } => a == b,
        _ => true,
    }
}

struct Stats {
    ops: u64,
    by_kind: BTreeMap<&'static str, (u64, u64)>,
    result_mismatches: Vec<Value>,
    tree_failures: Vec<Value>,
    checks: u64,
    full_checks: u64,
}

fn open_fs(be: Arc<dyn Backend>, now: i64) -> Fs {
    // Guardian 关掉：这里测的是存储与时间旅行的正确性，不希望随机的高熵覆写把操作者熔断。
    let opts = Options { guard_mode: GuardMode::Off, cache_bytes: 64 << 20, ..Options::default() };
    Fs::open(be, opts, now).unwrap_or_else(|err| die(&format!("Fs::open: {err}")))
}

fn current_umask() -> u32 {
    unsafe {
        let m = libc::umask(0o022);
        libc::umask(m);
        m as u32
    }
}

/// 差分 + 历史 + restore + 重启。
fn run_diff(a: &Args, reference: &Path, seed: u64, n_ops: u64) -> Value {
    let restore_every = a.u64_or("restore-every", 150);
    let reopen_every = a.u64_or("reopen-every", 400);
    let full_every = a.u64_or("full-every", 50);
    let checkpoint_every = a.u64_or("checkpoint-every", 700);
    let gc_every = a.u64_or("gc-every", 2500);
    let (mut ckpt_ok, mut ckpt_bad, mut gc_ok, mut gc_bad, mut gc_freed, mut gc_pruned) = (0u64, 0u64, 0u64, 0u64, 0u64, 0u64);
    let mut gc_fail: Vec<Value> = Vec::new();
    let backend_kind = a.str_or("backend", "mem");
    let store_dir = a.str("store").map(PathBuf::from);
    let make_backend = |fresh: bool| -> Arc<dyn Backend> {
        match backend_kind.as_str() {
            "dir" => {
                let d = store_dir.clone().unwrap_or_else(|| die("--backend dir needs --store DIR"));
                if fresh {
                    let _ = std::fs::remove_dir_all(&d);
                }
                Arc::new(DirBackend::open(&d).unwrap_or_else(|err| die(&format!("DirBackend: {err}"))))
            }
            _ => Arc::new(MemBackend::new()),
        }
    };
    let mut backend = make_backend(true);
    let mut core = Core::new(open_fs(backend.clone(), 1_800_000_000_000_000_000), current_umask());
    let mut gen = Gen::new(seed, GenCfg { max_entries: a.u64_or("max-entries", 150) as usize, rename_flags: true, ..GenCfg::default() });
    gen.resync(reference);
    let ex = ExecOpts::default();
    let mut cache = HashCache::new();
    let mut st = Stats { ops: 0, by_kind: BTreeMap::new(), result_mismatches: vec![], tree_failures: vec![], checks: 0, full_checks: 0 };
    let mut cps: Vec<(u64, Seq, Tree)> = Vec::new();
    let mut rng = Rng::new(seed ^ 0xC0DE);
    let (mut restores_ok, mut restores_bad, mut dry_bad, mut reopen_ok, mut reopen_bad) = (0u64, 0u64, 0u64, 0u64, 0u64);
    let mut restore_fail: Vec<Value> = Vec::new();
    let mut seq_not_advancing = 0u64;
    let max_fail = a.u64_or("max-failures", 3) as usize;
    let sw = Stopwatch::start();

    let invalidate = |cache: &mut HashCache, rel: &str| {
        use std::os::unix::fs::MetadataExt;
        let p = reference.join(rel);
        if let Ok(md) = std::fs::symlink_metadata(&p) {
            cache.remove(&(md.dev(), md.ino()));
        }
        if let Ok(md) = std::fs::metadata(&p) {
            cache.remove(&(md.dev(), md.ino()));
        }
    };

    'outer: for i in 0..n_ops {
        let op = gen.next();
        let paths: Vec<String> = op.paths().iter().map(|s| s.to_string()).collect();
        for p in &paths {
            invalidate(&mut cache, p);
        }
        let head_before = core.fs.head();
        let rr = exec(reference, &op, &ex);
        let rc = core.exec(&op);
        for p in &paths {
            invalidate(&mut cache, p);
        }
        st.ops += 1;
        let k = st.by_kind.entry(op.kind()).or_insert((0, 0));
        k.0 += 1;
        if rr.ret >= 0 {
            k.1 += 1;
        }
        if !same_result(&rr, &rc, &op) && st.result_mismatches.len() < 30 {
            st.result_mismatches.push(json!({"step": i, "op": op, "reference": rr.show(), "core": rc.show()}));
        }
        if rr.ret >= 0 && rc.ret >= 0 && op.mutates() && core.fs.head() == head_before {
            // 允许的例外：长度为 0 的写、不改变大小的截断等“无事发生”的操作
            seq_not_advancing += 1;
        }
        let full = full_every > 0 && (i + 1) % full_every == 0;
        let rt = if full {
            st.full_checks += 1;
            tree::scan(reference, &ref_opts())
        } else {
            tree::scan_with(reference, &ref_opts(), Some(&mut cache))
        };
        let ct = core.tree(core.base, None, !full);
        st.checks += 1;
        let mut diffs = tree::diff_with(&ct, &rt, "core", "reference", 20, &DiffOpts::NO_MTIME);
        diffs.extend(ct.errors.iter().map(|x| format!("core scan error: {x}")));
        if !diffs.is_empty() {
            st.tree_failures.push(json!({"step": i, "op": op, "reference_result": rr.show(), "core_result": rc.show(), "diffs": diffs}));
            if st.tree_failures.len() >= max_fail {
                break 'outer;
            }
            // 把参考目录对齐到内核的现状，继续找别的问题
            cache.clear();
            let _ = tree::clear_dir(reference);
            if let Err(err) = core.export(core.base, reference) {
                st.tree_failures.push(json!({"step": i, "fatal": format!("export: {err}")}));
                break 'outer;
            }
            gen.resync(reference);
            continue;
        }
        if rr.ret >= 0 && op.changes_namespace() {
            gen.resync(reference);
        }
        cps.push((i, core.fs.head(), rt));

        // ── restore：随机挑一个过去的检查点 ──
        if restore_every > 0 && (i + 1) % restore_every == 0 && cps.len() > 3 {
            let idx = rng.below(cps.len() as u64 - 1) as usize;
            let target_seq = cps[idx].1;
            let before = core.tree(core.base, None, true).digest();
            let ctx = core.ctx();
            match core.fs.restore(&ctx, "/", target_seq, true) {
                Ok(_) => {
                    if core.tree(core.base, None, false).digest() != before {
                        dry_bad += 1;
                    }
                }
                Err(_) => dry_bad += 1,
            }
            let ctx = core.ctx();
            match core.fs.restore(&ctx, "/", target_seq, false) {
                Ok(_) => {
                    let after = core.tree(core.base, None, false);
                    let d = tree::diff_with(&after, &cps[idx].2, "restored", "recorded", 12, &DiffOpts::NO_MTIME);
                    if d.is_empty() && after.errors.is_empty() {
                        restores_ok += 1;
                    } else {
                        restores_bad += 1;
                        if restore_fail.len() < 5 {
                            restore_fail.push(json!({"step": i, "target_step": cps[idx].0, "target_seq": target_seq, "diffs": d, "errors": after.errors}));
                        }
                    }
                }
                Err(err) => {
                    restores_bad += 1;
                    if restore_fail.len() < 5 {
                        restore_fail.push(json!({"step": i, "target_seq": target_seq, "error": err.to_string()}));
                    }
                }
            }
            cache.clear();
            let _ = tree::clear_dir(reference);
            if let Err(err) = core.export(core.base, reference) {
                st.tree_failures.push(json!({"step": i, "fatal": format!("export after restore: {err}")}));
                break 'outer;
            }
            gen.resync(reference);
            let rt = tree::scan(reference, &ref_opts());
            cps.push((i, core.fs.head(), rt));
        }

        // ── 重启：丢掉内核对象，从后端重新打开（重放日志） ──
        if reopen_every > 0 && (i + 1) % reopen_every == 0 {
            let before = core.tree(core.base, None, false);
            let head = core.fs.head();
            let _ = core.fs.sync();
            let now = core.now;
            let umask = core.umask;
            drop(std::mem::replace(&mut core, Core::new(open_fs(Arc::new(MemBackend::new()), now), umask)));
            if backend_kind == "dir" {
                backend = make_backend(false);
            }
            core = Core::new(open_fs(backend.clone(), now), umask);
            core.now = now;
            let after = core.tree(core.base, None, false);
            if after.digest() == before.digest() && core.fs.head() == head && after.errors.is_empty() {
                reopen_ok += 1;
            } else {
                reopen_bad += 1;
                st.tree_failures.push(json!({
                    "step": i, "what": "reopen (journal replay) changed the state",
                    "head_before": head, "head_after": core.fs.head(),
                    "diffs": tree::diff_with(&after, &before, "after-reopen", "before", 12, &DiffOpts::NO_MTIME),
                }));
                break 'outer;
            }
        }

        // ── 检查点：把日志折叠成一份状态快照并换一本新日志，任何可见状态都不应改变 ──
        if checkpoint_every > 0 && (i + 1) % checkpoint_every == 0 {
            let before = core.tree(core.base, None, false).digest();
            let head = core.fs.head();
            match core.fs.checkpoint() {
                Ok(()) if core.tree(core.base, None, false).digest() == before && core.fs.head() == head => ckpt_ok += 1,
                other => {
                    ckpt_bad += 1;
                    st.tree_failures.push(json!({"step": i, "what": "checkpoint changed the visible state or failed", "error": other.err().map(|x| x.to_string())}));
                    break 'outer;
                }
            }
        }

        // ── 历史回收：裁掉较早的一半历史；之后“现在”不变、保留下来的历史不变、被裁掉的历史必须拒绝访问 ──
        if gc_every > 0 && (i + 1) % gc_every == 0 && cps.len() > 20 {
            let horizon = cps[cps.len() / 2].1;
            let oldest = cps[0].1;
            let before = core.tree(core.base, None, false).digest();
            let dry = core.fs.gc(horizon, true);
            let dry_unchanged = core.tree(core.base, None, false).digest() == before;
            let res = core.fs.gc(horizon, false);
            core.hcache.clear();
            let now_ok = core.tree(core.base, None, false).digest() == before;
            let ctx = core.ctx();
            let stale = if oldest < horizon { core.fs.restore(&ctx, "/", oldest, true).err().map(|x| x.errno.code()) } else { Some(libc::ESTALE) };
            match (&dry, &res) {
                (Ok(d), Ok(r)) if dry_unchanged && now_ok && stale == Some(libc::ESTALE) => {
                    gc_ok += 1;
                    gc_freed += r.freed_bytes;
                    gc_pruned += r.pruned_versions;
                    let _ = d;
                }
                _ => {
                    gc_bad += 1;
                    if gc_fail.len() < 5 {
                        gc_fail.push(json!({
                            "step": i, "horizon": horizon, "dry_run_ok": dry.is_ok(), "dry_run_left_state_unchanged": dry_unchanged,
                            "gc_error": res.as_ref().err().map(|x| x.to_string()), "present_unchanged": now_ok,
                            "access_to_pruned_history": format!("{stale:?} (expected ESTALE = {})", libc::ESTALE),
                        }));
                    }
                }
            }
            cps.retain(|c| c.1 >= horizon);
        }
    }

    // ── 历史：每一个检查点 ──
    let (mut hist_ok, mut hist_bad) = (0u64, 0u64);
    let mut hist_fail: Vec<Value> = Vec::new();
    let step = (cps.len() as u64 / a.u64_or("history-max", 4000).max(1)).max(1) as usize;
    for (k, (stepno, seq, want)) in cps.iter().enumerate() {
        if k % step != 0 && k + 1 != cps.len() {
            continue;
        }
        let got = core.tree(core.base, Some(*seq), true);
        let d = tree::diff_with(&got, want, "history-view", "recorded", 10, &DiffOpts::NO_MTIME);
        if d.is_empty() && got.errors.is_empty() {
            hist_ok += 1;
        } else {
            hist_bad += 1;
            if hist_fail.len() < 5 {
                hist_fail.push(json!({"step": stepno, "seq": seq, "diffs": d, "errors": got.errors}));
            }
        }
    }
    let fsck = core.fs.fsck(true);
    let (fsck_errors, fsck_chunks) = match &fsck {
        Ok(r) => (r.errors.clone(), r.chunks_checked),
        Err(err) => (vec![format!("fsck failed: {err}")], 0),
    };
    let ss = core.fs.store().stats();
    let pass = st.result_mismatches.is_empty() && st.tree_failures.is_empty() && restores_bad == 0 && dry_bad == 0 && reopen_bad == 0 && hist_bad == 0
        && fsck_errors.is_empty() && ckpt_bad == 0 && gc_bad == 0;
    json!({
        "mode": "diff", "seed": seed, "pass": pass, "backend": backend_kind,
        "ops": st.ops, "secs": sw.secs(), "ops_per_sec": st.ops as f64 / sw.secs(),
        "by_kind": st.by_kind.iter().map(|(k, v)| (k.to_string(), json!({"n": v.0, "ok": v.1}))).collect::<BTreeMap<_, _>>(),
        "checks": st.checks, "full_checks": st.full_checks,
        "result_mismatches": st.result_mismatches.len(), "result_mismatch_samples": st.result_mismatches,
        "tree_failures": st.tree_failures,
        "history": {"checkpoints": cps.len(), "ok": hist_ok, "failed": hist_bad, "failures": hist_fail},
        "restore": {"ok": restores_ok, "failed": restores_bad, "dry_run_bad": dry_bad, "failures": restore_fail},
        "reopen": {"ok": reopen_ok, "failed": reopen_bad},
        "checkpoint": {"ok": ckpt_ok, "failed": ckpt_bad},
        "gc": {"ok": gc_ok, "failed": gc_bad, "freed_bytes": gc_freed, "pruned_versions": gc_pruned, "failures": gc_fail},
        "mutations_without_new_seq": seq_not_advancing,
        "head_seq": core.fs.head(),
        "fsck": {"errors": fsck_errors, "chunks_checked": fsck_chunks},
        "store": {"chunks": ss.chunks, "unique_bytes": ss.unique_bytes, "stored_bytes": ss.stored_bytes},
    })
}

/// 掉电：在随机的后端写入点“断电”，重新打开后检查持久性与原子性。
fn run_crash(a: &Args, reference: &Path, seed: u64, rounds: u64) -> Value {
    let ops_per_round = a.u64_or("crash-ops", 400);
    let ex = ExecOpts::default();
    let (mut ok, mut lost_synced, mut not_prefix, mut history_bad, mut fsck_bad, mut reopen_err) = (0u64, 0u64, 0u64, 0u64, 0u64, 0u64);
    let mut fails: Vec<Value> = Vec::new();
    let mut crash_points = 0u64;
    let mut recovered_behind = 0u64;
    let sw = Stopwatch::start();
    for round in 0..rounds {
        let rs = seed.wrapping_mul(1_000_003).wrapping_add(round);
        let _ = tree::clear_dir(reference);
        let faulty = Arc::new(FaultyBackend::new(rs | 1));
        let mut core = Core::new(open_fs(faulty.clone(), 1_800_000_000_000_000_000), current_umask());
        let mut gen = Gen::new(rs, GenCfg { max_entries: 60, max_file: 6 << 20, ..GenCfg::default() });
        gen.resync(reference);
        let mut rng = Rng::new(rs ^ 0xDEAD);
        // 一半的回合：在第 N 次后端写入时掉电（这次写入可能只落下一部分）；另一半：跑完若干步后直接掉电。
        let at_write = rng.chance(0.5);
        let stop_after = rng.range(20, ops_per_round);
        let mut armed = false;
        let mut synced: Seq = 0;
        let mut heads: Vec<Seq> = vec![0];
        for i in 0..ops_per_round {
            if at_write && !armed && i >= stop_after / 2 {
                faulty.crash_after_writes(faulty.writes() + rng.range(1, 60));
                armed = true;
            }
            let op = gen.next();
            let rr = exec(reference, &op, &ex);
            let _ = core.exec(&op);
            if rr.ret >= 0 && op.changes_namespace() {
                gen.resync(reference);
            }
            heads.push(core.fs.head());
            if faulty.is_crashed() {
                break;
            }
            if rng.chance(0.12) && core.fs.sync().is_ok() && !faulty.is_crashed() {
                synced = core.fs.head();
            }
            if !at_write && i >= stop_after {
                break;
            }
        }
        crash_points += 1;
        let disk = Arc::new(faulty.crash());
        let now = core.now;
        let recovered = match Fs::open(disk as Arc<dyn Backend>, Options { guard_mode: GuardMode::Off, ..Options::default() }, now) {
            Ok(fs) => fs,
            Err(err) => {
                reopen_err += 1;
                if fails.len() < 8 {
                    fails.push(json!({"round": round, "seed": rs, "what": "cannot reopen after power loss", "error": err.to_string()}));
                }
                continue;
            }
        };
        let h = recovered.head();
        let mut rec = Core::new(recovered, core.umask);
        let mut bad = false;
        if h < synced {
            lost_synced += 1;
            bad = true;
            if fails.len() < 8 {
                fails.push(json!({"round": round, "seed": rs, "what": "lost acknowledged data: recovered head is behind the last successful sync", "synced": synced, "recovered": h, "memory_head": core.fs.head()}));
            }
        }
        if h < core.fs.head() {
            recovered_behind += 1;
        }
        if h > core.fs.head() {
            bad = true;
            not_prefix += 1;
            if fails.len() < 8 {
                fails.push(json!({"round": round, "seed": rs, "what": "recovered head is ahead of the pre-crash head", "recovered": h, "memory_head": core.fs.head()}));
            }
        } else {
            // 恢复出的“现在”必须等于掉电前内核在同一个 seq 上的视图
            let want = core.tree(core.base, Some(h), false);
            let got = rec.tree(rec.base, None, false);
            let d = tree::diff_with(&got, &want, "recovered", "pre-crash@seq", 10, &DiffOpts::NO_MTIME);
            if !d.is_empty() || !got.errors.is_empty() {
                bad = true;
                not_prefix += 1;
                if fails.len() < 8 {
                    fails.push(json!({"round": round, "seed": rs, "what": "recovered state is not the pre-crash state at the recovered seq", "recovered": h, "diffs": d, "errors": got.errors}));
                }
            }
            // 历史也必须原样：抽查几个更早的 seq
            for _ in 0..6 {
                if h == 0 {
                    break;
                }
                let s = rng.below(h) + 1;
                let w = core.tree(core.base, Some(s), false);
                let g = rec.tree(rec.base, Some(s), false);
                if g.digest() != w.digest() {
                    bad = true;
                    history_bad += 1;
                    if fails.len() < 8 {
                        fails.push(json!({"round": round, "seed": rs, "what": "history differs after recovery", "seq": s, "diffs": tree::diff_with(&g, &w, "recovered", "pre-crash", 8, &DiffOpts::NO_MTIME)}));
                    }
                    break;
                }
            }
        }
        match rec.fs.fsck(true) {
            Ok(r) if r.errors.is_empty() => {}
            Ok(r) => {
                bad = true;
                fsck_bad += 1;
                if fails.len() < 8 {
                    fails.push(json!({"round": round, "seed": rs, "what": "fsck reports errors after recovery", "errors": r.errors.iter().take(5).collect::<Vec<_>>()}));
                }
            }
            Err(err) => {
                bad = true;
                fsck_bad += 1;
                if fails.len() < 8 {
                    fails.push(json!({"round": round, "seed": rs, "what": "fsck failed", "error": err.to_string()}));
                }
            }
        }
        // 恢复之后必须还能继续正常使用
        let ctx = rec.ctx();
        if rec.fs.create(&ctx, ROOT_INO, b".after-crash-probe", Kind::File, 0o644, 0, None).and_then(|ino| rec.fs.write_file(&ctx, ino, b"still alive")).is_err() {
            bad = true;
            if fails.len() < 8 {
                fails.push(json!({"round": round, "seed": rs, "what": "filesystem unusable after recovery"}));
            }
        }
        if !bad {
            ok += 1;
        }
        let _ = heads;
    }
    let _ = tree::clear_dir(reference);
    let pass = ok == crash_points;
    json!({
        "mode": "crash", "seed": seed, "pass": pass, "rounds": rounds, "crash_points": crash_points, "ok": ok,
        "lost_acknowledged": lost_synced, "not_a_consistent_prefix": not_prefix, "history_changed": history_bad,
        "fsck_errors": fsck_bad, "cannot_reopen": reopen_err,
        "rounds_where_unsynced_tail_was_lost": recovered_behind,
        "failures": fails, "secs": sw.secs(),
    })
}

/// 按操作者撤销（不相交模式）。
fn run_undo(a: &Args, reference: &Path, seed: u64, rounds: u64) -> Value {
    let n_ops = a.u64_or("undo-ops", 300);
    let ex = ExecOpts::default();
    let mut core = Core::new(open_fs(Arc::new(MemBackend::new()), 1_800_000_000_000_000_000), current_umask());
    let (mut ok, mut bad) = (0u64, 0u64);
    let mut fails: Vec<Value> = Vec::new();
    let mut conflicts_total = 0u64;
    let sw = Stopwatch::start();
    for round in 0..rounds {
        let rs = seed.wrapping_mul(7919).wrapping_add(round);
        let mut rng = Rng::new(rs);
        let (r_all, r_b) = (reference.join(format!("u{round}-all")), reference.join(format!("u{round}-only-b")));
        for d in [&r_all, &r_b] {
            std::fs::create_dir_all(d).unwrap_or_else(|err| die(&format!("mkdir: {err}")));
        }
        // 每一轮用内核里的一个新子目录当“工程根”
        let ctx = core.ctx();
        let base = core.fs.create(&ctx, ROOT_INO, format!("u{round}").as_bytes(), Kind::Dir, 0o755, 0, None).unwrap_or_else(|err| die(&format!("mkdir base: {err}")));
        core.base = base;
        let reg = |core: &mut Core, pid: u32, comm: &str| -> ActorId {
            core.fs.register_actor(pid, 0, comm, "/bin/test", comm, None, None, None).unwrap_or_else(|err| die(&format!("register_actor: {err}")))
        };
        let (act_s, act_a, act_b) = (reg(&mut core, 1000 + round as u32 * 10, "setup"), reg(&mut core, 1001 + round as u32 * 10, "actor-a"), reg(&mut core, 1002 + round as u32 * 10, "actor-b"));
        let mut problems = Vec::new();
        // 布置现场
        core.actor = act_s;
        let mut setup: Vec<Op> = ["src", "docs", "data"].iter().map(|d| Op::Mkdir { path: d.to_string(), mode: 0o755 }).collect();
        for (i, d) in ["", "src", "docs", "data"].iter().cycle().take(24).enumerate() {
            let owner = ["A_", "B_", ""][i % 3];
            let name = format!("{owner}{}{i}.txt", if owner.is_empty() { "shared" } else { "file" });
            let path = if d.is_empty() { name } else { format!("{d}/{name}") };
            setup.push(Op::Write { path, how: "trunc".into(), off: 0, len: rng.range(100, 40 << 10), seed: rng.next_u64(), pat: "text".into() });
        }
        for op in &setup {
            let rc = core.exec(op);
            let ra = exec(&r_all, op, &ex);
            exec(&r_b, op, &ex);
            if !same_result(&ra, &rc, op) {
                problems.push(json!({"phase": "setup", "op": op, "core": rc.show(), "reference": ra.show()}));
            }
        }
        let mk = |pfx: &str, s: u64| {
            let mut g = Gen::new(s, GenCfg { max_entries: 60, max_file: 4 << 20, name_prefix: pfx.into(), wild: false, ..GenCfg::default() });
            g.resync(&r_all);
            g
        };
        let (mut ga, mut gb) = (mk("A_", rs ^ 1), mk("B_", rs ^ 2));
        let mut is_a = rng.chance(0.5);
        let mut run_left = rng.range(1, 6);
        for i in 0..n_ops {
            if run_left == 0 {
                is_a = !is_a;
                run_left = rng.range(1, 6);
            }
            run_left -= 1;
            let op = if is_a { ga.next() } else { gb.next() };
            core.actor = if is_a { act_a } else { act_b };
            let rc = core.exec(&op);
            let ra = exec(&r_all, &op, &ex);
            if !is_a {
                exec(&r_b, &op, &ex);
            }
            if !same_result(&ra, &rc, &op) && problems.len() < 5 {
                problems.push(json!({"phase": "interleave", "step": i, "actor": if is_a { "A" } else { "B" }, "op": op, "core": rc.show(), "reference": ra.show()}));
            }
            if ra.ret >= 0 && op.changes_namespace() {
                ga.resync(&r_all);
                gb.resync(&r_all);
            }
        }
        let all = tree::scan(&r_all, &ref_opts());
        let before = core.tree(base, None, false);
        let pre = tree::diff_with(&before, &all, "core", "reference(all)", 10, &DiffOpts::NO_MTIME);
        let seq_before = core.fs.head();
        core.actor = 0;
        let ctx = core.ctx();
        let dry = core.fs.undo(&ctx, act_a, true, None, None, true);
        let dry_unchanged = core.tree(base, None, false).digest() == before.digest();
        let ctx = core.ctx();
        let res = core.fs.undo(&ctx, act_a, true, None, None, false);
        let mut post: Vec<String> = Vec::new();
        let mut redo: Vec<String> = Vec::new();
        let mut nconf = 0usize;
        match &res {
            Ok(r) => {
                nconf = r.conflicts.len();
                conflicts_total += nconf as u64;
                let after = core.tree(base, None, false);
                let want = tree::scan(&r_b, &ref_opts());
                post = tree::diff_with(&after, &want, "after-undo", "expected(only-b)", 12, &DiffOpts::NO_MTIME);
                post.extend(after.errors.iter().map(|x| format!("scan error: {x}")));
                let ctx = core.ctx();
                match core.fs.restore(&ctx, &format!("/u{round}"), seq_before, false) {
                    Ok(_) => {
                        let again = core.tree(base, None, false);
                        redo = tree::diff_with(&again, &all, "after-redo", "reference(all)", 8, &DiffOpts::NO_MTIME);
                    }
                    Err(err) => redo.push(format!("restore to pre-undo seq failed: {err}")),
                }
            }
            Err(err) => post.push(format!("undo failed: {err}")),
        }
        let good = problems.is_empty() && pre.is_empty() && post.is_empty() && redo.is_empty() && dry.is_ok() && dry_unchanged && nconf == 0;
        if good {
            ok += 1;
        } else {
            bad += 1;
            if fails.len() < 5 {
                fails.push(json!({
                    "round": round, "seed": rs, "result_mismatches": problems, "before_undo_diffs": pre,
                    "dry_run_ok": dry.is_ok(), "dry_run_left_tree_unchanged": dry_unchanged,
                    "after_undo_diffs": post, "unexpected_conflicts": res.as_ref().map(|r| r.conflicts.iter().take(6).cloned().collect::<Vec<_>>()).unwrap_or_default(),
                    "redo_diffs": redo,
                }));
            }
        }
        core.base = ROOT_INO;
        for d in [&r_all, &r_b] {
            let _ = tree::clear_dir(d);
            let _ = std::fs::remove_dir(d);
        }
    }
    json!({"mode": "undo", "seed": seed, "pass": bad == 0, "rounds": rounds, "ok": ok, "failed": bad, "conflicts_reported": conflicts_total, "failures": fails, "ops_per_round": n_ops, "secs": sw.secs()})
}

pub fn main(argv: &[String]) {
    let a = Args::parse(argv, &[]);
    let reference = PathBuf::from(a.req("reference"));
    let seed = a.u64_or("seed", 1);
    std::fs::create_dir_all(&reference).unwrap_or_else(|err| die(&format!("mkdir {}: {err}", reference.display())));
    if std::fs::read_dir(&reference).map(|mut r| r.next().is_some()).unwrap_or(true) {
        die(&format!("{} must be an empty directory", reference.display()));
    }
    let mut parts = Vec::new();
    let n_ops = a.u64_or("ops", 5000);
    if n_ops > 0 {
        parts.push(run_diff(&a, &reference, seed, n_ops));
        let _ = tree::clear_dir(&reference);
    }
    let cr = a.u64_or("crash-rounds", 0);
    if cr > 0 {
        parts.push(run_crash(&a, &reference, seed, cr));
    }
    let ur = a.u64_or("undo-rounds", 0);
    if ur > 0 {
        parts.push(run_undo(&a, &reference, seed, ur));
    }
    let pass = parts.iter().all(|p| p["pass"] == json!(true));
    println!("{}", json!({"tool": "rwbench coretest", "core_version": rewind_core::VERSION, "seed": seed, "pass": pass, "parts": parts}));
    if !pass {
        std::process::exit(1);
    }
}

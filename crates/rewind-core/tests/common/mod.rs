//! 集成测试的公共设施：参考模型、随机操作生成器、把文件系统“拍平”成可比较的映射。
//!
//! 思路是**基于模型的测试**：用一个再简单不过的“路径 → 内容”映射当作参考实现，
//! 让同一串随机操作同时作用在它和真实内核上，然后比较两者 —— 包括“现在”，
//! 也包括**历史上的每一个时刻**。
#![allow(dead_code)]

use rewind_core::cdc::ChunkParams;
use rewind_core::fs::{Fs, Options};
use rewind_core::guardian::GuardMode;
use rewind_core::types::*;
use std::collections::BTreeMap;

pub const SEC: i64 = 1_000_000_000;
pub const MS: i64 = 1_000_000;
pub const T0: i64 = 1_800_000_000 * SEC;

#[derive(Clone, PartialEq, Eq)]
pub enum Node {
    Dir,
    File(Vec<u8>),
    Symlink(Vec<u8>),
}

impl std::fmt::Debug for Node {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Node::Dir => write!(f, "Dir"),
            Node::File(d) => write!(f, "File({} bytes, #{:08x})", d.len(), crc(d)),
            Node::Symlink(t) => write!(f, "Symlink({:?})", String::from_utf8_lossy(t)),
        }
    }
}

fn crc(d: &[u8]) -> u32 {
    d.iter().fold(0x811C_9DC5u32, |h, b| (h ^ *b as u32).wrapping_mul(0x0100_0193))
}

/// 参考模型：绝对路径 → 节点（不含根目录）。
pub type Tree = BTreeMap<String, Node>;

pub struct Rng(pub u64);

impl Rng {
    pub fn new(seed: u64) -> Rng {
        Rng(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1)
    }
    pub fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    pub fn below(&mut self, n: u64) -> u64 {
        self.next() % n.max(1)
    }
    pub fn chance(&mut self, percent: u64) -> bool {
        self.below(100) < percent
    }
    pub fn pick<'a, T>(&mut self, items: &'a [T]) -> &'a T {
        &items[self.below(items.len() as u64) as usize]
    }
    /// 随机内容：一半像文本（可压缩、有重复），一半是随机字节。
    pub fn data(&mut self, max: usize) -> Vec<u8> {
        let n = self.below(max as u64 + 1) as usize;
        if self.chance(50) {
            let words: [&[u8]; 8] = [b"rewind ", b"fuse ", b"rust ", b"version ", b"chunk ", b"journal\n", b"inode ", b"time "];
            let mut v = Vec::with_capacity(n + 8);
            while v.len() < n {
                let w = words[self.below(8) as usize];
                v.extend_from_slice(w);
            }
            v.truncate(n);
            v
        } else {
            (0..n).map(|_| self.next() as u8).collect()
        }
    }
}

pub fn small_chunk_opts() -> Options {
    Options {
        chunk: ChunkParams::new(256, 1024, 4096),
        cache_bytes: 8 << 20,
        segment_max: 1 << 20,
        threads: 2,
        guard_mode: GuardMode::Off,
        ..Options::default()
    }
}

/// 把文件系统在 `at` 时刻的样子拍平成参考模型的形式。
pub fn dump(fs: &Fs, at: Option<Seq>) -> Tree {
    fn walk(fs: &Fs, at: Option<Seq>, ino: Ino, path: &str, out: &mut Tree) {
        for item in fs.readdir(ino, at).expect("readdir") {
            let name = String::from_utf8_lossy(&item.name).into_owned();
            let p = format!("{path}/{name}");
            match item.kind {
                Kind::Dir => {
                    out.insert(p.clone(), Node::Dir);
                    walk(fs, at, item.ino, &p, out);
                }
                Kind::Symlink => {
                    out.insert(p, Node::Symlink(fs.readlink(item.ino, at).expect("readlink").to_vec()));
                }
                _ => {
                    out.insert(p, Node::File(fs.read_all(item.ino, at).expect("read")));
                }
            }
        }
    }
    let mut out = Tree::new();
    walk(fs, at, ROOT_INO, "", &mut out);
    out
}

pub fn assert_tree_eq(got: &Tree, want: &Tree, what: &str) {
    if got == want {
        return;
    }
    for (k, v) in want {
        match got.get(k) {
            None => panic!("{what}: missing {k} (want {v:?})"),
            Some(g) if g != v => panic!("{what}: {k} differs: got {g:?}, want {v:?}"),
            _ => {}
        }
    }
    for (k, v) in got {
        if !want.contains_key(k) {
            panic!("{what}: unexpected {k} = {v:?}");
        }
    }
}

pub fn parent_of(path: &str) -> &str {
    match path.rfind('/') {
        Some(0) | None => "/",
        Some(i) => &path[..i],
    }
}
pub fn name_of(path: &str) -> &str {
    &path[path.rfind('/').map(|i| i + 1).unwrap_or(0)..]
}
pub fn is_under(path: &str, dir: &str) -> bool {
    dir == "/" || path == dir || (path.starts_with(dir) && path.as_bytes().get(dir.len()) == Some(&b'/'))
}

/// 同时驱动内核与参考模型的测试夹具。每个方法恰好对应内核的一个事务。
pub struct Harness {
    pub fs: Fs,
    pub model: Tree,
    pub now: i64,
    pub actor: ActorId,
    /// `history[seq]` = 第 seq 号事务提交之后参考模型的样子。
    pub history: Vec<Tree>,
    pub rng: Rng,
    pub record_history: bool,
}

impl Harness {
    pub fn new(fs: Fs, seed: u64) -> Harness {
        let head = fs.head() as usize;
        let model = dump(&fs, None);
        Harness { fs, model: model.clone(), now: T0, actor: 0, history: vec![model; head + 1], rng: Rng::new(seed), record_history: true }
    }

    pub fn ctx(&mut self) -> Ctx {
        self.now += (1 + self.rng.below(900)) as i64 * MS;
        Ctx::new(self.now, self.actor).with_ids(1000, 1000)
    }

    /// 内核每提交一个事务，就给历史补上一张快照。
    pub fn snap(&mut self) {
        if !self.record_history {
            return;
        }
        let head = self.fs.head() as usize;
        while self.history.len() <= head {
            self.history.push(self.model.clone());
        }
    }

    pub fn ino(&self, path: &str) -> Ino {
        self.fs.state().resolve(path, None).unwrap_or_else(|e| panic!("resolve {path}: {e}"))
    }

    pub fn dirs(&self) -> Vec<String> {
        let mut v = vec!["/".to_string()];
        v.extend(self.model.iter().filter(|(_, n)| **n == Node::Dir).map(|(p, _)| p.clone()));
        v
    }
    pub fn files(&self) -> Vec<String> {
        self.model.iter().filter(|(_, n)| matches!(n, Node::File(_))).map(|(p, _)| p.clone()).collect()
    }
    pub fn non_dirs(&self) -> Vec<String> {
        self.model.iter().filter(|(_, n)| **n != Node::Dir).map(|(p, _)| p.clone()).collect()
    }
    pub fn fresh_path(&mut self, under: Option<&str>) -> String {
        let dirs: Vec<String> = self.dirs().into_iter().filter(|d| under.is_none_or(|u| is_under(d, u))).collect();
        let dir = self.rng.pick(&dirs).clone();
        let names = ["a", "b", "c", "d", "e", "f.txt", "g.rs", "h.md", "数据", "x y"];
        let name = *self.rng.pick(&names);
        if dir == "/" {
            format!("/{name}")
        } else {
            format!("{dir}/{name}")
        }
    }

    pub fn mkdir(&mut self, path: &str) -> Result<()> {
        let ctx = self.ctx();
        let parent = self.fs.state().resolve(parent_of(path), None)?;
        self.fs.create(&ctx, parent, name_of(path).as_bytes(), Kind::Dir, 0o755, 0, None)?;
        self.model.insert(path.to_string(), Node::Dir);
        self.snap();
        Ok(())
    }
    pub fn create(&mut self, path: &str) -> Result<()> {
        let ctx = self.ctx();
        let parent = self.fs.state().resolve(parent_of(path), None)?;
        self.fs.create(&ctx, parent, name_of(path).as_bytes(), Kind::File, 0o644, 0, None)?;
        self.model.insert(path.to_string(), Node::File(Vec::new()));
        self.snap();
        Ok(())
    }
    pub fn symlink(&mut self, path: &str, target: &str) -> Result<()> {
        let ctx = self.ctx();
        let parent = self.fs.state().resolve(parent_of(path), None)?;
        self.fs.create(&ctx, parent, name_of(path).as_bytes(), Kind::Symlink, 0o777, 0, Some(target.as_bytes()))?;
        self.model.insert(path.to_string(), Node::Symlink(target.as_bytes().to_vec()));
        self.snap();
        Ok(())
    }
    pub fn write_file(&mut self, path: &str, data: &[u8]) -> Result<()> {
        let ctx = self.ctx();
        let ino = self.fs.state().resolve(path, None)?;
        self.fs.write_file(&ctx, ino, data)?;
        self.model.insert(path.to_string(), Node::File(data.to_vec()));
        self.snap();
        Ok(())
    }
    pub fn write_at(&mut self, path: &str, off: usize, data: &[u8]) -> Result<()> {
        let ctx = self.ctx();
        let ino = self.fs.state().resolve(path, None)?;
        self.fs.write_at(&ctx, ino, off as u64, data)?;
        if let Some(Node::File(f)) = self.model.get_mut(path) {
            if f.len() < off + data.len() {
                f.resize(off + data.len(), 0);
            }
            f[off..off + data.len()].copy_from_slice(data);
        }
        self.snap();
        Ok(())
    }
    pub fn truncate(&mut self, path: &str, size: usize) -> Result<()> {
        let ctx = self.ctx();
        let ino = self.fs.state().resolve(path, None)?;
        self.fs.truncate(&ctx, ino, size as u64)?;
        if let Some(Node::File(f)) = self.model.get_mut(path) {
            f.resize(size, 0);
        }
        self.snap();
        Ok(())
    }
    pub fn unlink(&mut self, path: &str) -> Result<()> {
        let ctx = self.ctx();
        let parent = self.fs.state().resolve(parent_of(path), None)?;
        let is_dir = self.model.get(path) == Some(&Node::Dir);
        self.fs.unlink(&ctx, parent, name_of(path).as_bytes(), is_dir)?;
        self.model.remove(path);
        self.snap();
        Ok(())
    }
    /// 递归删除（像 `rm -rf` 一样逐项删除，每项一个事务）。
    pub fn rm_rf(&mut self, path: &str) -> Result<()> {
        let mut victims: Vec<String> = self.model.keys().filter(|p| is_under(p, path)).cloned().collect();
        victims.sort_by(|a, b| b.len().cmp(&a.len()).then(b.cmp(a)));
        for v in victims {
            self.unlink(&v)?;
        }
        Ok(())
    }
    pub fn rename(&mut self, from: &str, to: &str) -> Result<()> {
        let ctx = self.ctx();
        let fp = self.fs.state().resolve(parent_of(from), None)?;
        let tp = self.fs.state().resolve(parent_of(to), None)?;
        self.fs.rename(&ctx, fp, name_of(from).as_bytes(), tp, name_of(to).as_bytes(), 0)?;
        if from != to {
            // 被覆盖的目标（文件，或空目录）消失；源及其整棵子树换前缀。
            self.model.remove(to);
            let moved: Vec<(String, Node)> = self.model.iter().filter(|(p, _)| is_under(p, from)).map(|(p, n)| (p.clone(), n.clone())).collect();
            for (p, _) in &moved {
                self.model.remove(p);
            }
            for (p, n) in moved {
                self.model.insert(format!("{to}{}", &p[from.len()..]), n);
            }
        }
        self.snap();
        Ok(())
    }

    /// 参考模型认为这次重命名是否合法。
    pub fn rename_ok(&self, from: &str, to: &str) -> bool {
        let Some(src) = self.model.get(from) else { return false };
        if from == to {
            return true;
        }
        if *src == Node::Dir && is_under(to, from) {
            return false;
        }
        let tparent = parent_of(to);
        if tparent != "/" && self.model.get(tparent) != Some(&Node::Dir) {
            return false;
        }
        match self.model.get(to) {
            None => true,
            Some(Node::Dir) => *src == Node::Dir && !self.model.keys().any(|p| p != to && is_under(p, to)),
            Some(_) => *src != Node::Dir,
        }
    }

    /// 随机执行一步合法操作（可限制在某个目录之下）。
    pub fn step(&mut self, under: Option<&str>) {
        self.try_step(under).unwrap()
    }

    /// 同 [`Harness::step`]，但把内核返回的错误交给调用方（掉电测试需要）。
    pub fn try_step(&mut self, under: Option<&str>) -> Result<()> {
        let files: Vec<String> = self.files().into_iter().filter(|p| under.is_none_or(|u| is_under(p, u))).collect();
        let non_dirs: Vec<String> = self.non_dirs().into_iter().filter(|p| under.is_none_or(|u| is_under(p, u))).collect();
        let all: Vec<String> = self.model.keys().filter(|p| under.is_none_or(|u| is_under(p, u) && p.as_str() != u)).cloned().collect();
        let roll = self.rng.below(100);
        match roll {
            0..=9 => {
                let p = self.fresh_path(under);
                if !self.model.contains_key(&p) {
                    self.mkdir(&p)?;
                }
            }
            10..=24 => {
                let p = self.fresh_path(under);
                if !self.model.contains_key(&p) {
                    self.create(&p)?;
                    let data = self.rng.data(12_000);
                    self.write_file(&p, &data)?;
                }
            }
            25..=39 if !files.is_empty() => {
                let p = self.rng.pick(&files).clone();
                let data = self.rng.data(20_000);
                self.write_file(&p, &data)?;
            }
            40..=57 if !files.is_empty() => {
                let p = self.rng.pick(&files).clone();
                let len = match &self.model[&p] {
                    Node::File(f) => f.len(),
                    _ => 0,
                };
                // 覆盖中间一段、追加、或者越过末尾留一个空洞。
                let off = match self.rng.below(3) {
                    0 => self.rng.below(len as u64 + 1) as usize,
                    1 => len,
                    _ => len + self.rng.below(3000) as usize,
                };
                let data = self.rng.data(6000);
                if !data.is_empty() {
                    self.write_at(&p, off, &data)?;
                }
            }
            58..=64 if !files.is_empty() => {
                let p = self.rng.pick(&files).clone();
                let size = self.rng.below(15_000) as usize;
                self.truncate(&p, size)?;
            }
            65..=74 if !non_dirs.is_empty() => {
                let p = self.rng.pick(&non_dirs).clone();
                self.unlink(&p)?;
            }
            75..=79 => {
                // 删一个空目录
                let empties: Vec<String> =
                    all.iter().filter(|p| self.model[*p] == Node::Dir && !self.model.keys().any(|q| q != *p && is_under(q, p))).cloned().collect();
                if !empties.is_empty() {
                    let p = self.rng.pick(&empties).clone();
                    self.unlink(&p)?;
                }
            }
            80..=93 if !all.is_empty() => {
                let from = self.rng.pick(&all).clone();
                let to = if self.rng.chance(35) && !all.is_empty() { self.rng.pick(&all).clone() } else { self.fresh_path(under) };
                if self.rename_ok(&from, &to) {
                    self.rename(&from, &to)?;
                } else {
                    let head = self.fs.head();
                    let ctx = self.ctx();
                    if let (Ok(fp), Ok(tp)) = (self.fs.state().resolve(parent_of(&from), None), self.fs.state().resolve(parent_of(&to), None)) {
                        let r = self.fs.rename(&ctx, fp, name_of(&from).as_bytes(), tp, name_of(&to).as_bytes(), 0);
                        assert!(r.is_err(), "rename {from} -> {to} must be rejected");
                        assert_eq!(self.fs.head(), head, "a rejected operation must not consume a seq");
                    }
                }
            }
            94..=96 => {
                let p = self.fresh_path(under);
                if !self.model.contains_key(&p) {
                    self.symlink(&p, "../some/target")?;
                }
            }
            _ => {
                // 一个注定失败的操作：在已存在的名字上再创建。
                if let Some(p) = all.first().cloned() {
                    let head = self.fs.head();
                    let ctx = self.ctx();
                    let parent = self.ino(parent_of(&p));
                    assert!(self.fs.create(&ctx, parent, name_of(&p).as_bytes(), Kind::File, 0o644, 0, None).is_err());
                    assert_eq!(self.fs.head(), head);
                }
            }
        }
        Ok(())
    }

    pub fn check_now(&self, what: &str) {
        assert_tree_eq(&dump(&self.fs, None), &self.model, what);
    }

    pub fn check_fsck(&self, what: &str) {
        let rep = self.fs.fsck(true).expect("fsck");
        assert!(rep.errors.is_empty(), "{what}: fsck found problems: {:#?}", rep.errors);
    }
}

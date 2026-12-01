//! 目录树的“状态摘要”：把一棵目录树压成一张有序的表（每个对象一行）和一个 BLAKE3 摘要。
//!
//! 差分测试用它来回答“两棵树是不是一模一样”，时间旅行测试用它来回答
//! “`.rewind/at/@<seq>/` 里看到的过去，和当时参考目录的样子是不是一模一样”。
//!
//! 每个对象记录：相对路径、类型、权限位、（普通文件的）大小与内容哈希、符号链接目标、
//! 硬链接分组（同一个 inode 的所有路径中字典序最小的那个），以及可选的 nlink / mtime。
//! 不记录 inode 号、ctime、atime —— 它们在两个不同的文件系统之间本来就不可比。

use crate::util::*;
use serde_json::json;
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::io::Read;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{FileTypeExt, MetadataExt};
use std::path::{Path, PathBuf};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Entry {
    pub kind: char, // f d l p s c b
    pub mode: u32,
    pub nlink: u64,
    pub size: u64,
    pub hash: String,
    pub target: String,
    /// 硬链接分组：与本对象共享 inode 的路径中字典序最小者（nlink == 1 时为空）。
    pub link_group: String,
    pub mtime_ns: i128,
    pub uid: u32,
    pub gid: u32,
}

#[derive(Clone, Debug, Default)]
pub struct ScanOpts {
    /// 根目录下要跳过的名字（如 `.rewind`）。
    pub exclude_root: Vec<String>,
    pub with_mtime: bool,
    pub with_nlink: bool,
    pub with_dir_nlink: bool,
    pub with_owner: bool,
    /// 不读文件内容（只比较结构与大小）。
    pub no_content: bool,
}

#[derive(Debug, Default)]
pub struct Tree {
    pub entries: BTreeMap<String, Entry>,
    pub errors: Vec<String>,
    pub files: u64,
    pub dirs: u64,
    pub symlinks: u64,
    pub bytes: u64,
}

fn hash_file(p: &Path) -> std::io::Result<String> {
    let mut f = fs::File::open(p)?;
    let mut h = blake3::Hasher::new();
    let mut buf = vec![0u8; 1 << 20];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(h.finalize().to_hex()[..32].to_string())
}

/// 把路径里的非 UTF-8 / 控制字符转义成 `\xNN`，保证一行一条记录。
pub fn esc(b: &[u8]) -> String {
    let mut s = String::with_capacity(b.len());
    for &c in b {
        if c == b'\\' {
            s.push_str("\\\\");
        } else if (0x20..0x7f).contains(&c) {
            s.push(c as char);
        } else {
            s.push_str(&format!("\\x{c:02x}"));
        }
    }
    s
}

/// `esc` 的逆变换；结果不是合法 UTF-8 时返回 `None`。
pub fn unesc(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'\\' && i + 1 < b.len() && b[i + 1] == b'\\' {
            out.push(b'\\');
            i += 2;
        } else if b[i] == b'\\' && i + 3 < b.len() && b[i + 1] == b'x' {
            out.push(u8::from_str_radix(std::str::from_utf8(&b[i + 2..i + 4]).ok()?, 16).ok()?);
            i += 4;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// 内容哈希缓存：键 (dev, ino)，值 (size, mtime_ns, ctime_ns, 哈希)。
///
/// 只用于**参考目录**（本地 tmpfs）：差分测试每一步之后都要给参考目录拍一份状态摘要，
/// 没必要把没动过的文件反复重读。由于 Linux 6.8 的 inode 时间戳是时钟滴答粒度（毫秒级），
/// 同一毫秒内的两次写入可能让 (size, mtime, ctime) 都不变，所以调用方还必须在每次写操作
/// 前后把涉及的 inode 主动从缓存里剔除（见 difftest.rs），并定期用不带缓存的扫描交叉校验。
pub type HashCache = HashMap<(u64, u64), (u64, i128, i128, String)>;

pub fn scan(root: &Path, opts: &ScanOpts) -> Tree {
    scan_with(root, opts, None)
}

pub fn scan_with(root: &Path, opts: &ScanOpts, mut cache: Option<&mut HashCache>) -> Tree {
    let mut t = Tree::default();
    let mut inode_paths: HashMap<(u64, u64), Vec<String>> = HashMap::new();
    let mut stack: Vec<(PathBuf, String)> = vec![(root.to_path_buf(), String::new())];
    while let Some((dir, rel)) = stack.pop() {
        let rd = match fs::read_dir(&dir) {
            Ok(r) => r,
            Err(e) if e.raw_os_error() == Some(libc::EACCES) && !rel.is_empty() => {
                // 属主自己也无权列目录（如 0000 / 0300）：记一个标记，两边都读不了就算一致。
                if let Some(ent) = t.entries.get_mut(&rel) {
                    ent.hash = "EACCES".to_string();
                }
                continue;
            }
            Err(e) => {
                t.errors.push(format!("readdir /{rel}: {e}"));
                continue;
            }
        };
        for e in rd {
            let e = match e {
                Ok(e) => e,
                Err(e) => {
                    t.errors.push(format!("readdir /{rel}: {e}"));
                    continue;
                }
            };
            let name = e.file_name();
            if rel.is_empty() && opts.exclude_root.iter().any(|x| x.as_bytes() == name.as_bytes()) {
                continue;
            }
            let crel = if rel.is_empty() { esc(name.as_bytes()) } else { format!("{rel}/{}", esc(name.as_bytes())) };
            let path = e.path();
            let md = match fs::symlink_metadata(&path) {
                Ok(m) => m,
                Err(e) if e.raw_os_error() == Some(libc::EACCES) => {
                    // 父目录可读但不可搜索（有 r 没有 x）：名字看得见、属性拿不到。
                    // 记成一个“不可访问”的条目，两边都这样就算一致。
                    t.entries.insert(
                        crel,
                        Entry { kind: '?', mode: 0, nlink: 0, size: 0, hash: "EACCES".into(), target: String::new(), link_group: String::new(), mtime_ns: 0, uid: 0, gid: 0 },
                    );
                    continue;
                }
                Err(e) => {
                    t.errors.push(format!("lstat /{crel}: {e}"));
                    continue;
                }
            };
            let ft = md.file_type();
            let mut ent = Entry {
                kind: '?',
                mode: md.mode() & 0o7777,
                nlink: 0,
                size: 0,
                hash: String::new(),
                target: String::new(),
                link_group: String::new(),
                mtime_ns: if opts.with_mtime { md.mtime() as i128 * 1_000_000_000 + md.mtime_nsec() as i128 } else { 0 },
                uid: if opts.with_owner { md.uid() } else { 0 },
                gid: if opts.with_owner { md.gid() } else { 0 },
            };
            if ft.is_dir() {
                ent.kind = 'd';
                if opts.with_dir_nlink {
                    ent.nlink = md.nlink();
                }
                t.dirs += 1;
                stack.push((path.clone(), crel.clone()));
            } else if ft.is_file() {
                ent.kind = 'f';
                ent.size = md.len();
                if opts.with_nlink {
                    ent.nlink = md.nlink();
                }
                if md.nlink() > 1 {
                    inode_paths.entry((md.dev(), md.ino())).or_default().push(crel.clone());
                }
                if !opts.no_content {
                    let key = (md.dev(), md.ino());
                    let stamp = (
                        md.len(),
                        md.mtime() as i128 * 1_000_000_000 + md.mtime_nsec() as i128,
                        md.ctime() as i128 * 1_000_000_000 + md.ctime_nsec() as i128,
                    );
                    let cached = cache.as_ref().and_then(|c| c.get(&key)).filter(|v| (v.0, v.1, v.2) == stamp).map(|v| v.3.clone());
                    let res = match cached {
                        Some(h) => Ok(h),
                        None => hash_file(&path),
                    };
                    match res {
                        Ok(h) => {
                            if let Some(c) = cache.as_mut() {
                                c.insert(key, (stamp.0, stamp.1, stamp.2, h.clone()));
                            }
                            ent.hash = h
                        }
                        Err(e) if e.raw_os_error() == Some(libc::EACCES) => ent.hash = "EACCES".to_string(),
                        Err(e) => t.errors.push(format!("read /{crel}: {e}")),
                    }
                }
                t.files += 1;
                t.bytes += md.len();
            } else if ft.is_symlink() {
                ent.kind = 'l';
                // 符号链接的权限位在各文件系统上取值不一（Linux 上恒为 0777，但不值得比较）。
                ent.mode = 0;
                match fs::read_link(&path) {
                    Ok(tg) => ent.target = esc(tg.as_os_str().as_bytes()),
                    Err(e) => t.errors.push(format!("readlink /{crel}: {e}")),
                }
                ent.size = md.len();
                t.symlinks += 1;
            } else if ft.is_fifo() {
                ent.kind = 'p';
            } else if ft.is_socket() {
                ent.kind = 's';
            } else if ft.is_char_device() {
                ent.kind = 'c';
            } else if ft.is_block_device() {
                ent.kind = 'b';
            }
            t.entries.insert(crel, ent);
        }
    }
    for (_, mut paths) in inode_paths {
        if paths.len() < 2 {
            continue; // 另一个名字在扫描范围之外
        }
        paths.sort();
        let first = paths[0].clone();
        for p in paths {
            if let Some(e) = t.entries.get_mut(&p) {
                e.link_group = first.clone();
            }
        }
    }
    t
}

impl Entry {
    pub fn line(&self, path: &str) -> String {
        format!(
            "{}\t{:04o}\t{}\t{}\t{}\t{}\t{}\t{}\t{}:{}\t{}",
            self.kind, self.mode, self.nlink, self.size, self.hash, self.target, self.link_group, self.mtime_ns, self.uid,
            self.gid, path
        )
    }
}

impl Tree {
    pub fn digest(&self) -> String {
        let mut h = blake3::Hasher::new();
        for (p, e) in &self.entries {
            h.update(e.line(p).as_bytes());
            h.update(b"\n");
        }
        h.finalize().to_hex()[..32].to_string()
    }
    pub fn listing(&self) -> String {
        let mut s = String::new();
        for (p, e) in &self.entries {
            s.push_str(&e.line(p));
            s.push('\n');
        }
        s
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mtime {
    /// 不比较 mtime（两个文件系统各自取“现在”，本来就不可比）
    Ignore,
    /// 只比较普通文件与符号链接的 mtime（目录的 mtime 会被后续的目录项增删改变）
    FilesOnly,
    All,
}

#[derive(Clone, Copy, Debug)]
pub struct DiffOpts {
    pub mtime: Mtime,
    pub mode: bool,
    pub nlink: bool,
    pub link_group: bool,
    /// 是否比较内容哈希（“轻量比较”只看结构，内容另行逐个核对）
    pub content: bool,
    /// 比较权限位之前先按位与上这个掩码（0o7777 = 全部比较）
    pub mode_mask: u32,
    /// 只比较 mtime，其它字段一律不看（用于“恢复之后 mtime 是否也回到了过去”这类单项检查）
    pub only_mtime: bool,
}

impl DiffOpts {
    pub const STRICT: DiffOpts = DiffOpts { mtime: Mtime::All, mode: true, nlink: true, link_group: true, content: true, mode_mask: 0o7777, only_mtime: false };
    pub const NO_MTIME: DiffOpts = DiffOpts { mtime: Mtime::Ignore, mode: true, nlink: true, link_group: true, content: true, mode_mask: 0o7777, only_mtime: false };
}

fn same(ea: &Entry, eb: &Entry, o: &DiffOpts) -> bool {
    let mtime_eq = match o.mtime {
        Mtime::Ignore => true,
        Mtime::FilesOnly => ea.kind == 'd' || ea.mtime_ns == eb.mtime_ns,
        Mtime::All => ea.mtime_ns == eb.mtime_ns,
    };
    if o.only_mtime {
        return mtime_eq;
    }
    mtime_eq
        && ea.kind == eb.kind
        && (!o.mode || (ea.mode & o.mode_mask) == (eb.mode & o.mode_mask))
        && (!o.nlink || ea.nlink == eb.nlink)
        && ea.size == eb.size
        && (!o.content || ea.hash == eb.hash)
        && ea.target == eb.target
        && (!o.link_group || ea.link_group == eb.link_group)
        && ea.uid == eb.uid
        && ea.gid == eb.gid
}

/// 比较两棵树，返回人类可读的差异（最多 `limit` 条）。
pub fn diff(a: &Tree, b: &Tree, a_name: &str, b_name: &str, limit: usize) -> Vec<String> {
    diff_with(a, b, a_name, b_name, limit, &DiffOpts::STRICT)
}

pub fn diff_with(a: &Tree, b: &Tree, a_name: &str, b_name: &str, limit: usize, o: &DiffOpts) -> Vec<String> {
    let mut out = Vec::new();
    for (p, ea) in &a.entries {
        match b.entries.get(p) {
            None => out.push(format!("/{p}: only in {a_name} ({})", ea.kind)),
            Some(eb) if !same(ea, eb, o) => {
                let mut what = Vec::new();
                if ea.kind != eb.kind {
                    what.push(format!("kind {} vs {}", ea.kind, eb.kind));
                }
                if (ea.mode & o.mode_mask) != (eb.mode & o.mode_mask) && o.mode && !o.only_mtime {
                    what.push(format!("mode {:04o} vs {:04o}", ea.mode, eb.mode));
                }
                if ea.size != eb.size {
                    what.push(format!("size {} vs {}", ea.size, eb.size));
                }
                if ea.hash != eb.hash && o.content && !o.only_mtime {
                    what.push(format!("content {} vs {}", &ea.hash, &eb.hash));
                }
                if ea.target != eb.target {
                    what.push(format!("target {:?} vs {:?}", ea.target, eb.target));
                }
                if ea.nlink != eb.nlink && o.nlink && !o.only_mtime {
                    what.push(format!("nlink {} vs {}", ea.nlink, eb.nlink));
                }
                if ea.link_group != eb.link_group && o.link_group && !o.only_mtime {
                    what.push(format!("hardlink-group {:?} vs {:?}", ea.link_group, eb.link_group));
                }
                if ea.mtime_ns != eb.mtime_ns && o.mtime != Mtime::Ignore {
                    what.push(format!("mtime {} vs {}", ea.mtime_ns, eb.mtime_ns));
                }
                if ea.uid != eb.uid || ea.gid != eb.gid {
                    what.push(format!("owner {}:{} vs {}:{}", ea.uid, ea.gid, eb.uid, eb.gid));
                }
                out.push(format!("/{p}: {} ({a_name} vs {b_name})", what.join(", ")));
            }
            _ => {}
        }
        if out.len() >= limit {
            return out;
        }
    }
    for (p, eb) in &b.entries {
        if !a.entries.contains_key(p) {
            out.push(format!("/{p}: only in {b_name} ({})", eb.kind));
            if out.len() >= limit {
                break;
            }
        }
    }
    out
}

/// 把 `src` 的内容复制到（已存在的空目录）`dst`：保留硬链接关系、符号链接、权限位与 mtime。
/// 差分测试在一次 `restore` 之后用它把参考目录重建成与被测目录相同的状态。
pub fn copy_tree(src: &Path, dst: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let mut seen: HashMap<(u64, u64), PathBuf> = HashMap::new();
    let mut dir_meta: Vec<(PathBuf, fs::Metadata)> = Vec::new();
    let mut restore_modes: Vec<(PathBuf, u32)> = Vec::new();
    let mut stack = vec![(src.to_path_buf(), dst.to_path_buf())];
    while let Some((s, d)) = stack.pop() {
        // 属主自己都读不了的目录 / 文件（权限位测试会造出来）：临时放开、复制完再改回去。
        let rd = match fs::read_dir(&s) {
            Ok(r) => r,
            Err(e) if e.raw_os_error() == Some(libc::EACCES) => {
                let old = fs::symlink_metadata(&s)?.mode() & 0o7777;
                fs::set_permissions(&s, fs::Permissions::from_mode(0o700))?;
                restore_modes.push((s.clone(), old));
                fs::read_dir(&s)?
            }
            Err(e) => return Err(e),
        };
        for e in rd {
            let e = e?;
            let (sp, dp) = (e.path(), d.join(e.file_name()));
            let md = fs::symlink_metadata(&sp)?;
            let ft = md.file_type();
            if ft.is_dir() {
                fs::create_dir(&dp)?;
                dir_meta.push((dp.clone(), md));
                stack.push((sp, dp));
            } else if ft.is_symlink() {
                std::os::unix::fs::symlink(fs::read_link(&sp)?, &dp)?;
            } else if ft.is_file() {
                if md.nlink() > 1 {
                    if let Some(first) = seen.get(&(md.dev(), md.ino())) {
                        fs::hard_link(first, &dp)?;
                        continue;
                    }
                    seen.insert((md.dev(), md.ino()), dp.clone());
                }
                if let Err(e) = fs::copy(&sp, &dp) {
                    if e.raw_os_error() != Some(libc::EACCES) {
                        return Err(e);
                    }
                    fs::set_permissions(&sp, fs::Permissions::from_mode(0o600))?;
                    let r = fs::copy(&sp, &dp);
                    fs::set_permissions(&sp, fs::Permissions::from_mode(md.mode() & 0o7777))?;
                    r?;
                }
                fs::set_permissions(&dp, fs::Permissions::from_mode(md.mode() & 0o7777))?;
                set_mtime(&dp, &md);
            }
        }
    }
    // 目录的权限与时间放到最后设置（先设的话，后面往里创建文件会改掉 mtime）。
    for (p, md) in dir_meta.iter().rev() {
        fs::set_permissions(p, fs::Permissions::from_mode(md.mode() & 0o7777))?;
        set_mtime(p, md);
    }
    for (p, mode) in restore_modes.iter().rev() {
        fs::set_permissions(p, fs::Permissions::from_mode(*mode))?;
    }
    Ok(())
}

fn set_mtime(p: &Path, md: &fs::Metadata) {
    let ts = [
        libc::timespec { tv_sec: md.atime() as libc::time_t, tv_nsec: md.atime_nsec() as _ },
        libc::timespec { tv_sec: md.mtime() as libc::time_t, tv_nsec: md.mtime_nsec() as _ },
    ];
    let c = cpath(p);
    unsafe { libc::utimensat(libc::AT_FDCWD, c.as_ptr(), ts.as_ptr(), libc::AT_SYMLINK_NOFOLLOW) };
}

/// 删除目录 `dir` 里的全部内容（保留 `dir` 本身）。遇到属主自己都进不去的目录先 chmod。
pub fn clear_dir(dir: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let rd = match fs::read_dir(dir) {
        Ok(r) => r,
        Err(_) => {
            fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
            fs::read_dir(dir)?
        }
    };
    for e in rd {
        let e = e?;
        let p = e.path();
        if e.file_type()?.is_dir() {
            let _ = fs::set_permissions(&p, fs::Permissions::from_mode(0o700));
            clear_dir(&p)?;
            fs::remove_dir(&p)?;
        } else if let Err(err) = fs::remove_file(&p) {
            // 父目录不可写：放开权限再试一次。
            let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
            fs::remove_file(&p).map_err(|_| err)?;
        }
    }
    Ok(())
}

pub fn opts_from_args(a: &Args) -> ScanOpts {
    ScanOpts {
        exclude_root: a.str("exclude").map(|s| s.split(',').map(|x| x.to_string()).collect()).unwrap_or_default(),
        with_mtime: a.flag("mtime"),
        with_nlink: a.flag("nlink"),
        with_dir_nlink: a.flag("dir-nlink"),
        with_owner: a.flag("owner"),
        no_content: a.flag("no-content"),
    }
}

pub const TREE_FLAGS: &[&str] = &["mtime", "nlink", "dir-nlink", "owner", "no-content", "list", "quiet", "ignore-write-bits"];

/// `rwbench tree <dir> [--exclude a,b] [--mtime] [--nlink] [--dir-nlink] [--owner] [--no-content] [--list] [--out FILE]`
/// `rwbench treecmp <dirA> <dirB> [同样的选项]`
pub fn main(argv: &[String], cmp: bool) {
    let a = Args::parse(argv, TREE_FLAGS);
    let opts = opts_from_args(&a);
    if cmp {
        if a.pos.len() != 2 {
            die("usage: rwbench treecmp <dirA> <dirB> [options]");
        }
        let sw = Stopwatch::start();
        let ta = scan(Path::new(&a.pos[0]), &opts);
        let tb = scan(Path::new(&a.pos[1]), &opts);
        // --ignore-write-bits：比较权限位时忽略 w 位（RewindFS 的历史视图把写权限位去掉了）
        let dopts = DiffOpts { mode_mask: if a.flag("ignore-write-bits") { 0o7555 } else { 0o7777 }, ..DiffOpts::STRICT };
        let d = diff_with(&ta, &tb, "A", "B", a.u64_or("limit", 50) as usize, &dopts);
        // 不受 --limit 限制的完整计数：只在 A / 只在 B / 两边都有但不同
        let (mut only_a, mut only_b, mut differ) = (0u64, 0u64, 0u64);
        for (p, ea) in &ta.entries {
            match tb.entries.get(p) {
                None => only_a += 1,
                Some(eb) if !same(ea, eb, &dopts) => differ += 1,
                _ => {}
            }
        }
        for p in tb.entries.keys() {
            if !ta.entries.contains_key(p) {
                only_b += 1;
            }
        }
        let equal = d.is_empty() && ta.errors.is_empty() && tb.errors.is_empty();
        println!(
            "{}",
            json!({
                "tool": "rwbench treecmp", "a": a.pos[0], "b": a.pos[1], "equal": equal,
                "digest_a": ta.digest(), "digest_b": tb.digest(),
                "entries_a": ta.entries.len(), "entries_b": tb.entries.len(),
                "bytes_a": ta.bytes, "bytes_b": tb.bytes,
                "n_only_a": only_a, "n_only_b": only_b, "n_differ": differ,
                "diffs": d, "errors_a": ta.errors, "errors_b": tb.errors, "secs": sw.secs(),
            })
        );
        if !equal {
            std::process::exit(1);
        }
        return;
    }
    if a.pos.len() != 1 {
        die("usage: rwbench tree <dir> [options]");
    }
    let sw = Stopwatch::start();
    let t = scan(Path::new(&a.pos[0]), &opts);
    if let Some(out) = a.str("out") {
        fs::write(out, t.listing()).unwrap_or_else(|e| die(&format!("write {out}: {e}")));
    }
    if a.flag("list") {
        print!("{}", t.listing());
    }
    println!(
        "{}",
        json!({
            "tool": "rwbench tree", "dir": a.pos[0], "digest": t.digest(), "entries": t.entries.len(),
            "files": t.files, "dirs": t.dirs, "symlinks": t.symlinks, "bytes": t.bytes,
            "errors": t.errors, "secs": sw.secs(),
        })
    );
    if !t.errors.is_empty() {
        std::process::exit(1);
    }
}

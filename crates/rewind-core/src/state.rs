//! 元数据状态机：inode、版本链、带生存区间的目录项、操作日志。
//!
//! # MVCC：为什么“快照”是 O(1) 的
//!
//! 传统文件系统里，目录项直接指向 inode，inode 直接描述“现在”的数据。
//! RewindFS 把两者都改成**带时间区间的多版本结构**：
//!
//! - 每个 inode 是一条**版本链** `versions`（按 seq 递增）。版本 `v` 在区间
//!   `[v.seq, 下一版本.seq)` 内有效；修改从不覆盖旧版本，只在链尾追加。
//! - 每个目录项带**生存区间** `[born, died)`：创建时记下 `born`，删除时不抹掉，
//!   只是填上 `died` 并移入 `dead` 表。
//!
//! 于是“时刻 S 的文件系统”不需要任何拷贝：按同一套查找逻辑，只是把“取最新版本 / 取
//! 存活目录项”换成“取 seq ≤ S 的最后一个版本 / 取 born ≤ S < died 的目录项”。
//! 这和数据库的多版本并发控制（MVCC）是同一个思想，seq 就是事务时间戳。
//!
//! # 事务与重放
//!
//! 所有修改都表达为一个 [`Txn`]：若干条底层原语 [`Prim`] 加一份摘要。
//! [`State::apply_prim`] 是**唯一**修改状态的入口 —— 正常运行时调用它，
//! 崩溃恢复重放日志时调用的也是它，所以“重放后的状态”必然等于“当时的状态”。

use crate::types::*;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;

/// 文件名（字节串；Linux 文件名不要求是 UTF-8）。目录表与反向链接共享同一份。
pub type Name = Arc<[u8]>;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Attr {
    /// 权限位（含 setuid / setgid / sticky，共 12 位）。
    pub mode: u32,
    pub uid: u32,
    pub gid: u32,
    pub rdev: u32,
    pub atime: TimeNs,
    pub mtime: TimeNs,
    pub ctime: TimeNs,
}

/// 对一个数据块的引用：内容哈希 + 原始长度。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChunkRef {
    pub hash: Hash,
    pub len: u32,
}

/// 一个逻辑区（默认 4 MiB）的块列表。块首尾相接覆盖区的一个前缀，
/// 前缀之后直到文件末尾的部分是空洞（读出为 0）。
#[derive(Debug)]
pub struct Region {
    pub chunks: Box<[ChunkRef]>,
    /// 前缀和：`ends[i]` 是第 i 块在区内的结束偏移，用于二分定位。
    pub ends: Box<[u32]>,
}

impl Region {
    pub fn new(chunks: Vec<ChunkRef>) -> Arc<Region> {
        let mut ends = Vec::with_capacity(chunks.len());
        let mut acc = 0u32;
        for c in &chunks {
            acc += c.len;
            ends.push(acc);
        }
        Arc::new(Region { chunks: chunks.into_boxed_slice(), ends: ends.into_boxed_slice() })
    }
    /// 被块覆盖的长度。
    pub fn covered(&self) -> u32 {
        self.ends.last().copied().unwrap_or(0)
    }
    /// 包含区内偏移 `off` 的块下标（`off < covered()`）。
    pub fn chunk_at(&self, off: u32) -> usize {
        self.ends.partition_point(|&e| e <= off)
    }
    pub fn start_of(&self, idx: usize) -> u32 {
        if idx == 0 {
            0
        } else {
            self.ends[idx - 1]
        }
    }
}

/// 一个文件版本的内容：每个逻辑区一个 `Arc`。相邻版本之间未修改的区共享同一个 `Arc`。
#[derive(Debug, Default)]
pub struct FileMap {
    pub regions: Vec<Option<Arc<Region>>>,
}

impl FileMap {
    pub fn chunk_count(&self) -> usize {
        self.regions.iter().flatten().map(|r| r.chunks.len()).sum()
    }
}

#[derive(Clone, Debug)]
pub enum Content {
    None,
    Symlink(Arc<[u8]>),
    File(Arc<FileMap>),
}

impl Content {
    pub fn file_map(&self) -> Option<&Arc<FileMap>> {
        match self {
            Content::File(m) => Some(m),
            _ => None,
        }
    }
    /// 两份内容是否是“同一个对象”（指针相等）。用于提交时的乐观并发检查。
    pub fn same(&self, other: &Content) -> bool {
        match (self, other) {
            (Content::None, Content::None) => true,
            (Content::Symlink(a), Content::Symlink(b)) => Arc::ptr_eq(a, b),
            (Content::File(a), Content::File(b)) => Arc::ptr_eq(a, b),
            _ => false,
        }
    }
}

/// inode 在某个 seq 之后的完整状态。
#[derive(Clone, Debug)]
pub struct Version {
    pub seq: Seq,
    pub time: TimeNs,
    pub actor: ActorId,
    /// 产生这个版本的操作类型。
    pub op: OpKind,
    /// 硬链接数；0 表示此刻已被删除（内容仍然保留在版本里）。
    pub nlink: u32,
    pub attr: Attr,
    pub size: u64,
    /// 本次写入内容的熵（`entropy_to_u8` 编码；`U8_NA` = 不适用）。
    pub entropy: u8,
    /// 文件头部的类型（`entropy::Magic`）。
    pub magic: u8,
    pub content: Content,
}

impl Version {
    pub fn exists(&self) -> bool {
        self.nlink > 0
    }
    /// 是否与前一个版本在“数据层面”不同（内容、大小、权限、属主、mtime）。
    /// 只是链接数或 ctime 变化不算。
    pub fn data_differs(&self, prev: &Version) -> bool {
        self.size != prev.size
            || !self.content.same(&prev.content)
            || self.attr.mode != prev.attr.mode
            || self.attr.uid != prev.attr.uid
            || self.attr.gid != prev.attr.gid
    }
}

#[derive(Clone, Copy, Debug)]
pub struct LiveEntry {
    pub ino: Ino,
    pub born: Seq,
}

#[derive(Clone, Copy, Debug)]
pub struct DeadEntry {
    pub ino: Ino,
    pub born: Seq,
    pub died: Seq,
}

#[derive(Debug, Default)]
pub struct DirData {
    /// 当前存活的目录项。
    pub live: BTreeMap<Name, LiveEntry>,
    /// 已经消亡的目录项（按 born 递增）。只有“回到过去”时才会查它，
    /// 所以正常路径上的 lookup / readdir 不受历史长短的影响。
    pub dead: BTreeMap<Name, Vec<DeadEntry>>,
    /// 存活的子目录个数（用于计算目录的 nlink = 2 + subdirs）。
    pub subdirs: u32,
}

/// 反向链接：这个 inode 曾经以什么名字挂在哪个目录下。用于由 inode 反推路径。
#[derive(Clone, Debug)]
pub struct LinkRec {
    pub parent: Ino,
    pub name: Name,
    pub born: Seq,
    pub died: Seq,
}

#[derive(Debug)]
pub struct Inode {
    pub ino: Ino,
    pub kind: Kind,
    pub versions: Vec<Version>,
    pub links: Vec<LinkRec>,
    pub dir: Option<Box<DirData>>,
}

impl Inode {
    pub fn latest(&self) -> &Version {
        self.versions.last().expect("inode has no versions")
    }
    /// `at` 时刻有效的版本；该时刻 inode 还不存在则返回 `None`。
    pub fn version_at(&self, at: Option<Seq>) -> Option<&Version> {
        match at {
            None => self.versions.last(),
            Some(s) => {
                let i = self.versions.partition_point(|v| v.seq <= s);
                if i == 0 {
                    None
                } else {
                    Some(&self.versions[i - 1])
                }
            }
        }
    }
    pub fn dir(&self) -> Result<&DirData> {
        self.dir.as_deref().ok_or(FsError::new(Errno::ENOTDIR))
    }
}

/// 操作日志中的一条记录（一个事务的摘要），也是审计与 Guardian 的数据来源。
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct OpRec {
    pub seq: Seq,
    pub time: TimeNs,
    pub actor: ActorId,
    pub kind: OpKind,
    pub ino: Ino,
    pub path: Box<str>,
    pub path2: Option<Box<str>>,
    pub size_before: u64,
    pub size_after: u64,
    pub bytes: u64,
    pub new_bytes: u64,
    pub entropy: u8,
    pub shared: u8,
    pub flags: u8,
}

/// 事务摘要（由各操作在执行时填写）。
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Summary {
    pub ino: Ino,
    pub path: String,
    pub path2: Option<String>,
    pub size_before: u64,
    pub size_after: u64,
    pub bytes: u64,
    pub new_bytes: u64,
    pub entropy: u8,
    pub shared: u8,
    pub flags: u8,
}

impl Summary {
    pub fn new(ino: Ino, path: String) -> Summary {
        Summary { ino, path, entropy: U8_NA, shared: U8_NA, ..Default::default() }
    }
}

/// 底层原语。一个事务由若干条原语组成；原语只描述“结果”，不含任何需要重新判定的逻辑。
#[derive(Clone, Debug, Serialize, Deserialize)]
pub enum Prim {
    /// 新建 inode（初始 nlink = 0，随后由 `Link` 挂到目录里）。
    NewInode {
        ino: Ino,
        kind: Kind,
        attr: Attr,
        target: Option<Vec<u8>>,
    },
    /// 在目录 `parent` 中把 `name` 绑定到 `ino`。
    Link {
        parent: Ino,
        name: Vec<u8>,
        ino: Ino,
    },
    /// 解除目录 `parent` 中 `name` 的绑定。
    Unlink {
        parent: Ino,
        name: Vec<u8>,
    },
    SetAttr {
        ino: Ino,
        mode: Option<u32>,
        uid: Option<u32>,
        gid: Option<u32>,
        atime: Option<TimeNs>,
        mtime: Option<TimeNs>,
    },
    /// 替换文件内容：新长度 + 被替换的逻辑区（空列表 = 空洞）。未列出的区沿用旧版本。
    SetContent {
        ino: Ino,
        size: u64,
        regions: Vec<(u32, Vec<ChunkRef>)>,
        entropy: u8,
        magic: u8,
        mtime: Option<TimeNs>,
    },
    /// 把 `ino` 的内容（以及可选的属性）设为 `(from_ino, from_seq)` 那个版本的 —— 恢复 / 撤销用。
    /// 只复制引用，不复制数据。
    CopyVersion {
        ino: Ino,
        from_ino: Ino,
        from_seq: Seq,
        meta: bool,
    },
    Tag {
        name: String,
    },
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
pub struct TxnHead {
    pub seq: Seq,
    pub time: TimeNs,
    pub actor: ActorId,
    pub kind: OpKind,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Txn {
    pub head: TxnHead,
    pub prims: Vec<Prim>,
    pub sum: Summary,
}

/// 操作者（进程）的身份信息。
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ActorInfo {
    pub id: ActorId,
    pub pid: u32,
    pub start_ms: i64,
    pub comm: String,
    pub exe: String,
    pub cmdline: String,
    pub parent: Option<ActorId>,
    /// 所属“作业”的根（Guardian 以作业为单位累计评分）。
    pub root: ActorId,
    pub label: Option<String>,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct ActorStat {
    pub ops: u64,
    pub bytes_written: u64,
}

/// 需要通知内核失效的缓存项（恢复 / 撤销绕过了内核，必须显式告诉它）。
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Inval {
    Inode(Ino),
    Entry(Ino, Vec<u8>),
}

#[derive(Debug)]
pub struct State {
    pub inodes: HashMap<Ino, Inode>,
    pub next_ino: Ino,
    /// 最后一个已提交事务的序号。
    pub head: Seq,
    pub last_time: TimeNs,
    /// 操作日志；`ops[i].seq == ops_base + 1 + i`。
    pub ops: Vec<OpRec>,
    pub ops_base: Seq,
    /// 早于该序号的历史已被 GC 回收。
    pub horizon: Seq,
    pub actors: Vec<ActorInfo>,
    pub actor_stats: Vec<ActorStat>,
    pub tags: BTreeMap<String, (Seq, TimeNs)>,
    /// 所有文件版本的逻辑大小之和（“如果每个版本都整份保存”要占的空间）。
    pub history_bytes: u64,
    pub versions_total: u64,
}

fn corrupt(msg: impl Into<String>) -> FsError {
    FsError::with(Errno::EIO, format!("inconsistent metadata: {}", msg.into()))
}

impl State {
    /// 空文件系统：只有根目录，seq = 0。
    pub fn new(now: TimeNs, uid: u32, gid: u32) -> State {
        let mut st = State {
            inodes: HashMap::new(),
            next_ino: ROOT_INO + 1,
            head: 0,
            last_time: now,
            ops: Vec::new(),
            ops_base: 0,
            horizon: 0,
            actors: vec![ActorInfo {
                id: 0,
                pid: 0,
                start_ms: 0,
                comm: "system".into(),
                exe: String::new(),
                cmdline: String::new(),
                parent: None,
                root: 0,
                label: None,
            }],
            actor_stats: vec![ActorStat::default()],
            tags: BTreeMap::new(),
            history_bytes: 0,
            versions_total: 1,
        };
        let attr = Attr { mode: 0o755, uid, gid, rdev: 0, atime: now, mtime: now, ctime: now };
        st.inodes.insert(
            ROOT_INO,
            Inode {
                ino: ROOT_INO,
                kind: Kind::Dir,
                versions: vec![Version {
                    seq: 0,
                    time: now,
                    actor: 0,
                    op: OpKind::Mkdir,
                    nlink: 2,
                    attr,
                    size: 0,
                    entropy: U8_NA,
                    magic: 0,
                    content: Content::None,
                }],
                links: Vec::new(),
                dir: Some(Box::default()),
            },
        );
        st
    }

    // ───────────── 查询 ─────────────

    pub fn inode(&self, ino: Ino) -> Result<&Inode> {
        self.inodes.get(&ino).ok_or(FsError::new(Errno::ENOENT))
    }

    /// `at` 时刻 `ino` 的状态。`None` 表示现在。
    pub fn version_at(&self, ino: Ino, at: Option<Seq>) -> Result<&Version> {
        self.inode(ino)?.version_at(at).ok_or(FsError::new(Errno::ENOENT))
    }

    /// 在目录 `dir` 中查找 `name`（`at` 时刻）。
    pub fn lookup(&self, dir: Ino, name: &[u8], at: Option<Seq>) -> Result<Ino> {
        let d = self.inode(dir)?.dir()?;
        if let Some(e) = d.live.get(name) {
            if at.is_none_or(|s| e.born <= s) {
                return Ok(e.ino);
            }
        }
        if let Some(s) = at {
            if let Some(list) = d.dead.get(name) {
                // 生存区间互不重叠且按 born 递增：找最后一个 born ≤ s 的。
                let i = list.partition_point(|e| e.born <= s);
                if i > 0 && s < list[i - 1].died {
                    return Ok(list[i - 1].ino);
                }
            }
        }
        err(Errno::ENOENT)
    }

    /// 列出目录内容（`at` 时刻），按名字排序。
    pub fn list(&self, dir: Ino, at: Option<Seq>) -> Result<Vec<(Name, Ino)>> {
        let d = self.inode(dir)?.dir()?;
        match at {
            None => Ok(d.live.iter().map(|(n, e)| (n.clone(), e.ino)).collect()),
            Some(s) => {
                let mut out: Vec<(Name, Ino)> = d.live.iter().filter(|(_, e)| e.born <= s).map(|(n, e)| (n.clone(), e.ino)).collect();
                for (n, list) in &d.dead {
                    let i = list.partition_point(|e| e.born <= s);
                    if i > 0 && s < list[i - 1].died {
                        out.push((n.clone(), list[i - 1].ino));
                    }
                }
                out.sort_by(|a, b| a.0.cmp(&b.0));
                Ok(out)
            }
        }
    }

    /// 由 inode 反推绝对路径（`at` 时刻）。孤儿（已无链接）返回最后一次存在时的路径加标注。
    pub fn path_of(&self, ino: Ino, at: Option<Seq>) -> String {
        let mut parts: Vec<String> = Vec::new();
        let mut cur = ino;
        let mut at = at;
        let mut orphan = false;
        for _ in 0..4096 {
            if cur == ROOT_INO {
                break;
            }
            let Some(inode) = self.inodes.get(&cur) else { break };
            let link = match at {
                None => inode.links.iter().rev().find(|l| l.died == SEQ_LIVE),
                Some(s) => inode.links.iter().rev().find(|l| l.born <= s && s < l.died),
            };
            let link = match link {
                Some(l) => l,
                None => {
                    // 此刻没有名字：退回到它最后一次有名字的时刻。
                    let Some(l) = inode.links.iter().max_by_key(|l| l.died) else { break };
                    if l.died != SEQ_LIVE {
                        orphan = true;
                        at = Some(l.died.saturating_sub(1));
                    }
                    l
                }
            };
            parts.push(String::from_utf8_lossy(&link.name).into_owned());
            cur = link.parent;
        }
        let mut s = String::new();
        for p in parts.iter().rev() {
            s.push('/');
            s.push_str(p);
        }
        if s.is_empty() {
            s.push('/');
        }
        if orphan {
            s.push_str(" (deleted)");
        }
        s
    }

    /// 解析绝对路径（不跟随符号链接）。
    pub fn resolve(&self, path: &str, at: Option<Seq>) -> Result<Ino> {
        let mut cur = ROOT_INO;
        for comp in path.split('/') {
            if comp.is_empty() || comp == "." {
                continue;
            }
            cur = self.lookup(cur, comp.as_bytes(), at)?;
        }
        Ok(cur)
    }

    /// 解析“父目录 + 最后一个分量”。
    pub fn resolve_parent<'a>(&self, path: &'a str, at: Option<Seq>) -> Result<(Ino, &'a str)> {
        let trimmed = path.trim_end_matches('/');
        let (dir, name) = match trimmed.rfind('/') {
            Some(i) => (&trimmed[..i], &trimmed[i + 1..]),
            None => ("", trimmed),
        };
        if name.is_empty() || name == "." || name == ".." {
            return err(Errno::EINVAL);
        }
        Ok((self.resolve(dir, at)?, name))
    }

    pub fn op(&self, seq: Seq) -> Option<&OpRec> {
        if seq <= self.ops_base {
            return None;
        }
        self.ops.get((seq - self.ops_base - 1) as usize)
    }

    pub fn actor_of_seq(&self, seq: Seq) -> Option<ActorId> {
        self.op(seq).map(|o| o.actor)
    }

    pub fn actor(&self, id: ActorId) -> Option<&ActorInfo> {
        self.actors.get(id as usize)
    }

    /// 作业根：Guardian 评分与冻结的单位。
    pub fn root_of(&self, id: ActorId) -> ActorId {
        self.actor(id).map(|a| a.root).unwrap_or(id)
    }

    /// Guardian 的累计范围，由小到大：操作者所在的作业，然后是一层层把它包在里面的作业
    /// （作业根的父进程所在的作业……直到进程树的顶）。
    ///
    /// 例：在交互式 shell 里运行的脚本又用 `setsid` 另起了一个命令 → `[那个命令, 脚本, shell]`。
    pub fn scopes(&self, id: ActorId) -> Vec<ActorId> {
        let mut out = Vec::with_capacity(4);
        let mut cur = id;
        for _ in 0..8 {
            let root = self.root_of(cur);
            if out.contains(&root) {
                break;
            }
            out.push(root);
            match self.actor(root).and_then(|a| a.parent) {
                Some(p) => cur = p,
                None => break,
            }
        }
        out
    }

    /// `id` 是否是 `ancestor` 本身或其后代。
    pub fn is_descendant(&self, id: ActorId, ancestor: ActorId) -> bool {
        let mut cur = Some(id);
        for _ in 0..256 {
            match cur {
                Some(c) if c == ancestor => return true,
                Some(c) => cur = self.actor(c).and_then(|a| a.parent),
                None => return false,
            }
        }
        false
    }

    /// 墙上时间 → seq：`time` 时刻（含）之前最后一个操作的序号。
    pub fn seq_at_time(&self, time: TimeNs) -> Seq {
        let i = self.ops.partition_point(|o| o.time <= time);
        self.ops_base + i as Seq
    }

    pub fn time_of_seq(&self, seq: Seq) -> TimeNs {
        match self.op(seq) {
            Some(o) => o.time,
            None if seq >= self.head => self.last_time,
            None => self.ops.first().map(|o| o.time).unwrap_or(self.last_time),
        }
    }

    // ───────────── 修改（唯一入口） ─────────────

    /// 取得 `ino` 在本事务中的版本：同一事务内对同一 inode 的多次修改合并为一个版本。
    fn touch(&mut self, ino: Ino, h: &TxnHead) -> Result<&mut Version> {
        let inode = self.inodes.get_mut(&ino).ok_or_else(|| corrupt(format!("inode {ino} missing")))?;
        let last = inode.versions.last().expect("versions never empty");
        if last.seq != h.seq {
            let mut v = last.clone();
            v.seq = h.seq;
            v.time = h.time;
            v.actor = h.actor;
            v.op = h.kind;
            inode.versions.push(v);
            self.versions_total += 1;
        }
        Ok(inode.versions.last_mut().unwrap())
    }

    pub fn apply_prim(&mut self, h: &TxnHead, prim: &Prim, inval: &mut Vec<Inval>) -> Result<()> {
        match prim {
            Prim::NewInode { ino, kind, attr, target } => {
                if self.inodes.contains_key(ino) {
                    return Err(corrupt(format!("inode {ino} already exists")));
                }
                let content = match (kind, target) {
                    (Kind::Symlink, Some(t)) => Content::Symlink(t.clone().into()),
                    (Kind::File, _) => Content::File(Arc::new(FileMap::default())),
                    _ => Content::None,
                };
                let size = target.as_ref().map(|t| t.len() as u64).unwrap_or(0);
                self.inodes.insert(
                    *ino,
                    Inode {
                        ino: *ino,
                        kind: *kind,
                        versions: vec![Version {
                            seq: h.seq,
                            time: h.time,
                            actor: h.actor,
                            op: h.kind,
                            nlink: 0,
                            attr: *attr,
                            size,
                            entropy: U8_NA,
                            magic: if *kind == Kind::File { crate::entropy::Magic::Empty as u8 } else { 0 },
                            content,
                        }],
                        links: Vec::new(),
                        dir: (*kind == Kind::Dir).then(Box::default),
                    },
                );
                self.versions_total += 1;
                self.next_ino = self.next_ino.max(*ino + 1);
            }
            Prim::Link { parent, name, ino } => {
                let child_is_dir = self.inodes.get(ino).ok_or_else(|| corrupt(format!("link target {ino} missing")))?.kind == Kind::Dir;
                let name: Name = name.as_slice().into();
                {
                    let p = self.inodes.get_mut(parent).ok_or_else(|| corrupt(format!("parent {parent} missing")))?;
                    let d = p.dir.as_deref_mut().ok_or_else(|| corrupt("link into non-directory"))?;
                    if d.live.insert(name.clone(), LiveEntry { ino: *ino, born: h.seq }).is_some() {
                        return Err(corrupt("link over an existing name"));
                    }
                    if child_is_dir {
                        d.subdirs += 1;
                    }
                }
                let psub = self.inodes[parent].dir.as_ref().unwrap().subdirs;
                let pv = self.touch(*parent, h)?;
                pv.attr.mtime = h.time;
                pv.attr.ctime = h.time;
                if pv.nlink > 0 {
                    pv.nlink = 2 + psub;
                }
                let csub = self.inodes[ino].dir.as_ref().map(|d| d.subdirs).unwrap_or(0);
                self.inodes.get_mut(ino).unwrap().links.push(LinkRec { parent: *parent, name: name.clone(), born: h.seq, died: SEQ_LIVE });
                let cv = self.touch(*ino, h)?;
                cv.attr.ctime = h.time;
                cv.nlink = if child_is_dir { 2 + csub } else { cv.nlink + 1 };
                inval.push(Inval::Entry(*parent, name.to_vec()));
                inval.push(Inval::Inode(*parent));
            }
            Prim::Unlink { parent, name } => {
                let (entry, name_arc) = {
                    let p = self.inodes.get_mut(parent).ok_or_else(|| corrupt(format!("parent {parent} missing")))?;
                    let d = p.dir.as_deref_mut().ok_or_else(|| corrupt("unlink in non-directory"))?;
                    let (k, e) = d.live.remove_entry(name.as_slice()).ok_or_else(|| corrupt("unlink of a missing name"))?;
                    // 同一事务内创建又删除的绑定从未对外可见，不必留下历史。
                    if e.born != h.seq {
                        d.dead.entry(k.clone()).or_default().push(DeadEntry { ino: e.ino, born: e.born, died: h.seq });
                    }
                    (e, k)
                };
                let child_is_dir = self.inodes.get(&entry.ino).ok_or_else(|| corrupt("dangling entry"))?.kind == Kind::Dir;
                if child_is_dir {
                    let d = self.inodes.get_mut(parent).unwrap().dir.as_deref_mut().unwrap();
                    d.subdirs = d.subdirs.saturating_sub(1);
                }
                let psub = self.inodes[parent].dir.as_ref().unwrap().subdirs;
                let pv = self.touch(*parent, h)?;
                pv.attr.mtime = h.time;
                pv.attr.ctime = h.time;
                if pv.nlink > 0 {
                    pv.nlink = 2 + psub;
                }
                {
                    let c = self.inodes.get_mut(&entry.ino).unwrap();
                    if let Some(pos) = c.links.iter().rposition(|l| l.died == SEQ_LIVE && l.parent == *parent && l.name == name_arc) {
                        if c.links[pos].born == h.seq {
                            c.links.remove(pos);
                        } else {
                            c.links[pos].died = h.seq;
                        }
                    }
                }
                let cv = self.touch(entry.ino, h)?;
                cv.attr.ctime = h.time;
                cv.nlink = if child_is_dir { 0 } else { cv.nlink.saturating_sub(1) };
                inval.push(Inval::Entry(*parent, name.clone()));
                inval.push(Inval::Inode(*parent));
                inval.push(Inval::Inode(entry.ino));
            }
            Prim::SetAttr { ino, mode, uid, gid, atime, mtime } => {
                let v = self.touch(*ino, h)?;
                if let Some(m) = mode {
                    v.attr.mode = *m & 0o7777;
                }
                if let Some(u) = uid {
                    v.attr.uid = *u;
                }
                if let Some(g) = gid {
                    v.attr.gid = *g;
                }
                if let Some(t) = atime {
                    v.attr.atime = *t;
                }
                if let Some(t) = mtime {
                    v.attr.mtime = *t;
                }
                v.attr.ctime = h.time;
                inval.push(Inval::Inode(*ino));
            }
            Prim::SetContent { ino, size, regions, entropy, magic, mtime } => {
                let region_size = crate::REGION_SIZE as u64;
                let n_regions = size.div_ceil(region_size) as usize;
                let old = match &self.inode(*ino)?.latest().content {
                    Content::File(m) => m.clone(),
                    _ => return Err(corrupt("SetContent on a non-file")),
                };
                let mut map: Vec<Option<Arc<Region>>> = old.regions.iter().take(n_regions).cloned().collect();
                map.resize(n_regions, None);
                for (idx, chunks) in regions {
                    let idx = *idx as usize;
                    if idx >= n_regions {
                        continue;
                    }
                    map[idx] = if chunks.is_empty() { None } else { Some(Region::new(chunks.clone())) };
                }
                self.history_bytes += *size;
                let v = self.touch(*ino, h)?;
                v.size = *size;
                v.content = Content::File(Arc::new(FileMap { regions: map }));
                v.entropy = *entropy;
                v.magic = *magic;
                v.attr.mtime = mtime.unwrap_or(h.time);
                v.attr.ctime = h.time;
                inval.push(Inval::Inode(*ino));
            }
            Prim::CopyVersion { ino, from_ino, from_seq, meta } => {
                let src = self.version_at(*from_ino, Some(*from_seq)).map_err(|_| corrupt("CopyVersion source missing"))?.clone();
                let unchanged = self.inode(*ino).map(|i| i.latest().content.same(&src.content)).unwrap_or(false);
                if src.content.file_map().is_some() && !unchanged {
                    self.history_bytes += src.size;
                }
                let v = self.touch(*ino, h)?;
                v.size = src.size;
                v.content = src.content;
                v.entropy = src.entropy;
                v.magic = src.magic;
                if *meta {
                    v.attr.mode = src.attr.mode;
                    v.attr.uid = src.attr.uid;
                    v.attr.gid = src.attr.gid;
                    v.attr.atime = src.attr.atime;
                }
                v.attr.mtime = src.attr.mtime;
                v.attr.ctime = h.time;
                inval.push(Inval::Inode(*ino));
            }
            Prim::Tag { name } => {
                self.tags.insert(name.clone(), (h.seq, h.time));
            }
        }
        Ok(())
    }

    /// 事务收尾：追加操作日志、推进 head。
    pub fn finish_txn(&mut self, h: &TxnHead, sum: &Summary) {
        debug_assert_eq!(h.seq, self.head + 1);
        self.ops.push(OpRec {
            seq: h.seq,
            time: h.time,
            actor: h.actor,
            kind: h.kind,
            ino: sum.ino,
            path: sum.path.as_str().into(),
            path2: sum.path2.as_deref().map(Into::into),
            size_before: sum.size_before,
            size_after: sum.size_after,
            bytes: sum.bytes,
            new_bytes: sum.new_bytes,
            entropy: sum.entropy,
            shared: sum.shared,
            flags: sum.flags,
        });
        // “各版本逻辑大小之和”的口径：写大文件时缓冲超限会产生中间提交；紧接其后、属于同一次“保存”的
        // 提交带有 FLAG_CONT 标志 —— 它取代了前一个中间版本，所以把前一个版本的大小从合计里拿掉。
        if sum.flags & FLAG_CONT != 0 && matches!(h.kind, OpKind::Write | OpKind::Truncate) {
            self.history_bytes = self.history_bytes.saturating_sub(sum.size_before);
        }
        self.head = h.seq;
        self.last_time = h.time;
        if let Some(s) = self.actor_stats.get_mut(h.actor as usize) {
            s.ops += 1;
            s.bytes_written += sum.bytes;
        }
    }

    /// 重放一个完整事务（崩溃恢复）。
    pub fn apply_txn(&mut self, txn: &Txn) -> Result<()> {
        if txn.head.seq != self.head + 1 {
            return Err(corrupt(format!("journal gap: expected seq {}, got {}", self.head + 1, txn.head.seq)));
        }
        let mut sink = Vec::new();
        for p in &txn.prims {
            self.apply_prim(&txn.head, p, &mut sink)?;
        }
        self.finish_txn(&txn.head, &txn.sum);
        Ok(())
    }

    /// 重新统计“各版本逻辑大小之和”（载入检查点、回收历史之后调用）。
    /// 口径与增量统计一致：内容与前一版本相同的不重复计；被下一次写入取代的中间提交不计。
    pub fn recompute_history_bytes(&mut self) {
        let mut total = 0u64;
        for inode in self.inodes.values() {
            let mut prev: Option<&Arc<FileMap>> = None;
            for (i, v) in inode.versions.iter().enumerate() {
                if let Content::File(m) = &v.content {
                    let same = prev.is_some_and(|p| Arc::ptr_eq(p, m));
                    // 下一个版本是“同一次保存的后续提交”时，这个版本只是中间步骤。
                    let superseded = inode
                        .versions
                        .get(i + 1)
                        .and_then(|n| self.op(n.seq))
                        .is_some_and(|o| o.ino == inode.ino && o.flags & FLAG_CONT != 0 && matches!(o.kind, OpKind::Write | OpKind::Truncate));
                    if !same && !superseded {
                        total += v.size;
                    }
                    prev = Some(m);
                }
            }
        }
        self.history_bytes = total;
    }

    pub fn add_actor(&mut self, info: ActorInfo) {
        let id = info.id as usize;
        if id >= self.actors.len() {
            self.actors.resize_with(id + 1, || ActorInfo {
                id: 0,
                pid: 0,
                start_ms: 0,
                comm: "?".into(),
                exe: String::new(),
                cmdline: String::new(),
                parent: None,
                root: 0,
                label: None,
            });
            self.actor_stats.resize(id + 1, ActorStat::default());
        }
        self.actors[id] = info;
    }
}

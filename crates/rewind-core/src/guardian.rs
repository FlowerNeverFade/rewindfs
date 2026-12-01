//! Guardian：异常写入检测与熔断（纯防御模块）。
//!
//! 版本化本身已经保证“任何修改都能恢复”。Guardian 在此之上再加一道保险：
//! 当某个作业（进程树）在很短时间内把**许多已有文件**改写成**与旧版本毫不相似的高熵内容**时，
//! 尽早发现、发出告警，并把这个作业对本文件系统的写权限熔断（之后它的写入一律 `EROFS`），
//! 把需要恢复的范围限制在最初的几个文件之内。
//!
//! # 用到的信号（均来自提交路径上本来就有的数据，几乎没有额外开销）
//!
//! | 信号 | 来源 | 含义 |
//! |---|---|---|
//! | 写入内容的香农熵 | 写缓冲的字节直方图 | 接近 8 bit/byte ⇒ 像压缩或加密后的数据 |
//! | 与上一版本的共享率 | 新旧块列表按哈希比对 | 正常编辑大部分块不变；整体改写共享率≈0 |
//! | 文件类型是否丢失 | 新旧版本头部的 magic | 文本 / PDF / ZIP… 变成无法识别的数据 |
//! | 旧版本的熵 | 上一版本的元数据 | 低熵 → 高熵的跃迁 |
//! | 涉及的文件数与速率 | 滑动时间窗 | 单个文件不足为奇，短时间内一大批才可疑 |
//!
//! 这些指标取自公开的防御研究（如 CryptoDrop, ICDCS'16；UNVEIL, USENIX Security'16；
//! ShieldFS, ACSAC'16）：数据被批量加密时，“熵上升、相似度归零、类型丢失”会同时出现，
//! 而正常软件很少同时触发三者。
//!
//! # 按范围累计（一次批量改写不能靠“拆给许多进程”躲过去）
//!
//! 评分的基本单位是**作业**：一条命令连同它派生的全部子进程。但只看作业是不够的 ——
//! `for f in *; do some-tool "$f"; done` 里每个文件由一个新进程处理，每个作业都只碰了一个文件。
//! 所以同一个观测值会在一条**范围链**上各记一次：操作者所在的作业、启动这个作业的那个作业……
//! 一直到进程树的顶（通常是用户的交互式 shell），最外面还有一层登录会话（宿主按 cgroup 划分，
//! 靠两次 fork 脱离进程树的后台进程也在其中）。判定由小到大逐层进行，最先越过阈值的那一层得到告警：
//!
//! - 一个程序自己改写了一大批文件 → 在它自己的作业上触发，熔断的只是这条命令；
//! - 一个脚本每处理一个文件就启动一个新进程 → 各个小作业都不够格，证据在脚本那一层汇合；
//! - 直接在命令行里敲的循环 → 在 shell 那一层汇合，熔断的是这个 shell 以及它启动的一切；
//! - 每个文件交给一个脱离了进程树的后台进程 → 在登录会话那一层汇合，熔断的是这次登录里的所有进程。
//!
//! 熔断的总是“刚好把这次批量改写包住”的最小范围。某一层触发之后，这批证据会从更外层的窗口里拿掉，
//! 同一件事不会把外层也连带判一次。
//!
//! # 已知局限（如实说明）
//!
//! - 带有合法容器头部（gzip / zip / png …）的高熵内容被视为正常，以避免把“批量压缩”误判；
//! - 只观察经过本文件系统的写入，且以统计特征为依据，存在误报与漏报的可能；
//! - 因此 Guardian 只是**减小损失**的手段，“不丢数据”的保证来自版本历史本身。

use crate::entropy::Magic;
use crate::types::*;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashMap, VecDeque};

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub enum GuardMode {
    /// 不检测。
    Off,
    /// 只告警。
    Alert,
    /// 告警并熔断该作业的写权限。
    Freeze,
    /// 告警、熔断，并自动撤销该作业已做的改动。
    Rollback,
}

impl GuardMode {
    pub fn as_str(self) -> &'static str {
        match self {
            GuardMode::Off => "off",
            GuardMode::Alert => "alert",
            GuardMode::Freeze => "freeze",
            GuardMode::Rollback => "rollback",
        }
    }
    pub fn parse(s: &str) -> Option<GuardMode> {
        Some(match s {
            "off" => GuardMode::Off,
            "alert" => GuardMode::Alert,
            "freeze" => GuardMode::Freeze,
            "rollback" => GuardMode::Rollback,
            _ => return None,
        })
    }
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
pub struct GuardConfig {
    /// 滑动窗口长度（毫秒）。
    pub window_ms: u64,
    /// 触发告警的评分阈值。
    pub threshold: f32,
    /// 至少涉及多少个不同的文件才告警。
    pub min_files: u32,
    /// 视为“高熵”的下限（bit/byte）。
    pub entropy_high: f32,
    /// 视为“明文”的上限（bit/byte）。
    pub entropy_low: f32,
    /// 窗口内删除数达到该值时给出“批量删除”提示。
    pub mass_delete: u32,
}

impl Default for GuardConfig {
    fn default() -> Self {
        GuardConfig { window_ms: 10_000, threshold: 8.0, min_files: 5, entropy_high: 7.2, entropy_low: 6.5, mass_delete: 200 }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum AlertKind {
    /// 批量高熵改写（典型成因是勒索类恶意软件；`as_str` 沿用契约里的名字）。
    Ransomware,
    MassDelete,
}

impl AlertKind {
    pub fn as_str(self) -> &'static str {
        match self {
            AlertKind::Ransomware => "ransomware",
            AlertKind::MassDelete => "mass_delete",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum AlertState {
    Active,
    Released,
    RolledBack,
}

impl AlertState {
    pub fn as_str(self) -> &'static str {
        match self {
            AlertState::Active => "active",
            AlertState::Released => "released",
            AlertState::RolledBack => "rolled_back",
        }
    }
    pub fn to_u8(self) -> u8 {
        match self {
            AlertState::Active => 0,
            AlertState::Released => 1,
            AlertState::RolledBack => 2,
        }
    }
    pub fn from_u8(v: u8) -> AlertState {
        match v {
            1 => AlertState::Released,
            2 => AlertState::RolledBack,
            _ => AlertState::Active,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Alert {
    pub id: u32,
    pub time: TimeNs,
    pub kind: AlertKind,
    /// 被判定的范围：一个作业的根（也可能是包着许多小作业的那个 shell / 脚本）。
    pub actor: ActorId,
    pub score: f32,
    pub files: u32,
    pub first_seq: Seq,
    pub last_seq: Seq,
    pub sample_paths: Vec<String>,
    pub reasons: Vec<String>,
    pub state: AlertState,
}

/// 一次已提交操作的观测值（由内核在事务提交后构造）。
#[derive(Clone, Debug)]
pub struct Observation<'a> {
    pub seq: Seq,
    pub time: TimeNs,
    /// 累计范围，由小到大：操作者所在的作业，然后是一层层把它包在里面的作业（见模块文档“按范围累计”）。
    pub scopes: &'a [ActorId],
    pub kind: OpKind,
    pub ino: Ino,
    /// 所在目录。
    pub parent: Ino,
    pub path: &'a str,
    pub size_before: u64,
    pub size_after: u64,
    /// 本次提交写入的字节数。
    pub written: u64,
    pub entropy: Option<f32>,
    pub shared: Option<f32>,
    pub old_entropy: Option<f32>,
    pub old_magic: Magic,
    pub new_magic: Magic,
    /// 重命名是否覆盖了一个已有文件。
    pub replaced: bool,
}

/// “写出一个新文件、随后删掉原文件”的配对条件：被删的原文件有实际内容，且两者大小相近
/// （内容被整体变换后大小基本不变，至多多出一点头部或填充）。
fn similar_size(new_size: u64, old_size: u64) -> bool {
    old_size >= 64 && new_size + 4096 >= old_size && new_size <= old_size + old_size / 4 + 4096
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Reason {
    Overwrite,
    HeaderLost,
    PartialOverwrite,
    ReplaceAndDelete,
    RenameAfter,
}

struct Ev {
    seq: Seq,
    time: TimeNs,
    ino: Ino,
    score: f32,
    reason: Reason,
    type_lost: bool,
    shared: f32,
    path: String,
}

#[derive(Default)]
struct Window {
    events: VecDeque<Ev>,
    deletes: VecDeque<TimeNs>,
    /// 新建的、无法识别类型的高熵文件：(时间, 所在目录, inode, 大小)。
    pending: VecDeque<(TimeNs, Ino, Ino, u64)>,
    /// 刚被清空的、原本有内容的文件：(时间, inode, 原内容是明文, 原内容有可识别的类型)。
    emptied: VecDeque<(TimeNs, Ino, bool, bool)>,
    active_alert: Option<u32>,
    /// 本轮可疑活动的第一个操作（窗口内的事件会过期，这个值不会，直到活动彻底停下）。
    episode: Option<Seq>,
    mass_alerted_until: TimeNs,
    /// 用户已放行：不再对该范围（以及它里面的任何作业）告警。
    released: bool,
}

impl Window {
    /// 窗口里已经没有任何需要记住的东西（可以整个丢掉）。
    fn idle(&self, now: TimeNs, horizon: TimeNs) -> bool {
        !self.released
            && self.active_alert.is_none()
            && self.mass_alerted_until <= now
            && self.events.back().is_none_or(|e| e.time < horizon)
            && self.deletes.back().is_none_or(|t| *t < horizon)
            && self.pending.back().is_none_or(|p| p.0 < horizon)
            && self.emptied.back().is_none_or(|p| p.0 < horizon)
    }
}

/// `observe` 的结论。
#[derive(Clone, Debug, Default)]
pub struct Verdict {
    /// 这次操作本身计入了评分。
    pub suspicious: bool,
    /// 新产生或被更新的告警。
    pub alert: Option<Alert>,
    /// 这是一条新告警（需要写日志）。
    pub new_alert: bool,
    /// 本次判定导致一个范围被熔断（`alert.actor` 就是那个范围）。
    pub froze: bool,
    /// 需要自动回滚（Rollback 模式下的新告警）。
    pub rollback: bool,
}

pub struct Guardian {
    pub mode: GuardMode,
    pub cfg: GuardConfig,
    alerts: Vec<Alert>,
    frozen: BTreeSet<ActorId>,
    windows: HashMap<ActorId, Window>,
    /// 窗口数达到这个值时清理一次空闲窗口（每条命令都是一个作业，不清理就会无限增长）。
    prune_at: usize,
}

const PRUNE_MIN: usize = 4096;
/// 一个范围的窗口里最多记这么多条可疑事件。只告警不熔断的模式下，一次大规模的改写会在几秒内产生成千上万条；
/// 判定只需要“够不够阈值”，记得再多也只是让每次判定更慢。
const MAX_EVENTS: usize = 1024;

impl Guardian {
    pub fn new(mode: GuardMode, cfg: GuardConfig) -> Guardian {
        Guardian { mode, cfg, alerts: Vec::new(), frozen: BTreeSet::new(), windows: HashMap::new(), prune_at: PRUNE_MIN }
    }

    /// 这个范围本身是否被熔断（它里面的作业是否受影响，见 [`Guardian::frozen_scope`]）。
    pub fn is_frozen(&self, scope: ActorId) -> bool {
        !self.frozen.is_empty() && self.frozen.contains(&scope)
    }
    pub fn any_frozen(&self) -> bool {
        !self.frozen.is_empty()
    }
    /// 这条范围链上被熔断的那一层（由小到大的第一个）：链上任何一层被熔断，操作者就不能写。
    pub fn frozen_scope(&self, scopes: &[ActorId]) -> Option<ActorId> {
        if self.frozen.is_empty() {
            return None;
        }
        scopes.iter().copied().find(|s| self.frozen.contains(s))
    }
    /// 这个范围是否有一条尚未放行的告警。
    pub fn has_open_alert(&self, scope: ActorId) -> bool {
        self.windows.get(&scope).is_some_and(|w| w.active_alert.is_some())
    }
    /// 当前记着多少个范围的窗口（测试与诊断用）。
    pub fn tracked_scopes(&self) -> usize {
        self.windows.len()
    }
    pub fn frozen(&self) -> Vec<ActorId> {
        self.frozen.iter().copied().collect()
    }
    pub fn alerts(&self) -> &[Alert] {
        &self.alerts
    }
    pub fn alert(&self, id: u32) -> Option<&Alert> {
        self.alerts.iter().find(|a| a.id == id)
    }
    /// 熔断某个范围时对应的告警编号（用于错误信息）。
    pub fn alert_of(&self, root: ActorId) -> Option<u32> {
        self.alerts.iter().rev().find(|a| a.actor == root && a.kind == AlertKind::Ransomware && a.state != AlertState::Released).map(|a| a.id)
    }
    /// 某个范围当前窗口内的评分（供仪表盘显示）。
    pub fn score_of(&self, root: ActorId, now: TimeNs) -> f32 {
        let horizon = now - self.cfg.window_ms as i64 * NS_PER_MS;
        self.windows.get(&root).map(|w| w.events.iter().filter(|e| e.time >= horizon).map(|e| e.score).sum()).unwrap_or(0.0)
    }

    /// 重放日志时恢复历史告警（熔断状态不跨挂载保留）。
    pub fn restore_alert(&mut self, a: Alert) {
        self.alerts.retain(|x| x.id != a.id);
        self.alerts.push(a);
    }
    /// 修改告警状态。
    ///
    /// - `Released`（放行）：解除熔断，且不再对该作业告警；
    /// - `RolledBack`（已回滚）：改动已撤销，但作业**仍然处于熔断状态**，直到被显式放行。
    pub fn set_alert_state(&mut self, id: u32, state: AlertState) -> Option<ActorId> {
        let a = self.alerts.iter_mut().find(|a| a.id == id)?;
        a.state = state;
        let root = a.actor;
        let w = self.windows.entry(root).or_default();
        w.events.clear();
        w.pending.clear();
        w.emptied.clear();
        w.episode = None;
        if state == AlertState::Released {
            self.frozen.remove(&root);
            w.active_alert = None;
            w.released = true;
        }
        Some(root)
    }
    /// 直接按作业放行（没有对应告警时也可用）。返回被放行的告警编号。
    pub fn release_actor(&mut self, root: ActorId) -> Vec<u32> {
        self.frozen.remove(&root);
        let ids: Vec<u32> =
            self.alerts.iter().filter(|a| a.actor == root && a.kind == AlertKind::Ransomware && a.state != AlertState::Released).map(|a| a.id).collect();
        for id in &ids {
            self.set_alert_state(*id, AlertState::Released);
        }
        self.windows.entry(root).or_default().released = true;
        ids
    }

    fn cipher_like(&self, o: &Observation) -> bool {
        // 熵的估计需要足够的样本：样本越少，随机数据的经验熵也越低。
        let Some(e) = o.entropy else { return false };
        let enough = if o.written >= 2048 {
            e >= self.cfg.entropy_high
        } else if o.written >= 512 {
            e >= self.cfg.entropy_high - 0.3
        } else {
            false
        };
        // 头部是合法的压缩 / 多媒体容器：高熵是正常现象。
        enough && !o.new_magic.is_container()
    }

    /// 观察一次已提交的操作，更新评分并给出结论。
    ///
    /// 同一个观测值在 `o.scopes` 的每一层各记一次，由小到大逐层判定，最先越过阈值的那一层得到告警。
    pub fn observe(&mut self, o: &Observation) -> Verdict {
        let mut verdict = Verdict::default();
        if self.mode == GuardMode::Off || o.scopes.is_empty() {
            return verdict;
        }
        let cipher_like = self.cipher_like(o);
        let window = |s: &ActorId| self.windows.get(s);
        // 用户放行过的范围以及它里面的一切：照常记录，但不再告警。
        let muted = o.scopes.iter().any(|s| window(s).is_some_and(|w| w.released));
        // 已有告警在处理中的范围：后续活动都记在那条告警上，既不在它里面另起告警，也不再向更大的范围累计。
        let levels = match o.scopes.iter().position(|s| window(s).is_some_and(|w| w.active_alert.is_some())) {
            Some(i) => i..i + 1,
            None => 0..o.scopes.len(),
        };
        for level in levels {
            let scope = o.scopes[level];
            let step = self.observe_in(scope, o, cipher_like, muted);
            verdict.suspicious |= step.suspicious;
            if step.alert.is_none() {
                continue;
            }
            if step.new_alert {
                // 这批证据已经算在这一层的告警上了：从更大的范围里拿掉，免得同一件事把外层也连带判一次。
                let (claimed, cooldown) = match self.windows.get(&scope) {
                    Some(w) => (w.events.iter().map(|e| e.seq).collect::<std::collections::HashSet<Seq>>(), w.mass_alerted_until),
                    None => Default::default(),
                };
                for outer in &o.scopes[level + 1..] {
                    if let Some(w) = self.windows.get_mut(outer) {
                        w.events.retain(|e| !claimed.contains(&e.seq));
                        w.mass_alerted_until = w.mass_alerted_until.max(cooldown);
                        // 外层“这一轮从哪里开始”也要跟着改，否则它以后的告警会把这批已经归案的操作算进去。
                        if w.active_alert.is_none() {
                            w.episode = w.events.front().map(|e| e.seq);
                        }
                    }
                }
            }
            verdict.alert = step.alert;
            verdict.new_alert = step.new_alert;
            verdict.froze = step.froze;
            verdict.rollback = step.rollback;
            break;
        }
        self.prune(o.time);
        verdict
    }

    /// 丢掉空闲的窗口。每条命令都是一个作业，长时间运行的守护进程会见到无数个作业；
    /// 窗口里的东西过了时间窗就没有用了，所以只需要记住“最近活动过的”那些。
    fn prune(&mut self, now: TimeNs) {
        if self.windows.len() < self.prune_at {
            return;
        }
        let horizon = now - self.cfg.window_ms as i64 * NS_PER_MS;
        self.windows.retain(|_, w| !w.idle(now, horizon));
        self.prune_at = (self.windows.len() * 2).max(PRUNE_MIN);
    }

    /// 在一个范围的窗口里记下这次观测并判定。
    fn observe_in(&mut self, scope: ActorId, o: &Observation, cipher_like: bool, muted: bool) -> Verdict {
        let mut verdict = Verdict::default();
        let cfg = self.cfg;
        let w = self.windows.entry(scope).or_default();
        let muted = muted || w.released;
        let horizon = o.time - cfg.window_ms as i64 * NS_PER_MS;
        while w.events.front().is_some_and(|e| e.time < horizon) {
            w.events.pop_front();
        }
        while w.deletes.front().is_some_and(|t| *t < horizon) {
            w.deletes.pop_front();
        }
        while w.pending.front().is_some_and(|p| p.0 < horizon) {
            w.pending.pop_front();
        }
        while w.emptied.front().is_some_and(|p| p.0 < horizon) {
            w.emptied.pop_front();
        }
        if w.events.is_empty() && w.active_alert.is_none() {
            w.episode = None;
        }

        // “受害者”看起来像一份正常的文件：有可识别的类型，或者内容的熵明显低于密文。
        let plain_victim = o.old_magic.is_known() || o.old_entropy.is_some_and(|e| e <= cfg.entropy_low);
        let mut hit: Option<(f32, Reason, bool)> = None;
        match o.kind {
            OpKind::Write | OpKind::Truncate => {
                // “原来有实际内容”：大小够，并且不是只有空洞 —— 预分配出来、从没写过东西的文件
                // （下载工具先 ftruncate 再填充）没有什么可失去的，往里面写不算“改写已有文件”。
                let existed = o.size_before >= 64 && o.old_magic != Magic::Empty;
                let jump = o.old_entropy.is_some_and(|e| e <= cfg.entropy_low);
                if existed && cipher_like {
                    let full = o.shared.is_none_or(|s| s < 0.25);
                    let type_lost = o.old_magic.is_known() && !o.new_magic.is_known();
                    if full {
                        // 旧内容本来就是无法识别的高熵数据（随机数据、不认识的二进制格式）时证据弱得多：
                        // “把明文变成密文”才是要抓的行为，“把一堆随机数换成另一堆随机数”通常是正常程序。
                        hit = Some((if jump || type_lost { 3.0 } else { 1.0 }, Reason::Overwrite, type_lost));
                    } else if type_lost {
                        hit = Some((2.0, Reason::HeaderLost, true));
                    } else if jump && o.written >= 4096 {
                        hit = Some((1.5, Reason::PartialOverwrite, false));
                    }
                } else if existed && o.written == 0 && o.size_after < 64 {
                    // 把一个有内容的文件清空。单看这一步不计分（清空日志再正常不过），但要记下来：
                    // 紧接着往同一个文件里填高熵内容，就是分两步完成的整体改写 —— 不能因为多调了一次 truncate 就算不到头上。
                    if w.emptied.len() >= 512 {
                        w.emptied.pop_front();
                    }
                    w.emptied.push_back((o.time, o.ino, jump, o.old_magic.is_known()));
                } else if !existed && cipher_like {
                    if let Some(pos) = w.emptied.iter().position(|e| e.1 == o.ino) {
                        let (_, _, plain, known) = w.emptied.remove(pos).unwrap();
                        let type_lost = known && !o.new_magic.is_known();
                        hit = Some((if plain || type_lost { 3.0 } else { 1.0 }, Reason::Overwrite, type_lost));
                    } else {
                        // 一个新写出来的高熵文件：本身不可疑，记下来以便与随后的“删除原文件 / 改名覆盖”配对。
                        // 只记最近的若干个：列表有上限，后面的查找才不会随文件数增长。
                        if w.pending.len() >= 512 {
                            w.pending.pop_front();
                        }
                        w.pending.push_back((o.time, o.parent, o.ino, o.size_after));
                    }
                }
            }
            OpKind::Unlink => {
                w.deletes.push_back(o.time);
                // 被删的是这个作业自己刚写出来的高熵文件（临时文件、缓存、下载的分片……）：
                // 这与“替换掉原文件”无关，只需把它从待配对列表里拿掉。
                let before = w.pending.len();
                w.pending.retain(|p| p.2 != o.ino);
                let own_output = w.pending.len() != before;
                if !own_output && plain_victim {
                    if let Some(pos) = w.pending.iter().position(|p| p.1 == o.parent && similar_size(p.3, o.size_before)) {
                        w.pending.remove(pos);
                        hit = Some((2.5, Reason::ReplaceAndDelete, false));
                    }
                }
            }
            OpKind::Rename => {
                // 把刚写出的高熵文件改名覆盖到一份正常文件上（此时 old_* 描述的是被覆盖的那个文件）。
                if o.replaced && plain_victim {
                    if let Some(pos) = w.pending.iter().position(|p| p.2 == o.ino) {
                        w.pending.remove(pos);
                        hit = Some((2.5, Reason::ReplaceAndDelete, false));
                    }
                }
                if hit.is_none() && w.events.iter().any(|e| e.ino == o.ino && e.reason != Reason::RenameAfter) {
                    hit = Some((0.5, Reason::RenameAfter, false));
                }
            }
            _ => {}
        }

        if let Some((score, reason, type_lost)) = hit {
            verdict.suspicious = true;
            w.episode.get_or_insert(o.seq);
            if w.events.len() >= MAX_EVENTS {
                w.events.pop_front();
            }
            w.events.push_back(Ev {
                seq: o.seq,
                time: o.time,
                ino: o.ino,
                score,
                reason,
                type_lost,
                shared: o.shared.unwrap_or(0.0),
                path: o.path.to_string(),
            });
        }

        // “批量删除”只提示、不熔断：`rm -rf` 是再正常不过的操作，而且删掉的东西都找得回来。
        if w.deletes.len() as u32 >= cfg.mass_delete && o.time >= w.mass_alerted_until && !muted {
            w.mass_alerted_until = o.time + cfg.window_ms as i64 * NS_PER_MS * 6;
            let id = self.alerts.last().map(|a| a.id + 1).unwrap_or(1);
            let alert = Alert {
                id,
                time: o.time,
                kind: AlertKind::MassDelete,
                actor: scope,
                score: w.deletes.len() as f32,
                files: w.deletes.len() as u32,
                first_seq: o.seq.saturating_sub(w.deletes.len() as u64),
                last_seq: o.seq,
                sample_paths: vec![o.path.to_string()],
                reasons: vec![format!("{} 秒内删除了 {} 个文件", cfg.window_ms / 1000, w.deletes.len())],
                state: AlertState::Released,
            };
            self.alerts.push(alert.clone());
            verdict.alert = Some(alert);
            verdict.new_alert = true;
            return verdict;
        }

        if !verdict.suspicious || muted {
            return verdict;
        }
        let total: f32 = w.events.iter().map(|e| e.score).sum();
        let mut inos: Vec<Ino> = w.events.iter().filter(|e| e.reason != Reason::RenameAfter).map(|e| e.ino).collect();
        inos.sort_unstable();
        inos.dedup();
        let files = inos.len() as u32;
        if total < cfg.threshold || files < cfg.min_files {
            return verdict;
        }

        // 汇总判定理由。
        let count = |r: Reason| w.events.iter().filter(|e| e.reason == r).count();
        let overwrites = count(Reason::Overwrite);
        let mut reasons = Vec::new();
        if overwrites > 0 {
            let avg_shared = w.events.iter().filter(|e| e.reason == Reason::Overwrite).map(|e| e.shared).sum::<f32>() / overwrites as f32;
            reasons.push(format!("{overwrites} 个已有文件被高熵内容整体改写（与旧版本平均共享 {:.0}%）", avg_shared * 100.0));
        }
        let type_lost = w.events.iter().filter(|e| e.type_lost).count();
        if type_lost > 0 {
            reasons.push(format!("其中 {type_lost} 个文件原本是文本或已知格式，改写后无法识别类型"));
        }
        let partial = count(Reason::HeaderLost) + count(Reason::PartialOverwrite);
        if partial > 0 {
            reasons.push(format!("{partial} 个文件被高熵数据部分覆盖"));
        }
        let replaced = count(Reason::ReplaceAndDelete);
        if replaced > 0 {
            reasons.push(format!("{replaced} 次“写出无法识别的高熵新文件后删除同目录下的原文件”"));
        }
        let renamed = count(Reason::RenameAfter);
        if renamed > 0 {
            reasons.push(format!("{renamed} 个被改写的文件随后被改名"));
        }
        reasons.push(format!("{} 秒窗口内评分 {:.1}，超过阈值 {:.1}", cfg.window_ms / 1000, total, cfg.threshold));

        let mut sample_paths: Vec<String> = Vec::new();
        for e in w.events.iter() {
            if sample_paths.len() >= 8 {
                break;
            }
            if !sample_paths.contains(&e.path) {
                sample_paths.push(e.path.clone());
            }
        }
        let first_seq = w.episode.unwrap_or(o.seq);

        match w.active_alert {
            Some(id) => {
                // 已有告警：更新它的统计（Alert 模式下作业还在继续写）。
                if let Some(a) = self.alerts.iter_mut().find(|a| a.id == id) {
                    a.score = a.score.max(total);
                    a.files = a.files.max(files);
                    a.last_seq = o.seq;
                    a.reasons = reasons;
                    verdict.alert = Some(a.clone());
                }
            }
            None => {
                let id = self.alerts.last().map(|a| a.id + 1).unwrap_or(1);
                let alert = Alert {
                    id,
                    time: o.time,
                    kind: AlertKind::Ransomware,
                    actor: scope,
                    score: total,
                    files,
                    first_seq,
                    last_seq: o.seq,
                    sample_paths,
                    reasons,
                    state: AlertState::Active,
                };
                w.active_alert = Some(id);
                self.alerts.push(alert.clone());
                verdict.alert = Some(alert);
                verdict.new_alert = true;
                // 未能归因到具体进程的写入（actor 0）只告警，不熔断。
                if self.mode >= GuardMode::Freeze && scope != 0 {
                    self.frozen.insert(scope);
                    verdict.froze = true;
                    verdict.rollback = self.mode == GuardMode::Rollback;
                }
            }
        }
        verdict
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn obs(seq: Seq, t_ms: i64, kind: OpKind, ino: Ino) -> Observation<'static> {
        Observation {
            seq,
            time: t_ms * NS_PER_MS,
            scopes: &[7],
            kind,
            ino,
            parent: 2,
            path: "/data/file",
            size_before: 10_000,
            size_after: 10_000,
            written: 10_000,
            entropy: Some(7.95),
            shared: Some(0.0),
            old_entropy: Some(4.6),
            old_magic: Magic::Text,
            new_magic: Magic::Unknown,
            replaced: false,
        }
    }

    #[test]
    fn bulk_high_entropy_overwrite_trips_the_breaker() {
        let mut g = Guardian::new(GuardMode::Freeze, GuardConfig::default());
        let mut tripped_at = None;
        for i in 0..20u64 {
            let v = g.observe(&obs(i + 1, i as i64 * 100, OpKind::Write, 100 + i));
            assert!(v.suspicious);
            if v.froze {
                tripped_at = Some(i + 1);
                break;
            }
        }
        // 每个文件 3 分、阈值 8、至少 5 个文件 ⇒ 第 5 个文件时熔断。
        assert_eq!(tripped_at, Some(5));
        assert!(g.is_frozen(7));
        let a = &g.alerts()[0];
        assert_eq!(a.kind, AlertKind::Ransomware);
        assert_eq!(a.files, 5);
        assert!(a.reasons.iter().any(|r| r.contains("整体改写")));
        // 放行后解除熔断，且不再对该作业告警。
        g.set_alert_state(a.id, AlertState::Released);
        assert!(!g.is_frozen(7));
        for i in 0..20u64 {
            assert!(!g.observe(&obs(100 + i, 5000 + i as i64, OpKind::Write, 500 + i)).froze);
        }
    }

    #[test]
    fn normal_edits_and_compression_do_not_trip() {
        let mut g = Guardian::new(GuardMode::Freeze, GuardConfig::default());
        for i in 0..200u64 {
            // 普通编辑：低熵、大部分块共享。
            let mut o = obs(i + 1, i as i64 * 10, OpKind::Write, 100 + i);
            o.entropy = Some(4.8);
            o.shared = Some(0.9);
            assert!(!g.observe(&o).suspicious);
            // 重新生成的构建产物：零共享，但熵不高。
            let mut o = obs(i + 1, i as i64 * 10, OpKind::Write, 1000 + i);
            o.entropy = Some(6.1);
            o.shared = Some(0.0);
            assert!(!g.observe(&o).suspicious);
            // 原地写出压缩包：高熵，但头部是合法的 gzip。
            let mut o = obs(i + 1, i as i64 * 10, OpKind::Write, 2000 + i);
            o.new_magic = Magic::Gzip;
            assert!(!g.observe(&o).suspicious);
        }
        assert!(g.alerts().is_empty());
    }

    #[test]
    fn a_job_deleting_its_own_random_outputs_is_not_flagged() {
        let mut g = Guardian::new(GuardMode::Freeze, GuardConfig::default());
        // 写出 50 个随机内容的新文件（临时文件、缓存分片……）。
        for i in 0..50u64 {
            let mut o = obs(i + 1, i as i64, OpKind::Write, 100 + i);
            o.size_before = 0;
            o.old_entropy = None;
            o.old_magic = Magic::Empty;
            assert!(!g.observe(&o).suspicious);
        }
        // 再把它们删掉：删的是自己的产物，不计分。
        for i in 0..50u64 {
            let mut o = obs(100 + i, 100 + i as i64, OpKind::Unlink, 100 + i);
            o.old_entropy = Some(7.95);
            o.old_magic = Magic::Unknown;
            assert!(!g.observe(&o).suspicious, "deleting own output #{i}");
        }
        assert!(g.alerts().is_empty());
    }

    #[test]
    fn writing_ciphertext_next_to_documents_and_deleting_them_trips() {
        let mut g = Guardian::new(GuardMode::Freeze, GuardConfig::default());
        let mut froze_at = None;
        for i in 0..10u64 {
            // 新文件：与原文件差不多大的高熵内容。
            let mut w = obs(2 * i + 1, i as i64 * 200, OpKind::Write, 500 + i);
            w.size_before = 0;
            w.old_entropy = None;
            w.old_magic = Magic::Empty;
            assert!(!g.observe(&w).suspicious, "creating a new file is not suspicious by itself");
            // 随后删除同目录下的原文件（一份文本）。
            let d = obs(2 * i + 2, i as i64 * 200 + 50, OpKind::Unlink, 100 + i);
            let v = g.observe(&d);
            assert!(v.suspicious);
            if v.froze {
                froze_at = Some(i + 1);
                break;
            }
        }
        assert_eq!(froze_at, Some(5), "2.5 points per replaced document, at least 5 files");
        assert!(g.alerts()[0].reasons.iter().any(|r| r.contains("删除同目录下的原文件")));
    }

    #[test]
    fn rewriting_random_blobs_is_weak_evidence() {
        let mut g = Guardian::new(GuardMode::Freeze, GuardConfig::default());
        // 旧内容本来就是无法识别的高熵数据：每个文件只计 1 分，7 个文件不足以告警。
        for i in 0..7u64 {
            let mut o = obs(i + 1, i as i64 * 100, OpKind::Write, 100 + i);
            o.old_entropy = Some(7.9);
            o.old_magic = Magic::Unknown;
            let v = g.observe(&o);
            assert!(v.suspicious && !v.froze, "file #{i}");
        }
        assert!(g.alerts().is_empty());
        // 同样的速度改写文本文件则在第 5 个时熔断（见上面的测试）。
    }

    #[test]
    fn slow_activity_ages_out_of_the_window() {
        let mut g = Guardian::new(GuardMode::Freeze, GuardConfig::default());
        // 每 6 秒一个文件：10 秒窗口里最多同时有两个事件，达不到“至少 5 个文件”。
        for i in 0..30u64 {
            let v = g.observe(&obs(i + 1, i as i64 * 6000, OpKind::Write, 100 + i));
            assert!(v.suspicious && !v.froze);
        }
        assert!(g.alerts().is_empty());
    }

    #[test]
    fn mass_delete_only_warns() {
        let mut g = Guardian::new(GuardMode::Freeze, GuardConfig::default());
        let mut warned = 0;
        for i in 0..500u64 {
            let v = g.observe(&obs(i + 1, i as i64, OpKind::Unlink, 100 + i));
            assert!(!v.froze);
            if v.new_alert {
                warned += 1;
            }
        }
        assert_eq!(warned, 1);
        assert_eq!(g.alerts()[0].kind, AlertKind::MassDelete);
        assert!(!g.is_frozen(7));
    }

    // ───────────── 按范围累计 ─────────────

    /// 把观测值挂到一条范围链上：`[作业, 外层作业, …]`。
    fn within<'a>(mut o: Observation<'a>, scopes: &'a [ActorId]) -> Observation<'a> {
        o.scopes = scopes;
        o
    }

    #[test]
    fn work_split_across_many_small_jobs_trips_the_enclosing_scope() {
        // `for f in *; do tool "$f"; done`：每个文件由一个新作业处理，它们唯一的共同点是外层的 shell（9）。
        let mut g = Guardian::new(GuardMode::Freeze, GuardConfig::default());
        let mut tripped = None;
        for i in 0..20u64 {
            let chain = [100 + i as ActorId, 9];
            let v = g.observe(&within(obs(i + 1, i as i64 * 100, OpKind::Write, 100 + i), &chain));
            assert!(v.suspicious);
            if v.froze {
                tripped = Some((i + 1, v.alert.unwrap().actor));
                break;
            }
        }
        assert_eq!(tripped, Some((5, 9)), "the fifth file trips, and it is the shell that gets the alert");
        // shell 被熔断 ⇒ 它里面的任何作业（包括还没出现过的）都不能再写；别的进程树不受影响。
        assert_eq!(g.frozen_scope(&[555, 9]), Some(9));
        assert_eq!(g.frozen_scope(&[555, 8]), None);
        assert!(!g.is_frozen(100), "the small jobs themselves were never individually frozen");
        assert_eq!(g.alerts().len(), 1);
    }

    #[test]
    fn a_job_that_trips_does_not_drag_its_parent_along() {
        let mut g = Guardian::new(GuardMode::Freeze, GuardConfig::default());
        // 作业 7（在 shell 9 里）自己改写了 5 个文件：告警落在作业 7 上，而不是 shell 上。
        for i in 0..5u64 {
            let v = g.observe(&within(obs(i + 1, i as i64 * 100, OpKind::Write, 100 + i), &[7, 9]));
            assert_eq!(v.froze, i == 4);
            if v.froze {
                assert_eq!(v.alert.unwrap().actor, 7);
            }
        }
        assert!(g.is_frozen(7) && !g.is_frozen(9));
        // 同一个 shell 里的另一条命令紧接着做了两次可疑写入：外层看到的应该只有这两次，而不是 5 + 2。
        for i in 0..2u64 {
            let v = g.observe(&within(obs(10 + i, 600 + i as i64 * 100, OpKind::Write, 200 + i), &[8, 9]));
            assert!(v.suspicious && !v.froze && v.alert.is_none());
        }
        assert_eq!(g.alerts().len(), 1);
        assert!((g.score_of(9, 800 * NS_PER_MS) - 6.0).abs() < 0.01, "score of the shell: {}", g.score_of(9, 800 * NS_PER_MS));
        assert_eq!(g.frozen_scope(&[8, 9]), None, "the sibling job keeps working");
    }

    #[test]
    fn activity_inside_an_alerted_scope_stays_on_that_alert() {
        // 只告警不熔断的模式下，出问题的作业还在继续写：记在已有的告警上，不另起告警，也不向外层累计。
        let mut g = Guardian::new(GuardMode::Alert, GuardConfig::default());
        for i in 0..40u64 {
            let v = g.observe(&within(obs(i + 1, i as i64 * 100, OpKind::Write, 100 + i), &[7, 9]));
            assert_eq!(v.new_alert, i == 4, "file #{i}");
            assert!(!v.froze);
        }
        assert_eq!(g.alerts().len(), 1);
        assert!(g.alerts()[0].files >= 30);
        assert_eq!(g.score_of(9, 4000 * NS_PER_MS), 0.0, "nothing leaks to the enclosing scope");
    }

    #[test]
    fn releasing_a_scope_vouches_for_everything_inside_it() {
        let mut g = Guardian::new(GuardMode::Freeze, GuardConfig::default());
        g.release_actor(9);
        for i in 0..30u64 {
            let chain = [100 + (i % 3) as ActorId, 9];
            let v = g.observe(&within(obs(i + 1, i as i64 * 50, OpKind::Write, 100 + i), &chain));
            assert!(!v.froze && v.alert.is_none());
        }
        assert!(g.alerts().is_empty());
    }

    #[test]
    fn idle_windows_are_forgotten() {
        let mut g = Guardian::new(GuardMode::Freeze, GuardConfig::default());
        // 两万条命令，每条一个作业：记住的窗口数不能跟着无限增长。
        for i in 0..20_000u64 {
            let chain = [1000 + i as ActorId, 9];
            let mut o = within(obs(i + 1, i as i64 * 100, OpKind::Write, 100 + i), &chain);
            o.entropy = Some(4.5); // 普通写入
            g.observe(&o);
        }
        assert!(g.tracked_scopes() <= 2 * PRUNE_MIN, "{} windows kept", g.tracked_scopes());
    }

    // ───────────── 分两步的改写；预分配 ─────────────

    #[test]
    fn emptying_a_file_first_does_not_dodge_the_score() {
        let mut g = Guardian::new(GuardMode::Freeze, GuardConfig::default());
        let mut froze_at = None;
        for i in 0..10u64 {
            // 第一步：truncate(path, 0)。
            let mut t = obs(2 * i + 1, i as i64 * 200, OpKind::Truncate, 100 + i);
            t.size_after = 0;
            t.written = 0;
            t.entropy = None;
            t.shared = None;
            t.new_magic = Magic::Empty;
            assert!(!g.observe(&t).suspicious, "emptying a file is not suspicious by itself");
            // 第二步：往这个（现在是空的）文件里写高熵内容。
            let mut w = obs(2 * i + 2, i as i64 * 200 + 50, OpKind::Write, 100 + i);
            w.size_before = 0;
            w.old_entropy = None;
            w.old_magic = Magic::Empty;
            w.shared = None;
            let v = g.observe(&w);
            assert!(v.suspicious, "file #{i}: the two steps together are a whole-file rewrite");
            if v.froze {
                froze_at = Some(i + 1);
                break;
            }
        }
        assert_eq!(froze_at, Some(5));
    }

    #[test]
    fn emptying_logs_and_filling_preallocated_files_is_ordinary() {
        let mut g = Guardian::new(GuardMode::Freeze, GuardConfig::default());
        for i in 0..60u64 {
            // 清空一批日志文件，然后往里面写普通文本。
            let mut t = obs(4 * i + 1, i as i64 * 20, OpKind::Truncate, 100 + i);
            t.size_after = 0;
            t.written = 0;
            t.entropy = None;
            t.new_magic = Magic::Empty;
            assert!(!g.observe(&t).suspicious);
            let mut w = obs(4 * i + 2, i as i64 * 20 + 5, OpKind::Write, 100 + i);
            w.size_before = 0;
            w.old_magic = Magic::Empty;
            w.old_entropy = None;
            w.entropy = Some(4.7);
            w.new_magic = Magic::Text;
            assert!(!g.observe(&w).suspicious);
            // 下载工具：先预分配（只有空洞，没有任何内容），再填入高熵数据。
            let mut p = obs(4 * i + 3, i as i64 * 20 + 10, OpKind::Truncate, 1000 + i);
            p.size_before = 0;
            p.size_after = 1 << 20;
            p.written = 0;
            p.entropy = None;
            p.old_magic = Magic::Empty;
            p.old_entropy = None;
            p.new_magic = Magic::Empty;
            assert!(!g.observe(&p).suspicious);
            let mut f = obs(4 * i + 4, i as i64 * 20 + 15, OpKind::Write, 1000 + i);
            f.size_before = 1 << 20;
            f.size_after = 1 << 20;
            f.written = 1 << 20;
            f.old_magic = Magic::Empty;
            f.old_entropy = None;
            assert!(!g.observe(&f).suspicious, "file #{i}: there was nothing in it to overwrite");
        }
        assert!(g.alerts().is_empty());
    }
}

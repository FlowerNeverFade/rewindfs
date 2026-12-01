//! 事务日志（预写日志，WAL）。
//!
//! 元数据全部在内存里，持久化靠这份**只追加**的日志：每提交一个事务就追加一条记录，
//! 挂载时从头重放即可重建全部状态（配合检查点可以只重放一小段）。
//!
//! 记录格式：`[len: u32][crc32: u32][payload: len 字节]`，payload 是 postcard 编码的 [`JRec`]。
//!
//! 崩溃后的日志尾部可能有三种“坏”情况，恢复时一并处理：
//! 1. 记录没写完（长度不够）→ 截掉；
//! 2. 长度够但内容不对（CRC 不匹配，典型的撕裂写）→ 截掉；
//! 3. 记录完好，但它引用的数据块还没来得及落盘（日志文件和段文件的落盘顺序互不保证）
//!    → 由上层在重放时检查，从这条记录起全部丢弃。
//!
//! 三种情况的处理结果一致：**恢复出来的状态一定是已提交历史的一个前缀**，
//! 不会出现“半个事务”或“事务 N 丢了但 N+1 还在”。

use crate::backend::Backend;
use crate::cdc::ChunkParams;
use crate::guardian::Alert;
use crate::state::{ActorInfo, Txn};
use crate::types::*;
use serde::{Deserialize, Serialize};
use std::sync::Arc;

const JOURNAL_MAGIC: &[u8; 8] = b"RWJNL01\n";
const MAX_RECORD: u32 = 1 << 30;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub enum JRec {
    /// 文件系统诞生时写下的第一条记录：创建时间、根目录属主、分块参数。
    Genesis {
        time: TimeNs,
        uid: u32,
        gid: u32,
        region_size: u32,
        chunk_min: u32,
        chunk_avg: u32,
        chunk_max: u32,
    },
    Txn(Txn),
    Actor(ActorInfo),
    Alert(Alert),
    AlertState {
        id: u32,
        state: u8,
    },
}

pub fn journal_name(epoch: u32) -> String {
    format!("journal-{epoch:06}.log")
}
pub fn checkpoint_name(epoch: u32) -> String {
    format!("checkpoint-{epoch:06}.ckpt")
}
pub fn parse_epoch(name: &str, prefix: &str, suffix: &str) -> Option<u32> {
    name.strip_prefix(prefix)?.strip_suffix(suffix)?.parse().ok()
}

pub struct Journal {
    backend: Arc<dyn Backend>,
    pub epoch: u32,
    name: String,
    pub bytes: u64,
    unsynced: bool,
}

impl Journal {
    /// 读出一个日志文件里所有完好的记录，返回 (记录, 每条记录结束处的偏移)。
    pub fn read(backend: &dyn Backend, epoch: u32) -> Result<(Vec<JRec>, Vec<u64>)> {
        let name = journal_name(epoch);
        let data = backend.read_all(&name)?;
        let mut recs = Vec::new();
        let mut ends = Vec::new();
        if data.len() < JOURNAL_MAGIC.len() || &data[..8] != JOURNAL_MAGIC {
            return Ok((recs, ends));
        }
        let mut pos = 8usize;
        while pos + 8 <= data.len() {
            let len = u32::from_le_bytes(data[pos..pos + 4].try_into().unwrap());
            let crc = u32::from_le_bytes(data[pos + 4..pos + 8].try_into().unwrap());
            if len > MAX_RECORD || pos + 8 + len as usize > data.len() {
                break;
            }
            let payload = &data[pos + 8..pos + 8 + len as usize];
            if crc32fast::hash(payload) != crc {
                break;
            }
            match postcard::from_bytes::<JRec>(payload) {
                Ok(r) => recs.push(r),
                Err(_) => break,
            }
            pos += 8 + len as usize;
            ends.push(pos as u64);
        }
        Ok((recs, ends))
    }

    /// 打开日志用于追加。`valid_len` 是重放时确认有效的长度，其后的内容会被截掉。
    pub fn open(backend: Arc<dyn Backend>, epoch: u32, valid_len: u64) -> Result<Journal> {
        let name = journal_name(epoch);
        let cur = backend.len(&name)?;
        let mut bytes = valid_len;
        if cur > valid_len {
            backend.truncate(&name, valid_len)?;
        }
        if valid_len < JOURNAL_MAGIC.len() as u64 {
            backend.truncate(&name, 0)?;
            backend.append(&name, JOURNAL_MAGIC)?;
            bytes = JOURNAL_MAGIC.len() as u64;
        }
        Ok(Journal { backend, epoch, name, bytes, unsynced: true })
    }

    pub fn append(&mut self, rec: &JRec) -> Result<()> {
        let payload = postcard::to_allocvec(rec).map_err(|e| FsError::with(Errno::EIO, format!("journal encode: {e}")))?;
        let mut buf = Vec::with_capacity(payload.len() + 8);
        buf.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        buf.extend_from_slice(&crc32fast::hash(&payload).to_le_bytes());
        buf.extend_from_slice(&payload);
        self.backend.append(&self.name, &buf)?;
        self.bytes += buf.len() as u64;
        self.unsynced = true;
        Ok(())
    }

    pub fn sync(&mut self) -> Result<()> {
        if self.unsynced {
            self.backend.sync(&self.name)?;
            self.unsynced = false;
        }
        Ok(())
    }
}

pub fn genesis(time: TimeNs, uid: u32, gid: u32, p: &ChunkParams) -> JRec {
    JRec::Genesis { time, uid, gid, region_size: crate::REGION_SIZE as u32, chunk_min: p.min as u32, chunk_avg: p.avg as u32, chunk_max: p.max as u32 }
}

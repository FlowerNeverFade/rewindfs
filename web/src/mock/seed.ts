/**
 * `sim.reset {seed:"project"}` 的预置内容（mock 版）—— 路径清单与 SPEC 5.3 一致：
 * 一个小型 Rust 工程 + 笔记 + 照片目录，外加约 10 分钟的“正常工作”历史。
 * 真实内核自带它自己的种子；场景脚本只依赖路径，不依赖这里的具体内容。
 */
import { prng } from '../lib/bytes';

export interface SeedActor {
  key: string;
  comm: string;
  cmdline: string;
  parent?: string;
  pid: number;
  label?: string;
}

export type SeedStep =
  | { t: number; actor: string; op: 'mkdir'; path: string }
  | { t: number; actor: string; op: 'write'; path: string; text: string; append?: boolean }
  | { t: number; actor: string; op: 'rm'; path: string }
  | { t: number; actor: string; op: 'mv'; path: string; to: string };

export interface SeedPlan {
  /** 历史总跨度（毫秒）；各步骤的 t 是相对起点的偏移 */
  span_ms: number;
  actors: SeedActor[];
  steps: SeedStep[];
}

const README_1 = `# orderd

一个用 Rust 写的小型订单服务：读取配置、校验登录令牌、把订单写进本地数据库。

## 目录

- \`src/\`    服务代码
- \`tests/\`  集成测试
- \`docs/\`   设计与接口说明
- \`data/\`   演示数据（CSV）
`;

const README_2 =
  README_1 +
  `
## 运行

\`\`\`sh
cp .env.example .env     # 填入数据库口令与签名密钥
cargo run -- --config ./orderd.toml
\`\`\`
`;

const README_3 = README_2.replace(
  '一个用 Rust 写的小型订单服务',
  '一个用 Rust 写的小型订单服务（课程演示用）',
) + `
## 状态

- [x] 配置加载
- [x] 令牌校验
- [ ] 订单导出
`;

const CARGO = `[package]
name = "orderd"
version = "0.3.1"
edition = "2021"
license = "MIT"

[dependencies]
serde = { version = "1", features = ["derive"] }
toml = "0.8"
hmac = "0.12"
sha2 = "0.10"
rusqlite = { version = "0.31", features = ["bundled"] }
thiserror = "1"

[dev-dependencies]
tempfile = "3"
`;

const MAIN_1 = `use orderd::{config::Config, db::Db};

fn main() {
    let cfg = Config::load("orderd.toml").expect("load config");
    let db = Db::open(&cfg.database_path).expect("open database");
    println!("orderd listening on {}", cfg.listen);
    let _ = db;
}
`;

const MAIN_2 = `use std::env;
use std::process::ExitCode;

use orderd::{config::Config, db::Db};

fn main() -> ExitCode {
    let path = env::args().nth(2).unwrap_or_else(|| "orderd.toml".to_string());
    let cfg = match Config::load(&path) {
        Ok(cfg) => cfg,
        Err(err) => {
            eprintln!("orderd: cannot load {path}: {err}");
            return ExitCode::from(2);
        }
    };
    let db = Db::open(&cfg.database_path).expect("open database");
    println!("orderd listening on {}", cfg.listen);
    let _ = db;
    ExitCode::SUCCESS
}
`;

const MAIN_3 = MAIN_2.replace(
  `    let db = Db::open(&cfg.database_path).expect("open database");
    println!("orderd listening on {}", cfg.listen);
    let _ = db;
    ExitCode::SUCCESS`,
  `    let db = match Db::open(&cfg.database_path) {
        Ok(db) => db,
        Err(err) => {
            eprintln!("orderd: cannot open database: {err}");
            return ExitCode::from(3);
        }
    };
    println!("orderd listening on {} ({} orders on disk)", cfg.listen, db.count_orders());
    orderd::serve(cfg, db);
    ExitCode::SUCCESS`,
);

const MAIN_4 = MAIN_3.replace('orderd: cannot load {path}: {err}', 'orderd: cannot load config {path}: {err}');

const LIB = `//! orderd：订单服务的库部分。

pub mod auth;
pub mod config;
pub mod db;

use config::Config;
use db::Db;

/// 进入请求循环。演示工程里只打印一行就返回。
pub fn serve(cfg: Config, db: Db) {
    let _ = (cfg, db);
}
`;

const CONFIG_1 = `use std::fs;

use serde::Deserialize;

#[derive(Debug, Clone, Deserialize)]
pub struct Config {
    pub listen: String,
    pub database_path: String,
    pub token_ttl_secs: u64,
}

#[derive(Debug, thiserror::Error)]
pub enum ConfigError {
    #[error("io: {0}")]
    Io(#[from] std::io::Error),
    #[error("parse: {0}")]
    Parse(#[from] toml::de::Error),
}

impl Config {
    pub fn load(path: &str) -> Result<Config, ConfigError> {
        let text = fs::read_to_string(path)?;
        Ok(toml::from_str(&text)?)
    }
}
`;

const CONFIG_2 = CONFIG_1.replace(
  `    pub token_ttl_secs: u64,
}`,
  `    #[serde(default = "default_ttl")]
    pub token_ttl_secs: u64,
    #[serde(default)]
    pub read_only: bool,
}

fn default_ttl() -> u64 {
    3600
}`,
);

const DB_1 = `use rusqlite::{params, Connection};

pub struct Db {
    conn: Connection,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Order {
    pub id: i64,
    pub user_id: i64,
    pub amount_cents: i64,
    pub status: String,
}

impl Db {
    pub fn open(path: &str) -> rusqlite::Result<Db> {
        let conn = Connection::open(path)?;
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS orders (
                 id INTEGER PRIMARY KEY,
                 user_id INTEGER NOT NULL,
                 amount_cents INTEGER NOT NULL,
                 status TEXT NOT NULL
             );",
        )?;
        Ok(Db { conn })
    }

    pub fn insert_order(&self, o: &Order) -> rusqlite::Result<()> {
        self.conn.execute(
            "INSERT INTO orders (id, user_id, amount_cents, status) VALUES (?1, ?2, ?3, ?4)",
            params![o.id, o.user_id, o.amount_cents, o.status],
        )?;
        Ok(())
    }

    pub fn count_orders(&self) -> i64 {
        self.conn
            .query_row("SELECT COUNT(*) FROM orders", [], |r| r.get(0))
            .unwrap_or(0)
    }
}
`;

const DB_2 = DB_1.replace(
  `    pub fn count_orders(&self) -> i64 {`,
  `    pub fn orders_of(&self, user_id: i64) -> rusqlite::Result<Vec<Order>> {
        let mut stmt = self
            .conn
            .prepare("SELECT id, user_id, amount_cents, status FROM orders WHERE user_id = ?1 ORDER BY id")?;
        let rows = stmt.query_map([user_id], |r| {
            Ok(Order { id: r.get(0)?, user_id: r.get(1)?, amount_cents: r.get(2)?, status: r.get(3)? })
        })?;
        rows.collect()
    }

    pub fn count_orders(&self) -> i64 {`,
);

const AUTH_1 = `use hmac::{Hmac, Mac};
use sha2::Sha256;

type HmacSha256 = Hmac<Sha256>;

/// 令牌格式：\`<user_id>.<expires_at>.<hex(hmac)>\`
pub fn sign(user_id: i64, expires_at: u64, key: &[u8]) -> String {
    let payload = format!("{user_id}.{expires_at}");
    let mut mac = HmacSha256::new_from_slice(key).expect("hmac key");
    mac.update(payload.as_bytes());
    let tag = mac.finalize().into_bytes();
    format!("{payload}.{}", hex(&tag))
}

pub fn verify(token: &str, now: u64, key: &[u8]) -> Option<i64> {
    let mut parts = token.splitn(3, '.');
    let user_id: i64 = parts.next()?.parse().ok()?;
    let expires_at: u64 = parts.next()?.parse().ok()?;
    let tag = parts.next()?;
    if sign(user_id, expires_at, key).rsplit('.').next()? != tag {
        return None;
    }
    (expires_at > now).then_some(user_id)
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}
`;

const AUTH_2 = AUTH_1.replace(
  `    if sign(user_id, expires_at, key).rsplit('.').next()? != tag {
        return None;
    }`,
  `    let expected = sign(user_id, expires_at, key);
    if !constant_time_eq(expected.rsplit('.').next()?.as_bytes(), tag.as_bytes()) {
        return None;
    }`,
).replace(
  `fn hex(bytes: &[u8]) -> String {`,
  `/// 逐字节比较且不提前返回，避免通过耗时猜出签名。
fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn hex(bytes: &[u8]) -> String {`,
);

const AUTH_3 = AUTH_2.replace(
  `    (expires_at > now).then_some(user_id)`,
  `    // 过期时间留 5 秒时钟偏差
    (expires_at + 5 > now).then_some(user_id)`,
);

const T_BASIC = `use orderd::db::{Db, Order};

#[test]
fn insert_then_count() {
    let dir = tempfile::tempdir().unwrap();
    let db = Db::open(dir.path().join("t.db").to_str().unwrap()).unwrap();
    assert_eq!(db.count_orders(), 0);
    db.insert_order(&Order { id: 1, user_id: 7, amount_cents: 1299, status: "paid".into() }).unwrap();
    assert_eq!(db.count_orders(), 1);
}
`;

const T_AUTH_1 = `use orderd::auth::{sign, verify};

const KEY: &[u8] = b"test-key";

#[test]
fn round_trip() {
    let token = sign(42, 2_000, KEY);
    assert_eq!(verify(&token, 1_000, KEY), Some(42));
}

#[test]
fn expired_token_is_rejected() {
    let token = sign(42, 2_000, KEY);
    assert_eq!(verify(&token, 3_000, KEY), None);
}
`;

const T_AUTH_2 =
  T_AUTH_1 +
  `
#[test]
fn tampered_token_is_rejected() {
    let token = sign(42, 2_000, KEY).replace("42.", "43.");
    assert_eq!(verify(&token, 1_000, KEY), None);
}
`;

const DESIGN_1 = `# 设计说明

## 目标

- 单机、单进程，能在一台小机器上跑。
- 订单写入必须落盘后才返回成功。
- 登录令牌无状态：服务端只保存一把签名密钥。

## 模块

| 模块 | 职责 |
|---|---|
| \`config\` | 读取并校验 TOML 配置 |
| \`auth\`   | 令牌的签发与校验（HMAC-SHA256） |
| \`db\`     | 订单表的读写（SQLite） |

## 数据流

请求 → 校验令牌 → 解析订单 → 写库 → 返回订单号
`;

const DESIGN_2 =
  DESIGN_1 +
  `
## 待定

- 导出功能放在服务里还是单独的命令行工具？
- 令牌过期时间目前是配置项，默认一小时。
`;

const API = `# 接口说明

## POST /orders

请求头：\`Authorization: Bearer <token>\`

\`\`\`json
{ "user_id": 42, "amount_cents": 1299 }
\`\`\`

返回：

\`\`\`json
{ "id": 1007, "status": "pending" }
\`\`\`

## GET /orders?user_id=42

返回该用户的全部订单，按订单号升序。

## 错误

| 状态码 | 含义 |
|---|---|
| 401 | 令牌缺失、过期或签名不对 |
| 422 | 请求体字段不合法 |
| 503 | 数据库只读或不可用 |
`;

const ENV = `# 本地开发用，不要提交到仓库
ORDERD_DB_PASSWORD=correct-horse-battery-staple
ORDERD_SIGNING_KEY=6f1c9a0e5b7d4c2f8a3e1d0b9c7f5a2e
ORDERD_LISTEN=127.0.0.1:8080
`;

const TODO_1 = `# 待办

- [ ] 把令牌比较改成常数时间
- [ ] 给 db 加按用户查询
- [ ] 写周报
`;
const TODO_2 = TODO_1.replace('- [ ] 把令牌比较改成常数时间', '- [x] 把令牌比较改成常数时间');
const TODO_3 = TODO_2.replace('- [ ] 给 db 加按用户查询', '- [x] 给 db 加按用户查询') + '- [ ] 周五前把演示数据整理好\n';
const TODO_4 = TODO_3 + '- [ ] 备份笔记本（一直没做……）\n';

const MEETING = `# 2026-11-28 周会

参加：alice、bob、carol

1. 订单服务本周进展
   - 配置加载、令牌校验已完成，测试通过。
   - 数据库层还缺按用户查询。
2. 下周
   - alice：补查询接口；整理演示数据。
   - bob：评估导出功能的两种方案。
3. 其它
   - 上周有人误删了共享目录里的周报模板，没有备份，重写花了一下午。
`;

const PHOTOS = `这个目录用来放照片。

演示里它是空的：你可以用终端在这里创建文件，
或者把别处的文件 cp 过来，观察“相同内容只存一份”。
`;

function usersCsv(): string {
  const r = prng(20261128);
  const family = ['王', '李', '张', '刘', '陈', '杨', '黄', '赵', '吴', '周', '徐', '孙', '马', '朱', '胡', '郭', '何', '林'];
  const given = ['伟', '芳', '娜', '敏', '静', '磊', '洋', '勇', '艳', '杰', '娟', '涛', '明', '超', '霞', '平', '刚', '桂英', '子涵', '雨桐', '浩然', '欣怡'];
  const city = ['北京', '上海', '广州', '深圳', '杭州', '成都', '武汉', '西安', '南京', '重庆', '苏州', '长沙'];
  const lines = ['id,name,city,email,joined,level'];
  for (let i = 1; i <= 150; i++) {
    const name = family[(r() * family.length) | 0] + given[(r() * given.length) | 0];
    const y = 2021 + ((r() * 6) | 0);
    const m = 1 + ((r() * 12) | 0);
    const d = 1 + ((r() * 28) | 0);
    const date = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    const level = ['普通', '银卡', '金卡'][(r() * 3) | 0];
    lines.push(`${1000 + i},${name},${city[(r() * city.length) | 0]},user${1000 + i}@example.com,${date},${level}`);
  }
  return lines.join('\n') + '\n';
}

function ordersRows(from: number, count: number, seed: number): string[] {
  const r = prng(seed);
  const status = ['pending', 'paid', 'paid', 'paid', 'shipped', 'shipped', 'refunded'];
  const rows: string[] = [];
  for (let i = 0; i < count; i++) {
    const id = from + i;
    const user = 1001 + ((r() * 150) | 0);
    const cents = 500 + ((r() * 250000) | 0);
    const day = 1 + ((r() * 28) | 0);
    const hh = (r() * 24) | 0;
    const mm = (r() * 60) | 0;
    const ss = (r() * 60) | 0;
    const ts = `2026-11-${String(day).padStart(2, '0')}T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
    rows.push(`${id},${user},${cents},${status[(r() * status.length) | 0]},${ts},sku-${(r() * 0xfffff) | 0}`);
  }
  return rows;
}

function ordersCsv(): string {
  return ['id,user_id,amount_cents,status,created_at,sku', ...ordersRows(50001, 780, 7)].join('\n') + '\n';
}

function reportTxt(extra = false): string {
  const r = prng(99);
  const lines = ['十一月经营周报', '================', ''];
  for (let w = 1; w <= 4; w++) {
    lines.push(`第 ${w} 周`);
    const orders = 130 + ((r() * 60) | 0);
    const refunds = 2 + ((r() * 9) | 0);
    lines.push(`  订单数：${orders}    退款：${refunds}    退款率：${((refunds / orders) * 100).toFixed(1)}%`);
    lines.push(`  备注：${['发货正常。', '周三数据库维护两小时。', '促销活动带来一波小高峰。', '周末订单略少。'][w - 1]}`);
    lines.push('');
  }
  if (extra) lines.push('小结：本月订单量平稳，退款率低于上月。', '');
  return lines.join('\n');
}

export function buildSeed(): SeedPlan {
  const S = 1000;
  const steps: SeedStep[] = [];
  const mk = (t: number, actor: string, path: string) => steps.push({ t, actor, op: 'mkdir', path });
  const wr = (t: number, actor: string, path: string, text: string, append = false) =>
    steps.push({ t, actor, op: 'write', path, text, append });

  // 0:00  git clone —— 一次性把工程拉下来（一阵密集但正常的批量写入）
  let t = 0;
  const clone: [string, string][] = [
    ['/project/README.md', README_1],
    ['/project/Cargo.toml', CARGO],
    ['/project/.env', ENV],
    ['/project/src/main.rs', MAIN_1],
    ['/project/src/lib.rs', LIB],
    ['/project/src/config.rs', CONFIG_1],
    ['/project/src/db.rs', DB_1],
    ['/project/src/auth.rs', AUTH_1],
    ['/project/tests/basic.rs', T_BASIC],
    ['/project/tests/auth.rs', T_AUTH_1],
    ['/project/docs/design.md', DESIGN_1],
    ['/project/docs/api.md', API],
    ['/project/data/users.csv', usersCsv()],
    ['/project/data/orders.csv', ordersCsv()],
    ['/project/data/report.txt', reportTxt()],
  ];
  mk(t, 'git', '/project');
  for (const d of ['src', 'tests', 'docs', 'data']) mk((t += 20), 'git', `/project/${d}`);
  for (const [p, text] of clone) wr((t += 45), 'git', p, text);

  // 0:20  alice 自己的目录
  mk(20 * S, 'bash', '/notes');
  wr(21 * S, 'vim1', '/notes/todo.md', TODO_1);
  wr(34 * S, 'vim1', '/notes/meeting-2026-11-28.md', MEETING);
  mk(41 * S, 'bash', '/photos');
  wr(42 * S, 'bash', '/photos/readme.txt', PHOTOS);

  // 1:10 起：正常的编辑节奏 —— 改、保存、再改
  wr(70 * S, 'vim2', '/project/src/main.rs', MAIN_2);
  wr(118 * S, 'vim2', '/project/src/auth.rs', AUTH_2);
  wr(131 * S, 'vim2', '/project/tests/auth.rs', T_AUTH_2);
  wr(140 * S, 'vim1', '/notes/todo.md', TODO_2);
  wr(176 * S, 'vim2', '/project/README.md', README_2);
  wr(214 * S, 'vim3', '/project/src/db.rs', DB_2);
  wr(249 * S, 'vim3', '/project/src/main.rs', MAIN_3);
  wr(262 * S, 'vim1', '/notes/todo.md', TODO_3);
  // 4:50  cargo fmt 一口气改写三个源文件（内容几乎不变）
  wr(290 * S, 'fmt', '/project/src/main.rs', MAIN_3 + '\n');
  wr(290 * S + 60, 'fmt', '/project/src/db.rs', DB_2 + '\n');
  wr(290 * S + 120, 'fmt', '/project/src/auth.rs', AUTH_2 + '\n');
  wr(331 * S, 'vim3', '/project/src/config.rs', CONFIG_2);
  wr(352 * S, 'vim3', '/project/docs/design.md', DESIGN_2);
  // 6:20  导入一批新订单：往 CSV 末尾追加
  wr(380 * S, 'py', '/project/data/orders.csv', ordersRows(50781, 24, 31).join('\n') + '\n', true);
  wr(381 * S, 'py', '/project/data/report.txt', reportTxt(true));
  wr(420 * S, 'vim4', '/project/src/auth.rs', AUTH_3 + '\n');
  // 7:20  临时文件：建了又删
  wr(441 * S, 'bash', '/project/notes.tmp', '回头把这段挪进 design.md\n');
  steps.push({ t: 458 * S, actor: 'rm0', op: 'rm', path: '/project/notes.tmp' });
  wr(486 * S, 'vim4', '/project/src/main.rs', MAIN_4 + '\n');
  wr(517 * S, 'vim4', '/project/README.md', README_3);
  wr(549 * S, 'vim1', '/notes/todo.md', TODO_4);
  wr(566 * S, 'py', '/project/data/orders.csv', ordersRows(50805, 12, 57).join('\n') + '\n', true);

  return {
    span_ms: 600 * S,
    actors: [
      { key: 'bash', comm: 'bash', cmdline: '-bash', pid: 1000, label: 'alice' },
      { key: 'git', comm: 'git', cmdline: 'git clone https://git.example.com/alice/orderd.git project', parent: 'bash', pid: 1004 },
      { key: 'vim1', comm: 'vim', cmdline: 'vim notes/todo.md notes/meeting-2026-11-28.md', parent: 'bash', pid: 1011 },
      { key: 'vim2', comm: 'vim', cmdline: 'vim project/src/main.rs', parent: 'bash', pid: 1019 },
      { key: 'vim3', comm: 'vim', cmdline: 'vim project/src/db.rs', parent: 'bash', pid: 1033 },
      { key: 'fmt', comm: 'rustfmt', cmdline: 'cargo fmt', parent: 'bash', pid: 1046 },
      { key: 'py', comm: 'python3', cmdline: 'python3 tools/import_orders.py', parent: 'bash', pid: 1052 },
      { key: 'vim4', comm: 'vim', cmdline: 'vim project/src/auth.rs', parent: 'bash', pid: 1067 },
      { key: 'rm0', comm: 'rm', cmdline: 'rm project/notes.tmp', parent: 'bash', pid: 1071 },
    ],
    steps,
  };
}

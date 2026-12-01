//! 演示用的示例工程（`sim.reset {seed: "project"}`）。
//!
//! 预置一个小型 Rust 工程和几份笔记，并附带约十分钟的“正常工作”历史
//! （克隆、编辑、导出数据），这样页面一打开，时间轴上就有内容可看。
//! 这里的一切都通过内核的正常接口完成 —— 它们是真实的事务、真实的版本。

use crate::api::{sim_mkdir, ApiEnv};
use crate::fs::Fs;
use crate::types::*;

const README: &str = r#"# acme-ledger

一个小而完整的记账服务：导入订单、按用户汇总、导出报表。

## 快速开始

```bash
cargo run -- --config config.toml import data/orders.csv
cargo run -- report --month 2026-11
```

## 目录

- `src/main.rs`   命令行入口
- `src/lib.rs`    核心逻辑：解析、汇总
- `src/config.rs` 配置加载
- `src/db.rs`     存储层
- `src/auth.rs`   访问令牌校验
- `data/`         示例数据
- `docs/`         设计文档

## 约定

1. 金额一律用“分”为单位的整数，避免浮点误差。
2. 任何会修改数据的命令都必须支持 `--dry-run`。
3. 提交之前跑一遍 `cargo test`。
"#;

const CARGO_TOML: &str = r#"[package]
name = "acme-ledger"
version = "0.3.1"
edition = "2021"
description = "A tiny bookkeeping service"

[dependencies]
serde = { version = "1", features = ["derive"] }
csv = "1"

[dev-dependencies]
tempfile = "3"

[profile.release]
lto = "thin"
"#;

const MAIN_RS: &str = r#"use acme_ledger::{config::Config, db::Db, summarize};
use std::env;
use std::process::ExitCode;

fn usage() -> ExitCode {
    eprintln!("usage: acme-ledger [--config FILE] <import FILE | report --month YYYY-MM>");
    ExitCode::from(2)
}

fn main() -> ExitCode {
    let args: Vec<String> = env::args().skip(1).collect();
    let mut config_path = String::from("config.toml");
    let mut rest = &args[..];
    if let [flag, path, tail @ ..] = rest {
        if flag == "--config" {
            config_path = path.clone();
            rest = tail;
        }
    }
    let config = match Config::load(&config_path) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("cannot load {config_path}: {e}");
            return ExitCode::FAILURE;
        }
    };
    let mut db = Db::open(&config.database);
    match rest {
        [cmd, file] if cmd == "import" => match db.import_csv(file) {
            Ok(n) => println!("imported {n} orders"),
            Err(e) => {
                eprintln!("import failed: {e}");
                return ExitCode::FAILURE;
            }
        },
        [cmd, flag, month] if cmd == "report" && flag == "--month" => {
            for line in summarize(&db, month) {
                println!("{line}");
            }
        }
        _ => return usage(),
    }
    ExitCode::SUCCESS
}
"#;

const LIB_RS: &str = r#"//! acme-ledger 的核心逻辑。

pub mod auth;
pub mod config;
pub mod db;

use db::Db;
use std::collections::BTreeMap;

/// 一笔订单。金额以“分”为单位。
#[derive(Debug, Clone, PartialEq)]
pub struct Order {
    pub id: u64,
    pub user: String,
    pub month: String,
    pub cents: i64,
}

/// 解析一行 CSV：`id,user,date,amount`。
pub fn parse_order(line: &str) -> Option<Order> {
    let mut it = line.split(',');
    let id = it.next()?.trim().parse().ok()?;
    let user = it.next()?.trim().to_string();
    let date = it.next()?.trim();
    let amount: f64 = it.next()?.trim().parse().ok()?;
    Some(Order { id, user, month: date.get(..7)?.to_string(), cents: (amount * 100.0).round() as i64 })
}

/// 按用户汇总某个月的订单。
pub fn summarize(db: &Db, month: &str) -> Vec<String> {
    let mut by_user: BTreeMap<&str, (u32, i64)> = BTreeMap::new();
    for o in db.orders().iter().filter(|o| o.month == month) {
        let e = by_user.entry(&o.user).or_default();
        e.0 += 1;
        e.1 += o.cents;
    }
    by_user
        .into_iter()
        .map(|(user, (n, cents))| format!("{user:<12} {n:>4} orders  {:>10.2}", cents as f64 / 100.0))
        .collect()
}
"#;

const CONFIG_RS: &str = r#"use std::fs;
use std::io;

/// 运行配置。
#[derive(Debug, Clone)]
pub struct Config {
    pub database: String,
    pub listen: String,
    pub max_upload_mb: u32,
}

impl Default for Config {
    fn default() -> Self {
        Config { database: "ledger.db".into(), listen: "127.0.0.1:8080".into(), max_upload_mb: 16 }
    }
}

impl Config {
    /// 读取 `key = "value"` 形式的配置文件；缺失的项使用默认值。
    pub fn load(path: &str) -> io::Result<Config> {
        let text = fs::read_to_string(path)?;
        let mut cfg = Config::default();
        for line in text.lines() {
            let line = line.trim();
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            let Some((key, value)) = line.split_once('=') else { continue };
            let value = value.trim().trim_matches('"');
            match key.trim() {
                "database" => cfg.database = value.to_string(),
                "listen" => cfg.listen = value.to_string(),
                "max_upload_mb" => cfg.max_upload_mb = value.parse().unwrap_or(cfg.max_upload_mb),
                _ => {}
            }
        }
        Ok(cfg)
    }
}
"#;

const DB_RS: &str = r#"use crate::{parse_order, Order};
use std::fs;
use std::io;

/// 存储层。演示版把全部订单放在内存里。
pub struct Db {
    path: String,
    orders: Vec<Order>,
}

impl Db {
    pub fn open(path: &str) -> Db {
        Db { path: path.to_string(), orders: Vec::new() }
    }

    pub fn path(&self) -> &str {
        &self.path
    }

    pub fn orders(&self) -> &[Order] {
        &self.orders
    }

    /// 从 CSV 导入订单，返回导入的条数。第一行是表头。
    pub fn import_csv(&mut self, file: &str) -> io::Result<usize> {
        let text = fs::read_to_string(file)?;
        let before = self.orders.len();
        self.orders.extend(text.lines().skip(1).filter_map(parse_order));
        Ok(self.orders.len() - before)
    }
}
"#;

const AUTH_RS: &str = r#"//! 访问令牌校验。

/// 常数时间比较，避免通过耗时差异泄露令牌内容。
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b) {
        diff |= x ^ y;
    }
    diff == 0
}

/// 校验 `Authorization: Bearer <token>` 请求头。
pub fn check_bearer(header: Option<&str>, expected: &str) -> bool {
    match header.and_then(|h| h.strip_prefix("Bearer ")) {
        Some(token) => constant_time_eq(token.as_bytes(), expected.as_bytes()),
        None => false,
    }
}
"#;

const TEST_BASIC: &str = r#"use acme_ledger::parse_order;

#[test]
fn parses_a_well_formed_line() {
    let o = parse_order("42, alice, 2026-11-03, 19.90").unwrap();
    assert_eq!(o.id, 42);
    assert_eq!(o.user, "alice");
    assert_eq!(o.month, "2026-11");
    assert_eq!(o.cents, 1990);
}

#[test]
fn rejects_garbage() {
    assert!(parse_order("not,a,valid").is_none());
    assert!(parse_order("").is_none());
}
"#;

const TEST_AUTH: &str = r#"use acme_ledger::auth::{check_bearer, constant_time_eq};

#[test]
fn bearer_token_must_match_exactly() {
    assert!(check_bearer(Some("Bearer s3cret"), "s3cret"));
    assert!(!check_bearer(Some("Bearer s3cre"), "s3cret"));
    assert!(!check_bearer(Some("Basic s3cret"), "s3cret"));
    assert!(!check_bearer(None, "s3cret"));
}

#[test]
fn constant_time_eq_handles_length_mismatch() {
    assert!(!constant_time_eq(b"abc", b"abcd"));
    assert!(constant_time_eq(b"", b""));
}
"#;

const DESIGN_MD: &str = r#"# 设计说明

## 数据流

```
orders.csv ──► parse_order ──► Db ──► summarize ──► 报表
```

## 为什么金额用整数

浮点数无法精确表示 0.1，累加一千次之后误差就会显现。
把“元”乘以 100 存成整数的“分”，加减法永远精确，只有在显示时才换算回来。

## 导入的幂等性

目前重复导入同一个文件会产生重复订单。计划：以订单 id 为主键，
重复的 id 直接跳过，并在结束时报告跳过了多少条。

## 待办

- [ ] 订单 id 去重
- [ ] 报表支持按季度汇总
- [ ] 存储层换成 SQLite
"#;

const API_MD: &str = r#"# HTTP API（草案）

所有请求都需要 `Authorization: Bearer <token>`。

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | /orders/import | 上传 CSV，返回导入条数 |
| GET | /report?month=YYYY-MM | 返回按用户汇总的报表 |
| GET | /healthz | 存活检查，不需要令牌 |

错误统一返回 `{"error": "..."}`，HTTP 状态码表示错误类别。
"#;

const ENV: &str = "LEDGER_TOKEN=change-me-before-deploy\nLEDGER_LISTEN=127.0.0.1:8080\n";

const TODO_MD: &str = r#"# 待办

- [x] 把仓库拉下来，跑通测试
- [ ] 给 import 加上 --dry-run
- [ ] 月底之前把十一月的报表发给财务
- [ ] 问一下运维：生产环境的令牌怎么轮换
"#;

const MEETING_MD: &str = r#"# 周会纪要 2026-11-28

参会：alice、bob、carol

1. 十一月订单量比十月多了约两成，导入脚本没有出问题。
2. bob 提议把存储层换成 SQLite，大家同意，排到下个迭代。
3. carol 提醒：上周有人误删了测试数据目录，花了半天才从备份里找回来。
   结论：重要目录要么有版本管理，要么有快照，不能只靠“小心”。
"#;

const PHOTOS_README: &str = "这里放扫描的发票和收据。文件名格式：YYYY-MM-DD_商户_金额.jpg\n";

struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
}

const USERS: [&str; 12] = ["alice", "bob", "carol", "dave", "erin", "frank", "grace", "heidi", "ivan", "judy", "mallory", "trent"];
const CITIES: [&str; 8] = ["Beijing", "Shanghai", "Shenzhen", "Hangzhou", "Chengdu", "Wuhan", "Nanjing", "Xi'an"];

fn users_csv() -> String {
    let mut rng = Rng(0x00C0_FFEE_1234_5678);
    let mut s = String::from("id,name,email,city,joined\n");
    for (i, u) in USERS.iter().enumerate() {
        let city = CITIES[rng.below(CITIES.len() as u64) as usize];
        s.push_str(&format!("{},{u},{u}@example.com,{city},20{:02}-{:02}-{:02}\n", i + 1, 19 + rng.below(7), 1 + rng.below(12), 1 + rng.below(28)));
    }
    s
}

fn orders_csv(rows: usize) -> String {
    let mut rng = Rng(0x0BAD_5EED_0000_0001);
    let mut s = String::from("id,user,date,amount\n");
    for i in 0..rows {
        let user = USERS[rng.below(USERS.len() as u64) as usize];
        let month = 9 + rng.below(3);
        s.push_str(&format!("{},{user},2026-{:02}-{:02},{}.{:02}\n", 10_001 + i, month, 1 + rng.below(28), 5 + rng.below(495), rng.below(100)));
    }
    s
}

fn report_txt() -> String {
    let mut s = String::from("acme-ledger 月度报表  2026-11\n================================\n\n");
    let mut rng = Rng(0x0000_7E57_AB1E_0001);
    let mut total = 0u64;
    for u in USERS {
        let n = 8 + rng.below(30);
        let cents = n * (2_000 + rng.below(30_000));
        total += cents;
        s.push_str(&format!("{u:<12} {n:>4} orders  {:>12.2}\n", cents as f64 / 100.0));
    }
    s.push_str(&format!("\n合计 {:>31.2}\n", total as f64 / 100.0));
    s
}

/// 建立示例工程。返回“当前用户”（alice 的 shell）的操作者编号。
pub(crate) fn seed_project(fs: &mut Fs, env: &mut ApiEnv) -> Result<ActorId> {
    let now = env.now;
    let at = |secs_ago: i64| now - secs_ago * NS_PER_SEC;
    let ms = |t: TimeNs| t.div_euclid(NS_PER_MS);
    let mut pid = env.next_pid;
    let mut next_pid = || {
        pid += 1;
        pid - 1
    };

    let alice = fs.register_actor(next_pid(), ms(at(620)), "bash", "/usr/bin/bash", "-bash", None, None, Some("alice"))?;
    let git = fs.register_actor(
        next_pid(),
        ms(at(600)),
        "git",
        "/usr/bin/git",
        "git clone https://git.example.com/acme/ledger.git project",
        Some(alice),
        None,
        None,
    )?;
    let vim1 = fs.register_actor(next_pid(), ms(at(430)), "vim", "/usr/bin/vim", "vim notes/todo.md", Some(alice), None, None)?;
    let python =
        fs.register_actor(next_pid(), ms(at(360)), "python3", "/usr/bin/python3", "python3 scripts/export_orders.py --month 2026-11", Some(alice), None, None)?;
    let vim2 = fs.register_actor(next_pid(), ms(at(250)), "vim", "/usr/bin/vim", "vim src/main.rs src/config.rs", Some(alice), None, None)?;
    let vim3 = fs.register_actor(next_pid(), ms(at(100)), "vim", "/usr/bin/vim", "vim README.md", Some(alice), None, None)?;

    let ctx = |t: TimeNs, a: ActorId| Ctx::new(t, a).with_ids(1000, 1000);
    let put = |fs: &mut Fs, t: TimeNs, a: ActorId, path: &str, text: &str| -> Result<()> {
        let c = ctx(t, a);
        let ino = match fs.state().resolve(path, None) {
            Ok(i) => i,
            Err(_) => {
                let (dir, name) = path.rsplit_once('/').unwrap_or(("", path));
                let parent = fs.state().resolve(dir, None)?;
                fs.create(&c, parent, name.as_bytes(), Kind::File, 0o644, 0, None)?
            }
        };
        fs.write_file(&c, ino, text.as_bytes())?;
        Ok(())
    };

    // 10 分钟前：alice 建目录、克隆仓库。
    sim_mkdir(fs, &ctx(at(610), alice), "/notes", false)?;
    sim_mkdir(fs, &ctx(at(608), alice), "/photos", false)?;
    put(fs, at(607), alice, "/photos/readme.txt", PHOTOS_README)?;
    let mut t = at(598);
    for d in ["/project", "/project/src", "/project/tests", "/project/docs", "/project/data"] {
        sim_mkdir(fs, &ctx(t, git), d, false)?;
        t += 40 * NS_PER_MS;
    }
    let orders_v1 = orders_csv(900);
    let files: [(&str, &str); 14] = [
        ("/project/README.md", README),
        ("/project/Cargo.toml", CARGO_TOML),
        ("/project/.env", ENV),
        ("/project/src/main.rs", MAIN_RS),
        ("/project/src/lib.rs", LIB_RS),
        ("/project/src/config.rs", CONFIG_RS),
        ("/project/src/db.rs", DB_RS),
        ("/project/src/auth.rs", AUTH_RS),
        ("/project/tests/basic.rs", TEST_BASIC),
        ("/project/tests/auth.rs", TEST_AUTH),
        ("/project/docs/design.md", DESIGN_MD),
        ("/project/docs/api.md", API_MD),
        ("/project/data/users.csv", &users_csv()),
        ("/project/data/orders.csv", &orders_v1),
    ];
    for (path, text) in files {
        put(fs, t, git, path, text)?;
        t += 55 * NS_PER_MS;
    }

    // 7 分钟前：记笔记。
    put(fs, at(425), vim1, "/notes/todo.md", TODO_MD)?;
    put(fs, at(398), vim1, "/notes/meeting-2026-11-28.md", MEETING_MD)?;

    // 6 分钟前：导出脚本追加了一批新订单，并生成报表。
    let orders_v2 = format!("{orders_v1}{}", &orders_csv(960)[orders_v1.len()..]);
    put(fs, at(352), python, "/project/data/orders.csv", &orders_v2)?;
    put(fs, at(351), python, "/project/data/report.txt", &report_txt())?;

    // 4 分钟前：改代码（两次保存 main.rs，一次 config.rs）。
    let main_v2 = MAIN_RS.replace(
        "    let mut db = Db::open(&config.database);\n",
        "    let dry_run = rest.iter().any(|a| a == \"--dry-run\");\n    let mut db = Db::open(&config.database);\n",
    );
    put(fs, at(236), vim2, "/project/src/main.rs", &main_v2)?;
    let main_v3 = main_v2.replace(
        "        [cmd, file] if cmd == \"import\" => match db.import_csv(file) {\n            Ok(n) => println!(\"imported {n} orders\"),",
        "        [cmd, file, ..] if cmd == \"import\" => match db.import_csv(file) {\n            Ok(n) if dry_run => println!(\"would import {n} orders (dry run)\"),\n            Ok(n) => println!(\"imported {n} orders\"),",
    );
    put(fs, at(204), vim2, "/project/src/main.rs", &main_v3)?;
    let config_v2 = CONFIG_RS.replace("max_upload_mb: 16 }", "max_upload_mb: 32 }");
    put(fs, at(171), vim2, "/project/src/config.rs", &config_v2)?;

    // 1 分半钟前：更新 README 和待办。
    let readme_v2 = README.replace(
        "cargo run -- report --month 2026-11\n",
        "cargo run -- report --month 2026-11\ncargo run -- import data/orders.csv --dry-run   # 只检查，不写入\n",
    );
    put(fs, at(92), vim3, "/project/README.md", &readme_v2)?;
    let todo_v2 = TODO_MD.replace("- [ ] 给 import 加上 --dry-run", "- [x] 给 import 加上 --dry-run");
    put(fs, at(58), vim3, "/notes/todo.md", &todo_v2)?;

    env.next_pid = pid;
    Ok(alice)
}

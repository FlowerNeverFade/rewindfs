//! 经由 JSON API 走一遍三个核心场景 —— 展示网页与命令行用的就是这同一套接口。

use rewind_core::api::{base64_encode, handle_request, ApiEnv, ApiMode};
use rewind_core::cdc::ChunkParams;
use rewind_core::fs::{Fs, Options};
use serde_json::{json, Value};

const NOW_MS: i64 = 1_800_000_000_000;

struct Sim {
    fs: Fs,
    env: ApiEnv,
}

impl Sim {
    fn new() -> Sim {
        let opts = Options { chunk: ChunkParams::new(256, 1024, 4096), ..Options::default() };
        let now = NOW_MS * 1_000_000;
        let mut sim = Sim { fs: Fs::in_memory(opts, now), env: ApiEnv::new(ApiMode::Wasm, now) };
        sim.ok("sim.reset", json!({"seed": "project"}));
        sim
    }
    fn raw(&mut self, method: &str, params: Value) -> Value {
        let resp = handle_request(&mut self.fs, &mut self.env, &json!({"method": method, "params": params}).to_string());
        serde_json::from_str(&resp).expect("response must be valid JSON")
    }
    fn ok(&mut self, method: &str, params: Value) -> Value {
        let v = self.raw(method, params.clone());
        assert_eq!(v["ok"], true, "{method} {params} failed: {v}");
        v["result"].clone()
    }
    fn err(&mut self, method: &str, params: Value) -> String {
        let v = self.raw(method, params.clone());
        assert_eq!(v["ok"], false, "{method} {params} should have failed: {v}");
        v["error"]["code"].as_str().unwrap().to_string()
    }
    fn tick(&mut self, ms: i64) {
        self.ok("sim.clock", json!({"advance_ms": ms}));
    }
    fn head(&mut self) -> u64 {
        self.ok("info", json!({}))["head_seq"].as_u64().unwrap()
    }
    fn text(&mut self, path: &str) -> String {
        self.ok("read", json!({"path": path}))["text"].as_str().unwrap_or_else(|| panic!("{path} is not text")).to_string()
    }
    fn exists(&mut self, path: &str) -> bool {
        self.ok("stat", json!({"path": path}))["exists"].as_bool().unwrap()
    }
    /// 递归列出某个目录下的所有文件及其内容（base64）。
    fn snapshot(&mut self, dir: &str) -> Vec<(String, String)> {
        let mut out = Vec::new();
        let entries = self.ok("tree", json!({"path": dir}))["entries"].as_array().unwrap().clone();
        for e in entries {
            let p = format!("{}/{}", dir.trim_end_matches('/'), e["name"].as_str().unwrap());
            if e["attr"]["kind"] == "dir" {
                out.extend(self.snapshot(&p));
            } else {
                let r = self.ok("read", json!({"path": p, "length": 1_048_576}));
                out.push((p, r["text"].as_str().map(str::to_string).unwrap_or_else(|| r["base64"].as_str().unwrap().to_string())));
            }
        }
        out
    }
    fn noise(&self, n: usize, salt: u64) -> String {
        let mut s = salt.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1;
        let bytes: Vec<u8> = (0..n)
            .map(|_| {
                s ^= s << 13;
                s ^= s >> 7;
                s ^= s << 17;
                s as u8
            })
            .collect();
        base64_encode(&bytes)
    }
}

#[test]
fn seeded_project_has_files_history_and_actors() {
    let mut sim = Sim::new();
    let info = sim.ok("info", json!({}));
    assert_eq!(info["name"], "RewindFS");
    assert_eq!(info["mode"], "wasm");
    assert_eq!(info["config"]["chunk_avg"], 1024);
    assert!(info["head_seq"].as_u64().unwrap() > 30);

    let root: Vec<String> =
        sim.ok("tree", json!({"path": "/"}))["entries"].as_array().unwrap().iter().map(|e| e["name"].as_str().unwrap().to_string()).collect();
    assert_eq!(root, ["notes", "photos", "project"]);
    assert!(sim.text("/project/README.md").contains("acme-ledger"));
    assert!(sim.text("/project/src/main.rs").contains("dry_run"));

    // main.rs：创建 + 三次写入。
    let v = sim.ok("versions", json!({"path": "/project/src/main.rs"}));
    let kinds: Vec<&str> = v["versions"].as_array().unwrap().iter().map(|x| x["kind"].as_str().unwrap()).collect();
    assert_eq!(kinds, ["create", "write", "write", "write"]);
    // 读旧版本。
    let first_write = v["versions"][1]["seq"].as_u64().unwrap();
    let old = sim.ok("read", json!({"path": "/project/src/main.rs", "at": first_write}));
    assert!(!old["text"].as_str().unwrap().contains("dry_run"));
    let old2 = sim.ok("read", json!({"path": "/project/src/main.rs", "at": format!("@{first_write}")}));
    assert_eq!(old["text"], old2["text"]);

    // 追加订单后，新版本与旧版本共享绝大部分数据块。
    let ch = sim.ok("chunks", json!({"path": "/project/data/orders.csv"}));
    let chunks = ch["chunks"].as_array().unwrap();
    let shared = chunks.iter().filter(|c| c["shared"] == true).count();
    assert!(chunks.len() > 10 && shared * 10 >= chunks.len() * 8, "{shared}/{} chunks shared", chunks.len());

    let stats = sim.ok("stats", json!({}));
    assert!(stats["dedup_ratio"].as_f64().unwrap() > 1.3, "history must dedup: {stats}");
    assert!(stats["compression_ratio"].as_f64().unwrap() > 1.3, "text must compress: {stats}");
    assert_eq!(stats["chunk_size_hist"].as_array().unwrap().len(), 16);

    let actors = sim.ok("actors", json!({}));
    let comms: Vec<&str> = actors["actors"].as_array().unwrap().iter().map(|a| a["comm"].as_str().unwrap()).collect();
    assert!(comms.contains(&"bash") && comms.contains(&"git") && comms.contains(&"vim") && comms.contains(&"python3"));

    let log = sim.ok("log", json!({"limit": 5}));
    let ops = log["ops"].as_array().unwrap();
    assert_eq!(ops.len(), 5);
    assert!(ops[0]["seq"].as_u64() > ops[1]["seq"].as_u64(), "log is newest first");
    let only_main = sim.ok("log", json!({"path": "/project/src/main.rs"}));
    assert_eq!(only_main["ops"].as_array().unwrap().len(), 4);

    let tl = sim.ok("timeline", json!({"buckets": 60}));
    let total: u64 = tl["buckets"].as_array().unwrap().iter().map(|b| b["ops"].as_u64().unwrap()).sum();
    assert_eq!(total, info["head_seq"].as_u64().unwrap());
    assert!(tl["to_ms"].as_i64().unwrap() - tl["from_ms"].as_i64().unwrap() > 500_000, "about ten minutes of history");

    // “五分钟前”还没有 --dry-run 这一行。
    let d = sim.ok("diff", json!({"from": "5m", "path": "/project"}));
    let changed: Vec<&str> = d["changes"].as_array().unwrap().iter().map(|c| c["path"].as_str().unwrap()).collect();
    assert!(changed.contains(&"/project/src/main.rs") && changed.contains(&"/project/README.md"), "{changed:?}");
    assert!(!changed.contains(&"/project/Cargo.toml"));
}

/// 场景一：手滑 `rm -rf`，然后倒带。
#[test]
fn scenario_oops_rm_rf() {
    let mut sim = Sim::new();
    let before = sim.snapshot("/project");
    let good = sim.head();
    sim.tick(3000);
    let rm = sim.ok("fs.rm", json!({"path": "/project", "recursive": true}));
    assert_eq!(rm["removed"].as_u64().unwrap(), before.len() as u64 + 5, "files + 5 directories");
    assert!(!sim.exists("/project"));
    assert_eq!(sim.err("read", json!({"path": "/project/README.md"})), "ENOENT");
    // 但是“三秒钟前”它还在。
    assert!(sim.ok("stat", json!({"path": "/project/README.md", "at": good}))["exists"].as_bool().unwrap());
    let then = sim.ok("tree", json!({"path": "/", "at": good, "compare": "now"}));
    let _ = then;
    let cmp = sim.ok("tree", json!({"path": "/", "compare": good}));
    let project = cmp["entries"].as_array().unwrap().iter().find(|e| e["name"] == "project").unwrap().clone();
    assert_eq!(project["status"], "deleted");

    sim.tick(8000);
    let dry = sim.ok("restore", json!({"path": "/project", "at": "10s", "dry_run": true}));
    assert_eq!(dry["seq"], Value::Null);
    assert_eq!(dry["summary"]["files"].as_u64().unwrap(), before.len() as u64);
    let res = sim.ok("restore", json!({"path": "/project", "at": "10s"}));
    assert_eq!(res["at_seq"].as_u64().unwrap(), good);
    assert_eq!(res["summary"]["files"].as_u64().unwrap(), before.len() as u64);
    assert_eq!(sim.snapshot("/project"), before, "everything is back, byte for byte");
    // 恢复没有复制任何数据。
    let op = sim.ok("log", json!({"limit": 1}))["ops"][0].clone();
    assert_eq!(op["kind"], "restore");
    assert_eq!(op["new_bytes"], 0);
}

/// 场景二：AI Agent 暴走；只撤销它做的，人同时做的修改保留。
#[test]
fn scenario_runaway_agent() {
    let mut sim = Sim::new();
    let alice = sim.env.actor;
    let before = sim.snapshot("/project");
    let agent = sim.ok("sim.actor", json!({"comm": "agent", "cmdline": "agent --yolo 'clean up the repo'", "parent": alice, "label": "refactor-session"}))
        ["id"]
        .as_u64()
        .unwrap();
    let worker = sim.ok("sim.actor", json!({"comm": "node", "cmdline": "node tools/apply-patch.js", "parent": agent}))["id"].as_u64().unwrap();
    let a = sim.ok("actors", json!({}));
    let w = a["actors"].as_array().unwrap().iter().find(|x| x["id"].as_u64() == Some(worker)).unwrap().clone();
    assert_eq!(w["root"].as_u64().unwrap(), agent, "the agent's child belongs to the agent's job");

    sim.tick(1000);
    for (i, (path, _)) in before.clone().iter().enumerate().filter(|(_, (p, _))| p.ends_with(".rs") || p.ends_with(".md")) {
        let who = if i % 2 == 0 { agent } else { worker };
        sim.ok("fs.write", json!({"path": path, "text": format!("// rewritten by the agent, pass {i}\n"), "actor": who}));
        sim.tick(120);
    }
    sim.ok("fs.write", json!({"path": "/project/AGENT_NOTES.md", "text": "I cleaned things up!\n", "actor": agent}));
    // 与此同时，人在改自己的笔记。
    sim.ok("fs.write", json!({"path": "/notes/todo.md", "text": "- [ ] 看看 agent 到底在干什么\n", "append": true}));
    let todo = sim.text("/notes/todo.md");
    sim.tick(300);
    sim.ok("fs.rm", json!({"path": "/project/src", "recursive": true, "actor": worker}));
    sim.ok("fs.mv", json!({"from": "/project/tests", "to": "/project/old_tests", "actor": agent}));
    assert!(!sim.exists("/project/src/main.rs"));

    sim.tick(2000);
    let dry = sim.ok("undo", json!({"actor": agent, "dry_run": true}));
    assert!(dry["undone_ops"].as_u64().unwrap() > 15);
    let res = sim.ok("undo", json!({"actor": agent}));
    assert_eq!(res["conflicts"].as_array().unwrap().len(), 0, "{}", res["conflicts"]);
    assert_eq!(sim.snapshot("/project"), before, "the project is exactly as it was before the agent");
    assert_eq!(sim.text("/notes/todo.md"), todo, "the human's own edit is untouched");
    assert!(!sim.exists("/project/AGENT_NOTES.md"));
    // 操作日志里留着完整的经过：谁、何时、做了什么。
    let log = sim.ok("log", json!({"actor": agent, "tree": true, "limit": 500}));
    assert_eq!(log["ops"].as_array().unwrap().len() as u64, dry["undone_ops"].as_u64().unwrap());
}

/// 场景三：批量高熵改写被 Guardian 熔断，随后一键回滚，丢失文件 0。
#[test]
fn scenario_bulk_overwrite_is_frozen_and_rolled_back() {
    let mut sim = Sim::new();
    let alice = sim.env.actor;
    let before_all = sim.snapshot("/");
    let files: Vec<String> = before_all.iter().map(|(p, _)| p.clone()).filter(|p| p.starts_with("/project")).collect();
    let job = sim.ok("sim.actor", json!({"comm": "sync-helper", "cmdline": "./sync-helper --all", "parent": alice}))["id"].as_u64().unwrap();
    sim.tick(1000);

    let mut touched = 0;
    let mut blocked = None;
    for (i, path) in files.iter().enumerate() {
        let size = before_all.iter().find(|(p, _)| p == path).unwrap().1.len().max(600);
        let w = sim.raw("fs.write", json!({"path": path, "base64": sim.noise(size, i as u64), "actor": job}));
        if w["ok"] == false {
            blocked = Some(w["error"].clone());
            break;
        }
        touched += 1;
        let m = sim.raw("fs.mv", json!({"from": path, "to": format!("{path}.locked"), "actor": job}));
        if m["ok"] == false {
            blocked = Some(m["error"].clone());
            break;
        }
        sim.tick(150);
    }
    let blocked = blocked.expect("the job must be stopped before it gets through every file");
    assert_eq!(blocked["code"], "EROFS");
    assert!(blocked["message"].as_str().unwrap().contains("frozen by guardian"));
    assert!(touched <= 6, "frozen after {touched} files (of {})", files.len());

    let st = sim.ok("guardian.status", json!({}));
    assert_eq!(st["mode"], "freeze");
    assert_eq!(st["frozen"], json!([job]));
    let alert = st["alerts"][0].clone();
    assert_eq!(alert["kind"], "ransomware");
    assert_eq!(alert["state"], "active");
    assert_eq!(alert["actor"].as_u64().unwrap(), job);
    assert!(alert["reasons"].as_array().unwrap().len() >= 2);
    let ev = sim.ok("events", json!({"since_seq": 0, "limit": 5000}));
    assert!(ev["ops"].as_array().unwrap().iter().any(|o| o["flags"].as_array().unwrap().contains(&json!("suspicious"))));
    // 别人不受影响。
    sim.ok("fs.write", json!({"path": "/notes/todo.md", "text": "还能写\n", "append": true}));
    let after_alice = sim.snapshot("/notes");

    let rb = sim.ok("guardian.rollback", json!({"alert": alert["id"]}));
    assert_eq!(rb["conflicts"].as_array().unwrap().len(), 0, "{}", rb["conflicts"]);
    let after = sim.snapshot("/project");
    let want: Vec<(String, String)> = before_all.iter().filter(|(p, _)| p.starts_with("/project")).cloned().collect();
    assert_eq!(after, want, "every file is back: lost files = 0");
    assert_eq!(sim.snapshot("/notes"), after_alice);
    let st = sim.ok("guardian.status", json!({}));
    assert_eq!(st["alerts"][0]["state"], "rolled_back");
    // 回滚之后它仍然被冻结，直到被显式放行。
    assert_eq!(sim.err("fs.write", json!({"path": "/project/README.md", "text": "x", "actor": job})), "EROFS");
    sim.ok("guardian.release", json!({"alert": alert["id"]}));
    sim.ok("fs.write", json!({"path": "/project/scratch.txt", "text": "ok now\n", "actor": job}));
}

/// 正常的重活（编译产物、压缩包）不应触发熔断。
#[test]
fn ordinary_heavy_work_is_not_flagged() {
    let mut sim = Sim::new();
    let alice = sim.env.actor;
    let cc = sim.ok("sim.actor", json!({"comm": "cargo", "cmdline": "cargo build --release", "parent": alice}))["id"].as_u64().unwrap();
    let gz = sim.ok("sim.actor", json!({"comm": "gzip", "cmdline": "gzip -r data", "parent": alice}))["id"].as_u64().unwrap();
    // 反复重写一批“目标文件”（中等熵、与旧版本毫不相同）。
    for round in 0..3 {
        for i in 0..30 {
            let text: String = (0..800).map(|k| format!("{:x}", (k * 31 + i * 7 + round * 13) % 251)).collect();
            sim.ok("fs.mkdir", json!({"path": "/project/target", "parents": true, "actor": cc}));
            sim.ok("fs.write", json!({"path": format!("/project/target/unit{i}.o"), "text": text, "actor": cc}));
            sim.tick(20);
        }
    }
    // 把数据文件压缩成 .gz（带 gzip 头的高熵新文件），再删掉原文件。
    for name in ["users.csv", "orders.csv", "report.txt"] {
        let mut gzip = vec![0x1F, 0x8B, 8, 0, 0, 0, 0, 0, 0, 3];
        gzip.extend((0..4000u32).map(|i| (i.wrapping_mul(2_654_435_761) >> 13) as u8));
        sim.ok("fs.write", json!({"path": format!("/project/data/{name}.gz"), "base64": base64_encode(&gzip), "actor": gz}));
        sim.ok("fs.rm", json!({"path": format!("/project/data/{name}"), "actor": gz}));
        sim.tick(50);
    }
    let st = sim.ok("guardian.status", json!({}));
    assert_eq!(st["alerts"].as_array().unwrap().len(), 0, "{}", st["alerts"]);
    assert_eq!(st["frozen"].as_array().unwrap().len(), 0);
}

#[test]
fn cdc_split_shows_why_content_defined_chunking_matters() {
    let mut sim = Sim::new();
    let text: String = (0..4000).map(|i| format!("line {i}: the quick brown fox jumps over the lazy dog\n")).collect();
    let edited = format!("{}INSERTED A FEW BYTES HERE{}", &text[..text.len() / 2], &text[text.len() / 2..]);
    let hashes = |sim: &mut Sim, t: &str, extra: Value| -> Vec<String> {
        let mut p = json!({"text": t});
        p.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        sim.ok("cdc.split", p)["chunks"].as_array().unwrap().iter().map(|c| c["hash"].as_str().unwrap().to_string()).collect()
    };
    let new_chunks = |a: &[String], b: &[String]| b.iter().filter(|h| !a.contains(h)).count();

    let (f1, f2) = (hashes(&mut sim, &text, json!({"fixed": 1024})), hashes(&mut sim, &edited, json!({"fixed": 1024})));
    let (c1, c2) = (hashes(&mut sim, &text, json!({})), hashes(&mut sim, &edited, json!({})));
    let fixed_new = new_chunks(&f1, &f2);
    let cdc_new = new_chunks(&c1, &c2);
    assert!(fixed_new * 2 >= f2.len(), "fixed-size: everything after the insertion changes ({fixed_new}/{})", f2.len());
    assert!(cdc_new <= 3, "content-defined: only the chunks around the insertion change ({cdc_new}/{})", c2.len());
}

#[test]
fn errors_are_reported_with_codes() {
    let mut sim = Sim::new();
    assert_eq!(sim.err("no.such.method", json!({})), "EINVAL");
    assert_eq!(sim.err("read", json!({})), "EINVAL");
    assert_eq!(sim.err("read", json!({"path": "/nope"})), "ENOENT");
    assert_eq!(sim.err("read", json!({"path": "/project"})), "EISDIR");
    assert_eq!(sim.err("fs.mkdir", json!({"path": "/project"})), "EEXIST");
    assert_eq!(sim.err("fs.rm", json!({"path": "/project"})), "EISDIR");
    assert_eq!(sim.err("restore", json!({"path": "/project", "at": "@999999"})), "EINVAL");
    assert_eq!(sim.err("undo", json!({"actor": 9999})), "ENOENT");
    let bad = handle_request(&mut sim.fs, &mut sim.env, "this is not json");
    assert!(bad.contains("\"ok\":false"));
    // 真实挂载模式下，fs.* 被拒绝：文件操作应当走 FUSE。
    sim.env.allow_fs = false;
    assert_eq!(sim.err("fs.write", json!({"path": "/x", "text": "y"})), "EPERM");
    assert_eq!(sim.err("sim.reset", json!({})), "EPERM");
    sim.ok("stats", json!({}));
}

#[test]
fn tags_gc_and_fsck_through_the_api() {
    let mut sim = Sim::new();
    let tagged = sim.ok("tag", json!({"name": "release-0.3.1"}))["seq"].as_u64().unwrap();
    sim.tick(10_000);
    sim.ok(
        "fs.write",
        json!({"path": "/notes/todo.md", "text": "- [ ] 发版
", "append": true}),
    );
    sim.tick(50_000);
    sim.ok("fs.write", json!({"path": "/project/Cargo.toml", "text": "[package]\nname = \"changed\"\n"}));
    assert!(sim.ok("read", json!({"path": "/project/Cargo.toml", "at": "release-0.3.1"}))["text"].as_str().unwrap().contains("acme-ledger"));
    assert_eq!(sim.ok("tags", json!({}))["tags"][0]["seq"].as_u64().unwrap(), tagged);
    let fsck = sim.ok("fsck", json!({"data": true}));
    assert_eq!(fsck["ok"], true, "{fsck}");
    // 只保留最近 30 秒的历史。
    let gc = sim.ok("gc", json!({"keep_ms": 30_000}));
    assert!(gc["pruned_versions"].as_u64().unwrap() > 10);
    assert_eq!(sim.err("read", json!({"path": "/project/Cargo.toml", "at": "release-0.3.1"})), "EINVAL", "the tag is gone with the history it pointed into");
    assert_eq!(sim.err("read", json!({"path": "/project/Cargo.toml", "at": 3})), "ESTALE");
    assert!(sim.text("/project/README.md").contains("acme-ledger"), "current data is untouched");
    assert_eq!(sim.ok("fsck", json!({"data": true}))["ok"], true);
}

/// 良性的“高熵”工作负载不应被熔断：成批写出随机内容的新文件再删掉（临时文件、缓存、下载分片），
/// 以及用新的随机内容改写原本就是随机内容的文件。
#[test]
fn temp_files_and_random_blobs_are_not_flagged() {
    let mut sim = Sim::new();
    let alice = sim.env.actor;
    let job = sim.ok("sim.actor", json!({"comm": "downloader", "cmdline": "downloader --parts 40", "parent": alice}))["id"].as_u64().unwrap();
    sim.ok("fs.mkdir", json!({"path": "/cache", "actor": job}));
    for i in 0..40 {
        let noise = sim.noise(4096, i);
        sim.ok("fs.write", json!({"path": format!("/cache/part{i}.bin"), "base64": noise, "actor": job}));
        sim.tick(10);
    }
    // 把分片改写一遍（随机 → 随机），再全部删掉。
    for i in 0..6 {
        let noise = sim.noise(4096, 1000 + i);
        sim.ok("fs.write", json!({"path": format!("/cache/part{i}.bin"), "base64": noise, "actor": job}));
        sim.tick(10);
    }
    for i in 0..40 {
        sim.ok("fs.rm", json!({"path": format!("/cache/part{i}.bin"), "actor": job}));
        sim.tick(5);
    }
    let st = sim.ok("guardian.status", json!({}));
    assert_eq!(st["alerts"].as_array().unwrap().len(), 0, "{}", st["alerts"]);
    assert_eq!(st["frozen"].as_array().unwrap().len(), 0);
}

/// “先在旁边写出密文、再删掉原文件”的做法同样会被熔断，并且回滚之后原文件全部回来、密文副本被清掉。
#[test]
fn copy_then_delete_pattern_is_frozen_and_rolled_back() {
    let mut sim = Sim::new();
    let alice = sim.env.actor;
    let before = sim.snapshot("/project");
    let job = sim.ok("sim.actor", json!({"comm": "packer", "cmdline": "./packer --all", "parent": alice}))["id"].as_u64().unwrap();
    sim.tick(1000);
    let mut replaced = 0;
    let mut blocked = false;
    for (i, (path, content)) in before.iter().enumerate() {
        let size = content.len().max(600);
        let noise = sim.noise(size, i as u64);
        let w = sim.raw("fs.write", json!({"path": format!("{path}.enc"), "base64": noise, "actor": job}));
        if w["ok"] == false {
            blocked = true;
            break;
        }
        let d = sim.raw("fs.rm", json!({"path": path, "actor": job}));
        if d["ok"] == false {
            blocked = true;
            break;
        }
        replaced += 1;
        sim.tick(150);
    }
    assert!(blocked, "the job must be stopped before it gets through every file");
    assert!(replaced <= 6, "stopped after {replaced} files (of {})", before.len());
    let st = sim.ok("guardian.status", json!({}));
    let alert = st["alerts"][0].clone();
    assert_eq!(alert["kind"], "ransomware");
    let rb = sim.ok("guardian.rollback", json!({"alert": alert["id"]}));
    assert_eq!(rb["conflicts"].as_array().unwrap().len(), 0, "{}", rb["conflicts"]);
    assert_eq!(sim.snapshot("/project"), before, "originals are back and the .enc copies are gone");
}

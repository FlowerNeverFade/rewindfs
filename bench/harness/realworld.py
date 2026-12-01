#!/usr/bin/env python3
"""真实工具负载：tar 解包 / 打包、find、git、cargo build、sqlite、cp -r / rm -rf。

每个负载既是**兼容性测试**（结果必须正确：目录树与参考解包逐项一致、git fsck 通过、编出来的
程序能运行、sqlite 完整性检查通过），也是**性能测试**（墙上时间，三方对比）。

语料：Linux 6.6.1 / 6.6.2 源码（由 corpus.sh 下载、space_offline.py 解包）。
  untar / tarpack / find 用完整的 6.6.1 源码树（约 8 万个文件、1.4 GB）；
  git / cp 用其中的 fs/ kernel/ mm/ include/linux/ 四个目录（约 9 千个文件）。

用法：python3 bench/harness/realworld.py --targets tmpfs,passthru-tmpfs,rewind-tmpfs [--reps 3] [--only untar,git,…]
结果：results/raw/realworld.jsonl
"""
import argparse
import os
import sqlite3
import sys
import textwrap
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import *  # noqa

EX = EVAL + "/corpus/ex"
SUBDIRS = ["fs", "kernel", "mm", "include/linux"]
GIT_ENV = {"GIT_AUTHOR_NAME": "bench", "GIT_AUTHOR_EMAIL": "bench@example.invalid", "GIT_COMMITTER_NAME": "bench",
           "GIT_COMMITTER_EMAIL": "bench@example.invalid", "GIT_AUTHOR_DATE": "2026-12-01T12:00:00+0800",
           "GIT_COMMITTER_DATE": "2026-12-01T12:00:00+0800", "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_CONFIG_SYSTEM": "/dev/null",
           "HOME": EVAL + "/work"}


def env_with(extra):
    e = dict(os.environ)
    e.update(extra)
    return e


def tree_digest(path, *flags):
    return run_json([RWBENCH, "tree", path, "--exclude", ".rewind", *flags], timeout=3600)


def w_untar(t, d, ctx):
    """解包完整的内核源码树（8 万个文件）；随后验证与参考解包逐项一致（含 mtime）。"""
    dst = d + "/linux"
    os.makedirs(dst)
    secs, *_ = timed(["tar", "xf", f"{EX}/linux-tar/linux-6.6.1.tar", "-C", dst, "--strip-components=1", "--no-same-owner"], timeout=7200)
    sync_secs, *_ = timed(["sync", "-f", dst])
    out = {"untar_secs": secs, "syncfs_secs": sync_secs}
    cmp = run_json([RWBENCH, "treecmp", dst, f"{EX}/linux/6.6.1", "--mtime", "--nlink"], check=False, timeout=7200)
    out["verify_equal_to_reference"] = cmp["equal"]
    out["verify_entries"] = cmp["entries_a"]
    out["verify_diffs"] = cmp["diffs"][:5]
    # 读遍所有文件
    out["tarpack_secs"] = timed(f"tar cf - -C {dst} . | cat > /dev/null", timeout=7200)[0]
    # 只走元数据：find 对每个文件 stat 一次
    out["find_stat_secs"] = timed(f"find {dst} -type f -size +0 | wc -l", timeout=7200)[0]
    out["rm_rf_secs"] = timed(["rm", "-rf", dst], timeout=7200)[0]
    return out


def copy_subset(version, dst):
    os.makedirs(dst, exist_ok=True)
    for s in SUBDIRS:
        sh(f"mkdir -p {dst}/{os.path.dirname(s) or '.'} && cp -a {EX}/linux/{version}/{s} {dst}/{s}")


def w_git(t, d, ctx):
    """git：建库并提交 v1（6.6.1 的四个目录），覆盖成 v2 再提交，来回 checkout。"""
    repo = d + "/repo"
    env = env_with(GIT_ENV)
    out = {}
    os.makedirs(repo)
    out["cp_in_secs"] = _time(lambda: copy_subset("6.6.1", repo))
    g = lambda *a: timed(["git", "-C", repo, "-c", "core.fsync=none", "-c", "gc.auto=0", *a], env=env, timeout=3600)[0]  # noqa
    out["init_add_commit_secs"] = g("init", "-q", "-b", "main") + g("add", "-A") + g("commit", "-q", "-m", "v6.6.1")
    out["overlay_secs"] = _time(lambda: [sh(f"cp -a {EX}/linux/6.6.2/{s}/. {repo}/{s}/") for s in SUBDIRS])
    out["add_commit_v2_secs"] = g("add", "-A") + g("commit", "-q", "-m", "v6.6.2")
    out["checkout_v1_secs"] = g("checkout", "-q", "HEAD~1")
    out["checkout_v2_secs"] = g("checkout", "-q", "main")
    out["status_secs"] = g("status", "--porcelain")
    out["repack_secs"] = g("repack", "-a", "-d", "-q")
    rc, head, _ = sh(["git", "-C", repo, "rev-parse", "HEAD"], env=env)
    out["head"] = head.strip()
    rc, fsck_out, fsck_err = sh(["git", "-C", repo, "fsck", "--full", "--strict"], env=env, check=False, timeout=3600)
    out["fsck_ok"] = rc == 0
    rc, st, _ = sh(["git", "-C", repo, "status", "--porcelain"], env=env)
    out["status_clean"] = st.strip() == ""
    # 工作区应当与“v1 上覆盖 v2”的参考目录一致
    ref = ctx["ref"] + "/git-worktree"
    if not os.path.isdir(ref):
        copy_subset("6.6.1", ref)
        for s in SUBDIRS:
            sh(f"cp -a {EX}/linux/6.6.2/{s}/. {ref}/{s}/")
    cmp = run_json([RWBENCH, "treecmp", repo, ref, "--exclude", ".git,.rewind"], check=False, timeout=3600)
    out["verify_equal_to_reference"] = cmp["equal"]
    out["verify_diffs"] = cmp["diffs"][:5]
    ctx.setdefault("git_heads", set()).add(out["head"])
    out["rm_rf_secs"] = timed(["rm", "-rf", repo])[0]
    return out


def _time(fn):
    t0 = time.perf_counter()
    fn()
    return time.perf_counter() - t0


def make_cargo_project(root, modules=48):
    """生成一个没有外部依赖的 Rust 小工程：若干模块、每个模块若干函数；程序打印一个确定的校验值。"""
    os.makedirs(root + "/src", exist_ok=True)
    with open(root + "/Cargo.toml", "w") as f:
        f.write('[package]\nname = "rwdemo"\nversion = "0.1.0"\nedition = "2021"\n\n[workspace]\n\n[profile.dev]\ndebug = 1\n')
    mods = []
    for i in range(modules):
        mods.append(f"mod m{i:02};")
        body = [f"//! 模块 {i}\n", "use std::collections::BTreeMap;\n"]
        for j in range(12):
            body.append(textwrap.dedent(f"""
                pub fn f{j}(x: u64) -> u64 {{
                    let mut m: BTreeMap<u64, Vec<u64>> = BTreeMap::new();
                    for k in 0..(x % 17 + 3) {{
                        m.entry(k % 5).or_default().push(k.wrapping_mul({i * 31 + j * 7 + 1}).rotate_left({(i + j) % 13}));
                    }}
                    m.values().flatten().fold({i + j}u64, |a, b| a.wrapping_mul(1099511628211).wrapping_add(*b))
                }}
            """))
        body.append("pub fn all(x: u64) -> u64 { " + " ^ ".join(f"f{j}(x + {j})" for j in range(12)) + " }\n")
        with open(f"{root}/src/m{i:02}.rs", "w") as f:
            f.write("".join(body))
    with open(root + "/src/main.rs", "w") as f:
        f.write("\n".join(mods) + "\n\nfn main() {\n    let mut acc = 0u64;\n" +
                "".join(f"    acc = acc.rotate_left(7) ^ m{i:02}::all({i});\n" for i in range(modules)) +
                '    println!("rwdemo checksum {acc:016x}");\n}\n')


def w_cargo(t, d, ctx):
    """cargo build：生成的小工程（48 个模块），目标目录也放在被测文件系统上（大量小文件 + 硬链接 + mmap）。"""
    proj = d + "/proj"
    make_cargo_project(proj)
    env = env_with({"CARGO_TARGET_DIR": proj + "/target", "CARGO_HOME": os.environ.get("CARGO_HOME", EVAL + "/cargo"),
                    "CARGO_INCREMENTAL": "1", "CARGO_TERM_COLOR": "never"})
    out = {}
    out["build_secs"], rc, _, err = timed(["cargo", "build", "--offline", "-j", "8"], cwd=proj, env=env, check=False, timeout=3600)
    out["build_ok"] = rc == 0
    if rc != 0:
        out["build_error"] = err[-1500:]
        return out
    rc, o1, _ = sh([proj + "/target/debug/rwdemo"], check=False)
    out["run_ok"] = rc == 0 and o1.startswith("rwdemo checksum")
    out["program_output"] = o1.strip()
    ctx.setdefault("cargo_outputs", set()).add(o1.strip())
    # 改一个模块再编（增量编译：读写 incremental/ 下的大量小文件）
    with open(proj + "/src/m07.rs", "a") as f:
        f.write("\npub fn extra() -> u64 { 42 }\n")
    out["rebuild_secs"], rc2, _, err2 = timed(["cargo", "build", "--offline", "-j", "8"], cwd=proj, env=env, check=False, timeout=3600)
    out["rebuild_ok"] = rc2 == 0
    out["target_files"] = sum(len(f) for _, _, f in os.walk(proj + "/target"))
    out["rm_rf_secs"] = timed(["rm", "-rf", proj])[0]
    return out


def w_sqlite(t, d, ctx):
    """sqlite：200 个事务、每个 1000 行（每次提交都 fsync）；回滚日志模式与 WAL 模式各一遍。"""
    out = {}
    os.makedirs(d + "/db")
    for mode in ("delete", "wal"):
        path = f"{d}/db/test-{mode}.sqlite"
        con = sqlite3.connect(path, isolation_level=None)
        try:
            got = con.execute(f"PRAGMA journal_mode={mode}").fetchone()[0]
            con.execute("PRAGMA synchronous=FULL")
            con.execute("CREATE TABLE t(id INTEGER PRIMARY KEY, k INTEGER, v TEXT)")
            con.execute("CREATE INDEX t_k ON t(k)")
            t0 = time.perf_counter()
            n = 0
            for txn in range(200):
                con.execute("BEGIN")
                con.executemany("INSERT INTO t(k, v) VALUES (?, ?)", [((n + i) * 2654435761 % 100003, f"row-{n + i}-" + "x" * ((n + i) % 40)) for i in range(1000)])
                con.execute("COMMIT")
                n += 1000
            out[f"{mode}_insert_secs"] = time.perf_counter() - t0
            out[f"{mode}_txn_per_sec"] = 200 / out[f"{mode}_insert_secs"]
            t0 = time.perf_counter()
            s = con.execute("SELECT count(*), sum(k), sum(length(v)) FROM t WHERE k BETWEEN 1000 AND 90000").fetchone()
            out[f"{mode}_query_secs"] = time.perf_counter() - t0
            out[f"{mode}_query_result"] = list(s)
            out[f"{mode}_integrity"] = con.execute("PRAGMA integrity_check").fetchone()[0]
            out[f"{mode}_journal_mode"] = got
        except sqlite3.Error as e:
            out[f"{mode}_error"] = str(e)
        finally:
            con.close()
        ctx.setdefault("sqlite_results", {}).setdefault(mode, set()).add(str(out.get(f"{mode}_query_result")))
    sh(["rm", "-rf", d + "/db"])
    return out


def w_cp(t, d, ctx):
    """cp -a 进来、cp -a 一份、rm -rf：9 千个源码文件的小文件拷贝与删除。"""
    out = {}
    out["cp_in_secs"] = _time(lambda: copy_subset("6.6.1", d + "/src"))
    out["cp_within_secs"] = timed(["cp", "-a", d + "/src", d + "/copy"], timeout=3600)[0]
    cmp = run_json([RWBENCH, "treecmp", d + "/copy", d + "/src", "--mtime"], check=False, timeout=3600)
    out["verify_copy_equal"] = cmp["equal"]
    out["grep_secs"] = timed(f"grep -rIl 'spin_lock_irqsave' {d}/src | wc -l", timeout=3600)[0]
    out["rm_rf_secs"] = timed(["rm", "-rf", d + "/src", d + "/copy"], timeout=3600)[0]
    return out


WORKLOADS = {"untar": w_untar, "git": w_git, "cargo": w_cargo, "sqlite": w_sqlite, "cp": w_cp}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--targets", default="tmpfs,passthru-tmpfs")
    ap.add_argument("--only", default="untar,git,cargo,sqlite,cp")
    ap.add_argument("--reps", type=int, default=3)
    ap.add_argument("--out", default="realworld")
    ap.add_argument("--fresh", action="store_true")
    args = ap.parse_args()
    names = parse_targets(args.targets, "")
    for need in (f"{EX}/linux/6.6.1", f"{EX}/linux/6.6.2", f"{EX}/linux-tar/linux-6.6.1.tar"):
        if not os.path.exists(need):
            raise SystemExit(f"missing corpus {need}: run bench/corpus.sh and bench/harness/space_offline.py --only linux,tar first")
    sink = Sink(args.out, fresh=args.fresh)
    sink.put(test="_meta", machine=machine_info(), args=vars(args))
    ctx = {"ref": f"{WORK}/realworld-ref"}
    rm_rf(ctx["ref"])
    os.makedirs(ctx["ref"])
    targets = [Target(n).setup() for n in names]
    try:
        for wl in args.only.split(","):
            for rep in range(args.reps):
                for t in targets:
                    d = f"{t.path}/rw-{wl}"
                    rm_rf(d) if t.kind == "native" else sh(["rm", "-rf", d])
                    os.makedirs(d)
                    pre = None
                    if t.kind == "rewind":
                        pre = t.api("stats")[0]
                    c0 = t.daemon_cpu()
                    t0 = time.perf_counter()
                    try:
                        r = WORKLOADS[wl](t, d, ctx)
                        err = None
                    except Exception as e:  # 负载本身失败也是一条结果（兼容性问题）
                        r, err = {}, str(e)[-1500:]
                    total = time.perf_counter() - t0
                    row = dict(test="realworld", workload=wl, rep=rep, total_secs=total, error=err, **t.describe(), **r)
                    if c0 is not None and t.kind != "native":
                        row["daemon_cpu_secs"] = (t.daemon_cpu() or 0) - c0
                        row["daemon_mem"] = t.daemon_mem()
                    if pre is not None:
                        post = t.api("stats")[0]
                        row["rewind_delta"] = {k: post[k] - pre[k] for k in ("head_seq", "versions_total", "logical_history_bytes", "unique_bytes", "stored_bytes", "journal_bytes") if k in post and k in pre}
                    sink.put(**row)
                    sh(["rm", "-rf", d], check=False)
                    brief = {k: round(v, 2) for k, v in r.items() if k.endswith("_secs")}
                    flags = {k: v for k, v in r.items() if k.startswith("verify") and isinstance(v, bool) or k.endswith("_ok") or k.endswith("_integrity")}
                    log(f"{wl:7s} rep={rep} {t.name:15s} total {total:7.1f}s {brief} {flags}" + (f"  ERROR {err[:200]}" if err else ""))
        # 跨对象的一致性：git 的提交哈希、程序输出、sqlite 查询结果在所有对象上必须相同
        sink.put(test="realworld-crosscheck", git_heads=sorted(ctx.get("git_heads", [])), cargo_outputs=sorted(ctx.get("cargo_outputs", [])),
                 sqlite_results={k: sorted(v) for k, v in ctx.get("sqlite_results", {}).items()},
                 consistent=len(ctx.get("git_heads", [1])) <= 1 and len(ctx.get("cargo_outputs", [1])) <= 1 and all(len(v) <= 1 for v in ctx.get("sqlite_results", {}).values()))
    finally:
        for t in targets:
            try:
                t.destroy()
            except Exception as e:
                log("destroy failed:", t.name, e)
        rm_rf(ctx["ref"])
    sink.close()
    log("done ->", sink.path)


if __name__ == "__main__":
    main()

//! rwbench —— RewindFS 的测试与评测工具集。
//!
//! 一个二进制、多个子命令（`rwbench <子命令> --help` 查看各自的用法）：
//!
//! | 子命令 | 作用 |
//! |---|---|
//! | `passthru`   | 纯 FUSE 透传对照组：把请求原样转发到后备目录，用来分离“FUSE 本身的开销” |
//! | `io`         | I/O 负载生成器：顺序 / 随机读写，输出吞吐、IOPS、延迟分位数（JSON） |
//! | `meta`       | 元数据负载：大量小文件的 创建 / stat / readdir / 读 / 改名 / 删除 |
//! | `evict`      | 无特权条件下驱逐页缓存（fsync + fadvise DONTNEED），并用 mincore 验证 |
//! | `tree` / `treecmp` | 目录树状态摘要 / 两棵树逐项比较 |
//! | `difftest`   | 差分测试器：同一随机操作序列同时作用于被测挂载点与参考目录，逐步比较 |
//! | `actor`      | 差分 / 撤销测试用的“操作执行进程”（由 `undotest` 启动，不直接使用） |
//! | `undotest`   | 两个进程交错操作后，只撤销其中一个进程的改动 —— 性质测试 |
//! | `overwrite`  | Guardian 评测用的合成负载：把测试文件逐个覆写成随机字节 |
//! | `crashload` / `crashcheck` | 崩溃一致性：带确认日志的写入负载 / 重启后的校验 |
//! | `api`        | 调用 RewindFS 守护进程的 JSON API（`POST /api`） |
//! | `mkversions` | 生成合成语料：一个大文件的若干“编辑后版本”（原地改写 / 插入 / 删除 / 追加） |
//! | `micro` / `chunks` | 基于内核库的微基准 / 分块与去重分析（需要 `--features core`） |
//!
//! 所有子命令的结果都以**一行 JSON** 打到标准输出，编排脚本（`bench/harness/`）负责收集。

mod api;
mod corpus;
mod crash;
mod difftest;
mod io;
mod meta;
mod ops;
mod overwrite;
mod passthru;
mod tree;
mod undotest;
mod util;

#[cfg(feature = "core")]
mod chunks;
#[cfg(feature = "core")]
mod coretest;
#[cfg(feature = "core")]
mod micro;

fn usage() -> ! {
    eprintln!(
        "usage: rwbench <command> [options]\n\n\
         commands:\n\
         \x20 passthru <backing> <mnt>   FUSE passthrough control filesystem\n\
         \x20 io        sequential / random read-write workload\n\
         \x20 meta      small-file metadata workload\n\
         \x20 evict     drop page cache for a tree without root (fadvise) and verify with mincore\n\
         \x20 tree <dir> | treecmp <a> <b>   tree digest / comparison\n\
         \x20 difftest  differential tester (subject mount vs reference dir)\n\
         \x20 undotest  per-actor undo property test\n\
         \x20 overwrite synthetic bulk-overwrite load for evaluating the Guardian detector\n\
         \x20 crashload | crashcheck      crash-consistency workload / checker\n\
         \x20 api       call the RewindFS daemon JSON API\n\
         \x20 micro | chunks              core-library microbenchmarks (build with --features core)\n\
         \x20 version"
    );
    std::process::exit(2)
}

fn main() {
    let argv: Vec<String> = std::env::args().collect();
    if argv.len() < 2 {
        usage();
    }
    let rest = &argv[2..];
    util::raise_nofile();
    // 负载类子命令：不让内核的自动 NUMA 平衡在计时期间给我们的数据缓冲区制造缺页。
    // （文件系统守护进程 passthru 不设：它应当和 RewindFS 的守护进程处在同样的默认环境里。）
    if matches!(argv[1].as_str(), "io" | "meta" | "overwrite" | "crashload") && std::env::var_os("RWBENCH_KEEP_NUMA_BALANCING").is_none() {
        util::opt_out_of_numa_balancing();
    }
    match argv[1].as_str() {
        "passthru" => passthru::main(rest),
        "io" => io::main(rest),
        "evict" => io::evict_main(rest),
        "meta" => meta::main(rest),
        "tree" => tree::main(rest, false),
        "treecmp" => tree::main(rest, true),
        "difftest" => difftest::main(rest),
        "actor" => undotest::actor_main(rest),
        "undotest" => undotest::main(rest),
        "overwrite" => overwrite::main(rest),
        "crashload" => crash::load_main(rest),
        "crashcheck" => crash::check_main(rest),
        "api" => api::main(rest),
        "mkversions" => corpus::main(rest),
        #[cfg(feature = "core")]
        "micro" => micro::main(rest),
        #[cfg(feature = "core")]
        "chunks" => chunks::main(rest),
        #[cfg(feature = "core")]
        "coretest" => coretest::main(rest),
        #[cfg(not(feature = "core"))]
        "micro" | "chunks" | "coretest" => util::die("this build has no core-library support; rebuild with --features core"),
        "version" | "--version" | "-V" => {
            println!("rwbench {} (core feature: {})", env!("CARGO_PKG_VERSION"), cfg!(feature = "core"));
        }
        _ => usage(),
    }
}

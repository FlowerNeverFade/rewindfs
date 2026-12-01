#!/usr/bin/env bash
# 三个核心场景的可复现演示：在一个真实的挂载点上依次执行，并把“敲了什么、看到了什么”原样打印出来。
# docs/demo-transcript.txt 就是这个脚本的输出（README 里的示例取自其中）。
#
# 用法：scripts/demo.sh <rewind 可执行文件> <工作目录>      （工作目录会被清空重建，结束后自动卸载并删除）
#       scripts/demo.sh <rewind 可执行文件> <工作目录> --setup   只布置现场（挂载、示例工程、标签 demo-start）然后退出，
#                                                              挂载点留着，供终端演示的录制器（bench/demos/make.sh）使用
#
# 说明：这里的“Agent”和“批量改写程序”都是几行 shell 写的演示脚本，只动挂载点里的示例工程。
set -u
REWIND="$(readlink -f "$1")"; W="$2"
S="$W/store"; M="$W/mnt"; B="$W/bin"
fusermount3 -u "$M" 2>/dev/null; rm -rf "$W"; mkdir -p "$S" "$M" "$B"
ln -s "$REWIND" "$B/rewind"
export PATH="$B:$PATH"
rewind mount "$S" "$M" >/dev/null || { cat "$S/daemon.log"; exit 1; }
[ "${3:-}" = "--setup" ] || trap 'cd /; rewind umount "$M" >/dev/null 2>&1; rm -rf "$W"' EXIT
cd "$M"

# ── 演示用的三个“程序” ──
cat > "$B/cleanup-agent.sh" <<'EOS'
#!/usr/bin/env bash
# 一个“帮倒忙”的自动化脚本：改写源码、删掉文档、给文件改名、留下垃圾。
echo "// TODO: rewrite everything" > project/src/main.rs
rm -rf project/docs
mv project/README.md project/README.bak
echo tmp > project/scratch.tmp
EOS
cat > "$B/overwrite-everything.sh" <<'EOS'
#!/usr/bin/env bash
# 把示例工程里的文件逐个整体覆写成随机字节（一个进程干到底）。
n=0
for f in project/data/orders.csv project/src/main.rs project/src/lib.rs project/src/config.rs project/README.md project/Cargo.toml project/docs/design.md; do
    err=$( { head -c 4096 /dev/urandom > "$f"; } 2>&1 ) || { echo "write refused after $n file(s): ${err##*: }"; break; }
    n=$((n + 1))
done
EOS
cat > "$B/one-process-per-file.sh" <<'EOS'
#!/usr/bin/env bash
# 同样的事，换一种做法：每个文件交给一个新的进程，没有哪个进程碰过两个文件。
n=0
for f in project/data/orders.csv project/src/main.rs project/src/lib.rs project/src/config.rs project/README.md project/Cargo.toml project/docs/design.md; do
    err=$(bash -c 'head -c 4096 /dev/urandom > "$1"' worker "$f" 2>&1) || { echo "write refused after $n file(s): ${err##*: }"; break; }
    n=$((n + 1))
done
EOS
chmod +x "$B"/*.sh

# ── 示例工程（全部用 shell 内建命令写出，操作者列表里只多一个条目）──
mkdir -p project/src project/docs project/data notes
printf '# acme-ledger\n\n一个小而完整的记账服务：导入订单、按用户汇总、导出报表。\n' > project/README.md
printf '[package]\nname = "acme-ledger"\nversion = "0.3.1"\nedition = "2021"\n' > project/Cargo.toml
printf 'mod config;\n\nfn main() {\n    let cfg = config::load();\n    println!("ledger listening on {}", cfg.addr);\n}\n' > project/src/main.rs
printf 'pub fn total(orders: &[u64]) -> u64 {\n    orders.iter().sum()\n}\n' > project/src/lib.rs
printf 'pub struct Config {\n    pub addr: String,\n}\n\npub fn load() -> Config {\n    Config { addr: "127.0.0.1:8080".into() }\n}\n' > project/src/config.rs
printf '# 设计笔记\n\n订单先落日志，再更新汇总表。\n' > project/docs/design.md
for i in $(seq 1 4000); do printf '%d,user-%d,%d.%02d\n' "$i" $((i % 97)) $((i * 7 % 500)) $((i % 100)); done > project/data/orders.csv
printf '# todo\n\n- [x] import orders\n- [ ] monthly report\n' > notes/todo.md
# 同一个文件再保存两次：每次保存都是一个版本。
printf 'mod config;\n\nfn main() {\n    let cfg = config::load();\n    println!("ledger v0.3 listening on {}", cfg.addr);\n}\n' > project/src/main.rs
printf 'mod config;\n\nfn main() {\n    let cfg = config::load();\n    println!("acme-ledger v0.3.1 listening on {}", cfg.addr);\n}\n' > project/src/main.rs
rewind tag demo-start >/dev/null
[ "${3:-}" = "--setup" ] && exit 0

# 打印一条命令，然后执行它。
t() { printf '$ %s\n' "$1"; eval "$1" 2>&1; }
section() { printf '\n### %s\n\n' "$1"; }

t 'ls'
t 'rewind status'
t 'rewind versions project/src/main.rs'

section '场景一：手滑删光，倒带回来'
sleep 1.2
t 'rm -rf project'
t 'ls'
t 'ls .rewind/at/demo-start/project/'
t 'rewind restore project --at demo-start'
t 'ls project'

section '场景二：自动化脚本改坏了项目 —— 只撤销它做的，人的修改保留'
t 'rewind run --name agent -- cleanup-agent.sh'
t 'echo "- [ ] check what the agent did" >> notes/todo.md'
t 'rewind log -n 7'
t 'rewind undo --actor agent'
t 'tail -1 notes/todo.md'
t 'ls project'

section '场景三：批量高熵改写被熔断，一键回滚，丢失文件 0'
sleep 0.5
BEFORE=$(cd project && find . -type f | sort | xargs sha256sum | sha256sum)
t 'rewind run --name bulk-job -- overwrite-everything.sh'
t 'rewind guard status'
t 'rewind guard rollback 1'
t 'head -1 project/README.md'
AFTER=$(cd project && find . -type f | sort | xargs sha256sum | sha256sum)
[ "$BEFORE" = "$AFTER" ] && echo "(every byte of the project is identical to what it was before the job started)"
rewind guard release 1 >/dev/null

section '场景三（续）：把同样的事拆给许多进程，每个进程只改一个文件'
sleep 0.5
t 'setsid -w one-process-per-file.sh'
t 'rewind guard status | grep -A 3 ACTIVE'
ALERT=$(rewind guard status --no-color | sed -n 's/.*alert #\([0-9]*\) .*\[ACTIVE\].*/\1/p' | head -1)
t "rewind guard rollback $ALERT"
AFTER=$(cd project && find . -type f | sort | xargs sha256sum | sha256sum)
[ "$BEFORE" = "$AFTER" ] && echo "(every byte of the project is identical to what it was before the job started)"

section '谁做了什么'
t 'rewind actors'
t 'rewind fsck --quick'

#!/usr/bin/env bash
# 在服务器上起一个带仪表盘的 RewindFS 演示挂载，供“实时模式”联调、录屏使用。
#
# 用法（在本机 Git Bash 里执行；先 export REWIND_HOST=<服务器的 ssh 主机名>）：
#   scripts/live-demo.sh up   <名字> [端口=17878] [仪表盘页面=web/dist/index.html]
#   scripts/live-demo.sh sh   <名字> '<在挂载点里执行的命令>'
#   scripts/live-demo.sh down <名字>
#
# <名字> 用自己这条线的简称（web / video / ppt …）。服务器上只会用到
# /dev/shm/rewindfs-oscourse/<名字>/live/ 这一个目录，down 时整个删掉。
#
# up 成功后会打印两行：
#   隧道：ssh -N -L <端口>:127.0.0.1:<端口> $REWIND_HOST   （在本机另开一个后台进程运行）
#   地址：http://127.0.0.1:<端口>/?token=…                    （隧道建立后在本机浏览器打开）
set -euo pipefail
HOST="${REWIND_HOST:?先设置 REWIND_HOST：评测服务器的 ssh 主机名}"
BASE=/dev/shm/rewindfs-oscourse
cmd="${1:-}"; name="${2:-}"
[ -n "$cmd" ] && [ -n "$name" ] || { sed -n '2,15p' "$0"; exit 2; }
case "$name" in *[!a-z0-9-]*) echo "名字只能包含小写字母、数字和连字符"; exit 2;; esac
D="$BASE/$name/live"
R="$BASE/stable/bin/rewind"

case "$cmd" in
up)
    port="${3:-17878}"
    page="${4:-$(cd "$(dirname "$0")/.." && pwd)/web/dist/index.html}"
    [ -f "$page" ] || { echo "找不到仪表盘页面：$page"; exit 1; }
    ssh -o BatchMode=yes "$HOST" "fusermount3 -u '$D/mnt' 2>/dev/null; rm -rf '$D'; mkdir -p '$D/store' '$D/mnt'"
    scp -q -o BatchMode=yes "$page" "$HOST:$D/dashboard.html"
    ssh -o BatchMode=yes "$HOST" "bash -s" <<EOF
set -e
'$R' mount '$D/store' '$D/mnt' --http 127.0.0.1:$port --dashboard '$D/dashboard.html' --commit-idle 500 >/dev/null
cd '$D/mnt'
# 预置一点内容和几分钟的“历史”，让时间轴上有东西可看。
mkdir -p project/src project/docs project/data notes
printf '# acme-ledger\n\n一个小而完整的记账服务：导入订单、按用户汇总、导出报表。\n' > project/README.md
printf '[package]\nname = "acme-ledger"\nversion = "0.3.1"\nedition = "2021"\n' > project/Cargo.toml
printf 'fn main() {\n    println!("hello, ledger");\n}\n' > project/src/main.rs
printf 'pub fn parse(line: &str) -> Option<(u64, i64)> {\n    let mut it = line.split(%s);\n    Some((it.next()?.parse().ok()?, it.next()?.parse().ok()?))\n}\n' "','" > project/src/lib.rs
printf '# 设计说明\n\n金额一律用“分”为单位的整数，避免浮点误差。\n' > project/docs/design.md
seq 1 3000 | awk '{printf "%d,user%d,2026-11-%02d,%d.%02d\n", 10000+\$1, \$1%12, 1+\$1%28, 5+\$1%495, \$1%100}' > project/data/orders.csv
printf -- '- [ ] 给 import 加上 --dry-run\n- [ ] 月底之前把报表发给财务\n' > notes/todo.md
sleep 1
printf 'fn main() {\n    let dry_run = std::env::args().any(|a| a == "--dry-run");\n    println!("hello, ledger (dry_run = {dry_run})");\n}\n' > project/src/main.rs
seq 3001 3200 | awk '{printf "%d,user%d,2026-11-%02d,%d.%02d\n", 10000+\$1, \$1%12, 1+\$1%28, 5+\$1%495, \$1%100}' >> project/data/orders.csv
sleep 1
printf -- '- [x] 给 import 加上 --dry-run\n- [ ] 月底之前把报表发给财务\n' > notes/todo.md
'$R' tag demo-start >/dev/null
echo "挂载点：$D/mnt"
echo "隧道：ssh -N -L $port:127.0.0.1:$port $HOST"
echo "地址：http://127.0.0.1:$port/?token=\$(sed 's/.*token=//' '$D/store/endpoint')"
EOF
    ;;
sh)
    shift 2
    ssh -o BatchMode=yes "$HOST" "cd '$D/mnt' && export PATH='$BASE/stable/bin':\$PATH && $*"
    ;;
down)
    ssh -o BatchMode=yes "$HOST" "'$R' umount '$D/mnt' 2>/dev/null || fusermount3 -u '$D/mnt' 2>/dev/null; sleep 0.5; rm -rf '$D'; rmdir '$BASE/$name' 2>/dev/null; grep -q ' $D/mnt ' /proc/mounts && echo '仍然挂载着！' || echo '已清理 $D'"
    ;;
*)
    sed -n '2,15p' "$0"; exit 2;;
esac

#!/usr/bin/env bash
# 把本地工作区的源码同步到服务器上的某个目录（本机没有 Rust 工具链，只能在服务器上编译）。
#
# 用法：scripts/sync.sh [远端目录]      默认 /dev/shm/rewindfs-oscourse/src
# 环境变量：REWIND_HOST（服务器的 ssh 主机名，必须设置）
#
# 做法：tar 经 ssh 传到远端的临时目录，再**按内容**同步过去 ——
# 只覆盖内容变了的文件（时间戳取远端的当前时间），并删除本地已经不存在的文件。
#
# 为什么不直接解包并保留时间戳：两台机器的时钟并不一致（实测相差约 35 秒）。
# cargo 靠时间戳判断源码有没有变；如果本地刚改过的文件带着“比上一次构建还早”的时间戳过去，
# cargo 会认为什么都没变，悄悄用旧的二进制 —— 这种错误极难察觉。
set -euo pipefail
HOST="${REWIND_HOST:?先设置 REWIND_HOST：评测服务器的 ssh 主机名}"
DEST="${1:-/dev/shm/rewindfs-oscourse/src}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
tar czf - \
    --exclude='./target' --exclude='./web' --exclude='./.git' --exclude='./assets' \
    --exclude='./bench/results' --exclude='./bench/corpus' --exclude='./bench/figures' \
    . | ssh -o BatchMode=yes "$HOST" "
        set -e
        mkdir -p '$DEST'
        tmp=\$(mktemp -d '$DEST/.sync.XXXXXX')
        trap 'rm -rf \"\$tmp\"' EXIT
        tar xzf - -C \"\$tmp\" --no-same-owner --warning=no-timestamp
        changed=0
        while IFS= read -r f; do
            if ! cmp -s \"\$tmp/\$f\" '$DEST'/\"\$f\"; then
                mkdir -p \"\$(dirname '$DEST'/\"\$f\")\"
                cp \"\$tmp/\$f\" '$DEST'/\"\$f\"
                changed=\$((changed + 1))
            fi
        done < <(cd \"\$tmp\" && find . -type f | sed 's|^\./||')
        removed=0
        for d in crates scripts docs bench; do
            [ -d '$DEST'/\$d ] || continue
            while IFS= read -r f; do
                if [ ! -e \"\$tmp/\$f\" ]; then
                    rm -f '$DEST'/\"\$f\"
                    removed=\$((removed + 1))
                fi
            done < <(cd '$DEST' && find \$d -type f -not -path 'bench/results/*' -not -path 'bench/corpus/*' -not -path 'bench/figures/*')
        done
        echo \"synced -> $HOST:$DEST  (\$changed changed, \$removed removed)\""

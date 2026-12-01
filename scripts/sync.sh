#!/usr/bin/env bash
# 把本地工作区的 Rust 源码同步到服务器上的某个目录（本机没有 Rust 工具链，只能在服务器上编译）。
#
# 用法：scripts/sync.sh [远端目录]      默认 /dev/shm/rewindfs-oscourse/src
# 环境变量：REWIND_HOST（默认 bench-host）
#
# 做法：tar 经 ssh 传过去。先删掉远端的源码目录再解包，这样本地删除的文件不会残留；
# tar 会保留 mtime，所以 cargo 的增量编译不受影响。
set -euo pipefail
HOST="${REWIND_HOST:-bench-host}"
DEST="${1:-/dev/shm/rewindfs-oscourse/src}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
tar czf - \
    --exclude='./target' --exclude='./web' --exclude='./.git' --exclude='./assets' \
    --exclude='./bench/results' --exclude='./bench/corpus' --exclude='./bench/figures' \
    . | ssh -o BatchMode=yes "$HOST" "
        set -e
        mkdir -p '$DEST' && cd '$DEST'
        rm -rf crates scripts docs
        tar xzf - --no-same-owner --warning=no-timestamp
        echo \"synced -> $HOST:$DEST\""

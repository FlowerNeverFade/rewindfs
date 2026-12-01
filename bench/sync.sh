#!/usr/bin/env bash
# 把评测工具的源码与脚本同步到服务器上评测自己的目录（本机没有 Rust 工具链）。
#
#   bench/sync.sh             只同步 crates/rewind-bench 与 bench/（叠加在服务器上已有的源码树上）
#   bench/sync.sh --stable    先在服务器上运行 bench/pin.sh（把 stable/ 钉成不变的副本并用它重建 $EVAL/src），再叠加评测工具
#   bench/sync.sh --local     把本机整个工作区（含尚在开发中的内核源码）传上去 —— 仅阶段一用过
#
# 评测一律针对 **已发布的内核快照** 构建与运行（--stable），这样每个数字都对应一个确定的内核版本。
# 做法与 scripts/sync.sh 相同：tar 经 ssh 传输；远端先删旧目录再解包，本地删掉的文件不会残留。
set -euo pipefail
HOST="${REWIND_HOST:?先设置 REWIND_HOST：评测服务器的 ssh 主机名}"
RWS=/dev/shm/rewindfs-oscourse
EVAL="${EVAL:-$RWS/eval}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
EXC=(--exclude='./bench/results' --exclude='./bench/corpus' --exclude='./bench/figures' --exclude='__pycache__' --exclude='_patch_tmp.py')

overlay() {
    tar czf - "${EXC[@]}" ./crates/rewind-bench ./bench \
      | ssh -o BatchMode=yes "$HOST" "set -e; mkdir -p '$EVAL/src' && cd '$EVAL/src' && rm -rf crates/rewind-bench bench && tar xzf - --no-same-owner --warning=no-timestamp && echo 'synced (bench overlay) -> $HOST:$EVAL/src'"
}

case "${1:-}" in
  --local)
    tar czf - --exclude='./target' --exclude='./web' --exclude='./.git' --exclude='./assets' "${EXC[@]}" \
        --exclude='./docs' --exclude='./scripts' --exclude='./examples' . \
      | ssh -o BatchMode=yes "$HOST" "set -e; mkdir -p '$EVAL/src' && cd '$EVAL/src' && rm -rf crates bench && tar xzf - --no-same-owner --warning=no-timestamp && echo 'synced (local workspace) -> $HOST:$EVAL/src'"
    ;;
  --stable)
    overlay
    ssh -o BatchMode=yes "$HOST" "bash '$EVAL/src/bench/pin.sh'"
    overlay
    ;;
  *)
    overlay
    ;;
esac

#!/usr/bin/env bash
# 把服务器上的评测原始结果取回本机的 bench/results/（tar 经 ssh；本机没有 rsync）。
#
#   bench/fetch.sh             取回 raw/、demos/、logs 摘要
# 取回之后在本机运行：python bench/analysis/summarize.py && python bench/analysis/plots.py
set -euo pipefail
HOST="${REWIND_HOST:?先设置 REWIND_HOST：评测服务器的 ssh 主机名}"
EVAL="${EVAL:-/dev/shm/rewindfs-oscourse/eval}"
ROOT="$(cd "$(dirname "$0")" && pwd)"
mkdir -p "$ROOT/results"
ssh -o BatchMode=yes "$HOST" "cd '$EVAL/results' && tar czf - --exclude='*.bak' ." | tar xzf - -C "$ROOT/results" --no-same-owner
echo "fetched -> $ROOT/results"
ls "$ROOT/results" "$ROOT/results/raw" 2>/dev/null | head -40

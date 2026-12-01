#!/usr/bin/env bash
# 在服务器上构建评测工具并安装到 $EVAL/bin（原子替换，正在运行的旧二进制不受影响）。
#
#   bench/build.sh            只构建不依赖内核库的部分
#   bench/build.sh --core     连同基于 rewind-core 的微基准 / 分块分析一起构建（M1 之后）
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
source "$HERE/env.sh"
cd "$HERE/.."
FEAT=()
[ "${1:-}" = "--core" ] && FEAT=(--features core)
mkdir -p "$EVAL/bin" "$EVAL/logs"
nice -n 5 cargo build --release -p rewind-bench -j 16 "${FEAT[@]}" 2>&1 | tee "$EVAL/logs/build.log" | grep -E '^(error|warning: unused)|Finished|Compiling rewind' || true
test "${PIPESTATUS[0]}" = 0
cp "$CARGO_TARGET_DIR/release/rwbench" "$EVAL/bin/rwbench.new"
mv "$EVAL/bin/rwbench.new" "$EVAL/bin/rwbench"
"$EVAL/bin/rwbench" version

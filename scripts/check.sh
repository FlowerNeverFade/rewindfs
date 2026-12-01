#!/usr/bin/env bash
# 提交前的全套检查（在装有 Rust 与 FUSE 的 Linux 机器上，于仓库根目录执行）：
#   格式 → clippy → 内核测试 → 适配层测试 → release 构建 → 真实挂载冒烟测试
# 用法：scripts/check.sh [冒烟测试的工作目录，默认 /tmp/rewindfs-check]
set -euo pipefail
cd "$(dirname "$0")/.."
WORK="${1:-/tmp/rewindfs-check}"
PKGS="-p rewind-core -p rewind-fuse -p rewind-wasm"
TARGET="${CARGO_TARGET_DIR:-target}"

echo "== rustfmt"
cargo fmt $PKGS --check && echo "   clean"

echo "== clippy"
# 末尾的汇总行（“generated N warnings”）不算。
n=$(cargo clippy $PKGS --all-targets 2>&1 | grep -E '^(warning|error)(\[|:) ' | grep -vc 'generated .* warning' || true)
echo "   $n finding(s)"
[ "$n" -eq 0 ]

echo "== kernel tests"
cargo test -p rewind-core 2>&1 | grep -E 'test result|FAILED|panicked'

echo "== adapter tests"
cargo test -p rewind-fuse 2>&1 | grep -E 'test result|FAILED|panicked'

echo "== release build"
cargo build --release -p rewind-fuse 2>&1 | tail -1

echo "== smoke test on a real mount"
bash scripts/smoke.sh "$TARGET/release/rewind" "$WORK" 2>&1 | grep -E 'FAIL|passed'
rm -rf "$WORK"
echo "all checks passed"

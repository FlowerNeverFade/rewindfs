#!/usr/bin/env bash
# 把内核编译成 WebAssembly（展示网页里跑的就是它），并放到 web/public/ 下。
# 产物约 0.7 MiB，0 个导入（不需要任何 JS 胶水库），导出 memory / rw_alloc / rw_free / rw_call（见 docs/SPEC.md 第 5 节）。
#
# 用法：scripts/build-wasm.sh          需要：rustup target add wasm32-unknown-unknown
set -euo pipefail
cd "$(dirname "$0")/.."
TARGET_DIR="${CARGO_TARGET_DIR:-target}"
rustup target add wasm32-unknown-unknown >/dev/null 2>&1 || true
cargo build -p rewind-wasm --target wasm32-unknown-unknown --profile wasm
mkdir -p web/public
cp "$TARGET_DIR/wasm32-unknown-unknown/wasm/rewind_wasm.wasm" web/public/rewind_core.wasm
ls -la web/public/rewind_core.wasm

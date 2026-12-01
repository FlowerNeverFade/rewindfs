#!/usr/bin/env bash
# 把主会话发布的内核（服务器 stable/）“钉”成一份不会再变的副本，评测只用这份副本。（在服务器上运行）
#
#   bench/pin.sh           钉住当前的 stable/，并用它的源码快照重建 $EVAL/src（保留评测工具自己的目录）
#   bench/pin.sh --show    只显示当前钉住的版本
#
# 为什么要钉：stable/ 会被主会话原地更新（M2 → M2.1 → M2.2 …）。评测跑一轮要几个小时，如果直接用
# stable/bin/rewind，同一份结果里前后两半可能是两个不同的内核，而且事后无从查证。钉住之后——
#   * $EVAL/kernel/<git 短哈希>/{rewind,src.tar.gz,VERSION,SHA256} 是只读的副本；
#   * $EVAL/kernel/current 指向正在使用的那一份，env.sh 里的 $REWIND 就是 current/rewind；
#   * 每份原始结果的 _meta 里都记着 VERSION 全文与二进制的 SHA-256。
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
RWS=/dev/shm/rewindfs-oscourse
EVAL="${EVAL:-$RWS/eval}"
K="$EVAL/kernel"
if [ "${1:-}" = "--show" ]; then
    cat "$K/current/VERSION" 2>/dev/null && cat "$K/current/SHA256" || echo "(nothing pinned)"
    exit 0
fi
test -x "$RWS/stable/bin/rewind"
tmp="$K/.incoming.$$"
rm -rf "$tmp"; mkdir -p "$tmp"
cp "$RWS/stable/bin/rewind" "$tmp/rewind"
cp "$RWS/stable/src.tar.gz" "$tmp/src.tar.gz"
cp "$RWS/stable/VERSION" "$tmp/VERSION"
# 复制期间 stable/ 被更新了的话重来一次（比较复制前后的校验和）
a=$(sha256sum "$RWS/stable/bin/rewind" | cut -c1-64); b=$(sha256sum "$tmp/rewind" | cut -c1-64)
if [ "$a" != "$b" ]; then echo "stable/ changed while copying; run again" >&2; rm -rf "$tmp"; exit 1; fi
echo "$b  rewind" > "$tmp/SHA256"
id=$(grep -o 'git [0-9a-f]*' "$tmp/VERSION" | head -1 | cut -d' ' -f2)
id="${id:-${b:0:12}}"
if [ -d "$K/$id" ]; then
    if ! cmp -s "$K/$id/rewind" "$tmp/rewind"; then id="$id-${b:0:8}"; fi
fi
if [ ! -d "$K/$id" ]; then mv "$tmp" "$K/$id"; chmod -R a-w "$K/$id"; else rm -rf "$tmp"; fi
ln -sfn "$id" "$K/current"
echo "pinned: $K/$id"
cat "$K/current/VERSION"
# 用钉住的源码快照重建源码树（评测工具自己的目录不动），评测工具随后要针对它重新编译
cd "$EVAL/src"
rm -rf crates/rewind-core crates/rewind-fuse crates/rewind-wasm docs scripts Cargo.toml Cargo.lock
tar xzf "$K/current/src.tar.gz" --no-same-owner --warning=no-timestamp --exclude='./crates/rewind-bench' --exclude='crates/rewind-bench'
cp "$K/current/VERSION" "$EVAL/src/KERNEL_VERSION"
echo "source tree rebuilt from the pinned snapshot; now run: bash bench/build.sh --core"

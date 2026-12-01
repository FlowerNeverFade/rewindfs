#!/usr/bin/env bash
# 构建可分发的发布包：静态链接（musl）的 rewind + 仪表盘页面 + 简要说明。
# 产物不依赖目标机器的 glibc 版本，拷到任何 x86-64 Linux（装有 fuse3）上就能用。
#
# 用法：scripts/release.sh [输出目录=dist]
# 需要：rustup、gcc（只用来汇编 BLAKE3 的 SIMD 例程）、strip
set -euo pipefail
cd "$(dirname "$0")/.."
OUT="${1:-dist}"
TARGET_DIR="${CARGO_TARGET_DIR:-target}"
TRIPLE=x86_64-unknown-linux-musl
VER=$(sed -n 's/^version = "\(.*\)"/\1/p' Cargo.toml | head -1)
PKG="rewindfs-$VER-x86_64-linux"

rustup target add "$TRIPLE" >/dev/null 2>&1 || true
# BLAKE3 的汇编例程与 C 库无关，用系统的 gcc 汇编即可，不需要专门的 musl 工具链。
CC_x86_64_unknown_linux_musl="${CC_x86_64_unknown_linux_musl:-gcc}" \
    cargo build --release -p rewind-fuse --target "$TRIPLE"

rm -rf "${OUT:?}/$PKG"
mkdir -p "$OUT/$PKG"
cp "$TARGET_DIR/$TRIPLE/release/rewind" "$OUT/$PKG/rewind"
strip "$OUT/$PKG/rewind"
cp LICENSE "$OUT/$PKG/LICENSE"
# 仪表盘页面放在可执行文件旁边并命名为 dashboard.html，挂载时会被自动找到。
if [ -f web/dist/index.html ]; then
    cp web/dist/index.html "$OUT/$PKG/dashboard.html"
fi
cat > "$OUT/$PKG/README.txt" <<EOF
RewindFS $VER —— 给文件系统一颗后悔药

需要：x86-64 Linux，内核带 FUSE，装有 fusermount3（Debian / Ubuntu：apt install fuse3）。不需要 root。

  mkdir -p ~/rewind-store ~/work
  ./rewind mount ~/rewind-store ~/work      # 挂载并转入后台，打印仪表盘地址
  cd ~/work
  echo hello > a.txt; echo world >> a.txt
  ../rewind versions a.txt                  # 路径按你解压的位置调整，或把 rewind 放进 PATH
  cat .rewind/at/@2/a.txt                   # 第 2 号操作之后的样子
  cat .rewind/README                        # 时间机器目录的说明
  ../rewind umount ~/work

完整命令：./rewind help
dashboard.html 是仪表盘页面（也可以直接用浏览器打开它，离线体验同一份内核的 WebAssembly 版本）。
EOF
tar -C "$OUT" -czf "$OUT/$PKG.tar.gz" "$PKG"
(cd "$OUT" && sha256sum "$PKG.tar.gz" > "$PKG.tar.gz.sha256")
ls -la "$OUT/$PKG" "$OUT/$PKG.tar.gz"
echo "static: $(file -b "$OUT/$PKG/rewind" | cut -d, -f1-4)"

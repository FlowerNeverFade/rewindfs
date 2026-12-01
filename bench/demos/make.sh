#!/usr/bin/env bash
# 录制四段终端演示（asciicast v2）。每一段都在一个真实的 RewindFS 挂载点上、由一个真实的交互式 bash 执行，
# 输出原样录下；演示用的“程序”就是 scripts/demo.sh 里那几行 shell。
#
# 用法（在服务器上、仓库根目录）：bench/demos/make.sh <rewind 可执行文件> <工作目录> <输出目录> [列数=100] [行数=28]
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
REWIND="$(readlink -f "$1")"; W="$2"; OUT="$3"; COLS="${4:-100}"; ROWS="${5:-28}"
mkdir -p "$OUT"

# rec <名字> <工作目录> <PATH 前缀> <HOME>
# 把 HOME 设成工作目录的上一级：提示符里的路径就是短短的 ~/…，不会把命令挤到折行。
rec() {
    python3 "$HERE/rec.py" --script "$HERE/$1.demo" --out "$OUT/$1.cast" --transcript "$OUT/$1.txt" --cwd "$2" \
        --cols "$COLS" --rows "$ROWS" --title "RewindFS · $1" --env "PATH=$3:$PATH" --env "HOME=$4"
    echo "recorded $1: $(wc -l < "$OUT/$1.cast") events"
}

# 1) 挂载：从两个空目录开始
rm -rf "$W"; mkdir -p "$W/m/store" "$W/m/work" "$W/m/bin"
ln -s "$REWIND" "$W/m/bin/rewind"
rec mount "$W/m" "$W/m/bin" "$W/m"
fusermount3 -u "$W/m/work" 2>/dev/null || true

# 2) 三个场景：各用一个全新的挂载，现场由 scripts/demo.sh --setup 布置
for d in demo1-slip demo2-agent demo3-ransom; do
    bash "$ROOT/scripts/demo.sh" "$REWIND" "$W/$d" --setup
    rec "$d" "$W/$d/mnt" "$W/$d/bin" "$W/$d"
    "$REWIND" umount "$W/$d/mnt" >/dev/null
done
rm -rf "$W"
ls -la "$OUT"

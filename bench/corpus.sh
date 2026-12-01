#!/usr/bin/env bash
# 准备评测语料（在服务器上运行）。只下载、校验、存放压缩包；解包由各评测脚本按需进行。
#
#   bench/corpus.sh [linux] [tokio] [all]
#
# 语料一：Linux 内核源码的 5 个连续补丁版本（6.6.1 … 6.6.5），来自清华 TUNA 镜像，
#         用镜像上的 sha256sums.asc 校验。每个版本约 8 万个文件、解包后约 1.4 GB。
#         相邻补丁版本之间只有很少的文件发生变化 —— 这正是“同一个项目的多个历史版本”。
# 语料二：tokio crate 的 20 个历史版本（1.35.0 起的各个次版本），来自 rsproxy 镜像。
#         每个版本约 500 个文件、解包后约 5 MB，用于小规模、快速的实验与演示。
#
# 下载下来的都是不可信数据：只解包到专用目录、只当作数据读写，从不执行其中的任何东西。
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
source "$HERE/env.sh"
DL="$EVAL/corpus/dl"
mkdir -p "$DL/linux" "$DL/tokio"
what="${*:-all}"

fetch() {  # fetch <url> <dest>
    [ -s "$2" ] && return 0
    curl -fsSL --retry 3 -m 900 -o "$2.part" "$1" && mv "$2.part" "$2"
}

if [[ "$what" == *linux* || "$what" == *all* ]]; then
    base=https://mirrors.tuna.tsinghua.edu.cn/kernel/v6.x
    fetch "$base/sha256sums.asc" "$DL/linux/sha256sums.asc"
    for v in ${LINUX_VERSIONS:-6.6.1 6.6.2 6.6.3 6.6.4 6.6.5}; do
        f="linux-$v.tar.xz"
        fetch "$base/$f" "$DL/linux/$f"
        want=$(grep " $f\$" "$DL/linux/sha256sums.asc" | awk '{print $1}')
        got=$(sha256sum "$DL/linux/$f" | awk '{print $1}')
        if [ "$want" != "$got" ]; then
            echo "CHECKSUM MISMATCH for $f: want $want got $got" >&2
            rm -f "$DL/linux/$f"
            exit 1
        fi
        echo "ok  $f  $(stat -c %s "$DL/linux/$f") bytes  sha256=$got"
    done
fi

if [[ "$what" == *tokio* || "$what" == *all* ]]; then
    # 从稀疏索引里取版本号与校验和（索引里每个版本一行 JSON，含 cksum = 包的 sha256）
    idx="$DL/tokio/index.jsonl"
    fetch "https://rsproxy.cn/index/to/ki/tokio" "$idx"
    python3 - "$idx" > "$DL/tokio/versions.txt" <<'PY'
import json, sys
seen = {}
for line in open(sys.argv[1]):
    d = json.loads(line)
    if d.get("yanked"):
        continue
    parts = d["vers"].split(".")
    if not all(p.isdigit() for p in parts) or len(parts) != 3:
        continue
    major, minor, patch = map(int, parts)
    if major == 1 and minor >= 35:
        seen[minor] = (d["vers"], d["cksum"])      # 每个次版本取最新的补丁版本
for minor in sorted(seen)[:20]:
    print(*seen[minor])
PY
    while read -r v ck; do
        f="tokio-$v.crate"
        fetch "https://rsproxy.cn/api/v1/crates/tokio/$v/download" "$DL/tokio/$f"
        got=$(sha256sum "$DL/tokio/$f" | awk '{print $1}')
        if [ "$ck" != "$got" ]; then
            echo "CHECKSUM MISMATCH for $f" >&2
            rm -f "$DL/tokio/$f"
            exit 1
        fi
        echo "ok  $f  $(stat -c %s "$DL/tokio/$f") bytes"
    done < "$DL/tokio/versions.txt"
fi
du -sh "$DL"/* 2>/dev/null

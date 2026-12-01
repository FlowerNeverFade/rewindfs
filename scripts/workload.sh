#!/usr/bin/env bash
# 真实负载快速检查：git、cargo、tar、sqlite、并发写、大文件吞吐。
# 用法：scripts/workload.sh <rewind 可执行文件> <工作目录> [源码树目录]
set -u
REWIND="$1"; W="$2"; SRC="${3:-}"
S="$W/store"; M="$W/mnt"
t() { local s=$(date +%s.%N); "$@"; local rc=$?; printf '    %-46s %6.2f s  (rc=%d)\n' "$*" "$(echo "$(date +%s.%N) - $s" | bc)" "$rc" | cut -c1-110; return $rc; }
fusermount3 -u "$M" 2>/dev/null; rm -rf "$W"; mkdir -p "$S" "$M"
"$REWIND" mount "$S" "$M" >/dev/null || { cat "$S/daemon.log"; exit 1; }
trap 'cd /; fusermount3 -u "$M" 2>/dev/null' EXIT
cd "$M"

echo "== sequential I/O (1 GiB, 1 MiB blocks)"
t dd if=/dev/zero of=zero.bin bs=1M count=1024 status=none
head -c 1073741824 /dev/urandom > "$W/rand.bin"
t cp "$W/rand.bin" rand.bin
t cmp "$W/rand.bin" rand.bin
t dd if=rand.bin of=/dev/null bs=1M status=none
rm -f zero.bin

echo "== git"
mkdir repo && cd repo
t git init -q .
for i in $(seq 1 200); do echo "line $i $(head -c 200 /dev/urandom | base64 -w0)" > "f$i.txt"; done
t git add -A
t git -c user.name=t -c user.email=t@example.com commit -q -m first
for i in $(seq 1 50); do echo "more $i" >> "f$i.txt"; done
t git -c user.name=t -c user.email=t@example.com commit -q -am second
t git checkout -q HEAD~1
t git checkout -q -
t git fsck --no-progress
git status --short | head -3
cd ..

echo "== sqlite"
if command -v sqlite3 >/dev/null; then
  t sqlite3 test.db "create table t(a integer primary key, b text); with recursive c(x) as (select 1 union all select x+1 from c where x<20000) insert into t select x, hex(randomblob(40)) from c;"
  t sqlite3 test.db "update t set b = 'changed' where a % 7 = 0; select count(*), sum(length(b)) from t;"
  t sqlite3 test.db "pragma integrity_check;"
fi

echo "== source tree copy + compare"
if [ -n "$SRC" ] && [ -d "$SRC" ]; then
  echo "    $(find "$SRC" -type f | wc -l) files, $(du -sh "$SRC" | cut -f1)"
  t cp -a "$SRC" tree
  t diff -r "$SRC" tree
  t tar cf "$W/tree.tar" tree
  mkdir x && t tar xf "$W/tree.tar" -C x
  t diff -r tree x/tree
  t rm -rf x
  t find tree -type f -name '*.rs' -exec grep -l unsafe {} +  > /dev/null
fi

echo "== 8 processes writing concurrently"
mkdir par
s=$(date +%s.%N)
for p in $(seq 1 8); do ( for i in $(seq 1 150); do head -c 20000 /dev/urandom > par/p$p-$i.bin; done ) & done; wait
printf '    1200 files x 20 KB from 8 procs               %6.2f s\n' "$(echo "$(date +%s.%N) - $s" | bc)"
[ "$(ls par | wc -l)" -eq 1200 ] && echo "    ok: 1200 files" || echo "    FAIL: $(ls par | wc -l) files"

echo "== cargo (hello world)"
if command -v cargo >/dev/null; then
  t cargo init -q --name hello --vcs none hello
  (cd hello && CARGO_TARGET_DIR="$M/hello/target" t cargo build -q --offline && ./target/debug/hello)
fi

echo "== summary"
"$REWIND" status --no-color
PID=$(pgrep -u "$(id -u)" -f "rewind mount $S" | head -1)
[ -n "$PID" ] && grep -E "VmRSS|VmHWM|Threads" /proc/$PID/status | tr '\n' ' ' && echo
"$REWIND" fsck --no-color
cd /
t "$REWIND" umount "$M"
t "$REWIND" fsck "$S" --no-color
t "$REWIND" mount "$S" "$M"
(cd "$M" && cmp "$W/rand.bin" rand.bin && echo "    ok: 1 GiB file intact after remount")
du -sh "$S" | sed 's/^/    store on disk: /'

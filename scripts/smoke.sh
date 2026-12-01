#!/usr/bin/env bash
# 真实挂载上的冒烟测试：挂载 → 基本读写 → 时间旅行 → 恢复 → 按进程撤销 → 卸载 → 重新挂载。
# 用法：scripts/smoke.sh <rewind 可执行文件> <工作目录>
set -u
REWIND="$1"; W="$2"
S="$W/store"; M="$W/mnt"
pass=0; fail=0
ok()   { pass=$((pass+1)); printf '  \033[32mok\033[0m   %s\n' "$1"; }
bad()  { fail=$((fail+1)); printf '  \033[31mFAIL\033[0m %s\n' "$1"; }
check(){ if eval "$2"; then ok "$1"; else bad "$1   [$2]"; fi; }
cleanup(){ fusermount3 -u "$M" 2>/dev/null; sleep 0.3; }
trap cleanup EXIT

fusermount3 -u "$M" 2>/dev/null; rm -rf "$W"; mkdir -p "$S" "$M"
echo "== mount"
"$REWIND" mount "$S" "$M" --commit-idle 300 || { echo "mount failed"; cat "$S/daemon.log"; exit 1; }
check "mountpoint is a fuse mount" "grep -q ' $M fuse.rewindfs ' /proc/mounts"
cd "$M"

echo "== basic operations"
mkdir -p proj/src proj/docs
printf 'fn main() {\n    println!("hello");\n}\n' > proj/src/main.rs
echo "# demo" > proj/README.md
seq 1 20000 > proj/docs/numbers.txt
check "file content round-trips"        "[ \"\$(cat proj/README.md)\" = '# demo' ]"
check "large file size"                 "[ \$(stat -c %s proj/docs/numbers.txt) -eq 108894 ]"
check "sha of large file"               "[ \"\$(seq 1 20000 | sha256sum)\" = \"\$(sha256sum < proj/docs/numbers.txt)\" ]"
echo "appended" >> proj/README.md
check "append"                          "[ \$(wc -l < proj/README.md) -eq 2 ]"
cp proj/README.md proj/copy.md && mv proj/copy.md proj/docs/moved.md
check "cp + mv"                         "cmp -s proj/README.md proj/docs/moved.md"
ln -s ../README.md proj/docs/link && ln proj/README.md proj/hard
check "symlink resolves"                "[ \"\$(cat proj/docs/link | head -1)\" = '# demo' ]"
check "hard link count"                 "[ \$(stat -c %h proj/README.md) -eq 2 ]"
chmod 600 proj/hard
check "chmod visible via other link"    "[ \$(stat -c %a proj/README.md) -eq 600 ]"
truncate -s 5 proj/docs/numbers.txt
check "truncate"                        "[ \"\$(cat proj/docs/numbers.txt | tr '\n' ' ')\" = '1 2 3' ]"
dd if=/dev/urandom of=proj/blob.bin bs=1M count=24 status=none
check "24 MiB random file"              "[ \$(stat -c %s proj/blob.bin) -eq 25165824 ]"
SUM1=$(sha256sum < proj/blob.bin)
printf 'PATCHED' | dd of=proj/blob.bin bs=1 seek=9000000 conv=notrunc status=none
check "in-place patch changes the hash" "[ \"\$SUM1\" != \"\$(sha256sum < proj/blob.bin)\" ]"
check "ls -la works"                    "[ \$(ls -la proj | wc -l) -ge 7 ]"
check ".rewind is hidden from ls"       "! ls -a | grep -q rewind"
check ".rewind is reachable"            "[ -f .rewind/README ] && grep -q head .rewind/status"

echo "== rewind CLI"
"$REWIND" status
"$REWIND" log -n 8
"$REWIND" versions proj/README.md
check "versions lists the append"       "[ \$($REWIND versions proj/README.md --no-color | grep -c write) -ge 2 ]"

echo "== time travel through plain ls / cat"
"$REWIND" tag before-disaster >/dev/null
check "tagged view shows the tree"      "[ -f .rewind/at/before-disaster/proj/README.md ]"
check "history is read-only"            "! ( echo x > .rewind/at/before-disaster/proj/README.md ) 2>/dev/null"
V1=$("$REWIND" versions proj/blob.bin --no-color | awk '/write/{print $2; exit}')
check "old version via .rewind/at/@seq" "[ \"\$SUM1\" = \"\$(sha256sum < .rewind/at/$V1/proj/blob.bin)\" ]"
check "old version via rewind cat"      "[ \"\$SUM1\" = \"\$($REWIND cat proj/blob.bin --at $V1 | sha256sum)\" ]"

echo "== scenario 1: rm -rf, then rewind"
BEFORE=$(cd proj && find . -type f | sort | xargs sha256sum | sha256sum)
sleep 1.2
rm -rf proj
check "project is gone"                 "[ ! -e proj ]"
check "…but still there 2 seconds ago"  "[ -f .rewind/at/2s/proj/src/main.rs ]"
"$REWIND" restore proj --at before-disaster
AFTER=$(cd proj && find . -type f | sort | xargs sha256sum | sha256sum)
check "restore brings back every byte"  "[ \"\$BEFORE\" = \"\$AFTER\" ]"
check "hard link survives the restore"  "[ \$(stat -c %h proj/README.md) -eq 2 ]"

echo "== restore is visible the moment it returns (no stale kernel cache)"
mkdir -p many/d1 many/d2
for i in $(seq 1 300); do echo "v1 $i" > many/d1/f$i; done
"$REWIND" tag many-v1 >/dev/null
for i in $(seq 1 300); do echo "v2 $i" > many/d1/f$i; done
cat many/d1/f* > /dev/null                                   # 让内核把 v2 的内容缓存起来
mv many/d1 many/d2/moved
"$REWIND" restore many --at many-v1 > /dev/null
STALE=$(cat many/d1/f* 2>&1 | grep -vc '^v1 ')               # 命令一返回就立刻读
check "no stale read right after restore"  "[ \"$STALE\" -eq 0 ]"
check "moved directory is back, no ESTALE" "[ -d many/d1 ] && [ ! -e many/d2/moved ] && [ \$(ls many/d1 | wc -l) -eq 300 ]"
check "history keeps original permissions" "[ \$(stat -c %a .rewind/at/many-v1/many/d1/f1) = \$(stat -c %a many/d1/f1) ]"
check "…and still refuses writes (EROFS)"   "! ( echo x >> .rewind/at/many-v1/many/d1/f1 ) 2>/dev/null"
rm -rf many

echo "== scenario 2: undo one process tree, keep the other's work"
echo "human note 1" > notes.txt
"$REWIND" run --name agent -- bash -c 'echo "// rewritten" > proj/src/main.rs; echo junk > proj/JUNK.txt; rm -rf proj/docs; mv proj/README.md proj/README.old; sleep 0.2'
echo "human note 2" >> notes.txt
check "agent damage is visible"         "[ ! -e proj/docs ] && [ -f proj/JUNK.txt ] && [ -f proj/README.old ]"
"$REWIND" actors
"$REWIND" undo --actor agent
AFTER2=$(cd proj && find . -type f | sort | xargs sha256sum | sha256sum)
check "undo restores the project"       "[ \"\$BEFORE\" = \"\$AFTER2\" ]"
check "the human's edits are kept"      "[ \$(wc -l < notes.txt) -eq 2 ]"

echo "== scenario 3: guardian trips on a bulk high-entropy overwrite, then one-click rollback"
mkdir -p vault
for i in $(seq 1 12); do seq $((i * 1000)) $((i * 1000 + 700)) > vault/report-$i.txt; done
sleep 0.5
VAULT=$(cd vault && sha256sum * | sha256sum)
"$REWIND" run --name bulk-overwrite -- bash -c '
  n=0
  for f in vault/*.txt; do
    head -c 4096 /dev/urandom > "$f" 2>/dev/null || { echo "write refused after $n file(s): $f"; break; }
    n=$((n+1))
  done
  echo "overwrote $n of 12 files"' 2>&1 | tee "$W/bulk.out" | grep -v "^  "
check "the job was stopped part-way"    "grep -q 'write refused' $W/bulk.out"
check "…after at most 6 files"          "[ \$(sed -n 's/^overwrote \([0-9]*\) of 12.*/\1/p' $W/bulk.out) -le 6 ]"
"$REWIND" guard status
# 取处于 ACTIVE 状态的那条告警（前面 rm -rf 一大批文件时留下的“批量删除”提示不算）。
ALERT=$("$REWIND" guard status --no-color | sed -n 's/.*alert #\([0-9]*\) .*\[ACTIVE\].*/\1/p' | head -1)
check "an alert was raised"             "[ -n \"\$ALERT\" ]"
check "files are damaged before rollback" "[ \"\$VAULT\" != \"\$(cd vault && sha256sum * | sha256sum)\" ]"
echo "still writable for everyone else" > vault/other.txt
check "other jobs are not affected"     "[ -f vault/other.txt ]"
rm -f vault/other.txt
"$REWIND" guard rollback "$ALERT"
check "rollback: lost files = 0"        "[ \"\$VAULT\" = \"\$(cd vault && sha256sum * | sha256sum)\" ]"
"$REWIND" guard release "$ALERT" >/dev/null

echo "== durability: unmount, fsck, remount"
"$REWIND" fsck --quick
cd "$W"
"$REWIND" umount "$M"
check "unmounted"                       "! grep -q ' $M ' /proc/mounts"
"$REWIND" fsck "$S"
"$REWIND" mount "$S" "$M" || { cat "$S/daemon.log"; exit 1; }
AFTER3=$(cd "$M/proj" && find . -type f | sort | xargs sha256sum | sha256sum)
check "data survives a remount"         "[ \"\$BEFORE\" = \"\$AFTER3\" ]"
check "history survives a remount"      "[ \"\$SUM1\" = \"\$(sha256sum < $M/.rewind/at/$V1/proj/blob.bin)\" ]"
(cd "$M" && "$REWIND" status)
"$REWIND" umount "$M"
echo
echo "passed $pass, failed $fail"
[ "$fail" -eq 0 ]

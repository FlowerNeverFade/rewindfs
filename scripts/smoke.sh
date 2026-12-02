#!/usr/bin/env bash
# 真实挂载上的冒烟测试：挂载 → 基本读写 → 时间旅行 → 恢复 → 按进程撤销 → 卸载 → 重新挂载。
# 用法：scripts/smoke.sh <rewind 可执行文件> <工作目录>
set -u
# 两个参数都转成绝对路径：脚本随后会进入挂载点，相对路径在那里就失效了。
REWIND="$(readlink -f "$1")"; W="$(readlink -m "$2")"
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
# 至少等 2 秒以上再删：下面要看“2 秒前”，那一刻项目必须已经建好（机器快时，前面的步骤可能不到 1 秒就做完了）。
sleep 2.2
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

echo "== undo is honest about what it could not undo (two writers interleaved on one file)"
echo "base" > inter.txt
# 会话：整体改写 → 等“人”追加一行 → 再追加一行。
"$REWIND" run --name interleave -- bash -c '
  seq 1 2000 > inter.txt
  until grep -q "human line" inter.txt; do sleep 0.05; done
  echo "session tail" >> inter.txt' 2>/dev/null &
# 最多等 30 秒：会话如果没能启动，这里也不会一直等下去（后面的检查会如实失败）。
for _ in $(seq 1 600); do [ "$(wc -l < inter.txt)" -ge 2000 ] && break; sleep 0.05; done
echo "human line" >> inter.txt
wait
UNDO_OUT=$("$REWIND" undo --actor interleave --no-color)
echo "$UNDO_OUT" | tail -3
check "the session's last edit is undone"      "[ \"\$(tail -1 inter.txt)\" = 'human line' ] && [ \$(wc -l < inter.txt) -eq 2001 ]"
check "the buried edit is reported, not hidden" "echo \"\$UNDO_OUT\" | grep -q '1 operation(s) kept'"
rm -f inter.txt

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

fill() { mkdir -p "$1"; for i in $(seq 1 12); do seq $((i * 1000)) $((i * 1000 + 700)) > "$1/doc-$i.txt"; done; sleep 0.5; }
active_alert() { "$REWIND" guard status --no-color | sed -n 's/.*alert #\([0-9]*\) .*\[ACTIVE\].*/\1/p' | head -1; }

echo "== guardian: one process per file, started as its own session (no single process touches 2 files)"
fill vault2
VAULT2=$(cd vault2 && sha256sum * | sha256sum)
cat > "$W/perfile.sh" <<'EOS'
n=0
for f in vault2/*.txt; do
  head -c 4096 /dev/urandom > "$f" 2>/dev/null || { echo "write refused after $n file(s): $f"; break; }
  mv "$f" "$f.locked" 2>/dev/null
  n=$((n+1))
done
echo "overwrote $n of 12 files"
EOS
setsid -w bash "$W/perfile.sh" > "$W/perfile.out" 2>&1
grep -E 'refused|overwrote' "$W/perfile.out"
check "stopped although every file had its own process" "grep -q 'write refused' $W/perfile.out"
check "…after at most 6 files"                           "[ \$(sed -n 's/^overwrote \([0-9]*\) of 12.*/\1/p' $W/perfile.out) -le 6 ]"
ALERT2=$(active_alert)
check "an alert names the script"                        "[ -n \"\$ALERT2\" ]"
echo "smoke.sh itself is a different job" > vault2/other.txt && rm -f vault2/other.txt
check "the surrounding shell is not frozen"              "[ ! -e vault2/other.txt ]"
"$REWIND" guard rollback "$ALERT2" >/dev/null
check "rollback: contents and names are all back"        "[ \"\$VAULT2\" = \"\$(cd vault2 && sha256sum * | sha256sum)\" ]"
"$REWIND" guard release "$ALERT2" >/dev/null

if command -v script >/dev/null 2>&1; then
  echo "== guardian: the same loop typed at an interactive shell (every command is a job of its own)"
  fill vault3
  VAULT3=$(cd vault3 && sha256sum * | sha256sum)
  printf '%s\n' "cd $M" 'for f in vault3/*.txt; do head -c 4096 /dev/urandom > "$f"; done' 'exit' > "$W/typed.txt"
  LC_ALL=C timeout 60 script -qfc "bash --norc --noprofile -i" /dev/null < "$W/typed.txt" > "$W/typed.out" 2>&1
  check "the shell is stopped part-way"                  "[ \$(grep -c 'Read-only file system' $W/typed.out) -ge 6 ]"
  ALERT3=$(active_alert)
  check "an alert names the shell"                       "[ -n \"\$ALERT3\" ]"
  "$REWIND" guard rollback "$ALERT3" >/dev/null
  check "rollback: lost files = 0"                       "[ \"\$VAULT3\" = \"\$(cd vault3 && sha256sum * | sha256sum)\" ]"
  "$REWIND" guard release "$ALERT3" >/dev/null
else
  echo "== (skipped: interactive-shell scenario needs script(1) from util-linux)"
fi

if [ -n "$(sed -n 's/^0:://p' /proc/self/cgroup | grep -v '^/$')" ]; then
  echo "== guardian: every file handled by a detached process (re-parented to init) — only the login session links them"
  fill vault4
  VAULT4=$(cd vault4 && sha256sum * | sha256sum)
  for f in vault4/*.txt; do
    # 子 shell 立刻退出，里面的后台命令被 1 号进程收养：它和本脚本之间不再有父子关系。
    ( setsid sh -c "sleep 0.4; head -c 4096 /dev/urandom > '$f'" >/dev/null 2>&1 & )
    sleep 0.05
  done
  sleep 1.5
  ALERT4=$(active_alert)
  check "an alert names the login session"               "[ -n \"\$ALERT4\" ]"
  DAMAGED=$(for f in vault4/*.txt; do head -c 16 "$f" | grep -qa '^[0-9]' || echo x; done | wc -l)
  check "at most 6 of 12 files were reached"             "[ \"$DAMAGED\" -ge 1 ] && [ \"$DAMAGED\" -le 6 ]"
  check "this script is in the same login session: frozen too" "! ( echo x > vault4/probe.txt ) 2>/dev/null"
  "$REWIND" guard rollback "$ALERT4" >/dev/null
  check "…but the remedy still works: lost files = 0"    "[ \"\$VAULT4\" = \"\$(cd vault4 && sha256sum * | sha256sum)\" ]"
  "$REWIND" guard release "$ALERT4" >/dev/null
  echo "released" > vault4/probe.txt
  check "writable again after release"                   "[ -f vault4/probe.txt ]"
else
  echo "== (skipped: login-session scenario needs a non-root cgroup)"
fi

echo "== error codes"
LONG=$(printf 'X%.0s' $(seq 1 256))
check "a 256-byte name is ENAMETOOLONG, not ENOENT"      "LC_ALL=C stat $LONG 2>&1 | grep -q 'File name too long'"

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

echo "== unmounting a foreground daemon whose parent never reaps it"
# 子 shell 把守护进程放到后台之后 exec 成 sleep：守护进程退出后是一个没人回收的僵尸。
( "$REWIND" mount "$S" "$M" -f >/dev/null 2>&1 & exec sleep 120 ) &
HOLDER=$!
for i in $(seq 1 100); do grep -q " $M fuse" /proc/mounts && break; sleep 0.1; done
T0=$(date +%s)
"$REWIND" umount "$M" >/dev/null
check "umount returns promptly"                         "[ \$(( \$(date +%s) - T0 )) -le 5 ] && ! grep -q ' $M ' /proc/mounts"
kill "$HOLDER" 2>/dev/null
echo
echo "passed $pass, failed $fail"
[ "$fail" -eq 0 ]

#!/usr/bin/env bash
# 并发压力测试：多个进程在同一棵目录树里同时做随机的创建 / 写 / 追加 / 读 / 改名 / 删除 / 列目录，
# 同时另有进程不停地调用 API（status / log / diff / 历史视图 / restore）。
# 目的不是测性能，而是找死锁、崩溃和不一致：结束后做在线与离线两次 fsck，并检查守护进程日志。
#
# 用法：scripts/stress.sh <rewind 可执行文件> <工作目录> [秒数=30] [进程数=12]
set -u
R="$1"; W="$2"; DUR="${3:-30}"; N="${4:-12}"
S="$W/store"; M="$W/mnt"
fusermount3 -u "$M" 2>/dev/null; rm -rf "$W"; mkdir -p "$S" "$M"
# Guardian 用 alert 模式：检测逻辑照常运行，但不冻结（否则随机数据的覆写会让整个测试停在只读状态）。
"$R" mount "$S" "$M" --guard alert --commit-idle 200 >/dev/null || { cat "$S/daemon.log"; exit 1; }
PID=$(pgrep -u "$(id -u)" -f "rewind mount $S" | head -1)
cd "$M"

worker() {
    local w=$1 i=0 end=$((SECONDS + DUR)) d f
    while [ $SECONDS -lt $end ]; do
        i=$((i + 1)); d=d$((RANDOM % 6)); f=$d/f$((RANDOM % 40))
        case $((RANDOM % 12)) in
            0) mkdir -p "$d/sub$((RANDOM % 3))" ;;
            1|2) mkdir -p "$d" && head -c $((RANDOM * 8)) /dev/urandom > "$f" ;;
            3|4) echo "line $i from worker $w" >> "$f" ;;
            5) cat "$f" > /dev/null ;;
            6) mv "$f" "$d/g$((RANDOM % 40))" ;;
            7) rm -f "$f" ;;
            8) ls -la "$d" > /dev/null ;;
            9) cp "$f" "d$((RANDOM % 6))/c$((RANDOM % 40))" ;;
            10) truncate -s $((RANDOM * 2)) "$f" ;;
            11) [ $((RANDOM % 25)) -eq 0 ] && rm -rf "$d" ;;
        esac 2>/dev/null
    done
    echo "$i" > "$W/worker-$w.count"
}

api_hammer() {
    local end=$((SECONDS + DUR)) n=0
    while [ $SECONDS -lt $end ]; do
        "$R" status --json > /dev/null || echo "status failed" >> "$W/api-errors"
        "$R" log -n 100 --json > /dev/null || echo "log failed" >> "$W/api-errors"
        "$R" diff 3s --json > /dev/null || echo "diff failed" >> "$W/api-errors"
        "$R" restore d1 --at 2s --dry-run --json > /dev/null 2>&1
        ls -R .rewind/at/2s/ > /dev/null 2>&1
        "$R" actors --json > /dev/null || echo "actors failed" >> "$W/api-errors"
        # 每隔几轮做一次真正的垃圾回收（只留最近 5 秒的历史）：回收器与正在进行的写入、提交并发。
        # 这正是评测的崩溃测试抓到“回收掉了尚未提交的写入所依赖的块”那个缺陷的场景；最后的 fsck 会查出任何悬空的块。
        if [ $((n % 4)) -eq 3 ]; then
            "$R" gc --keep 5s > /dev/null 2>&1 || echo "gc failed" >> "$W/api-errors"
            echo x >> "$W/gc.count"
            # 回收之后立刻查一遍：悬空的块如果等到最后才查，多半已经随着旧版本一起被下一次回收抹掉了。
            "$R" fsck --quick --no-color > "$W/fsck-live.out" 2>&1 || { echo "round $n:"; grep -m 3 -E "✗|missing|problem" "$W/fsck-live.out"; } >> "$W/fsck-errors"
        fi
        n=$((n + 1))
    done
    echo "$n" > "$W/api.count"
}

for w in $(seq 1 "$N"); do worker "$w" & done
api_hammer &
# 中途做几次真正的恢复与标签。
for k in 1 2 3; do
    sleep $((DUR / 4))
    "$R" tag "mid$k" > /dev/null 2>&1
    "$R" restore "d$k" --at 1s > /dev/null 2>&1
done
wait

ops=0; for f in "$W"/worker-*.count; do ops=$((ops + $(cat "$f"))); done
echo "workers: $N processes, $ops operations in ${DUR}s; API rounds: $(cat "$W/api.count" 2>/dev/null || echo 0); concurrent GC runs: $(wc -l < "$W/gc.count" 2>/dev/null || echo 0)"
[ -s "$W/api-errors" ] && { echo "API ERRORS:"; sort "$W/api-errors" | uniq -c; }
kill -0 "$PID" 2>/dev/null && echo "daemon alive (RSS $(awk '/VmRSS/{print $2/1024 " MiB"}' /proc/$PID/status))" || echo "DAEMON DIED"
"$R" status --no-color | sed -n '3,7p'
"$R" guard status --no-color | head -1
rc=0
[ -s "$W/fsck-errors" ] && { echo "CONSISTENCY ERRORS WHILE RUNNING (fsck right after a concurrent GC):"; head -12 "$W/fsck-errors"; rc=1; }
"$R" fsck --no-color || rc=1
# 当前内容与“现在”的历史视图必须一致。
"$R" tag final > /dev/null
diff -r . .rewind/at/final > /dev/null 2>&1 && echo "live tree == tagged view" || { echo "MISMATCH between the live tree and its tagged view"; rc=1; }
cd /
"$R" umount "$M" || rc=1
"$R" fsck "$S" --no-color || rc=1
grep -ciE "panicked|poison" "$S/daemon.log" | sed 's/^/panics in daemon.log: /'
grep -iE "panicked|poison|failed" "$S/daemon.log" | head -5
grep -qiE "panicked|poison" "$S/daemon.log" && rc=1
[ $rc -eq 0 ] && echo "stress test passed" || echo "STRESS TEST FAILED"
exit $rc

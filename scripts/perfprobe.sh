#!/usr/bin/env bash
# 写路径探针：写 1 GiB，然后打印守护进程内各阶段的耗时。用法：perfprobe.sh <rewind> <工作目录> [mount 选项…]
R="$1"; W="$2"; shift 2
fusermount3 -u "$W/mnt" 2>/dev/null; rm -rf "$W"; mkdir -p "$W/store" "$W/mnt"
head -c 1073741824 /dev/urandom > "$W/rand.bin"
"$R" mount "$W/store" "$W/mnt" "$@" >/dev/null || exit 1
cd "$W/mnt"
/usr/bin/time -f "cp 1 GiB random (128 KiB writes): %e s" cp "$W/rand.bin" rand.bin
/usr/bin/time -f "dd 1 GiB zeros  (1 MiB writes):   %e s" dd if=/dev/zero of=zero.bin bs=1M count=1024 status=none
/usr/bin/time -f "cat 1 GiB random (cold):          %e s" cat rand.bin > /dev/null
sleep 2.5
"$R" status --json | python3 -c '
import sys, json
d = json.load(sys.stdin)["stats"]["perf"]
for k, v in sorted(d.items(), key=lambda kv: -kv[1]["count"] * kv[1]["mean_us"]):
    print("  %-13s n=%6d  mean=%9.1f us  p50=%9.1f  p99=%10.1f  total=%6.2f s" % (k, v["count"], v["mean_us"], v["p50_us"], v["p99_us"], v["count"] * v["mean_us"] / 1e6))
'
cd /; "$R" umount "$W/mnt" >/dev/null; sleep 0.5; rm -rf "$W"

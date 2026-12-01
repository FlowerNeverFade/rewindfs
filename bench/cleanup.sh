#!/usr/bin/env bash
# 清理评测会话在服务器上留下的一切：卸载自己的挂载点、结束自己起的进程、删除自己的目录。
#
#   bench/cleanup.sh            卸载 + 结束进程 + 清空 work/（保留源码、构建产物、语料、结果）
#   bench/cleanup.sh --all      在此基础上删除评测会话的两个专属目录（最终交付之后执行）
#
# 只动评测会话自己的东西：/dev/shm/rewindfs-oscourse/eval 与磁盘组的工作目录（$NVME，默认 /data3/$USER/rewindfs-eval）。
set -u
RWS=/dev/shm/rewindfs-oscourse
EVAL=$RWS/eval
NVME=${NVME:-/data3/$USER/rewindfs-eval}

# 1) 编排脚本（先停它们，免得一边卸载一边又挂上）
pkill -u "$(id -u)" -f "$EVAL/src/bench/harness/" 2>/dev/null
sleep 0.5
# 2) 卸载位于自己目录下的全部 FUSE 挂载点（包括守护进程已死的残留挂载）
for m in $(awk -v a="$EVAL/" -v b="$NVME/" 'index($2,a)==1 || index($2,b)==1 {print $2}' /proc/mounts); do
    fusermount3 -u "$m" 2>/dev/null || fusermount3 -u -z "$m" 2>/dev/null
done
# 3) 结束自己起的守护进程 / 负载进程（按可执行文件路径或挂载目录匹配，只匹配自己目录下的）
pkill -u "$(id -u)" -f "$EVAL/bin/rwbench" 2>/dev/null
pkill -u "$(id -u)" -f "rewind mount $EVAL/" 2>/dev/null
pkill -u "$(id -u)" -f "rewind mount $NVME/" 2>/dev/null
sleep 0.5
# 4) 删除工作数据
for d in "$EVAL/work" "$NVME/work"; do
    [ -d "$d" ] && chmod -R u+rwX "$d" 2>/dev/null
    rm -rf "$d"
done
if [ "${1:-}" = "--all" ]; then
    chmod -R u+rwX "$EVAL" "$NVME" 2>/dev/null
    rm -rf "$EVAL" "$NVME"
fi
echo "--- mounts under eval dirs (should be empty):"
grep -E " ($EVAL|$NVME)/" /proc/mounts || true
echo "--- processes (should be empty):"
pgrep -u "$(id -u)" -af "$EVAL/|$NVME/" | grep -v cleanup.sh || true
echo "--- directories:"
ls -d "$EVAL" "$NVME" 2>&1
du -sh "$EVAL" "$NVME" 2>/dev/null

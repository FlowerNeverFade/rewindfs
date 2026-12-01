#!/usr/bin/env bash
# 在服务器上把全部评测按固定的顺序跑一遍（约两个半小时）。
# 原始结果在 $EVAL/results/raw/，总进度在 $EVAL/logs/run-all.log，每一步的输出在 $EVAL/logs/run-all-<步骤>.log。
#
#   bench/run-all.sh            全部
#   bench/run-all.sh quick      只跑第一段（正确性、崩溃、Guardian、时间旅行、空间、内核库测试；约 25 分钟）
#   bench/run-all.sh perf       只跑第二段（性能、线程数与调频、真实工具负载；约两小时）
#
# 顺序与理由：
#   第一段 —— 三条链同时跑。它们各用各的目录，量的主要是“对不对”和“占多少”，对机器上别的负载不敏感：
#       B  功能正确性 → 崩溃一致性
#       C  Guardian → 时间旅行与资源 → 空间（离线分析 + 挂载后实测）
#       D  内核库层面的测试战役 → 微基准
#   第二段 —— 独占机时，一次只跑一个：
#       性能（内存组）→ 线程数与调频实验 → 性能（磁盘组）→ 真实工具负载
#
# 某一步失败不会中断后面的步骤，但会在 run-all.log 里留下一行 FAILED。
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
source "$HERE/env.sh"
cd "$HERE/.."
L="$EVAL/logs"
mkdir -p "$L" "$EVAL/results/raw"
export RWBENCH_CORE="$EVAL/bin/rwbench"

stamp() { echo "[$(date +%T)] $*" | tee -a "$L/run-all.log"; }
run() { # run <步骤名> <命令…>
    local name="$1"; shift
    stamp "start  $name"
    if "$@" > "$L/run-all-$name.log" 2>&1; then stamp "done   $name"; else stamp "FAILED $name (see $L/run-all-$name.log)"; fi
}

chain_b() {
    run correctness python3 bench/harness/correctness.py --seeds 12 --ops 2000 --undo-seeds 20 --fresh
    run crash python3 bench/harness/crash.py --rounds 40 --gc-prob 0.5 --fresh
}
chain_c() {
    run guardian python3 bench/harness/guardian.py --only detect,multi,benign,cost --reps 5 --fresh
    run timetravel python3 bench/harness/timetravel.py --sizes 1000,10000,100000 --reps 3 --fresh
    run space-offline python3 bench/harness/space_offline.py
    run space python3 bench/harness/space.py --fresh
}
micro() {
    mkdir -p "$EVAL/work/micro"
    "$EVAL/bin/rwbench" micro --size 256M --reps 5 --dir "$EVAL/work/micro" > "$EVAL/results/raw/micro.json.new" && mv "$EVAL/results/raw/micro.json.new" "$EVAL/results/raw/micro.json"
    local rc=$?
    rm -rf "$EVAL/work/micro"
    return $rc
}
chain_d() {
    run coretest python3 bench/harness/coretest.py --seeds 24 --ops 6000 --crash-rounds 200 --undo-rounds 40 --dir-seeds 6 --jobs 10
    run micro micro
}
stage_quick() {
    chain_b &
    chain_c &
    chain_d &
    wait
}
stage_perf() {
    run perf-tmpfs python3 bench/harness/perf.py --targets tmpfs,passthru-tmpfs,rewind-tmpfs --reps 5 --fresh
    run threads python3 bench/harness/threads.py --reps 3 --fresh
    run perf-nvme python3 bench/harness/perf.py --targets ext4-nvme,passthru-nvme,rewind-nvme --reps 5 --scale-threads 1,4,16
    run realworld python3 bench/harness/realworld.py --targets tmpfs,passthru-tmpfs,rewind-tmpfs --reps 3 --fresh
}

stamp "run-all ${1:-all}: $(head -1 "$EVAL/kernel/current/VERSION" 2>/dev/null)"
case "${1:-all}" in
    all) stage_quick; stamp "QUICK-STAGE-DONE"; stage_perf ;;
    quick) stage_quick; stamp "QUICK-STAGE-DONE" ;;
    perf) stage_perf ;;
    *) sed -n '2,8p' "$0"; exit 2 ;;
esac
stamp "ALL-DONE"

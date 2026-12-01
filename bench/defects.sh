#!/usr/bin/env bash
# 第 7 节“评测与使用中发现的缺陷”的原始证据：把同一个复现脚本分别跑在“修复之前的那个版本”和当前版本上，结果存档。
# （在服务器上运行；需要旧版本的二进制，见下面各段的说明。结果写到 $EVAL/results/defects/。）
#
#   bench/defects.sh stale-read <旧版本 rewind> <新版本 rewind>     缺陷 #1：restore 返回后读到旧内容
#                                                                 （其中一个写 - 就只测另一个；汇总时“修复后”取最后一次）
#   bench/defects.sh guardian   <旧版本 rewind>                    Guardian 被“每个文件一个进程”绕过（新版本的结果在 raw/guardian.jsonl）
#
# 缺陷 #2（撤销漏报冲突）与 #5（回收与提交的竞争）的证据是当时那一轮评测的原始记录，已在 results/defects/ 里：
#   undo-overlap-m2.1.jsonl、crash-m2.3.jsonl。
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
source "$HERE/env.sh"
OUT="$EVAL/results/defects"
mkdir -p "$OUT"
case "${1:-}" in
  stale-read)
    for tag_bin in "before:$2" "after:$3"; do
        tag="${tag_bin%%:*}"; bin="${tag_bin#*:}"
        if [ "$bin" = "-" ]; then continue; fi
        W="$EVAL/work/defect-stale-$tag"; rm -rf "$W"; mkdir -p "$W/store" "$W/mnt"
        "$bin" mount "$W/store" "$W/mnt" --guard off > /dev/null
        ver=$("$bin" --version | head -1)
        vfile=""                                    # 发布目录里的 VERSION 第一行（里程碑与 git 提交）
        for c in "$(dirname "$bin")/VERSION" "$(dirname "$bin")/../VERSION"; do
            if [ -f "$c" ]; then vfile=$(head -1 "$c"); break; fi
        done
        res=$(python3 "$HERE/harness/repro/restore_stale_read.py" "$W/mnt" 10 40 25)
        "$bin" umount "$W/mnt" > /dev/null || fusermount3 -u "$W/mnt"
        rm -rf "$W"
        printf '{"defect": 1, "which": "%s", "binary_sha256": "%s", "binary_version": "%s", "version": "%s", "result": %s}\n' \
            "$tag" "$(sha256sum "$bin" | cut -c1-64)" "$ver" "$vfile" "$res" | tee -a "$OUT/restore-stale-read.jsonl" | cut -c1-400
    done
    ;;
  guardian)
    REWIND="$2" RESULTS="$OUT/guardian-before" python3 "$HERE/harness/guardian.py" --only detect --reps 3 \
        --forms inplace,separate-8,per-file-process,detached-process,truncate-first --out guardian --fresh
    ;;
  *)
    sed -n '2,10p' "$0"; exit 2 ;;
esac

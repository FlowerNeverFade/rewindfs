# 服务器端环境（source 之）。评测会话专用目录：/dev/shm/rewindfs-oscourse/eval
# 共享工具链（rustup/）只读使用；CARGO_HOME 与 CARGO_TARGET_DIR 都指到自己的目录，
# 不向共享的 cargo/ 与 target/ 写任何东西。
export RWS=/dev/shm/rewindfs-oscourse
export EVAL=${EVAL:-$RWS/eval}
export NVME=${NVME:-/data3/$USER/rewindfs-eval}
export RUSTUP_HOME=$RWS/rustup
export CARGO_HOME=$EVAL/cargo
export CARGO_TARGET_DIR=$EVAL/target
export RUSTUP_DIST_SERVER=https://mirrors.tuna.tsinghua.edu.cn/rustup
export RUSTUP_UPDATE_ROOT=https://mirrors.tuna.tsinghua.edu.cn/rustup/rustup
export RUSTUP_TOOLCHAIN=${RUSTUP_TOOLCHAIN:-stable}
export PATH=$EVAL/bin:$RWS/cargo/bin:$PATH
export RWBENCH=$EVAL/bin/rwbench
# 被测内核：一律用 pin.sh 钉住的副本（stable/ 会被原地更新，不能直接用）
if [ -z "${REWIND:-}" ]; then
    if [ -x "$EVAL/kernel/current/rewind" ]; then REWIND=$EVAL/kernel/current/rewind; else REWIND=$RWS/stable/bin/rewind; fi
fi
export REWIND
export LC_ALL=C.UTF-8

#!/usr/bin/env python3
"""探针：一次“写文件 → 关闭 → 重新打开读”在某个 FUSE 文件系统上各阶段有多少请求到达了守护进程。

    python3 fuse_cache_probe.py rewind <挂载点>
    python3 fuse_cache_probe.py passthru <挂载点> <守护进程 pid> <守护进程日志>

用来确认对照组与 RewindFS 在内核缓存方面的行为是否一致（见 bench/README.md “对照组的公平性”）。
"""
import http.client, json, os, signal, subprocess, sys, time

kind, mnt = sys.argv[1], sys.argv[2]
if kind == "rewind":
    ep = open(mnt + "/.rewind/endpoint").read().split()
    host, token = ep[0].replace("http://", ""), ep[1].split("=", 1)[1]

    def counts():
        c = http.client.HTTPConnection(host, timeout=60)
        c.request("POST", "/api", json.dumps({"method": "stats", "params": {}}), {"Authorization": "Bearer " + token})
        p = json.loads(c.getresponse().read())["result"]["perf"]
        c.close()
        return {k: v.get("count", 0) for k, v in p.items() if "." not in k and k != "commit"}
else:
    pid, plog = int(sys.argv[3]), sys.argv[4]

    def counts():
        os.kill(pid, signal.SIGUSR2)
        time.sleep(0.08)
        return json.loads([l for l in open(plog).read().splitlines() if l.startswith("passthru-stats")][-1].split(" ", 1)[1])

prev = counts()


def step(label, fn):
    global prev
    fn()
    cur = counts()
    d = {k: cur[k] - prev.get(k, 0) for k in cur if cur[k] != prev.get(k, 0)}
    print("  %-44s %s" % (label, d))
    prev = cur


def write(f, n):
    fd = os.open(f, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o644)
    for _ in range(n):
        os.write(fd, os.urandom(1 << 20))
    os.close(fd)


def read(f):
    fd = os.open(f, os.O_RDONLY)
    while os.read(fd, 1 << 20):
        pass
    os.close(fd)


a, b = mnt + "/probe-a.bin", mnt + "/probe-b.bin"
step("write 8 MiB to a new file, close", lambda: write(a, 8))
step("read it (1st time after the write)", lambda: read(a))
step("read it again", lambda: read(a))
step("write 8 MiB to another new file, close", lambda: write(b, 8))
step("stat --cached=never (forces GETATTR)", lambda: subprocess.run(["stat", "--cached=never", b], stdout=subprocess.DEVNULL))
step("read it (1st time after the write)", lambda: read(b))
step("overwrite 1 MiB in the middle of a, close", lambda: (lambda fd: (os.pwrite(fd, os.urandom(1 << 20), 3 << 20), os.close(fd)))(os.open(a, os.O_WRONLY)))
step("read a", lambda: read(a))

#!/usr/bin/env python3
"""实验：通过 FUSE 写完一个文件之后，第一次读它需不需要回到守护进程？

内核（auto_inval_data）在拿到新的属性时，如果发现 mtime 与它缓存的不一样，就会丢弃这个文件的页缓存。
这个脚本分别在 RewindFS 与纯透传对照组上：建文件 → 写 16 MiB → 关闭 → 重新打开读一遍，
统计“读这一遍期间守护进程收到了多少个 READ / GETATTR 请求”。
第三个实验把透传后备文件的 mtime 改回创建时的值，用来确认触发失效的确实是 mtime。

    python3 pagecache_after_write.py <rewind 挂载点> <透传挂载点> <透传后备目录> <透传守护进程 pid> <透传守护进程的日志>
"""
import http.client
import json
import os
import signal
import sys
import time

rmnt, pmnt, pback, ppid, plog = sys.argv[1], sys.argv[2], sys.argv[3], int(sys.argv[4]), sys.argv[5]
ep = open(rmnt + "/.rewind/endpoint").read().split()
host = ep[0].replace("http://", "")
token = ep[1].split("=", 1)[1]


def rcounts():
    c = http.client.HTTPConnection(host, timeout=60)
    c.request("POST", "/api", json.dumps({"method": "stats", "params": {}}), {"Authorization": "Bearer " + token})
    p = json.loads(c.getresponse().read())["result"]["perf"]
    c.close()
    return {k: p.get(k, {}).get("count", 0) for k in ("getattr", "read")}


def pcounts():
    os.kill(ppid, signal.SIGUSR2)
    time.sleep(0.08)
    line = [l for l in open(plog).read().splitlines() if l.startswith("passthru-stats")][-1]
    d = json.loads(line.split(" ", 1)[1])
    return {k: d.get(k, 0) for k in ("getattr", "read")}


def experiment(label, mnt, counts, backing=None):
    f = mnt + "/" + label + ".bin"
    fd = os.open(f, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o644)
    m_create = os.fstat(fd).st_mtime_ns
    bm = os.stat(backing + "/" + label + ".bin") if backing else None
    time.sleep(0.2)
    buf = os.urandom(1 << 20)
    for _ in range(16):
        os.write(fd, buf)
    os.close(fd)
    if backing:
        os.utime(backing + "/" + label + ".bin", ns=(bm.st_atime_ns, bm.st_mtime_ns))   # 把后备文件的 mtime 改回创建时的值
    c0 = counts()
    fd = os.open(f, os.O_RDONLY)
    while os.read(fd, 1 << 20):
        pass
    m_read = os.fstat(fd).st_mtime_ns
    os.close(fd)
    c1 = counts()
    changed = m_read != m_create
    print("%-34s mtime changed since create: %s (%.0f ms); requests reaching the daemon during the first read: READ %d, GETATTR %d"
          % (label, changed, (m_read - m_create) / 1e6, c1["read"] - c0["read"], c1["getattr"] - c0["getattr"]))


experiment("rewindfs", rmnt, rcounts)
experiment("passthru", pmnt, pcounts)
experiment("passthru-backing-mtime-restored", pmnt, pcounts, backing=pback)

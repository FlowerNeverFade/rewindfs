#!/usr/bin/env python3
"""复现：`restore` 返回之后立刻读，读到的还是恢复之前的内容（内核缓存尚未失效）。

    python3 restore_stale_read.py <挂载点> <轮数> <目录数> <每个目录的文件数>
    例：python3 restore_stale_read.py /path/to/mnt 10 40 25

每一轮：建 目录数 × 文件数 个文件（内容 v1）→ 记下 seq → 把每个文件改写成 v2 并读一遍（进页缓存）、
把每个目录挪到另一个父目录下（进目录项缓存）→ 调 API `restore` 回到那个 seq → **API 一返回就立刻**
把所有文件读一遍（倒序）。期望全部读到 v1；统计读到 v2（陈旧内容）与出错（ESTALE 等）的次数。
300 ms 之后再读一遍，确认最终状态是对的。
"""
import http.client, json, os, sys, time
mnt = sys.argv[1]; n = int(sys.argv[2]); ND = int(sys.argv[3]); NF = int(sys.argv[4])
ep = open(mnt + "/.rewind/endpoint").read().split()
host = ep[0].replace("http://", ""); token = ep[1].split("=", 1)[1]
def api(method, params=None):
    c = http.client.HTTPConnection(host, timeout=120)
    c.request("POST", "/api", json.dumps({"method": method, "params": params or {}}), {"Authorization": "Bearer " + token, "Content-Type": "application/json"})
    r = json.loads(c.getresponse().read()); c.close()
    if not r.get("ok"): raise RuntimeError(r)
    return r["result"]
base = mnt + "/race2"; os.makedirs(base, exist_ok=True)
tot = dict(iterations=n, dirs=ND, files_per_dir=NF, stale_content=0, estale=0, enoent=0, other_errors=0, reads=0, rounds_with_any_problem=0, restore_ms=[])
samples = []
for it in range(n):
    d = f"{base}/r{it}"; os.makedirs(d + "/a"); os.makedirs(d + "/b")
    for k in range(ND):
        os.mkdir(f"{d}/a/d{k}")
        for j in range(NF):
            open(f"{d}/a/d{k}/f{j}", "w").write(f"v1 {k} {j}\n")
    s = api("daemon.flush")["head_seq"]
    for k in range(ND):
        for j in range(NF):
            p = f"{d}/a/d{k}/f{j}"
            open(p, "w").write(f"v2 changed {k} {j}\n"); open(p).read()
        os.rename(f"{d}/a/d{k}", f"{d}/b/d{k}"); os.listdir(f"{d}/b/d{k}")
    t0 = time.perf_counter()
    api("restore", {"path": f"/race2/r{it}", "at": s})
    tot["restore_ms"].append(round((time.perf_counter() - t0) * 1000, 2))
    bad = 0
    for k in reversed(range(ND)):
        for j in reversed(range(NF)):
            tot["reads"] += 1
            try:
                got = open(f"{d}/a/d{k}/f{j}").read()
                if got != f"v1 {k} {j}\n":
                    tot["stale_content"] += 1; bad += 1
                    if len(samples) < 3: samples.append(("stale", got.strip()))
            except OSError as e:
                bad += 1
                if e.errno == 116: tot["estale"] += 1
                elif e.errno == 2: tot["enoent"] += 1
                else: tot["other_errors"] += 1
                if len(samples) < 6: samples.append((e.errno, str(e)[-70:]))
    tot["rounds_with_any_problem"] += bad > 0
    time.sleep(0.3)
    late = 0
    for k in range(ND):
        for j in range(NF):
            try:
                if open(f"{d}/a/d{k}/f{j}").read() != f"v1 {k} {j}\n": late += 1
            except OSError: late += 1
    tot.setdefault("still_wrong_after_300ms", 0); tot["still_wrong_after_300ms"] += late
tot["samples"] = samples
print(json.dumps(tot, ensure_ascii=False))

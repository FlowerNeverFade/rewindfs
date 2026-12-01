#!/usr/bin/env python3
"""基于伪终端的终端演示录制器：把一段“剧本”在真实的 bash 里逐条执行，录成 asciicast v2（.cast）。

为什么自己写而不用 asciinema：服务器装不了软件包，而 Python 标准库的 pty 模块足够了；
并且“按剧本录制”能保证演示可以一条命令重新生成（内核更新后重录即可），不靠手打。

真实性说明：命令的**输出全部是真的**——剧本里的每条命令都在一个真实的交互式 bash 里执行，
输出原样、按真实到达时刻录下来。只有“敲键盘”的节奏是模拟的（逐字符送入伪终端，带一点
随机间隔），以及超过 --max-idle 的空闲等待会被压缩（与 asciinema 的 idle_time_limit 相同）。

剧本语法（一行一条）：
    $ <命令>            逐字符敲入并回车，等这条命令结束（提示符重新出现）
    @say <文字>         敲入一行以 # 开头的注释（旁白）
    @sleep <秒>         停顿
    @hide <命令>        不录制地执行一条命令（布置现场用）
    @type <文字>        敲入文字并回车，但不等提示符（给交互式程序喂输入）
    @wait <正则> [秒]   等到输出里出现匹配的文字
    @clear              清屏
    @timeout <秒>       之后每条命令的超时
    # 开头或空行         忽略

用法：
    python3 rec.py --script demo1.demo --out demo1.cast [--cwd DIR] [--env K=V ...]
                   [--cols 100] [--rows 28] [--title T] [--transcript demo1.txt]
"""
import argparse
import codecs
import fcntl
import json
import os
import pty
import random
import re
import select
import signal
import struct
import sys
import termios
import time

MARK = "\x1b]777;rwdemo-prompt\x07"          # 每次显示提示符之前由 PROMPT_COMMAND 发出，录制时剔除
ANSI_RE = re.compile(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b[@-Z\\-_]|\r")


class Recorder:
    def __init__(self, args):
        self.a = args
        self.events = []          # (时间, 文本)
        self.t0 = None
        self.clock = 0.0          # 压缩空闲之后的录制时间
        self.last_real = None
        self.recording = False
        self.buf = ""             # 尚未扫描过 MARK 的输出尾部
        self.dec = codecs.getincrementaldecoder("utf-8")(errors="replace")
        self.timeout = args.timeout
        self.rng = random.Random(args.seed)
        self.all_text = []

    # ── 伪终端 ──
    def spawn(self):
        env = dict(os.environ)
        env.update({"TERM": "xterm-256color", "LANG": "C.UTF-8", "LC_ALL": "C.UTF-8", "HISTFILE": "/dev/null",
                    "PS1": "$ ", "COLUMNS": str(self.a.cols), "LINES": str(self.a.rows)})
        for kv in self.a.env or []:
            k, _, v = kv.partition("=")
            env[k] = v
        pid, fd = pty.fork()
        if pid == 0:
            if self.a.cwd:
                os.chdir(self.a.cwd)
            os.execvpe("bash", ["bash", "--noprofile", "--norc", "-i"], env)
        self.pid, self.fd = pid, fd
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", self.a.rows, self.a.cols, 0, 0))
        # 布置 shell：提示符、提示符标记、颜色别名；这些都不录。
        ps1 = r"\[\e[38;5;208m\]rewind\[\e[0m\]:\[\e[38;5;80m\]\w\[\e[0m\]\$ "
        init = (
            "bind 'set enable-bracketed-paste off' 2>/dev/null; "
            f"PS1='{ps1}'; PROMPT_COMMAND='printf \"\\033]777;rwdemo-prompt\\007\"'; "
            "alias ls='ls --color=auto' grep='grep --color=auto' diff='diff --color=auto'; "
            "stty -ixon; clear\n"
        )
        time.sleep(0.3)
        os.write(fd, init.encode())
        self.wait_prompt(count=1, timeout=20)   # init 命令执行完、带标记的提示符第一次出现
        self.drain(0.2)
        self.buf = ""

    def now(self):
        """推进录制时钟：真实流逝的时间，单次空闲不超过 max_idle。"""
        t = time.monotonic()
        if self.last_real is not None:
            self.clock += min(t - self.last_real, self.a.max_idle)
        self.last_real = t
        return self.clock

    def emit(self, text):
        if not text:
            return
        t = self.now()
        self.all_text.append(text)
        if self.recording:
            self.events.append((t, text))
            if self.a.echo:
                sys.stderr.write(text)
                sys.stderr.flush()

    def pump(self, timeout):
        """读一次伪终端输出（最多等 timeout 秒）。返回读到的文本（已剔除提示符标记）。"""
        r, _, _ = select.select([self.fd], [], [], timeout)
        if not r:
            return None
        try:
            data = os.read(self.fd, 65536)
        except OSError:
            return ""
        if not data:
            return ""
        text = self.dec.decode(data)
        self.buf += text
        return text

    def flush_buf(self, keep_tail=True):
        """把缓冲里确定不属于标记的部分输出出去。返回本次见到的标记个数。"""
        n = self.buf.count(MARK)
        out = self.buf.replace(MARK, "")
        tail = ""
        if keep_tail:
            # 标记可能被拆在两次 read 之间：保留一个可能是标记前缀的尾巴。
            for k in range(min(len(MARK) - 1, len(out)), 0, -1):
                if MARK.startswith(out[-k:]):
                    tail, out = out[-k:], out[:-k]
                    break
        self.buf = tail
        self.emit(out)
        return n

    def drain(self, secs):
        end = time.monotonic() + secs
        while True:
            left = end - time.monotonic()
            if left <= 0:
                break
            if self.pump(left) is None:
                break
            self.flush_buf()

    def wait_prompt(self, count=1, timeout=None):
        timeout = timeout or self.timeout
        end = time.monotonic() + timeout
        seen = 0
        while seen < count:
            left = end - time.monotonic()
            if left <= 0:
                raise TimeoutError(f"no prompt within {timeout}s")
            t = self.pump(min(left, 0.5))
            if t == "":
                raise RuntimeError("shell exited unexpectedly")
            seen += self.flush_buf()
        self.drain(0.05)

    def wait_regex(self, pattern, timeout):
        rx = re.compile(pattern)
        end = time.monotonic() + timeout
        start = len(self.all_text)
        while True:
            if rx.search(ANSI_RE.sub("", "".join(self.all_text[start:]))):
                return
            left = end - time.monotonic()
            if left <= 0:
                raise TimeoutError(f"pattern {pattern!r} not seen within {timeout}s")
            t = self.pump(min(left, 0.2))
            if t == "":
                raise RuntimeError("shell exited unexpectedly")
            self.flush_buf()

    def type(self, text, enter=True):
        for ch in text:
            os.write(self.fd, ch.encode())
            # 模拟打字节奏：平均约 45 ms 一个字符，空格和标点稍慢一点。
            d = self.rng.uniform(0.018, 0.07) * self.a.typing
            if ch in " /|-":
                d += self.rng.uniform(0.0, 0.05) * self.a.typing
            self.drain(d)
        if enter:
            self.drain(0.25 * self.a.typing)
            os.write(self.fd, b"\r")

    # ── 剧本 ──
    def run(self, lines):
        self.spawn()
        self.recording = True
        self.last_real = time.monotonic()
        # 让录像以一个干净的提示符开头
        os.write(self.fd, b"\r")
        self.wait_prompt()
        for ln, raw in enumerate(lines, 1):
            line = raw.rstrip("\n")
            if not line.strip() or line.startswith("#"):
                continue
            try:
                if line.startswith("$ "):
                    self.type(line[2:])
                    self.wait_prompt()
                    self.drain(self.a.pause)
                elif line.startswith("@say "):
                    self.type("# " + line[5:])
                    self.wait_prompt()
                    self.drain(self.a.pause)
                elif line.startswith("@sleep "):
                    self.drain(float(line.split()[1]))
                elif line.startswith("@hide "):
                    self.recording = False
                    os.write(self.fd, (line[6:] + "\n").encode())
                    self.wait_prompt()
                    self.drain(0.1)
                    self.buf = ""
                    self.recording = True
                    self.last_real = time.monotonic()   # 布置现场花的时间不计入录像
                elif line.startswith("@type "):
                    self.type(line[6:])
                    self.drain(0.3)
                elif line.startswith("@wait "):
                    parts = line[6:].rsplit(" ", 1)
                    if len(parts) == 2 and re.fullmatch(r"[0-9.]+", parts[1]):
                        self.wait_regex(parts[0], float(parts[1]))
                    else:
                        self.wait_regex(line[6:], self.timeout)
                elif line.strip() == "@clear":
                    self.type("clear")
                    self.wait_prompt()
                elif line.startswith("@timeout "):
                    self.timeout = float(line.split()[1])
                else:
                    raise ValueError(f"unknown directive: {line}")
            except Exception as e:
                self.finish()
                raise SystemExit(f"rec.py: script line {ln}: {line!r}: {e}")
        self.drain(self.a.tail)
        self.finish()

    def finish(self):
        try:
            os.write(self.fd, b"\x04")
            time.sleep(0.1)
            os.kill(self.pid, signal.SIGHUP)
        except OSError:
            pass
        try:
            os.waitpid(self.pid, 0)
        except OSError:
            pass

    def save(self):
        header = {"version": 2, "width": self.a.cols, "height": self.a.rows, "timestamp": int(time.time()),
                  "title": self.a.title or os.path.basename(self.a.script),
                  "idle_time_limit": self.a.max_idle,
                  "env": {"SHELL": "/bin/bash", "TERM": "xterm-256color"}}
        base = self.events[0][0] if self.events else 0.0
        with open(self.a.out, "w", encoding="utf-8", newline="\n") as f:
            f.write(json.dumps(header, ensure_ascii=False) + "\n")
            for t, text in self.events:
                f.write(json.dumps([round(t - base, 4), "o", text], ensure_ascii=False) + "\n")
        if self.a.transcript:
            plain = ANSI_RE.sub("", "".join(text for _, text in self.events))
            with open(self.a.transcript, "w", encoding="utf-8", newline="\n") as f:
                f.write(plain)
        dur = (self.events[-1][0] - base) if self.events else 0
        print(json.dumps({"out": self.a.out, "events": len(self.events), "duration_secs": round(dur, 2),
                          "cols": self.a.cols, "rows": self.a.rows}))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--script", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--transcript")
    ap.add_argument("--cwd")
    ap.add_argument("--env", action="append")
    ap.add_argument("--cols", type=int, default=100)
    ap.add_argument("--rows", type=int, default=28)
    ap.add_argument("--title")
    ap.add_argument("--timeout", type=float, default=120.0)
    ap.add_argument("--max-idle", type=float, default=2.0)
    ap.add_argument("--typing", type=float, default=1.0, help="打字速度系数（越大越慢）")
    ap.add_argument("--pause", type=float, default=0.7, help="每条命令结束后的停顿")
    ap.add_argument("--tail", type=float, default=1.5, help="结尾停留")
    ap.add_argument("--seed", type=int, default=7)
    ap.add_argument("--echo", action="store_true", help="录制时把输出同时打到 stderr（调试用）")
    args = ap.parse_args()
    with open(args.script, encoding="utf-8") as f:
        lines = f.readlines()
    r = Recorder(args)
    r.run(lines)
    r.save()


if __name__ == "__main__":
    main()

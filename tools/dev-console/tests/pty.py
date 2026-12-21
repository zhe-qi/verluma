"""POSIX 真终端回归。先运行 cargo build --locked --release。"""

import base64
import fcntl
import json
import os
from pathlib import Path
import select
import signal
import struct
import subprocess
import sys
import termios
from time import monotonic, sleep

BINARY = Path(__file__).resolve().parents[1] / "target/release/verluma-dev-console"


def frame(event_type, **data):
    message = dict(v=1, session="pty", type=event_type, time="10:00:00", app="api", **data)
    return (json.dumps(message) + "\n").encode()


def exercise(quit_key):
    reader, writer = os.pipe()
    commands, output = os.pipe()
    pid, terminal = os.forkpty()
    if pid == 0:
        os.close(commands)
        os.dup2(output, 2)
        os.close(output)
        os.close(writer)
        os.dup2(reader, 0)
        os.close(reader)
        # 等父进程记录终端初始状态。
        os.read(0, 1)
        os.execv(BINARY, [str(BINARY)])

    os.close(reader)
    os.close(output)
    status = None

    def command(keys, action, app="api", **extra):
        os.write(terminal, keys)
        assert select.select([commands], [], [], 5)[0], f"未收到 {action} 命令"
        assert json.loads(os.read(commands, 4096)) == dict(action=action, app=app, **extra)


    def size(cols, rows):
        fcntl.ioctl(terminal, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))

    def expect(needle, keys=b""):
        if keys:
            os.write(terminal, keys)
        end = monotonic() + 5
        out = b""
        while monotonic() < end and needle not in out:
            if select.select([terminal], [], [], 0.05)[0]:
                chunk = os.read(terminal, 65536)
                if not chunk:
                    break
                out += chunk
        assert needle in out, f"没有收到预期的终端输出 {needle!r}"

    try:
        size(100, 24)
        before = termios.tcgetattr(terminal)
        os.write(writer, b"!")
        expect(b"\x1b[?1049h")
        os.write(writer, frame("service", state="ready"))
        os.write(writer, frame("detail", requestId="a",
                               request={"state": "empty"},
                               response={"state": "ok", "data": {"answer": "probe"}}))
        os.write(writer, frame("summary", requestId="a", traceId="test-trace",
                               kind="http", method="GET", path="/readyz", statusCode=200))
        expect(b"readyz")
        command(b"\x1b[Cr", "restart")
        command(b"\x1b[200~qsdrR\x1b[201~x", "stop")
        command(b"s", "start")
        command(b"R", "restart", "all")
        command(b"iq", "input", data="q")
        command(b"\r", "input", data="\r")
        command(b"\x1b[A", "input", data="\x1b[A")
        os.write(terminal, b"\x1b")
        sleep(0.1)
        command(b"d", "detach", "all")
        expect(b"\x1b]52;c;" + base64.b64encode(b"pnpm logs --trace test-trace"), b"c")
        expect(b"test-trace", b"\r")
        expect(b"probe", b"3")
        # 验证缓存轮换后仍选中原始请求。管道与终端分别负责日志与按键。
        for i in range(750):
            os.write(writer, frame("log", line=str(i), level="info"))
        os.write(writer, frame("dropped", count=12345))
        expect(b"12345")
        expect(b"\x1b]52;c;" + base64.b64encode(b"test-trace"), b"y")
        size(42, 12)
        expect(b"probe")
        expect(b"\x1b[?1049l", quit_key)
        end = monotonic() + 5
        while monotonic() < end:
            done, result = os.waitpid(pid, os.WNOHANG)
            if done:
                status = result
                break
            sleep(0.01)
        assert status == 0
        assert before == termios.tcgetattr(terminal), "退出后未恢复终端原始模式"
    finally:
        if status is None:
            os.kill(pid, signal.SIGKILL)
            os.waitpid(pid, 0)
        os.close(writer)
        os.close(terminal)
        os.close(commands)


def bridge():
    helper = Path(__file__).resolve().parents[3] / "scripts/dev/pty.py"
    for mode in ("eof", "signal", "exit"):
        with subprocess.Popen(
            [sys.executable, helper, sys.executable, "-c",
             "import os, sys; assert os.isatty(0) and os.isatty(1); "
             "print('ready', flush=True); value=input(); "
             "print('received=' + value, flush=True); sys.exit(7)"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE,
        ) as process:
            try:
                assert select.select([process.stdout], [], [], 5)[0]
                assert process.stdout.readline().strip() == b"ready"
                if mode == "signal":
                    process.terminate()
                elif mode == "eof":
                    process.stdin.close()
                else:
                    process.stdin.write(b"h\r")
                    process.stdin.flush()
                assert process.wait(timeout=5) == (7 if mode == "exit" else 143)
                if mode == "exit":
                    assert b"received=h" in process.stdout.read()
            finally:
                if process.poll() is None:
                    process.kill()


if __name__ == "__main__":
    bridge()
    for key in (b"q", b"\x03"):
        exercise(key)
    print("终端按键、服务控制、交互输入、缓存轮换、复制、缩放与退出恢复通过")

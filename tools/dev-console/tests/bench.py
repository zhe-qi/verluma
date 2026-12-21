"""在工作目录启动隔离的 dev:lite 并测量真实 HTTP 与 PTY，维护者需要 psutil。"""

import argparse
from concurrent.futures import ThreadPoolExecutor
import fcntl
from http.client import HTTPConnection
import json
import os
from pathlib import Path
import socket
from statistics import median
import struct
from tempfile import TemporaryDirectory
import termios
from threading import Thread
from time import monotonic, sleep
from urllib.parse import urlsplit

import psutil


def cpu(process):
    times = process.cpu_times()
    return (times.user + times.system) * 1000


def rss(process):
    return process.memory_info().rss / 1048576


def batch(port):
    client = HTTPConnection("127.0.0.1", port, timeout=5)
    times = []
    try:
        for _ in range(250):
            start = monotonic()
            client.request("GET", "/healthz", headers={"X-Trace-Id": "bench-dup"})
            response = client.getresponse()
            response.read()
            assert response.status == 200
            times.append((monotonic() - start) * 1000)
    finally:
        client.close()
    return times


def measure(parent, tty, rounds, baseline):
    # 仅按本启动器实际子进程发布的记录找端口，避免把压测打到已有服务。
    deadline = monotonic() + 600
    while monotonic() < deadline:
        processes = parent.children(recursive=True)
        api = next((p for p in processes if "--serve" in p.cmdline()), None)
        if api and list(Path(".cache/dev-api").glob(f"*-{api.pid}-*.url")):
            break
        if parent.status() == psutil.STATUS_ZOMBIE:
            raise RuntimeError("开发进程提前退出，请检查 Hatchet 离线文件和 Vite 启动状态")
        sleep(0.35)
    else:
        raise TimeoutError("未收到本次启动的 API 就绪记录")
    record = next(Path(".cache/dev-api").glob(f"*-{api.pid}-*.url"))

    url = urlsplit(record.read_text())
    assert url.hostname == "127.0.0.1" and url.port
    ui = [p for p in processes if "scripts/dev/start.ts" in p.cmdline() or "dev-console" in p.name()]
    if not baseline:
        ui.extend(p for p in processes if any(arg.endswith("/scripts/dev/dev-session.ts") for arg in p.cmdline()))
    assert len(ui) == (1 if baseline else 3), "启动器、会话进程或查看器不符合测试模式"
    sleep(1)
    metrics = []
    with ThreadPoolExecutor(4) as pool:
        for i in range(rounds + 3):
            api_start = cpu(api)
            ui_start = sum(map(cpu, ui))
            start = monotonic()
            times = sum(pool.map(batch, [url.port] * 4), [])
            sample = {
                "rps": 1000 / (monotonic() - start),
                "p95Ms": sorted(times)[949],
                "apiCpuMs": cpu(api) - api_start,
                "uiCpuMs": sum(map(cpu, ui)) - ui_start,
                "apiMiB": rss(api),
                "uiMiB": sum(map(rss, ui)),
            }
            if i >= 3:
                metrics.append(sample)
            sleep(0.065)
    sleep(0.6)
    delays = []
    for _ in range(8):
        before = output_bytes
        start = monotonic()
        os.write(tty, b"\x1b[A")
        while output_bytes == before:
            if monotonic() - start > 1:
                raise TimeoutError("按键后未收到终端输出")
            sleep(0.001)
        delays.append((monotonic() - start) * 1000)
        sleep(0.1)
    results = {k: round(median(row[k] for row in metrics), 3) for k in metrics[0]}
    results.update(
        rounds=rounds, inputMs=round(median(delays), 3), dropIndicator=None if baseline else dropped,
        apiPeakMiB=round(max(row["apiMiB"] for row in metrics), 2),
        uiPeakMiB=round(max(row["uiMiB"] for row in metrics), 2),
    )
    print(json.dumps(results))


# 不保存终端输出和请求详情。丢弃标记只能证明屏幕是否出现提示。
output_bytes = 0
dropped = False


def drain(tty):
    global output_bytes, dropped
    tail = b""
    while True:
        try:
            data = os.read(tty, 65536)
        except OSError:
            return
        if not data:
            return
        output_bytes += len(data)
        dropped |= "丢弃".encode() in tail + data
        tail = data[-8:]


def run(options, directory):
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = str(sock.getsockname()[1])
    pid, tty = os.forkpty()
    if pid == 0:
        fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", 32, 120, 0, 0))
        os.environ.update(
            TERM="xterm-256color", VERLUMA_DEV_LITE_DIR=directory, VERLUMA_HATCHET_OFFLINE="1",
            APP_HOST="127.0.0.1", APP_PORT=port, APP_PUBLIC_URL="http://127.0.0.1:" + port,
            BETTER_AUTH_URL="http://127.0.0.1:" + port, VERLUMA_DEV_PLAIN="0",
            VERLUMA_DEV_SPANS="0" if options.mode == "summary" else "1",
            VERLUMA_DEV_DETAILS="0" if options.mode == "summary" else "1",
        )
        os.execvp("pnpm", ["pnpm", "dev:lite"])
    parent = psutil.Process(pid)
    Thread(target=drain, args=(tty,), daemon=True).start()
    try:
        measure(parent, tty, options.rounds, options.mode == "baseline")
    finally:
        try:
            os.write(tty, b"q")
            parent.wait(timeout=20)
        except psutil.TimeoutExpired:
            os.write(tty, b"\x03")
            parent.wait(timeout=20)
        finally:
            os.close(tty)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=["baseline", "summary", "full"])
    parser.add_argument("--rounds", type=int, default=20)
    args = parser.parse_args()
    if args.rounds < 1:
        parser.error("轮数必须为正数")
    with TemporaryDirectory(prefix="verluma-console-") as tmp:
        run(args, tmp)

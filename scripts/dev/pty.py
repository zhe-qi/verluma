"""给有交互快捷键的开发应用提供独立的 POSIX 控制终端。"""

import errno
import fcntl
import os
import select
import signal
import struct
import sys
import termios
import time


def stop_group(pid, sig):
    try:
        os.killpg(pid, sig)
    # macOS 在进程组只剩僵尸进程时也可能返回 EPERM。
    except (ProcessLookupError, PermissionError):
        return False
    return True


def run(argv):
    stopping = False

    def stop(*_):
        nonlocal stopping
        stopping = True

    signals = (signal.SIGTERM, signal.SIGINT, signal.SIGHUP)
    for sig in signals:
        signal.signal(sig, stop)
    pid, master = os.forkpty()
    if pid == 0:
        for sig in signals:
            signal.signal(sig, signal.SIG_DFL)
        fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", 32, 120, 0, 0))
        os.execvp(argv[0], argv)

    status = None
    pending = bytearray()
    output = bytearray()
    try:
        os.set_blocking(master, False)
        os.set_blocking(1, False)
        while not stopping:
            inputs = [0] if len(pending) < 65536 else []
            if len(output) < 262144:
                inputs.append(master)
            outputs = ([1] if output else []) + ([master] if pending else [])
            readable, writable, _ = select.select(inputs, outputs, [], 0.1)
            if 0 in readable:
                data = os.read(0, 4096)
                if not data:
                    break
                pending.extend(data)
            try:
                if 1 in writable:
                    del output[:os.write(1, output)]
                if master in writable:
                    del pending[:os.write(master, pending)]
                if master in readable:
                    data = os.read(master, 65536)
                    if not data:
                        break
                    output.extend(data)
            except BlockingIOError:
                continue
            except OSError as error:
                if error.errno in (errno.EIO, errno.EPIPE):
                    break
                raise
            if master not in readable and not output:
                done, code = os.waitpid(pid, os.WNOHANG)
                if done:
                    status = code
                    break
        # 子进程退出时尽量保留最后的诊断，不让断开的消费者阻塞清理。
        deadline = time.monotonic() + 0.25
        while output and time.monotonic() < deadline:
            if select.select([], [1], [], 0.05)[1]:
                del output[:os.write(1, output)]
    except BrokenPipeError:
        pass
    finally:
        if stop_group(pid, signal.SIGTERM):
            deadline = time.monotonic() + 2
            while time.monotonic() < deadline and stop_group(pid, 0):
                if status is None:
                    done, code = os.waitpid(pid, os.WNOHANG)
                    if done:
                        status = code
                time.sleep(0.03)
            stop_group(pid, signal.SIGKILL)
        os.close(master)
        if status is None:
            _, status = os.waitpid(pid, 0)
    code = os.waitstatus_to_exitcode(status)
    return code if code >= 0 else 128 - code


if __name__ == "__main__":
    sys.exit(run(sys.argv[1:]))

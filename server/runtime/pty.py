"""Pump a single interactive shell. The parent owns authentication and lifetime."""
import errno
import fcntl
import json
import os
import pty
import select
import signal
import struct
import sys
import termios


def resize(fd, cols, rows):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


def pump(master):
    pending = b""
    while True:
        ready, _, _ = select.select([master, 0], [], [])
        if master in ready:
            try:
                output = os.read(master, 16384)
            except OSError as exc:
                if exc.errno != errno.EIO:
                    raise
                break
            if not output:
                break
            sys.stdout.buffer.write(output)
        if 0 in ready:
            part = os.read(0, 65536)
            if not part:
                break
            pending += part
            while b"\n" in pending:
                line, pending = pending.split(b"\n", 1)
                event = json.loads(line)
                if "cols" in event:
                    resize(master, event["cols"], event["rows"])
                else:
                    data = event["data"].encode("utf-8")
                    while data:
                        data = data[os.write(master, data):]


pid, fd = pty.fork()
if pid == 0:
    resize(0, int(sys.argv[1]), int(sys.argv[2]))
    os.execv(sys.argv[3], sys.argv[3:])

try:
    pump(fd)
finally:
    groups = {pid}
    try:
        groups.add(os.tcgetpgrp(fd))
    except OSError:
        pass
    os.close(fd)
    for group in groups:
        if group > 0:
            try:
                os.killpg(group, signal.SIGKILL)
            except (ProcessLookupError, PermissionError):
                pass
    os.waitpid(pid, 0)

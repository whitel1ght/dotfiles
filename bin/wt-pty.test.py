#!/usr/bin/env python3
"""Exercise a foreground controlling tty even when wt's stdin is redirected."""
import os
import pty
import select
import signal
import sys
import time

pid, master = pty.fork()
if pid == 0:
    fd = os.open(os.devnull, os.O_RDONLY)
    os.dup2(fd, 0)
    os.close(fd)
    os.execv(sys.argv[1], [sys.argv[1], 'add', 'app', 'tty-test'])

os.write(master, b'secret\n')
deadline = time.monotonic() + 8
output = bytearray()
status = None
while time.monotonic() < deadline:
    ready, _, _ = select.select([master], [], [], 0.1)
    if ready:
        try:
            output.extend(os.read(master, 4096))
        except OSError:
            pass
    done, status = os.waitpid(pid, os.WNOHANG)
    if done:
        break
else:
    os.killpg(pid, signal.SIGKILL)
    os.waitpid(pid, 0)
    status = None
os.close(master)
if status is None or not os.WIFEXITED(status) or os.WEXITSTATUS(status) != 0:
    sys.stderr.write('PTY fetch failed or hung: ' + output.decode(errors='replace') + '\n')
    sys.exit(1)

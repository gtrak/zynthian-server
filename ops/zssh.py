#!/usr/bin/env python3
"""Password-auth ssh transport for the ops scripts.

Fallback used only until ops/upsert-ssh-key.sh has installed our public key
(and for the very first bootstrap run).  Reads the remote script body from
local stdin and streams it to the remote command's stdin.

usage:  zssh.py <remote command...>
env:    ZHOST (default zynthian.local)  ZUSER (default root)  ZPORT (22)  ZPASS (required)
"""
import os
import sys
import threading
import time

import paramiko


def main() -> int:
    if len(sys.argv) < 2:
        sys.exit("usage: zssh.py <remote command...>")
    host = os.environ.get("ZHOST", "zynthian.local")
    user = os.environ.get("ZUSER", "root")
    port = int(os.environ.get("ZPORT", "22"))
    password = os.environ.get("ZPASS", "")
    if not password:
        sys.exit("ZPASS is required for password ssh (or install an ssh key with ops/upsert-ssh-key.sh)")
    cmd = " ".join(sys.argv[1:])

    cli = paramiko.SSHClient()
    cli.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    cli.connect(
        host,
        port=port,
        username=user,
        password=password,
        timeout=20,
        allow_agent=False,
        look_for_keys=False,
    )
    chan = cli.get_transport().open_session()
    chan.settimeout(None)
    chan.exec_command(cmd)

    def pump_stdin() -> None:
        try:
            data = sys.stdin.buffer.read()
            if data:
                chan.sendall(data)
        except Exception:
            pass
        finally:
            try:
                chan.shutdown_write()
            except Exception:
                pass

    threading.Thread(target=pump_stdin, daemon=True).start()

    out, err = sys.stdout.buffer, sys.stderr.buffer
    while True:
        if chan.recv_ready():
            out.write(chan.recv(65536))
            out.flush()
        elif chan.recv_stderr_ready():
            err.write(chan.recv_stderr(65536))
            err.flush()
        elif chan.exit_status_ready():
            # drain whatever is still buffered, then stop
            while chan.recv_ready():
                out.write(chan.recv(65536))
            while chan.recv_stderr_ready():
                err.write(chan.recv_stderr(65536))
            break
        else:
            time.sleep(0.01)

    rc = chan.recv_exit_status()
    cli.close()
    return rc


if __name__ == "__main__":
    sys.exit(main())

#!/usr/bin/env python3
"""Minimal RFB client: grab one framebuffer update and write a PNG.

Debug/verification helper for the ops scripts ("is the UI actually
drawing?") - independent of the web app, uses only stdlib + pydes + PIL.

usage: vncsnap.py out.png [host] [port] [password]  (password or VNC_PASS env; default host zynthian.local)
"""
import socket
import struct
import sys

import pyDes

OBS = bytes([23, 82, 107, 6, 35, 78, 88, 7])


def revbits(b: bytes) -> bytes:
    """Reverse the bits inside every byte.

    The RFB world (x11vnc, TigerVNC, libvncserver, noVNC) all use the old
    d3des DES whose key schedule reads key bits LSB-first.  Standard DES
    implementations (like pyDes here) do it MSB-first, so the key bytes have
    to be bit-reversed to agree - both for the challenge-response and for the
    obfuscated passwd file.
    """
    return bytes(int(f"{x:08b}"[::-1], 2) for x in b)


def vnc_auth(sock, password: str) -> None:
    chal = recv_exact(sock, 16)
    key = revbits((password.encode() + b"\0" * 8)[:8])
    sock.sendall(pyDes.des(key, pyDes.ECB, padmode=None).encrypt(chal))
    resp = sock.recv(4)
    if resp != b"\x00\x00\x00\x00":
        raise SystemExit(f"VNC auth failed: {resp!r}")


def recv_exact(sock, n: int) -> bytes:
    buf = b""
    while len(buf) < n:
        chunk = sock.recv(n - len(buf))
        if not chunk:
            raise EOFError("connection closed")
        buf += chunk
    return buf


def grab(host: str, port: int, password: str, out: str) -> None:
    s = socket.create_connection((host, port), timeout=15)
    ver = recv_exact(s, 12)
    s.sendall(b"RFB 003.008\n")
    n = recv_exact(s, 1)[0]
    types = recv_exact(s, n)
    if 2 not in types:
        raise SystemExit(f"server offers only security types {list(types)}")
    s.sendall(bytes([2]))
    vnc_auth(s, password)
    s.sendall(b"\x01")  # ClientInit, shared

    w, h, pf = struct.unpack(">HH", recv_exact(s, 4)) + (recv_exact(s, 16),)
    # ServerInit ends with the desktop name: 4-byte length + string.
    name_len = struct.unpack(">I", recv_exact(s, 4))[0]
    desktop = recv_exact(s, name_len).decode("utf-8", "replace")
    print(f"  desktop: {desktop!r}")
    bpp = pf[0]
    if bpp != 32:
        raise SystemExit(f"unexpected pixel format: {bpp} bpp")
    print(f"  framebuffer: {w}x{h} {bpp}bpp")

    # SetEncodings: Raw only (0)
    s.sendall(struct.pack(">BBH", 2, 0, 1) + struct.pack(">i", 0))
    # FramebufferUpdateRequest: incremental=0, full screen
    s.sendall(struct.pack(">BBHHHH", 3, 0, 0, 0, w, h))

    fb = bytearray(w * h * 4)
    while True:
        msg = recv_exact(s, 1)[0]
        if msg == 0:  # FramebufferUpdate
            recv_exact(s, 1)
            nrects = struct.unpack(">H", recv_exact(s, 2))[0]
            for _ in range(nrects):
                x, y, rw, rh, enc = struct.unpack(">HHHHi", recv_exact(s, 12))
                if enc != 0:
                    raise SystemExit(f"unexpected encoding {enc}")
                data = recv_exact(s, rw * rh * 4)
                for row in range(rh):
                    dst = ((y + row) * w + x) * 4
                    fb[dst : dst + rw * 4] = data[row * rw * 4 : (row + 1) * rw * 4]
            break
        elif msg == 1:  # SetColourMapEntries
            recv_exact(s, 1)
            recv_exact(s, 2)
            ncol = struct.unpack(">H", recv_exact(s, 2))[0]
            recv_exact(s, ncol * 6)
        elif msg == 2:  # Bell
            pass
        elif msg == 3:  # ServerCutText
            recv_exact(s, 3)
            ln = struct.unpack(">I", recv_exact(s, 4))[0]
            recv_exact(s, ln)
        else:
            raise SystemExit(f"unexpected server message {msg}")
    s.close()

    from PIL import Image

    img = Image.frombuffer("RGBA", (w, h), bytes(fb), "raw", "BGRA", 0, 1)
    img.convert("RGB").save(out)
    print(f"  wrote {out}")


if __name__ == "__main__":
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    out = sys.argv[1]
    import os
    host = sys.argv[2] if len(sys.argv) > 2 else "zynthian.local"
    port = int(sys.argv[3]) if len(sys.argv) > 3 else 5900
    pw = sys.argv[4] if len(sys.argv) > 4 else os.environ.get("VNC_PASS", "")
    if not pw:
        sys.exit("VNC password required: pass as 4th argument or set VNC_PASS")
    grab(host, port, pw, out)

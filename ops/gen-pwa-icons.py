#!/usr/bin/env python3
"""Generate the PWA icons (`public/icons/icon-192.png`, `icon-512.png`).

Pure standard library (zlib + struct) so the committed PNGs are reproducible
without extra dependencies:

    python3 ops/gen-pwa-icons.py

The art is a dark app-palette tile with a small piano-keyboard glyph kept
inside the maskable safe zone (the centre 80% circle), so the same files work
as `any` and `maskable` icons.
"""

import struct
import zlib
from pathlib import Path

BG = (0x10, 0x13, 0x1A, 0xFF)       # --bg
PANEL = (0x1A, 0x1F, 0x2B, 0xFF)    # --panel
LINE = (0x2E, 0x36, 0x48, 0xFF)     # --line
WHITE = (0xE8, 0xEC, 0xF4, 0xFF)    # --key-white
BLACK = (0x1B, 0x1F, 0x29, 0xFF)    # --key-black
ACCENT = (0x5F, 0xD0, 0xC7, 0xFF)   # --accent


def new_canvas(size):
    return [[BG for _ in range(size)] for _ in range(size)]


def fill_rect(canvas, x0, y0, x1, y1, color):
    size = len(canvas)
    for y in range(max(0, y0), min(size, y1)):
        row = canvas[y]
        for x in range(max(0, x0), min(size, x1)):
            row[x] = color


def draw(size):
    canvas = new_canvas(size)
    # Tile background: a slightly lighter panel square inside the safe zone.
    pad = round(size * 0.14)
    fill_rect(canvas, pad, pad, size - pad, size - pad, PANEL)
    # Corner accent bar along the top of the tile.
    bar = max(2, round(size * 0.025))
    fill_rect(canvas, pad, pad, size - pad, pad + bar, ACCENT)
    # Piano keyboard glyph in the middle of the tile.
    keys_x0 = round(size * 0.24)
    keys_x1 = size - keys_x0
    keys_y0 = round(size * 0.36)
    keys_y1 = size - round(size * 0.32)
    fill_rect(canvas, keys_x0, keys_y0, keys_x1, keys_y1, LINE)
    inset = max(1, round(size * 0.012))
    white_keys = 7
    key_w = (keys_x1 - keys_x0 - inset * 2) // white_keys
    for i in range(white_keys):
        kx0 = keys_x0 + inset + i * key_w
        kx1 = kx0 + key_w - inset
        fill_rect(canvas, kx0, keys_y0 + inset, kx1, keys_y1 - inset, WHITE)
    # Black keys after C, D, F, G and A (2 and 3 groups).
    black_w = max(2, key_w // 2 + inset)
    black_h = keys_y0 + round((keys_y1 - keys_y0) * 0.58)
    for i in (0, 1, 3, 4, 5):
        bx0 = keys_x0 + inset + (i + 1) * key_w - black_w // 2
        fill_rect(canvas, bx0, keys_y0 + inset, bx0 + black_w, black_h, BLACK)
    return canvas


def write_png(path, canvas):
    size = len(canvas)
    raw = bytearray()
    for row in canvas:
        raw.append(0)  # filter: None
        for r, g, b, a in row:
            raw += bytes((r, g, b, a))

    def chunk(tag, data):
        payload = tag + data
        return struct.pack(">I", len(data)) + payload + struct.pack(">I", zlib.crc32(payload) & 0xFFFFFFFF)

    ihdr = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)
    png = b"\x89PNG\r\n\x1a\n"
    png += chunk(b"IHDR", ihdr)
    png += chunk(b"IDAT", zlib.compress(bytes(raw), 9))
    png += chunk(b"IEND", b"")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(png)


def main():
    root = Path(__file__).resolve().parent.parent
    for size in (192, 512):
        out = root / "public" / "icons" / f"icon-{size}.png"
        write_png(out, draw(size))
        print(f"wrote {out.relative_to(root)} ({len(out.read_bytes())} bytes)")


if __name__ == "__main__":
    main()

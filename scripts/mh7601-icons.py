#!/usr/bin/env python3
"""MH7601 panel PWA icons (stage 9.3) without external libraries: green background over the whole square (maskable),
a white mesh symbol (three nodes connected by lines) in the safe zone (circle of 40% from the center).
Usage: python3 scripts/mh7601-icons.py luci-app/root/www/luci-static/resources/mh7601
"""
import math
import struct
import sys
import zlib

BG = (46, 125, 50)       # #2e7d32
FG = (255, 255, 255)
NODES = [(0.50, 0.31), (0.31, 0.65), (0.69, 0.65)]
NODE_R = 0.085
LINE_W = 0.042


def seg_dist(px, py, ax, ay, bx, by):
    dx, dy = bx - ax, by - ay
    t = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)))
    return math.hypot(px - ax - t * dx, py - ay - t * dy)


def render(n):
    rows = []
    nodes = [(x * n, y * n) for x, y in NODES]
    r, hw = NODE_R * n, LINE_W * n / 2
    segs = [(nodes[i], nodes[(i + 1) % 3]) for i in range(3)]
    for y in range(n):
        row = bytearray([0])
        py = y + 0.5
        for x in range(n):
            px = x + 0.5
            d = min(math.hypot(px - cx, py - cy) - r for cx, cy in nodes)
            d = min(d, min(seg_dist(px, py, a[0], a[1], b[0], b[1]) - hw for a, b in segs))
            a = max(0.0, min(1.0, 0.5 - d))   # pixel coverage (anti-aliasing)
            row += bytes(round(BG[i] + (FG[i] - BG[i]) * a) for i in range(3))
        rows.append(bytes(row))
    return b''.join(rows)


def png(n, raw):
    def chunk(t, d):
        return struct.pack('>I', len(d)) + t + d + struct.pack('>I', zlib.crc32(t + d) & 0xffffffff)
    return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', n, n, 8, 2, 0, 0, 0))
            + chunk(b'IDAT', zlib.compress(raw, 9)) + chunk(b'IEND', b''))


if __name__ == '__main__':
    out = sys.argv[1] if len(sys.argv) > 1 else '.'
    for n in (192, 512):
        with open('%s/icon-%d.png' % (out, n), 'wb') as f:
            f.write(png(n, render(n)))

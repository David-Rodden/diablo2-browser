#!/usr/bin/env python3
"""Minimal raw D2GS client for driving `d2gsprobe.exe serve` (reverse-engineering oracle).

usage: gsclient.py <charName> <classId> <gameId> <token> <holdSeconds> <out.s2c.bin> [leave|drop] [extras]

Connects to 127.0.0.1:4000, sends C2S 0x68 (token, gameId, class, version 0x0D, name), waits for the
server reply, sends C2S 0x6B, holds the connection, then either sends C2S 0x69 (`leave`) or just
closes the socket (`drop`). The raw compressed S2C stream is written to <out.s2c.bin> as records of
(f64 seconds, u32 length, bytes); decode it with decode-s2c.ts.

extras (comma separated): noping (do not send C2S 0x6D), swap (C2S 0x60), gold (C2S 0x50 drop
1 gold from unit 1), stat (C2S 0x3A add one strength point). gold/stat/swap make the character
save differ from the loaded one.
"""
import socket
import struct
import sys
import time

name, cls, game_id, token, hold, out = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4], 0), float(sys.argv[5]), sys.argv[6]
mode = sys.argv[7] if len(sys.argv) > 7 else 'leave'
extra = sys.argv[8].split(',') if len(sys.argv) > 8 else []
t0 = time.time()
log = open(out + '.log', 'w')
raw = open(out, 'wb')


def note(msg):
    line = '[%7.3f] %s' % (time.time() - t0, msg)
    print(line)
    log.write(line + '\n')
    log.flush()


def recv_some(sock, wait):
    sock.settimeout(wait)
    total = 0
    try:
        while True:
            d = sock.recv(65536)
            if not d:
                note('S2C <EOF>')
                return -1
            raw.write(struct.pack('<dI', time.time() - t0, len(d)) + d)
            raw.flush()
            total += len(d)
            note('S2C %d bytes: %s' % (len(d), d[:24].hex()))
            sock.settimeout(0.15)
    except socket.timeout:
        return total


s = socket.create_connection(('127.0.0.1', 4000), timeout=5)
note('connected')
recv_some(s, 1.0)
pkt68 = bytes([0x68]) + struct.pack('<IHBIII', token, game_id, cls, 0x0D, 0xED5DCC50, 0x91A519B6) + bytes([0]) + name.encode().ljust(16, b'\0')
assert len(pkt68) == 37
s.sendall(pkt68)
note('C2S 0x68 sent: ' + pkt68.hex())
if recv_some(s, 3.0) >= 0:
    s.sendall(bytes([0x6B]))
    note('C2S 0x6B sent')
    end = time.time() + hold
    tick = 1000
    alive = True
    while alive and time.time() < end:
        if recv_some(s, 1.0) < 0:
            alive = False
            break
        tick += 1000
        if 'noping' not in extra:
            s.sendall(bytes([0x6D]) + struct.pack('<II', tick, 0))
        if tick == 4000:
            if 'swap' in extra:
                s.sendall(bytes([0x60]))
                note('C2S 0x60 (weapon swap) sent')
            if 'gold' in extra:
                s.sendall(bytes([0x50]) + struct.pack('<II', 1, 1))
                note('C2S 0x50 (drop 1 gold, unit 1) sent')
            if 'stat' in extra:
                s.sendall(bytes([0x3A, 0x00, 0x00]))
                note('C2S 0x3A (add 1 str) sent')
    if alive and mode == 'leave':
        s.sendall(bytes([0x69]))
        note('C2S 0x69 sent')
        recv_some(s, 2.0)
note('closing (%s)' % mode)
s.close()

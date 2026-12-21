#!/usr/bin/python3
"""Synthetic UDP game server listener for Feature 092 container tests (T9217).

Binds real UDP sockets on all requested ports (without SO_REUSEPORT so two listeners on the
same port cannot overlap), atomically writes its PID to <ready_file>, and holds the sockets
open until SIGTERM or SIGINT.
"""
import os
import select
import signal
import socket
import sys

running = True


def _stop(_signum, _frame):
    global running
    running = False


def main():
    if len(sys.argv) < 3:
        sys.stderr.write("usage: udp-game.py <ready_file> <port> [<port>...]\n")
        return 2

    ready_file = sys.argv[1]
    ports = [int(p) for p in sys.argv[2:]]

    signal.signal(signal.SIGTERM, _stop)
    signal.signal(signal.SIGINT, _stop)

    sockets = []
    try:
        for port in ports:
            sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            sock.bind(("0.0.0.0", port))
            sockets.append(sock)

        tmp = f"{ready_file}.tmp.{os.getpid()}"
        with open(tmp, "w", encoding="utf-8") as fh:
            fh.write(f"{os.getpid()}\n")
        os.replace(tmp, ready_file)

        while running:
            try:
                readable, _, _ = select.select(sockets, [], [], 0.2)
                for sock in readable:
                    try:
                        sock.recvfrom(1024)
                    except OSError:
                        pass
            except InterruptedError:
                pass
    finally:
        for sock in sockets:
            try:
                sock.close()
            except OSError:
                pass
    return 0


if __name__ == "__main__":
    sys.exit(main())

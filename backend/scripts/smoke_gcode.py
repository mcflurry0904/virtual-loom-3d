"""End-to-end smoke script: sends tap + curved swipe G-code to :8761 and checks :8770."""

from __future__ import annotations

import socket
import urllib.request


def _read_line(sock: socket.socket) -> str:
    buf = bytearray()
    while True:
        chunk = sock.recv(1)
        if not chunk:
            break
        buf.extend(chunk)
        if chunk == b"\n":
            break
    return buf.decode("ascii", errors="replace")


def main() -> None:
    with socket.create_connection(("127.0.0.1", 8761), timeout=5.0) as sock:
        banner = _read_line(sock)
        assert "Grbl 1.1h" in banner, f"Unexpected banner: {banner!r}"

        commands = [
            "G21",
            "G90",
            "G0 X56.0 Y100.0",
            "M3 S1000",
            "G4 P0.025",
            "G4 P0.02",
            "M5",
            "G4 P0.025",
            "G0 X56.0 Y80.0",
            "M3 S1000",
            "G4 P0.025",
            "G1 X62.0 Y100.0 F9000",
            "G1 X60.0 Y125.0 F9000",
            "G1 X56.0 Y145.0 F9000",
            "M5",
            "G4 P0.025",
        ]
        for cmd in commands:
            sock.sendall((cmd + "\n").encode("ascii"))
            resp = _read_line(sock)
            assert resp == "ok\r\n", f"Command {cmd!r} failed: {resp!r}"

        sock.sendall(b"?")
        status = _read_line(sock)
        assert "MPos:" in status, f"Unexpected status: {status!r}"

    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    for cam_id in ("sentry", "hand"):
        url = f"http://127.0.0.1:8770/api/cameras/{cam_id}/snapshot.jpg"
        with opener.open(url, timeout=3.0) as resp:
            assert resp.status == 200
            assert "X-Loom-Gantry-Pos" in resp.headers
            assert "X-Loom-Frame-Id" in resp.headers
            data = resp.read()
            assert len(data) > 100

    print("SMOKE_OK")


if __name__ == "__main__":
    main()

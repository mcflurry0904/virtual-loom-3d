"""Discover a local emulator's per-process gRPC token on each connection."""

from __future__ import annotations

import os
from pathlib import Path
from urllib.parse import urlsplit


def discover_token(target: str, adb_serial: str | None = None) -> str | None:
    url = urlsplit(target)
    # Never send a local credential to an arbitrary configured host.
    if url.hostname not in {"127.0.0.1", "localhost", "::1"}:
        return None

    home = Path.home()
    roots = {home, home / ".android", home / "AppData/Local/Temp"}
    if local := os.getenv("LOCALAPPDATA"):
        roots.add(Path(local) / "Temp")
    for var in ("TEMP", "TMP", "ANDROID_EMULATOR_HOME", "ANDROID_USER_HOME", "XDG_RUNTIME_DIR"):
        if value := os.getenv(var):
            roots.add(Path(value))

    newest = -1
    token = None
    for root in roots:
        for ini in (root / "avd/running").glob("pid_*.ini"):
            try:
                modified = ini.stat().st_mtime_ns
                fields = {}
                for line in ini.read_text(encoding="utf-8-sig").splitlines():
                    key, sep, value = line.partition("=")
                    if sep:
                        fields[key.strip()] = value.strip()
            except (OSError, UnicodeError):
                continue  # A process can exit between glob and read.
            if fields.get("grpc.port") != str(url.port) or modified <= newest:
                continue
            console = fields.get("port.serial")
            if adb_serial and console and adb_serial != f"emulator-{console}":
                continue
            newest = modified
            token = fields.get("grpc.token") or None
    return token

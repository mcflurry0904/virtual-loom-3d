"""Windows HIL smoke test. Run with backend/.venv Python after building frontend/dist."""

from __future__ import annotations

import asyncio
import csv
import io
import json
import os
import socket
import subprocess
import threading
import time
from contextlib import contextmanager, suppress
from pathlib import Path

import httpx
import uvicorn
from PIL import Image, ImageChops
from websockets.sync.client import connect

from virtual_loom.app import create_app
from virtual_loom.config import load_virtual_rack_config
from virtual_loom.stage_bus import unpack_binary_frame

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / "artifacts/android_bridge_preview"
SDK = Path(os.getenv("ANDROID_HOME", r"C:\Android\Sdk"))
AVD = "magic_cloth_api35"
APK = Path(r"C:\repo\magic-cloth\workspace\builds\magic-cloth-x86_64.apk")
ADB = SDK / "platform-tools/adb.exe"
SERIAL = "emulator-5554"
BASE = "http://127.0.0.1:8770"
SLOT = "/api/slots/phone_01"


def adb(*args, timeout=30):
    return subprocess.check_output(
        [ADB, "-s", SERIAL, *args], timeout=timeout, stderr=subprocess.STDOUT
    )


def processes():
    rows = subprocess.check_output(["tasklist", "/fo", "csv", "/nh"])
    return {
        int(row[1]): row[0]
        for row in csv.reader(rows.decode(errors="replace").splitlines())
        if len(row) > 1 and row[0].lower().startswith(("qemu-system", "emulator.exe", "adb.exe"))
    }


@contextmanager
def emulator():
    before = processes()
    if any(name.lower() != "adb.exe" for name in before.values()):
        raise RuntimeError("An emulator is already running")
    for port in (5554, 5555, 8554, 8761, 8770):
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", port))
    if not APK.is_file():
        raise FileNotFoundError(APK)
    proc = None
    try:
        subprocess.run([ADB, "start-server"], check=True, timeout=20)
        with (OUT / "emulator.log").open("wb") as log:
            proc = subprocess.Popen(
                [
                    SDK / "emulator/emulator.exe",
                    "-avd",
                    AVD,
                    "-port",
                    "5554",
                    "-grpc",
                    "8554",
                    "-grpc-use-token",
                    "-no-window",
                    "-no-audio",
                    "-no-boot-anim",
                    "-no-snapshot",
                    "-read-only",
                    "-gpu",
                    "swiftshader",
                ],
                stdout=log,
                stderr=subprocess.STDOUT,
                creationflags=subprocess.CREATE_NO_WINDOW,
                env={**os.environ, "ANDROID_EMULATOR_WAIT_TIME_BEFORE_KILL": "8"},
            )
        deadline = time.monotonic() + 180
        while time.monotonic() < deadline:
            if proc.poll() is not None:
                raise RuntimeError(f"AVD exited with {proc.returncode}, see emulator.log")
            with suppress(subprocess.SubprocessError):
                if adb("shell", "getprop", "sys.boot_completed", timeout=4).strip() == b"1":
                    break
            time.sleep(1)
        else:
            raise TimeoutError("AVD failed to boot")
        install = adb("install", "-r", APK, timeout=100).decode()
        print(install, flush=True)
        assert "Success" in install
        launched = adb(
            "shell",
            "am start -W -a android.intent.action.VIEW -d "
            "'magiccloth://open/playground?seed=42&route=hub&chrome=0' "
            "com.magiccloth.host",
            timeout=60,
        ).decode()
        print(launched, flush=True)
        assert "Status: ok" in launched
        time.sleep(5)
        yield
    finally:
        if proc is not None and proc.poll() is None:
            with suppress(subprocess.SubprocessError):
                adb("emu", "kill", timeout=6)
            try:
                proc.wait(timeout=15)
            except subprocess.TimeoutExpired:
                subprocess.run(
                    ["taskkill", "/PID", str(proc.pid), "/T", "/F"], timeout=10, check=False
                )
                proc.wait(timeout=10)
        if not before:
            subprocess.run([ADB, "kill-server"], timeout=10, check=True)
        # Windows spawns a short-lived emulator.exe -kill <pid> -sleep <n> helper.
        for _ in range(30):
            time.sleep(1)
            remaining = processes()
            if not (remaining.keys() - before.keys()):
                break
        print("Processes after shutdown", remaining, flush=True)
        assert not (remaining.keys() - before.keys()), remaining


@contextmanager
def rack():
    config, machine = load_virtual_rack_config(ROOT / "config/virtual_rack.yaml")
    server = uvicorn.Server(
        uvicorn.Config(
            create_app(config, machine), host="127.0.0.1", port=8770, log_level="warning"
        )
    )

    def serve():
        # Chrome can reset a socket mid-frame. On Windows Python 3.12 the
        # proactor may then skip Server._detach and hang in wait_closed.
        with asyncio.Runner(loop_factory=asyncio.SelectorEventLoop) as runner:
            runner.run(server.serve())

    worker = threading.Thread(target=serve, daemon=True)
    worker.start()
    try:
        with httpx.Client(base_url=BASE, trust_env=False, timeout=10) as api:
            for _ in range(100):
                if server.started:
                    break
                time.sleep(0.1)
            slot = (
                api.patch(
                    SLOT,
                    json={
                        "adapter_type": "android_emulator",
                        "adapter_target": "grpc://127.0.0.1:8554",
                        "adb_serial": SERIAL,
                    },
                )
                .raise_for_status()
                .json()
            )
            for _ in range(60):
                slot = api.get("/api/slots").raise_for_status().json()[0]
                if slot["adapter_connected"]:
                    break
                time.sleep(0.25)
            assert slot["adapter_connected"], slot
            print("Connected", slot["screen_resolution"], slot["slot_index"], flush=True)
            yield api, slot
    finally:
        server.should_exit = True
        worker.join(timeout=15)
        assert not worker.is_alive()


def screen(name):
    png = adb("exec-out", "screencap", "-p")
    (OUT / f"{name}.png").write_bytes(png)
    return Image.open(io.BytesIO(png)).convert("RGB")


def stage_frame(slot, name):
    with connect("ws://127.0.0.1:8770/ws/stage", proxy=None) as ws:
        assert json.loads(ws.recv(timeout=5))["type"] == "world_init"
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            data = ws.recv(timeout=5)
            if isinstance(data, bytes):
                frame = unpack_binary_frame(data)
                if frame.frame_kind == 2 and frame.channel_id == slot["slot_index"]:
                    (OUT / f"{name}.jpg").write_bytes(frame.payload)
                    print(name, frame.frame_id, Image.open(io.BytesIO(frame.payload)).size)
                    return Image.open(io.BytesIO(frame.payload)).convert("RGB")
        raise TimeoutError("No Android JPEG on stage bus")


@contextmanager
def browser():
    # Isolate this temporary headless Chrome from other browser sessions.
    cli = [
        "npx.cmd",
        "--yes",
        "--package",
        "@playwright/cli",
        "playwright-cli",
        f"-s=loom-{os.getpid()}",
    ]
    settings = {
        "browser": {
            "browserName": "chromium",
            "launchOptions": {
                "channel": "chrome",
                "headless": True,
                "args": ["--enable-unsafe-swiftshader", "--disable-background-timer-throttling"],
            },
        }
    }
    (OUT / "browser.json").write_text(json.dumps(settings))
    try:
        subprocess.run(
            [*cli, "open", BASE, "--config=browser.json", "--idle-timeout=180000"],
            cwd=OUT,
            timeout=75,
            check=True,
        )
        yield cli
    finally:
        try:
            # Unload the renderer and its camera stream before terminating Chrome.
            subprocess.run([*cli, "goto", "about:blank"], cwd=OUT, check=True, timeout=20)
        finally:
            subprocess.run([*cli, "close"], cwd=OUT, check=True, timeout=30)


def snapshot(api, cam, name):
    after = time.time_ns() // 1_000_000
    deadline = time.monotonic() + 55
    previous = 0
    while time.monotonic() < deadline:
        response = api.get(f"/api/cameras/{cam}/snapshot.jpg").raise_for_status()
        headers = response.headers
        seq = int(headers["X-Loom-Frame-Id"])
        if (
            not headers.get("X-Loom-Frame-Placeholder")
            and int(headers["X-Loom-Timestamp-Ms"]) > after
        ):
            if previous and seq > previous:
                (OUT / f"{name}.jpg").write_bytes(response.content)
                print(name, seq, headers["X-Loom-Gantry-Pos"], flush=True)
                return {
                    "frame_id": seq,
                    "gantry": headers["X-Loom-Gantry-Pos"],
                    "timestamp_ms": int(headers["X-Loom-Timestamp-Ms"]),
                }
            previous = seq
        time.sleep(0.25)
    raise TimeoutError(f"No fresh {cam} camera frame")


def difference(before, after):
    # Ignore the status and navigation bars. Count pixels with significant change.
    width, height = before.size
    diff = ImageChops.difference(before, after).convert("L")
    hist = diff.crop((0, height // 20, width, 19 * height // 20)).histogram()
    return round(sum(hist[24:]) / sum(hist), 5)


def gcode(sock, slot, commands):
    tl, tr, _, bl = slot["calibration_points"]["physical_mm"]
    for command in commands:
        if isinstance(command, tuple):
            u, v, feed = command
            x, y = [tl[i] + (tr[i] - tl[i]) * u + (bl[i] - tl[i]) * v for i in (0, 1)]
            command = f"G1 X{x:.3f} Y{y:.3f} F{feed}" if feed else f"G0 X{x:.3f} Y{y:.3f}"
        sock.write((command + "\n").encode("ascii"))
        reply = sock.readline()
        assert reply == b"ok\r\n", (command, reply)


def measure_swipe(ws, channel, start):
    end = time.time_ns() // 1_000_000
    timestamps = []
    points = set()
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        packet = ws.recv(timeout=5)
        if isinstance(packet, bytes):
            frame = unpack_binary_frame(packet)
            if frame.frame_kind == 2 and frame.channel_id == channel and frame.ts_ms >= start:
                timestamps.append(frame.ts_ms)
            continue
        tick = json.loads(packet)
        if tick["type"] != "state_tick":
            continue
        if tick["ts_ms"] > end:
            break
        if tick["active_slot"] == "phone_01" and tick["touch_uv"]:
            points.add(tuple(tick["touch_uv"]))
    assert len(points) >= 20 and len(timestamps) >= 5, (points, timestamps)
    fps = (len(timestamps) - 1) * 1000 / (timestamps[-1] - timestamps[0])
    return {
        "touch_positions": len(points),
        "frame_timestamps_ms": timestamps,
        "screen_fps": round(fps, 2),
    }


def verify(api, slot):
    for camera, size, fov in [("sentry", [2560, 2560], 53), ("hand", [1200, 1440], 76)]:
        api.patch(
            f"/api/cameras/{camera}/config", json={"resolution": size, "fov_deg": fov, "fps": 2}
        ).raise_for_status()
    with (
        browser() as cli,
        socket.create_connection(("127.0.0.1", 8761), timeout=10) as sock,
        sock.makefile("rwb", buffering=0) as port,
    ):
        assert b"Grbl 1.1h" in port.readline()
        before = screen("before")
        preview = stage_frame(slot, "screen_before")
        report = {
            "native": before.size,
            "preview": preview.size,
            "slot": slot["screen_resolution"],
            "channel": slot["slot_index"],
        }
        assert preview.size == (540, 1200)
        assert difference(before.resize(preview.size), preview) < 0.10
        gcode(port, slot, ["G21", "G90", "G0 X400 Y0"])
        report["sentry"] = snapshot(api, "sentry", "sentry")
        subprocess.run(
            [*cli, "screenshot", "--filename=stage.png"], cwd=OUT, check=True, timeout=30
        )
        gcode(port, slot, [(0.5, 0.37, 0)])
        report["hand"] = snapshot(api, "hand", "hand")
        # Hub tile 01 (Ribbon). All input travels through the actual GRBL socket.
        gcode(port, slot, [(0.26, 0.43, 0), "M3 S1000", "G4 P0.12", "M5", "G4 P0.06"])
        time.sleep(2)
        tapped = screen("after_tap")
        report["tap_changed"] = difference(before, tapped)
        print("Tap change", report["tap_changed"], flush=True)
        tap_preview = stage_frame(slot, "screen_tap")
        assert difference(preview, tap_preview) > 0.10
        # A sampled, non-collinear swipe at varying feedrates.
        with connect("ws://127.0.0.1:8770/ws/stage", proxy=None, max_queue=512) as ws:
            assert json.loads(ws.recv(timeout=5))["type"] == "world_init"
            gcode(port, slot, [(0.22, 0.68, 0)])
            start = time.time_ns() // 1_000_000
            gcode(
                port,
                slot,
                [
                    "M3 S1000",
                    "G4 P0.06",
                    (0.18, 0.656, 2400),
                    (0.16, 0.624, 3000),
                    (0.17, 0.594, 3600),
                    (0.21, 0.563, 4200),
                    (0.28, 0.535, 4800),
                    (0.36, 0.513, 5400),
                    (0.45, 0.497, 6000),
                    (0.55, 0.483, 6600),
                    (0.65, 0.466, 6600),
                    (0.73, 0.445, 6000),
                    (0.79, 0.419, 5400),
                    (0.83, 0.386, 4800),
                    (0.84, 0.354, 4200),
                    (0.82, 0.325, 3600),
                    (0.77, 0.302, 3000),
                    (0.69, 0.286, 2400),
                    "M5",
                    "G4 P0.07",
                ],
            )
            report.update(measure_swipe(ws, slot["slot_index"], start))
        swiped = screen("after_swipe")
        report["swipe_changed"] = difference(tapped, swiped)
        print("Swipe change", report["swipe_changed"], flush=True)
        time.sleep(0.5)
        swipe_preview = stage_frame(slot, "screen_swipe")
        assert difference(tap_preview, swipe_preview) > 0.01
        gcode(port, slot, [(0.5, 0.45, 0)])
        report["hand_after"] = snapshot(api, "hand", "hand_after")
        gcode(port, slot, ["G0 X400 Y0"])
        report["sentry_after"] = snapshot(api, "sentry", "sentry_after")
        api.patch(
            SLOT,
            json={"adapter_type": "web_mock", "mock_mode": "feed_scroll"},
        ).raise_for_status()
        slots = api.get("/api/slots").raise_for_status().json()
        assert slots[0]["mock_mode"] == "feed_scroll"
        assert len(slots) == 8 and all(s["adapter_type"] == "web_mock" for s in slots)
        report["restored_web_mock"] = len(slots)
        print(report, flush=True)
        (OUT / "report.json").write_text(json.dumps(report, indent=2))
        assert report["tap_changed"] > 0.1 and report["swipe_changed"] > 0.01


if __name__ == "__main__":
    OUT.mkdir(exist_ok=True, parents=True)
    with emulator(), rack() as (api, slot):
        verify(api, slot)

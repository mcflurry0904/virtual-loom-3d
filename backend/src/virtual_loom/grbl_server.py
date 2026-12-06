"""Virtual GRBL 1.1h TCP server and 60Hz linear interpolation engine."""

from __future__ import annotations

import asyncio
import contextlib
import math
import re
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass

from virtual_loom.schemas import GCodeLogEntry
from virtual_loom.touch_router import TouchRouter
from virtual_loom.world import WorldState

WELCOME_BANNER = "Grbl 1.1h ['$' for help]\r\n"

_COMMENT_PAREN_RE = re.compile(r"\([^)]*\)")
_TOKEN_RE = re.compile(r"([A-Za-z])([+-]?\d+(?:\.\d+)?)")

TickCallback = Callable[[], Awaitable[None]]
LogCallback = Callable[[GCodeLogEntry], Awaitable[None]]


class _MotionAbortedError(Exception):
    """Internal signal used to abort an in-flight move/dwell without cancelling the worker."""


@dataclass
class _MoveSegment:
    start_x: float
    start_y: float
    end_x: float
    end_y: float
    duration_sec: float
    elapsed_sec: float
    feedrate: float
    done_future: asyncio.Future[None]


@dataclass
class _DwellTask:
    duration_sec: float
    elapsed_sec: float
    done_future: asyncio.Future[None]


class GrblMotionEngine:
    """60Hz linear interpolation and GRBL command executor."""

    def __init__(
        self,
        world: WorldState,
        touch_router: TouchRouter,
        on_tick: TickCallback | None = None,
        on_log: LogCallback | None = None,
    ) -> None:
        self.world = world
        self.touch_router = touch_router
        self.on_tick = on_tick
        self.on_log = on_log

        self._active_move: _MoveSegment | None = None
        self._active_dwell: _DwellTask | None = None
        self._current_feedrate: float = (
            world.machine_config.machine.feedrate_mm_per_min.swipe_max
        )
        self._line_counter: int = 0
        self._alarm_active: bool = False

    def status_report(self) -> str:
        g = self.world.gantry
        z_val = -5.0 if g.z_down else 0.0
        return (
            f"<{g.status}|MPos:{g.x_mm:.3f},{g.y_mm:.3f},{z_val:.3f}"
            f"|FS:{g.feedrate:.0f},0>\r\n"
        )

    async def feed_hold(self) -> None:
        """Immediate feed hold (!): freeze interpolation and lift Z."""
        self.world.gantry.status = "Hold"
        if self.world.gantry.z_down:
            self.world.gantry.z_down = False
            await self.touch_router.update(
                self.world.gantry.x_mm, self.world.gantry.y_mm, False
            )

    def cycle_start(self) -> None:
        """Resume from Hold (~)."""
        if self.world.gantry.status == "Hold":
            if self._active_move is not None or self._active_dwell is not None:
                self.world.gantry.status = "Run"
            else:
                self.world.gantry.status = "Idle"

    async def soft_reset(self) -> None:
        """Immediate soft reset (\\x18): abort motion, lift Z, clear alarm."""
        if self._active_move is not None and not self._active_move.done_future.done():
            self._active_move.done_future.set_exception(_MotionAbortedError())
        if self._active_dwell is not None and not self._active_dwell.done_future.done():
            self._active_dwell.done_future.set_exception(_MotionAbortedError())
        self._active_move = None
        self._active_dwell = None
        self._alarm_active = False
        self._line_counter = 0
        self.world.gantry.z_down = False
        self.world.gantry.feedrate = 0.0
        self.world.gantry.status = "Idle"
        await self.touch_router.update(
            self.world.gantry.x_mm, self.world.gantry.y_mm, False
        )

    def reset_line_counter(self) -> None:
        """Reset the fault-injection G-code line counter."""
        self._line_counter = 0

    async def step(self, dt_sec: float) -> None:
        """Advance interpolation by one simulation tick."""
        time_scale = self.world.rack_config.simulation.time_scale
        scaled_dt = dt_sec * time_scale

        if self.world.gantry.status not in ("Hold", "Alarm"):
            if self._active_move is not None:
                seg = self._active_move
                seg.elapsed_sec += scaled_dt
                if seg.duration_sec <= 0.0 or seg.elapsed_sec >= seg.duration_sec:
                    self.world.gantry.x_mm = seg.end_x
                    self.world.gantry.y_mm = seg.end_y
                    self.world.gantry.feedrate = 0.0
                    self.world.gantry.status = "Idle"
                    self._active_move = None
                    if not seg.done_future.done():
                        seg.done_future.set_result(None)
                else:
                    t = seg.elapsed_sec / seg.duration_sec
                    self.world.gantry.x_mm = seg.start_x + (seg.end_x - seg.start_x) * t
                    self.world.gantry.y_mm = seg.start_y + (seg.end_y - seg.start_y) * t
                    self.world.gantry.feedrate = seg.feedrate
                    self.world.gantry.status = "Run"
            elif self._active_dwell is not None:
                dwell = self._active_dwell
                dwell.elapsed_sec += scaled_dt
                if dwell.elapsed_sec >= dwell.duration_sec:
                    self._active_dwell = None
                    self.world.gantry.status = "Idle"
                    if not dwell.done_future.done():
                        dwell.done_future.set_result(None)

        await self.touch_router.update(
            self.world.gantry.x_mm,
            self.world.gantry.y_mm,
            self.world.gantry.z_down,
        )
        if self.on_tick is not None:
            await self.on_tick()

    async def execute_line(self, raw_line: str) -> str | None:
        """Execute one GRBL line. Returns response string or None if timeout-injected."""
        t0 = time.perf_counter()
        cleaned = _COMMENT_PAREN_RE.sub("", raw_line)
        cleaned = cleaned.split(";", 1)[0].strip()

        if not cleaned:
            return "ok\r\n"

        if self.world.faults.grbl_timeout_next:
            self.world.faults.grbl_timeout_next = False
            await self._record_log(cleaned, "<TIMEOUT>", t0)
            return None

        upper = cleaned.upper()
        if self._alarm_active and upper != "$X":
            resp = "error:9\r\n"
            await self._record_log(cleaned, resp.strip(), t0)
            return resp

        if (
            upper != "$X"
            and self.world.faults.grbl_alarm_after_lines is not None
        ):
            self._line_counter += 1
            if self._line_counter >= self.world.faults.grbl_alarm_after_lines:
                self._alarm_active = True
                self.world.gantry.status = "Alarm"
                self.world.gantry.z_down = False
                await self.touch_router.update(
                    self.world.gantry.x_mm, self.world.gantry.y_mm, False
                )
                resp = "ALARM:1\r\n"
                await self._record_log(cleaned, resp.strip(), t0)
                return resp

        try:
            resp = await self._dispatch_command(upper)
        except _MotionAbortedError:
            await self._record_log(cleaned, "<ABORTED>", t0)
            return None
        await self._record_log(cleaned, resp.strip(), t0)
        return resp

    async def _dispatch_command(self, cmd: str) -> str:
        if cmd == "$X":
            self._alarm_active = False
            self._line_counter = 0
            self.world.faults.grbl_alarm_after_lines = None
            self.world.gantry.status = "Idle"
            return "ok\r\n"

        if cmd == "$H":
            self.world.gantry.z_down = False
            await self.touch_router.update(
                self.world.gantry.x_mm, self.world.gantry.y_mm, False
            )
            hx, hy = self.world.machine_config.machine.home_position_mm
            rapid = self.world.machine_config.machine.feedrate_mm_per_min.rapid_travel
            await self._run_move(hx, hy, rapid)
            return "ok\r\n"

        if cmd in ("G21", "G90"):
            return "ok\r\n"

        if cmd in ("M5", "M9"):
            self.world.gantry.z_down = False
            await self.touch_router.update(
                self.world.gantry.x_mm, self.world.gantry.y_mm, False
            )
            return "ok\r\n"

        if cmd == "M8":
            self.world.gantry.z_down = True
            await self.touch_router.update(
                self.world.gantry.x_mm, self.world.gantry.y_mm, True
            )
            return "ok\r\n"

        tokens = {letter: float(val) for letter, val in _TOKEN_RE.findall(cmd)}
        if "M" in tokens:
            m_code = int(tokens["M"])
            if m_code == 3:
                s_val = tokens.get("S", 1000.0)
                self.world.gantry.z_down = s_val > 0.0
                await self.touch_router.update(
                    self.world.gantry.x_mm,
                    self.world.gantry.y_mm,
                    self.world.gantry.z_down,
                )
                return "ok\r\n"
            if m_code in (5, 9):
                self.world.gantry.z_down = False
                await self.touch_router.update(
                    self.world.gantry.x_mm, self.world.gantry.y_mm, False
                )
                return "ok\r\n"
            if m_code == 8:
                self.world.gantry.z_down = True
                await self.touch_router.update(
                    self.world.gantry.x_mm, self.world.gantry.y_mm, True
                )
                return "ok\r\n"

        if "G" in tokens:
            g_code = int(tokens["G"])
            if g_code in (21, 90):
                return "ok\r\n"
            if g_code == 0:
                tx = tokens.get("X", self.world.gantry.x_mm)
                ty = tokens.get("Y", self.world.gantry.y_mm)
                rapid = self.world.machine_config.machine.feedrate_mm_per_min.rapid_travel
                await self._run_move(tx, ty, rapid)
                return "ok\r\n"
            if g_code == 1:
                tx = tokens.get("X", self.world.gantry.x_mm)
                ty = tokens.get("Y", self.world.gantry.y_mm)
                if "F" in tokens and tokens["F"] > 0.0:
                    self._current_feedrate = tokens["F"]
                await self._run_move(tx, ty, self._current_feedrate)
                return "ok\r\n"
            if g_code == 4:
                p_sec = max(0.0, tokens.get("P", 0.0))
                if p_sec > 0.0:
                    await self._run_dwell(p_sec)
                return "ok\r\n"

        return "error:20\r\n"

    async def _run_move(self, target_x: float, target_y: float, feedrate: float) -> None:
        sx = self.world.gantry.x_mm
        sy = self.world.gantry.y_mm
        dist = math.hypot(target_x - sx, target_y - sy)
        if dist < 1e-6 or feedrate <= 0.0:
            self.world.gantry.x_mm = target_x
            self.world.gantry.y_mm = target_y
            return

        duration_sec = dist / (feedrate / 60.0)
        loop = asyncio.get_running_loop()
        done: asyncio.Future[None] = loop.create_future()
        self._active_move = _MoveSegment(
            start_x=sx,
            start_y=sy,
            end_x=target_x,
            end_y=target_y,
            duration_sec=duration_sec,
            elapsed_sec=0.0,
            feedrate=feedrate,
            done_future=done,
        )
        self.world.gantry.status = "Run"
        await done

    async def _run_dwell(self, duration_sec: float) -> None:
        loop = asyncio.get_running_loop()
        done: asyncio.Future[None] = loop.create_future()
        self._active_dwell = _DwellTask(
            duration_sec=duration_sec,
            elapsed_sec=0.0,
            done_future=done,
        )
        self.world.gantry.status = "Run"
        await done

    async def _record_log(self, line: str, response: str, t0: float) -> None:
        entry = GCodeLogEntry(
            ts_ms=int(time.time() * 1000),
            line=line,
            response=response,
            duration_ms=round((time.perf_counter() - t0) * 1000.0, 2),
        )
        self.world.gcode_logs.append(entry)
        if self.on_log is not None:
            await self.on_log(entry)


class GrblTcpServer:
    """Asyncio TCP server exposing GRBL 1.1h protocol."""

    def __init__(
        self,
        engine: GrblMotionEngine,
        host: str = "127.0.0.1",
        port: int = 8761,
    ) -> None:
        self.engine = engine
        self.host = host
        self.port = port
        self._server: asyncio.AbstractServer | None = None
        self._active_writer: asyncio.StreamWriter | None = None
        self._client_tasks: set[asyncio.Task[None]] = set()
        self._bound_port: int = port

    @property
    def bound_port(self) -> int:
        return self._bound_port

    async def start(self) -> None:
        self._server = await asyncio.start_server(
            self._spawn_client, self.host, self.port
        )
        sockets = self._server.sockets
        if sockets:
            self._bound_port = int(sockets[0].getsockname()[1])

    def _spawn_client(
        self,
        reader: asyncio.StreamReader,
        writer: asyncio.StreamWriter,
    ) -> None:
        task = asyncio.create_task(self._handle_client(reader, writer))
        self._client_tasks.add(task)
        task.add_done_callback(self._client_tasks.discard)

    async def stop(self) -> None:
        for task in list(self._client_tasks):
            task.cancel()
        if self._client_tasks:
            await asyncio.gather(*self._client_tasks, return_exceptions=True)
        if self._active_writer is not None:
            self._active_writer.close()
            with contextlib.suppress(Exception):
                await self._active_writer.wait_closed()
            self._active_writer = None
        if self._server is not None:
            self._server.close()
            await self._server.wait_closed()
            self._server = None

    async def _handle_client(
        self,
        reader: asyncio.StreamReader,
        writer: asyncio.StreamWriter,
    ) -> None:
        if self._active_writer is not None:
            self._active_writer.close()
        self._active_writer = writer
        self.engine.world.grbl_connected = True

        writer.write(WELCOME_BANNER.encode("ascii"))
        await writer.drain()

        line_queue: asyncio.Queue[str] = asyncio.Queue()
        worker_task = asyncio.create_task(self._command_worker(line_queue, writer))
        buf = bytearray()

        try:
            while True:
                chunk = await reader.read(256)
                if not chunk:
                    break
                for b in chunk:
                    if b == 0x3F:  # '?'
                        writer.write(self.engine.status_report().encode("ascii"))
                        await writer.drain()
                    elif b == 0x21:  # '!'
                        await self.engine.feed_hold()
                    elif b == 0x7E:  # '~'
                        self.engine.cycle_start()
                    elif b == 0x18:  # Ctrl-X soft reset
                        while not line_queue.empty():
                            with contextlib.suppress(asyncio.QueueEmpty):
                                line_queue.get_nowait()
                                line_queue.task_done()
                        buf.clear()
                        await self.engine.soft_reset()
                        worker_task.cancel()
                        with contextlib.suppress(asyncio.CancelledError):
                            await worker_task
                        worker_task = asyncio.create_task(
                            self._command_worker(line_queue, writer)
                        )
                        writer.write(WELCOME_BANNER.encode("ascii"))
                        await writer.drain()
                    elif b in (0x0A, 0x0D):  # \n or \r
                        if b == 0x0A:
                            line = buf.decode("ascii", errors="ignore")
                            buf.clear()
                            await line_queue.put(line)
                    else:
                        buf.append(b)
        except (ConnectionResetError, BrokenPipeError):
            pass
        finally:
            worker_task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await worker_task
            if self._active_writer is writer:
                self._active_writer = None
                self.engine.world.grbl_connected = False
                await self.engine.soft_reset()
            writer.close()

    async def _command_worker(
        self,
        line_queue: asyncio.Queue[str],
        writer: asyncio.StreamWriter,
    ) -> None:
        while True:
            line = await line_queue.get()
            try:
                resp = await self.engine.execute_line(line)
                if resp is not None:
                    writer.write(resp.encode("ascii"))
                    await writer.drain()
            finally:
                line_queue.task_done()

"""Virtual GRBL 1.1h TCP server and 60Hz linear interpolation engine."""

from __future__ import annotations

import asyncio
import contextlib
import logging
import math
import re
import socket
import sys
import threading
import time
from collections.abc import Awaitable, Callable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass

from virtual_loom.schemas import GCodeLogEntry
from virtual_loom.touch_router import TouchRouter
from virtual_loom.world import WorldState

if sys.platform == "win32":
    import ctypes

    _winmm = ctypes.WinDLL("winmm")
    _kernel32 = ctypes.WinDLL("kernel32")
    _kernel32.GetCurrentThread.restype = ctypes.c_void_p
    _kernel32.SetThreadPriority.argtypes = [ctypes.c_void_p, ctypes.c_int]
    _THREAD_PRIORITY_HIGHEST = 2

    def _init_timer_worker() -> None:
        # Only the interruptible wait runs here. Keep the process and asyncio
        # thread at their usual priority, even under heavy scheduler contention.
        thread = _kernel32.GetCurrentThread()
        if not _kernel32.SetThreadPriority(thread, _THREAD_PRIORITY_HIGHEST):
            logger.warning("Could not raise the Windows timer thread priority")

logger = logging.getLogger(__name__)

WELCOME_BANNER = "Grbl 1.1h ['$' for help]\r\n"

_MAX_MOVE_LAG_SEC = 0.015
_TIMER_JITTER_SEC = 0.002

_COMMENT_PAREN_RE = re.compile(r"\([^)]*\)")
_TOKEN_RE = re.compile(r"([A-Za-z])([+-]?\d+(?:\.\d+)?)")

TickCallback = Callable[[], Awaitable[None]]
LogCallback = Callable[[GCodeLogEntry], Awaitable[None]]


class _MotionAbortedError(Exception):
    """Internal signal used to abort an in-flight move/dwell without cancelling the worker."""


@dataclass
class _Move:
    start_x: float
    start_y: float
    end_x: float
    end_y: float
    feedrate: float


@dataclass
class _Timer:
    """Simulation seconds remaining, anchored at the command's actual start."""

    remaining_sec: float
    last: float

    def advance(self, now: float, scale: float, dt_sec: float | None) -> None:
        self.remaining_sec -= (now - self.last if dt_sec is None else dt_sec) * scale
        self.last = now

    def deadline(self, scale: float) -> float:
        return self.last + self.remaining_sec / scale


@dataclass
class _ZTransition(_Timer):
    down: bool


@dataclass
class _Segment:
    timer: _Timer
    duration_sec: float
    done_future: asyncio.Future[None]
    move: _Move | None


def _wait_until(deadline: float, interrupt: threading.Event) -> None:
    # Account for dispatch time, including the first worker startup.
    remaining = deadline - time.perf_counter()
    if remaining > 0:
        interrupt.wait(remaining)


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

        self._segment: _Segment | None = None
        self._z_timer: _ZTransition | None = None
        self._previous_move_deadline: float | None = None
        self._wake: Callable[[], None] | None = None
        self._wake_at = 0.0
        self._wait_pool: ThreadPoolExecutor | None = None
        self._high_resolution = False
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
        if not self._alarm_active:
            self.world.gantry.status = "Hold"
        await self._set_z(False, immediate=True)

    def cycle_start(self) -> None:
        """Resume from Hold (~)."""
        if not self._alarm_active and self.world.gantry.status == "Hold":
            if self._segment is not None:
                self._segment.timer.last = time.perf_counter()
                self._reschedule(self._segment.timer)
                self.world.gantry.status = "Run"
            else:
                self.world.gantry.status = "Idle"

    async def soft_reset(self) -> None:
        """Immediate soft reset (\\x18): abort motion, lift Z, clear alarm."""
        if self._segment is not None and not self._segment.done_future.done():
            self._segment.done_future.set_exception(_MotionAbortedError())
        self._segment = None
        self._alarm_active = False
        self._line_counter = 0
        self.world.gantry.feedrate = 0.0
        self.world.gantry.status = "Idle"
        await self._set_z(False, immediate=True)

    def reset_line_counter(self) -> None:
        """Reset the fault-injection G-code line counter."""
        self._line_counter = 0

    async def _set_z(self, down: bool, *, immediate: bool = False) -> None:
        """Start a mechanical transition without blocking the following G4."""
        g = self.world.gantry
        self._previous_move_deadline = None
        if down and g.status in ("Hold", "Alarm"):
            return
        actuator = self.world.machine_config.z_actuator
        delay_ms = actuator.engage_delay_ms if down else actuator.release_delay_ms
        if immediate or delay_ms <= 0:
            self._z_timer = None
            g.z_down = down
        elif self._z_timer is not None and self._z_timer.down == down:
            return  # Repeating a command must not restart its timer.
        elif not down and not g.z_down:
            self._z_timer = None  # Cancel engagement before contact.
        elif self._z_timer is not None or down != g.z_down:
            self._z_timer = _ZTransition(delay_ms / 1000.0, time.perf_counter(), down)
            self._reschedule(self._z_timer)
        await self._route_touch()

    async def _route_touch(self) -> None:
        g = self.world.gantry
        # Pressure ends when retraction starts. Z reaches its raised position later.
        await self.touch_router.update(g.x_mm, g.y_mm, g.z_down and self._z_timer is None)

    def _reschedule(self, timer: _Timer) -> None:
        """Wake the loop if a new command ends before its scheduled wake-up."""
        if (
            self._wake is not None
            and timer.deadline(self.world.rack_config.simulation.time_scale) < self._wake_at
        ):
            self._wake()

    def stop(self) -> None:
        """Interrupt and join the simulation's timer worker, including on cancellation."""
        if self._wake is not None:
            self._wake()
            self._wake = None
        if self._wait_pool is not None:
            self._wait_pool.shutdown(wait=True)
            self._wait_pool = None
        if sys.platform == "win32" and self._high_resolution:
            _winmm.timeEndPeriod(1)
            self._high_resolution = False

    async def wait_for_step(self, next_tick: float) -> None:
        """Wait for the next sample or command boundary, whichever comes first."""
        loop = asyncio.get_running_loop()
        scale = self.world.rack_config.simulation.time_scale
        while True:
            deadline = next_tick
            if self._segment is not None and self.world.gantry.status == "Run":
                deadline = min(deadline, self._segment.timer.deadline(scale))
            if self._z_timer is not None:
                deadline = min(deadline, self._z_timer.deadline(scale))
            delay = deadline - time.perf_counter()
            if delay <= 0:
                return

            self._wake_at = deadline
            try:
                if sys.platform == "win32":
                    if self._wait_pool is None:
                        # Event.wait otherwise rounds short waits to ~16 ms on Windows.
                        self._wait_pool = ThreadPoolExecutor(
                            max_workers=1,
                            thread_name_prefix="grbl-timer",
                            initializer=_init_timer_worker,
                        )
                        self._high_resolution = _winmm.timeBeginPeriod(1) == 0
                        if not self._high_resolution:
                            logger.warning("Could not request 1 ms Windows timer resolution")
                    interrupt = threading.Event()
                    self._wake = interrupt.set
                    # Always await the worker's return before arming another deadline.
                    await loop.run_in_executor(self._wait_pool, _wait_until, deadline, interrupt)
                else:
                    wake = asyncio.Event()
                    self._wake = wake.set
                    with contextlib.suppress(TimeoutError):
                        async with asyncio.timeout(delay):
                            await wake.wait()
                if self._wake is None:  # stop() interrupted this wait
                    return
            finally:
                if self._wake is not None:
                    self._wake()
                self._wake = None

    async def step(self, dt_sec: float | None = None, *, publish: bool = True) -> None:
        """Use monotonic elapsed time in production, or an explicit delta for manual steps."""
        now = time.perf_counter()
        scale = self.world.rack_config.simulation.time_scale
        g = self.world.gantry
        seg = self._segment
        if seg is None:
            # Don't spend a previous segment's overrun on a later, unrelated command.
            self._previous_move_deadline = None
        elif g.status == "Run":
            seg.timer.advance(now, scale, dt_sec)
            remaining = seg.timer.remaining_sec
            move = seg.move
            if remaining <= 0.0:
                if move is not None:
                    g.x_mm, g.y_mm = move.end_x, move.end_y
                    self._previous_move_deadline = seg.timer.deadline(scale)
                g.feedrate = 0.0
                g.status = "Idle"
                self._segment = None
                if not seg.done_future.done():
                    seg.done_future.set_result(None)
            elif move is not None:
                t = 1.0 - remaining / seg.duration_sec
                g.x_mm = move.start_x + (move.end_x - move.start_x) * t
                g.y_mm = move.start_y + (move.end_y - move.start_y) * t
                g.feedrate = move.feedrate

        if self._z_timer is not None:
            self._z_timer.advance(now, scale, dt_sec)
            if self._z_timer.remaining_sec <= 0.0:
                g.z_down = self._z_timer.down
                self._z_timer = None
        await self._route_touch()
        if publish and self.on_tick is not None:
            await self.on_tick()

    async def execute_line(self, raw_line: str) -> str | None:
        """Execute one GRBL line. Returns response string or None if timeout-injected."""
        t0 = time.perf_counter()
        cleaned = _COMMENT_PAREN_RE.sub("", raw_line)
        cleaned = cleaned.split(";", 1)[0].strip()

        if not cleaned:
            return "ok\r\n"

        upper = cleaned.upper()
        if self._alarm_active and upper != "$X":
            resp = "error:9\r\n"
            await self._record_log(cleaned, resp.strip(), t0)
            return resp

        if self.world.faults.grbl_timeout_next:
            self.world.faults.grbl_timeout_next = False
            await self._record_log(cleaned, "<TIMEOUT>", t0)
            return None

        if (
            upper != "$X"
            and self.world.faults.grbl_alarm_after_lines is not None
        ):
            self._line_counter += 1
            if self._line_counter >= self.world.faults.grbl_alarm_after_lines:
                self._alarm_active = True
                self.world.gantry.status = "Alarm"
                await self._set_z(False, immediate=True)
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
            await self._set_z(False, immediate=True)
            hx, hy = self.world.machine_config.machine.home_position_mm
            rapid = self.world.machine_config.machine.feedrate_mm_per_min.rapid_travel
            await self._run_move(hx, hy, rapid)
            return "ok\r\n"

        if cmd in ("G21", "G90"):
            return "ok\r\n"

        tokens = {letter: float(val) for letter, val in _TOKEN_RE.findall(cmd)}
        if "M" in tokens:
            m_code = int(tokens["M"])
            if m_code in (3, 5):
                await self._set_z(m_code == 3 and tokens.get("S", 1000.0) > 0.0)
                return "ok\r\n"
            if m_code in (8, 9):
                await self._set_z(m_code == 8, immediate=True)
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
                    await self._run_segment(p_sec)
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

        move = _Move(sx, sy, target_x, target_y, feedrate)
        await self._run_segment(dist / (feedrate / 60.0), move)

    async def _run_segment(self, duration_sec: float, move: _Move | None = None) -> None:
        now = time.perf_counter()
        timer = _Timer(duration_sec, now)
        previous = self._previous_move_deadline
        self._previous_move_deadline = None
        if move is not None and previous is not None:
            # Real elapsed lag includes both a late wake and dispatch of the next line.
            # Re-anchor after a stall or if catching up would eat over half a move.
            scale = self.world.rack_config.simulation.time_scale
            lag = now - previous
            limit = min(_MAX_MOVE_LAG_SEC, duration_sec / scale / 2)
            if scale > 1.0:
                # Accelerated runs can have segments shorter than a timer tick.
                limit = max(limit, _TIMER_JITTER_SEC)
            if lag <= limit:
                timer.remaining_sec -= lag * scale
        done: asyncio.Future[None] = asyncio.get_running_loop().create_future()
        self._segment = _Segment(timer, duration_sec, done, move)
        if self.world.gantry.status != "Hold":
            self.world.gantry.status = "Run"
            self._reschedule(timer)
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
        self._session_lock = asyncio.Lock()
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
        sock = writer.get_extra_info("socket")
        if sock is not None:
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        if self._active_writer is not None:
            self._active_writer.close()
        self._active_writer = writer
        task = asyncio.create_task(self._handle_client(reader, writer))
        self._client_tasks.add(task)
        task.add_done_callback(self._client_tasks.discard)

    async def stop(self) -> None:
        if self._server is not None:
            self._server.close()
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
            await self._server.wait_closed()
            self._server = None
        self.engine.stop()

    async def _handle_client(
        self,
        reader: asyncio.StreamReader,
        writer: asyncio.StreamWriter,
    ) -> None:
        # A replacement must wait for the previous worker and its Z release,
        # even if several clients connect before that cleanup finishes.
        try:
            async with self._session_lock:
                if self._active_writer is not writer:
                    return
                self.engine.world.grbl_connected = True
                try:
                    await self._run_session(reader, writer)
                except ConnectionError:
                    pass
                finally:
                    self.engine.world.grbl_connected = False
                    await self.engine.soft_reset()
        finally:
            if self._active_writer is writer:
                self._active_writer = None
            writer.close()

    async def _run_session(
        self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter
    ) -> None:
        writer.write(WELCOME_BANNER.encode("ascii"))
        await writer.drain()

        line_queue: asyncio.Queue[str] = asyncio.Queue()
        worker_task = asyncio.create_task(self._command_worker(line_queue, writer))
        buf = bytearray()

        try:
            while not writer.is_closing():
                chunk = await reader.read(256)
                if not chunk or writer.is_closing():
                    break
                for b in chunk:
                    if writer.is_closing():
                        break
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
        finally:
            worker_task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await worker_task

    async def _command_worker(
        self,
        line_queue: asyncio.Queue[str],
        writer: asyncio.StreamWriter,
    ) -> None:
        while not writer.is_closing():
            line = await line_queue.get()
            try:
                if writer.is_closing():
                    return
                resp = await self.engine.execute_line(line)
                if resp is not None:
                    writer.write(resp.encode("ascii"))
                    await writer.drain()
            finally:
                line_queue.task_done()

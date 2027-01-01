"""Emulator screenshot transport and JPEG conversion, independent of motion timing."""

from __future__ import annotations

import asyncio
import io
import time
from collections.abc import AsyncGenerator, Callable
from contextlib import aclosing

import grpc
from google.protobuf.empty_pb2 import Empty
from PIL import Image

from virtual_loom.adapters._proto import emulator_controller_pb2 as pb
from virtual_loom.adapters._proto.emulator_controller_pb2_grpc import EmulatorControllerStub

Metadata = tuple[tuple[str, str], ...]
_PREVIEW = pb.ImageFormat(format=pb.ImageFormat.RGB888, width=540, height=1200)
_PERIOD = 1 / 14


def _size(frame: pb.Image) -> tuple[int, int]:
    width = frame.format.width or frame.width
    height = frame.format.height or frame.height
    if not width or not height:
        raise ValueError("Android display inactive")
    return width, height


def encode_frame(frame: pb.Image) -> bytes:
    size = _size(frame)
    if frame.format.format == pb.ImageFormat.PNG:
        image = Image.open(io.BytesIO(frame.image)).convert("RGB")
    else:
        mode = "RGBA" if frame.format.format == pb.ImageFormat.RGBA8888 else "RGB"
        image = Image.frombytes(mode, size, frame.image)
        if mode != "RGB":
            image = image.convert("RGB")
    image.thumbnail((540, 1200), Image.Resampling.LANCZOS)
    out = io.BytesIO()
    image.save(out, "JPEG", quality=85)
    return out.getvalue()


async def display_size(stub: EmulatorControllerStub, metadata: Metadata) -> tuple[int, int]:
    try:
        config = await stub.getDisplayConfigurations(Empty(), metadata=metadata, timeout=2)
        for display in config.displays:
            if display.display == 0 and display.width and display.height:
                return display.width, display.height
    except grpc.aio.AioRpcError as exc:
        if exc.code() not in (grpc.StatusCode.UNIMPLEMENTED, grpc.StatusCode.FAILED_PRECONDITION):
            raise
    # Some single-display AVDs lack multi-display support. Never derive touch
    # coordinates from a scaled preview in that case.
    full = await stub.getScreenshot(
        pb.ImageFormat(format=pb.ImageFormat.RGB888), metadata=metadata, timeout=3
    )
    return _size(full)


async def _live_frames(
    stub: EmulatorControllerStub, metadata: Metadata
) -> AsyncGenerator[pb.Image, None]:
    """Drain the SDK stream while JPEG encoding runs. Always deliver the last change."""
    stream = stub.streamScreenshot(_PREVIEW, metadata=metadata)
    ready = asyncio.Event()
    latest: pb.Image | None = None

    async def read() -> None:
        nonlocal latest
        try:
            async for frame in stream:
                latest = frame
                ready.set()
        finally:
            ready.set()

    reader = asyncio.create_task(read())
    try:
        due = 0.0
        while True:
            async with asyncio.timeout(2):
                await ready.wait()
            await asyncio.sleep(max(0, due - time.perf_counter()))
            ready.clear()
            if latest is not None:
                # Windows event-loop timers may wake one clock quantum early.
                # Advance the deadline without accumulating this error.
                now = time.perf_counter()
                due = (due if abs(now - due) < _PERIOD / 2 else now) + _PERIOD
                yield latest
            if reader.done():
                reader.result()
                return
    finally:
        stream.cancel()
        reader.cancel()
        await asyncio.gather(reader, return_exceptions=True)


async def screenshots(
    stub: EmulatorControllerStub,
    metadata: Metadata,
    viewing: Callable[[], bool],
    activity: asyncio.Event,
) -> AsyncGenerator[pb.Image, None]:
    """Initial still, then live frames. Poll slowly on idle or without viewers."""
    retry_stream = 0.0
    previous: bytes | None = None
    changed = time.monotonic()
    while True:
        started = time.monotonic()
        still = await stub.getScreenshot(_PREVIEW, metadata=metadata, timeout=2)
        if still.image != previous:
            previous = still.image
            changed = started
            yield still
        if not viewing():
            await asyncio.sleep(1)
            continue
        if time.monotonic() - changed > 1 and not activity.is_set():
            # Repeated identical frames need no stream. Wake immediately on touch.
            try:
                async with asyncio.timeout(0.25):
                    await activity.wait()
            except TimeoutError:
                continue
        if activity.is_set():
            changed = time.monotonic()
            activity.clear()
        if started < retry_stream:
            await asyncio.sleep(max(0, started + _PERIOD - time.monotonic()))
            continue

        try:
            async with aclosing(_live_frames(stub, metadata)) as stream:
                async for frame in stream:
                    if not viewing():
                        break
                    if frame.image != previous:
                        previous = frame.image
                        changed = time.monotonic()
                        yield frame
                    elif time.monotonic() - changed > 1:
                        break
                else:
                    retry_stream = time.monotonic() + 10
        except TimeoutError:
            pass  # Silent stream: probe with getScreenshot to verify connectivity.
        except grpc.RpcError:
            # Fall back to getScreenshot, and periodically retry the stream.
            retry_stream = time.monotonic() + 10

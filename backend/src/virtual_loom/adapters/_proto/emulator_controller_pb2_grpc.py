"""Client-only grpc_tools.protoc output, trimmed and typed for grpc.aio."""

from __future__ import annotations

from google.protobuf.empty_pb2 import Empty
from grpc import aio

from .emulator_controller_pb2 import DisplayConfigurations, Image, ImageFormat, TouchEvent

_SERVICE = "/android.emulation.control.EmulatorController/"


class EmulatorControllerStub:
    def __init__(self, channel: aio.Channel) -> None:
        self.sendTouch: aio.UnaryUnaryMultiCallable[TouchEvent, Empty] = channel.unary_unary(
            _SERVICE + "sendTouch", TouchEvent.SerializeToString, Empty.FromString
        )
        self.getDisplayConfigurations: aio.UnaryUnaryMultiCallable[
            Empty, DisplayConfigurations
        ] = channel.unary_unary(
            _SERVICE + "getDisplayConfigurations",
            Empty.SerializeToString,
            DisplayConfigurations.FromString,
        )
        self.getScreenshot: aio.UnaryUnaryMultiCallable[ImageFormat, Image] = channel.unary_unary(
            _SERVICE + "getScreenshot", ImageFormat.SerializeToString, Image.FromString
        )
        self.streamScreenshot: aio.UnaryStreamMultiCallable[ImageFormat, Image] = channel.unary_stream(
            _SERVICE + "streamScreenshot", ImageFormat.SerializeToString, Image.FromString
        )

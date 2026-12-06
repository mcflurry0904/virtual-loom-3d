"""Typer CLI for virtual-loom-3d."""

from __future__ import annotations

from pathlib import Path
from typing import Annotated

import typer
import uvicorn

from virtual_loom.app import create_app
from virtual_loom.config import load_virtual_rack_config

app = typer.Typer(name="virtual-loom", help="3D virtual hardware twin for Loom.")


@app.command()
def serve(
    config: Annotated[
        Path,
        typer.Option("--config", "-c", help="Path to virtual_rack.yaml"),
    ] = Path("config/virtual_rack.yaml"),
) -> None:
    """Start the virtual GRBL TCP server and HTTP/WebSocket daemon."""
    rack_cfg, machine_cfg = load_virtual_rack_config(config)
    fastapi_app = create_app(rack_cfg, machine_cfg)
    uvicorn.run(
        fastapi_app,
        host=rack_cfg.server.host,
        port=rack_cfg.server.http_port,
        log_level=rack_cfg.server.log_level.lower(),
    )


@app.command("validate-config")
def validate_config(
    config: Annotated[
        Path,
        typer.Option("--config", "-c", help="Path to virtual_rack.yaml"),
    ] = Path("config/virtual_rack.yaml"),
) -> None:
    """Validate virtual_rack.yaml and referenced machine.yaml."""
    rack_cfg, machine_cfg = load_virtual_rack_config(config)
    typer.echo(
        f"Config OK: machine={machine_cfg.machine.name}, "
        f"http={rack_cfg.server.host}:{rack_cfg.server.http_port}, "
        f"grbl={rack_cfg.server.host}:{rack_cfg.server.grbl_tcp_port}, "
        f"slots={len(rack_cfg.slots)}"
    )

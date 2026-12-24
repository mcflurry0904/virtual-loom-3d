"""Typer CLI for virtual-loom-3d."""

from __future__ import annotations

from pathlib import Path
from typing import Annotated

import typer
import uvicorn

from virtual_loom.app import create_app
from virtual_loom.config import load_virtual_rack_config, resolve_rack_config_path

app = typer.Typer(name="virtual-loom", help="3D virtual hardware twin for Loom.")


def _resolve_cli_config(config: Path | None, preset: str | None) -> Path:
    if config is not None and preset is not None:
        typer.echo("Error: --config and --preset cannot be used together.", err=True)
        raise typer.Exit(code=2)
    try:
        return resolve_rack_config_path(config=config, preset=preset)
    except (FileNotFoundError, ValueError) as exc:
        typer.echo(f"Error: {exc}", err=True)
        raise typer.Exit(code=2) from exc


@app.command()
def serve(
    config: Annotated[
        Path | None,
        typer.Option("--config", "-c", help="Path to virtual_rack.yaml"),
    ] = None,
    preset: Annotated[
        str | None,
        typer.Option("--preset", "-p", help="Preset name under config/presets/ (e.g. matrix_8)"),
    ] = None,
    cog_twin_dir: Annotated[
        Path | None,
        typer.Option("--cog-twin-dir", help="Read-only loom-cog export containing manifest.json"),
    ] = None,
) -> None:
    """Start the virtual GRBL TCP server and HTTP/WebSocket daemon."""
    resolved = _resolve_cli_config(config, preset)
    rack_cfg, machine_cfg = load_virtual_rack_config(resolved)
    fastapi_app = create_app(rack_cfg, machine_cfg, cog_twin_dir=cog_twin_dir)
    dist_dir = getattr(fastapi_app.state, "frontend_dist_dir", None)
    if dist_dir is not None:
        typer.echo(
            f"Web UI: http://{rack_cfg.server.host}:{rack_cfg.server.http_port} "
            f"(serving {dist_dir})"
        )
    else:
        typer.echo(
            "Web UI: frontend/dist not found (run `cd frontend && npm run build` to bundle)."
        )
    typer.echo(
        f"GRBL TCP: {rack_cfg.server.host}:{rack_cfg.server.grbl_tcp_port}"
    )
    uvicorn.run(
        fastapi_app,
        host=rack_cfg.server.host,
        port=rack_cfg.server.http_port,
        log_level=rack_cfg.server.log_level.lower(),
    )


@app.command("validate-config")
def validate_config(
    config: Annotated[
        Path | None,
        typer.Option("--config", "-c", help="Path to virtual_rack.yaml"),
    ] = None,
    preset: Annotated[
        str | None,
        typer.Option("--preset", "-p", help="Preset name under config/presets/ (e.g. matrix_8)"),
    ] = None,
) -> None:
    """Validate virtual_rack.yaml and referenced machine.yaml."""
    resolved = _resolve_cli_config(config, preset)
    rack_cfg, machine_cfg = load_virtual_rack_config(resolved)
    typer.echo(
        f"Config OK: machine={machine_cfg.machine.name}, "
        f"http={rack_cfg.server.host}:{rack_cfg.server.http_port}, "
        f"grbl={rack_cfg.server.host}:{rack_cfg.server.grbl_tcp_port}, "
        f"slots={len(rack_cfg.slots)}"
    )

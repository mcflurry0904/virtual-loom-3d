"""Read-only access to the optional loom-cog export."""

from __future__ import annotations

import json
from pathlib import Path

from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.responses import FileResponse

router = APIRouter(prefix="/api/cog", tags=["cog"])


def _export_file(directory: Path | None, filename: str) -> Path | None:
    if directory is None:
        return None
    try:
        path = (directory / filename).resolve(strict=True)
        # The export is flat. Check the actual target, including symlinks.
        if path.parent == directory and path.suffix == Path(filename).suffix and path.is_file():
            return path
    except (OSError, RuntimeError, ValueError):
        pass
    return None


@router.get("/manifest")
def get_manifest(request: Request, response: Response) -> dict[str, object]:
    response.headers["Cache-Control"] = "no-cache"
    path = _export_file(request.app.state.cog_twin_dir, "manifest.json")
    if path is not None:
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                return {**data, "available": True}
        except (OSError, ValueError):
            pass  # Also tolerate a rebuild in progress.
    return {"available": False, "parts": []}


@router.get("/assets/{filename:path}")
def get_asset(request: Request, filename: str) -> FileResponse:
    if (
        any(token in filename for token in ("..", "/", "\\", ":", "\x00"))
        or Path(filename).suffix != ".glb"
    ):
        raise HTTPException(status_code=400, detail="Expected a single .glb filename")
    path = _export_file(request.app.state.cog_twin_dir, filename)
    if path is None:
        raise HTTPException(status_code=404, detail="Model not found")
    return FileResponse(path, media_type="model/gltf-binary", headers={"Cache-Control": "no-cache"})

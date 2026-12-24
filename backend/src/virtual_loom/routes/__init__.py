"""FastAPI route modules."""

from virtual_loom.routes.cameras import router as cameras_router
from virtual_loom.routes.cog import router as cog_router
from virtual_loom.routes.faults import router as faults_router
from virtual_loom.routes.mock_phone import router as mock_phone_router
from virtual_loom.routes.power import router as power_router
from virtual_loom.routes.slots import router as slots_router
from virtual_loom.routes.stage_ws import router as stage_ws_router

__all__ = [
    "cameras_router",
    "cog_router",
    "faults_router",
    "mock_phone_router",
    "power_router",
    "slots_router",
    "stage_ws_router",
]

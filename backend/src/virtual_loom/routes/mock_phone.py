"""Standalone light-mode HTML5 Canvas mock phone page and WebSocket."""

from __future__ import annotations

import html
import json
from typing import Any

from fastapi import APIRouter, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import HTMLResponse

from virtual_loom.adapters import DeviceAdapterManager
from virtual_loom.adapters.web_mock import WebMockAdapter
from virtual_loom.world import WorldState

router = APIRouter(tags=["mock-phone"])


class MockPhoneHub:
    """Tracks per-slot standalone /ws/mock-phone/{slot_id} WebSocket clients."""

    def __init__(self) -> None:
        self._clients: dict[str, set[WebSocket]] = {}

    def add(self, slot_id: str, ws: WebSocket) -> None:
        self._clients.setdefault(slot_id, set()).add(ws)

    def remove(self, slot_id: str, ws: WebSocket) -> None:
        if slot_id in self._clients:
            self._clients[slot_id].discard(ws)

    async def broadcast(self, slot_id: str, payload: dict[str, Any]) -> None:
        clients = self._clients.get(slot_id)
        if not clients:
            return
        dead: list[WebSocket] = []
        for ws in list(clients):
            try:
                await ws.send_json(payload)
            except (RuntimeError, WebSocketDisconnect, OSError):
                dead.append(ws)
        for ws in dead:
            clients.discard(ws)


def _render_mock_phone_html(slot_id: str, width: int, height: int) -> str:
    label = html.escape(slot_id)
    # HTML parses the script end tag before JavaScript interprets string escapes.
    js_slot_id = json.dumps(slot_id).replace("<", "\\u003c")
    return f"""<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>Mock Phone - {label}</title>
  <style>
    body {{
      margin: 0; padding: 16px; background: #F7F8FA; color: #111827;
      font-family: -apple-system, BlinkMacSystemFont, "Inter", sans-serif;
      display: flex; flex-direction: column; align-items: center; gap: 10px;
    }}
    .bar {{
      font-family: ui-monospace, Consolas, monospace; font-variant-numeric: tabular-nums;
      font-size: 13px; background: #FFFFFF; border: 1px solid #E5E7EB;
      padding: 6px 12px; border-radius: 6px;
    }}
    canvas {{
      background: #FFFFFF; border: 1px solid #D1D5DB; border-radius: 12px;
      height: 82vh; width: auto; touch-action: none;
    }}
  </style>
</head>
<body>
  <div class="bar" id="info">{label} ({width}x{height}) | taps: 0</div>
  <canvas id="screen" width="{width}" height="{height}"></canvas>
  <script>
    const slotId = {js_slot_id};
    const canvas = document.getElementById("screen");
    const ctx = canvas.getContext("2d");
    const info = document.getElementById("info");
    let taps = 0;
    let activePt = null;
    let strokes = [];

    function draw() {{
      ctx.fillStyle = "#FFFFFF";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.strokeStyle = "#E5E7EB";
      ctx.lineWidth = 2;
      for (let i = 1; i < 3; i++) {{
        const x = (canvas.width * i) / 3;
        ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, canvas.height); ctx.stroke();
      }}
      for (let j = 1; j < 5; j++) {{
        const y = (canvas.height * j) / 5;
        ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(canvas.width, y); ctx.stroke();
      }}
      ctx.strokeStyle = "#2563EB";
      ctx.lineWidth = 8;
      for (const s of strokes) {{
        if (s.length < 2) continue;
        ctx.beginPath();
        ctx.moveTo(s[0][0], s[0][1]);
        for (let i = 1; i < s.length; i++) ctx.lineTo(s[i][0], s[i][1]);
        ctx.stroke();
      }}
      if (activePt) {{
        ctx.fillStyle = "#DC2626";
        ctx.beginPath();
        ctx.arc(activePt[0], activePt[1], 22, 0, Math.PI * 2);
        ctx.fill();
      }}
    }}
    draw();

    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(`${{proto}}//${{location.host}}/ws/mock-phone/${{encodeURIComponent(slotId)}}`);
    ws.onmessage = (ev) => {{
      const msg = JSON.parse(ev.data);
      if (msg.type === "touch") {{
        if (msg.action === "down") {{
          activePt = [msg.u, msg.v];
          strokes.push([[msg.u, msg.v]]);
          if (strokes.length > 20) strokes.shift();
        }} else if (msg.action === "move") {{
          activePt = [msg.u, msg.v];
          if (strokes.length) strokes[strokes.length - 1].push([msg.u, msg.v]);
        }} else if (msg.action === "up") {{
          taps += 1;
          activePt = null;
        }}
        info.textContent = `${{slotId}} ({width}x{height}) | taps: ${{taps}} | (${{msg.u}}, ${{msg.v}})`;
        draw();
      }}
    }};

    function sendPtr(action, e) {{
      const rect = canvas.getBoundingClientRect();
      const u = Math.round(((e.clientX - rect.left) / rect.width) * canvas.width);
      const v = Math.round(((e.clientY - rect.top) / rect.height) * canvas.height);
      if (ws.readyState === WebSocket.OPEN) {{
        ws.send(JSON.stringify({{ type: "pointer", action, u, v }}));
      }}
    }}
    canvas.addEventListener("pointerdown", (e) => sendPtr("down", e));
    canvas.addEventListener("pointermove", (e) => {{
      if (e.buttons === 0) return;
      const list = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
      for (const ce of list) sendPtr("move", ce);
    }});
    canvas.addEventListener("pointerup", (e) => sendPtr("up", e));
  </script>
</body>
</html>
"""


@router.get("/mock-phone/{slot_id}", response_class=HTMLResponse)
async def get_mock_phone_page(request: Request, slot_id: str) -> HTMLResponse:
    world: WorldState = request.app.state.world
    slot = world.get_slot(slot_id)
    w, h = slot.screen_resolution if slot is not None else (1080, 2400)
    return HTMLResponse(content=_render_mock_phone_html(slot_id, w, h))


@router.websocket("/ws/mock-phone/{slot_id}")
async def mock_phone_ws(websocket: WebSocket, slot_id: str) -> None:
    await websocket.accept()
    hub: MockPhoneHub = websocket.app.state.mock_phone_hub
    adapters: DeviceAdapterManager = websocket.app.state.adapters
    hub.add(slot_id, websocket)
    try:
        while True:
            message = await websocket.receive()
            if message["type"] == "websocket.disconnect":
                break
            raw = message.get("text")
            if raw is None:
                continue
            try:
                data = json.loads(raw)
                if not isinstance(data, dict) or data.get("type") != "pointer":
                    continue
                action = data.get("action")
                if action not in ("down", "move", "up"):
                    continue
                if isinstance(data.get("u"), bool) or isinstance(data.get("v"), bool):
                    continue
                u, v = int(data["u"]), int(data["v"])
            except (KeyError, TypeError, ValueError, OverflowError, RecursionError):
                continue
            adapter = adapters.get(slot_id)
            if isinstance(adapter, WebMockAdapter):
                await adapter.inject_touch(action, u, v, 0)
    except WebSocketDisconnect:
        pass
    finally:
        hub.remove(slot_id, websocket)

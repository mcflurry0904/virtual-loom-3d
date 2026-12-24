# 内部通信与设备适配器规范 (PROTOCOL_INTERNAL)

本文件定义 `virtual-loom-3d` 内部组件之间的协议，不对外暴露给 `loom-gateway`。

---

## 1. 前后端 3D 舞台总线（`WS /ws/stage`）

后端和浏览器 Three.js 舞台共用一条 WebSocket 长连接。控制和状态用 Text Frame（JSON），相机抓帧和屏幕贴图用 Binary Frame（原始 JPEG），避免 Base64 编解码占 CPU。

### 1.1 后端 -> 前端（JSON 消息）

#### 首次连接快照（`world_init`）
连接建立后立刻发一次全量状态，前端据此构建 3D 机架和所有手机模型：
```json
{
  "type": "world_init",
  "machine": {
    "work_area_mm": {"x_min": 0, "x_max": 400, "y_min": 0, "y_max": 400}
  },
  "gantry": {"x_mm": 0.0, "y_mm": 0.0, "z_down": false, "feedrate": 0.0, "status": "Idle"},
  "grbl_connected": false,
  "device_profiles": {"iphone_16_pro": "iPhone 16 Pro"},
  "stations": {"phone_01": "iphone_16_pro"},
  "slots": [],
  "cameras": {},
  "power": {},
  "faults": {}
}
```

#### 60Hz 运动状态（`state_tick`）
```json
{
  "type": "state_tick",
  "ts_ms": 1765012345678,
  "grbl_connected": true,
  "gantry": {
    "x_mm": 56.12,
    "y_mm": 102.45,
    "z_down": true,
    "feedrate": 8400.0,
    "status": "Run"
  },
  "active_slot": "phone_01",
  "touch_uv": [542, 1210]
}
```

#### 触控事件（`mock_phone_touch`）
同一触控事件在 `/ws/stage` 和 `/ws/mock-phone/{slot_id}` 共用服务端生成的 `ts_ms`（Unix epoch 毫秒，保留小数）。计算速度和接触时长时使用该字段，避免网络合并传输影响采样间隔。两端均支持 `down`、`move` 和 `up`。

```json
{"type":"mock_phone_touch","slot_id":"phone_01","action":"move","u":542,"v":1210,"pointer_id":0,"ts_ms":1765012345678.125}
```

独立假手机收到的对应消息为

```json
{"type":"touch","action":"move","u":542,"v":1210,"pointer_id":0,"ts_ms":1765012345678.125}
```

#### 低频事件消息
- `gcode_log`：每执行完一行 G-code 推一条：
  ```json
  {
    "type": "gcode_log",
    "ts_ms": 1765012345690,
    "line": "G1 X56.120 Y102.450 F8400.0",
    "response": "ok",
    "duration_ms": 12.4
  }
  ```
- `slots_updated`：槽位增删改后广播全量 `slots` 数组。
- `power_tick`：1Hz 广播电源与温度字典。
- `camera_config_updated`：相机参数（FOV、分辨率、反光/噪点）变更时通知前端。
- `faults_updated`：故障注入开关变更时广播。

### 1.2 前端 -> 后端（JSON 消息）

`mock_mode_change` 切换模拟屏幕模式，`emergency_stop` 触发急停。机型变更经 HTTP `PATCH /api/slots/{slot_id}` 提交 `profile_id`，随后通过 `slots_updated` 广播。

### 1.3 双向二进制帧协议（Binary Frame）

所有二进制帧统一带 **20 字节定长小端（Little-Endian）帧头**，紧跟原始 JPEG 字节流：

| 字节偏移 | 类型 | 长度 | 说明 |
| :--- | :--- | :--- | :--- |
| `0` | `uint8` | 1B | `frame_kind`：`1` = 前端回传虚拟相机帧；`2` = 后端推送手机屏幕贴图帧 |
| `1` | `uint8` | 1B | `channel_id`：相机帧时 `0=sentry, 1=hand`；屏幕帧时为槽位索引号（或在 JSON 里按 `slot_index` 映射） |
| `2..3` | `uint16` | 2B | 保留位（填 `0`） |
| `4..7` | `uint32` | 4B | `frame_id` 单调递增序号 |
| `8..15` | `uint64` | 8B | `ts_ms` 毫秒时间戳 |
| `16..19` | `uint32` | 4B | 保留/状态（相机帧放 `gantry` 快照标志，默认 `0`） |
| `20..` | `bytes` | N | 原始 JPEG 图像数据 |

- **前端 -> 后端**：`VirtualCameraRig` 抓到 `sentry` 或 `hand` 帧后，按 `frame_kind = 1` 打包发送，后端写入 `CameraHub`。
- **后端 -> 前端**：当某槽位手机画面刷新时，后端按 `frame_kind = 2` 广播给前端，前端 `PhoneSlotMesh` 解码并更新 `CanvasTexture`。

---

## 2. 设备适配器契约 (`adapters/base.py`)

所有虚拟手机或外部模拟器在后端都收口为同一组异步接口：

```python
from typing import Literal, Protocol

TouchAction = Literal["down", "move", "up"]

class DeviceAdapter(Protocol):
    slot_id: str
    adapter_type: str

    async def start(self) -> None: ...
    async def stop(self) -> None: ...
    async def inject_touch(
        self,
        action: TouchAction,
        u: int,
        v: int,
        pointer_id: int = 0,
    ) -> None: ...
    def get_latest_frame_jpeg(self) -> bytes | None: ...
```

### 2.1 `WebMockAdapter`（内置网页假手机，Phase 1 必实现）
- 后端提供内置页面 `GET /mock-phone/{slot_id}` 和独立 WebSocket `WS /ws/mock-phone/{slot_id}`。
- **开箱即用**：后端自身同时内置一个轻量 PIL/纯 Python 渲染器（或由前端隐藏 iframe / 独立标签页运行 Canvas 假手机），确保即使只开主 3D 页面、不额外手动打开 8 个浏览器窗口，每台 `web_mock` 手机也立刻有清晰画面和实时触控轨迹反馈。
  - **推荐实现方式**：
    1. 后端维护每个 `web_mock` 槽位的状态（当前模式：`target_grid` 九宫格靶纸 或 `feed_scroll` 垂直信息流、最近 50 个触控点轨迹、点击命中计数、滚动偏移量 `scroll_y`）。
    2. 前端 3D 舞台里的 `PhoneSlotMesh` 直接用离屏 2D `<canvas>` 绘制该 `web_mock` 手机的高清白底 UI（靶纸十字线 + 实时红色触控点/蓝色滑动曲线，或可滑动的信息流卡片 + 点赞按钮），并把状态通过 `/ws/stage` 同步；同时仍然保留 `/mock-phone/{slot_id}` 独立网页，支持在浏览器新标签页里打开直接观测，并用 `PointerEvent` + `getCoalescedEvents()` 兼容后续评测。
    3. 这样零外部进程、零额外内存，8 台 `web_mock` 手机能以 60Hz 丝滑响应点击和滑动，且两台虚拟相机能直接拍到清晰锐利的屏幕内容。

### 2.2 `AndroidEmulatorAdapter`（预留扩展接口）
- 在 `adapters/android_stub.py` 中实现接口骨架和清晰的配置校验：
  - `adapter_type = "android_emulator"`，配置项支持 `adb_serial`、`scrcpy_port` 或 `grpc_endpoint`。
  - 明确注释并禁止调用 `adb shell input`；实际触控注入走连续坐标流协议（`scrcpy` control socket 或 Android Emulator gRPC `sendTouch`）。
  - Phase 1/2 若未启动外部模拟器进程，调用 `start()` 时优雅降级并输出明确日志，不影响主程序启动。

---

## 3. Cog 只读模型接口（HTTP `:8770`）

| 请求 | 响应 |
| :--- | :--- |
| `GET /api/cog/manifest` | HTTP 200。保留上游 JSON 字段并添加 `"available": true`。缺失或暂时无法解析时返回 `{"available": false, "parts": []}`。 |
| `GET /api/cog/assets/{filename}` | 仅提供导出根目录内的单个 `.glb` 文件，类型为 `model/gltf-binary`。非法文件名为 400，文件不存在或解析后越界为 404。 |

两种响应均使用 `Cache-Control: no-cache`。刷新页面后重新请求 v2.0.0 清单与模型。导出使用毫米和 Three.js Y 向上坐标。`slot.stations` 按 `slot_id` 确定固定底座，`clamp_kinematics` 以机身尺寸计算钳口的绝对局部位置。

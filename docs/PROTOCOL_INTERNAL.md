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
  "slots": [],
  "cameras": {}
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
- `slots_updated`：槽位增删改、连接状态或错误变化时广播全量 `slots`。它和 `world_init` 的每个槽位都带 `slot_index`、`adapter_type`、`adapter_target`、`adb_serial`、`adapter_connected`、`adapter_error`。状态先于首张 JPEG 发布。
- `camera_config_updated`：相机参数（`resolution`、`fps`、`fov_deg`）变更时通知前端。
- `capture_role`：双相机推流生产者角色切换时通知前端（`{"type": "capture_role", "active": true|false}`）。

### 1.2 前端 -> 后端（JSON 消息）

纯只读 3D 展示舞台不主动发送 JSON 控制指令。后端保留 `mock_mode_change` 分支以兼容外部 `weaver` 验收脚本（`acceptance.py`、`acceptance_phase2.py`、`brain_cases.py`）；机型变更经 HTTP `PATCH /api/slots/{slot_id}` 提交 `profile_id`，随后通过 `slots_updated` 广播。急停统一走 GRBL `:8761` 实时指令。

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
- **后端 -> 前端**：Android JPEG 用 `frame_kind = 2`，`channel_id = slot_index`。索引为 0 至 255 的通道号，配置中的工位按初始顺序分配，卸下后仍保留原通道。动态槽位使用空闲通道。不能用当前数组下标寻址。新连接先收 `world_init`，随后补发已连接槽位的缓存帧。
- `StageSocketClient` 将二进制数据直接交给 `LoomStage`。每个 `PhoneSlotMesh` 只保留一张正在解码的图和最新待解码图。更换来源或销毁时作废旧解码结果。屏幕 UV 铺满有效显示区，Canvas 使用 sRGB 和正常的 Y 翻转。主视图和双摄共用此网格，屏幕帧不经过 React 状态。
- 开始推送屏幕后，服务端为每个舞台连接单独排队发送 JSON 和 JPEG，保留消息顺序。队列达到 80 条或单次发送超过 1 秒时关闭慢连接，由浏览器重连获取最新快照。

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

### 2.2 `AndroidEmulatorAdapter`（Android Emulator gRPC）

- `adapters/_proto/` 内含 SDK `emulator/lib/emulator_controller.proto` 的兼容子集、生成的消息和精简异步客户端。运行时只依赖 `grpcio` 和 `protobuf`，无需 SDK 或编译器生成代码。
- 适配器连接已运行的模拟器。仅为本地回环地址查找 `avd/running/pid_*.ini`，按 `grpc.port` 和可选的 `port.serial` 匹配，读取 `grpc.token` 并附加 Bearer metadata。无 token 时发送空 metadata。连接失败按 0.25 至 5 秒退避，每次重连重新发现凭据。状态和日志不包含 token。
- `TouchRouter` 先依据物理位姿和边框求槽位像素。适配器读取主屏配置，单屏 AVD 不支持时使用未缩放截图尺寸。每轴使用 `clamp(round(u * display_w / slot_w), 0, display_w - 1)`，纵轴同理。运动循环只入队，后台在同一连接依序调用 `sendTouch`，保留采样折点和节奏。标识符使用原始 pointer ID，接触压力 100，直径字段 `touch_major/touch_minor` 均为 10，抬起压力 0。断开和切换会尝试释放所有触点，未确认的释放在重连后优先重试。
- `streamScreenshot` 按显示比例请求 540 × 1200 以内的 RGB 图像。动态画面以约 15 FPS 为上限，静态画面去重，无观看者时每秒探测一次。流不可用时以 `getScreenshot` 轮询，定期重试流。JPEG 质量 85，编码在工作线程执行。只有 Android 槽位创建这些后台任务。

---

## 3. Cog 只读模型接口（HTTP `:8770`）

| 请求 | 响应 |
| :--- | :--- |
| `GET /api/cog/manifest` | HTTP 200。保留上游 JSON 字段并添加 `"available": true`。缺失或暂时无法解析时返回 `{"available": false, "parts": []}`。 |
| `GET /api/cog/assets/{filename}` | 仅提供导出根目录内的单个 `.glb` 文件，类型为 `model/gltf-binary`。非法文件名为 400，文件不存在或解析后越界为 404。 |

两种响应均使用 `Cache-Control: no-cache`。刷新页面后重新请求 v2.0.0 清单与模型。导出使用毫米和 Three.js Y 向上坐标。`slot.stations` 按 `slot_id` 确定固定底座，`clamp_kinematics` 以机身尺寸计算钳口的绝对局部位置。

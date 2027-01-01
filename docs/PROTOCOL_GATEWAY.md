# 对外接口规范 (PROTOCOL_GATEWAY)

本文件定义 `virtual-loom-3d` 面向 `loom-gateway`（南向 `VirtualRackDriver`）与上层视觉模块（数据面直连）暴露的全部接口。字段和路径必须与 `loom-gateway` 的 `DRIVER_CONTRACT.md` 保持一致。

---

## 1. 虚拟 GRBL 运动协议（TCP `127.0.0.1:8761`）

### 1.1 连接与握手
- `loom-gateway`（内置 `loom_gateway.motion`）的 `GrblSerialTransport` 使用 `pyserial.serial_for_url("socket://127.0.0.1:8761")` 连接。
- TCP 连接建立后，服务端主动发送欢迎语：
  ```text
  Grbl 1.1h ['$' for help]\r\n
  ```
- 收到空行（`\r\n` 或 `\n`）时回复 `ok\r\n`（连续两行唤醒时正常清空不报错）。

### 1.2 支持的指令与耗时行为
每行文本指令以 `\n` 或 `\r\n` 结尾，忽略首尾空白与括号注释 `(...)` / 分号注释 `;...`：

| 指令 | 含义 | 物理仿真行为 | 正常响应 |
| :--- | :--- | :--- | :--- |
| `G21` / `G90` | 毫米单位 / 绝对坐标 | 校验模式并确认 | `ok\r\n` |
| `G0 X<x> Y<y>` | 高速空移 | 按 `machine.yaml` 的 `rapid_travel` 速度 60Hz 插补移动 | 到位后回 `ok\r\n` |
| `G1 X<x> Y<y> [F<f>]` | 进给移动 | 按指定 `F`（未给则复用上次 `F`）60Hz 插补移动 | 到位后回 `ok\r\n` |
| `G4 P<sec>` | 延时（单位：秒） | `P0` 表示等待当前插补清空；`P>0` 真实等待 `sec / time_scale` 秒 | 完成后回 `ok\r\n` |
| `M3 S<val>` | 电磁铁下压 | `S>0` 时经过 `engage_delay_ms` 才置 `z_down = True` 并检测触屏，`S0` 等效于 `M5` | 立即回 `ok\r\n` |
| `M5` | 电磁铁回弹 | 开始回弹时触发当前触控的 `up`，经过 `release_delay_ms` 才置 `z_down = False` | 立即回 `ok\r\n` |
| `M8` / `M9` | 兼容下压 / 抬起 | 立即切换 Z 轴和触控状态 | `ok\r\n` |
| `$H` | 虚拟回零 | 抬起 Z 轴并移动回 `home_position_mm` | `ok\r\n` |
| `$X` | 解锁报警 | 清除内部 `Alarm` 状态 | `ok\r\n` |
| 不支持的指令 | 未知 G-code | 不执行运动 | `error:20\r\n` |

电磁铁延时由 `machine.yaml` 的 `z_actuator` 配置，实际等待时间为配置值除以 `time_scale`，与后续指令并行计时。对于 `M3 → G4 吸合 → G4 停留 → M5 → G4 回弹`，接触从吸合到位持续到开始回弹。回弹期间 Z 轴仍上报下压位置，触控已结束。若将 `up` 延后到回弹到位，接触时间会额外增加一个回弹延时。

### 1.3 实时控制字符（无换行、立即生效）
在字节流中一经发现立刻处理，不等待当前运动结束：
- `!`（Feed Hold）：立即冻结当前插补，状态切为 `Hold`，取消待执行的 Z 轴切换并立即抬笔。
- `~`（Cycle Start）：解除 `Hold`，恢复插补。
- `\x18`（Soft Reset）：立刻中止当前所有运动和延时、强制 `z_down = False`、清除未执行缓冲、重发 `Grbl 1.1h ['$' for help]\r\n`。
- `?`（Status Report）：立即返回实时状态行，例如：
  ```text
  <Idle|MPos:56.000,100.000,0.000|FS:0,0>\r\n
  ```
  当 `z_down == True` 时 Z 坐标上报 `-5.000`，抬起时上报 `0.000`。

### 1.4 故障注入行为
- 若 `grbl_timeout_next == True`：收到下一条普通指令后消费该标记并故意不回复 `ok`（用于触发上层超时与急停）。
- 若 `grbl_alarm_after_lines` 设为正整数 `N`：计数到第 `N` 条指令时中止执行，置 `z_down = False`，进入 `Alarm` 状态并返回 `ALARM:1\r\n`；之后除 `$X` 和 `\x18` 外的指令均返回 `error:9\r\n`。

---

## 2. 槽位管理协议（`:8770/api/slots`）

为了同时兼容 `loom-gateway` 的 4 点标定格式和 3D 场景的几何位姿，槽位对象同时携带两套坐标，后端负责自动换算。

### 2.1 接口清单
| 方法与路径 | 说明 |
| :--- | :--- |
| `GET /api/slots` | 返回当前所有槽位列表 |
| `POST /api/slots` | 新增或覆盖槽位（同 `slot_id` 时返回 409 或按 `upsert` 语义更新，建议 `PUT/PATCH` 更新、`POST` 新增；为兼容 `SlotRegistryDriver.upsert_slot`，`PUT /api/slots/{slot_id}` 必须支持存在则更新、不存在则创建） |
| `PATCH /api/slots/{slot_id}` | 局部更新槽位尺寸、位姿、标定点或适配器 |
| `DELETE /api/slots/{slot_id}` | 删除槽位（不存在返回 404） |
| `GET /api/slots/export-phones-yaml` | 导出纯文本 `text/yaml`，格式与 `loom-gateway`（`loom_gateway.motion`）的 `config/phones.yaml` 100% 兼容 |

### 2.2 槽位数据结构与几何换算规则
```json
{
  "slot_id": "phone_01",
  "model_name": "iPhone 16 Pro",
  "profile_id": "iphone_16_pro",
  "station_mm": [44, 88],
  "bezel_mm": [1.44, 1.44, 1.44, 1.44],
  "adapter_type": "web_mock",
  "adapter_target": "internal://mock-phone/phone_01",
  "slot_index": 0,
  "adb_serial": null,
  "adapter_connected": true,
  "adapter_error": null,
  "physical_size_mm": [71.5, 149.6, 8.25],
  "screen_resolution": [1206, 2622],
  "pose": {
    "center_mm": [39.75, 99.2],
    "yaw_deg": 0.0
  },
  "safe_margin_mm": 2.0,
  "calibration_points": {
    "pixel": [[0, 0], [1206, 0], [1206, 2622], [0, 2622]],
    "physical_mm": [[5.44, 25.84], [74.06, 25.84], [74.06, 172.56], [5.44, 172.56]]
  },
  "pose_drifted": false
}
```

对已有槽位发送下列 `PATCH` 或仅含适配器字段的 `PUT` 可保留原机型和物理标定。

```json
{"adapter_type":"android_emulator","adapter_target":"grpc://127.0.0.1:8554","adb_serial":"emulator-5554"}
```

`adb_serial` 可省略。Android 目标默认为 `grpc://127.0.0.1:8554`，也接受 `host:port`。单独更新地址会重建连接。返回成功表示配置已应用，连接状态以 `GET /api/slots` 或舞台事件为准。`slot_index`、`adapter_connected` 与 `adapter_error` 为只读运行时字段。内置手机始终可用。用 `{"adapter_type":"web_mock","mock_mode":"target_grid"}` 或 `feed_scroll` 切回。导出的标定仍使用槽位档案分辨率。

**坐标系约定（必须前后端统一）**：
- 工作台物理坐标：原点 `(0, 0)` 在左上角（与 `loom-gateway` / `loom_gateway.motion` 默认 `phones.yaml` 一致），`+X` 向右，`+Y` 向下（对应屏幕 `v` 增大的方向）。
- 3D 视口映射：Three.js 中 `X_3d = x_mm`，`Z_3d = y_mm`，`Y_3d = 高度`（桌面为 `0`，向上为正）。这样俯视图直接和物理坐标系重合，不需要做镜像翻转。
- 四个角点顺序严格为：`[左上(0,0), 右上(W,0), 右下(W,H), 左下(0,H)]`。
- `PATCH /api/slots/{slot_id}` 可提交 `{"profile_id":"android_budget_67"}`。机身中心为 `station_mm + (W/2 − 40, 86 − H/2)`，切换机型时同步重算四角。
- `bezel_mm` 顺序为上、右、下、左。有效区中心相对机身偏移 `((左−右)/2, (上−下)/2)`，与有效区四角一同绕机身中心顺时针旋转 `yaw_deg`。触控反算使用同一有效区。
- 从四点反算时，以顶边求偏角，从质心扣除已旋转的显示区偏移，宽高加回边框。兼容网关的显式 `pose` 和 `pose_drifted` 字段。

---

## 3. 电源与散热协议（`:8770/api/power`）

| 方法与路径 | 请求 / 响应 |
| :--- | :--- |
| `GET /api/power` | 返回所有槽位的电源与温度字典及全局风扇转速。V1 无风扇，保留 `fan_rpm` 并默认返回 0 |
| `PATCH /api/power/{slot_id}` | 请求体 `{"charging": true}`，返回更新后的单槽位电源状态 |

`GET /api/power` 响应示例：
```json
{
  "fan_rpm": 0,
  "ambient_temp_c": 26.0,
  "slots": {
    "phone_01": {
      "slot_id": "phone_01",
      "charging": false,
      "battery_pct": 77.6,
      "temp_c": 31.2
    },
    "phone_02": {
      "slot_id": "phone_02",
      "charging": true,
      "battery_pct": 64.3,
      "temp_c": 34.5
    }
  }
}
```

---

## 4. 双虚拟相机协议（`:8770/api/cameras`）

| 方法与路径 | 说明 |
| :--- | :--- |
| `GET /api/cameras` | 返回相机信令列表（供 `loom-gateway` 的 `CameraProvider` 原样返回） |
| `GET /api/cameras/{cam_id}/snapshot.jpg` | 返回最新单帧 JPEG（`cam_id` 为 `sentry` 或 `hand`）。尚未收到任何前端帧时返回一张白底占位提示 JPEG（避免上层崩溃）并附带 `X-Loom-Frame-Placeholder: 1` |
| `GET /api/cameras/{cam_id}/stream.mjpg` | 标准 `multipart/x-mixed-replace; boundary=frame` MJPEG 视频流，OpenCV `cv2.VideoCapture` 可直接打开 |
| `PATCH /api/cameras/{cam_id}/config` | 动态修改 `resolution`、`fps`、`fov_deg`，并通过 `/ws/stage` 通知前端 Three.js 相机生效 |

`GET /api/cameras` 响应示例：
```json
{
  "cameras": [
    {
      "cam_id": "sentry",
      "role": "overhead_sentry",
      "resolution": [1280, 720],
      "snapshot_url": "http://127.0.0.1:8770/api/cameras/sentry/snapshot.jpg",
      "mjpeg_url": "http://127.0.0.1:8770/api/cameras/sentry/stream.mjpg"
    },
    {
      "cam_id": "hand",
      "role": "eye_in_hand",
      "resolution": [960, 540],
      "snapshot_url": "http://127.0.0.1:8770/api/cameras/hand/snapshot.jpg",
      "mjpeg_url": "http://127.0.0.1:8770/api/cameras/hand/stream.mjpg"
    }
  ]
}
```

`snapshot.jpg` 必带响应头：
```http
Content-Type: image/jpeg
Cache-Control: no-store
X-Loom-Frame-Id: 4082
X-Loom-Timestamp-Ms: 1765012345678
X-Loom-Gantry-Pos: 56.120,102.450,0
```
（`X-Loom-Gantry-Pos` 为 `x_mm,y_mm,z_down_int`，`0` 表示抬起，`1` 表示下压。）

---

## 5. 故障注入协议（`:8770/api/faults`）

| 方法与路径 | 说明 |
| :--- | :--- |
| `GET /api/faults` | 查看当前故障注入开关状态 |
| `POST /api/faults` | 更新故障开关配置（兼容 `loom-gateway` 的 `FaultDriver.configure_faults`） |

请求与响应体格式：
```json
{
  "grbl_timeout_next": false,
  "grbl_alarm_after_lines": null,
  "touch_drop_rate": 0.0
}
```
- `touch_drop_rate` 范围 `[0.0, 1.0]`，用于模拟硅胶头断触。

# 架构设计 (ARCHITECTURE)

## 1. 上下游关系

```text
             [weaver / loom-arena]
               │                   ▲
 (REST 控制 + WS 事件)         (数据面直连: MJPEG / Snapshot)
               ▼                   │
      ┌──────────────────────────┐ │
      │       loom-gateway       │ │
      │        (端口 8760)       │ │
      │ 内置 loom_gateway.motion │ │
      └────────┬─────────────────┘ │
               │ (VirtualRackDriver)
       ┌───────┴──────────────────────┐
       ▼ (GRBL TCP: 8761)             ▼ (REST 代理: 8770)
┌──────────────────────────────────────────────────────────┐
│                virtual-loom-3d (端口 8770 / 8761)          │
│                                                          │
│  [Python 守护进程: backend/]                              │
│  • GrblTcpServer (:8761)  -> 解析 G-code + 60Hz 插补引擎  │
│  • WorldState             -> 槽位真值 / 电源温度 / 故障开关│
│  • TouchRouter            -> 压头 (X,Y,Z) -> 槽位像素 (u,v)│
│  • CameraHub              -> 缓存抓帧，直出 JPEG / MJPEG  │
│  • DeviceAdapterManager   -> WebMock / AndroidEmulator   │
│                     ▲                                    │
│                     │ WebSocket /ws/stage (JSON + Binary)│
│                     ▼                                    │
│  [浏览器 3D 舞台: frontend/]                              │
│  • Three.js 场景引擎 (原生 TS 类，浅灰白棚，60Hz 渲染)     │
│  • 双虚拟相机离屏抓帧 (WebGLRenderTarget -> JPEG 回传)     │
│  • React 白底工程风只读顶栏与全屏视口                    │
└──────────────────────────────────────────────────────────┘
```

## 2. 后端并发与时钟模型

后端全部运行在单个 `asyncio` 事件循环（`uvicorn` + `FastAPI`）中，避免多线程锁竞争：

1. **虚拟 GRBL TCP 服务（`grbl_server.py`）**：
   - 使用 `asyncio.start_server` 监听 `127.0.0.1:8761`，在发送欢迎语前为每条连接开启 `TCP_NODELAY`。
   - 同一时间只允许一个主控制端连接（新连接接入时踢掉旧僵死连接或按配置拒绝）。
   - 逐字节/按行读取输入流：检测到实时字节 `!`、`~`、`\x18`、`?` 时不进命令队列，直接触发回调；普通 G-code 进指令执行协程。
2. **60Hz 仿真主循环（`app.py`、`grbl_server.py`）**：
   - `G0`、`G1`、`G4` 和电磁铁按 `time.perf_counter()` 实测时间差乘以 `time_scale` 推进。连续移动可抵消上一段的计时过冲和下一行的派发耗时。两者合计超过 15 ms 或下一段实际计划用时的一半时，新段从当前时刻重新计时。加速仿真为短段保留 2 ms 的定时器误差容限。独立停留从指令开始计时。
   - 主循环在下一帧、运动段结束或电磁铁到位时唤醒。Windows 使用单个较高优先级的专用线程等待可中断事件，仿真期间申请 1 ms 计时分辨率，退出时回收线程并释放申请。所有仿真状态仍由事件循环更新。
   - `TouchRouter` 在各次唤醒时更新命中坐标。同一次接触中，距上次 `down` 或 `move` 不足 5 ms 时跳过中间 `move`。`down` 和 `up` 立即发送，`up` 使用最后一次有效命中的坐标。
   - `state_tick` 按 `tick_hz` 广播，错过的帧跳过。电量和温度按实际经过时间约每秒更新一次，供 `GET /api/power` 读取。
3. **无阻塞相机缓存（`camera_hub.py`）**：
   - 收到前端通过 `/ws/stage` 发来的二进制 JPEG 帧后，更新内存里的 `latest_frame` 和 `asyncio.Condition`。
   - `/api/cameras/{cam_id}/snapshot.jpg` 直接读最新缓存；`stream.mjpg` 等待新帧通知并按客户端消费速度推送，慢客户端自动丢中间帧，不反压主循环。
4. **Android 模拟器（按槽位启用）**：
   - 每个连接使用独立的触控发送任务和屏幕采集任务。后台以 `grpc.aio` 维护连接，JPEG 编码交给工作线程。触控按序发送，截图只保留最新变化。连接中断时清空积压的动作并重连。
   - 槽位的配置写入、适配器替换和连接状态通知串行处理。运行时状态通过 `slots_updated` 广播，屏幕图像经 `frame_kind=2` 直接更新场景。

## 3. 前端分层设计

前端强行把 **3D 渲染层** 和 **React UI 层** 切开：

- **`src/scene/`（纯原生 Three.js，零 React 依赖）**：
  - `LoomStage.ts`：管理 `WebGLRenderer`、主视口 `OrbitControls`、灯光和独立于 React 的逐帧场景更新。
  - `GantryBuilder.ts`：根据 `machine.yaml` 参数生成 2020 铝型材外框、Y 轴横梁、X 轴滑块、Z 轴压头与运动尾迹线。
  - `PhoneSlotMesh.ts`：生成单台手机的机身、屏幕网格、边框与切口和视频/画布贴图（`CanvasTexture`）。
  - `CogOverlayManager.ts` 并行读取 v2 GLB。机架、滑车与固定工位各有独立父节点。手机与活动钳口是同级节点，共用工位局部坐标。`CogHardware.ts` 依据装配面安装标准件，多个实例共享几何与描边。
  - `CableHarnessManager.ts` 按 `wiring` 的参考位姿、切点和运动系数生成折返扁线。滑动时只改预分配的顶点坐标。电机和哨兵线固定，手机换型时按实际底口调整充电线。所有线束都在双相机可见的第 0 层。
  - `OpenElectronics.ts` 以挂架为父节点布置上下两层电控模组。`CoreXY.ts` 从 `drivetrain` 读取轴心、导轨长度和带平面，校验打印角座位置及轮组规格。
  - `VirtualCameraRig.ts`：管理 `sentry` 和 `hand` 两台离屏渲染相机，按配置 FPS 渲染到离屏目标、压缩为 JPEG 并经 WebSocket 发回后端。
- **`src/components/`（极简白底只读 React 组件）**：
  - `TopBar.tsx`：高度 44px，纯只读展示 `WS` / `GRBL :8761` 连接状态与龙门实时坐标 / 命中槽位。
  - `StageViewport.tsx`：全屏挂载 `<div ref>` 容器，把 `LoomStage` 实例化进去，并提供左下角 4 个纯观看控件。
- **`src/services/stageSocket.ts`**：封装 `/ws/stage` 的断线重连、JSON 收发与二进制相机帧打包发送。

## 4. 仓库目录蓝图

```text
virtual-loom-3d/
├── README.md
├── AGENT.md
├── ANTIGRAVITY_PROMPT.md
├── .gitignore
├── config/
│   ├── device_profiles.yaml
│   ├── virtual_rack.yaml
│   └── machine.yaml
├── docs/
│   ├── SPEC.md
│   ├── ARCHITECTURE.md
│   ├── PROTOCOL_GATEWAY.md
│   ├── PROTOCOL_INTERNAL.md
│   ├── UI_DESIGN.md
│   ├── DEV_PLAN.md
│   └── TESTING_AND_ACCEPTANCE.md
├── backend/
│   ├── pyproject.toml
│   ├── src/virtual_loom/
│   │   ├── __init__.py
│   │   ├── config.py             # YAML 加载与校验
│   │   ├── schemas.py            # Pydantic 数据模型
│   │   ├── geometry.py           # 槽位 4 角点 <-> (center, yaw, size) 互转与触控反算
│   │   ├── world.py              # 全局物理真值、电源/温升状态机、故障开关
│   │   ├── grbl_server.py        # TCP :8761 虚拟 GRBL 解析与 60Hz 插补
│   │   ├── touch_router.py       # 压头坐标 -> 槽位命中判定与 DOWN/MOVE/UP 状态机
│   │   ├── camera_hub.py         # 双虚拟相机帧缓存与 MJPEG 分发
│   │   ├── stage_bus.py          # /ws/stage 广播与二进制帧解析
│   │   ├── adapters/
│   │   │   ├── __init__.py
│   │   │   ├── base.py           # DeviceAdapter Protocol
│   │   │   ├── web_mock.py       # 内置 HTML Canvas 假手机适配器
│   │   │   ├── android_stub.py   # Android Emulator gRPC 会话、触控和重连
│   │   │   ├── emulator_auth.py  # 本机模拟器 Bearer 发现
│   │   │   ├── emulator_screen.py # 读取屏幕尺寸、采图与 JPEG 编码
│   │   │   └── _proto/           # 精简 SDK 消息及控制器客户端
│   │   ├── routes/
│   │   │   ├── __init__.py
│   │   │   ├── slots.py
│   │   │   ├── power.py
│   │   │   ├── cameras.py
│   │   │   ├── cog.py             # 可选的实装件清单和 GLB，只读
│   │   │   ├── faults.py
│   │   │   ├── stage_ws.py
│   │   │   └── mock_phone.py     # 托管假手机 HTML/JS 页面与 /ws/mock-phone/{slot_id}
│   │   ├── app.py                # FastAPI 应用工厂 + lifespan
│   │   └── cli.py                # virtual-loom serve / validate-config
│   └── tests/
│       ├── __init__.py
│       ├── test_geometry.py
│       ├── test_grbl_server.py
│       ├── test_touch_router.py
│       ├── test_gateway_api.py
│       ├── test_camera_hub.py
│       └── test_web_mock_e2e.py
└── frontend/
    ├── package.json
    ├── tsconfig.json
    ├── vite.config.ts
    ├── index.html
    └── src/
        ├── main.tsx
        ├── App.tsx
        ├── styles/
        │   └── tokens.css        # 白底黑字设计变量
        ├── types/
        │   └── protocol.ts
        ├── services/
        │   └── stageSocket.ts
        ├── scene/
        │   ├── LoomStage.ts
        │   ├── GantryBuilder.ts
        │   ├── CogOverlayManager.ts
        │   ├── CogHardware.ts
        │   ├── CableHarnessManager.ts
        │   ├── OpenElectronics.ts
        │   ├── PhoneSlotMesh.ts
        │   └── VirtualCameraRig.ts
        └── components/
            ├── TopBar.tsx
            └── StageViewport.tsx
```

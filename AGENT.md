# AGENT.md

本文件是本仓库给 CodingAgent 的最高优先级工作规范。写任何代码前必须先读完本文件。

## 1. 先读哪些文档

按以下顺序读取规范，文档之间有冲突时以接口协议和本文件为准：

1. `AGENT.md`（本文件）
2. `docs/SPEC.md`（功能边界）
3. `docs/ARCHITECTURE.md`（代码结构与运行模型）
4. `docs/PROTOCOL_GATEWAY.md`（对齐 `loom-gateway` 的外部协议）
5. `docs/PROTOCOL_INTERNAL.md`（前后端 WebSocket 与设备适配器协议）
6. `docs/UI_DESIGN.md`（白底黑字视觉规范）
7. `docs/DEV_PLAN.md` 与 `docs/TESTING_AND_ACCEPTANCE.md`（开发顺序和验收标准）

## 2. 生态位置与跨仓只读边界

本地 Loom 生态由 7 个活跃仓库组成：`loom-workspace`、`weaver`、`loom-gateway`、`virtual-loom-3d`、`magic-cloth`、`loom-arena`、`loom-cog`（`loom-motion` 已并入 `loom_gateway.motion`，`loom-eval` 已由 `loom-arena` 替代）。

- **跨仓只读边界**：在 `virtual-loom-3d` 任务中，所有同级兄弟仓库（`loom-gateway`、`weaver`、`magic-cloth`、`loom-arena`、`loom-cog`、`loom-workspace`）默认**只读**。未经用户明确授权，严禁修改任何兄弟仓库源码。
- **严禁触碰禁区**：绝不读取、修改或提交 `C:\repo\loom-workspace\temp.md`，也不得修改 `C:\repo\loom-eval`。
- **保护共享 `node_modules`**：严禁删除或破坏 `frontend/node_modules`（`loom-cog` 的 `scripts/smoke_consumer.cjs` 直接依赖该目录）。
- **绕过本地代理**：脚本或测试访问 `127.0.0.1:*` 时必须绕过 `HTTP_PROXY`/`HTTPS_PROXY`（如 `httpx` 使用 `trust_env=False`、`NO_PROXY=127.0.0.1,localhost`）。

## 3. 不可触碰的工程红线

### 架构与边界红线
1. **不写业务逻辑**：不要在本仓库实现动作规划、贝塞尔轨迹、拟人化采样、OCR 或养号排班。只收 G-code 并按物理速度执行。
2. **端口写死对齐网关**：默认后端 HTTP/WS 为 `8770`，虚拟 GRBL TCP 为 `8761`。不要占用 `8760`（那是 `loom-gateway` 的端口）。
3. **物理真值与网关标定分离**：前端鼠标拖歪手机只修改 `virtual-loom-3d` 内部的物理位姿，严禁自动向 `loom-gateway` 推送更新。只有用户主动点“导出/同步”或外部调用 `PATCH /api/slots/{slot_id}` 时才对齐。
4. **禁止 `adb shell input`**：安卓模拟器适配器只能走连续流式通道（Emulator gRPC 等），禁止拼装 `adb shell input tap/swipe`。

### 前端性能与视觉红线
5. **白底黑字，严禁赛博朋克风**：
   - 只做浅色模式（Light Mode Only），不加暗色模式开关。
   - 严禁使用黑底/深蓝背景、荧光绿/霓虹青高亮、发光阴影（glow）、毛玻璃（`backdrop-filter`）、扫描线或粒子效果。
   - Three.js 画布背景必须是浅灰白 `#F3F4F6`，严禁黑色背景和 `UnrealBloomPass`。
   - 前端保持纯只读 3D 展示舞台（仅 `TopBar` 与左下角视角工具条），无右侧控制栏或双相机悬浮窗。
6. **Three.js 与 React 严格解耦**：
   - 3D 场景封装在独立的原生 TypeScript 类（`frontend/src/scene/`）中，不要引入 `@react-three/fiber`。
   - 60Hz 的 `state_tick` 直接喂给 Three.js 场景实例更新网格坐标，严禁每帧 `setState` 触发 React 整树重渲染。顶栏坐标显示通过节流（10~15Hz）或直接更新 DOM ref 实现。
7. **数字不抖动**：所有实时跳动的坐标、耗时、G-code 行号、像素 `(u, v)` 必须使用等宽字体并加 `font-variant-numeric: tabular-nums`。

### 后端质量红线
8. **Python 后端严格类型与检查**：所有后端代码必须通过 `ruff check src tests` 和 `mypy src`（strict 模式）。
9. **GRBL 实时指令不排队**：虚拟 GRBL 收到 `!`（暂停）和 `\x18`（软复位）时，必须立刻中断正在进行的插补运动并抬起 Z 轴，不能等当前 `G1` 或 `G4` 睡完再处理。

## 4. 关键模块分布

- **后端（`backend/src/virtual_loom/`）**：
  - 核心引擎：`app.py`、`cli.py`、`config.py`、`schemas.py`、`geometry.py`、`world.py`、`grbl_server.py`、`touch_router.py`、`camera_hub.py`、`stage_bus.py`
  - 路由（`routes/`）：`slots.py`、`power.py`、`cameras.py`、`cog.py`（只读挂载 `loom-cog` `dist/twin` 清单与 GLB）、`faults.py`、`stage_ws.py`、`mock_phone.py`
  - 适配器（`adapters/`）：`base.py`、`web_mock.py`（`WebMockAdapter`）、`magic_cloth.py`（`MagicClothAdapter`）、`android_stub.py` + `emulator_auth.py` + `emulator_screen.py` + `_proto/`（`AndroidEmulatorAdapter`）
- **前端（`frontend/src/`）**：
  - 原生 Three.js（`scene/`）：`LoomStage.ts`、`GantryBuilder.ts`、`Frame.ts`、`CoreXY.ts`、`Toolhead.ts`、`Studio.ts`、`PhoneSlotMesh.ts`、`VirtualCameraRig.ts`、`CogOverlayManager.ts`、`CogHardware.ts`、`ViseHardware.ts`、`CableHarnessManager.ts`、`OpenElectronics.ts`、`Hardware.ts`
  - 只读 React 壳（`components/`）：`TopBar.tsx`、`StageViewport.tsx`
  - 通信与样式：`services/stageSocket.ts`、`types/protocol.ts`、`styles/tokens.css`、`styles/global.css`

## 5. Windows 原生 PowerShell 工具链与验证命令

统一在 Windows 原生 `pwsh` 下执行（不要切换 WSL）：

```powershell
# 后端门禁（在 C:\repo\virtual-loom-3d\backend 执行）
C:\repo\virtual-loom-3d\backend\.venv\Scripts\ruff.exe check src tests
C:\repo\virtual-loom-3d\backend\.venv\Scripts\mypy.exe src
C:\repo\virtual-loom-3d\backend\.venv\Scripts\virtual-loom.exe validate-config --config ..\config\virtual_rack.yaml
C:\repo\virtual-loom-3d\backend\.venv\Scripts\virtual-loom.exe validate-config --preset matrix_8
C:\repo\virtual-loom-3d\backend\.venv\Scripts\pytest.exe -v --cov=virtual_loom

# 前端门禁（在 C:\repo\virtual-loom-3d 执行）
npm --prefix frontend run typecheck
npm --prefix frontend test
npm --prefix frontend run build
```

## 6. 工作流要求

- 新功能或里程碑按 `docs/DEV_PLAN.md` 规范推进；修改完成后立即跑通上述后端与前端全套命令，确认全绿。
- 不要为了图省事跳过 `mypy`、注释掉失败测试，或者写假数据糊弄前端渲染。
- 如果改了接口字段或配置结构，必须同步更新 `docs/` 下对应文档，保证代码和文档一致。

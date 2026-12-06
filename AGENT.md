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

## 2. 不可触碰的工程红线

### 架构与边界红线
1. **不写业务逻辑**：不要在本仓库实现动作规划、贝塞尔轨迹、拟人化采样、OCR 或养号排班。只收 G-code 并按物理速度执行。
2. **端口写死对齐网关**：默认后端 HTTP/WS 为 `8770`，虚拟 GRBL TCP 为 `8761`。不要占用 `8760`（那是 `loom-gateway` 的端口）。
3. **物理真值与网关标定分离**：前端鼠标拖歪手机只修改 `virtual-loom-3d` 内部的物理位姿，严禁自动向 `loom-gateway` 推送更新。只有用户主动点“导出/同步”或外部调用 `PATCH /api/slots/{slot_id}` 时才对齐。
4. **禁止 `adb shell input`**：安卓模拟器适配器只能走连续流式通道（`scrcpy` / Emulator gRPC 等），禁止拼装 `adb shell input tap/swipe`。

### 前端性能与视觉红线
5. **白底黑字，严禁赛博朋克风**：
   - 只做浅色模式（Light Mode Only），不加暗色模式开关。
   - 严禁使用黑底/深蓝背景、荧光绿/霓虹青高亮、发光阴影（glow）、毛玻璃（`backdrop-filter`）、扫描线或粒子效果。
   - Three.js 画布背景必须是浅灰白 `#F3F4F6`，严禁黑色背景和 `UnrealBloomPass`。
6. **Three.js 与 React 严格解耦**：
   - 3D 场景封装在独立的原生 TypeScript 类（`frontend/src/scene/`）中，不要引入 `@react-three/fiber`。
   - 60Hz 的 `state_tick` 直接喂给 Three.js 场景实例更新网格坐标，严禁每帧 `setState` 触发 React 整树重渲染。顶栏坐标显示通过节流（10~15Hz）或直接更新 DOM ref 实现。
7. **数字不抖动**：所有实时跳动的坐标、耗时、G-code 行号、像素 `(u, v)` 必须使用等宽字体并加 `font-variant-numeric: tabular-nums`。

### 后端质量红线
8. **Python 后端严格类型与检查**：所有后端代码必须通过 `ruff check src tests` 和 `mypy src`（strict 模式）。
9. **GRBL 实时指令不排队**：虚拟 GRBL 收到 `!`（暂停）和 `\x18`（软复位）时，必须立刻中断正在进行的插补运动并抬起 Z 轴，不能等当前 `G1` 或 `G4` 睡完再处理。

## 3. 工作流要求

- 严格按 `docs/DEV_PLAN.md` 中的 Milestone 0 → Milestone 5 顺序推进。
- 每完成一个 Milestone，立刻补齐对应测试并在终端跑一遍检查命令，确认全绿再往下走。
- 不要为了图省事跳过 `mypy`、注释掉失败测试，或者写假数据糊弄前端渲染。
- 如果改了接口字段，必须同步更新 `docs/` 下对应文档，保证代码和文档一致。

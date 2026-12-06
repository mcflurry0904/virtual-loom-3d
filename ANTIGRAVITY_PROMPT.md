请作为资深全栈与 Three.js 图形工程师，从零实现当前仓库 `virtual-loom-3d`。

### 第一步：先通读仓库规范
动手写任何代码前，请按顺序完整阅读以下文档（它们按职责拆开，互相配合）：
1. `AGENT.md`（最高优先级规则和红线）
2. `docs/SPEC.md`（功能范围与边界）
3. `docs/ARCHITECTURE.md`（前后端结构与并发模型）
4. `docs/PROTOCOL_GATEWAY.md`（对齐 `loom-gateway` 的 `:8761` GRBL 与 `:8770` REST/相机接口）
5. `docs/PROTOCOL_INTERNAL.md`（`/ws/stage` 二进制协议与 `DeviceAdapter`）
6. `docs/UI_DESIGN.md`（白底黑字 CAD 工程风视觉规范）
7. `docs/DEV_PLAN.md` 与 `docs/TESTING_AND_ACCEPTANCE.md`（开发顺序与验收标准）
8. 配置文件：`config/virtual_rack.yaml`、`config/machine.yaml`、`backend/pyproject.toml`、`frontend/package.json`

### 第二步：严格按节奏执行
1. **严格按 `docs/DEV_PLAN.md` 的 Milestone 0 → Milestone 5 顺序逐步落地**，每完成一个 Milestone 立刻补齐对应测试并在终端执行检查，全部通过后再进下一步。
2. **特别强调 5 条不可违背的红线**：
   - **视觉风格（硬要求）**：严格遵守 `docs/UI_DESIGN.md`，整套页面必须是白底黑字的极简工程风，Three.js 视口背景必须是浅灰白 `#F3F4F6`。禁止深色模式、禁止黑底、禁止荧光绿/霓虹色、禁止发光阴影（glow）、禁止毛玻璃（`backdrop-filter`）和任何赛博朋克元素。
   - **Three.js 与 React 隔离**：3D 场景必须写在原生 TypeScript 类（`frontend/src/scene/`）里，不要用 `@react-three/fiber`；60Hz 的 `state_tick` 直接更新 Three.js 物体，严禁每帧触发 React 重渲染。
   - **端口严格错开**：后端 HTTP/WS 默认 `8770`，虚拟 GRBL TCP 默认 `8761`（不要占 `8760`）。
   - **物理真值与网关标定分离**：前端鼠标拖歪手机只改 `virtual-loom-3d` 内部物理真值并标记 `pose_drifted = true`，不要自动去调网关接口改标定。
   - **GRBL 实时指令不排队**：收到 `!` 或 `\x18` 必须立刻打断当前运动并抬起 Z 轴。
3. **内置假手机开箱即用**：`web_mock` 槽位在 3D 屏幕贴图上默认直接渲染高清白底靶纸/信息流（并实时画出压头落点与滑动路径），确保不用装安卓模拟器也能完整跑通“发 G-code -> 3D 龙门移动 -> 压头触控 -> 屏幕变化 -> 双虚拟相机抓图输出”全链路。

### 第三步：最终验收与汇报
全部 Milestone 完成后，依次在终端跑完并确认全部通过：
- 后端：`ruff check src tests`、`mypy src`、`pytest -v --cov=virtual_loom --cov-report=term-missing`、`virtual-loom validate-config --config ../config/virtual_rack.yaml`
- 前端：`npm run typecheck`、`npm run build`

最后给我一份简明汇报：每个 Milestone 的完成情况、前后端测试与构建结果、以及运行本地服务的启动命令。现在请先读取规范文档，然后开始 Milestone 0。

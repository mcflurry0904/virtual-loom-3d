# 分阶段开发计划 (DEV_PLAN)

严格按以下 6 个 Milestone 顺序推进。每完成一个 Milestone，立刻补齐测试并跑通静态检查和单测，全部通过后再进下一步。

## Milestone 0：后端基础骨架、配置加载与几何换算
- 实现 `backend/src/virtual_loom/config.py`、`schemas.py`、`geometry.py`。
- `geometry.py` 必须完成：
  - `(center_mm, yaw_deg, physical_size_mm)` -> 4 角点 `physical_mm` 换算。
  - 4 角点 `physical_mm` -> `(center_mm, yaw_deg, width_mm, height_mm)` 反算。
  - 物理点 `(x_mm, y_mm)` -> 旋转槽位局部像素 `(u, v)` 命中判定与反算。
- 验收：`pytest backend/tests/test_geometry.py`、`ruff check src tests`、`mypy src` 全绿。

## Milestone 1：虚拟 GRBL TCP 引擎与 60Hz 插补 + 触控路由
- 实现 `world.py`、`grbl_server.py`、`touch_router.py`、`adapters/base.py`、`adapters/web_mock.py`、`adapters/android_stub.py`。
- 验证内容：
  - TCP `:8761` 启动握手、`G0`/`G1`/`G4`/`M3`/`M5`/`$H` 耗时插补和 `ok` 回复。
  - `!`、`\x18`、`?` 实时无阻塞响应。
  - 故障注入（超时、第 N 行 `ALARM:1`、断触率）。
  - 压头按下移动时 `TouchRouter` 准确发出 `down` -> `move` -> `up`，离开边界不粘手。
- 验收：`pytest backend/tests/test_grbl_server.py backend/tests/test_touch_router.py` 全绿。

## Milestone 2：后端 REST API、相机缓存中心与 `/ws/stage` 总线
- 实现 `camera_hub.py`、`stage_bus.py`、全部 `routes/*.py`、`app.py`、`cli.py`。
- 验证内容：
  - `/api/slots`（含 `PUT` upsert 与 `/export-phones-yaml`）、`/api/power`、`/api/cameras`（含 `snapshot.jpg`、`stream.mjpg` 与 `X-Loom-Gantry-Pos` 头）、`/api/faults`。
  - `/ws/stage` 首次连接推送 `world_init`、60Hz 推送 `state_tick`、接收 `slot_pose_dragged`（只改物理真值，置 `pose_drifted=true`）、接收 20B 帧头二进制 JPEG 并更新 `CameraHub`。
  - `/mock-phone/{slot_id}` 独立假手机页面可访问并可实时响应触控。
- 验收：`pytest backend/tests/` 全部通过，`ruff` 和 `mypy` 0 报错。

## Milestone 3：前端白底工程风骨架与原生 Three.js 参数化机架
- 搭建 `frontend/` 的 CSS 变量（`tokens.css`）、`TopBar`、`StageViewport`、`RightSidebar`、`api.ts`、`stageSocket.ts`。
- 实现 `LoomStage.ts`、`GantryBuilder.ts`、`PhoneSlotMesh.ts`：
  - 浅灰白背景 `#F3F4F6`、400x400 mm 刻度网格、2020 铝型材龙门架、可移动横梁与滑块、变色 Z 轴压头、虚实轨迹尾迹。
  - 按后端 `world_init` 动态生成手机网格，并用离屏 2D Canvas 绘制白底靶纸 / 信息流贴图，实时反映触控落点和滑动轨迹。
- 验收：`npm run typecheck` 和 `npm run build` 0 报错；打开浏览器连接后端后，通过测试脚本发 G-code 能看见 3D 龙门按真实速度飞向手机并点出红色落点/蓝色弧线。

## Milestone 4：双虚拟相机离屏抓帧、视口拖歪手机与全部侧边栏 Tab
- 实现 `VirtualCameraRig.ts`：配置 `sentry` 和 `hand` 两台 `PerspectiveCamera`，离屏渲染为 JPEG，打包 20 字节二进制帧头通过 `/ws/stage` 发给后端。
- 实现视口内直接鼠标拖拽手机平移/旋转，发送 `slot_pose_dragged` 并标出“已偏离标定”。
- 补齐 4 个侧边栏 Tab（槽位增删改 + 导出 YAML、G-code 实时日志、电源温度控制、故障注入开关）和右上角 `CameraPreviewDock`。
- 验收：用 `curl` 访问 `http://127.0.0.1:8770/api/cameras/sentry/snapshot.jpg` 和 `hand/snapshot.jpg` 能拿到真实的 3D 场景渲染图，且响应头带有 `X-Loom-Gantry-Pos`。

## Milestone 5：全量联调与收尾验收
- 跑通完整自动化测试集与前端构建检查。
- 编写一个端到端冒烟脚本（连接 `:8761` 发送一次点击和一次贝塞尔滑动 G-code），验证后端日志、触控回调、3D 渲染和相机快照全链路正常。
- 逐项核对 `docs/TESTING_AND_ACCEPTANCE.md` 和 `docs/UI_DESIGN.md` 后汇报结果。

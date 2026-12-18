# 测试策略与验收标准 (TESTING_AND_ACCEPTANCE)

## 1. 后端自动化测试清单

测试放在 `backend/tests/`，所有测试必须能在无浏览器、无真实硬件、无外部安卓模拟器的环境下独立跑通（可通过将 `time_scale` 调高加速耗时测试）。

| 测试文件 | 核心验证点 |
| :--- | :--- |
| `test_geometry.py` | 0°、15°、-30°、90° 旋转下 4 角点与 `(center, yaw, size)` 双向互转精度 `< 1e-4 mm`；压头落点反算 `(u, v)` 准确性；边界外点正确判为未命中 |
| `test_grbl_server.py` | TCP 握手返回 `Grbl 1.1h`；`G0`/`G1`/`G4` 按速度和 `time_scale` 推进坐标并回 `ok`；`M3`/`M5` 切换 `z_down`；运动中途发 `!` 和 `\x18` 能在 `< 100ms` 内中断并抬笔；`?` 返回正确 `MPos`；超时故障注入和第 N 行 `ALARM:1` 故障注入生效 |
| `test_touch_router.py` | 压头在槽位上按下 -> 移动 -> 抬起严格产出 `down -> move... -> up`；按下期间移出手机边界立即补发 `up` 不粘手；旋转 15° 后按物理真值准确命中；`touch_drop_rate = 1.0` 时丢弃触控事件 |
| `test_gateway_api.py` | `/api/slots` 增删改查与 `PUT` upsert；`/api/slots/export-phones-yaml` 输出合法 YAML 且包含 4 点标定；`/api/power` 通断电切换；`/api/faults` 配置生效；`/api/cameras` 返回合法信令 URL |
| `test_camera_hub.py` | 通过 `/ws/stage` 传入 20B 帧头 + JPEG 二进制帧后，`GET /api/cameras/sentry/snapshot.jpg` 返回相同字节且响应头包含 `X-Loom-Frame-Id`、`X-Loom-Timestamp-Ms`、`X-Loom-Gantry-Pos`；`stream.mjpg` 能连续吐出 multipart 帧 |
| `test_web_mock_e2e.py` | 通过真实本地 TCP socket 发送一组点击与滑动 G-code，验证 `WebMockAdapter` 收到完整的连续触控事件，且事件坐标准确落在目标手机像素上 |

## 2. 验收命令与门禁

所有代码完成后，必须在终端运行以下命令并确认退出码均为 `0`：

### 后端门禁
```bash
cd backend
ruff check src tests
mypy src
pytest -v --cov=virtual_loom --cov-report=term-missing
virtual-loom validate-config --config ../config/virtual_rack.yaml
```
- 后端核心模块（`geometry.py`、`grbl_server.py`、`touch_router.py`、`camera_hub.py`）行覆盖率 `>= 85%`。

### 前端门禁
```bash
cd frontend
npm run typecheck
npm test
npm run build
```

## 3. 人工视觉与交互验收清单

启动前后端后，在浏览器打开 `http://127.0.0.1:5173` 核对以下 6 项：

1. **视觉合规检查**：整页为白底黑字，Three.js 视口为浅灰白 `#F3F4F6`，无黑底、无荧光绿、无发光特效、无毛玻璃、无深色模式开关。
2. **坐标数字稳定**：龙门移动时，顶栏 `X/Y` 数值等宽不抖动，帧率流畅不卡顿。
3. **运动与触控闭环**：向 `127.0.0.1:8761` 发送一次点击和一次滑动 G-code，3D 龙门按速度移动、压头下压变红、轨迹尾迹区分虚实线、手机屏幕贴图上立刻出现落点与滑动路径。
4. **拖歪偏角隔离**：开启“允许拖歪手机”并用鼠标旋转 `phone_01`，界面标出“已偏离标定”；再次点击同一物理坐标时，触控落点随新角度真实偏移。
5. **双虚拟相机可用**：展开右上角双相机预览，能同时看到俯视全貌（`sentry`）和随压头移动的近景画面（`hand`）；浏览器直接打开 `http://127.0.0.1:8770/api/cameras/sentry/snapshot.jpg` 和 `hand/snapshot.jpg` 均能看到清晰 3D 截图。
6. **故障注入可复现**：在右侧“故障”Tab 勾选“下一次超时”或设置“第 3 行 ALARM:1”，日志栏能立刻看到对应异常状态。

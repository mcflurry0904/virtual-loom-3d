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
| `test_profiles.py` | 固定工位换算、非对称边框触控、机型切换和导出 |
| `test_cog_routes.py` | 清单和模型只读、配置优先级、自动发现、缺失降级、热重读、后缀与解析路径边界 |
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
4. **换机**。依次选择四种机型，底座固定，X、Y 钳口随宽长调整。`phone_02` 的默认显示区中心为 (146.25, 87.7) mm，映射到 (360, 800) px。
5. **双虚拟相机可用**：浏览器直接打开 `http://127.0.0.1:8770/api/cameras/sentry/snapshot.jpg` 和 `hand/snapshot.jpg` 均能看到清晰 3D 截图且不含 `X-Loom-Frame-Placeholder: 1`。
6. **故障注入可复现**：通过 `POST /api/faults` 勾选“下一次超时”或设置“第 3 行 ALARM:1”，GRBL TCP 客户端可稳定复现对应异常状态。

将 `virtual-loom serve` 指向含 `wiring` 与 `drivetrain` 的清单 v2.0.0，打开 `:8770`。核对 15 个 GLB 的 11 个机架、4 个滑车和 24 个虎钳实例。手眼支架下翻边最低点高 88 mm，托盘主安装面高 105.6 mm，四根隔柱下端贴合高 101.6 mm 的 PCB 顶面。无导出时在 `frontend/` 运行 `npm test` 可验证装配变换及资源释放。

1. 龙门分别移至 (400, 0)、(200, 200) 和行程四角。核对右端随动扣始终位于 [431, 110, Y − 44]，两段扁线平滑折返，固定尾端停在锁线鼻。
2. 从「底盘布线」和「开放电控」检查八根充电线穿槽、两根电机线与哨兵线沿型材汇入挂架。换机后插头跟随底口。
3. 从双路 `snapshot.jpg` 检查递增帧号与实际位姿。停车时八块亮屏完整，作业位保留横梁的真实遮挡，手眼镜头可见压头与屏幕。
4. 分别卸下和换装手机。两个活动钳口各有一颗 M4×12 内六角锁紧螺钉，全松时相对钳口上升 0.7 mm，平垫与方颈 T 母只随钳口平移。底座的两组沉头螺钉、平垫和螺母保持固定。

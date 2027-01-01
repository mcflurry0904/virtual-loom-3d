# virtual-loom-3d

Loom 硬件工作站的 3D 虚拟替身。它模拟一台 400×400 mm 的 CoreXY 龙门架、Z 轴触控压头、底部八机矩阵托盘和两台虚拟相机，用来在没有真机架时联调 `loom-gateway`（含内置 `loom_gateway.motion`）、`weaver`、`loom-arena` 和 `loom-cog`。

在整套系统里，`virtual-loom-3d` 只模拟物理世界本身：

- 接收 `loom-gateway`（内置 `loom_gateway.motion`）发来的 GRBL G-code，按真实速度算耗时，驱动 3D 龙门移动。
- 压头按下时，按手机在 3D 托盘上的实际位置算出屏幕像素 `(u, v)`，把触控事件发给对应的内置假手机、Magic Cloth Provider 或安卓模拟器。
- 把手机实时画面贴回 3D 屏幕，同时用两台虚拟相机抓图，通过 HTTP / MJPEG 输出给上层视觉模块。

所有动作规划、防撞检查、`trace_id` 追踪和多机柜调度都由 `loom-gateway` 负责，本项目不重复造轮子。

## 默认端口

| 服务 | 默认地址 | 用途 |
| :--- | :--- | :--- |
| 后端 HTTP / WS | `http://127.0.0.1:8770` | 对接 `loom-gateway` 的控制代理、直出双相机图像、前端 `/ws/stage` 总线、内置假手机页面 |
| 虚拟 GRBL TCP | `127.0.0.1:8761` | 供 `pyserial` 通过 `socket://127.0.0.1:8761` 直连 |
| 前端开发服务器 | `http://127.0.0.1:5173` | Vite + React + Three.js 纯只读 3D 展示舞台（代理 `/api` 和 `/ws` 到 `8770`） |

## 快速启动（Windows PowerShell）

日常联调建议直接用 `loom-workspace` 一键拉起全栈；需要单独启动本仓库时，先构建前端再启动后端。

### 1. 构建前端并启动后端

```powershell
# 1. 安装并构建前端静态包（生成 frontend\dist）
cd C:\repo\virtual-loom-3d\frontend
npm install
npm run build

# 2. 启动后端（默认读取 config\virtual_rack.yaml，监听 :8770 与 :8761）
cd C:\repo\virtual-loom-3d\backend
.\.venv\Scripts\virtual-loom.exe serve
```

常用启动参数与环境变量：

| 我想干嘛 | 复制这条 |
| :--- | :--- |
| 一键启动 8 机矩阵预设 | `.\.venv\Scripts\virtual-loom.exe serve --preset matrix_8` |
| 指定自定义机架配置 | `.\.venv\Scripts\virtual-loom.exe serve --config ..\config\virtual_rack.yaml` |
| 指定 `loom-cog` 导出目录 | `.\.venv\Scripts\virtual-loom.exe serve --cog-twin-dir ..\..\loom-cog\dist\twin` |
| 校验默认或预设配置 | `.\.venv\Scripts\virtual-loom.exe validate-config --preset matrix_8` |

也可用环境变量 `VIRTUAL_LOOM_CONFIG` 指定配置路径，用 `LOOM_COG_TWIN_DIR` 指定 `loom-cog` 导出目录。首次初始化后端虚拟环境时，在 `backend\` 目录执行：

```powershell
python -m venv .venv
.\.venv\Scripts\pip.exe install -e ".[dev]"
```

### 2. 打开 3D 舞台与开发模式

构建过 `frontend\dist` 后，直接访问 **`http://127.0.0.1:8770`** 即可使用。

如需前端热更新开发模式，另开一个 PowerShell 窗口启动 Vite，然后访问 **`http://127.0.0.1:5173`**：

```powershell
cd C:\repo\virtual-loom-3d\frontend
npm run dev
```

### 3. 在视口里检查模型

默认配置（`config/virtual_rack.yaml`）与 `matrix_8`（`config/presets/matrix_8.yaml`）均装载两排共八台手机。`config/device_profiles.yaml` 定义四种机型的机身尺寸、四边框、分辨率和外观，机架配置指定每个固定工位及其初始机型。

- 用鼠标拖动旋转视角，滚轮缩放。左下角工具条提供「俯视」「等轴」「部件特写」（含「跟随机头」「哨兵镜头」「底盘布线」「开放电控」）和「清尾迹」。
- 前端为纯只读 3D 展示舞台，无右侧控制栏或双相机预览弹窗；更换机型、切换适配器或导出 `phones.yaml` 可通过 `PATCH /api/slots/{slot_id}` 与 `GET /api/slots/export-phones-yaml` 完成。
- [模型参数和精度边界](docs/UI_DESIGN.md#6-模型参数和精度边界)列出了配置尺寸、估算值与可复查的测试项目。

#### `loom-cog` v2.0.0 零件装配

后端启动时自动查找 `../loom-cog/dist/twin/manifest.json`。V1 开放底盘使用 15 个 GLB 的 39 个实例，包括 10 个固定件、1 个随梁移动的束线扣、4 个滑车件和 8 套三件式虎钳。缺失导出时，接口、基础机架和手机仍可用。

舞台和两台相机共用实体线束。将龙门停在 `(400, 0)` 可从哨兵镜头检查全部屏幕；移动到 `(200, 200)` 后，横梁会挡住部分屏幕和梁后的扁线。选择「底盘布线」可从下方检查穿线槽、加强梁和汇线位置。V1 采用被动散热，电源接口的 `fan_rpm` 默认值为 `0`。

指定导出目录按优先级依次读取：`virtual-loom serve --cog-twin-dir <目录>` → 环境变量 `LOOM_COG_TWIN_DIR` → 机架 YAML 顶层字段 `cog_twin_dir` → 同级 `../loom-cog/dist/twin`。CLI 和环境变量的相对路径以启动目录为准，YAML 中的相对路径以该文件所在目录为准；显式路径失效时降级为基础机架。服务只读加载清单与 GLB，重新导出后刷新浏览器页面即可看到新版零件。

### 4. 接入 `loom-gateway`

将 `loom-gateway/config/gateway.yaml` 中对应机柜的 `driver` 改为 `virtual`，并确认地址一致：

```yaml
racks:
  rack_01:
    driver: "virtual"
    virtual:
      daemon_base_url: "http://127.0.0.1:8770"
      grbl_socket_url: "socket://127.0.0.1:8761"
```

### 5. 挂接外部手机适配器（可选）

默认八个槽位均使用内置 `web_mock` 假手机，也可按槽位热切换为 `android_emulator` 或 `magic_cloth`：

- **Android 模拟器（gRPC）**：先启动带 gRPC 的 AVD（Windows 示例）：

```powershell
& C:\Android\Sdk\emulator\emulator.exe -avd magic_cloth_api35 -grpc 8554 -grpc-use-token
```

打开舞台后，在另一终端把 `phone_01` 接到模拟器：

```powershell
Invoke-RestMethod -Method Patch -Uri http://127.0.0.1:8770/api/slots/phone_01 -ContentType application/json -Body '{"adapter_type":"android_emulator","adapter_target":"grpc://127.0.0.1:8554","adb_serial":"emulator-5554"}'
```

- **Magic Cloth Provider（HTTP）**：将槽位设为 `{"adapter_type":"magic_cloth","adapter_target":"http://127.0.0.1:8795"}`，或由 Provider 向 `POST /api/slots/{slot_id}/screen-frame` 推入 JPEG 帧。
- **查询与切回**：通过 `GET /api/slots` 查看连接状态与目标地址，通过 `PATCH /api/slots/{slot_id}`（如 `{"adapter_type":"web_mock","mock_mode":"target_grid"}` 或 `"feed_scroll"`）切回内置手机。后端自动发现本机 gRPC 令牌，未启动模拟器时会退避重试；运行时修改不写回 YAML，需开机自动挂接时请写进机架配置文件。浏览器需保持舞台打开，双摄才能持续采集。

要复测 Android 完整链路，先安装后端开发依赖并构建前端，关闭占用测试端口（`5554`/`5555`/`8554`/`8761`/`8770`）的服务与 AVD。在装有 Chrome、npx、Android SDK 及 `magic_cloth_api35` AVD 的 Windows 主机上，从仓库根目录运行：

```powershell
backend\.venv\Scripts\python.exe backend\scripts\smoke_android.py
```

脚本会通过 Playwright CLI 启动无头 Chrome、拉起临时只读 AVD 并安装 `C:\repo\magic-cloth\workspace\builds\magic-cloth-x86_64.apk`，走 `:8761` GRBL 执行点滑，保存截图与测量结果到 `artifacts/android_bridge_preview/`，退出时清理测试进程。

## 检查与测试命令

在 Windows PowerShell 中运行全套门禁：

```powershell
# 后端检查与单测（在 backend\ 目录运行）
cd C:\repo\virtual-loom-3d\backend
.\.venv\Scripts\ruff.exe check src tests
.\.venv\Scripts\mypy.exe src
.\.venv\Scripts\virtual-loom.exe validate-config --config ..\config\virtual_rack.yaml
.\.venv\Scripts\virtual-loom.exe validate-config --preset matrix_8
.\.venv\Scripts\pytest.exe -v --cov=virtual_loom

# 前端检查与构建（在仓库根目录运行）
cd C:\repo\virtual-loom-3d
npm --prefix frontend run typecheck
npm --prefix frontend test
npm --prefix frontend run build
```

## 卡住了？

- **打开 `http://127.0.0.1:8770/` 只有接口没有界面？** 先在 `frontend/` 运行 `npm run build` 生成 `frontend/dist`，再重启 `virtual-loom serve`。
- **提示 `:8770` 或 `:8761` 端口被占用？** 先停掉 `loom-workspace` 或单独拉起的 `virtual-loom` 进程；若由工作区托管，回到 `loom-workspace` 运行 `.\loom.ps1 down` 或 `.\loom.ps1 clean-ports`。
- **舞台提示「未找到 Cog 模型，当前显示基础机架」？** 检查同级 `..\loom-cog\dist\twin\manifest.json` 是否已生成，或启动时显式传入 `--cog-twin-dir`。
- **本地请求被系统代理拦截？** 访问 `127.0.0.1:8770` 时请跳过 `HTTP_PROXY`/`HTTPS_PROXY`（Python `httpx` 设 `trust_env=False`，PowerShell 视环境配 `NO_PROXY=127.0.0.1,localhost`）。
- **安卓模拟器一直显示未连接？** 确认启动命令带了 `-grpc 8554 -grpc-use-token` 且和 `PATCH /api/slots/{slot_id}` 的地址一致，并通过 `GET /api/slots` 查看 `adapter_error`。

## 文档索引

开发者或接手的 Agent 请先阅读 [AGENT.md](AGENT.md)，其余文档按职责查阅：

- `AGENT.md`：工程红线、工具链命令、模块边界与工作流规范。
- `docs/SPEC.md`：功能范围、明确不做的事、物理真值与网关标定的区别。
- `docs/ARCHITECTURE.md`：前后端分层、线程与异步模型、目录结构。
- `docs/PROTOCOL_GATEWAY.md`：对外接口规范（TCP `:8761` GRBL 与 `:8770/api/*`）。
- `docs/PROTOCOL_INTERNAL.md`：内部总线规范（`/ws/stage`、二进制相机帧、`DeviceAdapter`、假手机协议）。
- `docs/UI_DESIGN.md`：白底黑字工程风 UI 规范与 Three.js 浅色视口配色及精度边界。
- `docs/DEV_PLAN.md`：分阶段开发顺序（Milestone 0 到 Milestone 5）。
- `docs/TESTING_AND_ACCEPTANCE.md`：自动化测试清单与最终验收项。

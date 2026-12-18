# virtual-loom-3d

Loom 硬件工作站的 3D 虚拟替身。它模拟一台 400x400 mm 的 CoreXY 龙门架、Z 轴触控压头、底部手机矩阵托盘和两台相机，用来在没有真机架时联调 `loom-gateway`、`loom-motion`、`weaver` 和 `loom-eval`。

## 定位

在整套系统里，`virtual-loom-3d` 只模拟物理世界本身：

- 接收 `loom-gateway`（内置 `loom-motion`）发来的 GRBL G-code，按真实速度算耗时，驱动 3D 龙门移动。
- 压头按下时，按手机在 3D 托盘上的实际位置算出屏幕像素 `(u, v)`，把触控事件发给对应的网页假手机或安卓模拟器。
- 把手机实时画面贴回 3D 屏幕，同时用两台虚拟相机抓图，通过 HTTP / MJPEG 输出给上层视觉模块。

所有动作规划、防撞检查、`trace_id` 追踪和多机柜调度都由 `loom-gateway` 负责，本项目不重复造轮子。

## 默认端口

| 服务 | 默认地址 | 用途 |
| :--- | :--- | :--- |
| 后端 HTTP / WS | `http://127.0.0.1:8770` | 对接 `loom-gateway` 的控制代理、直出双相机图像、前端 `/ws/stage` 总线、内置假手机页面 |
| 虚拟 GRBL TCP | `127.0.0.1:8761` | 供 `pyserial` 通过 `socket://127.0.0.1:8761` 直连 |
| 前端开发服务器 | `http://127.0.0.1:5173` | Vite + React + Three.js 3D 控制台（代理 `/api` 和 `/ws` 到 `8770`） |

## 快速启动

### 1. 启动后端守护进程

```bash
cd backend
python3.11 -m venv .venv
source .venv/bin/activate
pip install -e ".[dev]"

virtual-loom serve
# 或一键启动 8 机矩阵预设：
# virtual-loom serve --preset matrix_8
# 也可通过 --config /path/to/rack.yaml 或环境变量 VIRTUAL_LOOM_CONFIG 指定配置
```

### 2. 启动前端 3D 界面

如果已构建过前端（`cd frontend && npm run build`），运行 `virtual-loom serve` 后直接打开 **`http://127.0.0.1:8770`** 即可使用。

如需前端热更新开发模式，可另开终端运行（访问 `http://127.0.0.1:5173`）：

```bash
cd frontend
npm install
npm run dev
```

### 3. 在视口里检查模型

默认配置装载两台手机。要查看[概念图](assets/prototype.jpg)中的 2×4 阵列，请用 `virtual-loom serve --preset matrix_8` 启动后端。阵列数量、每台手机的尺寸和偏角均来自槽位数据。

- 用鼠标拖动旋转视角，滚轮缩放。在「部件特写」中选择「跟随机头」可以观察压头、弹簧和屏幕落点。还可单独查看哨兵镜头、底部风扇和主控模块。
- 「俯视」临时隐藏悬臂，方便操作手机。转动视角或点击「复位视角」恢复。勾选「允许拖歪手机」后拖动平移，按住 Shift 拖动旋转。
- [模型参数和精度边界](docs/UI_DESIGN.md#6-模型参数和精度边界)列出了配置尺寸、概念图估算值和可复查的测试项目。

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

## 文档索引

文档按职责拆开，开工或查接口时直接按需翻阅：

- `AGENT.md`：给 CodingAgent（Antigravity / CodeX）看的执行规则和红线。
- `docs/SPEC.md`：功能范围、明确不做的事、物理真值与网关标定的区别。
- `docs/ARCHITECTURE.md`：前后端分层、线程与异步模型、目录结构。
- `docs/PROTOCOL_GATEWAY.md`：对外接口规范（TCP `:8761` GRBL 与 `:8770/api/*`）。
- `docs/PROTOCOL_INTERNAL.md`：内部总线规范（`/ws/stage`、二进制相机帧、`DeviceAdapter`、假手机协议）。
- `docs/UI_DESIGN.md`：白底黑字工程风 UI 规范与 Three.js 浅色视口配色。
- `docs/DEV_PLAN.md`：分阶段开发顺序（Milestone 0 到 Milestone 5）。
- `docs/TESTING_AND_ACCEPTANCE.md`：自动化测试清单与最终验收项。

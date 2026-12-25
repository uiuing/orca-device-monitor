[English](README.md) | 简体中文

# Vitals for Orca

面向 [Orca](https://github.com/stablyai/orca) 的低功耗、零运行时依赖设备监控插件（`id: device-monitor`，`v0.1.4`）。在 Orca 右侧栏与底部状态栏中，实时查看本机及每一台已配对 Orca 服务器、WSL 发行版与 SSH 远程主机的 **CPU、内存、GPU、硬件归因真温 °C、磁盘容量、电池与网络**。

![Vitals for Orca](assets/cover.png)

## 安装方式

### 终端一行安装（推荐）

```bash
orca plugin install uiuing/orca-device-monitor
```

### Orca 桌面端安装

打开 **Settings → Plugins → Install from Git URL**，填入以下仓库地址：

```text
https://github.com/uiuing/orca-device-monitor
```

> 需要 Orca `>=1.4.300`。

## 界面预览

### 设备总览（浅色主题）

![Light overview of GPU Node, Mac Studio and Ubuntu Server with trend lines, temperatures, disk capacity and SSH latency.](assets/shot-1-overview-light.png)

*通过轻浮卡片、6 小时渐变趋势曲线、硬件归因温度、单行横向磁盘容量条与 SSH 延迟徽章，一眼对比本机与远程主机负载。*

### 设备总览与状态栏联动（深色主题）

![Dark overview of three devices with a close-up of the Orca status bar showing GPU Node at 46% CPU and 62% memory.](assets/shot-2-overview-dark.png)

*右对齐单状态栏项自动跟随当前焦点设备，实时保持 CPU 与内存可见。*

### 设备详情与按需诊断

![Ubuntu Server resource history, load, swap and disk usage next to the Processes table sorted by CPU, with Disk, Cores and Sensors controls.](assets/shot-3-detail-diagnostics.png)

*点击任意设备进入详情页，查看 6 小时资源历史、活跃 Orca Agent，以及按需展开的单项诊断（带内置 SVG 进程图标的 `Processes`、`Disk`、`Cores`、`Sensors`）。*

### 多主题原生适配与设置抽屉

![Mac Studio metrics in Default Light, Default Dark, Tokyo Night and Solarized next to the status bar settings and GPU Node preview.](assets/shot-4-themes-settings.png)

*界面自动适配默认浅色、默认深色、Tokyo Night、Solarized 等任意 Orca 主题，并在三段式设置抽屉中提供状态栏字段实时预览。*

## 核心特性

- **轻浮 Apple 风格总览与自适应排版（`320px` – `1386px+`）**
  - **轻浮卡片视图**：主容器居中 `max-width: 780px`，画布、卡片与指标块表面均由 Orca 主题变量派生，搭配 `12px` 内联微图标；远程 SSH 主机清晰展示 `SSH · XXX ms` 传输与延迟徽章（本机不显示）。可在设置中切换为紧凑表格；可见主机超过 8 台时自动显示搜索框。
  - **单行动态指标与 6 小时渐变曲线（CPU / 内存 / GPU）**：在 `320px` 至 `1386px+` 全宽度范围内保持单行三列/双列紧凑排布，实时数值采用等宽对齐（`tabular-nums`），清晰区分 CPU 与 GPU 温度胶囊，并内置 `15m / 1h（默认）/ 6h` 渐变填充曲线（底层 6 小时 / 1500 点环形缓冲，支持冷启动 X 轴缩放）。鼠标悬停单块曲线即可擦洗查看该项历史时刻数值，移出即恢复实时值。
  - **单行横向容量条（磁盘 / 电池）**：磁盘与电池以单行 `5px` 横向容量条（`% · 可用空间`，macOS APFS 优先读取 `/System/Volumes/Data`，并忽略只读安装镜像、ISO / loop / snap 挂载及 macOS 网络共享卷）搭配对应 SSD/NVMe 与电池 °C 温度呈现，不做无意义的波动曲线。侧栏磁盘开关（`metrics.disk`，默认开启）与状态栏字段解耦；网络与电池开关默认关闭（电池放电或电量 `≤20%` 时自动浮现）。
  - **首帧即出真实 CPU%**：本机 Linux、macOS 与 Windows 采集器在首次启动时执行轻量 `250ms` CPU 计数差值采样，首帧即展示真实占用率。
- **原生多主题适配与自动语言跟随**
  - 仅使用 Orca 白名单 `--orca-*` 主题变量配合 `color-mix()` 派生表面色，零 `@keyframes`、零 `infinite` 动画、零 `prefers-color-scheme`，自动兼容默认浅色、默认深色、Tokyo Night、Solarized 及用户自定义主题。
  - 自动跟随 `window.orca.locale`（`zh-CN` / `en-US`），无需手动切换语言。
- **默认静默告警（`devmon.prefs.v6`）与右对齐单状态栏项**
  - **默认冷静中性（`alerts.enabled: false`）**：在线主机默认在状态栏（`主机名: CPU X% · 内存 Y%`）与面板温度胶囊中保持冷静中性样式，同时始终保留「离线」与「SSH 鉴权失败」连接故障提示。
  - **按需开启阈值告警**：在设置抽屉打开阈值告警后，即恢复橙/红异常高亮、异常优先分组，以及状态栏内温度/磁盘异常自动保底展示（严格控制在 Orca `≤64` UTF-16 字符预算与 `≤256` 字符单行提示内）。设备名最多显示 16 个字符，整条文本超出预算时自动收短。点击状态栏项可一键展开或收起 Vitals 侧栏。
  - **平滑配置迁移**：偏好持久化在 `devmon.prefs.v6`，支持从 `devmon.prefs.v5`（保留原有设置并将 `alerts.enabled` 初始化为 `false`）及 `v4` / `v3` / `v2` / `v1`（保留自定义主机配置与温标单位）无损迁移。
- **硬件归因真温 °C 与多厂商 GPU 监控**
  - 所有温度读数严格归因到 `'cpu' | 'gpu' | 'disk' | 'battery' | 'other'`，并按部件分别设定告警/严重阈值：CPU / GPU `[80, 92]°C`、磁盘 / NVMe `[60, 70]°C`、电池 `[40, 45]°C`；无真实数字传感器时不伪造文字热感档位。
  - **macOS 免安装原生 AppleSMC + IOHID**：优先使用免密码 CLI 探针（`smctemp` / `macmon` / `osx-cpu-temp`），未安装时自动启用按需常驻 `IOKit.framework` 辅助进程（`python3` ctypes，60s 空闲自动退出，并保留 JXA 兜底），动态枚举 AppleSMC `#KEY`（覆盖 CPU、GPU、NAND/SSD、电池）及 IOHID 传感器。当 Apple Silicon GPU 空闲 0% 硬件断电（Power Gating）时，克制展示淡色「休眠」占位，绝不造假旧温度或闪烁。
  - **Linux `acpitz` 去噪与容器 cgroup**：`coretemp`、`k10temp`、`zenpower`、`cpu_thermal` 归因至 CPU，`nvme`（`Composite` 并按块设备映射）与 `drivetemp` 归因至磁盘，`BAT*` 归因至电池；存在专用 CPU 传感器时跳过慢速 `acpitz`/`iwlwifi`，每轮实时读取容器 cgroup v1/v2 的 CPU 与内存配额。
  - **多厂商与多卡 GPU 遥测**：支持 Apple Silicon（`IOAccelerator`）、Linux Intel DRM（`i915` / `xe` 核显）、多卡 NVIDIA（`nvidia-smi`，详情页展示每卡明细并在电池模式下自动保护混合独显休眠）及 AMD DRM（`gpu_busy_percent`）。
- **官方 Orca 焦点追踪、主机发现与按需诊断**
  - **只读 SQLite 焦点追踪**：`src/worker/orca-focus.ts` 使用 Node 内置 `node:sqlite` 以只读模式读取 `$ORCA_USER_DATA_PATH/profiles/*/profile-state.db`（及各平台默认路径），结合 WAL 感知 mtime 缓存（未变更时 `0` 次查询），按 `workspaceSession.activeWorkspaceExecutionHostId` > `ui.workspaceHostScope` > 本地 `workspace.readContext` > 活跃 Agent 主机 > `'local'` 精确解析焦点设备。
  - **配对主机基础模式与 SSH 一键升级**：通过 Orca CLI 自动发现已配对 Orca 服务器，默认以基础模式（`orca diagnostics memory --json`）立即在线，并支持在面板内绑定 `~/.ssh/config` 别名一键升级为完整监控；不会将未绑定的 `~/.ssh/config` 别名擅自塞入默认总览。
  - **常驻 SSH 采集**每个会话只加载一次 Linux 或 macOS 探针。远程 Mac 支持 `zsh/datetime` 时直接用内建时钟计时，老系统可回退到 POSIX `sh`。缺少 Python 时由 `ps` 和 JXA 接手。Linux 缺少 `awk` 或 `df -l` 时仍可采集本地磁盘。Windows 使用 UTF-8 读取 PowerShell 输出，无法枚举固定盘时只检查系统盘。
  - **零空转分层调度与常驻 SSH 会话池**：提供 **标准 15s**（默认）、**省电 60s** 与 **实时 5s**（5 分钟后、拔电转电池或关闭面板 2 分钟后自动回落至标准 15s）；面板与状态栏均关闭时彻底零空转；远程主机使用常驻 `ssh -T` 会话池（保留 ControlMaster 兜底，并兼容远程 Windows OpenSSH PowerShell），按优先级出队且并发上限 `≤4`；前端支持按主机增量 DOM 更新、rAF 曲线悬停节流、JSON 配置导出/导入（跨机自动按主机名/SSH 别名重绑）及休眠唤醒恢复。
  - **详情页按需单项诊断**：`Processes`（内置 16×16 SVG 进程图标）、`Disk`、`Cores`、`Sensors` 四枚诊断标签保持单开互斥，仅在展开时按需采集，折叠或返回总览后立即停止；详情页仅在存在活跃（`working` / `waiting` / `blocked`）Agent 时显示 Agents 区块。

## 权限与隐私说明

- **完全本地运行、零外链、零遥测**：`dist/panel.html` 将全部 HTML、CSS、SVG 图标与脚本内联为单文件，零外部网络请求、零 CDN 资源、零埋点上报、零运行时 npm 依赖，完整兼容 Orca 桌面端与 Orca Web（`srcdoc` iframe）。
- **`orca-plugin.json` 中声明的 6 项最小权限及其用途**：

| 权限项 | 实际用途 |
| --- | --- |
| `storage:own` | 在插件独立存储空间持久化用户偏好（`devmon.prefs.v6`）与已确认的语言设置（`devmon.locale.v1`）。 |
| `settings:own` | 读写并同步 Orca 设置页中的 2 个顶层开关（`powerProfile` 与 `statusBarEnabled`）。 |
| `workspace:read` | 读取工作区列表与当前上下文，用于识别所属主机及追踪焦点设备。 |
| `workspace:write` | 在详情页点击活跃 Agent 或工作区入口时，调用 `workspace.open` 跳转至对应工作区。 |
| `agent:read` | 读取各主机上活跃（`working` / `waiting` / `blocked`）的 Agent 列表，用于详情页展示与焦点兜底。 |
| `notifications:show` | 在「实时 5s」自动回落至「标准 15s」，或开启阈值告警并触发持续严重告警时发送桌面通知。 |

## 平台支持

| 主机类型 | 采集方式 | 温度传感器 | GPU 支持 |
| --- | --- | --- | --- |
| **Linux（本机 / SSH / WSL）** | 直读 `/proc` 与 `/sys`（首帧 `250ms` CPU 差值；SSH 兼容 POSIX `sh` 与 BusyBox；感知 cgroup v1/v2 与 WSL 配额） | `coretemp`/`k10temp`/`zenpower`/`cpu_thermal`（CPU）、`nvme`/`drivetemp`（磁盘）、`BAT*`（电池）；`acpitz` 仅作兜底 | Intel DRM（`i915`/`xe`）、NVIDIA（`nvidia-smi`）、AMD DRM（`gpu_busy_percent`） |
| **macOS（本机 / SSH）** | 原生 `os.cpus()`（首帧 `250ms` 差值）、`statfs('/System/Volumes/Data')`、`vm_stat`、`sysctl`、`pmset`、`df -kP`、`netstat` | 优先 `smctemp`/`macmon`/`osx-cpu-temp`，否则免安装原生 `IOKit` IOHID + AppleSMC（`python3` / JXA）采集 CPU、GPU、NAND/SSD、电池 | Apple Silicon `IOAccelerator` 利用率 |
| **Windows（本机 / SSH）** | 原生 `os.cpus()`（首帧 `250ms` 差值）、`os.freemem()`、本地固定盘 `fs.statfs()` 超时保护、常驻 PowerShell 辅助进程（本机）或 OpenSSH `-EncodedCommand`（远程） | 系统可用时自动展示 | NVIDIA（`nvidia-smi`，电池模式保护独显休眠） |
| **已配对 Orca 服务器** | 基础模式调用 `orca diagnostics memory --json --environment <env>`，支持行内绑定 `~/.ssh/config` 升级完整采集 | 绑定 SSH 后完整支持 | 绑定 SSH 后完整支持 |

## 架构目录

```text
orca-device-monitor/
├── orca-plugin.json           # 插件清单 v2（trusted-worker、插件页视觉资产、6 项最小权限、1 个右对齐状态栏项）
├── assets/                    # 静态 PNG 插件图标、封面与 4 张插件页截图
├── dist/panel.html            # 自包含单文件面板产物（HTML + CSS + JS）
├── scripts/build-panel.mjs    # 基于 Node 内置 stripTypeScriptTypes 的零依赖构建脚本
├── src/
│   ├── shared/                # 类型定义、prefs v6 及 v5–v1 迁移、中英 i18n、分部件温度/健康阈值、状态栏格式化
│   ├── worker/                # 调度引擎、6h 环形缓冲、node:sqlite 焦点读取器、CLI/SSH 发现、功耗策略、采集器与解析器
│   └── panel/                 # 隔离 HTML 面板（轻浮卡片总览、详情页、渐变曲线、SVG 进程图标、三段式设置抽屉）
└── test/
    ├── *.test.ts              # 单元测试（解析器、IOHID、焦点 DB、功耗策略、主机发现、状态栏、图片契约、远程脚本、引擎与 Worker）
    ├── smoke/local-smoke.ts   # 真实本机采集、首帧 CPU 差值、硬件温度归因与泄漏冒烟测试
    └── e2e/panel-e2e.ts       # 无头 Chrome CDP E2E 与 320px–1386px 响应式视觉矩阵测试
```

## 开发与验证

需要 Node.js `>=22.18`（零运行时依赖，`dist/panel.html` 无需 `node_modules` 即可构建）。

```bash
# 在 Orca 中加载本地开发插件
orca plugin dev load /path/to/orca-device-monitor

# 校验、审查与打包检查
npm run validate
npm run inspect
orca plugin check .

# 构建并校验自包含面板产物
npm run build
npm run check:build

# 运行测试套件
npm run test:node          # 纯 Node 单元测试（解析器、焦点、策略、引擎、包与图片契约）
npm run test               # 完整 Orca 插件测试框架（含 orca/testing Worker 套件）
npm run smoke              # 真实本机冒烟测试
npm run e2e                # 无头 Chrome CDP UI 与 srcdoc 矩阵验证

# 可选静态类型检查（仅安装 devDependencies）
npm install && npm run typecheck
```

> 提示：运行 `orca plugin inspect .` 前请确保插件根目录不含 `node_modules/`（`orca plugin inspect` 会拒绝包内的符号链接）。

## 开源许可

[MIT](LICENSE) © 2026 uiuing

# Rebotarm Debug Desk

macOS 上的 ROS 2 Humble 调试与受控操作控制台（Tauri + React + Three.js）。桌面控制链路通过 **SSH 隧道** 连接 Jetson 上的 WebSocket Bridge，可信内网中的图像预览默认直连；**Mac 不安装、不加入本地 ROS / DDS**。

| | |
|---|---|
| **产品名** | Rebotarm Debug Desk |
| **仓库** | [`phamstered/rebotarm-debug-desk`](https://github.com/phamstered/rebotarm-debug-desk) |
| **npm 包名** | `rebotarm-debug-desk` |
| **应用显示名** | Tauri `productName` / 窗口标题 / `/Applications` 安装包仍为 **Robot Console**（`Robot Console.app`） |
| **用户文档** | [https://phamstered.github.io/rebotarm-debug-desk/](https://phamstered.github.io/rebotarm-debug-desk/)（GitHub Pages） |

> 本文档以 **Rebotarm Debug Desk** 作为用户面向产品名；npm 包名为 `rebotarm-debug-desk`；`.app` 显示名仍以代码侧 **Robot Console** 为准（文档不静默改 Tauri `productName`）。

可选的 [Robot Runtime 与 Gateway](docs/architecture.md#jetson-runtime) 支持 Jetson 独立运行任务和感知。桌面可核验任务、监督已安装的动作组，在 Robot View 查看[同帧三维框](docs/runtime-perception.md)。普通 RGBD 可选用 [QUIC Datagram 预览](docs/quic.md)，默认关闭。SSH/WebSocket 继续承载控制和回执。

兼容 Bridge 可选用 [FastSAM-s 与 TensorRT 10](docs/fastsam.md) 分割同帧 RGB 实例，结合对齐深度生成三维框。模型在 Jetson 本地运行。

兼容模式的 Robot View 结合对齐深度和同帧颜色边界检测桌面物体，带框预览最高 30 Hz。可[只读录制腕部 RGBD 场景](docs/record-wrist-rgbd.md)供离线复测。Jetson 安装 `libpcl-dev` 后重新构建 Bridge 即可启用检测。具备 CUDA 编译环境时可用 GPU 加速欧式聚类，无法使用 GPU 时回退到 CPU。点击确认后的物体可生成俯抓候选，分段视觉 Pick 执行默认因未标定而禁用。使用限制和 ROI 配置见[基础功能](docs/basic-features.md#桌面物体三维框几何检测)。Runtime Gateway 从独立感知节点接收检测结果，带框预览仍最高 10 Hz。

Motor 页将**关节控制**和[电机参数](docs/basic-features.md#七轴电机参数)分成两个页签，顶部保留驱动状态和**停止并 DISABLE**。切换页签不会停机。参数页支持按名称或 RID 搜索，每轴 24 项，可并排对比七轴、检查单轴原始值，筛出轴间差异、前后变化或读取异常，并导出完整 JSON。读取要求七轴已失能且无控制租约，需配套 `ReadMotorParameters` 接口、Bridge 和 STM32 固件。读取不会使能电机、写入参数或保存 Flash。

Motor 页支持独立 MIT / POS_VEL 驱动选择与读回确认。旧 MIT 接口保持兼容；POS_VEL 需配套 V2 Bridge、ROS 消息与已验证的固件能力，默认未通过台架验证的轴不会开放。界面一次点击执行目标后后台仍周期续发，停止以真实反馈核验。见 [电机控制](docs/basic-features.md#_6-mit-pos-vel-电机控制) 与 [V2 协议](docs/protocol.md#motor-v2-能力、模式事务与-pos-vel)。

使用实验性紧凑反馈固件时，须先在 Jetson 运行[紧凑反馈转换节点](docs/basic-features.md#紧凑反馈与控制频率)，桌面仍订阅 `/stm32/joint_states`。标准固件直接提供该话题。桌面不切换固件平滑或控制频率。

Manager 自建的机器人 TF 使用独立的只读关节反馈转发，不依赖运动 Controller 或 JointState Broadcaster 激活；源时间校验和夹爪标定来自控制栈与实际 URDF。启动/补加载时可迁移本应用拥有的旧 TF 发布进程，外部进程保持原有归属。

## 相关仓库 / 职责

| 仓库 | 职责 | 文档 |
|---|---|---|
| [`phamstered/rebotarm-debug-desk`](https://github.com/phamstered/rebotarm-debug-desk) | 上位机（本仓） | [Pages](https://phamstered.github.io/rebotarm-debug-desk/) |
| [`phamstered/rebotarm-ros2-stack`](https://github.com/phamstered/rebotarm-ros2-stack) | ROS 2 controller | [Pages](https://phamstered.github.io/rebotarm-ros2-stack/)（预期） |
| [`phamstered/rebotarm-executor`](https://github.com/phamstered/rebotarm-executor) | FreeRTOS + micro-ROS 固件 | [Pages](https://phamstered.github.io/rebotarm-executor/)（预期） |

后两仓若文档站点 404，需在对应仓库 **Settings → Pages → GitHub Actions** 启用（private 仓需 GitHub Pro）。

## 架构一览

| 层 | 组件 |
|---|---|
| **macOS** | Rebotarm Debug Desk（Tauri / React / Three.js）· Rust SSH 会话 |
| **隧道** | `ssh -N -L` 本地端口 → Jetson `127.0.0.1:8765`（认证 / 主机密钥 / 加密） |
| **Jetson** | `easy_debug_bridge`（C++ WebSocket · rclcpp）· **仅 loopback** |
| **ROS 2** | Humble graph · Topics / Controllers / `package://` · URDF |
| **固件** | micro-ROS Agent · STM32 · 电机（JointCommand / HardwareStatus） |

Topics、HardwareStatus 和 JointState 经 Bridge 进入桌面。桌面通过 `joint_command` 发送电机命令，断开时若电机命令流仍在运行，先请求 **DISABLE**。直接轨迹（含摩擦自动往返）通过 `trajectory_command` 提交。Bridge 调用已激活的关节轨迹控制器（JTC）提供的 `FollowJointTrajectory` Action，任务结果以对应目标的回执为准。详见[轨迹协议](docs/protocol.md#direct-jtc)。

安装版由 Rust 原生会话持有 Bridge WebSocket；WebView 通过有界二进制拉取接收预览，并通过独立请求通道取得 ACK。连接与消费者代次会阻止旧会话数据进入新连接。八个功能页面可拆出独立窗口，复用同一连接、订阅和任务协调；完整范围与实际验证边界见 [多窗口实现记录](docs/multiwindow-implementation.md)。

交互式分层图与标注数据流见用户文档 **[架构](https://phamstered.github.io/rebotarm-debug-desk/architecture)**（HTML 图，非 Mermaid）。源文件：[docs/architecture.md](docs/architecture.md)。

Bridge 只监听 Jetson 的 `127.0.0.1:8765`，不应直接开放到局域网。本机连接 Profile 中的「ROS 环境脚本」必须指向机器人工作空间的 `install/setup.bash`；Bridge 会在该环境之后再 source 自己的安装空间，以便 `ament_index` 能解析 URDF 中的资源包。

## 功能概览

已实现能力的模块说明（做什么 / 怎么用 / 注意与边界）与 HTML 流程图见用户文档：

**[功能概览（完整）](docs/features.md)** · [Pages](https://phamstered.github.io/rebotarm-debug-desk/features)

| 模块 | 文档锚点 |
|---|---|
| 连接与会话 | [§1](docs/features.md#1-连接与会话) · [Pages](https://phamstered.github.io/rebotarm-debug-desk/features#_1-连接与会话) |
| Topics / Graph / Inspector | [§2](docs/features.md#2-topics--graph--inspector) · [Pages](https://phamstered.github.io/rebotarm-debug-desk/features#_2-topics-graph-inspector) |
| Monitor（多面板曲线 / bag 回放） | [Monitor](docs/features.md#monitor) · [Pages](https://phamstered.github.io/rebotarm-debug-desk/features#monitor) |
| LeRobot 数据采集 | [数据采集](docs/features.md#数据采集-lerobot-v3) |
| Robot View（URDF） | [§3](docs/features.md#3-robot-viewurdf) · [Pages](https://phamstered.github.io/rebotarm-debug-desk/features#_3-robot-view-urdf) |
| MIT 电机控制 | [§4](docs/features.md#4-mit-电机控制) · [Pages](https://phamstered.github.io/rebotarm-debug-desk/features#_4-mit-电机控制) |
| TCP 拖拽轨迹 | [§5](docs/features.md#5-tcp-拖拽轨迹) · [Pages](https://phamstered.github.io/rebotarm-debug-desk/features#_5-tcp-拖拽轨迹) |
| 重力与摩擦力辨识 | [§8](docs/features.md#8-重力与摩擦力辨识) · [辨识模式、三档摩擦往返、可选大行程、力矩上限及应用结果](docs/gravity-identification.md) · [Pages](https://phamstered.github.io/rebotarm-debug-desk/gravity-identification) |
| 工具栏：rosbag / 诊断 / 布局 | [§7](docs/features.md#7-工具栏rosbag--诊断--布局) · [Pages](https://phamstered.github.io/rebotarm-debug-desk/features#_7-工具栏-rosbag-诊断-布局) |

Navigation 的 **Motion** 位于 Topics 后，集中提供 Robot View、URDF 模型分析、姿态库、动作组和 Controller 操作；Topics 保留 Graph / Inspector 与 Controller 只读状态，整栈 Teleop / Trajectory / VLA 模式管理仍在 Status。Motion 使用紧凑工作栏、按需连接详情/工具、图标导航、可恢复的专注模式和默认收起的 Controllers/输出区；动作组提供资源 Tab、右键/`⋯` 编辑、可固定属性及预览/时间轴布局切换。未就绪时也可进入 Motion 查看原因，执行仍受反馈、控制器和安全确认门禁约束。运动进行中，各页显示任务阶段及本会话取消入口。

状态面板和 Terminal 的后台只读 SSH 查询在同一次连接内共用一次登录，最多同时执行三项。控制命令、控制隧道和预览传输独立运行。详见[多窗口公共状态查询](docs/architecture.md#多窗口公共状态查询-开发分支)。

Controller 列表通过 Bridge 的常驻 ROS 客户端查询，与运动健康检查共用缓存；桌面每秒静默读取，手动刷新和切换前后等待新查询。正常轮询不触发刷新按钮忙碌动画，健康查询的快照年龄和后台进度折叠在“查询详情”中。失败保留标注年龄的最近成功列表供查看，过期数据不授权控制操作；该查询独立于 MoveIt 支持。

动作组用时间轴编排已保存位置的姿态快照、过渡时长和停留，支持独立保存、修改和删除。Jetson Bridge 先准备到首姿态，再逐段 MoveIt 规划执行与实际停稳确认，支持段间暂停和整组取消；桌面端不使用定时器派发下一段。名义时间轴不包含准备、规划及停稳的额外耗时。详见 [基本功能](docs/basic-features.md#motion-动作组)。

Motion 的 Robot View 在同一连接内保留已加载场景和 128 MiB 资源缓存，隐藏时暂停渲染并取消未完成加载；资源使用二进制传输（兼容旧 Base64）。安装版默认通过[内网直连 WebSocket](docs/quic.md) 接收明文图像、RGBD 和三维框。取消勾选「内网直连预览（明文）」可改走 SSH 隧道。图像连接中断时单独恢复，主连接意外断开时只通过原隧道尝试恢复会话和只读订阅。Inspector 隐藏时释放自己的订阅。新版本的安装客户端按需为模型资源打开独立连接，与控制通道共用 SSH 隧道。RGBD 仅在 Motion → Robot View、窗口可见且实时显示开启时订阅；切到姿态库或其他页即释放当前客户端兴趣。断开重连后重新获取资源，详见 [架构](docs/architecture.md#urdf-assets)。

行为细节与单元测试矩阵见 [docs/basic-features.md](docs/basic-features.md)；连接补充见 [docs/connect.md](docs/connect.md)。

AI 模式使用默认腕部源和默认 320×240 预览上限时，可自动使用新版 Gemini 305 驱动输出的 320×200 同源 RGBD。标定、检测和原图订阅保持全幅。

Robot View 右上角可切换[普通模式、专注模式和 AI 模式](docs/basic-features.md#robot-view-显示模式)。普通模式保留调试浮窗，专注模式只在画布中展示 3D 场景，AI 模式将腕部 RGB / 对齐深度与平移、旋转、夹爪控件并排显示。「多画面」在辅助窗口展示外置 D435i 的实时 RGB，俯视窗口保留。Jetson 需安装带 `d435i_preview.py` 的 `rebotarm_gazebo`，在 Status 启动或重启 D435i。腕部缺少深度或位姿时，AI 模式可以继续显示新鲜的仅观察 RGB，并暂停取样和点动。Status 的 Gemini 305 启动档位默认使用 640 × 480 实时档，需要新版 ROS 栈支持 `gemini_profile:=realtime`。也可为新启动选择 848 × 530 预览或 1280 × 800 全幅档。重复点击启动会沿用现有相机，实际分辨率以[最近实测档位](docs/basic-features.md#gemini-305-状态与只读-tf)为准。

Robot View 的[快速点动](docs/basic-features.md#快速点动)支持基座和工具轴平移、旋转及夹爪单指开闭。勾选安全确认后单击执行一步，「运动控制」显示停稳后的实测增量与偏差。需要支持 `jog_supported` 的 Bridge。

在 Robot View 中，MIT 手动 TCP 和机械臂点动收到 MoveIt 成功回执并连续停稳 200 ms 后，可以从新鲜实测位置再次规划。「运动控制」显示实际偏差，超出参考值时也不会仅因该偏差进入 HOLD。完成不代表末端精确到位。POS_VEL、自动抓取和夹爪仍按原规则验收。此功能需要配套更新桌面端和 Bridge。

**[重力与摩擦力辨识](docs/gravity-identification.md)** 使用普通七轴轨迹。重力支持 MIT 或 POS_VEL，默认 12 姿，可选 24 姿。换姿速度可填写，默认 0.5 rad/s，受规划和驱动会话上限约束。POS_VEL 可选连续短窗。MIT 小行程可选按实测姿态采样并复核 J1–J3。摩擦使用 MIT 单轴往返。在各自面板启动服务、预览路径、确认执行并查看阶段。两个服务可同时就绪，运动互斥。启动服务不会发运动命令，任务结束不自动回零或应用参数。

[配套规划模型](https://phamstered.github.io/rebotarm-ros2-stack/worktable)在 `base_link` 下设置顶面 z=0 的工作台。两种任务都检查 MoveIt 场景与实时净空。接触或疑似接触时停用整批数据。Jetson 记录同帧实测角与力矩，重力求解 10 个组合参数，摩擦按实测速率与正反向配对拟合。升级见[配套更新](docs/deploy-bridge.md#paired-update)。

Robot View 的 TCP 操作区底部可保存当前实测姿态，姿态库页支持编辑、删除及点击执行：控制模式页的 Trajectory 支持 MIT / POS_VEL：确认现场支撑后切换驱动，MIT 启用重力补偿，POS_VEL 停用 effort 输出；核验实际模式与轨迹控制器后启动 MoveIt。会话安全解锁后，MoveIt2 规划并执行到保存的六关节位置和可选夹爪（joint7）目标；HOME 从当前 SRDF 同步并保持夹爪当前开度，支持取消、停稳确认和实际位置误差诊断。Robot View 的关节调整与 TCP 预览也通过同一运动入口执行；TCP 保留青色球自由拖拽快速定位，使用 XYZ 平移箭头与 RPY 旋转圆环（支持基座/工具坐标）或输入 mm/度微调；松手保留位姿预览，点击确认后以完整 Pose 目标交给 MoveIt 执行。夹爪需要配套控制栈的独立轨迹控制器和标定配置。详见 [已实现功能](docs/basic-features.md)；[设计文档](docs/positions-moveit-design.md) 中的独立窗口等内容仍为后续方案。

Status 与 Robot View 显示 STM32 相对 Jetson 的时间同步状态；Bridge 校验源时间戳和新版固件同步诊断，失步期间阻止 MoveIt 执行，时间基准改变后重建 RGBD 的 TF 历史。时钟偏差由 Jetson 测量，不依赖 Mac 校时；固件周期同步和控制栈时间过滤需要配套部署。

运动不连贯或低速抖动时，可使用 [只读运动监控脚本](docs/motion-diagnostics.md) 在 Jetson 记录规划轨迹、JTC 参考/实际反馈与 STM32 指令，并离线分析；不改变控制器或电机状态。

## 本机开发

```bash
npm install
npm run tauri dev
```

### 一次更新 Mac 和 Jetson

本版须先安装带 `Identification.action`、`IdentificationControl.srv`、重力回归与摩擦配对、MoveIt 工作台的配套控制栈。配套脚本只更新桌面和 Bridge。新进程须声明 `identification_action_version=2`，并提供 `start_check`、0.030 rad 的预览起点检查和每姿力矩稳定性评价。旧接口不能执行新版辨识。要使用按实测姿态采样，还需控制栈与 Bridge 同时支持 `sampling_policy=measured_j123`，预览应回显六轴上限。POS_VEL 新预览须回显 `motor_speed_limit`，连续短窗须支持 `sampling_policy=pos_vel_plateau`。

### 安装到 macOS（`install:mac`）

```bash
npm run install:mac
```

会先构建 release 版 **Robot Console.app**，再原子安装到 `/Applications/Robot Console.app`；更新失败时恢复旧版本。仅需生成安装包时可运行 `npm run tauri build`。

安装版自带部署脚本和配套的 Bridge 源码。连接页「升级 Bridge」无需保留构建时的项目目录，Mac 上仍需有 Node.js、`ssh` 和 `rsync`。如果提示内置部署资源缺失，请重新安装完整的 `Robot Console.app`。三档摩擦往返要求配套的控制栈轨迹库。更新该库后再构建 Bridge，并配套更新桌面。核对[版本配套与部署顺序](docs/deploy-bridge.md#trajectory-upgrade)。

从 Finder/Dock 启动时，应用依次查找 `NODE_BINARY`、应用 PATH、`/opt/homebrew/bin/node` 和 `/usr/local/bin/node`，并在部署进度中显示实际路径。`NODE_BINARY` 无效时直接报错。仅通过 shell 初始化的版本管理器可在启动应用时提供 `NODE_BINARY` 绝对路径，应用不会执行 shell 启动文件。

调试版 `.app`：

```text
src-tauri/target/debug/bundle/macos/Robot Console.app
```

## Jetson Bridge（`deploy:bridge`）

Bridge 源码位于 `bridge/easy_debug_bridge`，依赖 ROS 2 Humble、Boost.Beast 和标准 ROS 消息包。

优先使用仓库脚本部署（比较 → 同步 → `colcon build` → 校验；可选备份与重启）：

```bash
npm run deploy:bridge -- --dry-run
npm run deploy:bridge -- --backup
npm run deploy:bridge -- --skip-sync --skip-build --restart
```

脚本默认连接 SSH host `jetson`（通用别名，`--host` / `$BRIDGE_DEPLOY_HOST`），远端工作区 `easy_debug_bridge`（相对远端用户 `$HOME`，即 `$HOME/easy_debug_bridge`，同步到 `src/easy_debug_bridge/`；`--remote` / `$BRIDGE_DEPLOY_REMOTE`，可为绝对路径或相对 `$HOME` 的路径），ROS overlay `Project/rebotarm-ros2-stack/install/setup.bash`（同样相对 `$HOME`；`--ros-setup` / `$BRIDGE_DEPLOY_ROS_SETUP`），端口 `8765`（`--port` / `$BRIDGE_DEPLOY_PORT`）。本地 package 路径相对仓库根目录解析（由脚本位置推导）。远端路径只允许 `[A-Za-z0-9._-/]`，拒绝 `~`、`.`/`..`、空段和以 `-` 开头的段。默认不同步删除远端多余文件；需要清理时再加 `--delete`。详见 `scripts/deploy-bridge.mjs --help` 与 `AGENTS.md`。

首次手工初始化工作区（脚本也会 `mkdir -p` 远端 package 目录）仍可：

```bash
mkdir -p ~/easy_debug_bridge/src
# 推荐用 npm run deploy:bridge，而不是整目录 cp 覆盖
cd ~/easy_debug_bridge
source /opt/ros/humble/setup.bash
colcon build --symlink-install --packages-select easy_debug_bridge
```

## 示例机器人环境

Bridge 部署并构建在 Jetson 工作区（示例）：

```text
~/easy_debug_bridge   # 默认 easy_debug_bridge，相对远端 $HOME
```

连接配置示例（主表单填 SSH；「高级」可改 Domain / setup；Topic 为内置默认）：

```text
SSH host: jetson                                  # 默认通用别名，按需修改
ROS setup: Project/rebotarm-ros2-stack/install/setup.bash    # 「高级」；相对远端 $HOME；也可填绝对路径
Remote port: 8765
Local port: 18765
URDF topic: /robot_description                    # 内置默认，界面不编辑
JointState topic: /stm32/joint_states             # 内置默认，界面不编辑
```

如果机器人使用其他 overlay（例如 URDF package 位于另一个工作空间），请在「高级」里把「ROS 环境脚本」改成对应 overlay 的 `install/setup.bash`。

左臂腕部 RGBD 点云默认订阅 `/cameras/left_arm/wrist/`；腕部 Gemini 305 使用 `left_wrist_camera.launch.py camera_backend:=gemini305`。Status → 硬件健康中的外置 RealSense D435i 独立启动 `rebotarm_gazebo/external_d435i.launch.py`，数据前缀为 `/cameras/external/d435i/`。请先在 Jetson 安装包含该入口的 ROS 栈，详见[双相机说明](docs/basic-features.md#external-d435i)。更换相机或多相机部署时可在连接配置中修改 RGBD Topic。 RGBD 预览使用独立 ROS Context / DDS participant、接收 executor 与每会话处理线程，按采集时刻等待 TF 并丢弃过期帧；桌面以订阅令牌隔离旧流，停流后最长 500 ms 隐藏旧点云。

## 验证

运行 `npm run bridge:baseline` 清点 12 类功能入口，生成 HTML 报告。通过实际转发端口可测只读查询和 RGBD 时延。详见[回归基线与测量](docs/bridge-baseline.md)。

功能变更须先跑全量单元测试，再执行桌面端构建：

```bash
npm test
npm run build
```

`npm test` 覆盖前端、Tauri/Rust、Bridge、安装与部署、运动诊断、手眼标定、电机离线测试、相机和 GitHub 工作流。分项命令见[测试说明](docs/basic-features.md#_14-测试命令)。

Bridge 建立隧道后可运行：

```bash
node scripts/smoke-bridge.mjs 18765
```

- 用户文档站点：[https://phamstered.github.io/rebotarm-debug-desk/](https://phamstered.github.io/rebotarm-debug-desk/)
- 基本功能与测试覆盖：[docs/basic-features.md](docs/basic-features.md)
- TODO / 待办列表：[docs/todo.md](docs/todo.md)
- 协议说明：[docs/protocol.md](docs/protocol.md)
- 架构说明：[docs/architecture.md](docs/architecture.md)
- 贡献 / Agent 规范：[AGENTS.md](AGENTS.md)

### 合并 PR 后关闭 Issue

在 PR 正文中为每个待关闭的 Issue 单独写一行 `Closes #123`。合入默认分支后，自动合并任务直接调用 **Close linked issues**，手动合并由同一工作流响应。工作流核对 GitHub 解析的关闭指令，只补关本仓仍打开的 Issue。普通引用、仅从侧栏关联的 Issue、跨仓引用和合并后重新打开的 Issue 均跳过。

若 API 请求失败，可在 **Actions → Close linked issues → Run workflow** 选择默认分支，填写已合并的 **PR 编号**重跑。也可在仓库内执行 `gh workflow run close-linked-issues.yml --ref main -f pr_number=123`。若合并后编辑过正文，工作流会从最近 10 次修订中检查合并前的最后一版。无法核实当时存在独立关闭指令时会跳过该 Issue，并在运行日志中说明原因。

核验任务的检出步骤使用 Node 24。它只从默认分支读取 `scripts/close-linked-issues.mjs`，不运行 PR 分支中的代码，也不保留 Git 凭据。

### Teleop 的 Graph / DDS 故障

Topic Graph 的「显示调试 Bridge」只控制本控制台节点，不会隐藏 STM32 或相机节点。Bridge 与一键 arm 启动使用进程级 Fast DDS UDP profile，避免损坏的 SHM 锁影响 ROS 发现；显式 DDS XML 环境变量可覆盖，详见 [架构](docs/architecture.md#console-managed-ros-transport)。升级此修复需要更新桌面、部署 Bridge，并更新/构建控制栈的 `joint_state_relay`；不需要改写外部 Star Arm 驱动。

Bridge 部署构建对所选包使用 `--cmake-clean-first`，避免 rsync 保留的源文件时间早于旧远端对象时漏编；不清理其他包。重启 Topic 可用 `--joint-state-topic` / `--command-topic` / `--status-topic` 配置，应用内升级自动使用连接 Profile 的值。


在配套 ROS 栈上，由桌面启动且关节组不变的 MIT 与 POS_VEL 轨迹预设可共用同一个 Controller Manager。每次切换仍须现场确认，停稳并明确关闭输出后才切换驱动。旧版插件沿用退出再启动流程。受管轨迹的启动进程与会话观察节点使用配套 ROS 栈的 Fast DDS 配置，每 350 ms 发送一次发现通告。显式指定的 DDS 配置优先，旧栈没有该文件时沿用原配置。Bridge 配置保持不变。

「回零并退出控制」需要逐次确认支撑和路径安全。受管 MIT 使用固件 RETURN，POS_VEL 调用六轴 JTC。两种预设均在核验关闭回执后有序卸载。请同步更新 Jetson 的 ROS 控制栈，详见[回零退出](docs/basic-features.md#受管-pos-vel-回零退出)。STM32 手动复位后若旧轨迹进程仍在，请确认现场支撑和夹爪可释放，再使用[强制退出](docs/basic-features.md#强制退出并恢复初始状态)。新版会在卸载前核验本次启动的关闭回执。

Status 控制模式支持「拖动示教」：六轴重力补偿/阻尼下手动拖动，夹爪可用手拨动，可保存姿态后切回 Trajectory 回放。需要配套 ROS 栈 `--mode=teaching` 支持；进入与退出需现场支撑确认，退出不会主动回零。见 [拖动示教说明](docs/basic-features.md#拖动示教六轴柔顺-手动夹爪)。

### 手眼标定

Navigation → **手眼标定**：Target / Context / Calibrate 对应 RViz 操作习惯，支持手动停稳采样、Mac 本地 OpenCV 求解、独立姿态复验及完整样本/外参导出；不依赖 RViz、MoveGroup 或深度图。详见 [已实现功能](docs/basic-features.md#上位机手眼标定)。

构建手眼计算模块需 OpenCV、pkg-config 与 nlohmann-json 开发头文件，macOS 可用 `brew install opencv pkg-config nlohmann-json`。`npm run prepare:handeye` 会生成并打包本地计算模块，`npm run tauri build` 自动执行该步骤；已安装应用无需这些开发工具。`npm run test:handeye` 覆盖检测、坐标变换方向、五种求解器、独立复验及采样时间/停稳边界，并纳入 `npm test`。

## Jetson Docker runtime

ROS 2 Humble 的独立容器构建、启动与 host/Docker 双路径验证入口见 [Docker 运行说明](docs/docker.md)。

Controller Manager 的启动、默认全部加载为 inactive 与按需启停位于左侧「控制模式」。详细行为见 [基本功能](docs/basic-features.md#控制模式与-controller-manager)。

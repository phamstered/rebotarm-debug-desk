# 部署 Jetson Bridge（`deploy:bridge`）

Bridge 源码在仓库 `bridge/easy_debug_bridge`，依赖 ROS 2 Humble、Boost.Beast 与标准 ROS 消息包。Jetson 上的 colcon 工作区可能与仓库不同步——**不要**用 ad-hoc `scp` / `rsync` 整目录覆盖远端 package，也不要把「colcon 成功」当成「当前进程已更新」。

可靠预览的逐帧认证使用 OpenSSL 3。Ubuntu 22.04 构建环境需安装 `libssl-dev`，启用选配 QUIC 时还需要 [MsQuic SDK 与 Zstd](./quic)。

## 一次替换桌面和 Bridge {#paired-update}

适用于已有安装的 macOS 和 Jetson。两个组件从同一个 Git 提交构建。脚本只切换 Robot Console 和指定的 Bridge 进程，保留控制栈、JTC 参数、micro-ROS Agent、固件和其他工作区包。**不会自动失能、使能、解除 Hold、恢复控制会话或发起辨识。**

**首次升级两项辨识服务前**，先核实旧控制会话已安全退出，再按[控制栈升级说明](https://phamstered.github.io/rebotarm-ros2-stack/build-run)更新 Jetson ROS 接口和规划配置。配套更新脚本只更新桌面与 Bridge。旧版没有能力声明时只用于判断能否安全更新，不能降级发起任务。

更新检查生成的 `Identification.action`、`IdentificationControl.srv` 接口、管理器、重力矩阵基底与摩擦回归、路径和桌面保护头文件。新进程须声明 `hello.identification_action_version=2`。控制栈运行时另查普通受管七轴轨迹的版本、占用和锁存。同步更新 `rebotarm_moveit_config`，按现场流程重启规划服务。

### 下一次更新

在 Mac 上进入项目目录，先预览。把 `jetson` 换成已经核对主机密钥、可以免交互登录的 SSH 别名。

```bash
./scripts/update-latest.command --host jetson --dry-run
```

预览读取当前版本、进程、端口、连接数、任务状态与七轴反馈，并比较远端源码。没有编译、远端写入或进程切换。文件时间戳不同也会出现在比较结果中。看到「暂不可切换」时先核对原因。

1. 导出仍需保留的样本，结束所有控制、标定、录制和采集任务。提前确认现场有可靠支撑及可用急停。由现场人员按设备既有安全流程确认七轴均已失能。
2. 保留 Bridge 进程，断开全部客户端并退出 Robot Console。整个更新期间不要连接或操作设备。脚本检查已有的七轴状态、端口连接及可观测任务，无法代替现场确认。
3. 在 Mac 上执行一次更新。

```bash
./scripts/update-latest.command --host jetson
```

启动器从项目的 GitHub `origin/main` 获取最新合并提交，在独立临时工作区运行 `npm ci` 和更新脚本。原目录的分支、未提交改动和依赖保持不动。也可将启动器单独复制到自己可执行的目录。独立副本默认使用 `$HOME/Project/easy_debug`，可用 `REBOTARM_DESK_REPO` 指定仓库。主机按 `--host`、`BRIDGE_DEPLOY_HOST`、`jetson` 顺序选择。

如需严格使用当前提交，在安装过依赖的干净工作区运行 `npm run update:all -- --host jetson`。可追加 `--dry-run`。此入口不会拉取其他版本。

### 安装要求和验证

- Mac 需要本项目的 [构建环境](./install)、可写的 `/Applications` 和已签名的 `Robot Console.app`。脚本校验应用标识、签名完整性、内置 Bridge 源码及构建 ID，并核对新进程路径和 PID。支持本机临时签名。
- Jetson 使用 Ubuntu 22.04、ROS 2 Humble、Python 3.10、`~/Project/rebotarm-ros2-stack/install/setup.bash` 和 `~/easy_debug_bridge` 下的独立包 `--symlink-install` 布局。需要配套的辨识接口、控制器与 JTC 测试依赖。仅适用于 ROS 域 0、`127.0.0.1:8765` 和标准的 `/stm32/joint_states`、`/stm32/joint_commands`、`/stm32/status`。自定义启动参数、其他端口或首次安装请使用分项部署。
- 预检要求反馈新鲜且七轴失能已核验，没有租约、切换、错误、轨迹交接保持或已报告的忙碌任务。某些状态查询仅对指定任务 ID 有效，请先在原会话确认任务均已结束。任何客户端仍保持连接时禁止切换。
- 两端按更新 ID 加锁后，先预装桌面。调用 `deploy:bridge` 使用的同一部署模块同步到独立工作区，低优先级、两路并行编译 Release，检查依赖并运行隔离测试，覆盖辨识、直接轨迹、JTC 接收时序和视觉核心。旧进程在准备期间继续使用原来的文件。若同名现场配置与仓库不一致，脚本停止并列出冲突路径。
- 切换前再次检查 PID、启动时间、监听者、映像、硬件启动标识、控制代次和序列号。只向已核对的进程句柄发出退出请求，逐项交换该包的源码、运行时构建产物和安装目录。保留额外的现场源文件。新编译的测试与 CMake 缓存留在候选工作区，生产 `build/easy_debug_bridge` 仅保留安装所需的文件。要在生产路径重新执行 CTest 须先重新构建。
- 只有 ROS 包路径、运行二进制、监听地址、`hello` 版本、辨识和轨迹能力及连续七轴反馈都匹配，才启动新桌面。确认输出「完成」后手动重连。重连不会恢复运动许可。可从摩擦力辨识页导入之前保存的样本进行只读复算。

POS_VEL 重力辨识升级后，预览应返回当次会话的 `motor_speed_limit`。使用连续短窗须确保控制栈、Bridge 和桌面都支持 `pos_vel_plateau`。若提示速度或采样策略不匹配，先核对配套版本与会话限速。旧预览不能复用。

### 在隔离环境验证两个辨识服务

`scripts/smoke-managed-identification.py` 用真实 Bridge、受管 JTC、模拟 MCU 和控制栈的 `smoke_gravity_controller.py` 夹具验证任务。仅在 `--network none`、不透传硬件和主机 DDS 的独立 Linux 容器运行，检查只有回环接口启用，固定使用本机域 209。此测试不在现场更新脚本内执行。

加载 Humble 和已编译的配套控制栈、Bridge 两个 overlay。控制栈须包含 `microros_stm32h723_bridge` 和 `rebotarm_moveit_config`。从桌面仓库根目录运行，`STACK` 指向匹配控制栈的源码根目录。

```bash
export ROS_LOCALHOST_ONLY=1 ROS_DOMAIN_ID=209
export FASTRTPS_DEFAULT_PROFILES_FILE="$STACK/src/joint_state_relay/config/fastdds_udp.xml"
export PYTHONPATH="$STACK/src/plugin/microros_stm32h723_bridge/test:$PYTHONPATH"
python3 scripts/smoke-managed-identification.py --full --poses 12
TEST_STOP_SERVER=1 python3 scripts/smoke-managed-identification.py --full --measured --poses 24
TEST_STOP_SERVER=1 python3 scripts/smoke-managed-identification.py --full --measured-j123 --poses 12
python3 scripts/smoke-managed-identification.py --full --measured-j123 --poses 24
python3 scripts/smoke-managed-identification.py --preset gravity_pos_vel --full --poses 12
TEST_POS_PLATEAU=1 TEST_GRAVITY_SPEED=0.5 python3 scripts/smoke-managed-identification.py --preset gravity_pos_vel --full --poses 24
python3 scripts/smoke-managed-identification.py --wide --full --poses 24
python3 scripts/smoke-managed-identification.py --preset friction
TEST_COMPENSATION=1 TEST_SWEEP_PROFILE=triple python3 scripts/smoke-managed-identification.py --full --poses 12
TEST_GRAVITY_TABLE_HOLD=1 python3 scripts/smoke-managed-identification.py
TEST_GRAVITY_TABLE_HOLD=1 python3 scripts/smoke-managed-identification.py --preset gravity_pos_vel
```

`--preset` 仅为隔离测试夹具的用例名称。实际控制使用普通 MIT 或 POS_VEL 轨迹。重力用例核对驱动身份、预览、确认、独占、取消、停稳与 12 / 24 姿回归。力矩由独立物理模型合成。`--measured` 注入第 1 姿 J1、J3 角度偏差。`--measured-j123` 仅用于 MIT 小行程，向模拟反馈注入第 1、2、3、5 姿的实测角度，检查新策略的固定容差、窗口净空和复核关节。保持到下一段真正起步再撤掉反馈偏差，避免预检期间人造的位置跳变。摩擦验证 J1 往返和分档配对。保护测试注入低净空并核查锁存与拒绝。`TEST_COMPENSATION=1` 仅在此隔离用例中使用，向模拟会话应用重力结果并回读，复用该模型完成摩擦往返，再核验单轴应用、关闭摩擦和恢复 URDF。模拟关闭后核验卸载。测试不覆盖真实接线、运动安全和负载精度。

### 失败与恢复

终端打印阶段、更新 ID 和备份位置。收到中断时，脚本在替换前的检查点取消。若已进入交接，优先核对结果。切换前失败不会停止原 Bridge。切换中若新进程退出或版本核验失败，在确认仍无客户端和控制占用、进程身份可核实时，脚本自动恢复旧版，重新核验反馈后恢复桌面文件。若仅新应用启动失败，两端的新版文件均保留，核对日志后可重新打开应用。

- Mac 上一版保存在 `/Applications/.robot-console-releases/<ID>/previous.app`。
- Jetson 对应目录为 `~/easy_debug_bridge/.console-releases/<ID>/`。成功后 `swap/` 保留原来的三个包目录，`candidate/` 留存编译工作区。用 `before.json`、`target.json`、`receipt.json` 核对版本、映像和最终状态。检查 `ctest.log`、`bridge.log` 和 `restore.log` 定位失败。自动回退后 `swap/` 保存的是本次未启用的版本。
- 遇到 SSH 中断、其他进程接管或切换后出现新会话时，若无法确认结果，保留两端文件和锁。先停止后续更新，检查现场与对应 ID 的回执，用 `--dry-run` 复核实际 PID 和版本。不要直接删锁、覆盖运行目录或批量杀进程。若确认未切换或已回退，可在验证没有更新进程、两端版本一致且设备空闲后清理对应的遗留锁，再运行更新。锁位于 Mac 的 `/Applications/.robot-console-update-lock` 和 Jetson 的 `~/easy_debug_bridge/.console-update-lock`。

## 在应用内升级

版本不匹配时，点击「升级」会按当前 SSH Profile 调用 `deploy_bridge`，同步、构建并重启 Bridge（`--restart`）。升级不会烧录 STM32，也不会同步 ros2-stack。Mac 需有 Node.js、`ssh` 和 `rsync`。

安装版默认从 `Robot Console.app/Contents/Resources/bridge-deploy/` 读取 `scripts/deploy-bridge.mjs` 和 `bridge/easy_debug_bridge/`，无需保留项目目录。内置资源缺失时应用会提示重新安装，不会搜索当前目录。

`npm run tauri dev` 直接使用项目源码。若显式设置 `REBOTARM_DEBUG_DESK_ROOT`，安装版和开发版都会优先使用该目录中的脚本和源码。请只指定可信且与桌面版本匹配的目录。应用通过 `--local-package` 指定同一根目录下的 Bridge 包，`BRIDGE_DEPLOY_LOCAL` 只影响手动运行的部署脚本。

## 直接轨迹版本配套 {#trajectory-upgrade}

使用摩擦自动往返或直接轨迹时，先确认没有执行中或待核验的控制任务。Bridge 重启会丢失内存中的任务记录。

1. **先更新并重新打开桌面应用。** 新桌面仍可读取旧版任务结果。若跳过 Bridge 升级，旧版仍按 Topic 和原来的反馈检查执行。
2. 在配套控制栈 overlay 上构建、更新 Jetson Bridge 并重启。自动摩擦和重力使用 `identification_action_version:2`，单独核实控制栈能力。旧接口不再用于辨识运动。
3. 重新连接，核对运行中的 `bridge_build_id`。兼容模式下 `hello.trajectory_action_supported:true` 表示支持 JTC Action 结果。执行前仍需对应的控制器 active 且 `follow_joint_trajectory` Action 可用。

新版 Bridge 会在发送前拒绝未声明支持新结果的旧客户端。详见[直接轨迹协议](./protocol#direct-jtc)。这次执行通道调整无需更改 JTC 容差或更新 STM32 固件。

## 推荐命令

```bash
npm run deploy:bridge -- --dry-run
npm run deploy:bridge -- --backup
npm run deploy:bridge -- --skip-sync --skip-build --restart
```

脚本：`scripts/deploy-bridge.mjs`（`npm run deploy:bridge`）。流程概览：比较 → 同步 → `colcon build` → 校验；可选备份与重启。

## 参数

| 项 | 示例值 | 覆盖方式 |
|---|---|---|
| SSH host | `jetson`（通用别名） | `--host` / `$BRIDGE_DEPLOY_HOST` |
| 远端工作区 | `easy_debug_bridge`（相对远端 `$HOME`；同步到 `src/easy_debug_bridge/`；可改为绝对路径） | `--remote` / `$BRIDGE_DEPLOY_REMOTE` |
| ROS overlay | `Project/rebotarm-ros2-stack/install/setup.bash`（相对远端 `$HOME`） | `--ros-setup` / `$BRIDGE_DEPLOY_ROS_SETUP` |
| 端口 | `8765` | `--port` / `$BRIDGE_DEPLOY_PORT` |
| SSH 端口 | ssh config / 22 | `--ssh-port` / `$BRIDGE_DEPLOY_SSH_PORT` |
| 私钥 | （可选） | `--identity-file` / `$BRIDGE_DEPLOY_IDENTITY_FILE` |

脚本内置默认值是通用值（见 `--help`），请按你的机器覆盖。本地 package 相对仓库根目录解析；远端相对路径以远端用户 `$HOME` 为基准。远端路径只允许 `[A-Za-z0-9._-/]`，拒绝 `~`、`.`/`..`、空段和以 `-` 开头的段；SSH host 拒绝空白、shell 元字符和以 `-` 开头的值。

可用 `--host` / `--remote` / `--ros-setup` / `--port` 或环境变量 `BRIDGE_DEPLOY_*` 覆盖。默认**不加** rsync `--delete`，以保留远端自定义消息/扩展；需要清理时再加 `--delete`。

更多 flags 见：

```bash
node scripts/deploy-bridge.mjs --help
```

## 部署后校验（脚本默认打印）

1. `ros2` 解析到的 `bridge_node` 是否位于远端 `install/` 树
2. `/proc/<pid>/exe` 是否与解析到的安装二进制一致
3. 是否监听 `127.0.0.1:8765`
4. 不一致时必须显式 `--restart` 才会替换进程；不要手动 `pkill` 误伤其他节点
5. 桌面端重连，或 `node scripts/smoke-bridge.mjs <localPort>`

阶段失败会标注 `ssh` / `compare` / `backup` / `sync` / `build` / `verify` / `restart`。

## 首次手工初始化（可选）

脚本也会 `mkdir -p` 远端 package 目录。若需手工建工作区：

```bash
mkdir -p ~/easy_debug_bridge/src
# 推荐用 npm run deploy:bridge，而不是整目录 cp 覆盖
cd ~/easy_debug_bridge
source /opt/ros/humble/setup.bash
colcon build --symlink-install --packages-select easy_debug_bridge
```

## 测试

`npm run test:deploy` 覆盖参数解析、rsync 参数、远端脚本与校验输出解析，**不要求**真实 Jetson。现场可达时再跑完整 deploy + `--restart`。

桌面端日常拉起 Bridge 仍由连接流程中的 `start_session` 负责；本脚本负责让远端 **install 树**保持最新。

Bridge 身份常量由 `npm run generate:bridge-build-id` 写入 `bridge_build_id.hpp` 与 `src/bridgeVersion.ts`。修改 Bridge 源码后请重新生成并提交。

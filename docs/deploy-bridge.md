# 部署 Jetson Bridge（`deploy:bridge`）

Bridge 源码在仓库 `bridge/easy_debug_bridge`，依赖 ROS 2 Humble、Boost.Beast 与标准 ROS 消息包。Jetson 上的 colcon 工作区可能与仓库不同步——**不要**用 ad-hoc `scp` / `rsync` 整目录覆盖远端 package，也不要把「colcon 成功」当成「当前进程已更新」。

可靠预览的逐帧认证使用 OpenSSL 3。Ubuntu 22.04 构建环境需安装 `libssl-dev`，启用选配 QUIC 时还需要 [MsQuic SDK 与 Zstd](./quic)。

## 在应用内升级

版本不匹配时，点击「升级」会按当前 SSH Profile 调用 `deploy_bridge`，同步、构建并重启 Bridge（`--restart`）。升级不会烧录 STM32，也不会同步 ros2-stack。Mac 需有 Node.js、`ssh` 和 `rsync`。

安装版默认从 `Robot Console.app/Contents/Resources/bridge-deploy/` 读取 `scripts/deploy-bridge.mjs` 和 `bridge/easy_debug_bridge/`，无需保留项目目录。内置资源缺失时应用会提示重新安装，不会搜索当前目录。

`npm run tauri dev` 直接使用项目源码。若显式设置 `REBOTARM_DEBUG_DESK_ROOT`，安装版和开发版都会优先使用该目录中的脚本和源码。请只指定可信且与桌面版本匹配的目录。应用通过 `--local-package` 指定同一根目录下的 Bridge 包，`BRIDGE_DEPLOY_LOCAL` 只影响手动运行的部署脚本。

## 直接轨迹版本配套 {#trajectory-upgrade}

使用摩擦自动往返或直接轨迹时，先确认没有执行中或待核验的控制任务。Bridge 重启会丢失内存中的任务记录。

1. **先更新并重新打开桌面应用。** 新桌面仍可读取旧版任务结果。若跳过 Bridge 升级，旧版仍按 Topic 和原来的反馈检查执行。
2. 更新 Jetson Bridge 并重启。摩擦自动往返需要在含 `friction_sweep.hpp` 的 ROS 2 控制栈 overlay 下构建。缺少该头文件或需要单侧往返而头文件过旧时，先更新控制栈。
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

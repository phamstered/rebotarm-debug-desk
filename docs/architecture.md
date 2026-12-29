# Architecture

Product name: **Rebotarm Debug Desk** · repository: [`phamstered/rebotarm-debug-desk`](https://github.com/phamstered/rebotarm-debug-desk).

The npm package is `rebotarm-debug-desk`; Tauri `productName` / window title / `/Applications` install still ship as **Robot Console** (`Robot Console.app`) until a separate code rename.

## 系统架构 · System architecture

桌面端通过 **SSH 隧道** 访问 Jetson 上控制端口只监听 `127.0.0.1` 的 WebSocket Bridge；**Mac 从不直接加入 DDS**。SSH 提供认证、主机密钥校验与控制通道加密。原生客户端在可信内网默认协商单次、单对端的明文 WebSocket 图像预览，控制接口不会暴露在此端口。直连 WebSocket 用会话密钥校验每帧的完整性和序号，图像内容可被网络中的其他设备读取。不可信网络应关闭「内网直连预览（明文）」。见[预览传输](./quic)。

<SystemArchitecture />

兼容 Bridge 的[可选 FastSAM 后端](./fastsam)在现有检测工作线程中运行。Jetson 管理员安装本机 TensorRT 引擎，模型路径只从本地配置解析。客户端不能上传引擎或指定模型文件。订阅和在途任务共享推理上下文，输出沿用同帧 RGBD 消息，推理超时不保留上一帧框。

## Jetson Runtime

可选部署将感知、任务持有与执行放到 [ROS 2 控制栈](https://github.com/phamstered/rebotarm-ros2-stack/blob/main/docs/runtime.md)。C++ 感知组件读取原始 RGBD、时间、相机内参和采集时刻的 TF，独立追踪三维框。Robot Runtime 处理本机 Action 和远程监督请求，统一记录受理、进度、停止与终态。无 Mac 或网络预览时，本机任务可继续。远程监督任务离开所属页面时请求取消，失联后由 Jetson 的 3 秒租约兜底。

| 功能 | Jetson | Mac |
|---|---|---|
| 任务与回执 | Runtime 持有编号与 SQLite 日志。Gateway 限制请求字段、绑定会话并转发 | 通过现有 SSH 隧道提交、查询或取消，断线后不重发 |
| 感知 | 独立节点检测、选择和核验。Gateway 将[同帧观测](./runtime-perception)与预览匹配 | 根据 RGB、深度、内参和 TF 重建点云并画框 |
| 预览 | 默认使用内网直连 WebSocket，失败时回退隧道。按需发送二进制 RCD1。普通预览可选[经认证的 QUIC 数据报](./quic) | Rust 核验和重组。丢失无法恢复时丢弃整帧，连续失败切回可靠预览 |

使用[独立启动步骤](./connect#runtime-gateway)启用 Gateway。默认 Bridge 仍支持旧版管理与调试。Gateway 模式由服务端声明，桌面不能通过修改一个字段接管执行器。此模式拒绝旧入口的运动、控制器切换、自动标定与回放。显式 DISABLE 仍可用，需核实现场支撑和后续固件回执。兼容驱动库仍注册部分 ROS 发布者及客户端，启动专用标定持有进程前需退出 Gateway。

## 兼容模式数据流 · Data flow

Topics、HardwareStatus 和 JointState 经 Bridge 进入桌面。电机命令 `joint_command` 经 ROS Topic 下发，断开时若命令流仍在运行，先请求 **DISABLE**。直接轨迹 `trajectory_command` 由 Bridge 交给 JTC Action，执行结果按原任务编号返回。

<DataFlowDiagram />

字段与操作语义见 [Bridge 协议](./protocol)。

## Data path（文字说明）

1. React / Three.js UI 通过 Tauri `invoke` 驱动 Rust SSH session manager。
2. Rust 建立本地端口转发：本机端口 → Jetson `127.0.0.1:8765`。
3. 安装版由 Rust 会话管理器连接本地转发端口上的 WebSocket，WebView 使用原生 IPC 请求和有界二进制拉取。纯浏览器开发环境保留直接 WebSocket 适配器。
4. Jetson 上的 `easy_debug_bridge`（C++ / Boost.Beast / rclcpp）接入 ROS 2 Humble graph（含 Micro XRCE-DDS Agent 暴露的实体）。

## Connection sequence

1. Desktop checks `ssh` in batch mode.
2. Desktop sources `/opt/ros/humble/setup.bash`, the configured robot overlay, and the Bridge overlay.
3. Desktop starts the Bridge if its configured loopback port is not listening.
4. Desktop starts `ssh -N -L` local forwarding.
5. The native runtime opens the control WebSocket on the actual SSH-forwarded port. The main WebView attaches using its native window identity and connection epoch. A supporting Bridge binds separate preview and on-demand resource sockets to that control session on the same forward.
6. UI requests Topic discovery and the node/topic endpoint graph, then subscribes to URDF and JointState topics.
7. Topic Graph applies a deterministic force layout before rendering publisher → topic → subscriber SVG edges. A Node is a rounded rectangle and a Topic is an ellipse. Selecting a Topic creates a read-only Bridge subscription and focuses the graph; selecting a Node opens its details in Inspector.
8. Inspector requests `topic_info` / `node_info` from Bridge on demand. The Bridge reads current ROS graph endpoint metadata, including GID and QoS, without running remote CLI commands. Monitor Panels accept numeric fields picked from Inspector, including multiple fields per Panel; time-series charts plot a 30s sliding window, while bar, pie, and gauge charts use the latest value per field.
   Monitor 的运动误差模板由桌面端从既有 JointState/JTC `topic_message` 计算，`monitor://motion-errors/` 是仅用于图表持久化的本地派生序列，不是 ROS Topic，也不向 Bridge 订阅或发布。控制器源 Topic 在模板存在时订阅，与 Robot View / Inspector 按消费者共享；诊断不参与运动安全判断。
9. The Bridge uses installed ROS 2 type support to decode unfamiliar message types into nested JSON. Inspector shows the resulting fields (and compact metadata plus Canvas preview for Image topics, which retain their binary transport).
10. The desktop reads `controllers_info` over the existing WebSocket every second. A single persistent Bridge ROS client and cache serve both controller lists and motion health, including builds without MoveIt. Cached reads do not create ROS requests; manual refresh and control pre/post checks wait for a query dispatched after their request. Failure retains timestamped last-success rows for read-only display while invalidating availability and control permission. Topics, Motion and Status share the connection-scoped snapshot; Activate/Deactivate remains Motion-only and uses the existing confirmed native SSH operation followed by a new Bridge verification.
11. Robot View subscribes to the active arm trajectory controller's state and uses its six joint names for local six-dimensional TCP IK preview. Releasing a drag preserves the preview; explicit confirmation submits a root-frame TCP pose through the same Bridge MoveIt state machine used by saved positions and joint adjustment. The optional prismatic gripper is independent of arm IK. Its calibrated metre target is planned as `gripper` or `arm_with_gripper` and executed through the dedicated `gripper_trajectory_controller` plus the arm controller. An ACK confirms admission; completion requires Action success and fresh measured stop/arrival feedback.
   PositionMotion 分别校验 JointState Broadcaster 的 `/joint_states` 和各 JTC 的 `actual.positions`。两路反馈独立发布，Bridge 不按两者的位置差判断能否启动或继续运动。Broadcaster 订阅采用与现场 RELIABLE 发布端兼容的 BEST_EFFORT/VOLATILE QoS。Bridge 同时校验其源时间和接收时间，重复帧不能续期。配置的 STM32 JointState 输入仍用于固件时钟、实测起点、限位及停止/到位验证。取起点和发前复核时，六个臂轴的实测位置允许在各自限位外最多 0.01 rad。规划起点使用限制到最近边界的副本。等待 `plan_only` 结果时，健康检查不逐帧判断实测臂轴位置是否越界。发前起点偏差和执行期保护始终读取原始反馈。Broadcaster 夹爪已经是米制，只有原始 STM32 反馈需要标定换算。轨迹跟踪误差由 JTC 在控制周期内按控制器配置处理。
12. Global toolbar operations that need host access bypass the WebSocket Bridge: Tauri runs a fixed, validated SSH command to start/stop `ros2 bag record -a`, while diagnostics snapshots are assembled in the WebView and written through a size- and extension-checked Rust command.
13. Data Collection uses the Tauri `data_collection_action` command over SSH. A bundled Python adapter starts the installed `rebotarm_vla.lerobot_recorder` with the configured Jetson LeRobot Python, calls its fixed Trigger services using the system ROS Python, and tracks the launched PID plus Linux process start identity. Dataset images, videos and parquet files stay on the Jetson. The adapter does not publish robot commands or change controllers; finishing signals only its matching recorder and allows it to finalize normally.
14. Native arm-mode operations stream allowlisted lifecycle stage markers from the fixed SSH script through a per-call Tauri IPC Channel. The UI binds each stream to its operation and connection generation; it never derives completed stages from elapsed time. Control-log visibility uses per-application-process, per-SSH-profile byte baselines for all allowlisted files. The Jetson reader validates file identity and a boundary digest to distinguish append from truncation/replacement; restarting the desktop resets the visible session without deleting remote logs. Log initialization is not a prerequisite for stopping or disabling hardware.

## URDF assets

Robot View 的关节调整使用按关节名保存的角度预览；模型拾取选择独立旋转轴，切换所选关节保留其他已编辑目标。确认执行将编辑映射和运动时长发送给 Bridge，未编辑轴继续从 ROS 实测反馈取得，并添加路径保持约束。定时运动先通过 `/move_action` plan-only 碰撞规划，再在 Jetson 校验并重定时轨迹并校验整段样条速度/加速度上界，通过 `/execute_trajectory` 执行完整路径；规划与执行共享取消、断线和运动锁。桌面不直接发布 MIT 或拆分中间点，Mac 不加入 DDS。协议能力标志防止旧 Bridge 静默忽略时长；未指定时长的既有点位请求继续使用原 MoveGroup 执行路径。

The URDF XML remains a ROS Topic payload. For each `package://` URI, the desktop requests the resource from the Bridge. The Bridge resolves the package with `ament_index_cpp`, lexically checks that the requested relative path stays inside the package before following resource symlinks, and returns raw bytes in an `RCR1` WebSocket binary response when `encoding: "binary"` is requested. Requests without encoding retain the Base64 JSON response. Each file is limited to 64 MiB. This preserves traversal protection while supporting ROS 2 `--symlink-install`. The desktop creates temporary blob URLs for Three.js. Relative Collada textures are fetched and rewritten before loading.

The desktop retains one parsed Robot View scene (including camera/controls) after its first visit across both center tabs and main navigation. Hidden views stop their R3F frame loop and cancel TCP drags; incomplete loads are aborted instead of retained. Mesh and texture loading must finish before the scene is published. A connection-scoped 128 MiB LRU caches completed resource bytes and deduplicates concurrent requests. Each consumer can cancel independently; the last cancellation removes its pending request, timeout and listeners, stops subsequent resource requests, and rejects obsolete results. Already-sent server reads are not interrupted. Failed or oversized cache entries are not retained. Disconnect/reconnect clears the cache and scene; changing URDF releases old geometry/materials/textures and Blob URLs. Resource modifications at the same URI become visible after reconnect.

The control socket owns subscriptions, target selection, motion leases and task requests. The receive-only preview channel carries Image, RGBD and target frames. A separate resource channel transfers model files on demand. Each channel uses its own binding key scoped to a live owner. Rust never forwards either key to a WebView. The three sockets share SSH and network capacity.

ROS callbacks enqueue messages rather than waiting for socket writes. A per-session writer drains ordered replies, task events, hardware status and retained descriptions ahead of coalesced topic updates, with a bounded burst for fairness. The motor writer re-evaluates freshness including time in the queue. Reliable overflow terminates the affected session and existing recovery rules apply. RGBD and tracking workers still require a successful synchronous write before updating the selectable frame. Legacy inline resources can still block their own connection.

Consumers in different windows share a native registry. Inspector releases its interest when hidden, while Monitor, motion and hardware feedback retain their own interests. The Bridge fans out ordinary messages only to interested connections. The final consumer releases the corresponding ROS subscription. A late subscriber to an already-shared robot description receives the retained XML. The safety subscriptions in BridgeNode remain independent.

Motion / Robot View's left-arm wrist RGBD preview uses a separate Bridge session and the `/cameras/left_arm/wrist/` namespace. The Gemini action explicitly selects `camera_backend:=gemini305` with `rebotarm_gazebo/left_wrist_camera.launch.py`. The Status startup selector passes a named `gemini_profile` to a new driver only. It defaults to `realtime` (640 × 480), with `preview` and `full` available. The driver publishes aligned depth and synchronized color. For Gemini 305 the URDF supplies the calibrated wrist mount and the camera driver publishes the optical frames. The real-arm launch feeds `robot_state_publisher` from clock-guarded `/robot_feedback/tf_joint_states`, while Robot View uses calibrated `/robot_feedback/joint_states`. These paths preserve measured joint positions and keep the calibrated wrist transform current independently of ros2_control's `/joint_states`.

Status manages the eye-to-hand D435i separately. The native camera operation uses the current profile, page reservation and remote lock, without creating a controller transaction. The SSH helper runs `rebotarm_gazebo/external_d435i.launch.py` and checks for fresh color and aligned depth from `/cameras/external/d435i`. The `arm-d435i.pid` record binds the launcher to its process start time, user and ROS domain. Restart checks the process group leader and exact command, and signals only the verified launcher via pidfd. Unresolved DDS metadata cannot prove ownership or readiness. Wrist management retains the legacy `arm-realsense` files. External calibration must supply the transform from the robot base to `d435i_link` before base-frame projection.

RGBD reception uses a private ROS context (and therefore a separate DDS participant), an `easy_debug_rgbd_receiver` node and a `SingleThreadedExecutor`. Large image fragments cannot occupy the same DDS ingress as capture-time TF and control feedback. The receiver context inherits the Bridge domain and initialization options; its callback group is excluded from automatic executor registration. Subscription creation and retired-subscription destruction run as queued jobs outside that executor's `spin_some`, avoiding Fast DDS waitset races during unsubscribe. Clients with the same RGB, depth and CameraInfo topic combination share one set of three ROS subscriptions. Receiver callbacks fan shared image references into independent, bounded client queues; preview size, rate, target frame and tokens remain per-client. Each client has a native processing worker; unsubscribe first invalidates and joins that worker, then queues its session for receiver-thread cleanup. The last session releases the shared subscriptions outside executor waits; cancelling one client preserves the others. The cancellation ACK follows all prior frame sends. Three-frame, volatile RGB and depth queues with publisher-compatible reliability retain the newest source timestamps and select the latest mutually nearest pair within the allowed skew. New images wake the worker, which limits each client against a monotonic send deadline. Image callbacks only receive data; the worker performs nonblocking TF lookups at the image capture timestamp, retrying a pending pair for at most 150 ms. A consumed pair is not reused. Time invalidation, epoch changes, missing streams and encoding errors retain explicit status and recovery behavior.

On a token-aware Bridge, AI view can subscribe to a complete typed trio under `/cameras/left_arm/wrist/preview/`. The Gemini 305 full-profile image_transport plugin samples the rectified RGB and registered depth in the camera process, before DDS serialization. It uses the same 4× stride and scales K and P by 1/4. The ROS graph already shared with the UI supplies discovery. The fallback watchdog tracks accepted captures separately from the display deadline. It rechecks for arrival on a runnable animation frame before replacing a stalled subscription. This selection is local to the view and never rewrites the saved camera profile. Custom sources, non-default bounds, detection and hand-eye capture keep their original topics.

AI mode opts into observation-only RGB on its existing RGBD subscription. The worker retains one recent color sample, independent of the capture waiting for TF. A stalled depth or TF path can therefore still yield fresh color while the clock is valid. These WebSocket frames have no pose, depth, detection or pick identity. The UI invalidates sampling and jogging until a complete verified group returns. In AI mode the desktop retains the two image planes for display and sampling and skips full 3D projection. Ordinary 3D view continues to project complete groups.

The older RGB/depth source timestamp must remain within 500 ms at processing/sending. The metadata reports `frame_age_ms` measured on Jetson at packaging, and the desktop subtracts it from its local 500 ms receive lease; unknown SSH/network delay is not represented as a guaranteed end-to-end deadline. Desktop RAF coalescing keeps RGB, depth, intrinsics and pose together, hides the old cloud on an explicit failure, and expires stalled streams using monotonic time. A client-generated `subscription_id`, echoed in ACKs and success/error frames, rejects obsolete subscription data when the Bridge advertises support; legacy Bridges retain interest/configuration filtering without strong same-configuration lease isolation. Bounded WebSocket write deadlines interrupt slow clients without changing Beast framing or blocking the ROS reception executor. A camera driver installed under another namespace or without aligned depth will not produce complete preview frames.


## Bridge deployment

Agents and developers should deploy the Jetson package with `npm run deploy:bridge` (`scripts/deploy-bridge.mjs`) rather than ad-hoc SSH copy steps. The script syncs into `<remote>/src/easy_debug_bridge/` (remote workspace defaults to `easy_debug_bridge` resolved against the remote user's `$HOME`; override with an absolute or `$HOME`-relative path via `--remote` / `$BRIDGE_DEPLOY_REMOTE`; `.`/`..`/`~` segments are rejected), runs `colcon build --symlink-install --packages-select easy_debug_bridge` after sourcing Humble and the robot overlay, then checks the resolved `bridge_node` and loopback listener. Restarting the process that owns `127.0.0.1:8765` requires an explicit `--restart` flag. Desktop `start_session` remains responsible for day-to-day Bridge bring-up over SSH once the install tree is current.

The macOS-only [paired updater](./deploy-bridge#paired-update) builds the app and Bridge from one checkout. Its optional launcher fetches main into a detached worktree. The updater uses the existing installer in a staging directory and the deployment module in a separate colcon workspace. SSH runs a standard-library helper from the checkout with read-only WebSocket probes. It targets the existing loopback listener, checks disabled hardware and client inactivity, and signals only the verified process through a Linux pidfd. Package directories are exchanged individually on the same filesystem. The updater validates the new process, build ID, capabilities and live feedback before launching the app. An ambiguous handover preserves both backups and locks. No desktop IPC, ROS control service or WebSocket operation was added.

The installed macOS app loads `scripts/deploy-bridge.mjs` and `bridge/easy_debug_bridge/` from `Contents/Resources/bridge-deploy/`. Missing resources prompt reinstallation. The app never scans the working directory for a replacement. Development builds use the source tree. An explicit `REBOTARM_DEBUG_DESK_ROOT` takes precedence in both cases. Native deployment passes the package from the same root as the script via `--local-package`, overriding `BRIDGE_DEPLOY_LOCAL`.

The Mac still needs Node.js, `ssh` and `rsync`. Native deployment resolves Node via `NODE_BINARY`, then the inherited PATH and macOS Homebrew install locations. Invalid explicit overrides fail without fallback. The process API launches Node directly with a child-scoped PATH for helper tools. It never evaluates a login shell or shell startup file or changes the global environment.

## Current limits

多窗口开发分支的 Monitor 有独立原生采集路径：`runtime::route → monitor::History → native_monitor_history → MonitorReplay → Monitor charts`。采集在每窗口预览最新帧覆盖前完成，订阅归原生会话所有；隐藏 WebView 不读取或绘制历史，但不会停止采集。历史按单调接收时间保留有界原始 JSON 字节，每次 IPC 分批解码；历史回放不会重新进入实时消息监听器。断线、截断和 Live/bag 时间域切换明确重置，诊断配对在暂停/配置边界清除。具体预算与游标字段见[协议](./protocol#原生-monitor-历史多窗口开发分支)。

Monitor 编辑配置使用独立 `documents::Documents` 原生写入器，以应用数据目录文件为准，互斥内比较 revision 并原子替换。Topics 和 Monitor 持有只含布局/曲线定义的配置副本，用小型失效通知按需重新读取；采样点保留在 Monitor 展示状态中，原始消息历史保留在 Rust 连接中，二者都不进入配置文件。旧 localStorage 只作为首次迁移来源，所有原生 App 实例不再持续写回该键。版本不符和文件错误不会转为默认空配置并覆盖原文件。姿态库与动作组同样使用版本化原生写入器，保留旧文件路径，并以记录基线防止陈旧草稿覆盖。离线管理入口复用唯一 Motion WebView；带版本的标签导航保存在原生快照中，供懒创建或独立窗口接收。离线入口先经原生会话串行交接完整 Profile，再导航已有页面；Profile 带独立递增版本，页面离线时也应用配置。原生任务或迁移未结束时拒绝切换，连接中的配置不能由离线入口覆盖；导航等待匹配的配置后应用。姿态与动作组草稿按机器人标识保留在唯一 Motion 页面中，原始样本和图像不随配置广播。

- One desktop session profile at a time.
- Older Bridges without ordinary unsubscribe support retain dormant non-image subscriptions until disconnect.
- Message decoding uses an explicit standard-type registry.
- Binary meshes are streamed in 16 KiB chunks within one WebSocket message. The desktop assembles a full response in memory. Legacy Base64 remains supported. No disk cache is used.
- Monitor provides live numeric charts and Jetson-side `ros2 bag play` (SSH); downloading, indexing and client-side bag parsing remain follow-up work. TF visualization is not part of this vertical slice. The toolbar can record all topics on the Jetson.
- Topic Graph can visualize every discovered type. Inspector detail queries read ROS graph metadata; live data viewing requires the corresponding message type support in the Bridge ROS environment.
- Motion controller management targets `/controller_manager` and supports confirmed Activate/Deactivate. Topics controller cards stay read-only. For direct trajectories, the Bridge checks the selected controller and its `~/joint_trajectory` subscription, then sends a single goal to its `~/follow_joint_trajectory` Action.
- TCP dragging retains a center sphere for free translation in a fixed camera-facing plane, alongside independent XYZ translation and axis rotation in base/tool frames. Numeric RPY uses fixed XYZ axes; quaternions carry the target pose. A held target is independent of feedback and of the local IK preview.

## Status log reader

Status has four health-summary tabs. The control tab reads allowlisted Jetson text logs through native Tauri commands (`read_control_log` / `download_control_log`) over authenticated SSH; logs do not pass through the ROS Bridge or DDS. The native reader chooses fixed cache files or the latest `ros2_control_node_*.log`, checks the resolved directory boundary and regular-file type, and limits tail reads to 128 KiB / 2000 lines and complete downloads to 32 MiB. SSH reads time out locally after 15 seconds and remotely after 10 seconds. Hidden tabs/windows stop scheduling reads and discard pending replies; downloads use a user-selected local `.log` path. No new network listener or motor command is introduced. Log baselines live only in the native application process and span all allowlisted sources for the selected SSH profile. Managed startup files are moved intact into a sibling `history/` directory before a new writer starts, so restart detection does not depend on text differences. Controller log selection follows the pending target during startup and the verified active mode afterward.

## Console-managed ROS transport

The installed Bridge package includes `config/fastdds_udp.xml`. Native SSH commands and the deployment restart script select this UDPv4-only Fast DDS participant default when neither `FASTRTPS_DEFAULT_PROFILES_FILE` nor `FASTDDS_DEFAULT_PROFILES_FILE` is explicitly set. The profile is scoped to the launched process and inherited children; SSH/WebSocket boundaries and ROS domain selection stay the same. No active SHM files are unlinked and no system daemon/service configuration is rewritten. The ROS stack Teleop entry owns its corresponding default and leader shutdown adapter.

Managed MIT and POS_VEL preflight and startup commands record any explicit DDS configuration before applying the Bridge default. With Fast DDS, the supervisor, trajectory session clients and resident switch helper select the installed `microros_stm32h723_bridge/config/fastdds_trajectory.xml` when it is readable and nonempty. The UDPv4 profile sets the participant announcement period to 350 ms. The observer socket key includes the profile path, so checks in the same workspace and domain can reuse the observer across preflight and startup. A different profile selects a separate observer.

Each client runs with process-local settings. The supervisor uses `exec` to preserve its PID and command identity, and its ROS launch children inherit the profile. Existing Managers retain their transport during resident switches. Explicit deployment or overlay profiles, other RMW implementations, and workspaces without the XML retain their previous settings. MoveIt, Bridge, independent status queries and other control modes keep their defaults.

This handles environments where long-lived participants retain deleted SHM lock inodes and no longer share the same discovered graph as new processes. Explicit deployment profiles take precedence. UDP can have different CPU/bandwidth characteristics for large camera images; deployments with repaired SHM can select their own profile. XML transport configuration follows the [Fast DDS 2.6 UDP transport documentation](https://fast-dds.docs.eprosima.com/en/v2.6.11/fastdds/transport/udp/udp.html).

Graph filtering is a presentation preference: only the desktop diagnostic Bridge is hidden by default. Hardware/ROS bridge nodes and their endpoint relations remain visible.

## 保存位置与 MoveIt2

位置卡片、关节调整与 TCP 确认通过 Bridge 的 `position_motion_info` / `position_move` / `position_cancel` 操作连接 Jetson 的固定 `arm`、`gripper` 或 `arm_with_gripper` 组和 `/move_action`。MoveIt 使用当前 Planning Scene 规划，执行控制器仅允许审核过的 `arm_trajectory_controller` 和可选 `gripper_trajectory_controller`。TCP 本地 6D IK 只提供预览与收敛校验，执行使用完整 Pose 位置/姿态约束，而非本地关节解。Bridge 将稳定 TCP 的固定变换换算为 arm tip 目标，MoveIt plan-only 后再校验 FK 终点、时序和实测起点，通过 ExecuteTrajectory 执行。实现独立在 `position_motion.cpp`，无 MoveIt 消息依赖的构建保留只读/管理功能并返回 unavailable。Mac 不加入 DDS。

Bridge 将 WebSocket 请求排队到 ROS executor 的互斥回调组，管理全局单运动所有权、去重、实时门禁和取消 watchdog；会话释放会取消其拥有的 goal。模型与 HOME 来自实际 `/move_group` 参数而非本机文件。端侧从 Action 结果与新鲜关节停稳反馈确认终态。管理数据保存在本机，运动使用点击时的目标快照；编辑/删除只改变后续请求。

受管 MoveIt 运动的手动取消由 Motion 页面发起，Rust 校验当前窗口、连接和任务归属。Bridge 在同一互斥回调组内观察 MoveGroup、ExecuteTrajectory 与各 JTC 的 Action 状态。仅在独占执行目标及参与控制器可核验时，才向唯一的 `/move_group` 订阅者发送一次短时有效的 `/trajectory_execution_event` 停止事件，并请求取消原 Goal。该事件本身没有目标编号，不能用来停止归属不明的任务。正常停止由 JTC 保持当前位置，Bridge 复核原任务终态、驱动身份与实测停稳。失联和异常继续通过硬件插件锁存保持，驱动切换与直接轨迹的保护逻辑独立。


控制栈的 `real_move_group.launch.py` 只启动规划器，不创建第二个硬件/RSP/ControllerManager。现场启停与电机确认继续沿用原流程。新路径不会放宽旧 `trajectory_command` 的 Topic 白名单或 64 点上限；完整 MoveIt 轨迹留在 Jetson，由 MoveIt 执行栈管理。


## MoveIt 规划器进程

`start_arm_mode` 的 `moveit` 操作通过固定原生 SSH 命令启动真实 `real_move_group.launch.py`。Trajectory 使用同一规划器管理逻辑；Mac 不加入 DDS，WebView 不提交任意 shell 命令。原生 helper 在目标域核验 Action、参数与 Planning Scene 服务，保存本应用创建的进程身份。arm 模式互斥锁覆盖规划器启动与退出，DISABLE 后才清理受管理规划器；外部规划器只读探测并复用。日志沿用本机会话游标与 SSH 路径，不改变 WebSocket 协议、Bridge 构建 ID 或运动执行白名单。

## STM32 原始关节反馈

两条路径任选其一，桌面、硬件插件和 TF 转发继续使用同一个标准话题。

```text
标准固件 → Agent → /stm32/joint_states

紧凑固件 → Agent → /stm32/joint_states_compact
                       ↓
               compact_joint_state_bridge → /stm32/joint_states
```

转换节点属于 Jetson 上的 ROS 2 控制栈，独立于桌面 Bridge 和 `robot_feedback_republisher`。它恢复七轴原始位置、速度、估算力矩和源时间戳，保留夹爪电机弧度。TF 转发继续按 URDF 做夹爪标定。PositionMotion 仍要求 JointState Broadcaster 提供有效的 `/joint_states`，原始反馈不能替代它。

[部署核验与回退](./basic-features#紧凑反馈与控制频率)须在运动开始前完成。Agent 和转换节点的进程状态相互独立。WebSocket 的[反馈和停机凭证](./protocol#紧凑反馈的协议边界)保持原样。

## Motion audit and controller health

Clock health compares each raw STM32 JointState stamp with Jetson ROS time; receipt freshness and a 200 ms recovery window use steady time. More than 50 ms in the future, at least one second in the past, zero/invalid stamps, long receipt gaps and clock jumps invalidate admission. Firmware diagnostics v1 retains host timestamp validation; v2 adds explicit synchronization/15-second holdover and epoch state, with a three-second diagnostic receipt deadline. Source stamps are never replaced by arrival time. The read-only `clock_sync_info` API works without MoveIt and the desktop does not compare against Mac wall time.

The MoveIt state machine independently validates source time. A clock epoch change cancels an admitted motion and is checked again immediately before ExecuteTrajectory; invalid-time samples cannot confirm stop/arrival or populate a fresh gripper snapshot. DISABLE and the firmware's monotonic motor watchdog retain their existing paths. RGBD rejects time-invalid pairs and, after recovery, recreates its TF buffer/listener to discard old future transforms and reacquire static transforms. The control stack separately guards normalized feedback and feeds RSP through a bounded TF-only topic so source-time corrections do not leave its publication throttle stuck in an old epoch.

The position-motion state machine uses its own mutually exclusive callback group for telemetry, service clients, action clients and its watchdog timer. Image decoding and graph work in the default group cannot hold that group lock. Controller-manager queries allow one pending request, schedule the next query one second after completion, and keep a strict two-second deadline. Transport failures back off for 1/2/4/8 seconds (capped at eight), with readiness revoked throughout the backoff. Successful responses reset the interval. A successful active/interface validation remains usable for at most 3.1 seconds while waiting for the next response, alongside the unchanged one-second live hardware/JTC/joint feedback checks. Timeout, service loss, or an explicit invalid response revokes readiness; generation tokens discard obsolete responses, including responses processed after the deadline but before the watchdog timer. Controller health and slow-response notices are transition-based; the overall health log does not repeat an identical controller failure.

The executor appends bounded, owner-scoped audit entries and ROS logger output at each motion transition, request rejection, target/trajectory/result and health change. `position_motion_info` carries cursor-based log pages; the connection-scoped desktop hook retains them even when Robot View is hidden. A separate bottom terminal displays the audit window, with an optional existing SSH reader for raw MoveIt output. The terminal's export uses a fixed native `.log` writer, validates an absolute path and a 32 MiB limit, and never executes text as commands. It is a log viewer, without shell input.

### Calibrated gripper (hardware joint7)

The ROS joint is `gripper_finger_left_joint`, a prismatic metre value; the UI labels single-finger travel in mm. STM32 feedback on `/stm32/joint_states` uses the raw actuator value despite the ROS-looking joint name. The Bridge obtains the exact hardware calibration from the real MoveIt launch's `debug_desk.gripper_*` parameters, applies position scale+offset (velocity scale only), and checks the calibrated travel. It separately validates the gripper JTC and Broadcaster samples without comparing their positions. The model must define explicit gripper/combined joint groups, independent prismatic URDF limits, and enabled gripper velocity/acceleration limits. Raw gripper data never drives the desktop model directly. The desktop subscribes to calibrated `/robot_feedback/joint_states` for high-rate display and uses the Bridge snapshot as a fallback; both expire within one second. Mimic fingers follow the normalized main finger.

The real stack publishes calibrated robot feedback for TF/MoveIt. Trajectory startup requests gripper support only when fresh hardware status includes bit `0x40`; arm-only operation stays available. Gripper targets additionally require the dedicated active controller with position+velocity claims, calibrated fresh feedback and matching hardware state. Existing six-axis points and HOME omit the gripper target and retain its current hold. Store version 2 migrates version 1 points without inventing a gripper position. The Bridge shares admission, watchdog, cancellation, log and stop verification across both controllers.

### Full TCP Pose planning

RViz-style arrows/rings manipulate a desired pose independently of the URDF preview. XYZ numerical coordinates are metres internally (mm in UI), fixed-axis XYZ RPY is radians internally (degrees in UI), and the wire orientation is a normalized xyzw quaternion. The Bridge only accepts the model root frame and a stable fixed tool descending from the complete arm chain. It converts the requested tool pose into the six-axis solver tip using the full fixed offset and supplies MoveIt PositionConstraint plus rotation-vector OrientationConstraint. Optional gripper JointConstraint is sampled alongside arm IK through MoveIt's automatic IK-subgroup discovery and UnionConstraintSampler in the existing combined group.

All Pose requests use plan-only and the existing shared ExecuteTrajectory/cancel/lease state machine. Before dispatch the Bridge checks the planned endpoint by FK. After execution it measures TCP error against the same limits (5 mm and 0.02 rad) and requires fresh, settled feedback for 200 ms. For standalone Robot View arm poses and jogs, the Bridge treats measured pose and increment errors as diagnostics only after ExecuteTrajectory succeeds in the same verified, managed MIT session. Admission and completion both check the drive and firmware. The Bridge reports the deviation and releases the motion lock without requesting HOLD solely for that deviation. The next user request plans from fresh joint feedback. Automated callers omit the Robot View context and keep strict verification, as do POS_VEL, combined gripper goals and legacy requests. The terminal event can carry both the TCP result and per-joint deviations from the accepted plan, captured from the same feedback sample. Robot View displays these values without reconstructing the endpoint from a later pose. The ROS 2 stack applies a separate JTC joint1–6 goal tolerance of 0.1 rad for MIT and 0.05 rad for POS_VEL. The Bridge does not apply an extra joint-position gate to the trajectory result.

Robot View jog commands use the same position motion session, cancellation, lease and MoveIt execution path. The desktop computes a full pose or a single calibrated finger target and sends the signed step and planning budget. The Bridge checks the increment against its own start feedback and the planned endpoint, then reports a command-scoped measurement after settling. Local XYZ bounds apply only to requested endpoints. No new ROS or firmware interfaces are required.

AI View distinguishes an operator's workspace acknowledgement from permission to dispatch the next jog. A short velocity veto suspends input while the desktop verifies the existing JointState stream by joint name and monotonic receive time. Only advancing samples contribute to the 200 ms window. The desktop neither queues clicks nor retries rejected requests. A one-second idle wait revokes the acknowledgement. This check supplements the Bridge's independent start, pre-execution and completion checks.

## Navigation and Motion workspace

Topics (`dashboard` remains its persisted identifier) owns the topic list, Graph,
Inspector and read-only controller cards. Motion (`motion`) owns Robot View, saved
positions, a collapsible Controller management sidebar and a bounded shared output row
with execution-log/report tabs. Reports retain the execution snapshot outside the
editor and scroll within that row; new results do not change the selected output tab.
Hidden or folded output pauses native planner-log reads.
Status retains whole-stack lifecycle operations. Motion navigation is available before
ROS readiness for inspection; command admission retains the existing safety gates.

`appNavigationLogic.ts` restores the existing `robot-console-page`, the independent
`robot-console-motion-tab` (`robot` by default), and
`robot-console-motion-controllers` (expanded by default). Invalid preferences fall
back safely. The existing connect-to-Status preference remains separate from
`ToolbarSettings`; saving page preferences does not override that connection rule.

The position-motion hook remains connection-scoped across page changes. While busy,
a global strip reports the current task, links back to Motion and permits cancellation
of this session's command; other sessions remain read-only. Robot View rendering and
RGBD interest are page-scoped: only visible Motion/Robot View acquires RGBD while live
updates are enabled. Switching to positions or another page releases its client interest
and clears the cloud without losing the retained robot scene or stopping a remote camera.

## Motion group persistence and execution

The Motion `groups` tab stores profile-scoped motion groups in a separate local
`motion-groups.v1.json` through constrained Tauri load/save commands. Steps contain
immutable six-joint and optional calibrated-gripper snapshots plus source position
identity/version. Updating a source position never silently changes an existing group.
Native validation, serialized updates and atomic file replacement preserve the prior
file when a read, validation or write fails.

The desktop submits one complete group snapshot to `PositionMotion` in the Bridge.
The ROS motion callback group owns preparation, per-step planning/execution,
feedback verification, monotonic holds, boundary pause/resume and group cancellation.
A group keeps one owner and command ID and retains the existing global motion lock
through every transition, hold and pause. Each segment uses a new internal motion
instance so a late action callback cannot complete a newer segment. Existing health,
model, controller, heartbeat and stopping gates continue between segments.
The editor's nominal timeline sums motion and hold durations; Bridge elapsed time
also includes per-segment planning and settling after preparation, and excludes pauses.
Neither a browser timer nor navigation changes dispatch another motion segment.


## Pose / Action 工作台采集路径

动作组编辑数据按连接 Profile 保存在 Mac，并继续由 Tauri 验证和原子写入。Pose 快照、设备轨道和依赖 Action 由前端独立逻辑处理；目前单臂执行请求将依赖相机 Action 嵌入对应 Pose 步骤。多机械臂轨道用于后续编排扩展，当前不具备多设备联合执行能力。

Jetson `PositionMotion` 仍拥有整组调度与全局运动锁。Pose 停稳/停留后创建相机订阅，检查源时间与实际关节反馈；独立线程编码 PNG、写入图像和反馈元数据后原子提交目录，运动回调只轮询结果，不执行编码/磁盘 I/O。下一段需确认保存成功并保持所有现有运动门禁。结果只传输路径与 120 像素 PNG 缩略图；原图留在固定的 Jetson 用户采集目录，不经桌面 Base64 大消息，也不运行任意远端命令。取消及断线令牌使迟到的保存结果无法驱动下一段。


### Compact Motion interaction

Robot View has a local normal / focus / AI mode switch. AI mode retains the loaded Three.js scene with its frame loop paused. It uses the existing JogPanel, motion session and settlement report. The wrist canvas and read-only pixel sampler share the existing RGBD subscription and its monotonic expiry. The point cloud retains views of both aligned planes plus the frame intrinsics and optical-to-target transform. Sampling subtracts fresh measured TCP position only when the target frame matches the URDF root. The overhead tile is reserved. The auxiliary tile owns a separate `ai-aux-d435i` image interest in the visible multi-camera AI view. The Jetson D435i preview node downsamples incoming color frames to 320×240 RGB on demand. The launch argument `preview_fps` defaults to 30 and also accepts 15. It only affects the auxiliary preview. The `fps` argument controls capture, and the preview cannot exceed the source rate. Desktop launches use the defaults installed on Jetson, so older deployments may still cap the preview at 15 Hz. The viewer uses an independent canvas, coalesces binary frames per animation frame and expires old images at 500 ms using the desktop receipt clock. It does not require an external calibration or feed the wrist sampler, jog checks or visual pick.

Motion composes connection/health and global tool popovers into its local header, independently of other navigation pages. Local workspace preferences retain icon navigation, resource/view choices, Inspector pinning, output visibility and docked/floating Robot View tools. Focus mode masks those panels temporarily without unmounting editors or overwriting preferences. Active task cancellation, explicit motion execution and current fault/freshness evidence remain outside context menus.

A shared pointer/keyboard menu uses current render callbacks, clamps to the viewport, restores focus on dismissal and ignores text-editing targets. Pose/Action edits reuse existing history and immutable execution snapshots; source replacement preserves step identity/timing/dependencies. Removing a Pose removes its dependent Actions/sync points in one undo operation. Persistent deletion and unsaved navigation retain their existing confirmations. Local previews, camera presets and shortcuts never dispatch motion requests. No Bridge schema, DDS path or native controller-switch authorization changes.


## 拖动示教控制路径

拖动示教通过 Tauri 固定 SSH 操作启动 ROS 栈的 `--mode=teaching`。控制栈提供六轴重力补偿/阻尼与零输出手动夹爪，不启动夹爪 JTC，也不接受示教夹爪运动请求。桌面启动前检查 `check-manual` 能力，启动后通过只读硬件标记、控制器接口和反馈核验手动配置。Mac 不加入 DDS；Status 只显示说明及实测姿态保存。远端模式操作仍使用 `arm-mode.lock`，停止由硬件持续发送 DISABLE 并确认反馈后才清理进程。示教退出不回零，需现场支撑确认。

## Tabletop object observation

In compatibility mode, each RGBD subscription with detection enabled can process up to 30 frames per second, subject to the requested rate. The RGBD worker takes the latest valid image pair and submits shared preview RGB and aligned depth pixels, scaled intrinsics and capture-time TF to a dedicated worker. Only one detection can be in flight. Both previews are ready before submission. The detection timeout is the frame period clamped to 100–250 ms. A completed result is consumed immediately. The longer timeout at camera rate absorbs short scheduling stalls without queuing work. If the detector is busy or misses the deadline, the current cloud can still be sent with an error and no boxes. Late results are discarded. The [Runtime Gateway](./runtime-perception) instead pairs independent ROS observations with their source images at up to 10 Hz.

Projection targets 30,000 samples or fewer, retaining grid indices for in-ROI points. Bounded RANSAC fits a table to the voxelized cloud. The worker checks local height support and splits connected regions at depth and chromatic steps on the sampled grid. Three-channel previews supply colour evidence. Other encodings use depth alone. A region needs a coherent interior and observed drops to the table around its perimeter. Clipped regions are discarded. One layer of compatible side measurements can be restored before voxel filtering and Euclidean clustering. The result contains at most 20 base-frame AABBs. For clusters with at least 50 voxels the upper Z bound excludes the highest 2% of returns, rounded down. With PCL available, CMake can build optional CUDA acceleration for Euclidean clustering (`EASY_DEBUG_OBJECT_CUDA`, on by default). The Bridge reads the `object_cuda` ROS parameter when starting a compatibility detection subscription. It prefers CUDA by default and falls back to PCL on the CPU when CUDA is unavailable, a dense input exceeds the work bound, or GPU processing fails. The same RCD1 envelope carries either result, subject to the same source-age deadline, subscription token, desktop RAF coalescing and expiry.

Session-local tracking uses bounded rectangular Hungarian assignment with position, size and IoU costs. Three consecutive detections confirm a public ID. Confirmed tracks retain association history for 1.5 seconds, tentative tracks for 350 ms (at most 60 tracks). Missing observations never produce boxes. Only association references are smoothed. Emitted geometry remains current. Normal stream/TF gaps retain bounded history, while subscription changes, clock invalidation/generation changes and detection exceptions reset tracking. Rendering uses Three.js line segments and sprites with explicit geometry/texture disposal. Hit volumes can select an object for a preview without initiating motion.

CMake discovers optional PCL components; `-DEASY_DEBUG_OBJECT_DETECTION=OFF` or missing PCL retains RGBD and advertises detection unavailable. Ubuntu detection builds use `libpcl-dev` (rosdep build key `libpcl-all-dev`). Configuration is loaded from a server-controlled ROS parameter path at detection subscription time; clients cannot request arbitrary file paths. Invalid configuration rejects the subscription before replacing the current session. PCL-specific algorithm tests and synthetic RGBD/TF transport tests run on ROS hosts; portable projection/tracking and desktop validation/lifecycle tests run in `npm test`.

## Segmented visual Pick

Object selection is scoped to the desktop's current RGBD subscription token and confirmed object ID. Wireframe hit volumes stop robot-picking propagation; selection itself only requests a preview. The Bridge resolves targets from the latest successfully transmitted detection snapshot, validating capture age and clock generation, rather than accepting desktop-supplied geometry.

`visual_pick.cpp` owns a bounded, session-owned Pick coordinator. Preview/start reload a server-controlled calibration file, defaulting to execution disabled. The coordinator associates admission with a recent preview and runs a worker which invokes the existing queued `PositionMotion` API for gripper and complete TCP goals. Each new approach target requires a strictly newer observation sequence (500 ms bounded wait) and measured capture-valid TCP TF; translation/angular target increments are bounded. Existing MoveIt trajectory verification and terminal measured-stop feedback remain authoritative. A global visual-task flag also blocks interleaving direct/trajectory/group/identification commands across segment boundaries. DISABLE bypasses this flag and cancels the task. The worker distinguishes client heartbeat from its own motion-info keepalive, cancels on visual loss/change, and retains ownership until the underlying motion reports a confirmed terminal state. Normal close/lift does not infer grasp success from position control alone.

Camera extrinsics, grasp-to-TCP geometry, jaw mapping, table height and the known MoveIt collision scene require field validation before enabling execution. Detection clouds are not automatically inserted into Planning Scene. Isolated coordinator tests inject simulated motion/observation/pose adapters and verify full sequencing, bounded targets, cancellation/heartbeat/loss, no follow-up after failure, nonconvergence and ID replay protection. ROS tests exercise actual binary RGBD preview routing and uncalibrated rejection without publishing production motor commands.

## RGBD-to-RGB selected-target tracking

OpenCV core/imgproc/calib3d is a Bridge build dependency. `rgb_target.cpp` owns a mutex-protected per-session target binding, independent of ephemeral PCL IDs. Selection seeds immutable RGB/depth, intrinsics and capture-time camera TF from the exact successfully sent RGBD snapshot. A concentrated primary hue uses a narrower window. A nearby shadow hue requires separate support among darker depth-verified samples. Both are fixed at selection. Candidates must cover at least 85% of their filled contour with the actual mask and 60% with primary colour. Learned hue and contour geometry are checked against camera-motion-compensated plane projection; at least three agreeing depth observations confirm the binding. Near-range or missing-depth handoff preserves UUID and initial grasp yaw. Uncertain/stale identity is latched until explicit release/reselection. This is a conservative colored-tabletop tracker, not general object re-identification.

ROS receive callbacks only retain latest shared RGB/depth pointers in addition to bounded pairing queues. The existing session worker processes selected-target RGB independently of pairing, with exact-time TF retries and a 500 ms source deadline. CV never holds the receive mutex. At most the seed and current processed frames are retained for binding, plus the session's bounded RGBD queues/snapshots. RCT1 carries the selected target metadata and binary RGB at up to 10 Hz; the desktop coalesces by RAF and checks lease/UUID/epoch/freshness before display. Depth expiry clears the cloud while retaining the subscription lease and selected target panel. Release uses token and UUID to prevent a late request clearing a new selection.

RGB metric fallback uses an explicitly verified stationary horizontal top plane, near-normal viewing and fresh capture-time camera TF, with identity and geometry readiness kept separate. It does not reconstruct monocular depth. The coordinator checks UUID throughout approach, preserves locked yaw, bounds RGB target steps to 3 mm and cumulative commanded RGB approach distance to 0.15 m, and retains existing calibration, controller, collision, cancellation and stop-confirmation boundaries. Configuration defaults keep plane verification disabled. Synthetic image sequences and simulated coordinator tests run locally; ROS integration uses isolated domains and never commands production motors.

RGB selection projects all eight AABB corners for the initial enclosure and samples color only from depth points inside the selected box. Initial silhouette occupancy is distinct from learned-contour tracking: rotated footprints need not fill their AABB, but candidate containment and depth membership still gate association. Subsequent tracking retains strict contour overlap/area checks. The first uncertainty cause is latched alongside identity loss. Desktop click revisions explicitly rebind even the same object ID; serialized release/preview requests remember late server bindings without applying obsolete UI responses. Both preview and RCT1 observations establish bounded freshness leases.

The RGB worker retains one pending capture snapshot for exact-time TF retries (up to 150 ms), keyed by target UUID. A missing transform does not consume the send slot or replace the pending image with the newest callback image; retries run on the worker loop. Source and observation freshness remain bounded by 500 ms, including during retries.

Selected-target processing also retains six shared depth references independently of the RGBD pairing queue. A pending RGB capture selects the closest depth timestamp (at most 50 ms apart), allowing up to 150 ms for asynchronous depth arrival before applying the existing missing-depth rules. Preview consumption cannot remove this matching history; clock generation changes clear it.

Selected RGB tracking runs on a separate per-session worker from PCL/RGBD processing, with a 30 Hz processing ceiling and independent 10 Hz binary preview. Unsubscribe joins the session workers before its ACK. A bounded fixed capture is still retried for timestamp-specific TF. After consuming it the worker selects the latest RGB, without an unbounded queue. Depth absence no longer delays established RGB handoff. Freshness lapses revoke motion eligibility at 500 ms. A two-second retained identity window permits stationary-only consecutive revalidation, never automatic motion restart. PositionMotion publishes a short-lived read-only stopped lease from its executor. The tracker cannot authorize motor commands or change calibration.

## Desktop hand-eye calibration

The hand-eye page keeps RViz's Target / Context / Calibrate organization but executes board detection and hand-eye solving on the Mac. A bounded JSON stdin/stdout C++ helper uses OpenCV; production macOS bundles contain the helper and its recursively resolved, signed dylibs. The installed application does not require a user Python environment, ROS or Homebrew at runtime. Build hosts need OpenCV, pkg-config and nlohmann-json headers (`brew install opencv nlohmann-json pkg-config`); `npm run prepare:handeye` builds/packages the helper and is included in the Tauri build hook.

Continuous raw RGB uses the existing binary WebSocket path. A user-requested sample is a separate, bounded SSH operation from Tauri, running a fixed Python script with a 12-second remote deadline and an 18-second local deadline. This script only subscribes to RGB, CameraInfo, measured JointState and TF, and encodes one PNG with Python's standard library. It avoids Jetson OpenCV/NumPy ABI dependencies. Sampling requires measured stop and capture-time TF, and never uses the old base-to-camera extrinsic to infer end-effector pose. No camera transform, joint command, action goal or controller mutation is published.

Local vision calls have a single-operation semaphore, size limits and a deadline. Detector output and the original synchronized sample are committed together; failed detection cannot append a partial record. Connection/profile/page changes invalidate pending results. Sample data stays in page memory across navigation and can be explicitly saved/imported; application restart does not silently restore large images. Calibration configuration changes are locked once samples exist. Exported results are reviewable files only, not a production configuration change.


## 原生页面承载（开发中）

桌面主 WebView 负责连接和导航。功能页按白名单 URL 懒创建独立的子 WebView，在主窗口区域和独立 macOS Window 之间 reparent。页面 JS 堆与图像、模型视图不会因拆收被复制；每个页面只有一个实例。IPC 以原生调用 WebView label 和 incarnation 鉴权，重新挂到另一 Window 不改变页面身份。页面在共享 Rust 会话中独立附着消费者，主窗口不转发其数据。

页面导航和 WebKit 渲染进程退出由原生生命周期回调处理：立即封锁旧消费者，串行释放其订阅，再允许新文档注册新 incarnation。此过程保留共享连接和其他页面，旧任务只走取消及终态核验，不转移续租权；离线计算的子进程也需结束后才释放占用。连续导航与断连使用加载代次及连接 epoch 拒绝迟到注册。

原生页以 Rust 的窗口可见状态决定绘制/查询活跃状态，浏览器预览使用 document visibility；不把 reparent 后 WebKit 可能过期的 `document.hidden` 用于否决原生窗口。Motion 表单的路由显示与绘制活跃状态分离。主窗口弹层与子 WebView 的原生层级通过显式覆盖状态协调。页面区域更新与迁移必须串行，防止主窗口的迟到尺寸覆盖独立窗口；布局更新不能覆盖同时到达的 ready/busy 状态。关闭主窗口保留其 WebView 与原生会话，只隐藏嵌入页；独立页和 Dock 可恢复主窗口。`layout.rs` 以最多 32 KiB 的版本化配置保存窗口偏好，临时文件写入后原子替换；不序列化连接、任务或授权。后台检查显示器工作区变化，恢复普通窗口到可见范围。完整的公共轮询、任务租约与资源/Monitor 共享缓存仍在实现，详见[开发记录](./multiwindow-implementation)。

`migration.rs` / `workspace_migration.rs` 将拆收作为可恢复的事务执行，失败恢复不重建 WebView。使用仓库内补丁版 `tauri 2.11.5` 与 `tauri-runtime-wry 2.11.4`：原生 reparent 成功前保留源窗口对 WebView 的持有及父窗口元数据，失败或目标消失时返回错误，防止目标销毁事件误删存活页面的 IPC 注册。等待迁移 ACK 的线程不持有父窗口 ID 锁，主线程成功迁移后先提交新路由 ID 再回复，避免页面就绪事件与启动时恢复窗口相互等待。详情及许可证见两个 vendor 目录的 `PATCHES.md`。`npm run test:rust` 同时执行运行库迁移和页面注册回归测试。真实错误注入仅允许独立标识的 Debug 测试应用消费一次性配置文件，正式应用和 Release 构建没有故障注入入口。

Position/动作组/Pick 的任务占用已进入 Rust 原生会话。实际 WebView 身份、连接代次和任务编号在提交、发送前许可、迁移和终态处理间保持关联；窗口存活只由新的 IPC 入口调用刷新。Rust 看门狗处理所属窗口失联，其他窗口不能通过 Bridge 查询代为续租。传输队列另外维护停止代次，撤销停止之前尚未发送的执行指令。Position 已接入 Bridge 进程内有界终态记录与按编号恢复；未知记录不解锁。完整的非 Position/Pick 生命周期仍未接齐，不能将此机制视作完整多窗口控制安全验收。

### 多窗口公共状态查询（开发分支）

桌面连接建立后，Rust 为当前连接代次按需创建一个独立的 OpenSSH ControlMaster。Agent、USB、arm mode、录包、回放、采集状态和 Terminal 的增量日志各自启动短时 SSH 子进程，共用这条连接登录 Jetson。每次查询仍执行原有只读命令。三路并发上限控制 Jetson 同时启动的查询进程数，排队耗时计入原查询时限。主连接、相机与控制操作、手动下载日志不使用这个主进程。

本机套接字位于权限为 0700 的独立临时目录。并发请求只允许一个登录过程，登录失败后 1 秒内共享同一错误。套接字丢失时，在途查询不会自行另建连接重发，下一次查询可重新登录。断开桌面连接会取消等待中的查询并释放主进程，重连后使用新套接字。

Rust 会话以固定来源调度 Agent、USB、arm mode、Controller、Topics、时钟诊断及 Motion/Pick 只读观察，各来源只有一个在途查询。主窗口和功能窗口通过事件失效通知读取有界快照，主 WebView 不负责中转或定时驱动。手动刷新与自动查询共用串行锁；用于操作后核验的请求在已有请求完成后重新发起。窗口接收端保留源帧龄并独立过期，连接代次和递增快照版本隔离旧响应。运动日志在 Rust 保存有界历史，窗口独立读取游标；只读观察不续租运动，原生任务看门狗按所属窗口存活独立续租。Monitor、姿态库和动作组的持久化配置由 `session/documents.rs` 统一版本化写入，事件只通知版本，功能页按需读取；UI 草稿仍属于页面本身。旧姿态/动作组直接写文件 IPC 已移除，编辑与删除比较记录基线并通过原生文件版本 CAS 提交。rosbag、其他本地偏好的单写者归属仍待迁移；完整范围见多窗口实现记录。

模型和纹理的连接级字节缓存也由 Rust 持有，按 URI/编码合并在途读取并使用 LRU 限制为 128 MiB / 512 项。每个 WebView 仍需接收当前展示所需的 IPC 字节并创建自己的 GPU 场景，但不再长期保存重复的原始字节缓存。断线取消在途资源读取；资源缓存不承载控制 ACK 或改变路径边界校验。

## Docker runtime

Humble 容器使用 host 网络及独立 PID 命名空间，构建目录与 host 分离。部署与权限边界见 [Docker 运行说明](docker.md)。


多窗口开发分支的 Motor 指令流由原生 Tasks 登记所属 WebView，HardwareStatus 使用与页面共享的原生常驻订阅；在 UI 预览合并前验证停止反馈。其他窗口读取任务状态，不代替控制窗口续发指令。任务与停止结果限定在同一机器人连接身份，发布 ACK 和固件输出关闭确认分开处理。此路径未改变 Bridge 的安全校验或 Mac 不加入 DDS 的边界。

[重力与摩擦力辨识](./gravity-identification)的只读路径由 Bridge 转发带源时间的 JointState，桌面按名称选择六轴并在内存中限量保存。静态模型读取同一会话 URDF 的质量和质心。摩擦先按实测匀速段配对。若两档覆盖不足，再按源时间窗核验运动趋势、位移与反馈速度，配对和拟合只使用原始中心帧。离线导入与示例只参与本地计算，报告标记数据来源。应用报告需在 Jetson 用控制栈工具单独确认，按原值校验、原子更新并读回。没有新增远端命令执行接口。

### 受管辨识模式与运动任务

原生 `start_arm_mode` 通过 SSH 执行现有的单次控制环境任务。`gravity-id` 和 `friction-id` 使用受管 MIT，`gravity-pos-vel-id` 使用七轴受管 POS_VEL。三者均要求明确确认支撑、标准 `/stm32` 话题和配套 Bridge。只读检查先验证远端安装，切换时保持、核验静止和输出关闭，再按当前位置重建，禁止复用常驻切换。模式确认由进程归属、同一机器人和控制代次的回执、实时驱动读回及活动控制器类型和资源声明共同决定。选择预设不提交运动，运动确认和会话确认分别管理。

| 预设 | 位置与速度 | 六轴 effort | 任务 |
| --- | --- | --- | --- |
| 重力辨识 · MIT | `gravity_id_arm_controller` 与 `gravity_id_gripper_controller` | `gravity_identification_controller` | Controller 逐姿发送专用 JTC Action，使用同帧的角度、速度、力矩和源时刻，夹爪保持 |
| 重力辨识 · POS_VEL | 同一对专用 JTC | 无输出。`PosVelGravityIdentificationController` 仅认领状态 | 顺序换姿，按同源角度和力矩拟合，七轴位置环保持 |
| 摩擦辨识 · MIT | `arm_trajectory_controller` 与配置的夹爪 JTC | `gravity_compensation_controller` | MoveIt 提供模型与限位，单轴运动直接发给标准 JTC，桌面分析反馈 |

三个预设都启用 `joint_state_broadcaster`。正常受管控制中只有 MicroRosSystem 发布掩码 MIT 或 V2 命令。重力预设不加载普通补偿、常规 JTC 或 J4 标定，通用轨迹选择器排除专用 JTC。重力换姿、静置与拟合在控制栈执行，Bridge 不做轨迹位置误差跟踪。该预设不启动 MoveIt。正常结束后由 JTC 和辨识控制器保持，用户需单独退出并手动应用结果。

MIT 小行程放宽和 POS_VEL 任务都要把 `gravity_drive_identity` 绑定到已确认的会话。上位机读取控制器实际占用，变更驱动或起点会撤销运动确认。Bridge 持续核验固件身份和控制器组合，失效时停止向 ROS Action 续约。模型预检和采样分别发生在任务线程与反馈路径，V2 不认领 effort 命令接口。可选原始记录由 Jetson 控制栈在后台写入，不经 WebSocket 传输高频命令。

摩擦自动往返由原生辨识页提交确认和单轴编号。Bridge 在已核验受管 MIT 下调用 ROS 2 控制栈的轨迹库，用实测位姿生成限幅往返并复用直接 JTC 的准入、租约、取消和终态证据。小行程由桌面按实测和 URDF 预览路线。默认两档单侧请求附带方向和确认时起点。可选三档请求使用命名方案与确认时起点，原生层要求配套能力和 JTC Action 结果协议。Bridge 严格按自己的模型与原始反馈复核后生成，页面不能指定任意路径。姿态库的关节中点是单独的手动 MoveIt 操作，不会与辨识串联。三档在桌面用同一反馈流的相对时间和固定计划分段，取可能时间区间的交集来排除进出行程。分段只用于完成后的数据分析，不参与轨迹保护。桌面在内存中按轴保留本次连接最近一次成功采集的三档记录，最多六组，复看时独立装载原始数据并清除运动确认。中断不覆盖该轴原记录，断开、切换连接或话题、更换模型和清空均移除历史。样本保留方案元数据，导入只供复算，不进入在线历史。控制栈先安装，Bridge 在对应 overlay 下重新编译，缺少生成器时不声明往返能力。

常规 MoveIt 运动使用 `move_group` 内的规划模型。Bridge 的位置模型检查要求固定工作台顶面位于 `base_link` 的 z=0，只有底座可与台面接触。真实硬件发布的物理 URDF 不含这块规划几何，桌面三维视图也不会因此自动绘出桌面。重力预设直接调用专用 JTC，使用下述独立保护。

自动重力由 Rust 管理所属页面与心跳，Bridge 管理 ROS Action 受理前占用、连接租约和有界终态记录。只读观察不续租。页面失联或 Bridge 客户端断开请求取消。Action 返回和固件停稳分别确认。显式 DISABLE 还需要新的关闭输出序列反馈，不能由 HOLD 代替。WebSocket 仍只接受全臂模式。受管重力请求携带六轴确认起点，Bridge 只允许路由到已核验的 `/gravity_identification_controller/identify` 并续约同一目标。桌面心跳、Bridge 到控制器的目标租约及硬件看门狗分别生效。停稳核验接受身份一致且驱动正常的受管 TRACK，关闭输出仍需独立回执。

受管大行程由桌面和控制器分别核验六轴实测起点。两端使用配套 SRDF 的 `arm/home` 作为固定参考，无需在线 MoveIt。大行程采样区间外仅允许整臂处于 HOME ±0.1 rad 以内的姿态起步，首段从实测位置进入。确认后 0.003 rad 漂移保护独立生效。Bridge 不计算起点偏差或跟踪轨迹误差。

独占 `/StartGravityID` 不能与受管驱动并用。Bridge 将所有独占请求包装为 ROS Action 模式 9，`pose_set_id` 依次存放 `TABLE_Z0_V2`、原选择值字符串（0、2 或 3）和大行程专用的预览字段。受管模式 4–8 使用三项姿态标识，末项为同一版本标签。配套节点拒绝旧路径，旧节点不能执行新路径。固件命令没有变化。

大行程从本次连接的 URDF 计算预览。自动重力的净空计算还使用配套控制栈从碰撞网格导出的保守包围盒，`src/gravityTableLogic.ts` 在本机核对每一段，Jetson 独立核对物理模型、全程和实时反馈。摩擦生成库与重力节点各自按远端模型重算范围，拒绝不匹配的端点。所有重力启动请求均须通过原生层的桌面净空版本检查，原有大行程和扩展力矩验证继续生效，避免旧版本静默使用旧参数。长行程样本仅通过受限的本机样本保存接口导出，通用诊断快照仍受 5 MiB 限制。

直接轨迹的执行协议由原生连接握手确定。当 Bridge 声明 `trajectory_action_supported:true` 时，Rust 在 `trajectory_command` 中加入 `result_protocol:"jtc_action_v1"`。新版 Bridge 只接受带此标记的目标。新桌面连接旧 Bridge 仍使用旧任务协议。

直接 JTC 任务复用 PositionMotion 的互斥 ROS 回调组、模型、Controller Registry、时钟及反馈订阅。Bridge 在共享运动锁内核验机械臂或夹爪的控制器、反馈、起点和插值路径。排队取消、断连和 DISABLE 可撤销尚未发出的请求。通过检查后，Bridge 把 `command_id` 对应到一个 `FollowJointTrajectory` 目标。直接轨迹无需调用 MoveIt Action，也不会向 Topic 重复投递。

JTC 按自身配置插值并判断轨迹误差。Bridge 采用该目标的 Action 结果，继续检查驱动身份、时钟、反馈及故障。普通取消只针对原目标，取消或中止后还需停稳证据。失联、故障或无法确认停止时转入保护。桌面按[直接 JTC 任务协议](./protocol#direct-jtc)核验终态，重连只查询原编号，Bridge 重启丢失记录时仍保留未知占用。


开发分支的 Controller 单个/批量切换由 Rust 任务管理器预留全局运动及页面迁移占用，再以既有固定 SSH 命令执行。工作由应用层持有，WebView 的销毁或 IPC 超时不会终止成功后核验；成功后的公共 Controller 强制查询只在原机器人相同配置的当前会话中进行。未知 SSH 结果通过远端任务记录恢复，不根据普通空闲快照猜测完成，也不重放切换。整栈模式切换及有限控制的桌面重启恢复见下文。

Controller SSH helper 仅使用 Python 标准库，通过现有 SSH 传入固定 helper 及结构化请求，不安装额外守护进程。提交先在 `~/.cache/rebotarm-debug-desk/controller-operations-v1` 的私有目录持久化记录，再启动脱离 SSH 标准流的有限子进程。记录使用原子替换和 fsync；输出仅保留尾部 2048 字节。每条记录最多 16 KiB、至多保留 256 条，满时仅淘汰成功/启动前拒绝记录，未确认记录不自动淘汰。保留期内同编号同摘要的重复提交返回原记录；Mac 的恢复路径始终只查询，因此淘汰或记录丢失不会导致重新执行。CLI 自身最多等待 20 秒（既有 ROS 命令内部另有 10 秒 timeout）；超时停止本次 CLI 进程组，但不能据此宣称已取消 ROS 服务，故记录为 uncertain。目录和记录不是跨用户认证机制；访问仍由 SSH 用户权限控制。


Controller 操作进行中收到停止请求时，`session/controller_stop.rs` 与远端完成记录分别保存停止证明和操作结果。Tasks 在同一互斥锁内登记停止意图和远端完成时的动作编号。运行中提前发送的 DISABLE 不能作为最终证明，完成后需重新发送并核验。watch 保留最终结果，避免把中途停止误报为切换成功。

同一启动下，受管重力任务的 Action 终态与控制环境退出相互独立。明确确认的正常回零经 MIT RETURN 或专用 POS_VEL JTC 回程转入 DISABLE，直接关闭走独立入口。两条路径的关闭序列都由 Jetson 插件记录，原控制会话收到匹配的关闭证明后才能整组释放命令接口。上位机仍需核验卸载和退出结果。

重力辨识预设的跨重启清理由 Jetson 上的 `trajectory_shutdown.py` 和硬件插件共同完成。显式恢复时，脚本把旧会话冻结的运动序列与新启动的七轴关闭证明绑定，向本机 `~/prepare_gravity_release` 申请一次整组释放。该许可只允许在硬件未激活时释放全部原有命令接口。桌面继续调用原退出流程，Bridge 无需判断控制器接口的所有权。

独立的 `disable-stop` 任务也负责强制退出的最后一步。远端先由现有控制器处理停机，清理旧进程。对于已处于 DISABLE 的重启状态，远端避免旧控制器执行 RETURN。受管轨迹卸载还要核对双路关闭回执、启动身份和硬件会话，证据不足时不回收进程。收到远端成功记录并核对进程状态后，`session/arm_exit.rs` 在同一任务占用内检查原生 HardwareStatus 和 MotorControlStatus 订阅。受管 Manager 仍在且已持续 DISABLE 时，明确的强制退出会提前检查本次启动的关闭证明。若证明缺失，远端只读观察器在卸载前等待，原生会话凭匹配当前任务的进度记录和本机两路新反馈，经已有 Bridge 序列分配器请求一次 DISABLE。已走过这个步骤时，进程退出后的核验只读。其余独立退出仍可在清理后按需补取关闭证明。发送前重新检查任务所有权、连接代次和固件反馈。此步骤不另建 ROS 发布者，不触发对自身任务的取消。只有确认七轴关闭和进程退出后才提示成功。桌面重启恢复不会重放该操作。


rosbag 录制与回放的只读状态也由 `session/observations.rs` 调度，分别通过固定 SSH status 命令读取，所有 WebView 只消费带连接代次和帧龄的快照。窗口不发起启动时的重复 bag 查询，手动刷新及操作后复查走相同的串行源。查询不依赖主窗口存活；断开会话取消查询，不把取消只读探测等同于停止远端录制或回放。

rosbag 启动/停止及其运行期由 `session/bag_operation.rs` 的应用级 worker 持有，与原生页面迁移使用同一页面操作锁，并按录制/回放分别互斥。提交前核对原始 WebView incarnation 与共享连接；提交后不依赖发起 IPC future。远端 journal 持久化有界进程身份回执，成功后原机器人连接的共享状态源排在旧查询之后核验同实例。启动成功仍持有页面迁移许可；回放与运动在 Tasks 同一互斥内抢占。应用级监视消费已有公共状态，只有同实例进程组退出才解除占用，断线、旧状态及同路径替换进程不解锁。不同机器人连接不参与该任务恢复。后台 worker 的桌面重启恢复由下文有界本地查询票据及进程检查点接入。固定 SSH 命令携带标准库 Python helper，使用远端私有目录中的原子身份记录与文件锁管理 bag 进程；只读 status 不创建目录或清理历史。boot ID、启动时刻与继承 token 约束进程归属，pidfd 发送信号避免数字 PID 重用竞态；不增加网络监听或 ROS 控制接口。未知身份和遗留无身份活动进程拒绝自动接管。

整栈控制切换由 `session/arm_operation.rs` 负责，复用 Tasks 全局控制占用与完成后 DISABLE 屏障。命令记录使用独立 `arm-mode-` 编号，固定策略允许至多 128 KiB 命令和 600 秒远端步骤等待；原 Controller 策略仍为 32 KiB / 20 秒。两类共享原子记录容量上限和命令摘要核验，只能提交一次。远端进度是有界元数据，不转发完整持续日志。600 秒超时不会被解释为 ROS 服务停止；异常结果保留占用。该层不替换已有 arm 生命周期脚本的输出确认、进程归属、示教支撑确认及自检条件。

Episode 采集状态也由 Rust 公共观察源调度，页面只读取有界快照；固定 SSH helper 的 status 路径只读，不创建文件或刷新元数据。查询退出不影响远端采集器。Episode 启动/保存/丢弃/结束另由应用级 worker 管理，通过一次性远端 journal 回执和新鲜状态完成核验；开始 Episode 后保留采集页迁移占用。同连接可接续保存，页面消失不丢弃已提交工作。Episode 桌面重启恢复通过单独的持久化查询票据/进程检查点接入；任意外部客户端的完整生命周期不由本桌面接管。

Joint4 Calibration 的桌面页面及启动/导出 IPC 已移除。原生层仅保留旧任务状态、停止、终态核验及持久化恢复兼容；原有提交路径仅在测试构建中用于历史回归。旧窗口布局会丢弃 Calibration 项，窗口创建与迁移入口拒绝该页面。Bridge 的历史 Joint4 协议与 ROS Controller 未在本次移除中改变。


共享外部活动准入由 `session/activity.rs` 解析已有 observations 的三个状态源，Tasks 在与任务/迁移互斥相同的临界区内检查；原生发送许可和 SSH 提交前复查。只复制 bag/collection 快照，不复制完整 Topics 等大对象，不增加 SSH 查询。此层不发出停止命令、不把外部活动收编成本桌面的任务；原有任务的进程回执及终态证据继续独立核验。远端状态是有时效的观察，不是所有 ROS 客户端共用的远端互斥锁，任意未登记 bag 进程和外部跨连接恢复仍属边界。


### Bag ownership across desktop restarts

The native session restores rosbag ownership from a bounded private write-ahead journal before creating functional workspaces. Only remote query tickets and process receipts persist; command text never does. Recovery uses the existing shared observations and requires an explicitly established connection to the original Profile. It does not auto-connect or replay controls. Durable terminal cleanup precedes releasing native occupancy. Corrupt recovery records keep a visible admission barrier with stop/DISABLE and offline editing available. This section applies to bag operations; Episode recovery follows below. Restart recovery for the other task kinds is described in their respective sections below.


Episode tasks restore from `collection-recovery-v1.json` before Workspace startup, using the same private atomic-file utility as bag recovery. Pending remote work is query-only; running checkpoints consume existing shared status and never renew a robot-motion lease. Native ownership remains until matched completion and durable cleanup. Recorder process identity includes boot ID, PID and start ticks; finalization pins the process with pidfd before checking identity and signaling. Legacy or unmanaged processes are not automatically adopted across desktop restarts. Samples and dataset files remain on Jetson and are not serialized into this local recovery journal.

Journal operation locks precede the shared connection lock. Durable I/O never retains the connection lock; Episode completion revalidates the current connection after persistence before publishing completion and releasing occupancy. A blocked journal writer therefore does not serialize incoming feedback or DISABLE behind fsync.


Finite Controller and arm-environment operations use a separate one-record native recovery journal. Write-ahead persistence occurs outside Core/Tasks; submission admission requires its durable marker. A terminal task remains reserved while the app-owned cleanup worker atomically clears the file, including pre-send cancellation and hardware-confirmed DISABLE. New tasks cannot overtake that cleanup. On desktop restart only the original remote query ticket is recovered; there is no command replay or restored actuation authorization. After bound remote completion, a new explicit DISABLE and post-completion firmware proof are required. Ordinary controller state matching cannot stand in for remote completion. Corrupt records fail closed for new actuation while leaving DISABLE and offline editing available.

### Motor 连续流的桌面重启恢复

Motor 首条使能指令发送前，Rust 在阻塞工作线程持久化原连接身份及任务编号；记录不包含运动参数。原生发送许可与任务占用采用同一锁，磁盘返回后重新检查任务是否已撤销。关流终态先冻结任务，再由应用级清理线程持久化移除记录；磁盘等待不持有共享 Core/Tasks 锁。启动恢复先于页面布局初始化，保持旧任务占用且不恢复发送许可；显式重连原机器人后沿用 DISABLE 序列与新鲜 HardwareStatus 的确认路径。

### Bridge 租约任务的桌面重启恢复

Position（含动作组）、Pick、Gravity、直接 Trajectory 和 Joint4 共享 `leased_recovery` 持久化门禁。原生任务状态与真正写入 Bridge 的许可串行；提交前落盘及终态后清理在独立阻塞线程完成，不持有 Core/Tasks 锁。旧版 Joint4 记录也继续使用相同核验门禁，新版不再提供 Joint4 提交入口。重启恢复仅保留原编号和来源，按已有查询协议核验终态；不恢复页面授权、任务续租或动作参数。Bridge 历史不可用时继续显示未知结果，普通空闲状态不能释放旧任务。

原生任务首次进入可清理终态时，以 `Notify` 唤醒清理线程。若持久化清理失败，保留任务占用，每 500 ms 复查。Motion 同时检查 Bridge 忙碌状态与原生 `position` 任务快照。前一条指令即使已显示成功，只要原生记录还未释放，就不能开始下一条。当前动作组的暂停、继续和取消仍按原编号操作。

主 WebView 的重载恢复由 `useNativeMainRecovery` 在文档初始化时执行：读取 Runtime context，只在现有原生会话 connected 时调用无 port/profile 的 attach，读取 Topics 后再次核对 epoch 与 profile_revision，再恢复 UI。它不调用 `check_ssh`、`start_session` 或 `stop_session`，也不监听后续正常连接流程以免与用户主动连接竞争。恢复失败只释放自身 attachment，保留共享 transport 与其他消费者；原生进程重启后的离线行为不变。

Tauri `RunEvent::Exit` 在保存布局后关闭 Runtime，并同步向 `SessionState` 持有的 SSH 子进程发出结束信号、清空本地端口记录。不能依赖托管状态 Drop 或在退出回调中另起异步清理任务：事件循环退出可能使两者都不执行。清理只使用该 Child 句柄，既不扫描进程名，也不停止远端 Bridge。

### Motor V2 的兼容与停止证明

Motor 页的驱动候选和执行状态分离；V1 MIT 保持原消息布局，V2 POS_VEL 使用独立 ROS 消息、能力状态与配置服务。Bridge 的 MotorControl 适配器用独立回调组推进非阻塞事务，ROS 收包/看门狗不等待 WebSocket 写入；状态按连接合并到有界发送队列。每连接 source_id 与固件 boot/epoch/lease 绑定，配置不能由周期运动帧触发。能力探测的“已观察到 V2”是会话内粘性的，状态消失不会重新启用旧协议宽松路径。

模式申请先停机，再等待真实反馈，写入/读回配置后才发出终态结果；恢复 MIT 还需全组验证和 RELEASE。`disabled_verified` 由固件依据本次 CAN stop 之后的七轴反馈生成，而不是依据曾经缓存的零使能掩码。显式 DISABLE 撤销在途配置与流权限；晚到服务回调、旧 epoch 或 lease 不能重新使能。Bridge 在 V2 流中断时请求停止，Rust 也监视真正发出的指令并保留未知任务，撤销后均不补发旧目标。

原生 Motor 恢复记录扩展为可选 operation 类别（configuration/release/stream），兼容已有 V1 记录。恢复只建立关闭输出的占用，V2 记录不能仅凭旧 HardwareStatus 解锁。Bridge 无页面订阅也推送 MotorControlStatus，因此所有 WebView 关闭后仍由原生会话接收停止证据。硬件资格验证由 executor 单独控制，默认 POS_VEL supported mask 为零；隔离模拟验收不改变真实电机资格。

## Controller Manager 管理

`page-control` 是独立、持久的原生 WebView。模式预设沿用 `arm_operation`；Manager 管理通过 `controller_manager_manage` 使用同一任务锁、应用托管执行、远端单次提交 journal 和崩溃恢复票据。固定 `manager_remote.py` 只接受 load/start/switch/stop 的结构化参数；读取当前 ROS overlay 配置及 Manager 服务，不允许 WebView 传入命令文本。Mac 不加入 DDS。

运行中 Manager 的配置目录由其参数声明决定；新进程使用 overlay 中的 arm_controllers.yaml，硬件初态为 inactive，不使用会自动激活 Controller 的普通 launch。显式启用前分别核验硬件状态、接口冲突和 V2 MIT 资格。Manager 停止只触及本应用保存的 PID/启动身份，使用 pidfd 防止 PID 复用；外部启动的 Manager 只可管理 Controller，不能由此按钮杀进程。

管理快照每 5 秒按需查询，10 秒后只读；切换提交仍需远端即时比较确认快照，操作后再次查询验证。常规 Topics/运动控制继续用 Bridge 常驻 Controller 缓存，管理快照不替代运动安全所用的新鲜状态。

### Failed arm startup recovery

The fixed SSH journal's read-only query may attach fresh `arm_quiescent` evidence to an arm-mode record with a known nonzero normal exit. It never rewrites the original record. The probe checks the fixed launch PID receipts and live same-domain control processes, including delayed launchers and spawners. Missing proof, worker timeouts and unknown records retain ownership. After a desktop restart the probe can only establish the completion barrier for a user-confirmed DISABLE.

A live managed Trajectory startup can finish as failed without sending another command. The fixed wrapper must have reaped its own failed supervisor during startup, and the bound journal query must prove quiescence. The native worker then requires newer HardwareStatus and MotorControlStatus samples from the original connection and boot, with verified output off on every axis and a stable, fault-free drive state. It checks ownership, concurrent stop requests and the latest evidence under the connection and task locks. Durable cleanup precedes release. The caller receives an error even when cleanup succeeds. A concurrent explicit stop retains its own new-sequence confirmation requirement.


### Manager URDF 发布

Manager startup/load ensures a companion robot_state_publisher before reporting success. The description matches the expanded Manager URDF (geometry canonicalization excludes ros2_control parameters). A reliable transient-local subscription validates the published model; existing publishers are reused, multiple/conflicting/unresponsive publishers are rejected, and same-domain local process checks cover delayed discovery/remapping. Starts share the arm-mode lock. A separate PID/start-time/executable/domain receipt identifies the owned companion; only that exact process is stopped after a verified Manager stop. No hardware activation or Bridge protocol change is involved.


## 统一诊断日志

`src-tauri/src/terminal.rs` 管理应用生命周期内的诊断历史、独立读游标和有界异步 JSONL 归档。来源包括原生任务状态事件、Bridge 部署 stdout/stderr、共享运动观察的新日志、共享采集器快照尾部，以及前端操作/资源错误。只读 SSH 聚合器使用固定来源白名单和文件字节游标；一次读取覆盖 arm/MoveIt/Controller/D435i/Gemini 305，VLA 与 trajectory 共用一份文件，不重复采集。重连保留同主机游标，迟到读结果写入发起时会话。

`Terminal.tsx` 是主壳的底部 dock；原生嵌入 WebView 中的实例隐藏且只同步会话上下文，不复制整份日志；拆出后按独立游标恢复原生历史并显示自己的 dock。各窗口通过 `terminal_read` 分页，拥有独立过滤、清屏边界和跟随位置；`terminal-open` 只路由到发起页面所在主窗口或独立窗口。NativeWorkspaceHost 的 ResizeObserver 随 dock 高度更新嵌入视图边界。最大化通过布局将内容区缩至 1 px、扩大 Terminal，不用 CSS 覆盖原生子 WebView，也不调用 workspace_cover 或改变窗口可见状态/控制租约。日志详情在 dock 内展开，避免被原生子视图遮挡。

日志通道只读观察控制系统。任务生命周期、恢复票据、反馈新鲜度与 DISABLE 路径不依赖日志结果。日志采集/归档失败不会阻止停止指令或解除安全门。内存、异步队列、前端保留窗口分别有行数/字节上限；归档文件总量和保留时长有界。敏感格式在原生落盘前统一清理，UI 将内容作为文本展示。

### 瞬时错误通知

`notifications.rs` 只接受已写入 Terminal 的 error 记录编号及明确的失败事件标识，校验当前日志会话和来源 WebView。原生通知窗口为非聚焦、无标题栏的父窗口子窗口，独立于业务子 WebView 层级；自身只挂载 `NativeErrorNotification`，不创建 App、Bridge 订阅或任务心跳。每个父窗口最多三个通知，呈现后开始原生 3 秒计时，未完成加载的通知最多保留 10 秒。通知导航由原生根据实际源 WebView 所在窗口路由到 Terminal；日志内容在原生清理后显示。记录历史不会触发提示，原始日志级别解析不参与通知决策。

前端显式错误状态变化和操作失败边界提供通知标识。初始错误状态仅记录历史；Motor 使用本次模式申请标识关联固件读回与请求失败，避免一次事务多次提示。日志写入、通知呈现、任务控制分别独立，通知失败不会改变控制门禁或阻塞 DISABLE。

## POS_VEL 持续目标保持

WebView 每 50 ms 确认已提交的参数快照；安装版 Rust 在首帧 ACK 后每 20 ms 续发当前目标到 Bridge。原生独立保留 250 ms 页面确认截止时间，续发与 ACK 不延长该期限；更新目标使旧排队帧及旧回执失效，停止/离开页面/重连清空快照，不自动恢复。原生每帧仍经过任务与固件证据准入，最多 8 帧在途，队列拥塞时不无限积压。Bridge 对有效 POS_VEL 指令进行校验并保存至当前连接的内存流。ROS 侧 20 ms 定时器续发同一目标，以隔离页面与 SSH 调度抖动。每一帧都重新检查硬件新鲜度、订阅者、boot/epoch/lease/来源/掩码与参数，并使用新的 sequence。该流与 DISABLE、断开及模式撤销共用互斥锁；撤销会清除快照，停止之后不能排入旧目标。客户端 250 ms 超时与固件 100 ms 看门狗分别保留；本机发布不刷新客户端计时。快照不持久化、不跨重连恢复，不自动续租。


Manager 自建的 TF 链路独立于 Controller 激活状态：启动/补加载时复用或启动 `robot_feedback_republisher`，从实际 Manager URDF 读取原始反馈 Topic 与夹爪标定；只读转发经过源时间校验的反馈至 `/robot_feedback/tf_joint_states`。自建 `robot_state_publisher` 订阅此 Topic，启用 `ignore_timestamp` 仅绕过旧时间基准节流，源时间准入仍由反馈转发节点负责。所有 Controller 保持原状态，不为显示相机而激活硬件。

旧版应用拥有的 RSP 在无活动命令 Controller 时可迁移；外部 RSP 不改写、不停止。已有反馈发布者必须通过 Topic、参数与标定一致性检查，重复/不完整发布者或未就绪的既有进程会明确拒绝，不重复启动。Manager 停止时只清理本应用按 PID/启动身份记录的 RSP 与反馈转发；时钟异常或源反馈缺失不会伪造 TF。独立 ROS 回归入口：`ROS_DOMAIN_ID=199 python3 src-tauri/tests/test_manager_feedback_ros.py src-tauri/src/manager_remote.py`，仅发布隔离域的合成反馈，不启动控制器或发布电机指令。

POS_VEL lease-expiry HOLD is recognized independently by the Bridge command snapshot, the native Motor operation and the page's applied payload. Fresh identity/mask/mode/enable readback is required before entering this state. The Bridge revokes retained frames and keeps its stop barrier; the native task stays occupied with renewal disabled. Automatic late-error/timeout cleanup cannot supersede this latched HOLD, while explicit DISABLE still fences it and requires fresh output-off proof. No new ROS message or lease is created; holding remains local to the MCU. This does not change unknown-state or restart recovery, pending-enable protection, or hardware fault shutdown.

### MIT 选择轴传递

Motor 请求中的 active_joint_mask 经 Bridge 转为新增 JointCommandMasked，经 `_masked` Topic 到 MCU，再用于 CAN 使能及控制循环。协议 v4 使用既有 MotorControlStatus 宣告能力；旧 JointCommand 保留整组 Controller 链路。Bridge 在缺少新固件/消息支持时拒绝部分轴 MIT。HOLD 保留先前掩码，改变选择须经显式停止反馈确认。

受管 JTC 驱动会话由 ROS hardware plugin 持有。Bridge 的 `TrajectoryDriveRegistry` 使用独立 ROS callback group
查询 plugin 的只读状态，并与 `MotorControl` 的防旧 boot/epoch 回退缓存及共享 ControllerRegistry 交叉核验。
桌面请求不持有 plugin 的固件租约，也不能通过请求字段指定/替换该身份。运行中的轨迹保存会话身份，
规划结果在执行前再次核验；POS_VEL 使用统一的电机速度上限和夹爪标定换算，禁止 effort 控制器并存。
受管轨迹需要保护性停止时，Bridge 请求 plugin 锁存 HOLD，并核验独立的固件保持与停稳证据。单独的服务回执不足以证明已停稳，保持时电机仍可能有输出。

### Controller Manager 只读工作进程

原生 `controller_manager::observer` 按完整连接配置复用一个 SSH 子进程，将 Manager 快照查询串行化。远端固定 `manager_remote.py` 的 `observe` 分支仅接受带整数请求编号的 JSON 行；它无修改操作分派路径，重复读取不重放启动、load、switch 或 stop。每个响应带相同编号，每次快照均重新调用 ROS 服务。响应上限 1 MiB，原生查询总时限 25 秒，stderr 仅保留末尾 8 KiB。超时/取消/协议错误丢弃在途工作进程，迟到响应不能用于下一请求；只读 ROS 服务错误可保留通信端点，下一次读取重新核验。配置变化重建工作进程，远端 EOF 或 30 秒空闲退出；原生 20 秒未用即不复用旧通道。该进程不订阅或发布控制指令，也不持有运动授权。

固定只读服务按服务名和 ROS 类型双重白名单区分：原有 5 秒预算内最多两次发送，重试前移除并取消旧 future；其他服务保持一次发送和结果不明的恢复语义。ROS 节点与客户端随工作进程关闭回收。Bridge 的高频运动健康检查、快照过期和 Controller 操作前后核验不变。

Manager 只读工作进程首次建链时，若首份快照发生只读查询失败，可沿用已建立的 DDS 端点额外复核一次；后续请求不执行该冷启动复核。原生 25 秒总期限始终有效，未成功取得完整快照前不标记新鲜。修改服务不进入此路径。


控制模式的 Manager 诊断由用户手动请求，不再由页面定时触发。原生 Arm、Controllers、Motion 等运行准入观测仍由会话共享，用于示教互斥、故障与反馈新鲜度保护；不会向控制模式页重新插入诊断卡片。所有 Controller 诊断和操作消息写入底部 Terminal。模式加载继续经工作区启动脚本调用 ROS 2 launch，桌面不直接启动单个 Controller 进程替代模式 launch。

The MoveIt model reader uses one persistent `GetParameters` client. On its three-second timeout it removes only that request from the pending map and advances the generation; it does not destroy/recreate DDS readers. RGBD uses bounded depth-three, volatile subscriptions while retaining the reliability selected from the discovered camera publisher.

### 自动手眼标定执行边界

`handeye_auto` 在原生层串行编排六轴采样任务，并持有跨运动段的控制预留；前端只发起、续租、取消和展示报告。运动仍进入 Runtime/Tasks 的 Position MoveIt 路径，保留持久化终态及取消核验。相机采集继续通过受限 SSH 脚本；候选投影、质量判定与求解在本地 C++ helper 完成。初始外参仅用于视野预测，缺失时显式使用匹配的导入手动样本，不恢复旧相机静态 TF。

Gemini 状态/启动由原生 `gemini_camera_action` 通过已校验 Profile 的 SSH 环境执行随包携带的固定 Python 程序，仅接受 `check`、`start`、`start_preview` 和 `start_full`。检查订阅图像与 TF。启动只允许固定相机及只读状态发布命令。请求使用 `gemini-camera.lock`，启动另取 `arm-mode.lock`。原有控制进程不停止，不夺取电机租约。底部 Terminal 接收 Camera 结果，不增加后台自动检查。

每次启动同时核对腕部 ROS 命名空间、图像发布者、已收到的帧和 Linux `/proc` 中已知的相机与状态发布命令。这样可以识别从终端启动的旧实例，也能覆盖 ROS 发现滞后的窗口。USB 相机跨 ROS 域共享，状态进程按当前 ROS 域识别。应用新建的相机和只读状态启动器分别继承 `arm-realsense.owner.lock` 和 `camera-state.owner.lock` 的文件描述符，退出时由内核释放。PID 文件只在新启动时原子更新，保留原有单行格式，不用于发信号。已有驱动、进程锁和 ROS 图只能阻止重复启动，成功仍需 USB、RGB、深度与新鲜 TF 同时通过。

### Controller 查询生命周期

普通状态经已有 Bridge `controllers_info` registry 的常驻 ROS 节点读取。完整管理快照按需使用 Rust Runtime 持有的 SSH 只读 worker，在同一连接生命周期内复用远端 ROS 节点与固定只读服务客户端，空闲不退出。连接关闭或传输错误会失效查询代次，取消正在执行及排队的读取，并销毁空闲 worker；迟到结果不能进入新连接。完整查询仍有 25 秒本机期限，协议错误/取消丢弃通道，受控只读服务超时保留健康通道；Controller 修改仍走独立事务及原有安全验证。

## 受管轨迹控制的进程边界

支持常驻切换的受管轨迹插件允许桌面在关节组不变时切换 MIT 与 POS_VEL。进程树中的 launch 只标识启动来源。在线切换与回零须核验运行时的实际驱动。切换前先将桌面 PID 文件与 launch 的父进程、启动脚本路径、初始预设、用户、ROS 域和进程启动时刻绑定，提交 HOLD 和 DISABLE 前分别重查。两个写服务与节点发现共用 5 秒期限，每次等待最多 10 ms。切换前后再次检查同一工作区的启动脚本、PID 文件、父子关系、Manager 及 launch 启动时刻、同域唯一性。保留启动脚本、launch 和 Manager，停止旧 MoveIt，调用一次 Jetson 的 `trajectory_switch.py` 完成控制器卸载、硬件生命周期切换和新预设激活。成功后重新启动 MoveIt，仍须通过驱动和控制器终态校验。未声明支持的旧插件、已关闭的启动、同预设重建和关节组改变沿用冷启动。常驻路径失败不会自动转入冷启动。

Jetson 上的固定工作区脚本 trajectory_session.py 为同用户、同 ROS 域及传输配置的 SSH 请求复用只读 ROS 节点和查询客户端，空闲 180 秒退出。Unix 套接字限制在本用户目录并校验对端 UID。它只接受枚举检查项，没有动态服务调用或电机控制入口。两路常驻状态订阅使用 best effort、volatile、队列深度 1，丢弃请求起点积压的首帧，核对后续源时间。临时命令订阅在检查结束时销毁。此节点独立于普通页面的 Controller 只读 worker。旧栈没有该文件时保留原只读路径，已提交的检查不会因超时而回退重发。

只有经过现场确认且持有任务的切换进程才会建立写客户端。切入或切出辨识预设时，新写客户端在原有 5 秒发现期限内先通过自身 ROS 节点读取一次驱动状态，核实双向通信及会话身份。常驻观察器的响应不能证明新客户端已能接收回执。随后重新读取新鲜固件状态与驱动身份，才请求 HOLD。核实持续静止和同一会话后，再请求 DISABLE。清理时再次核验，不补发第二次关闭。进程识别将实际命令和受管 launch 匹配，嵌入 SSH 的检查脚本自身不计入控制进程。需要退出 Manager 时，受管模式先严格停用、逐一卸载、核对空列表，最后复核 PID、launch 父进程、ROS 域与输出状态再发退出信号。若 launch 的标准输出与本次桌面轨迹日志为同一文件，脚本打开该文件并记下信号前的长度。仅接受此后对应 Manager PID 的正常退出行，崩溃或未确认会阻止继续启动。外部启动缺少同源日志时只检查进程退出并提示无法取得退出码。硬件或进程发生变化时停止流程。启动新模式时先加载 inactive 控制器，确认写循环及首帧回执后再按预设同时激活，最后核验实际驱动与控制器集合。

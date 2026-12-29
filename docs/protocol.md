# Bridge protocol v0.1

WebSocket protocol between the **Rebotarm Debug Desk** desktop (repo [`phamstered/rebotarm-debug-desk`](https://github.com/phamstered/rebotarm-debug-desk)) and the Jetson `easy_debug_bridge`.

Control messages use UTF-8 JSON WebSocket text frames. Images and resources use binary envelopes. Native preview readers default to a trusted-LAN WebSocket when negotiated. Control, credentials and resources stay on the tunnel. The optional [QUIC preview](./quic) negotiates an authenticated, receive-only RGBD channel through the native preview socket. No task request, acknowledgement, audio or trajectory uses UDP on the desktop link.

## Runtime Gateway

The optional `runtime_gateway:true` hello flag enables `runtime_task`. This flag comes from the running server. Omitted or false selects the compatibility API. The [Runtime object extension](./runtime-perception) reuses RCD1 and adds the source generation, sequence and object identities. Frames with selectable observations or `objects` stay on the reliable preview channel.

The control socket sends a flat object of at most 2048 bytes. Unknown, nested, duplicate or privileged fields are rejected. Each request has a nonempty `request_id` of at most 128 bytes. The Gateway supplies the ROS time and a private, connection-bound session identifier. Requests cannot choose credentials, filesystem paths or ROS endpoints.

```json
{"op":"runtime_task","request_id":"r1","operation":"submit","command_id":"camera-check-4","kind":"inspect"}
{"op":"runtime_task","request_id":"r2","operation":"heartbeat","command_id":"camera-check-4"}
{"op":"runtime_task","request_id":"r3","operation":"observe","command_id":"camera-check-4"}
```

| Operation | Contract |
|---|---|
| observe | Optional command_id. Omit for current/latest state. Never acquires or renews a lease |
| submit | Unique command_id, kind. Inspect needs no other fields. Group requires a preinstalled plan name and confirmation ARMED. The Gateway also accepts pick with nonzero decimal uint64 strings generation, sequence and object_id and confirmation ARMED. The native desktop only submits inspect and group |
| heartbeat | Original owner and command_id. Active page sends every 500 ms. Runtime cancels after 3 seconds without renewal |
| pause, resume | Original owner, group task, command_id and confirmation ARMED. Resume requires new operator confirmation |
| cancel | Original owner and command_id. Disconnect requests cancellation. A stopping response remains busy until verified |

Command IDs and plan names contain only ASCII letters, digits and hyphens. Maximum lengths are 60 and 64 respectively. Remote movement is disabled by default on the robot. Calibration and resolution of interrupted motion are local maintenance operations.

```json
{"op":"runtime_state","request_id":"r3","runtime":{"command_id":"camera-check-4","revision":"12","kind":"inspect","plan":"","phase":"succeeded","stage":"observed","message":"感知帧已核验，最新候选数 3","busy":false,"terminal":true,"supervised":true}}
```

Revision is a decimal string. Idle has no command ID. Active phases include accepted, running, paused, stopping and uncertain. Only succeeded, canceled and failed are terminal. A definite refusal before acceptance returns `runtime_rejected` with the matching command_id and message. A missing reply or ordinary error after dispatch leaves the result unknown. Query the same ID, never resubmit on reconnect. Gateway waits up to 2 seconds for the ROS service response and reserves extra request capacity for cancellation.

Gateway preview with Runtime detections is capped at 10 Hz. Both Gateway and compatibility previews use a bounded scheduling adjustment at 24 Hz and above, including plain RGBD. A delayed transform or image may consume up to half a frame period from the following interval. Long gaps reset the schedule. If the candidate skew exceeds half the tolerance, the worker waits up to 16 ms for a closer partner in compatibility detection mode and up to 6 ms for plain preview. Source timestamps, acceptance limits and capture-time TF checks still apply.
For a default AI `subscribe_rgbd` request without detection, the desktop may select `/cameras/left_arm/wrist/preview/{color/image_raw,aligned_depth_to_color/image_raw,color/camera_info}` together. The first two are Image and the third is CameraInfo. They retain capture headers and the optical frame. Output is 320×200 from 1280×800, with scaled intrinsics. A suspended renderer waits for its next animation frame to confirm an outage before falling back. A source switch cancels the previous subscription and uses a new token. The binary layout, TF and freshness gates are unchanged.


## Requests

```json
{"op":"hello"}
```

Hello response:

```json
{"op":"hello","bridge_version":"0.1.0","bridge_build_id":"dc9055f281f8","ros_distro":"humble","controllers_info_supported":true,"gravity_task_supported":true,"trajectory_task_supported":true,"trajectory_action_supported":true,"friction_sweep_supported":true,"friction_direction_supported":true,"friction_triple_supported":true,"wide_identification_supported":true}
```

`bridge_version` comes from `bridge/easy_debug_bridge/package.xml`. `bridge_build_id` is a short content hash of the Bridge package sources (generated into `bridge_build_id.hpp` / `src/bridgeVersion.ts` by `npm run generate:bridge-build-id`). Older Bridges may omit `bridge_build_id`.

- `gravity_task_supported` 表示支持按编号管理重力任务。
- `trajectory_task_supported` 表示支持直接轨迹任务。`trajectory_action_supported:true` 表示支持[以 JTC Action 结果为准的任务协议](#direct-jtc)。这些能力不保证当前控制器已激活或 Action 服务器在线。Runtime Gateway 模式下 `trajectory_action_supported` 为 `false`，禁止直接轨迹。
- 自动摩擦往返需要 `trajectory_task_supported:true` 和 `friction_sweep_supported:true`。后者要求兼容模式、直接轨迹可用，且 Bridge 构建时找到控制栈的 `microros_stm32h723_bridge/friction_sweep.hpp`。两档单侧往返还需 `friction_direction_supported:true`。三档往返还需 `friction_triple_supported:true` 和 `trajectory_action_supported:true`，由配套轨迹头文件及运行模式决定。缺少这些能力时，桌面不会自行拼装轨迹。

The native desktop waits up to eight seconds for the hello reply. Legacy Bridges can broadcast ordinary topics. A Bridge can also send motor telemetry and Joint4/gravity task events before handling hello. The desktop discards these unsolicited text events during the handshake. Other application frames, including request replies and errors, fail the handshake. Only frames received after hello enter the new session.

```json
{"op":"topics","request_id":"uuid"}
```

```json
{"op":"graph","request_id":"uuid"}
```

```json
{"op":"topic_info","request_id":"uuid","topic":"/stm32/joint_commands"}
```

```json
{"op":"node_info","request_id":"uuid","node":"/microros_stm32h723_hardware"}
```

详情请求按需读取当前 ROS Graph；名称必须是合法的绝对 ROS 名称，已离线的 Topic / Node 返回带 `request_id` 的 error。

```json
{"op":"subscribe","request_id":"uuid","topic":"/joint_states","type":"sensor_msgs/msg/JointState"}
```

`type` 必须与已发现的 Topic 类型一致。Bridge 对已知基础类型保留现有数据格式；其他已安装 ROS 2 类型支持的消息由运行时字段描述递归解码为 JSON 对象。例如 `control_msgs/msg/JointTrajectoryControllerState` 的 `actual.positions`、`time_from_start` 等嵌套内容可直接读取。缺少类型支持时返回带 `request_id` 的 error。64 位整数超出 JavaScript 安全整数范围时使用十进制字符串；NaN/Infinity 使用 `null`。

订阅 `sensor_msgs/msg/JointState` 的 `topic_message.data` 保留 `name/position/velocity/effort`，并附带 ROS 原始 `header`。例如，以下反馈使用 STM32 原始电机坐标，夹爪尚未换算为行程。

```json
{
  "op":"topic_message",
  "topic":"/stm32/joint_states",
  "data":{
    "header":{"stamp":{"sec":1790000000,"nanosec":4000000},"frame_id":"base_link"},
    "name":["joint1","joint2","joint3","joint4","joint5","joint6","gripper_finger_left_joint"],
    "position":[0,-0.7,-0.8,0,0,0,0.2],
    "velocity":[0,0,0,0,0,0,0],
    "effort":[0,1.3,0.9,0.2,0,0,0]
  }
}
```

桌面辨识按关节名取前六个臂关节，使用同帧实测位置（rad）、速度（rad/s）和力矩（N·m）。缺失时间戳、零时间戳、重复关节名、数组长度不一致或臂关节值缺失、非有限时拒绝采样。源时间相同的帧忽略，时间倒退会打断采样。桌面按源时间约 50 Hz 封顶采样。接收龄超过 500 ms 的反馈视为过期。旧 Bridge 省略 `header` 时无法在线采样，需要更新 Bridge。离线复算不依赖此订阅。

```json
{"op":"resource","request_id":"uuid","uri":"package://robot_description/meshes/base.stl"}
```

图像订阅使用每连接兴趣集合：重复 `subscribe` 不增加引用计数；只向明确订阅该 Image Topic 的连接发送像素。取消订阅或断开不会影响其他连接，最后一个兴趣消失后释放对应 ROS 订阅。普通 Topic 同样按连接分发，共享 ROS 订阅。晚加入的 robot_description 读者可收到已缓存的模型。

```json
{"op":"unsubscribe","request_id":"uuid","topic":"/camera/color/image_raw"}
```

`hello.topic_unsubscribe_supported=true` 表示可以退订普通 Topic。未握手时对已订阅的非 Image Topic 返回 error。缺少该能力时客户端只向上游退订 Image。不存在的订阅可幂等取消。成功响应为 `{"op":"unsubscribed","request_id":"uuid","topic":"/camera/color/image_raw"}`，主连接在 ACK 前清理本连接尚未发送的对应普通 Topic 数据。已发送的图像可能经独立连接迟到，接收端仍按当前兴趣过滤。名称必须是合法绝对 ROS 名称。

资源请求可增加 `"encoding":"binary"`。省略或 `"base64"` 返回原有 JSON，其他编码返回 error。新桌面优先请求二进制，并可解码忽略该参数的旧 Bridge Base64 响应。

MIT joint command:

```json
{
  "op":"joint_command",
  "request_id":"uuid",
  "mode":1,
  "position":[0.1,0.0,0.2,0.0,0.0,0.0],
  "velocity":0.0,
  "kp":8.0,
  "kd":2.0,
  "effort":0.0,
  "active_joint_mask":5,
  "confirmation":"ARMED"
}
```

`position` 可为标量（兼容旧客户端，仅驱动 joint1）或与 `JointCommand` 数组下标对齐的每关节数组。`active_joint_mask` 为客户端请求控制的关节位掩码（bit0=joint1）；省略时默认 `0x01`（仅 joint1）。Bridge 要求所选位全部落在固件 `HardwareStatus.active_joint_mask` 内，只对有效位写入非零通道，其余通道保持 0。v1 中 `velocity` / `kp` / `kd` / `effort` 仍为全局标量，复制到每个使能关节。

HOLD、TRACK和RETURN必须携带 `confirmation: "ARMED"`。DISABLE忽略输入值并将所有通道写零；显式 `active_joint_mask: 0` 在非 DISABLE 下会被拒绝。

MIT 手动 `joint_command` 仍要求 `|effort| ≤ 1 N·m`。在支持主动 HOLD 前馈的固件上，`JointCommand` 和 `JointCommandMasked` 的 HOLD 都会锁存位置、保持零目标速度，并按新鲜有效指令逐帧更新前馈。超过 100 ms 未收到有效指令后清零前馈，保护 HOLD 和故障锁存不沿用旧值。旧固件在 HOLD 中忽略前馈。不能从 `mode=0` 单独推断当前前馈。

ROS 2 控制器直接发布的前馈使用[逐轴限幅](./basic-features#mit-feedforward)。固件拒绝越限整帧。Motor 手动指令的限幅和消息字段保持不变。

### Motor V2：能力、模式事务与 POS_VEL

V1 `JointCommand` 类型/Topic/布局冻结为 MIT。非 DISABLE 的 `joint_command` 若带 `control_mode`、`drive_mode`、`pos_vel`、boot/epoch/lease/source 字段会返回 error，不忽略这些字段后执行 MIT；DISABLE 仍忽略控制值、清零并在所有驱动模式下可请求。

`hello.motor_control_supported` 仅表示 Bridge 构建包含 V2 IDL，不是固件能力。运行能力由 `{"op":"motor_capabilities","request_id":"uuid"}` 查询，响应为同名 op 和 `motor_control`；发现 V2 固件后每个 WebSocket 另收到 100 ms 合并推送 `motor_control_status`，无需页面 Topic 订阅。状态包含：

- `supported/fresh/reason/age_ms/protocol_version`；age_ms 包括源时间年龄、发送排队及保守的 250 ms 写入预算，用作接收端新鲜度上界。发现过 V2 发布者或状态后不再返回旧固件降级路径，重复源时间戳不刷新有效期。
- `boot_id/source_id/owner_source_id/stamp_ns` 为十进制字符串，避免 JS 丢失 uint64 精度；source 由 Bridge 为连接随机生成，客户端不能指定。
- `control_epoch/lease_id/selected_joint_mask/enabled_joint_mask/verified_joint_mask/pos_vel_supported_mask`，七轴 `control_modes`（UNKNOWN/MIT/POS_VEL）、`velocity_limit_max/position_min/position_max`。
- `switching/operation_id/operation_state/last_command_sequence/mode/fault_code/error_code/rejected_sequence/reject_code`；operation state 为 idle=0/pending=1/success=2/failure=3/cancelled=4。
- `disabled_verified` 为全七轴在本次实际 CAN 停止之后收到新鲜 DISABLED 反馈的证明。旧使能掩码为零、发布成功或服务 ACK 不能替代它。

```json
{"op":"motor_set_control_mode","request_id":"uuid","control_mode":"POS_VEL","boot_id":"123","control_epoch":7,"active_joint_mask":3,"confirmation":"ARMED","support_confirmation":"SUPPORTED"}
```

模式操作要求新鲜身份、已核验关闭输出和现场支撑确认。Bridge 先发布三帧 V1 DISABLE，等待新状态及对应序列，再调用独立 ROS `MotorControl` 服务。服务 accepted 只代表受理；异步等待选中轴实际模式读回、operation SUCCESS 和新 epoch 后才回复 `motor_set_control_mode_result`，包含 `terminal:true,motor_control`。恢复 MIT 时还要求整组七轴读回 MIT，并自动 RELEASE V2 来源后才完成。事务最多等待 10 秒；取消、身份变化、超时或失败会请求 DISABLE，不重放模式申请，也不自动执行目标。

```json
{"op":"motor_control_lease","request_id":"uuid","lease_action":"acquire","control_mode":"POS_VEL","boot_id":"123","control_epoch":8,"active_joint_mask":3,"confirmation":"ARMED"}
```

先由同一连接完成 POS_VEL 配置，再申请 lease；回复 `motor_control_lease_ack` 需要新状态证明相同来源、非零 lease 与关节集合。`lease_action:"release"` 仅在整组恢复 MIT/关闭后可用；正常模式恢复流程已自动释放。旧 lease 不跨停止、断流、重启或重新配置复用。从固件授予 ACQUIRE 起，输出仍关闭时的首帧等待窗口由固件决定。含 [固件 #56](https://github.com/phamstered/rebotarm-executor/issues/56) 修复的版本为 2000 ms，旧版为 500 ms，协议版本号不能区分这两种实现。Motor 页的 Bridge / 原生首帧等待窗口仍为 500 ms。首帧之后固件使用 100 ms 命令 watchdog，Bridge / 原生使用 250 ms 写流监视。状态查询和后续发布 ACK 不延长指令有效期。

```json
{"op":"motor_command_v2","request_id":"uuid","boot_id":"123","control_epoch":8,"lease_id":12,"control_mode":"POS_VEL","mode":1,"active_joint_mask":3,"position":[0.1,0.2,0,0,0,0,0],"pos_vel":{"velocity_limit":[0.2,0.2,0,0,0,0,0]},"confirmation":"ARMED"}
```

V2 仅 mode=0 HOLD / mode=1 TRACK，两个数组恰好七个有限 float32；未选轴字段必须为零，选中轴速度上限为正且不超过已验证值，TRACK 目标在固件报告范围内。HOLD 由固件锁存当前位置。Bridge 分配统一序列并返回 `motor_command_v2_ack`（sequence/mode/boot_id/control_epoch/lease_id）；该 ACK 只说明发布，不能证明执行或到位。

首帧验证并发布成功后，Bridge 保存同一来源、boot/epoch/lease/mask 的有效参数快照，并在本机 ROS 定时器中每 20 ms 续发；每帧重新分配 sequence 并复核固件身份、许可、硬件反馈和订阅者。页面仍每 50 ms 提交已确认的快照；本机续帧不刷新客户端存活时间。250 ms 未收到有效客户端指令、连接断开、显式 DISABLE 或上述校验失效会清除快照并请求关闭输出；等待首帧窗口仍为 500 ms。超时后的迟到请求不能恢复流或重新获取许可。到位本身不结束 TRACK，保持最后目标；HOLD 仍由固件锁存位置。固件 100 ms 续帧看门狗保持不变。 例外：已发布的流获得相同 boot/epoch/source/mask 的新鲜 `mode=0`、`lease_id=0`、`enabled_joint_mask=selected_joint_mask`、已验证 POS_VEL 模式、非 switching/disabled 且 fault 为 0 或 11 的回读时，清除流并保留本地 HOLD，不请求 DISABLE。迟到请求的 `error` 同时携带 `motor_control` 回读，接收端先识别 HOLD 再处理失败，避免错误回复早于定时推送时请求卸力。该状态不授予新许可，不构成输出关闭或任务完成；随后连接关闭也不覆盖已确认保持。显式 `joint_command mode=3` 仍生效。


ROS Topic 从实际 `command_topic` 派生：命令追加 `_v2`，同父 namespace 下的 `motor_control_status` 与 `motor_control` 分别用于状态及服务。旧 ROS overlay 不含 V2 头文件时 Bridge 仍可编译，能力明确不支持。所有模式配置、lease 与 V2 帧都参与原生全局任务锁，仍只允许 `page-motor` 发起；DISABLE 优先旁路。V2 停止完成需 HardwareStatus 加相同 boot 的新 MotorControlStatus 证明，包括本次序列、`disabled_verified`、lease=0、mode=3、无使能且无切换。恢复文件只保存原连接、任务编号和操作类别，不保存目标、lease 或恢复发送权限。

直接轨迹请求使用 `trajectory_command`。以下是新桌面原生层发给新版 Bridge 的 WebSocket 报文。Bridge 通过 JTC 的 `control_msgs/action/FollowJointTrajectory` 发送目标。

```json
{
  "op":"trajectory_command",
  "request_id":"uuid",
  "command_id":"trajectory-uuid",
  "result_protocol":"jtc_action_v1",
  "topic":"/arm_trajectory_controller/joint_trajectory",
  "joint_names":["joint1","joint2","joint3","joint4","joint5","joint6"],
  "trajectory_points":[
    {"positions":[0,0,0,0,0,0],"velocities":[0,0,0,0,0,0],"time_from_start":0.1},
    {"positions":[0.1,0,0,0,0,0],"velocities":[0,0,0,0,0,0],"time_from_start":2}
  ]
}
```

`topic` 是兼容现有请求的控制器选择字段。Bridge 校验其白名单和订阅者，再向对应控制器提交一次 Action 目标。缺少订阅者或 Action 不可用时拒绝请求，不会回退到 Topic 发布。摩擦往返固定使用机械臂，页面不提供 `topic`。

| 请求字段 `topic` | ROS 2 Action |
| --- | --- |
| `/arm_trajectory_controller/joint_trajectory` | `/arm_trajectory_controller/follow_joint_trajectory` |
| `/gripper_trajectory_controller/joint_trajectory` | `/gripper_trajectory_controller/follow_joint_trajectory` |

`trajectory_points` 最多 64 个点，`joint_names` 最多 32 个且不允许重复或空白；每个点的 `positions` 长度必须等于 `joint_names`，机械臂的 `velocities` 可为空数组，夹爪必须提供速度；`time_from_start` 必须为正且在转换为纳秒后严格递增。所有数值必须有限，末点提供的速度必须为零。

桌面端通过现有通用 `subscribe` 读取 active 控制器的 `control_msgs/msg/JointTrajectoryControllerState`（`~/controller_state`，旧版兼容 `~/state`），按其中的 `joint_names` 构造完整关节集合和顺序，不能直接复制可能含夹爪等额外关节的 JointState。下发前要求 JointState 与控制器反馈均在 1 秒内。`trajectory_command_ack` 的 `accepted:true` 仅确认 Bridge 已发送目标请求。JTC 仍可能拒绝该目标，执行结果以[原编号的终态](#direct-jtc)为准。


### 辨识行程与能力

兼容模式下，Bridge 具备重力 Action、直接轨迹和新版控制栈的行程生成器时，`hello.wide_identification_supported` 为真。该标记反映编译与运行模式，不代表当前 Action 服务器在线或控制器可用。旧版或缺失标记时，Desk 禁止大行程和高于 10 N·m 的重力任务。部署时先升级控制栈，再用相同 overlay 构建 Bridge 并重连。

小行程省略以下两个字段。大行程必须在原有 `confirmation:"ARMED"` 之外同时提交两个顶层字段。

- `range_confirmation:"URDF_90"` 表示单独核对了行程。
- `range_preview` 为端点字符串，单轴摩擦一组，重力按 J1–J6 顺序六组。按 `floor(rad × 1000000 + 0.5)` 取整数微弧度，组内用冒号连接上下限，组间用逗号连接，不带空格、加号、前导零或负零。配套模型 J2 摩擦示例为 `"-2983000:-157000"`。六轴重力示例为 `"-1200000:1200000,-1600000:-157000,-1800000:-157000,-1000000:1000000,-1000000:1000000,-1500000:1500000"`。

远端重算 URDF 两端各内收跨度的 5% 后与任务限位的交集，预览只参与比较。缺字段、起点不符合对应任务要求或预览不匹配时拒绝。摩擦测试轴和旧版独占重力的六轴起点必须在区间内。受管重力另允许从 HOME 附近进入。两类自动路径均不会自动绕障。重力任务独立核验 z=0 桌面净空。

### 摩擦力辨识的单轴自动往返

辨识页仅在原生桌面使用 `trajectory_command` 的受限变体。确认周围安全和运动范围后，每次只允许指定一个轴。示例包含 Rust 发往新版 Bridge 时补入的协议标记。

```json
{
  "op":"trajectory_command",
  "request_id":"request-uuid",
  "command_id":"sweep-uuid",
  "result_protocol":"jtc_action_v1",
  "friction_joint":"joint2",
  "confirmation":"ARMED"
}
```

- 必须指定 `joint1` 至 `joint6` 中的一个关节和 `confirmation:"ARMED"`。只允许上述字段和以下三组可选字段中的至多一组。原生 `page-gravity` 不能提交自定义轨迹、Topic 或速度，`page-motion` 仍走原有的完整轨迹请求。
- 不带行程、方向或方案字段的小行程保留默认两档双侧语义，距两端各至少 0.13 rad。受管 MIT 驱动读回、六轴有限力矩、起始实测速度绝对值均 ≤0.02 rad/s 是所有自动往返的共同条件。
- 两档单侧小行程必须同时带 `friction_direction`（字符串 `negative` 或 `positive`）与 `friction_start_urad`（确认时起点按 `floor(rad × 1000000 + 0.5)` 转换的安全整数）。例如 J2 起点 −0.01 rad，附加 `"friction_direction":"negative","friction_start_urad":-10000`。两端各内缩 0.01 rad，在此区间内必须恰好一个方向能移动 0.12 rad。Bridge 分别复核预览和最新原始实测的方向，偏差不得超过 0.003 rad，再从实测起点生成轨迹。缺字段、方向变化、两方向都可行或都不可行、起点不在区间内均拒绝。旧版不能接收单侧请求，禁止降级或自动重发。
- 三档小行程必须同时带 `friction_profile` 和 `friction_start_urad`，起点编码与 0.003 rad 复核条件同上。不得另带 `friction_direction`、范围或速度字段。例如 J2 起点 −0.068475 rad、上限 0 时，附加 `"friction_profile":"triple_negative_offset","friction_start_urad":-68475`。Bridge 对确认起点和当前起点各自重新计算完整方案。任一不符即拒绝，不降级、不重试。
  - `triple_both` 对应正负方向均可走 0.12 rad。先减小 0.12 rad，再以 0.08、0.14、0.20 rad/s 在两端各往返一次并回起点。33 点，约 20.9 秒。
  - `triple_negative_offset` 和 `triple_positive_offset` 对应仅命名方向可走 0.12 rad，另一方向能走 0.04 rad。先向另一方向移动 0.04 rad，再与长端之间以 0.06、0.09、0.16 rad/s 各往返两次，最后回起点。进出段 0.05 rad/s，57 点，约 33.7 秒。
  - `triple_negative` 和 `triple_positive` 对应仅命名方向可走 0.12 rad，另一方向不足 0.04 rad。从起点向命名方向以 0.06、0.11、0.16 rad/s 各往返两次。49 点，约 24.3 秒。三类方案均在硬限内保留 0.01 rad。
- 大行程使用 `range_confirmation` 和 `range_preview`，不能与单侧或三档字段混用。URDF 中间 90% 再与两端各留 0.01 rad 的区间取交集，有效跨度至少 0.24 rad。受管驱动、控制器状态、反馈及模型持续受监测。丢失准入条件会请求停止。
- Jetson 从六轴实测位置生成完整样条，通过已激活的机械臂 JTC 的 `/arm_trajectory_controller/follow_joint_trajectory` 执行。其余五轴保持经起点检查的目标，原始测量最多容许 0.01 rad 越界并钳到硬限内，控制器插值种子与所有轨迹点仍严格限位。默认两档双侧小行程下选中轴先到起点减 0.12 rad，再依次以 0.08 和 0.16 rad/s 在起点 ±0.12 rad 之间正反往返，最后回到起点。含 0.5 秒起始段、0.4 秒加减速段和每段后 0.3 秒停留，计划时长约 16.7 秒。两档单侧小行程仅向确认方向偏移 0.12 rad 再返回，每档各往返两次，计划时长 15.1 秒。大行程先到有效低端，再以相同两档速度各往返整个有效区间一次，最后回到实测起点。各轨迹点的时间就近舍入到整数纳秒。沿用直接 JTC 的订阅者、限位和连续样条校验，不做避障规划。
- `trajectory_command_ack`、`trajectory_task_state`、取消、租约及断线恢复沿用下文直接 JTC 任务协议。桌面收到匹配的 `succeeded/jtc_succeeded` 后才采用未中断的自动往返样本，两档仍兼容旧版 Bridge 的 `succeeded/target_observed`，三档只采纳 JTC 成功回执。终态只证明轨迹任务结果，样本仍需通过正反向配对及拟合质量检查。反馈采集沿用 JointState，Bridge 不接收桌面传入的补偿参数。

### Controller 列表与查询状态

`hello.controllers_info_supported` 表示是否编译了 Controller Manager 消息支持，独立于 MoveIt 功能。缺少或为 false 时，新桌面明确提示升级/补全 Bridge，不回退到每次启动 ROS CLI 的查询路径。

```json
{"op":"controllers_info","request_id":"uuid","refresh":false}
```

省略 `refresh` 或为 false 时立即读取共享缓存，不额外发起 ROS 请求。Bridge 的常驻 `/controller_manager/list_controllers` 客户端同时为列表与运动健康检查提供数据：最多一个在途请求，响应上限 2 秒，成功后间隔 1 秒轮询，失败后按 1/2/4/8 秒退避，迟到响应不能覆盖新状态。列表查询不改变 Controller/硬件状态，也不续期运动任务的拥有者租约。

```json
{"op":"controllers_info","request_id":"uuid","supported":true,"manager":"/controller_manager","available":true,"fresh":true,"has_snapshot":true,"snapshot_sequence":12,"snapshot_age_ms":84,"snapshot_time_ms":1793623704000,"query_state":"ready","query_pending":false,"retry_after_ms":0,"request_wait_ms":0,"controllers":[{"name":"arm_trajectory_controller","type_name":"joint_trajectory_controller/JointTrajectoryController","state":"active"}],"message":""}
```

- `controllers` 保留服务最近一次成功返回的完整列表；`snapshot_sequence` 只随成功快照递增。成功的空列表也有有效快照；从未成功时 `has_snapshot:false`、序号 0、列表为空，省略两个时间字段。
- `snapshot_time_ms` 是 Jetson 保存快照时的 Unix 毫秒；`snapshot_age_ms` 由单调时钟计算。`available` 与 `fresh` 相等，仅在最近查询未失败且快照年龄 <3100 ms 时为 true；在途查询可在此期限内保留有效的前次快照。
- 查询超时、服务不可用或其他失败立即失效，但保留最后成功的行供只读查看；旧行不能作为当前控制状态或执行许可。`request_wait_ms` 是本请求进入 Registry 到生成同一份快照响应之间的单调等待时长，范围 0–5000 ms；缓存/立即响应可为 0，之后的发送队列等待不计入它。前端把 `max(0, 请求往返耗时 − request_wait_ms)` 保守加到快照年龄，再按本机单调时钟累计，覆盖传输、发送排队及界面调度延迟；超期自动失效，断线/重连清除旧会话数据。
- `query_state` 为 `waiting`（初始等待）、`ready`、`pending`、`timeout`、`unavailable`（ROS 服务不可用）、`error`、`stale` 或 `unsupported`；`query_pending` 表示是否有在途请求，`retry_after_ms` 给出下一次允许查询前的剩余退避时间。WebSocket 断开或请求失败由桌面单独标记，不能据此认定 Controller 已停用。
- `refresh:true` 为强制核验：只能由本请求进入之后才发起的 ROS 查询完成，不能用旧缓存或预先在途的响应证明刷新成功。多个等待者合并后续请求；既有请求先结束或超时，再进行新查询，显式强制查询可跳过成功后的轮询间隔，失败退避仍有效。每个等待者最长 5 秒，全局最多 64 个、每连接最多 8 个；断开清理该连接等待者。
- 桌面每秒读取缓存；手动刷新和 Controller 切换前后使用强制核验。切换后先排空操作期间发起的界面查询，再请求新的核验，避免用切换前的状态确认结果。Controller 类型、active/interface、硬件、时钟、反馈及运动门禁继续独立校验。

### GravityIdentification

`hello.gravity_task_supported` 表示支持既有重力任务生命周期。`hello.managed_gravity_supported:true` 另外要求兼容模式、配套 Action 和 `managed_gravity.hpp`、大行程与直接轨迹支持、Controller 查询能力和标准 `/stm32` 话题。它描述构建能力。运行中的控制器组合由 `controllers_info` 和 `position_motion_observe.trajectory_drive` 独立核验。自动执行仅在原生桌面开放，依赖原生会话续租。

`hello.gravity_profiles_supported:true` 还要求编译所用 overlay 包含 `gravity_profiles.hpp`。运行时的 `trajectory_drive.identification` 可为 `none`、`gravity`、`gravity_pos_vel` 或 `friction`。具备 `gravity_profiles_version=1` 的七轴受管重力预设可附带 `trajectory_drive.gravity_drive_identity`。该身份用于绑定会话，锁存后仍可出现，不能单独作为放行凭据。该字符串为 `boot_id:control_epoch:source_id:lease_id`，依次为十进制 uint64、uint32、uint64、uint32，不能在 JS 中将两个 64 位值转成浮点数。前三项为正，MIT 的租约为 0，POS_VEL 必须为正。

#### 桌面净空版本

- 编译时具备 Gravity Action 和 `gravity_table.hpp` 且未处于 Runtime 模式的 Bridge 可以声明 `hello.gravity_table_supported:true`。原生端和 Bridge 对全部自动重力启动请求要求 `gravity_table_version:2`，这是独立于驱动模式和拟合协议的路径版本。客户端不能下发自定义姿态。查询、取消、停机不因缺少此启动标记被拦截。
- `trajectory_drive.gravity_table_version` 为 2 或未核验时的 0。`gravity_table_hold` 表示受管驱动净空保持已锁存。新受管目标要求版本 2、未锁存、身份和全部原有准入条件满足。任一姿态的检查点高度低于 80 mm 拒绝预检，实测或参考低于 60 mm 触发受管保持。锁存后不能恢复运动或续租。POS_VEL 保持仍上报 TRACK，只有同一七轴会话、控制器、新鲜固件反馈、保持标志和静止证据均满足时，才允许确认本次任务停止。
- 运动学预览采用 `TABLE_Z0_V2`，桌面是 `base_link` 下 z=0。配套版本、模型与几何限制见[操作说明](./gravity-identification#桌面净空)。

#### 受管重力辨识

受管会话的桌面请求示例如下。起点只用于一致性复核。每次启动均需重新进行安全确认。更改参数、切换页面或失去连接后撤销确认。

```json
{
  "op": "gravity_id_send_goal",
  "gravity_table_version": 2,
  "gravity_route": "managed_mit_v1",
  "managed_start_urad": "0,-700000,-800000,0,0,0",
  "command_id": "goal-uuid",
  "request_id": "request-uuid",
  "confirmation": "ARMED",
  "joint_mask": 30,
  "mode": 0,
  "pose_set_id": [],
  "settle_time_s": 1.5,
  "capture_window_s": 1.0,
  "write_yaml": false,
  "hot_reload": false,
  "output_yaml_path": "",
  "max_effort_nm": 10.0,
  "max_velocity_rad_s": 0.15,
  "command_timeout_ms": 100,
  "lock_gripper": true
}
```

- `gravity_route` 和 `managed_start_urad` 必须同时出现。`managed_start_urad` 是按 J1–J6 排列的 6 个十进制 int32 微弧度值，用逗号分隔，禁止空格、前导零、加号或负零。任一轴起点变化超过 0.003 rad 须重新确认。`mode=0`、`joint_mask=1..63`，禁止自定义姿态。锁定夹爪，禁止写 YAML 和热加载，路径为空。只有拟合轴受到掩码筛选，六轴均可运动。
- 受管速度 0.001–0.15 rad/s，静稳时间大于 0 且至多 60 s，单姿采样 0.1–60 s，至少 5 个独立样本。`max_effort_nm` 大于 0 且至多 28 N·m。MIT 逐轴约束前馈，POS_VEL 只检查模型，不通过命令限制电机力矩。`command_timeout_ms` 为正数，受管控制器核验关节反馈年龄时最多取 250 ms。大行程还需 `range_confirmation:"URDF_90"` 和六组 `range_preview`。
- 受管大行程的 `range_preview` 仍只描述 12 姿采样区间。区间外起步仅限六轴均距配套 HOME `[0, -0.01, -0.01, 0, 0, 0]` 不超过 0.1 rad，且 HOME 和实测起点均在 URDF 硬限内。`managed_start_urad` 仍传确认时的实测起点。控制器按最新实测位置生成首段，各轴进入即收回该轴的起步余量。无需新增字段，旧控制器会拒绝区间外起步，禁止自动降级。
- Bridge 核验七轴实际驱动、专用控制器和接口、运动命令与失能订阅者，向 `/gravity_identification_controller/identify` 转发原有 Action 类型。`pose_set_id` 共三项。第一项见下表，第二项始终为 `managed_start_urad`，第三项必须是 `TABLE_Z0_V2`。目标由控制栈生成，服务缺失或能力不符时拒绝，禁止回退到旧节点。

| WebSocket `gravity_route` | `identification` | ROS `mode` | `pose_set_id` 第一项 |
|---|---|---|---|
| `managed_mit_v1` | `gravity` | 4 或 5 | 小行程 `STANDARD_12_V2`，大行程 `range_preview` |
| `managed_mit_measured_v1` | `gravity` | 6 | 仅小行程 `STANDARD_12_J13_V2` |
| `managed_pos_vel_v1` | `gravity_pos_vel` | 7 或 8 | 小行程 `STANDARD_12_V2`，大行程 `range_preview` |

原 MIT 路径禁止附加 `gravity_drive_identity`。后两种必须原样传回已确认的该字段，要求新能力、身份新鲜且匹配。除六轴位置与速度的 12 个接口和夹爪位置与速度的 2 个接口外，MIT 辨识控制器还应占用六轴 effort。POS_VEL 的专用采集器不占用任何命令接口，要求协议 4、四项七轴掩码、全部实际模式、TRACK、有效控制源和租约、操作成功及非零已接纳序号，换姿速度不得超过 `motor_speed_limit`。

- 模式 6 要求节点基础门限为 0.030 rad，仅将 J1、J3 允许的偏差改为 0.055 rad。采样阶段与终态的 `message` 对超出常规误差的窗口逐行标记，例如「第 1 姿 J1、J3 超过 0.030 rad，待复核」。新 Bridge 在 Action 结果中附带 `gravity_profile`（ROS 模式编号）。成功报告可选 `gravity_run`，含 `profile`、`drive`、`range`（`standard` 或 `wide`）、`tolerance_ceiling_by_joint_rad`、`review`（从 1 开始的 `pose` 与 `joints`）和 `rmse_total_nm`。由远端结果生成，不从表单猜测。
- ROS 接受目标后，Bridge 在 50 ms 定时器内向 `/gravity_identification_controller/lease` 发布含 Goal UUID 和当前时间戳的 `action_msgs/msg/GoalInfo`。首个有效租约须在 3 s 内到达，此后超过 1 s 未续约会中止。取消或原连接租约过期停止续约。Controller 仅取消本任务对应的 JTC 目标，等待其终态，取消后 2 s 未确认时请求锁存保持。
- 反馈及结果沿用下文格式。`HOLD_SETTLE`（阶段 4）期间，若实测姿态尚未达到采样容差，控制器可在 JTC 成功后等待最多 5 秒。`message` 按行报告姿态与各超差轴的目标、实测和偏差。超时的终态 `message` 保留明细。桌面只显示当前任务的等待信息，只有阶段 5 的反馈可用于显示最近一次采样力矩。成功仅表示完成拟合与停稳核验，`yaml_path` 为空，不代表参数已生效。

#### 旧版独占重力辨识

旧版请求省略 `gravity_route`、`managed_start_urad` 和 `gravity_drive_identity`，只允许走 `/StartGravityID`。不得与受管会话并用。按[重力任务操作说明](./gravity-identification)启动 `state_only:=true` 和独立 Action，核对整组指令通道独占。

- 大行程另需上述两个行程字段，显式指定 `mode=0`、非零的六位拟合掩码、`max_velocity_rad_s`（0.001–0.15）、`write_yaml` 与 `hot_reload`。禁止 WebSocket 传非空姿态集。Bridge 对通过检查的独占请求统一使用外层 ROS Action `mode=9`。大行程为 `pose_set_id=["TABLE_Z0_V2","2","URDF_90",range_preview]`。控制栈保留原重力软限位，预检全程桌面净空与力矩。
- 小行程为 `pose_set_id=["TABLE_Z0_V2","0"]`。前馈上限超过 10 N·m 时改用 `["TABLE_Z0_V2","3"]`。旧节点会拒绝外层模式 9，新节点拒绝旧外层模式和不匹配的姿态集。WebSocket 不能指定这些 ROS 模式。
- WebSocket 只支持 `mode=0`（FULL_ARM），拒绝 `mode=1`（PAYLOAD）。默认 12 个姿态，遇到低净空路径会拒绝，不能自动绕障。`joint_mask` **仅选拟合轴，全部六轴都可能运动**。默认选 J2–J5（`0x1E`）。常用模型的 J1、J6 重力变化通常不足。Desk 禁止空选。小行程旧客户端省略掩码或传零时 Bridge 仍按 `0x3F` 处理。
- 配套节点在运动前根据模型核验所选轴的可观测性。要求三路新鲜的 JointState、HardwareStatus 和 MotorControlStatus，六轴静稳、七轴 MIT 均已核验、无 V2 所有者和租约，命令有订阅者。起始时 HardwareStatus 与 MotorControlStatus 必须同为 DISABLE，最后接纳序号一致且非零，驱动回读须为 `disabled_verified=true` 且 `enabled_joint_mask=0`。节点接续已接纳序号，首个 HOLD 经回读确认后才进入 TRACK。掩码和 V2 通道不能同时控制。若启用 `lock_gripper`，配套节点保持启动时的夹爪原始位置。关闭该项只将夹爪控制字段清零，七轴命令仍可能使能夹爪。旧版节点可能给出 0 rad 目标。
- Desk 提交的数值必须为有限正数，静稳与单姿态采样时长各不超过 60 秒，前馈上限默认 10 N·m、最大 28 N·m，超过 10 的输入须在转换为 ROS float32 后仍高于 10（J1–J3 编码 28，J4–J6 编码 10）。实际前馈还受节点配置及 MIT 命令上限 24.3 / 6.3 N·m 约束，换姿速度不低于 0.001 rad/s。静置采样仍用 TRACK、零目标速度与重力前馈。`command_timeout_ms` 只传给主机端，不能改写固件约 100 ms 的保护 HOLD 和约 500 ms 的故障 11 超时。
- `write_yaml` 与 `hot_reload` 独立，默认均关闭。启用写入会覆盖 Jetson 同名文件，空路径按节点默认路径处理。YAML 覆盖六轴，未拟合轴为先验值。配套节点的热加载仅请求更新已拟合轴。需要已配置的 `gravity_compensation_controller` 支持 `expected_gravity_params`、原子写入及读回核验。独占运行时若没有可用控制器，后续可导出报告再用 CLI 应用。结果 `success:true` 仍可能伴随 `message` 含 `hot_reload deferred`，此时不能推断运行时更新成功。

Cancel：

```json
{"op":"gravity_id_cancel","request_id":"uuid","command_id":"goal-uuid"}
```

可选状态查询：

```json
{"op":"gravity_id_status","request_id":"uuid"}
```

## Responses and events

Topic discovery:

```json
{
  "op":"topics",
  "request_id":"uuid",
  "topics":[{"name":"/joint_states","types":["sensor_msgs/msg/JointState"]}]
}
```

Topic data:

```json
{
  "op":"topic_message",
  "topic":"/joint_states",
  "data":{"name":["joint1"],"position":[0.2],"velocity":[],"effort":[]}
}
```

ROS node/topic graph:

```json
{
  "op":"graph",
  "request_id":"uuid",
  "nodes":[
    {"id":"node:/joint_state_publisher","label":"/joint_state_publisher","kind":"node","types":[]},
    {"id":"topic:/joint_states","label":"/joint_states","kind":"topic","types":["sensor_msgs/msg/JointState"]}
  ],
  "edges":[
    {"source":"node:/joint_state_publisher","target":"topic:/joint_states","relation":"publish"}
  ]
}
```

`relation` 为 `publish` 时方向是 ROS Node → Topic，为 `subscribe` 时方向是 Topic → ROS Node。Topic 节点可继续通过 `subscribe` 请求获取实时数据。

Topic 详情（与 `ros2 topic info -v` 同类信息）：

```json
{
  "op":"topic_info","request_id":"uuid",
  "topic_info":{
    "name":"/stm32/joint_commands",
    "types":["microros_stm32h723_bridge/msg/JointCommand"],
    "publishers":[{"node_name":"microros_stm32h723_hardware","node_namespace":"/","topic_type":"microros_stm32h723_bridge/msg/JointCommand","endpoint_type":"PUBLISHER","gid":"01.0f.3d.7c","qos":{"reliability":"BEST_EFFORT","history":"UNKNOWN","depth":0,"durability":"VOLATILE","lifespan":"Infinite","deadline":"Infinite","liveliness":"AUTOMATIC","liveliness_lease_duration":"Infinite"}}],
    "subscriptions":[]
  }
}
```

`gid` 实际包含完整的 RMW GID 字节；示例为缩写。QoS 时长为 `Infinite`、`Default` 或 `<sec>s <nsec>ns`。端点数量以数组长度为准，响应反映请求时的发现快照。

Node 详情：

```json
{"op":"node_info","request_id":"uuid","node_info":{"name":"/microros_stm32h723_hardware","namespace":"/","publishers":[{"name":"/stm32/joint_commands","types":["microros_stm32h723_bridge/msg/JointCommand"]}],"subscriptions":[],"services":[],"clients":[]}}
```

Resource:

```json
{
  "op":"resource",
  "request_id":"uuid",
  "uri":"package://robot_description/meshes/base.stl",
  "mime":"model/stl",
  "base64":"..."
}
```

二进制资源为单条 WebSocket binary message（可能由多个 WebSocket continuation frame 组成）：

| 字节 | 内容 |
| --- | --- |
| 0–3 | ASCII `RCR1`，与图像的 `RCI1` 区分 |
| 4–7 | 大端 uint32，UTF-8 JSON 元数据长度 |
| 8… | 元数据后紧接原始文件字节 |

元数据：`{"op":"resource","request_id":"uuid","uri":"package://robot_description/meshes/base.stl","mime":"model/stl","data_length":1234}`。`data_length` 必须与实际负载长度完全相符；零字节文件合法。客户端按 `request_id` 关联请求，资源响应不参与 Topic 广播。超过 64 MiB 和不存在的文件返回带 `request_id` 的 error。二进制读取中途失败时关闭发送该消息的连接，防止拼接不完整帧。

`uri` 仅接受 `package://<package>/<relative-path>`。Bridge 会在跟随资源符号链接前校验相对路径边界，因此兼容 ROS 2 `--symlink-install`，同时拒绝绝对路径、package 根目录和越过 package 目录的 `..` 路径。

Error:

```json
{"op":"error","request_id":"uuid","message":"错误说明"}
```

Command acknowledgement:

```json
{"op":"joint_command_ack","request_id":"uuid","sequence":42,"mode":1}
```

Trajectory command acknowledgement:

```json
{"op":"trajectory_command_ack","request_id":"uuid","command_id":"trajectory-uuid","accepted":true}
```

辨识任务的本地准入失败由原生层返回，例如缺少能力、运动冲突或出队时发送许可已失效。必须核验 `op` 和 `command_id`。重力受理需要 `accepted:true`。摩擦往返在发送前被拦截时还带有 `evidence:"not_published"`。超时、错号和未知发送结果不能按本地拒绝处理。

```json
{"op":"gravity_id_send_goal_ack","command_id":"goal-uuid","accepted":false,"message":"本次运动未下发，桌面端拦截原因：已有运动任务"}
```

```json
{"op":"trajectory_command_ack","command_id":"sweep-uuid","accepted":false,"evidence":"not_published","message":"本次运动未下发，桌面端拦截原因：缺少自动往返能力"}
```

Gravity ID feedback（Bridge → Desk，节流 ≤10 Hz）：

```json
{
  "op": "gravity_id_feedback",
  "command_id": "goal-uuid",
  "phase": 5,
  "pose_index": 3,
  "pose_count": 12,
  "active_joint_mask": 30,
  "residual_nm": [0.1, 0.2, 0.05, 0.3, 0.0, 0.0],
  "measured_effort_nm": [0.1, 1.2, 0.55, 0.4, 0.0, 0.0],
  "model_effort_nm": [0.0, 1.0, 0.5, 0.1, 0.0, 0.0],
  "rmse_running": 0.0,
  "fault_code": 0,
  "message": "capturing"
}
```

换姿、静稳和采样阶段的 `pose_index` 从 0 起，界面将上例显示为第 4 个姿态。只有采样阶段（`phase=5`）的有效测量帧更新最近一次力矩。其他阶段的零占位数组不代表测量值。`active_joint_mask` 对应 Action 拟合关节，与固件 HardwareStatus 的七轴硬件掩码分开。

Gravity ID result：

```json
{
  "op": "gravity_id_result",
  "command_id": "goal-uuid",
  "terminal": true,
  "task_phase": "succeeded",
  "success": true,
  "fault_code": 0,
  "gravity_scales": [1,1,1,1,1,1],
  "torque_biases_nm": [0,0,0,0,0,0],
  "rmse_per_joint": [0,0.01,0.01,0.01,0.01,0],
  "rmse_total": 0.01,
  "yaml_path": "",
  "message": "ok"
}
```

Gravity ID status（推送或应答）：

```json
{"op":"gravity_id_status","command_id":"goal-uuid","status":"awaiting_stop","terminal":false,"busy":true}
```

### 本地样本、报告和参数应用

导出的 `rebotarm.samples.v1` JSON 包含 `joints`（按 joint1…joint6 排列）与 `samples`（只读或小行程采集最多 8,000 帧，大行程往返和样本导入最多 20,000 帧）。每帧有严格递增的 `timeS`、六项数组 `position/velocity/effort`，静态重力拟合另需六项模型力矩 `gravity`。同一数据集须全部提供或全部省略该字段。所有数值必须有限，样本文件上限 16 MiB。原生样本保存使用 `save_identification_samples`，只允许主窗口或辨识页写绝对路径的 `.json` 文件。普通诊断快照保持原限制。

三档样本与对应报告附加顶层 `"friction_sweep":{"joint":"joint2","profile":"triple_negative_offset","start_urad":-68475}`。轴号为 joint1 至 joint6，方案名及整数起点同上。三档样本不得混用重力模型。该字段只用于本地分析和记录，不构成动作请求或运动授权。未带此字段的样本继续按原算法复算。

三档按源时间相对首帧的秒数分段。令 Δ 为记录时长减计划时长，每个测量阶段仅取计划起点加 max(Δ, 0) + 0.04 秒至计划终点加 min(Δ, 0) − 0.04 秒的交集。缺时超过 0.2 秒或任一交集为空时拒绝分档。进出段和不同阶段之间不配对。逐档按实际匀速段配对，不足 3 对时只在该档复核时间窗。筛除异常值前后都要求至少两档各 3 对且实测速率中位数相差至少 0.05 rad/s，同时保留原有整体速度跨度检查。

参数报告使用 `schema:"rebotarm.identification.v1"`、`kind:"gravity"|"friction"`、`source:"live"|"import"|"example"`。六行 `joints` 按臂关节顺序携带 `name/count/rejected/span`。未拟合轴给出 `error`。摩擦的 `count` 统计保留的正反向配对，`rejected` 为未用作配对力矩的帧数。时间窗验速的辅助帧不会增加配对数，分阶段计数和黏性复核提示只在桌面展示。有效行包含 `rmse_nm` 及重力的 `scale/bias_nm` 或摩擦的 `coulomb_nm/viscous_nm_s_rad`。自动重力报告的 `count` 为反馈中的姿态总数，无法从 Action 获取的统计量填 `null`。

除自动重力任务明确勾选热加载外，应用参数需要在 Jetson 调用控制栈 CLI。以下命令只预览所选轴。

```bash
ros2 run microros_stm32h723_bridge apply_identification.py --report gravity-action.json --joints joint2 joint3
```

只有 `live` 报告允许显式应用。完成现场安全核验后，CLI 需同时传入 `--apply --confirm ARMED`，按所选轴提交原子参数更新并检查读回。没有新增 WebSocket 参数写入操作，导入、查看及导出报告都不会触发更新。

## 发送队列与只读统计

`hello.delivery_stats_supported=true` 时可发 `{"op":"delivery_stats","request_id":"uuid"}`。返回同名 op、request_id 及当前连接的以下非负整数。该请求不查询 ROS，不保活控制租约。

| 字段 | 含义 |
|---|---|
| queue_messages、queue_bytes | 主连接的排队条数和载荷字节，不含正在发送的消息 |
| peak_messages、peak_bytes | 两类队列合计的历史峰值 |
| sent、coalesced、dropped | 该写线程完成发送、覆盖旧值和跳过的条数。独立资源、独立图像和直接同步写入不计入 |
| max_queue_us、max_write_us | 到出队为止的最长等待和成功写出的最长耗时，单位微秒 |
| preview_dropped | 当前预览连接因写锁忙或内核积压跳过的二进制帧数。更换预览连接后重新计数 |

每个连接的保序队列最多 128 条、16 MiB，包含应答、任务事件、HardwareStatus 与模型描述。超限关闭本连接。普通遥测与 Image 使用另一队列，最多 64 个 Topic、32 MiB，同一 Topic 只保留最新待发消息，容量不足或已过期则跳过。保序队列连续取出八条后，若有遥测，给它一次机会。普通保序文本写期限 5 秒，电机状态和普通实时数据预算 250 ms，队列等待计入预算。电机状态发送前仍按原规则保守修正 age_ms。队列计数不代表执行成功。

## 独立资源连接

原生端握手发送 `split_resources:true`。支持时 Bridge 返回仅属于该主连接的 UUID `resource_key`，原生层移除密钥并将 `split_resources:true` 传给 WebView。第一次需要读取资源时经同一隧道连接 `/resources/<resource_key>`，等待 `resource_attached`。只允许带 request_id 的 resource 操作，不能通过该连接订阅或控制。主连接协商后拒绝内联 resource。未知、重复、已撤销或错用预览密钥时关闭该连接。

原生队列最多等待 64 个请求，串行读写，握手最长 5 秒。RCR1 使用 16 KiB 文件块和单条分片消息，专用资源写期限 25 秒，旧版内联 5 秒。任务取消或超时后放弃当前资源连接，不重发请求。主连接退出会关闭附属连接。旧 Bridge 缺少密钥和浏览器未请求该能力时沿用内联读取。

## 独立图像连接

原生客户端默认启用 `lanPreview`。在隧道内进行预览 WebSocket 升级时附带 `X-Rebotarm-LAN: ws2`。服务器可在 `preview_attached` 内返回 `lan.endpoint`、单次 `lan.token` 和仅供原生读取端使用的 32 字节随机密钥 `lan.mac_key`（64 位十六进制字符串）。原生端在 1.5 秒内向允许的 IPv4 地址建立 `ws://<endpoint>/lan/<token>`，只接受 `{"op":"lan_preview_attached"}` 确认。成功后释放隧道中的预览连接，保留控制连接。握手后每条消息均使用二进制 WebSocket，包含 41 字节前缀和原始预览消息。前缀第 0 字节为原始操作码（1 文本、2 二进制），第 1–8 字节是从 1 开始的连续无符号大端序号，第 9–40 字节是使用本次密钥计算的 HMAC-SHA256，输入为前 9 字节拼接原始消息。接收端在解析前验证序号和校验码。预览内容不加密。客户端发来数据时服务端关闭该通道，不能提交控制请求。握手缺少该字段则沿用隧道，已协商的直连失败时通过原控制会话重新绑定预览。机密的 QUIC 协商字段仅在隧道中的初始确认传送。WebView 仅接收 `preview_link.transport`（`lan`、`websocket` 或 `quic`）及状态，不接收令牌。

原生客户端在主连接发送 `{"op":"hello","split_preview":true}`。支持的 Bridge 返回仅在该控制会话有效的随机 UUID `preview_key`，桌面原生层保留密钥，给 WebView 的 hello 仅标记 `split_preview:true`。缺少密钥时沿用原有单连接协议。客户端通过同一 SSH 转发端口打开 `/preview/<preview_key>`，收到 `{"op":"preview_attached"}` 后接收 RCI1、RCD1、RCT1 和 RGBD 文本错误。同一密钥只允许一个活动读取端，未知、过期或重复绑定会被关闭。读取端发送业务消息也会关闭该连接。

订阅、取消、视觉目标和任务操作通过主连接。资源按协商结果分流。图像连接关闭后，主连接仍持有订阅。原生客户端从 250 ms 起指数退避，最长间隔 5 秒，主连接结束时终止重试。原生 `preview_link` 事件以 `ready` 和 `message` 通知主窗口。独立预览连接遇到图像写入锁忙或内核待发送量超过 128 KiB 时，两项共用最多 4 ms 的重试预算。等待时释放写锁。达到预算或剩余可写时间不足 50 ms 时跳过整帧。开始分片后超时会关闭图像连接。主连接和图像连接之间没有跨连接到达顺序保证，RGBD 按订阅令牌隔离迟到帧。

## RGBD 点云预览（RCD1）

Desk Robot View 通过独立的 `subscribe_rgbd` / `unsubscribe_rgbd` 请求彩色点云预览流。该路径**不**写入 Image 兴趣集合：取消 RGBD 不会取消 Inspector 对同一 Image Topic 的订阅，反之亦然。

### 订阅

请求：

```json
{
  "op": "subscribe_rgbd",
  "request_id": "uuid",
  "rgb_topic": "/cameras/left_arm/wrist/color/image_raw",
  "depth_topic": "/cameras/left_arm/wrist/aligned_depth_to_color/image_raw",
  "camera_info_topic": "/cameras/left_arm/wrist/color/camera_info",
  "target_frame": "base_link",
  "max_width": 320,
  "max_height": 240,
  "max_fps": 30
}
```

订阅可带可选 `subscription_id`（非空字符串，最长 128 字符），新 Bridge 在 ACK、每个二进制成功帧及文本失败帧回显。`hello.rgbd_subscription_id_supported:true` 表示支持该隔离能力。桌面每次订阅生成新令牌；已发现能力时拒绝缺少令牌或令牌不匹配的帧，隐藏视图、重连及改配置会取消旧帧处理。旧 Bridge 无该能力时仍按兴趣与 Topic/目标坐标系过滤；相同配置的旧网络帧无法获得强代次保证，升级后重连可启用。

成功：`{"op":"subscribed_rgbd","request_id":"uuid", ...topics...}`。同一连接重复订阅会替换该连接上的 RGBD 会话。使用相同 RGB/Depth/CameraInfo Topic 组合的连接共享底层 ROS 订阅，每个连接仍独立配对、查询 TF、降采样和发送；尺寸、帧率、目标坐标系、令牌和取消语义不共享。

取消：`{"op":"unsubscribe_rgbd","request_id":"uuid"}` → `{"op":"unsubscribed_rgbd","request_id":"uuid"}`。

AI 多画面的辅助图使用普通 `subscribe` / `unsubscribe`，类型为 `sensor_msgs/msg/Image`，话题为 `/cameras/external/d435i/color/preview`。按现有 RCI1 二进制格式传输，保留 `d435i_color_optical_frame` 和原图采集时间戳。前端使用独立消费者 `ai-aux-d435i`，不占用 RCD1 腕部订阅。该预览没有配套的缩放内参，标定和采集请使用原图。

默认腕部前缀为 `/cameras/left_arm/wrist/`。外置 D435i 独立使用 `/cameras/external/d435i/`，同样提供 `color/image_raw`、`aligned_depth_to_color/image_raw` 及各自的 `camera_info`，对应帧为 `d435i_color_optical_frame`。Status 启动相机不会改写 Bridge 的预览订阅或连接配置。已有完整旧默认 Topic 组合在加载时迁移；用户自定义组合保持原值。Bridge 不替任意 CameraInfo / 未对齐 Depth 做空间配准。
RGB、对齐 Depth 和 CameraInfo 分别按发现的发布端选取兼容的可靠性，未发现发布者时用 BEST_EFFORT。三路预览均使用 `VOLATILE + KeepLast(3)`，避免积压历史帧。RealSense 图像可提供 `TRANSIENT_LOCAL`，而 CameraInfo 可仅提供 `VOLATILE`，因此不能复用图像的 durability。

### 仅观察的彩色帧

AI 模式在 `subscribe_rgbd` 上设置可选的 `rgb_fallback: true`，同时必须带非空 `subscription_id`。旧 Bridge 可以忽略此选项。普通模式不请求此类帧。完整帧缺失至少 100 ms 且跨过一个请求帧周期后，允许切换到仅 RGB。若已配对且正在等待 TF，首次切换的等待门槛为 200 ms，从上次完整帧或订阅开始计时。连续缺失时，新配对不会反复重置等待时间，已进入仅 RGB 后仍按请求帧率限速。Bridge 从同一订阅取最新鲜的彩色图像，按预览尺寸和帧率上限经 WebSocket 发送。该消息使用 RCD1，声明 `tf_ok: false` 和 `rgb_only: true`，包含 `tf_error`、订阅令牌、三个来源话题、目标与光学帧、`frame_age_ms`、`rgb` 和 `data_length`。载荷只有一张彩色图，偏移为零。没有深度、内参、位姿或检测框。协商了 QUIC 时仍走可靠预览连接并带共享的 `preview_sequence`。

桌面检查来源、尺寸、时间戳、有效期和订阅令牌。单独的彩色帧只可观察，不可取样或点动，也不会成为抓取快照。它与完整组分别受 500 ms 有效期约束，不能延长旧的几何数据。没有有效彩色数据时仍显示缺帧原因。完整组恢复后自动恢复相应的几何显示，其他运动条件依然需要满足。

### 二进制帧 `RCD1`

| 偏移 | 内容 |
| --- | --- |
| 0–3 | ASCII `RCD1` |
| 4–7 | 元数据 UTF-8 字节长度（大端 uint32） |
| 8… | JSON 元数据 |
| 随后 | RGB 像素紧接 Depth 像素（`data_offset` / `data_length` 指向负载） |

元数据 `op` 为 `rgbd_frame`，包含 `rgb` / `depth` 图像头（含 `header.stamp`、`encoding`、`step`、`data_offset`）、缩放后的 `camera_info.k`、`source_frame` / `target_frame`、`stamp_diff_ns`、以及图像采集时刻的 `pose`（`target_frame ← source_frame`）。`tf_ok:false` 时可为文本 JSON（无像素），Desk 立即隐藏旧点云并保留错误原因。完整 RGB/Depth/内参/采集时刻 Pose 按动画帧整体取最新组；错误会取消尚未绘制的旧成功组，后续有效完整组可恢复显示。最近有效完整帧到达后使用单调时间隐藏过期点云，最长有效期为 500 ms。成功帧可含 `frame_age_ms`（Jetson 打包时 RGB/Depth 中较老源图像的帧龄）；桌面按 `500 - frame_age_ms` 缩短接收后的显示期限，负值/非有限值及 ≥500 ms 拒绝显示。旧 Bridge 缺少帧龄时保留接收后 500 ms 上限，不能由重新绘制或坏帧延长有效期。这是源处理帧龄与本地接收 TTL 的组合，不包含无法测量的 SSH 网络传输时间，不能宣称端到端硬 500 ms。

Jetson 为 RGB 和深度各保留采集时间最新的三帧，选取互为时间最近邻且偏差在 50 ms 内的最新配对，每组只消费一次。新图像到达会唤醒会话工作线程，普通预览按单调时钟限频，缺省上限为 30 fps。工作线程在采集时刻查询 TF，最多重试 150 ms，然后降采样、缩放内参并发送。源帧达到 500 ms 即丢弃，持续缺少有效帧超过 500 ms 才报告不可用，真实时钟异常立即报告。RGBD 写入期限取源帧剩余有效期与 250 ms 较小值，阻塞超时关闭该客户端连接。深度编码支持 `16UC1`（毫米）与 `32FC1`（米）。

Bridge 取得写锁后、发出首个分片前检查二进制预览的剩余写入时间。少于 50 ms 时跳过整帧并计入 `delivery_stats.preview_dropped`，保留连接。跳过的 RGBD 帧不会替换可供抓取核验的快照。目标进入 `uncertain` 后停止对该目标做图像处理，失效通知成功送出后，同一目标的跟踪图降至最多 1 Hz，原始时间戳与失效状态保持不变。

## MoveIt2 保存点位执行

Bridge 通过 ROS 读取运行中 `/move_group` 的 `robot_description` 和 `robot_description_semantic`。要求唯一的 `worktable_fixed` 将 `worktable` 固定到 `base_link`，关节变换为零，碰撞盒中心 `[0,0,-0.75]`、RPY 为零、尺寸 `[3,3,1.5]` 米。与工作台有关的免检对仅允许固定底座，拒绝默认关闭碰撞的配置。缺失、旧版或错误的规划模型会报告模型错误并拒绝点位请求。普通点位无新增 WebSocket 字段。上位机展示的物理 URDF 可以没有工作台。

固定组为 `arm`（joint1–joint6）、`gripper`（独立夹爪）或 `arm_with_gripper`（联合七自由度）。固定 MoveIt Action `/move_action`，执行仅允许真实 `arm_trajectory_controller` 和可选 `gripper_trajectory_controller`；客户端不能指定组名或任意 Action/Topic。

- `{"op":"position_motion_info","request_id":"..."}` 返回 `available`、门禁失败 `message`、当前 SRDF `home_positions`（未同步为空）、全局 `busy` 和本会话拥有的 `command_id`。连接期间每秒轮询该操作续约会话心跳（5 秒超时取消）。若本会话有运动，随后发送其最新状态。
- `hello.motion_observation_supported:true` 广告无续租观察及按编号查询能力。新增 `position_motion_observe {motion_log_session?, motion_log_after?}` 返回同样的 `position_motion_info`（以及本 owner 当前运动事件），但不会刷新任务租约；`visual_pick_observe` 返回 `visual_pick_state`，同样不续租。旧 info/status 仍保留原行为，供旧客户端使用。
- `position_motion_heartbeat {command_id}` 仅在同一 WebSocket owner、相同当前 command_id、任务未结束时续租；返回 `position_motion_heartbeat_ack {command_id, renewed}`，不以普通观察代替心跳。
- `position_task_status {command_id}` 是跨连接只读查询，返回 `{command_id, known, terminal, motion_phase, motion_log_session, motion_state}`；`motion_state` 为完整的 `position_motion` 事件（含动作组元数据）或 null。编号限定 1–80 位 ASCII 字母、数字及连字符，未知/重复/非标量字段拒绝。当前任务优先；最近 256 个明确终态保留在 Bridge 进程内，总状态文本至多 2 MiB、每项至多 256 KiB。进程重启、淘汰或未知编号返回 `known:false, terminal:false, motion_phase:"unknown"`，不能据此确认停机。`stop_failed` 不进入终态缓存。
- `{"op":"position_move","request_id":"...","command_id":"UUID","label":"取料位","confirmation":"ARMED","home":false,"positions":[0,-0.2,-0.3,0,0,0]}`。positions 固定按 joint1–joint6，目标为点击时快照。`home:true` 时在 Bridge 读取当前 SRDF HOME，忽略客户端 positions。
- `position_motion_info` 另返回 `joint_rotation_supported:true` 表示支持单关节目标。字段缺失时客户端必须禁用此功能，不能回退为普通点位请求。
- 单关节请求：`{"op":"position_move","request_id":"...","command_id":"UUID","label":"joint2 旋转","confirmation":"ARMED","joint_name":"joint2","joint_position":-0.3}`，角度单位 rad。`joint_name` 支持 joint1–joint6（rad）及具备夹爪能力时的 `gripper_finger_left_joint`（m），`joint_position` 必须有限且在有效模型/标定限位内。不能与 `home:true` 或任何 `positions` 字段混用；缺少配对字段时拒绝。
- 单关节受理时由 Bridge 从当前 STM32 JointState 取得其他五轴的目标值，在 MoveIt 请求 `path_constraints.joint_constraints` 中约束其围绕已限制在模型范围内的保持目标 ±0.001 rad。选中轴使用现有关节目标约束。保持原碰撞规划、速度/加速度缩放、会话和取消保护。此约束不构成物理跟踪误差为零的保证。
- 联合关节请求：`{"op":"position_move","request_id":"...","command_id":"UUID","confirmation":"ARMED","joint_targets":{"joint1":0.1,"joint2":-0.3},"motion_duration_s":5}`。`joint_targets` 必须为包含 1–7 个唯一受控关节键的对象，六轴值为有限 rad，可选 `gripper_finger_left_joint` 值为有限 m，不能与 `positions`、`home:true` 或旧单关节字段混用。未编辑轴由 Bridge 实测反馈补齐，并添加 ±0.001 rad 路径保持约束；全部六轴指定时不加保持约束。旧 `joint_name` / `joint_position` 仍兼容。
- `motion_duration_s` 可选，须为有限正数，精度至少 1 ns、最大 2147483647 秒（ROS 时间表示边界）；无 0.1–120 秒业务门禁。指定时 plan-only 规划的速度/加速度缩放为 1.0，原始时长通过 `position_motion.recommended_duration_s` 返回界面，仅供参考。时间可统一伸长或压缩，速度/加速度按倍率缩放；校验整段样条速度/加速度不超过当前每轴 MoveIt 上限（配置必须启用且不超过 2 rad/s、2 rad/s²），超限时 failed 并且不发送 ExecuteTrajectory。压缩时缺少导数数据不能验证则拒绝。省略时长的独立六轴关节请求仅在非受管驱动且起点无需边界修正时保留原 MoveGroup 直接执行。此兼容路径自提交起沿用执行期检查。含夹爪的请求始终先 plan-only，省略时长则采用规划推荐时长，再校验并通过 ExecuteTrajectory 执行。总运动 watchdog 为 max(180, 指定时长+60) 秒；心跳仍为 5 秒。
- Motion 日志新增诊断阶段 `pick_frame` / `pick_config` / `pick_geometry` / `pick_state` / `pick_segment` / `pick_step` / `pick_result` 及 `plan_joint_goal` / `plan_tcp_goal` / `plan_point`；沿用 owner 隔离与父/子 command_id，消息为诊断文本，不新增可调用的诊断操作。坐标位置为 m，姿态四元数 xyzw。单点轨迹仍拒绝执行。
- 自动执行时长：未指定 `motion_duration_s` 的 plan-only 路径允许 Bridge 在连续样条动态限幅验证失败时有界延长时长并重新校验；显式指定时长不自动调整。`recommended_duration_s` 仍为 MoveIt 原始推荐时长，最终执行时长及调整原因通过既有 Motion 日志 `plan_retime` / `plan_timing` 返回，不新增协议字段。
- `position_motion_info` 广告 `joint_targets_supported:true`、`motion_duration_supported:true`。客户端缺少任一能力时不能提交联合定时运动，不能静默丢弃时长或降级为旧点位请求。`motion_duration_message` 非空表示定时执行入口未就绪（例如 `/execute_trajectory` 缺失），客户端显示该原因。规划/执行两个阶段共享 command_id、互斥、心跳与取消状态；断线或取消后不启动下一阶段。
- 执行前要求 active JTC 认领六关节 `position+velocity`、实测速度 ≤0.05 rad/s。Bridge 校验各路反馈的新鲜度、完整性和有限值，要求硬件 TRACK、无故障及六轴使能。不满足时 `available:false` / `accepted:false` 的 `message` 说明原因。点位与单关节请求均已移除启动连续性检查，不再以 JTC desired/reference 的位置偏差、参考速度、字段存在性或连续稳定 200 ms 作为门禁。MoveIt 自身的起点容差、限位与碰撞检查保持有效。
- 取起点和发前复核时，joint1 到 joint6 的 STM32 实测位置必须在 [lower − 0.01, upper + 0.01] rad 内。超出时返回关节名、实测值、模型上下限和余量。非有限值仍拒绝。该规则不改变夹爪的米制检查。
- 对余量内的越界测量，Bridge 将规划起点、未编辑臂轴的目标和保持约束限制到最近边界，走 `plan_only` 和 `/execute_trajectory` 分步校验。等待仅规划结果时，任务、健康日志及状态查询均不逐帧用限位判断 STM32 实测臂轴位置。保留各路反馈时效、完整性、有限值、时钟及硬件保护。规划返回后，先复核最新实测位置和停稳条件，再用原始测量按 MoveIt 起点容差核对轨迹首点。若规划首点落在臂轴限位上，Bridge 也会检查首段样条的位置范围，防止插值先向外越界。外部目标、HOME、轨迹点和执行期新反馈严格遵守模型限位。提交时同一条已核验的起点反馈不会再次当作运行反馈处理。
- 成功受理返回 `position_move_ack` 与 `command_id`；门禁拒绝返回同一 ACK、`accepted:false` 与 `message`。Bridge 缓存最近 256 个已受理指令的 command_id，缓存内重复请求不重复执行；不同会话不能抢占运动。ACK 不代表规划成功或到达。
- 安装版的桌面 IPC 对 `position_move` 和 `position_group_start` 在提交给传输层前明确发生的本地准入拒绝或恢复记录准备失败，返回相应的 `*_ack`，带原 `command_id`、`accepted:false` 和「本次运动未下发」原因。此回执由桌面端生成，不改变 Bridge 消息。只有操作类型和编号都匹配的拒绝回执才能结束本次提交，其他任务的占用不受影响。传输超时、拒绝回执编号缺失或错配均保留结果待核验状态，安装版不会凭缓存空闲释放任务或自动重发。
- Bridge 分别校验 JTC `actual.positions` 与 JointState Broadcaster `/joint_states` 的关节名、数组长度和有限值。机械臂和夹爪的准入、规划和执行均不比较两路位置，采样间的位置差不会引发拒绝、取消或 HOLD。JTC 的轨迹容差由控制器配置决定。
- Broadcaster 缺失、接收龄达到 1 秒、源时间戳无效、落后 Jetson 达 1 秒或超前超过 50 ms 时拒绝，不回退到 STM32 原始输入。重复源时间戳不刷新接收有效期。Broadcaster 的夹爪位置以米为单位，直接校验行程。STM32 夹爪原始反馈按标定换算后核验行程与停稳。
- 配置的 STM32 JointState 仍用于固件时钟健康、模型限位、规划实测起点、停止/到位反馈和夹爪原始量标定。硬件 TRACK、故障、使能、控制器 active、会话及取消门禁保持。
- 状态推送 `{"op":"position_motion","command_id":"UUID","label":"取料位","motion_phase":"executing","message":"...","code":0,"elapsed_s":1.2}`。阶段为 validating/planning/executing/verifying/canceling/stopping/stop_failed/succeeded/failed/canceled。`code` 为 MoveIt 结果错误码（成功 1）。只有 Action 成功及终点误差/停稳验证通过才报告 succeeded。
- `{"op":"position_cancel","request_id":"...","command_id":"UUID"}` 只允许拥有者取消，返回 `position_cancel_ack`；停止结果以状态推送为准。断线、反馈超时/故障及超时由 Jetson watchdog 取消；停止未确认保持全局锁，保留既有现场安全停机入口。
  - 可选布尔字段 `user_cancel: true` 仅由当前 Motion 窗口手动取消时附带。缺省或 false 沿用保护性取消。原生层按任务编号、窗口及连接代次核对，失主、自动取消和撤销安全确认不附带此标志。规划尚未执行时只取消规划。
  - 受管 MIT / POS_VEL 执行期间，Bridge 从 `/move_action`、`/execute_trajectory` 及参与的 `/<controller>/follow_joint_trajectory` 的 `/_action/status`（`action_msgs/msg/GoalStatusArray`，Reliable、Transient Local、深度 1）核验执行 UUID、关节目标与时序。仅在执行目标唯一、没有并发目标、停止事件订阅者唯一且为 `/move_group` 时，向 `/trajectory_execution_event` 发送一次 `std_msgs/msg/String` 的 `stop`（Reliable、Volatile、有效期 150 ms），同时按原目标句柄取消。已成功返回的执行段只核验终态与停稳，不发停止事件。
  - 运行中的 JTC 目标需在 200 ms 看门狗检查时匹配原 UUID 且已 CANCELED。另一控制器已提前成功时核实其 SUCCEEDED。执行结果须为 PREEMPTED（−7，允许 Humble 的 ABORTED 或 CANCELED）。保持期间复核新鲜的同会话驱动与固件反馈、JTC 固定位置与零速度参考，以及连续 200 ms 的实测停稳。核验通过才返回 `motion_phase=canceled`，允许新请求从实测位置规划。不会自动续跑。
  - 执行归属不明、失联、驱动状态改变、执行失败、JTC 停止未核实，或一秒内取消与停稳证据不完整，均转为保护性保持。保护性保持不会自动解除或自动 DISABLE。直接轨迹的 `trajectory_cancel` 只取消对应的 JTC 目标，详见[直接 JTC 的任务协议](#direct-jtc)。


MoveIt 编译依赖缺失时 info 返回 unavailable，move/cancel 返回明确错误。协议不提供任意 ROS action 执行入口。

### 规划执行日志增量同步

`position_motion_info` 可附带 `motion_log_session: string`、`motion_log_after: uint64`。响应新增：

- `motion_log_session`：Bridge 进程日志序列标识；不匹配或未提供时从当前保留窗口开始。
- `motion_logs`：按 `seq` 递增的最多 256 条记录，每条含 `seq`、`timestamp_ms`（UTC Unix 毫秒）、`command_id`、`phase`、`level`（`info|warn|error`）、`message`。非健康记录仅对运动所属 WebSocket 会话可见；公共健康诊断不含其他会话目标。
- `motion_log_cursor`：下一次请求的 `motion_log_after`，跳过不属于本会话的记录；独立于运动心跳/受理/完成语义。
- `motion_log_truncated`：非零游标落在已淘汰记录之前，表示存在同步缺口。Bridge 保留全局最近 2048 条，每条消息最多 8192 字节；完整过程同时写入 ROS logger。

客户端未提供上述字段时仍可读取信息；旧 Bridge 不返回日志字段，点位协议保持兼容。日志查询只读，不创建运动、不执行轨迹。`position_motion` 保持原有状态事件格式，定期重发的状态快照不重复生成审计条目。

### joint7 夹爪扩展

`position_motion_info` 返回：

| 字段 | 语义 |
| --- | --- |
| `gripper_supported` | 新鲜模型、标定、规划组、限幅及控制器映射通过核验 |
| `gripper_available` / `gripper_message` | 当前能否执行夹爪目标及具体阻止原因 |
| `gripper_joint_name` | 固定 `gripper_finger_left_joint`，不是可任意配置的执行名 |
| `gripper_lower` / `gripper_upper` | 有效单指行程范围，单位 m，取已核验的硬件标定范围 |
| `gripper_feedback_fresh` / `gripper_position` / `gripper_feedback_age_ms` | 标定模型有效且原始反馈在 1 秒内、位于有效行程时提供的米制位置；过期不返回位置；客户端按年龄在剩余 1 秒有效期内本地过期，查询卡住时不能继续采集旧值 |

旧 Bridge 缺少上述能力时，客户端不得发送夹爪目标或把失败请求降级为六轴运动。未就绪时仍允许六轴管理和原有运动。反馈快照不要求硬件已 TRACK，因此可在无运动时采集位置；执行还需全部安全门通过。

保存点位使用六轴 `positions` 加可选 `gripper_position`（有限 m）；完整 TCP Pose 也可带该夹爪目标。该字段不能与 HOME、`joint_targets` 或单关节字段混用；省略表示不改变夹爪，绝不补 0。HOME 始终只使用 SRDF arm/home。关节调整/TCP 确认使用 `joint_targets`，例如：

```json
{"op":"position_move","request_id":"uuid","command_id":"uuid","confirmation":"ARMED","joint_targets":{"joint2":-0.3,"gripper_finger_left_joint":0.025},"motion_duration_s":5}
```

仅夹爪目标选择 `gripper` 组，六轴加夹爪选择 `arm_with_gripper`，其余选择 `arm`。夹爪不参与 TCP 位置 IK。Bridge 不接受 `joint7` 别名或 mimic 手指为独立目标。

夹爪目标额外要求新鲜 TRACK/无故障/bit0x40、专用 JTC active 且认领 position+velocity、控制器米制实测与标定原始反馈差 ≤1 mm，以及启动时速度 ≤1 mm/s。MoveIt 参数须提供与硬件相同的 scale/offset 和有效范围（首版最大 0–0.05 m），启用 ≤0.02 m/s、≤0.04 m/s² 限幅。目标容差 0.5 mm；执行前起点差 ≤1 mm。Action 成功后夹爪速度 ≤1 mm/s，连同机械臂停稳持续 200 ms 才报告执行完成，最终位置误差改为诊断；取消也等待新鲜停止反馈。执行完成不表示夹持成功。

## TCP XYZ/RPY 完整位姿扩展

`position_motion_info.tcp_pose_supported:true` 表示支持完整 TCP Pose 规划。能力缺失时客户端禁用 Pose 确认，不降级为位置 IK 或关节目标；其余关节/点位 API 保持兼容。

```json
{
  "op":"position_move", "request_id":"uuid", "command_id":"uuid",
  "confirmation":"ARMED", "label":"TCP 位姿",
  "tcp_pose":{
    "frame_id":"base_link", "tcp_link":"gripper_link",
    "position":[0.2,0.0,0.3], "orientation":[0.0,0.0,0.0,1.0]
  },
  "motion_duration_s":5, "gripper_position":0.025
}
```

- `position` 为精确三个有限米值；`orientation` 为四个有限 xyzw 值，四元数范数与 1 差不超过 1e-3，再在服务端归一化。零四元数、重复/未知字段、错误数组长度拒绝。
- `frame_id` 必须是当前 URDF 根 link；`tcp_link` 必须在完整 joint1–joint6 链之后、仅通过 fixed joint 连接，或为 joint6 子 link。可动手指、mimic link 目标、未知/循环/断开的模型均拒绝；不提供任意 TF/命令入口。
- `tcp_pose` 不能与任何 `home`（包括 false）、`positions`、`joint_targets`、`joint_name`、`joint_position` 字段混用。可附带现有 `gripper_position`（m）与 `motion_duration_s`；省略夹爪保持当前，省略时长先采用 MoveIt 推荐时长，样条动态超限时按自动执行时长规则延长并复验。
- Bridge 将 TCP fixed 偏移转换为机械臂求解器 tip 的位置与姿态约束，普通目标位置球半径按距离的 25% 取 0.1–3 mm（原地旋转为 3 mm），旋转向量分量容差 0.005 rad。平移点动的位置球半径为增量门槛的一半，旋转点动使用 0.5 mm 位置球和角度门槛四分之一的分量容差。夹爪存在时附带独立 JointConstraint；其模型、标定、接口与硬件门禁不变。
- Pose 始终 plan-only；执行前核对关节集合、限位、全段时序/速度/加速度、实测起点及 FK 终点（TCP 位置 ≤5 mm、姿态最短角 ≤0.02 rad）。姿态被规划器忽略时，即使 Action success 也拒绝 ExecuteTrajectory。
- Robot View 独立手动 TCP 和机械臂点动在 `position_move` 顶层标记 `tcp_context: "robot_view"`。仅允许在独立 `tcp_pose` 且不带 `gripper_position` 时使用。重复、未知或不兼容的标记会被拒绝。这个字段不指定驱动模式。视觉抓取、标定与其它自动流程不发送该字段。
- Action 结果、取消和心跳沿用点位协议。所有受控轴均须有新鲜有效反馈并连续停稳 200 ms。仅当上述手动请求在受理和停稳复核时属于同一已核验的受管 MIT 会话，且 ExecuteTrajectory 已受理并成功，实测位姿和点动增量超差才只作诊断。此时 `succeeded` 表示执行完成且已停稳，不能据此认定精确到位。POS_VEL、旧客户端、旧驱动及带夹爪的 TCP 目标仍要求实测位姿达标。Bridge 不额外检查计划关节最终位置误差是否达标。MoveIt 的关节空间路径不保证笛卡尔直线或逐点跟随鼠标。
- TCP 的 ExecuteTrajectory 已受理并确认停稳后，终态 `position_motion` 事件可在 `arrival_errors` 同级携带 `tcp_arrival`。该对象包含四个有限非负数，分别为目标与同一帧实测 FK 的位置距离 `position_error_m`（m）、姿态最短角 `orientation_error_rad`（rad），以及核验所用的 `position_tolerance_m`（0.005）和 `orientation_tolerance_rad`（0.02）。等于门槛视为达标。仅上述 MIT 手动成功终态附带 `tcp_arrival.diagnostic_only: true`，同时适用于本次 `jog_arrival`。缺失该字段时客户端不能按当前界面模式推断。位置与姿态均达标也不能替代 Action 结果。
- TCP 的 `arrival_errors` 以实际受理的规划终点为目标，`position_tolerance` 仅为诊断参考值，不代表 JTC 当前配置。规划拒绝、未执行、无有效反馈或会话已变更时不提供 TCP 位姿快照。查询终态返回当时的快照。客户端兼容不带 `tcp_arrival` 的旧消息，不将缺失值视为零或用当前关节状态补算。

### 快速点动增量与停稳快照

`position_motion_info.jog_supported=true` 时允许在 `position_move` 中附加 `jog`。保留原有命令 ID、`confirmation: "ARMED"`、正数 `motion_duration_s` 和目标。缺少能力时禁用点动。未带 `jog` 的旧请求保持 5 秒规划上限。

AI 模式只把有效的 `position_motion_info` 中 `available=false` 且 `message` 恰为「机械臂尚未停稳」视为短暂的速度等待。此时仍禁止提交。其他错误、查询失败及本地控制阻塞不会被这一分类覆盖。恢复点动同时要求 Bridge 就绪和本地六轴 JointState 连续稳定。该分类仅影响界面，不改变协议字段、执行前复核及终态判定。

```json
{"axis":"yaw","frame":"tool","delta":0.08726646259971647,"planning_time_s":5}
```

- 以上为 `jog` 对象，四项必填，不接受未知或重复字段。规划预算为有限正秒数，最大 120。执行时长单独指定。轴 `x/y/z` 的增量为 m，`roll/pitch/yaw` 为 rad（绝对值小于 π），均搭配单独的 `tcp_pose`。轴方向为 `base` 或起点的 `tool`，位置和四元数目标仍以基座表示。夹爪轴 `gripper` 固定 `frame=base`，按单指行程 m 增减，仅搭配夹爪单轴 `joint_targets`。增量须有限且非零。
- Bridge 从新鲜实测起点独立推算相对目标并核对客户端绝对目标，执行前再次检查起点与规划终点。单点无运动计划不用于点动。原有硬件、规划、限幅和停稳条件继续生效。
- 执行已受理且停稳、时钟和驱动身份有效时，终态 `position_motion.jog_arrival` 返回 `axis,frame,delta,actual,error,tolerance`。单位同 delta。actual 为实测前后位移投影、四元数相对转动绕目标轴的有符号角，或单指行程差。error 为三维位移向量误差的模、目标与实测姿态最短角，或行程增量绝对误差。tolerance 为增量绝对值的 25%，平移最多 0.005 m，旋转最多 0.02 rad，夹爪最多 0.0005 m。仅当同一终态含 `tcp_arrival.diagnostic_only: true` 时，实测增量超限仍可完成。夹爪点动保持严格。停止失败、未执行、无有效终态快照时不得推算通过。客户端只使用当前命令匹配的快照，`elapsed_s` 是从请求受理开始的总耗时。

## 紧凑反馈的协议边界

实验构建通过 `microros_stm32h723_bridge/msg/CompactJointState` 发送固定七轴数据。Jetson 在 ROS 层还原 `sensor_msgs/msg/JointState`，沿用 `/stm32/joint_states`、`base_link`、joint1 至 joint6 和 `gripper_finger_left_joint` 的顺序。Bridge 不直接解码紧凑包。WebSocket 没有新增控制操作、能力标志或 ACK。转换器保留源时间，零时间戳仍表示未同步。

转换器检查版本 1、全轴有效掩码、每轴板端年龄不超过 100 ms、有限数值、反馈序号、时钟代次，以及 500 ms 内收到的协议 4 MotorControlStatus 的 boot_id 和 control_epoch。该年龄不含 USB 或 DDS 传输。桌面的时钟健康、接收时效和运动门禁仍分别检查。状态匹配只证明来源对应，不能推断电机已经执行。

`/stm32/status`、`/stm32/motor_control_status` 与诊断继续由固件直接发布。紧凑反馈的 sequence 是反馈包序号，last_command_sequence 表示接纳进度。两者均不能代替 `disabled_verified`、当前身份和本次停机序号的核验。

## 时钟同步健康

桌面连接后每秒请求 `{"op":"clock_sync_info","request_id":"uuid"}`，同一时间最多一个请求。响应使用 Jetson 的 ROS 时间和单调接收帧龄，Mac 不计算两台主机的时钟偏差：

```json
{"op":"clock_sync_info","request_id":"uuid","supported":true,"state":"unsynchronized","message":"关节反馈时间超前，等待重新同步","source_topic":"/stm32/joint_states","source_offset_ms":15400,"feedback_age_ms":4,"generation":1}
```

- `state`：`waiting` 等待反馈，`synchronized` 时间已对齐，`unsynchronized` 时间异常，`stale` 反馈过期。`source_offset_ms` 是源 stamp 减去 Jetson 接收时 ROS 时间，正值表示超前；`feedback_age_ms` 使用单调接收时间。`generation` 标识时间基准代次，源时间大幅回拨或主机时钟跳变后更新。
- 可选 `firmware` 包含 `supported`，以及可选 `synchronized`、`sync_age_ms`、`failure_count`、`last_sync_duration_ms`。旧固件缺少这些诊断时不得声称已验证固件同步状态。
- Bridge 校验源时间不超前 50 ms、落后不足 1 秒；首次有效、长时间断流及大回拨后需连续 200 ms 有效反馈。v2 固件诊断读取 `/stm32/microros_diagnostics` 的 24 项 schema：索引 16 为同步状态、17 为距成功同步毫秒数、19 为失败数、20 为最近耗时、22 为固件时间代次；同步有效期 15 秒、诊断接收有效期 3 秒。未知或无效新 schema 不降级为同步成功。
- 桌面请求期限 2 秒，成功状态超过 2.5 秒未刷新转为过期；断线和连接配置变化立即清除上一会话。未知操作或 `supported:false` 显示不支持并停止本会话重试。无效/非有限偏差、帧龄及不完整的成功状态不视为同步成功。

## Motion 动作组（逐点到位）

`position_motion_info` 的 `motion_group_supported:true` 表示支持 Bridge 执行动作组；字段缺失或 false 时桌面端禁用组执行，不能降级为浏览器定时发送单点。

开始请求：

```json
{"op":"position_group_start","request_id":"...","command_id":"UUID","label":"动作组 · 取放","confirmation":"ARMED","group_id":"group-1","preparation_duration_s":2,"steps":[{"id":"a","label":"A","positions":[0,-0.2,-0.3,0,0,0],"motion_duration_s":0,"hold_duration_s":0},{"id":"b","label":"B","positions":[0,-0.1,-0.2,0,0,0],"motion_duration_s":5,"hold_duration_s":2}]}
```

每帧是已保存位置的六轴快照，可选 `gripper_position` 为米制夹爪目标。整组只要包含夹爪目标，各段都使用七轴校验；缺失该字段的段在前段执行成功并停稳后捕获新鲜实测开度，并在该段运动、停留及暂停期间保持它，不重新修正上一段的名义目标。第一帧 `motion_duration_s` 固定 0，Bridge 以独立 `preparation_duration_s` 从实测姿态准备到第一帧；首段执行成功并停稳后才开始组计时。后续帧的正 `motion_duration_s` 指前帧停留结束到该帧的运动轨迹时长，`hold_duration_s` 为该帧执行完成且停稳后的非负停留时长。名义时间轴包含运动与停留，准备、逐段规划及停稳确认单独计时，因此整组实际耗时可能超过名义时长。

- 完整原始 JSON（包含空白）限 256 KiB。`steps` 限 1–100 项，所有 ID 唯一、非空且最长 128 UTF-8 字节；标签最长 512 字节。准备、所有运动与停留合计不超过 604800 秒，所有数值须有限。入组校验所有后续帧的模型/关节及可选夹爪目标，当前段下发前继续复核实时门禁。
- 返回 `position_group_start_ack`，`accepted` 明确表示受理与否；失败包含 `message`。ACK 不代表准备完成、规划成功或实际到位。组内始终沿用同一 `command_id`，去重、会话归属、心跳和断线取消沿用现有运动入口。
- 复用 `position_motion` 推送，增加 `group_id`、从 0 开始的 `group_index`、`group_count`、`group_phase`（`preparing` / `moving` / `holding` / `paused`）及 `group_elapsed_s`。后者是准备完成后的实际累计时间，包含规划与停稳，暂停期间冻结。停留使用 `motion_phase:"waiting"`，实际暂停使用 `motion_phase:"paused"`；这两种状态继续持有全局运动锁。
- `position_group_pause` / `position_group_resume` 请求携带同一 `command_id`，仅允许拥有者操作；对应 `_ack` 的 `accepted` 表示请求是否受理。运动中暂停只预约在本段确认停稳后生效（ACK 可带 `pending:true`），以 `paused` 事件作为实际暂停证明。暂停冻结剩余停留时间，继续前重新校验门禁。
- `position_cancel` 取消整个动作组，包括准备、运动、停留与暂停。暂停或停留期间同样保留反馈/控制器/时钟/模型/租约检查；任一段失败或取消后均不得开始下一段。取消 ACK 仍不等于已停稳，`stop_failed` 保持锁定。
- 每段复用 MoveIt 规划、指定时长的完整轨迹校验与实际停稳确认；不会自动拉长不可行的指定时长，也不保证沿姿态间的笛卡尔直线运动。未编译 MoveIt 支持时返回对应拒绝 ACK 并广告不支持。

### 执行完成诊断

`position_motion_info` 及 `position_motion` 的 `position_error_check_enforced:false` 表示最终关节位置差值仅作诊断。Action 成功、反馈新鲜且机械臂/夹爪按既有速度阈值连续停稳 200 ms 才报告完成；TCP 位姿误差由独立的 `tcp_arrival` 表达。

组事件附带 `group_step_label`，来自本次执行快照。`position_motion.arrival_errors` 可含 1–7 个关节核验快照：`joint_name`、`target`、`actual`、`position_error`（actual−target）、`position_tolerance`（原参考值，非完成门槛）、`velocity`、`velocity_tolerance`、`unit`（rad 或 m）。数值须有限，关节唯一且与单位匹配；无新鲜有效反馈时省略。终态保存当时的核验快照，后续查询重放不重新计算，不表示当前实时反馈。

准备或一段执行完成后，若 `hold_duration_s:0` 且没有暂停预约，直接复用本段已完成的连续停稳核验推进或完成，不再进入下一 tick 的保持检查。真实停留/暂停以该时刻实测姿态为保持基准，位置漂移超过原容差立即取消；不重新使用名义目标位置差值作为转段门槛。速度短暂超过停稳阈值时进入 `motion_phase:"verifying"`，继续持锁并冻结剩余停留时间，重新连续停稳 200 ms 才恢复。自首次波动起 5 秒内仍未恢复则取消后续步骤，继续沿用原停止确认流程。暂停预约和所有反馈/控制器/时钟/模型/租约门禁仍生效。

相对保持基准漂移或持续未停稳失败时，`position_motion.hold_failure` 保存独立且不可变的触发快照：

```json
{"reason":"position_drift","phase":"holding","captured_at_ms":1793613261062,"feedback_age_ms":4,"stable_for_ms":0,"required_stable_ms":200,"samples":[{"joint_name":"joint3","target":-0.84,"actual":-0.81,"position_error":0.03,"position_tolerance":0.02,"velocity":0.04,"velocity_tolerance":0.03,"unit":"rad"}]}
```

`reason` 为 `position_drift` 或 `velocity_timeout`；`phase` 为失败时的 `holding` / `paused`。`captured_at_ms` 是 Jetson Unix 毫秒，`feedback_age_ms` 是该反馈的单调时钟年龄；可选的 `stable_for_ms` / `required_stable_ms` 描述恢复期限内有效的连续停稳确认时长。`samples` 沿用 `arrival_errors` 的有限值、关节及单位规则，但 `target` 是进入保持时的实测基准，`position_tolerance` 是实际漂移门槛。快照冻结后随取消和终态事件重放，与后续 `arrival_errors`（本帧名义目标与停止核验反馈）分别展示。持续停稳未满足时，触发快照中的瞬时速度也可能已低于阈值，不能据此断言某轴当时超速。缺失或无效时前端不沿用旧触发快照。


## 动作组相机 Action 与编辑轨道

`position_motion_info.motion_capture_supported:true` 广告拍照能力。缺失时桌面仍可编辑/保存，但不得发送含拍照 Action 的动作组。每个 `position_group_start.steps[]` 可附带 `captures`，在该 Pose 停稳且停留结束后按数组顺序采集：

```json
{"id":"pose-a","label":"标定姿态 01","positions":[0,0,0,0,0,0],"motion_duration_s":0,"hold_duration_s":1,"captures":[{"id":"capture-a","label":"拍照 01","type":"camera_capture","topic":"/camera/color/image_raw","timeout_s":5}]}
```

Action ID 为至多 128 字节的 ASCII 字母、数字、下划线或连字符，与全组 Pose/Action ID 不重复；类型必须为 `camera_capture`，名称至多 512 字节，Topic 为无空段的绝对 ROS Topic，超时为有限 0.1–60 秒。全组至多 100 个 Pose、100 个 Action，含准备、移动、停留及采集超时预算的总时间不超过 7 天。Bridge 在首次运动前验证全部字段；未知类型/字段、重复 ID 和无效参数明确拒绝。未提供 `captures` 的旧请求保持兼容。

采集期间 `motion_phase:"waiting"`、`group_phase:"holding"`，保留同一 command ID、租约和运动锁。只消费启动采集之后的新图像，图像及反馈源时间对 Jetson 时钟须在 -50..500 ms 内且彼此相差不超过 100 ms；格式和实际停稳/保持核验通过后异步编码。PNG 与反馈元数据先写入同一临时目录，再整体改名提交，已有采集目录拒绝覆盖。返回成功表示保存完成，不等同于手眼标定完成。

组事件可附带最近一次已提交的 `capture_result`，终态及后续状态查询可重放：

```json
{"id":"capture-a","name":"拍照 01","path":"/home/operator/.local/share/robot-console/captures/<command-id>/capture-a/image.png","image_stamp":1793613261.062,"joint_stamp":1793613261.060,"thumbnail":"<PNG base64>"}
```

缩略图最大边为 120 像素，仅用于结果预览；源图像保留在 Jetson，原有高频 Image 二进制路径不变。失败/取消不伪造成功结果，也不推进下一段。心跳、暂停、取消及所有既有门禁继续作用于采集阶段。

桌面动作组文件仍为 `motion-groups.v1.json`，兼容扩展 `tracks?:[{id,name,kind:"arm"|"camera",deviceId}]`、`steps[].trackId?`、`actions?:[{id,type:"camera_capture",name,trackId,afterStepId,topic,timeout}]`。省略轨道时使用 `{id:"arm",name:"机械臂",kind:"arm",deviceId:"current"}`。轨道及依赖在 TypeScript/Rust 两侧验证，序列化请求按依赖 Pose 转换为 `captures`；桌面另可保存 `syncPoints?:[{id,name,afterStepIds}]`；每个同步点需引用至少两个不同机械臂轨道的 Pose，ID 与 Pose/Action/同步点互不重复。时间轴位置表示参与 Pose 的名义完成时刻，不承诺真实同步。轨道与同步点均不作为多臂执行指令发送。当前多臂/非当前设备执行在客户端拒绝，Bridge 仍只有单机械臂调度能力。

### 同帧桌面物体检测

`hello.object_detection_supported` 表示当前 Bridge 支持带框预览。兼容模式需要 PCL，[Runtime Gateway](./runtime-perception) 使用独立的 ROS 感知结果。客户端在 `subscribe_rgbd` 中设置可选布尔字段 `detect_objects`（默认 false）。true 要求 `target_frame: "base_link"` 且检测可用，Runtime 还要求默认腕部相机 Topic。类型错误、配置错误或不支持时返回关联 `request_id` 的 `error`，不替换已有订阅。

兼容模式可在 Jetson 上选择 [FastSAM](./fastsam)。启用后输入须为 RGB8 或 BGR8 和对齐的深度。检测结果沿用下述状态和包围盒，成功时消息为 `FastSAM 同帧深度包围盒`。不传输掩膜、权重或路径。未配置模型时继续使用几何检测。

开启检测时，兼容模式按 `min(max_fps, 30)` 调度，Runtime Gateway 按 `min(max_fps, 10)` 调度，单位为 Hz。兼容模式每个订阅最多有一项检测在运行，检测超时按预览周期计算，最短 100 ms，最长 250 ms。结果就绪即发送。检测忙或超时可返回有效点云和 `objects.status="error"`、`items=[]`。迟到结果不用于后续帧。选中目标的跟踪图 `RCT1` 仍单独限频。

开启检测后，每个有效 `RCD1` 帧元数据增加 `objects`，与该帧的 RGB、深度、内参、采集时刻 TF 和订阅令牌一致，不另发异步检测包：

```json
{"objects":{"status":"ok","message":"可见点云包围盒","frame_seq":1,"items":[{"id":1,"center":[0.2,0.1,0.05],"size":[0.05,0.06,0.04],"point_count":120}]}}
```

`center/size` 为 `base_link` 轴对齐包围盒中心/完整边长，单位米；`point_count` 为该体素聚类点数。兼容模式使用经同帧边界筛选的实测点。几何模式下至少 50 个体素点时，计算 Z 上界排除最高 2%（向下取整），点数仍按整个簇统计。FastSAM 模式按掩膜内局部一致的实测点计算 XY 范围，Z 上界排除最高 2% 样本（向下取整），点数为这些实测点在去除 Z 尖峰前占用的体素数。`frame_seq` 在订阅内递增；ID 在当前订阅内通过多帧匹配保留：连续 3 帧确认后分配，短暂漏检保留内部记录最多 1.5 秒，漏检时不发送旧框；确认前返回 empty，消息提示候选确认中。不跨重连或时钟代次保证。`status` 为 `ok` / `empty` / `no_table` / `error`，后三种 `items` 必须为空。最多 20 个框。检测失败仍可携带有效点云，不能保留上一帧框。桌面不可信时不聚类整个场景。源帧龄在检测完成后计算，超过原有 500 ms 源期限不发送。客户端对有限坐标、尺寸范围、重复 ID、状态和数量进行校验，非法对象数据显示错误并清空框。RGBD 整体失败继续使用原有 `tf_ok:false` 清除整个帧。

## 视觉 Pick（分段闭环）

`hello.visual_pick_supported:true` 表示支持选择预览和服务端执行编排，不代表标定或运动已经就绪。客户端仅发送当前 RGBD 订阅的 ID，不提供任意 ROS Topic、TCP 位姿或抓取配置文件路径。

- 预览：`{"op":"visual_pick_preview","request_id":"uuid","subscription_id":"RGBD-token","object_id":1}`。首次绑定要求同一客户端正在订阅带检测的 `base_link` RGBD，目标当前可见，源帧龄小于 500 ms，时钟代次匹配；绑定后使用同一目标 UUID 的跟踪观测。返回 `visual_pick_preview`，包含原令牌/编号、`frame_seq`、`calibrated`、`execution_ready`、`grasp/pregrasp`（各含三个米制 position 和 xyzw orientation）、`opening_m`（单指行程）、`message`。未标定的姿态是抓取坐标系几何候选，不是可执行 TCP。
- 开始：`{"op":"visual_pick_start","request_id":"uuid","subscription_id":"RGBD-token","object_id":1,"preview_frame_seq":12,"target_id":"selected-target-UUID","command_id":"UUID","confirmation":"ARMED"}`。command_id 仅允许字母、数字、连字符，最长 60 字符，最近 256 个受理 ID 去重。要求最近 1 秒内同一客户端生成的可执行预览，当前目标/时间代次一致、中心偏移不超过 2 cm、每轴尺寸变化不超过 1 cm、抓取配置一致，且标定/场景核验均通过；后台再核验 MoveIt TCP、夹爪可用性与标定开度。返回关联 request_id 的 `visual_pick_state`，busy:true 表示任务已受理，不代表规划或抓取成功。
- 状态/心跳：`{"op":"visual_pick_status","request_id":"uuid"}`。只有任务所属客户端刷新其 3 秒心跳；建议 500 ms 查询一次。返回 `visual_pick_state`，含 `command_id`、`pick_phase`、`message`、`busy`。`pick_phase` 不复用重力辨识的数字 `phase` 字段。
- 取消：`{"op":"visual_pick_cancel","command_id":"原抓取任务编号","request_id":"uuid"}`。任务编号必须匹配当前抓取，且只有所属客户端可以取消执行中任务；Bridge 在同一临界区核对编号和登记取消，返回当前状态。缺少、无效或过期编号拒绝执行。不会把取消受理当作停稳。会话断开、DISABLE、取消和错误都禁止继续下发后续段。

阶段为 idle / validating / opening / approaching / descending / closing / lifting / holding / canceling / stop_failed / failed / canceled。异步状态也使用 `visual_pick_state`。holding 表示抬升运动完成并保持，不构成夹持成功证明。规划/执行通过既有 `PositionMotion` 的受限 TCP/夹爪接口，保留其碰撞、模型、时序、反馈、控制器及停稳确认。停止未确认时 busy 保持 true；正常终态才释放视觉运动锁。期间普通 position_move、动作组启动/继续、非 DISABLE 直接命令、轨迹发布及重力辨识被拒绝。未知、重复、非标量请求字段返回 error。

### 所选目标 RGB 跟踪（RCT1）

`hello.rgb_target_tracking_supported:true` 表示已编译 OpenCV 跟踪组件。首次 `visual_pick_preview` 为当前选中物体初始化跟踪，响应新增 `tracking` 对象；后续预览不自动重置失败的绑定。`visual_pick_start` 必须携带预览中的 `target_id`；订阅、原始 object_id、UUID、预览帧序号与时间代次同时核验。`execution_ready` 还要求身份及米制几何就绪。客户端不提供检测坐标或几何核验标记。

跟踪的 `roi` 对应候选颜色轮廓，可能只覆盖可见顶面。初选时在三维框内学习主色和有深度支持的暗面色，后续同时核对主色占比和轮廓内实际覆盖度。身份有效性仍以 `identity_valid` 为准。

仅有已绑定目标时，Bridge 独立于 RGB/Depth 配对以最多 10 Hz 推送二进制 `RCT1`：4 字节 magic、4 字节大端 JSON 长度、UTF-8 JSON、原始 RGB 字节。元数据为：

```json
{"op":"visual_target_frame","subscription_id":"RGBD-token","tracking":{"target_id":"UUID","object_id":1,"sequence":4,"generation":2,"mode":"rgb","identity_valid":true,"metric_ready":false,"plane_verified":false,"confidence":0.94,"depth_valid_fraction":0,"age_ms":15,"camera_z_m":0.19,"geometry_source":"surface_plane_unverified","message":"RGB 身份保持；顶面几何未核验，禁止继续接近","source_frame":"color_optical","target_frame":"base_link","stamp_ns":1793980000000000000,"roi":[100,70,50,50],"box":{"id":1,"center":[0.2,0,0.025],"size":[0.05,0.05,0.05],"point_count":100},"locked_yaw":0},"rgb":{"width":320,"height":240,"step":960,"encoding":"rgb8","data_length":230400},"data_length":230400}
```

模式为 `confirming` / `rgbd` / `rgb` / `waiting` / `recovering` / `uncertain`。置信度是投影/轮廓匹配分数，不是成功率。`box` 在 RGB 模式下仅更新平面约束下的 XY，Z/尺寸/point_count 来自初始化，不是当前点云测量。`geometry_source` 为 `depth_verified_surface`、`surface_plane_unverified`、`verified_surface_plane` 或失效时的 `none`。`metric_ready` 与身份独立：RGB 身份成立但平面未核验或视角不适合时仍为 false。

`sequence` 在绑定内随新 RGB 帧及进入等待状态递增，UUID 在交接中不变。接收端按订阅令牌、UUID、原物体编号、时间代次和非递减序号过滤，按 `500-age_ms` 毫秒设置显示期限；本地过期进入 waiting；只有更新的采集时间且序号至少增加 3 的有效观测，或服务端明确的恢复核验流程，才可恢复预览；单张迟到帧不得恢复。uncertain 仍永久锁定。RGB 处理使用采集时刻 TF 和匹配 RGB 内参，可在 Depth 无消息时继续；无 TF 不生成新跟踪位置。RGB 写入期限最多 100 ms。像素保持二进制，不走 Base64 JSON。

清除选择：`{"op":"visual_target_release","request_id":"uuid","subscription_id":"RGBD-token","target_id":"selected-target-UUID"}`。仅允许持有该订阅及 UUID 的客户端，执行任务期间拒绝释放；先取消并确认终态。返回 `visual_target_released`。释放清空绑定与预览，下次选择生成新 UUID。取消任务不自动重置身份；重新订阅或断线销毁当前会话。未知、重复或非标量字段拒绝。

毫米级 TCP 目标按当前 FK 到目标的位置距离收紧 MoveIt 位置区域半径：距离的 1/4，限制在 0.1–3 mm；位置不变的纯旋转保留 3 mm。`plan_tcp_goal.planning_position_radius_m` 记录本次值。规划终点仍须通过校验，执行后的实测偏差按上述 TCP 规则处理。

身份进入 `uncertain` 后保留首次失效 `message`；`age_ms` 继续增长，但后续过期不会抹去原始关联/遮挡原因。桌面显式重选（包括相同 `object_id`）先串行完成旧 UUID 的 `visual_target_release`，再发送新 `visual_pick_preview`；普通轮询不得重新绑定失效身份。预览响应的 `tracking` 与 RCT1 使用同一有效期，即使后续未收到 RCT1，也不能持续显示可执行候选。

### Pick fallback and no-motion diagnostics

`RgbTargetState` in preview/RCT1 optionally includes `diagnostic` and `handoff_reason` strings. `diagnostic` describes the last depth evaluation (capture stamps, pairing delta, valid samples/fraction and surface height error where available); `handoff_reason` retains the first RGB fallback cause and capture-time distance. They do not authorize motion. `pick_guard` logs the rejected observation or observation exception before cancellation.

Outside jog mode, a successful single-point gripper-only MoveIt plan can enter `verifying` without ExecuteTrajectory (`plan_no_motion`). The zero-time stationary point and fresh measured position must both satisfy the requested 0.5 mm goal tolerance and calibrated bounds. Completion requires that position tolerance and whole-arm stopped feedback hold for 200 ms after verification starts. Existing health, freshness, lease and cancellation checks apply; other single-point plans remain invalid. Its motion event reports `position_error_check_enforced=true` and a 0.0005 m arrival tolerance. No synthetic Action success or motor command is emitted.

`waiting` / `recovering` 必须同时令 `identity_valid=false`、`metric_ready=false`。500 ms 过期撤销运动资格，最多 2 秒短时窗口保留 UUID；服务端仅在任务空闲和新鲜健康反馈证明停稳 200 ms 后进行连续多帧核验。恢复只更新观测，不重启已取消的任务。`rgb_tracking` 是 Motion 诊断事件，记录帧龄/源时间/序号、TF 和深度最近等待耗时、CV 耗时、阶段及原因；每秒或状态变化时输出。RCT1 仍最高 10 Hz，内部跟踪最高 30 Hz。

## Hand-eye desktop IPC (no new Bridge operation)

- `handeye_capture {profile, config}` is a native Tauri SSH operation. `config.mode` is `preview`, `capture` or `frames`; topics/frames are restricted character strings. `preview` returns one fresh RGB/CameraInfo pair; `capture` additionally requires stopped measured joints and acquisition-time TF; `frames` returns observed TF frame names. Source image nanoseconds are a decimal string. The image PNG is base64 only for this low-rate requested snapshot; continuous preview retains binary Bridge messages.
- `handeye_local {request}` invokes the packaged Mac helper. `op` is `board`, `detect` or `solve`; unknown operations and malformed/non-finite matrices are rejected. `solve` receives only robot/target transforms split into training and independent validation arrays, not image data. Transforms are 16 row-major numbers mapping child coordinates into parent coordinates, translation in metres.
- `handeye_save {path, content}` writes an explicitly selected JSON/YAML report or PNG board file, with extension and size validation. Dataset schema `version:1` stores board/context/source configuration and samples with original capture metadata, board detection, and `training | validation | excluded` role. Import invalidates any previous solve.

These IPC commands do not alter Bridge motion capabilities or remove any execution/calibration gate. Export uses `T_parent_body = T_parent_sensor * inverse(T_body_sensor)` and marks `applied:false`, `plane_verified:false` independently of the numerical hand-eye validation result.

## Native shared Bridge IPC (desktop only)

- `native_bridge_attach {port?}` returns `{attachment:{epoch,window:{label,incarnation}},hello}`. The Tauri caller's actual window label is authoritative. Only `main` may supply a port, and it must equal the established SSH tunnel's selected port. Other approved page windows attach to an existing session; no frontend URL or hostname is accepted.
- Native navigation and WebKit process-termination events invalidate the previous document immediately. A replacement `native_bridge_attach` waits for serialized subscription cleanup, receives a new window incarnation, and rejects pending registration if another navigation or connection epoch change intervenes. Motion ownership remains with the old incarnation until terminal evidence; a replacement document cannot renew its lease. Offline local work is cancelled and retains its reservation until exit.
- `native_bridge_request {attachment,consumer,message,timeoutMs}` uses the shared socket with a native request ID. The adapter restores the UI request ID for listeners. Timeout is 1–60000 ms; commands with unknown execution status are not retried. `consumer` distinguishes subscription owners in a window, including `handeye-rgb`.
- `native_bridge_next {attachment}` permits one outstanding pull per window and returns one frame or an empty response after one second. Native `Response` transports raw bytes: byte 0 is 0 (JSON) or 1 (existing RCI1/RCR1/RCD1/RCT1 binary); bytes 1–8 are little-endian u64 native queue age in ms; bytes 9–16 are little-endian u64 elapsed native handler time in ms; bytes 17 onward contain the unchanged wire envelope. Requests use the same wrapper. Excluding native elapsed time from total IPC round-trip time avoids treating long-poll waiting as stale source data, while retaining a conservative bound on IPC transit delay.
- The frontend adds `desktop_received_at_ms` in its performance-clock domain after decoding. This field is desktop-only, never a ROS/Bridge input. Feedback, RGBD, RGB target tracking and calibration consumers preserve this age through rendering and freshness checks.
- `native_bridge_detach {attachment}` releases that window's interests. Other windows' subscriptions and the connection remain active. `stop_session` invalidates the native epoch before stopping the SSH tunnel.

These APIs provide session transport. Native page ownership and migration use the task and workspace protocols below; transport availability alone does not authorize a control operation.

### 原生任务状态（多窗口开发分支）

`native_task_snapshot` 由已授权的主/功能 WebView 调用，返回 `null` 或 `{id, epoch, window, command_id, kind, phase, message}`；`kind` 为 `position | pick | motor | gravity | controller | arm_mode | trajectory | joint4`，`phase` 为 `submitting | running | stopping | uncertain`。`native-tasks-changed` 通知只触发合并读取该快照，不新建远端轮询。该状态属于桌面 IPC，不改写 Bridge 运动请求或机器人安全确认。

原生层在 Position/动作组/Pick 请求下发前登记实际调用 WebView、incarnation 和连接代次。尚未受理也占用任务；其他窗口不能并发提交执行指令。任务所属页面迁移与提交采用同一原子互斥；取消和 DISABLE 保持可用。发送前已明确失败的请求可释放占用；下发后的超时只请求取消，不重发运动。取消 ACK 不等于停止；仅同一任务的成功、失败或取消终态释放占用，`stop_failed` 保留。

Position/动作组、Pick、Gravity、Trajectory、Joint4 的原生任务同时保存连接身份：host、sshPort、username、identityFile、remotePort、rosDomainId、rosSetupScript、commandTopic、statusTopic、jointStateTopic；localPort 不参与。新任务缺少当前代次的身份时拒绝提交。重连查询及终态接收均核对原身份与当前代次；不匹配时保留 uncertain 占用。排队发送时再次核验，防止准入后的配置变化使旧执行、查询、续租或取消流入另一连接。显式 mode=3 的 DISABLE 不受此身份门禁限制；它不能凭 ACK 解锁旧任务。原有只读共享状态观察不受影响，协议字段与远端消息不变。

桌面原生层把页面的 `position_motion_info` / `visual_pick_status` 映射为共享只读缓存，各窗口均可观察，不直接发送续租请求。只有已受理且所属 WebView 仍存活的任务由 Rust 每 500 ms 续租：Position 使用 `position_motion_heartbeat`，Pick 使用原 `visual_pick_status`。页面不能直接请求 Position 心跳。窗口数据拉取/请求入口维护存活时间；超过 5 秒无入口调用，或页面会话退出/队列失效时，由 Rust 请求取消。后台查询与心跳不刷新窗口存活。取消可越过慢心跳；迟到回复按原生任务编号隔离。停止或重连后每秒查询终态：Position 必须有匹配 command_id、明确 terminal 及一致的完整 motion_state，Pick 必须有匹配编号且 busy=false 的 holding/failed/canceled。未知、单独 idle/busy=false 或 stop_failed 不解锁。恢复取得的完整终态会发给页面以释放同一动作组锁。缺少新能力的 Bridge 会阻止原生多窗口执行，并提示更新。

原生队列优先发送 Position/Pick/重力辨识取消及 DISABLE。停止请求使此前对应队列中的执行指令失效，DISABLE 使全部已排队执行域失效；写入前重新核验代次和任务许可，失效项明确返回“未下发到 Bridge”。此机制不撤回已发送指令，也不替代机械臂停止确认。直接轨迹和 SSH 控制操作的任务生命周期见下文。


Motor 非 DISABLE 请求只允许实际 `page-motor` WebView，首帧下发前登记任务，收到发布 ACK 后才允许同一所属窗口继续发送。安装版 Rust 在首帧真实 ACK 后，以 20 ms（名义 50 Hz）周期续发当前已提交目标；页面每 50 ms 确认同一目标，原生返回 `motor_stream_renewed`，只表示续期受理，不伪造发布 ACK 或 sequence。更新目标须重新准入，并使排队中的旧目标及迟到回执失效。每次实际写入仍检查当前任务、反馈及 boot/epoch/lease/来源/掩码；最多 8 帧在途，不积累无限补帧。页面 250 ms 未确认或实际写入间隔超过原门限，在下一次约 20 ms 原生检查时停止续发并请求 DISABLE（不保证硬件关闭的绝对时限）。普通状态查询、原生续发和 ACK 均不刷新页面截止时间。目标只存在当前连接内存，不跨页面退出、STOP、重连或应用重启恢复；不得自动恢复失效租约。窗口退出、连接丢失、发布结果未知时保留任务；可发送时串行请求 DISABLE，重试间隔至少 1 秒。Bridge 继续为每帧分配 sequence、清零 DISABLE 控制字段并保留原安全门。

Motor 的 DISABLE ACK 仅证明已发布。释放任务还需同一连接身份和代次的 HardwareStatus：mode=3、last_command_sequence 按 uint32 串行序列覆盖该次 DISABLE ACK（允许回绕）、新增的源时间戳，以及 1 秒内的原生接收时刻。连接建立时 Rust 为配置的 statusTopic 保留一个原生订阅，所有 WebView 退出也不会取消，避免停止确认依赖页面刷新。重复/倒退时间戳不能刷新有效期；断线后需重新确认，源时钟重置需重连。主机、SSH 用户/端口、Bridge 远端端口、ROS domain、命令/反馈 Topic 共同识别连接；换机器人不能用新机器人反馈解锁旧任务，也不向另一机器人自动 DISABLE。原本地隧道端口改变不影响身份。这里确认的是固件输出关闭，不是机械静止。

### 直接 JTC 的任务协议 {#direct-jtc}

#### 提交与准入

`trajectory_command` 使用唯一 `command_id`。原生入口仅允许当前 Motion 页面提交自定义轨迹，辨识页仅允许前述 `friction_joint` 变体。两者都要求 `hello.trajectory_task_supported:true`。该能力取决于 Bridge 的编译依赖和运行模式。运行时还须确认目标 JTC 的 Action 服务可用。直接轨迹不调用 MoveIt Action，仍从 `/move_group` 读取模型、标定和限幅。

协议版本由每次连接的 `hello` 决定，适用于机械臂、夹爪和自动摩擦往返。

| 客户端与 Bridge | 行为 |
| --- | --- |
| 新桌面 + `trajectory_action_supported:true` | Rust 为每个 `trajectory_command` 补入 `result_protocol:"jtc_action_v1"`。WebView 指定此字段时，Rust 会拒绝请求。 |
| 旧客户端 + 新 Bridge | 如果字段缺失或值无效，Bridge 在发送目标前拒绝，避免执行后客户端无法辨认终态。直接使用 WebSocket 的客户端必须支持下表结果并提供该字段。 |
| 新桌面 + 仅支持旧任务协议的 Bridge | Rust 不附加该字段。旧 Bridge 仍按 Topic 和原反馈核验逻辑运行。要启用 Action 执行，请[升级并重启 Bridge](./deploy-bridge#trajectory-upgrade)，再重连。 |

- 机械臂和夹爪都要求完整关节集合、active 控制器及 position/velocity 接口、新鲜反馈、TRACK、无故障和时钟健康。JTC actual 和 desired 均可能成为插值起点，二者都须在模型限位内。独立 STM32 臂轴测量允许 0.01 rad 的运动前余量。发生边界修正时，额外按原始起点复核首段动态限幅，保持请求点和时间不变。夹爪使用任务开始时保存的标定转换为米。
- 有速度的段检查连续样条速度、加速度及位置界限。机械臂 position-only 线性路径只能核验段内速度，不能证明结点速度跳变的加速度界限。夹爪缺失速度会拒绝。
- 首段校验使用起始快照。目标轨迹的 `header.stamp=0` 让 [JTC 从实际消费时开始计时](https://github.com/ros-controls/ros2_controllers/blob/2.53.1/joint_trajectory_controller/src/trajectory.cpp)，避免传输或调度延迟压缩首段。该设置不保证延迟期间实测起点没有变化。

#### 执行结果

Bridge 在运动回调组内把每次请求绑定到独立的 Action 目标，结果必须匹配该目标的 UUID。JTC 使用控制器配置中的沿途、终点和时间容差。Bridge 不再按 `desired.time_from_start`、末点位置误差或名义时长推断成功。

运行中仍检查控制器、驱动、时钟和反馈健康。STM32 时间戳沿用时钟同步允许的最大超前量 50 ms，JTC 本机时间戳不允许超前。三路反馈在同一轮检查中无需同时更新。

Rust 在提交前登记共享运动和页面迁移占用。只有匹配 `command_id` 的 `trajectory_command_ack` 且 `accepted:true` 才确认请求已发出。发送前明确拒绝的 `accepted:false,evidence:"not_published"` 可释放尚未受理的任务。普通错误、旧式发布 ACK 和超时保留占用并请求取消。

原生终态必须是匹配原编号的 `op:"trajectory_task_state"`、`terminal:true` 以及下表对应的 `task_phase` 和 `evidence`。具体原因见 `message`。单独的 ACK、状态文字或空闲标记不能代替证据。

| `task_phase` | `evidence` | 含义 |
| --- | --- | --- |
| `succeeded` | `jtc_succeeded` | 本次 Action 返回 `SUCCEEDED` 且 `error_code=0`，未进入保护流程 |
| `failed` | `not_published` | 请求被拦截，或发送后 JTC 明确拒绝目标，未执行轨迹 |
| `failed` | `jtc_aborted` | JTC 返回 `ABORTED` 或 `SUCCEEDED` 携带非零错误码，已核验停稳 |
| `canceled` | `jtc_canceled` | JTC 已取消该目标，已核验停稳 |
| `canceled` | `hold_observed` | 受管驱动已锁存保持，独立反馈已证实停稳 |
| `canceled` | `output_disabled` | 关闭输出及停稳核验完成 |
| `succeeded` | `target_observed` | 仅用于兼容旧版 Bridge 的到位证据 |

#### 取消与保护

所属窗口存活时，Rust 每 500 ms 至多一次发送 `trajectory_heartbeat`，页面不能直接续租。窗口失联或退出会触发取消。各页面可通过 `native_task_snapshot` 查看 `kind:"trajectory"`。调用 `native_trajectory_cancel` 时，`id` 和 `commandId` 必须同时匹配。该 IPC 只登记取消意图，实际请求由原生看门狗发送。

- `trajectory_cancel` 可撤销排队中的同编号请求。目标受理后只取消该目标，不会向 JTC 发送空轨迹或批量取消。取消回执不能代替原目标的执行结果。
- JTC 取消或中止执行后，还要检查新反馈中的参考速度为零，JTC 实际速度和独立测量连续停稳 200 ms。停稳阈值为臂轴 0.02 rad/s、夹爪 0.001 m/s，只用于核验停止。满足条件时无需锁存硬件插件。
- 所属连接断开、5 秒未续租、驱动或反馈失效都会触发保护。若 3 秒内未收到目标受理答复，或超过名义轨迹时长 5 秒仍无执行结果，也会进入保护流程。请求取消后 1 秒仍无终态，或中止、取消结果返回后 2 秒仍无法核验停稳，同样触发保护。保护优先于随后到达的成功结果。时钟基准改变时保持 `uncertain`，单靠等待不能解锁。
- 受管驱动的保护性停止请求插件保持，按文末的 `hold_observed` 规则核验。用户显式 DISABLE 或旧非受管轨迹的保护性停止走输出关闭核验。Bridge 通过共享序列分配器发送三帧零输出 DISABLE，必要时每秒重申。仅在原目标不再等待结果、关闭序列已确认且新反馈证实参考静止和实测停稳后返回 `output_disabled`。缺少证据继续保留占用。

诊断时可按 `command_id` 串联 Motion 日志。`trajectory_submitted` 记录目标提交，`trajectory_stopping` 记录首次保护原因，`trajectory_hold` 表示请求插件保持。最终以 `trajectory_terminal` 的结果和证据为准。

#### 重连与恢复

排队取消、断连、DISABLE 与目标发送共用撤销屏障。Bridge 最多保留 256 个终态，活动编号和已记录编号不会重复发送。重连原机器人配置后只查询 `trajectory_task_status`，要求 `known:true,terminal:true,busy:false` 和嵌套 `result` 中一致的完整终态。不重发轨迹或向替换连接发送取消。身份包括 SSH、远端 Bridge、ROS domain/setup、命令及反馈 Topic，允许本地隧道端口变化。编号不匹配、旧连接事件、记录丢失或证据不完整时继续保留占用。

### Joint4 原生任务协议（多窗口开发分支）

桌面 Joint4 Calibration 页面以及 `call_joint4_calibration_service` / `save_joint4_calibration_report` IPC 已退役，不再启动新标定任务。以下 Bridge 协议保留用于历史任务停止、恢复核验及兼容测试；原有 ControllerManager 服务适配器不依赖 MoveIt Action。

- `joint4_start`：唯一 `command_id`、`action:begin_pose|release_pose|fit|reset` 和上述确认。请求发送前占用全局运动槽及本页迁移许可；原生 worker 不随 IPC future 退出而丢弃已发送请求。`joint4_start_ack` 必须匹配编号及 action，包含布尔 `accepted` / `success` 和至多 16 KiB 的 `message`；仅明确 `accepted:false,success:false,evidence:"not_called"` 可释放未受理的任务。普通错误或回执丢失请求取消，不重新调用服务。
- `joint4_capture`：沿用本页面已受理的 Begin 任务编号，另有唯一 `operation_id` 和手离开确认；同一时刻至多一个在途 Capture。排队事件仅允许续租，须收到 Begin 成功回执或匹配的 running 事件后才开放 Capture。回复 `joint4_capture_ack` 必须同时匹配两编号，含布尔 success 和有界 message。采样回执不结束姿态任务；异常回复请求释放，不重发采样。Bridge 串行调用服务，当前姿态最多保存 64 项采样回执；重复已完成操作编号返回原回执，不重发。重复在途 Capture 返回错误，保持原请求在途。
- 已有任务时的 Release 只登记取消意图，IPC 回复 `{success:true,pending:true,command_id,message}`，不是姿态释放证明。原生 worker 发送 `joint4_cancel`；窗口失联或超过 5 秒没有所属页面活动也触发取消。活跃已受理任务每 500 ms 至多一次 `joint4_heartbeat`，要求编号匹配的 `joint4_heartbeat_ack,renewed:true`。页面不能直接调用这四类控制/续租消息。取消及 DISABLE 使此前排队的 Begin/Capture 失效；取消有保留发送容量。
- `joint4_task_state` 须匹配 `command_id`、原 action 和 `terminal:true`。认可的 phase/evidence 配对为 `canceled/pose_released`、`canceled/output_disabled`、`failed/not_called`、`failed/service_rejected`，以及仅 Fit/Reset 可用的 `succeeded/service_verified`。`pose_released` 表示解除软保持，重力前馈仍有效；不能作为硬件关闭输出证据。Bridge 只有在在途服务均已返回、相应状态及必要硬件反馈核验后给出证据。服务提交/响应异常不会丢弃仍可能执行的调用，也不会并发重试；迟到 Begin/Capture 返回后才允许 Release。
- 重连只向同一机器人、ROS/反馈配置查询 `joint4_task_status`；要求 `known:true,terminal:true,busy:false`、匹配编号/phase 及嵌套 result 中完整有效终态。未知、缺字段或其他连接不能释放占用，查询不代替所属窗口续租。桌面进程重启通过 `leased-recovery-v1.json` 恢复原编号和来源，只查询终态，不恢复续租或动作。

Joint4 的服务仅限 `/joint4_calibration_controller/{begin_pose,capture_pose,release_pose,fit,reset}`。除 Release 外，要求标定 Controller active、新鲜注册表、健康同步时钟、TRACK、无硬件故障和六轴使能、有限且新鲜的独立关节反馈。Begin/Capture 保留原有 Joint4 速度、位移、修正力矩和稳定时长门禁；Fit/Reset 要求释放姿态。释放服务不因状态过期被挡住，但终态仍须核验。

软释放要求 Release 回复成功、之后收到的有效标定状态显示未保持、无 fault、修正力矩近零，以及独立六轴/HardwareStatus 在服务返回后持续提供新时间戳并停稳 200 ms。状态 Topic 本身无 Header，只能验证接收新鲜度和回调先后，不能证明该消息的采样时间；服务成功及独立反馈共同作为证据。显式 DISABLE 还要求所有服务收束、Release 返回后重新分配的 DISABLE 序列由固件确认；此路径不依赖已停发的标定状态，但仍核验时钟和六轴反馈。历史最多保存 256 项 / 2 MiB，Bridge 重启或记录淘汰后的未知结果不解锁。状态查询不续租，5 秒租约到期或所属 socket 断开请求释放。

### 原生页面附着（多窗口开发分支）

桌面原生 IPC 与 Jetson Bridge 操作分开。主 WebView 调用 `native_bridge_attach` 时传入当前 SSH 会话实际分配的端口及 Profile；Rust 核验端口归属、Profile 格式和 16 KiB 大小上限。功能 WebView 通过 `native_bridge_context` 读取连接代次/连接状态/Profile，再不带端口地附着当前会话，不能据此新建第二个上游连接。原生调用者身份取 WebView label，不取可变的父 Window label。取消中的附着完成清理后才能进行替代附着，旧 token 不允许覆盖新消费者。

主 WebView 可通过 `native_offline_profile {profile}` 显式交接离线编辑配置；同样校验格式与 16 KiB 上限，保留相机等前端附加字段。仅在未连接且没有进行中的连接握手时执行；实际配置变化与原生任务、未确认任务、本地操作及页面迁移共用互斥检查。同配置重开不递增版本。返回与 `native_bridge_context` 相同的快照，新增 `profile_revision`；发送 `native-session-changed` 失效通知，页面离线时也应用 Profile，但不附着 socket。连接建立和离线交接串行，已有连接拒绝另一 Profile 的附着请求，不能只改配置而继续复用旧 socket。该 IPC 不连接机器人、不发送控制命令，也不恢复授权。

窗口布局 IPC 为 `workspace_snapshot/select/detach/dock/bounds/cover/page_ready/show_main/recover`；调用方鉴权、页面白名单和有限尺寸在 Rust 校验。`workspace_show_main` 只显示已有主窗口，不迁移页面或重建连接。页面状态的 `recovery_required` 表示自动回滚未完成；此时拒绝再次拆收，用 `workspace_recover` 重试恢复，仍需页面 ready、无采样等 busy 状态且通过原生任务迁移锁。`workspace_bounds` 的 DOM 区域同时携带 CSS viewport 尺寸，以换算 macOS 标题栏 inset 和页面缩放。此 IPC 不改变 Bridge WebSocket 协议，也不授予机器人运动权限。

页面状态的 `restore_pending` 为启动布局恢复的等待或失败说明（正常为空字符串）。应用工作线程每 750 ms 检查待恢复页；等待 ready、无 busy 且取得同一 Tasks 迁移许可后才尝试原生移动。任务阻止期间不消耗原生尝试次数、不覆盖保存的独立布局；原生失败后不循环重试，由用户通过既有拆出/恢复入口处理。移动成功清除待恢复说明和保存保护。此字段与 `busy_reason` 独立，不能由页面 ready 通知覆盖任务或窗口失败状态。

### 原生共享只读状态（多窗口开发分支）

`native_observation_snapshot` 返回 `{epoch, revision, connected, entries}`。十一个固定 source 为 `agent`、`usb`、`arm`、`controllers`、`topics`、`clock`、`motion`、`pick`、`bag_record`、`bag_play`、`collection`；每项包含 `sequence/value/error/age_ms/ttl_ms`。Rust 统一调度查询，窗口收到 `native-observations-changed` 后合并读取快照，不建立各自的远端定时器。单项数据限制 2 MiB；失败项清空 value，不能把旧成功结果当新状态。断线取消在途查询并清空快照，连接代次及全局递增 revision 阻止旧结果覆盖新状态。

其中 `agent`、`usb`、`arm`、`bag_record`、`bag_play`、`collection` 和 Terminal 增量日志共用按 `epoch` 隔离的只读 SSH 连接，最多三项同时执行。每项查询独立返回，排队时间包含在各项超时内。连接中断会取消在途和等待中的读请求。该优化不增加 WebView 命令入口，不改变 Bridge 消息格式或运动授权。

`native_observation_refresh {epoch, source, afterPending}` 通过每 source 的串行锁查询；普通同时刷新可共用同一结果，`afterPending:true` 强制在此前工作完成后重新发起，用于控制器操作后的实态核验。刷新响应额外携带 `handler_elapsed_ms`，前端从 IPC 往返耗时中扣除原生等待时间，剩余传输时间计入 age；Controller 的服务器等待也只扣除一次。`native_observation_interval {seconds}` 仅主 WebView 可调用，Topics 间隔为 5–300 秒。原有 Bridge `topics` 请求在桌面原生层复用该源，显式 `refresh:true` 触发共享刷新；浏览器回退仍直接查询 Bridge。

Motion/Pick 分别每 1 秒 / 500 ms 调用无续租的 observe，生成快照后通过有界最新通知 `native_position_info_changed` / `native_visual_pick_changed` 提醒页面读取。回复保留查询及缓存帧龄，不能把读取旧缓存的时间当新反馈时间；旧空闲快照也不能解除未知任务占用。Motion 日志在 Rust 保存至多 5000 项 / 2 MiB，各窗口使用独立 session/cursor 分页读取（每页最多 256 项）；共享状态快照不复制整份日志。上游截断、缓存淘汰会向落后窗口报告 truncated；断线清空日志，旧响应不能重新填充。

### 原生 Monitor 历史（多窗口开发分支）

此通道只经过 Tauri IPC，不新增 Bridge WebSocket 操作。`native_monitor_configure(attachment, config)` 仅允许实际 `page-monitor` WebView 调用，`config={topics: {topic: message_type}, paused, bag_playing}`。最多 64 个数值消息 Topic，拒绝图像与点云类型，订阅与其他页面按 Topic 合并；原生消费者独立于页面附着。全部参数先校验，再提交期望配置；上游某项订阅拒绝时仍结算其余 ACK 并返回错误，传输结果未知则使对应会话失效。

`native_monitor_history(attachment, after)` 返回 `{epoch, reset, now_ms, cursor, tail, lost, skipped, config, rows}`，每行 `{sequence, received_ms, segment, topic, data}`。`received_ms/now_ms` 同属原生会话管理器单调时钟，前端以固定偏移映射到自身时钟，重复读取不刷新帧龄。独立游标只能属于当前附着和连接代次，未来游标拒绝。每页最多 256 帧或 512 KiB 原始消息；历史最多 8192 帧 / 8 MiB，新帧到达时淘汰距其超过 30 秒的数据。`lost` 表示游标到保留下界间的缺失帧；超出 64 KiB 的消息增加 `skipped` 并建立明确缺口，图表重建且提示。

配置或暂停变化增加 `segment`，诊断不得跨段配对；Live/bag 变化清空历史并增加 `reset`。隐藏页面只停止拉取与绘制，显式暂停才停止原生采集。连接断开清空历史，迟到响应丢弃。历史适配器不向普通 Bridge 消息监听器广播补回数据，因此不能续鲜控制反馈。

### 原生编辑配置（多窗口开发分支）

`editor_document_read(key)` 返回 `{revision, content}`，`content=null` 表示文件不存在。`editor_document_commit(key, expected, content)` 在 Rust 互斥内读取并校验当前文件、比较版本、原子保存，返回 `{accepted, snapshot}`。版本不符返回 `accepted=false` 及最新快照，不覆盖文件、不自动重试旧内容；校验、读写失败明确报错。写入成功后才递增版本，原生 `editor-document-changed` 只通知 `{key, revision}`，页面按需读取，不广播整份配置。断开机器人不清除编辑配置。

Monitor 使用 key `monitor`，仅实际 `page-monitor` / `page-dashboard` WebView 可写；主窗口和其他功能页只能读。数据为既有 version 2 布局格式，拒绝未知字段（包括 `series.points`），单文件 512 KiB，上限 32 仪表盘、128 面板/仪表盘、64 曲线/面板、2048 曲线总数。各窗口串行提交编辑操作，队列最多 32 项，重复读取按版本丢弃迟到数据。`positions` / `motion_groups` 已接入同一版本化读写入口，沿用 `positions.v1.json` / `motion-groups.v1.json` 路径，均限制 4 MiB。Positions 仅实际 main / page-motion / page-status 可写，Groups 仅 main / page-motion 可写；旧 `positions_load/save`、`motion_groups_load/save` IPC 已移除。前端按最新文件修改指定连接下的记录，保留其他记录与连接；修改及删除还比较编辑开始时的记录内容，拒绝用旧草稿覆盖已修改或删除的记录。版本冲突不自动重试，窗口保留草稿并展示失败原因。读失败禁止写入，保存成功才关闭姿态表单或开始后续执行检查。

原生 `resource` 请求以完整 URI 和编码为键共用会话缓存，上游与 IPC 均保留 RCR1 字节。缓存上限 128 MiB / 512 项、在途 URI 上限 64；同时读取同一资源只发一次上游请求。响应 URI 必须匹配，错误不缓存；越过缓存预算的单个合法响应可交付但不保留，读取队列满返回明确错误。断线清空缓存并取消待完成加载，旧代次响应不能重新填充。桌面 WebView 仅合并本页在途加载，不另存一份 128 MiB 字节缓存；浏览器回退保持原连接缓存。包路径边界和符号链接校验仍由 Bridge 执行，缓存不替代资源授权。

`workspace_open_motion(tab, profileKey)` 仅主 WebView 可调用；tab 白名单为 positions / groups，连接键非空、最多 512 字节且不含控制字符。原生快照携带递增的 `motion_navigation={revision,tab,profile_key}`，首次懒加载也能读取。Motion 对每个版本只应用一次，连接不匹配时报错，不修改编辑数据。此请求不连接机器人、不发起运动、不保留运动授权。


### 原生手眼任务（多窗口开发分支）

`handeye_capture` 和 `handeye_local` 新增必填 `operationId`（1–128 个 ASCII 字母、数字或连字符）。实际调用 WebView 必须为 `page-handeye`；主窗口或其他页面不能冒充提交。原生层先登记任务并占用页面迁移锁，才运行只读 SSH 采集或本地求解子进程。所属页面每秒调用 `native_local_task_touch({operationId})`，最多一个在途心跳；其他页面的快照查询不续租。取消使用 `native_local_task_cancel({operationId})`。取消或超过 5 秒无有效心跳后，原生看门狗停止等待并销毁工作 future，子进程设置 `kill_on_drop`；SSH 远端只读采集仍保留自身 12 秒超时。已过期、旧编号和其他页面心跳不能恢复任务。

`native_local_task_snapshot` 返回 null 或 `{id,window,kind,phase,message}`，变化事件 `native-local-tasks-changed` 只通知重读。kind 为 capture/compute，phase 为 running/stopping/succeeded/failed/cancelled；仅保留最近一项，message 最多 512 字符。图像、样本、结果及 operationId 不广播。事件回调在状态锁外执行。任务取消/失败终态保留供其他窗口及重建页面读取；成功后全局状态条隐藏。断开/更换采集来源或页面卸载时前端请求取消并拒绝迟到结果。文件选择对话框、文件导出仍沿用既有前端忙状态，本阶段不宣称这些操作已经有同等原生任务生命周期。


### 重力辨识任务租约与终态（多窗口开发分支）

hello.gravity_task_supported=true 表示支持本节协议。开始和取消必须带独立于 request_id 的 command_id（1–80 个 ASCII 字母、数字或连字符），重复已保留编号拒绝。开始时即占用，ROS 尚未受理也不能提交第二个辨识；取消在 GoalHandle 到达前保留，之后重试。gravity_id_cancel_ack.accepted 仅表示取消请求登记，不能当作停止。异步发送异常返回 gravity_id_pending，结果未知时保留占用，不伪装成明确拒绝。

gravity_id_heartbeat 带 command_id，仅原 WebSocket 所属者可续租；响应 gravity_id_heartbeat_ack.renewed。5 秒无有效续租或连接退出请求取消；普通 gravity_id_status / gravity_id_task_status 查询不续租。原生 Rust 每 500 ms 为仍存活的所属页面续租，所属页面退出/失联则按编号取消。页面不能直接调用原生心跳。无能力标志的 Bridge 拒绝原生重力辨识执行。

反馈、状态、结果都带 command_id。数值反馈 phase 不表示执行终态。Action 返回之后为 status=awaiting_stop，仍持锁；等待结果之后的 HardwareStatus（HOLD 或 DISABLE，受管重力另接受同一已核验驱动身份的健康 TRACK）及 joint1–joint6 的有限位置、速度 ≤0.02 rad/s，原生接收龄 <500 ms、源时刻距 ROS 当前时刻 <1 秒，两路源时间均推进，连续满足 200 ms 且距 Action 返回至少 300 ms，才发送 gravity_id_result。该事件 terminal=true，task_phase 为 succeeded/failed/canceled。明确未受理的拒绝可以立即返回失败终态。反馈不完整、过期、倒退或 Action 结果未知时不释放。HOLD 是维持输出，不等于 DISABLE。受管正常结束后保持当前位置。旧版独占节点若仍有控制权，在 Action 结束后仅继续发送约 200 ms 的零前馈 HOLD。需事先安排安全交接或显式 DISABLE。若仍处于非 DISABLE 且停止续发合法命令，固件会在超时后锁存故障 11。

gravity_id_task_status 按 command_id 返回 known、terminal、status 和完整 result；未知编号不代表任务结束。最多保留 256 项 / 2 MiB，每项最多 256 KiB；Bridge 重启或淘汰后返回未知。恢复必须核验原连接、任务编号及完整匹配终态。切换到其他机器人时保留未确认任务，不向新连接发送原任务的查询或取消。前端忽略旧编号、早到的 DONE/FAILED 反馈及晚到 ACK，不让它们解除当前任务占用。运行环境须使用声明相应能力的 Bridge，部署验证见多窗口实现记录。

辨识任务期间收到显式 DISABLE 时，会同时取消 Action，并记录“必须关闭输出”。鉴于当前编排器在返回结果后仍短暂发送 HOLD，Bridge 在结果返回至少 300 ms 后重新发布三帧清零的 DISABLE，每帧分配新的序列号；未确认时最多每秒重试一次。此时只有 mode=DISABLE 且 last_command_sequence 覆盖这批序列的新鲜固件反馈，连同上述六轴停稳条件，才能结束任务；HOLD 不满足。没有命令订阅者、没有确定 Action 结果或没有新鲜反馈时保持占用。该机制不承诺网络或硬件故障下的固定停机延迟。

开发分支的 Controller 切换 IPC 仍为 `switch_ros_controller` / `switch_ros_controllers`，参数结构不变，但由实际调用 WebView（Motion 或 Status）、当前共享连接配置和原生任务占用校验。成功返回前要求远端完成记录确认命令成功和命令之后强制查询的新鲜目标状态；IPC 等待超过 25 秒返回未确认提示，已启动的原生工作不随调用页面退出而丢弃。成功命令的新状态核验可以跨同配置重连继续；SSH 超时或失败后按编号只读查询远端完成记录，不自动重发，也不借用普通列表/空闲状态解除占用。远端命令自身异常或超时仍保持未确认。

Controller 的 SSH 记录协议（不经过 Bridge）：请求为 `{op: submit|query, id, command_hash}`，仅 submit 带固定命令生成器产生的 `command`。编号由本机生成 192 位随机值，格式为 `controller-` 加 48 位小写十六进制；摘要是完整命令 UTF-8 字节的 SHA-256。Rust 的提交方法消费命令内容，只能调用一次。响应包含 `version:1`、匹配的编号/摘要和 `phase`：`reserved | running | succeeded | rejected | uncertain | unknown`。仅 `succeeded + started:true + exit_code:0 + timed_out:false` 允许进入后续新鲜 Controller 状态核验；`rejected + started:false` 证明尚未启动命令，可释放任务并报告失败。`unknown` 包括记录缺失/淘汰，不能证明未执行；`uncertain` 表示命令进程异常或超时，不代表 ROS 服务未执行。查询不含命令且不创建记录。

拖动示教在持有共享任务占用后、写入本地恢复记录和提交远端控制 journal 前，执行有界的只读能力检查（启动脚本的 teaching 支持、`teaching_gripper.py --help` 的 `check-manual` 支持）。此阶段不停止、启动或发布控制指令；失败按尚未提交处理并释放占用。检查通过后仍须重新通过取消、连接代次与 Profile 门禁，才能提交原操作。真正的控制命令保留能力复查；提交后的异常仍沿用 uncertain 恢复规则，不凭错误文案解除占用。


Controller 任务停止协调复用现有 `joint_command mode=3` 和 HardwareStatus 协议，不新增 Bridge 字段。有匹配的在途 Controller 任务时，已确认支撑的 `start_arm_mode(disable-stop)` 向该任务登记停止意图。任务记录远端完成时已分配的原生停止动作编号，只有严格晚于该编号的 DISABLE ACK 可用于最终确认，防止完成前请求的迟到 ACK 解锁。确认要求原机器人及当前连接代次、mode=3、last_command_sequence 覆盖新 ACK、源时间推进、原生接收时刻不早于此次停止请求且接收龄小于 1 秒。发布失败、旧序列、旧源时间和另一机器人反馈不能完成任务。普通 stop 的 RETURN 流程不登记立即 DISABLE 意图。

独立 `disable-stop` 和 `force-exit` 的最终核验使用原生会话的两路反馈。远端清理成功后，HardwareStatus 与 MotorControlStatus 必须同时更新，反馈龄均小于 500 ms，均报告 mode=3、故障码为零且序列号相同。驱动必须无租约、无切换或待处理事务。只有非零序列、`enabled_joint_mask=0` 和 `disabled_verified=true` 才能确认关闭。

明确确认支撑的 `force-exit` 在受管 Manager 持续 DISABLE 且缺少关闭证明时，先由远端只读观察器输出 `ARM_STAGE|cleanup|DISABLE_PROOF <boot_id> <control_epoch> <last_command_sequence> <stamp_ns>`，等待同一启动和代次的新回执。原生发出请求时，驱动源时间须比该标记中的采样时间更新且相差小于 5 秒，避免延迟查询触发过期请求。该记录仅用于协调本次卸载，不代表操作成功。只有匹配版本、任务 ID 和命令摘要的运行中记录、原生当前强制退出任务与同一连接的新鲜双路反馈一致时才能请求关闭。提交前再次核验代次、序列、协议 v4 和零使能掩码。重复查询不重发，恢复记录不继承授权。收到回执后由控制栈独立验证再卸载，走过补取步骤后最终核验只读。常规回零、启动预检和驱动准备不触发此流程。

满足上述反馈前提但尚未确认关闭时，Rust 最多提交一次 `joint_command mode=3`。Bridge 仍按既有协议分配并发送三帧，ACK 对应最后一帧。随后两路反馈的源时间必须推进，序列须覆盖该 ACK，且 STM32 启动编号和驱动控制代次保持一致。核验限时 4 秒，超时保留原任务供人工恢复。缺失或过期的反馈不能作为关闭证明，关闭证明本身不表示机械静止。


workspace_open_motion 的 tab 现在允许 robot / positions / groups。主 WebView 可请求三种导航，实际 page-handeye WebView 只可请求 robot；其他调用者拒绝。带 revision 和 profile_key 的 motion_navigation 保存在 Rust 快照，延迟创建的 Motion 页面也会应用。页面保留最新导航，等待对应配置后应用；配置通知与导航通知乱序、旧版本或他页面均不改变另一机器人的目标 Tab。导航不包含控制指令或运动授权。


`bag_record` / `bag_play` 的 value 分别沿用 `RosbagStatus` / `RosbagPlayStatus`（camelCase 字段），每次查询结束后间隔 5 秒，超时 10 秒，新鲜度上限 8 秒且包含查询耗时。两源独立串行，共用现有 SSH Profile；只读 status 不创建目录或改 PID 文件。断线或超时丢弃探测 future 时终止其本机 SSH 子进程，启动/停止操作不套用这个行为。桌面录制/回放操作返回后使用 `afterPending:true` 复查并广播快照；命令返回值不作为其他窗口的当前状态。未知状态保留为 null，不等同于 idle。状态对象新增可空 `receipt`：kind、active、pid、domain、processIdentity、pathHash；旧无回执格式仅供显示，不能作为原生任务完成证据。processIdentity 是 boot ID、PID、启动时刻与随机 token 的摘要，pathHash 是路径 SHA-256；回执必须与显示字段一致。

`start_rosbag_recording` / `stop_rosbag_recording` / `start_rosbag_playback` / `stop_rosbag_playback` 通过真实 Tauri WebView 鉴权，核对已附着页面、连接代次及当前共享 Profile。录制允许 main / page-dashboard / page-motion，回放只允许 page-monitor。响应仍为原有状态对象，但现在来自远端操作成功后重新取得的新鲜共享状态；25 秒内未确认时 IPC 返回仍在核验的错误，原生后台继续。

`native_bag_operation_snapshot` 返回至多两项（record / play）的最新操作元数据：`id, kind, window, host, starting, phase, message`；phase 为 submitting / verifying / uncertain / running / succeeded / failed。`native-bag-operations-changed` 仅发失效通知，读取不续租或重发指令。同类未确认操作不允许重复提交。操作复用现有一次性 SSH journal（内部 bag- 编号，沿用原记录目录，编号和完整命令 SHA-256 绑定）；对未知、运行中及执行后不确定结果仅查询恢复，只有明确未启动的 rejected 可按未执行释放。启动完成须同时具备绑定本次命令的进程回执和同实例新鲜共享状态；成功后进入 running，持续持有所属页迁移许可。回放还在 Tasks 的同一互斥内占用运动入口，禁止并发开始运动、Controller/模式切换或采集，DISABLE 和停止回放不因这项互斥受阻。手眼 capture 与 Episode/录制属于采样占用；离线图片生成与 compute 只持有页面迁移许可，可以与回放并行。应用级监视仅消费共享状态，不新增 SSH 定时器；只有原连接同实例明确 inactive 才释放占用。同路径不同实例、错误、过期或断线均保留 uncertain。停止可由允许的另一页面接管录制占用，旧监视结果不能释放新停止任务。已发送而结果未知的停止不能重复提交；明确未提交失败则恢复原运行期核验。状态未知时界面保留“尝试停止”入口。桌面重启恢复另由下述 Native bag recovery journal 核验。

`start_arm_mode` 保留 profile / mode / supportConfirmed / onProgress 参数，但实际 WebView 必须为 Status 或 Motion 并附着当前原生连接。整栈任务以 `native_task_snapshot.kind=arm_mode` 公开占用，进度经原有 Channel 及共享任务 message 呈现。IPC 等待不持有 worker 生命周期：调用者退出后任务仍由应用管理；成功回复需要远端成功记录及同配置连接的强制刷新核验。远端 ready 进度映射为 verify，只有核验成功才向前端发 ready。异常或超时保留未知占用。原生任务不接受 Bridge 的普通运动终态解除该占用。

arm-mode-* 远端编号选择固定 128 KiB / 600 秒执行策略；controller-* 仍为 32 KiB / 20 秒，编号与命令摘要共同核对，查询不得包含 command。进度最多 2048 字节、单次查询结果仍限 16 KiB，记录总量仍为 256 项且不淘汰未确认任务。DISABLE 与 Controller 使用同一完成后确认屏障；切换中收到支撑退出请求时仅登记关闭输出意图并返回明确提示，不并发执行环境清理。

`collection` 沿用 `CollectionStatus` 的 camelCase 字段；每次查询结束后间隔 5 秒，15 秒查询截止，20 秒新鲜度包含查询耗时。状态 helper 不创建目录、锁文件或改写采集元数据；已有变更操作持锁时返回查询失败，不返回空闲。页面消费公共快照，操作成功后以 `afterPending:true` 复查；命令响应只用于操作提示，不替代公共当前状态。断线取消本机只读 SSH 子进程，不停止 Jetson 采集器。Episode 变更生命周期与跨桌面恢复见下文。

### 原生 Episode 操作（多窗口开发分支）

`data_collection_action(profile, action, config)` 的真实调用者仅允许已附着当前会话的 `page-collection`。`status` 复用公共 `collection` 源；变更操作在第一个 await 前登记原生归属。`launch/start_episode` 的只读就绪预检仍保留，发送前再次核对原窗口 incarnation、Profile 和连接 epoch。操作 worker 独立于 IPC future，IPC 等待最多 25 秒；超时不表示远端操作终止。

远端 `collection-<48 hex>` 任务绑定整个命令的 SHA-256，命令至多 128 KiB（包含参数的 shell 引号展开）、截止 180 秒。复用有限 journal 的先落盘后执行和一次提交规则，后续只能 query；保留上限 256 项，与 Controller/arm mode 共用容量。采集 helper 成功时附带不含日志/图像的有界回执，包含 state/managed/pid/processIdentity/recording/pendingFrames/savedEpisodes 和 root + NUL + repoId 的 SHA-256。缺少回执或非零/超时均不表示成功。受管理身份为 Linux boot ID、PID 与启动计数的 SHA-256（64 位小写十六进制），跨远端重启的旧实例不能匹配。公共 CollectionStatus 新增 `processIdentity`（未管理的进程为空）。

`native_collection_operation_snapshot` 返回 null 或 `{id,action,phase,host,message,busy,recovery_error}`；仅主窗口和白名单功能页可读。`native-collection-operation-changed` 只发送失效通知，页面随后合并读取快照。phase 为 preparing/verifying/uncertain/recording/succeeded/failed；recording 保留迁移占用但允许同连接保存或丢弃，随后才能结束数据集，其余 busy 阶段禁止重复提交。failed 只用于明确未执行，uncertain 不自动解锁。真正成功须以回执匹配原连接新的 `collection` 状态，并在当前 epoch 下原子完成；旧代次、旧编号或普通 idle 不能完成该任务。跨桌面重启恢复见下述 Native collection recovery journal。


原生 `session/activity.rs` 只读检查共享 `bag_record`、`bag_play`、`collection` 快照，无新增 IPC/Bridge 字段。Tasks 通过弱引用读取这三个源的精简快照，避免高频控制准入复制 Topics 等大对象；不启动另一套轮询。新运动/在线采样需要新鲜空闲的 bag_play；开始录制、Episode 和回放分别检查自身及关联冲突源。新连接尚无首帧查询结果时不会允许冲突操作。bag 回执须与 kind、PID、active 和路径匹配；collection 的 state、recording、pendingFrames、managed、PID 和进程身份须一致。外部 Episode 的 managed=false 本身不代表空闲。

迁移时 Monitor 检查 bag_play，数据采集检查 collection，录制入口 main/page-dashboard/page-motion 检查 bag_record。非空闲、过期、失败、缺失或不一致均拒绝相关准入；bag 停止、Episode 保存/丢弃/结束和 DISABLE 不要求先证明空闲；停止/收尾期间仍阻止新回放进入，结果未知时继续保留许可。非冲突的离线编辑与计算不受限制。观察没有授予外部进程所有权，也不能代替已有任务的同实例退出/终态核验；没有远端全局锁或跨桌面进程的恢复承诺。


### Native bag recovery journal

`bag-recovery-v1.json` is a local version-1 write-ahead journal, bounded to record/play entries and 48 KiB. It stores the original Profile, authorized page, operation intent/path, query-only remote journal ticket (`id`, SHA-256 `hash`), optional predecessor receipt and verified running receipt. Command payloads are never serialized. A 0600 temporary file is fsynced, atomically renamed, and the parent directory fsynced before the first remote submission. Terminal removal uses the same durable path and checks the ticket to prevent an older worker clearing a successor.

Startup restores native permits before Workspace initialization. Pending tickets are recovered using `Job::recover`, which has no command and rejects submission; polling occurs only while connected to the matching Profile. Running receipts resume the existing shared observation consumer. A journal success still requires fresh matching process status; unknown remote records remain nonterminal. Disk failures retain occupancy and retry cleanup. Malformed/version-mismatched files are preserved and cause a visible admission barrier; explicit stops and DISABLE remain available, but stops in this degraded state cannot create durable recovery records or clear that barrier. No protocol field changed on the Bridge. Controller, calibration and motion restart recovery remain separate outstanding work.

The native `native_bag_operation_snapshot` entries include `recovery_error: true` for a journal-level error (reserved id 0); the UI labels it as task recovery failure instead of presenting it as a record/play control operation. Normal entries use false.


### Native collection recovery journal

`collection-recovery-v1.json` is a version-1, single-record, 24 KiB local journal. It stores the original Profile, action, query-only `collection-*` ticket, optional prior recording receipt and verified recording checkpoint. It shares the private fsync/atomic-rename/directory-fsync file implementation with bag recovery. A submission is not admitted until preparation is durable. Startup reserves the collection page before Workspace initialization; recovery never runs the readiness gate or submits the remote command again. Pending success requires a fresh matching action receipt; a verified recording checkpoint consumes existing shared observations and restores operation access only for the matching managed process/dataset/count. A save from an owned Episode requires the same instance and saved count +1; discard requires the same count. Terminal cleanup is durable before permit release; an explicitly rejected save restores the recording checkpoint.

`native_collection_operation_snapshot.recovery_error` distinguishes journal-level failure from a real action. Reserved id 0 carries the error and actual finite-operation busy state. Corrupt files remain intact, new work is blocked, and existing freshness/state/confirmation checks continue to apply to explicit save/discard/finish; these degraded operations do not rewrite the corrupt file or clear the recovery barrier. Recovery does not adopt an unmanaged recorder after a desktop restart. Receipts do not contain an independent Episode UUID, so external discard/restart with unchanged counts is not uniquely detectable by this checkpoint.

The fixed collection helper fingerprints `/proc/sys/kernel/random/boot_id`, PID and Linux start ticks, checking ticks before/after reading cmdline. Finalization opens pidfd before rechecking identity and signals only that descriptor; no numeric PID fallback or process-group signal is used. Old metadata containing only start ticks is not adopted by the new helper. Linux/Python pidfd support is required for finish. These helper changes are bundled with the desktop SSH adapter, not a Bridge package update.


### Native finite control recovery

`finite-control-recovery-v1.json` 是桌面内部版本化文件（24 KiB，0600），结构为 `{version:1, record:null|{window,profile,ticket:{id,hash}}}`。只接受 Status/Motion 页面、完整 Profile 和 `controller-` / `arm-mode-` 查询票据，拒绝额外执行字段、未知版本/种类及超限数据。原生初始化先恢复 Tasks 互斥，再初始化 Workspace；不向 Bridge 新增恢复协议或写入命令正文。

发送前持久化成功才允许 `controller_sent`；磁盘等待不持有共享 Core/Tasks 锁。终态先在 Tasks 中冻结，仍阻止新任务和页面迁移；应用 worker 清空文件并完成 fsync 后释放。新操作不能覆盖尚未清理的前一个记录，迟到 worker 不能释放后继编号。预发送失效及落盘部分失败同样由后台清理，不依赖调用页面存活。

跨桌面恢复使用只读 Job::recover，不执行 submit；原 Profile 当前连接之外不查询。绑定远端 succeeded/rejected 后登记完成屏障，须显式新的 DISABLE 请求及完成后硬件关闭证明才能解锁；不会恢复以前的停止意图或运动授权并主动发出控制。unknown/uncertain 不能以普通 idle 或仅有 ACK 消除。当前进程内正常完成路径不变，但成功响应等待持久化收尾。

受管 Trajectory 的原始启动任务有单独的失败收尾路径。固定脚本在 `startup` 阶段通过 `wait` 确认自己的子进程退出码为 1 时返回 73。原生侧核对同一票据、`started=true`、`timed_out=false`、退出码 73、无其他恢复标记或成功回执，并要求查询实时返回 `arm_quiescent=true`。随后最多等待 1 秒，在同一页面、配置、连接和 STM32 boot 下核验两路源时间戳均前进、帧龄均小于 500 ms 的反馈。两路均须 mode=3、无故障、同一非零指令序列。MotorControlStatus 须为协议 4、无驱动错误或拒绝、无切换、操作空闲或已成功、无租约、使能掩码为零、`disabled_verified=true`。核验期间驱动代次、操作编号、来源和指令序列均须保持不变。有并发停止请求、反馈不完整或会话变化时保留原停止确认流程。此路径不发控制命令，调用结果仍为启动失败。

`NativeTaskSnapshot` 增加 `recovery_error`（普通任务 false，损坏记录的合成快照 true），用于显示恢复错误而非虚构运行中的 Controller。恢复错误保留原文件和准入屏障。终态记录待清理时的显式 disable-stop 可走现有 `joint_command mode=3`，只有正确 ACK/模式/序列才报告“请求已受理”；不声称输出已关闭或环境已清理。

### Motor stream desktop restart recovery (development branch)

`motor-recovery-v1.json` is a private, bounded native write-ahead record containing the original connection profile and task ID. It contains no command payload, gain, or restored authorization. The first non-DISABLE Motor write requires a durable record; subsequent frames use the same record. The native writer rechecks the original Motor connection identity immediately before sending, including queued automatic DISABLE. Explicit user DISABLE remains available.

Startup restores Motor occupancy before workspace initialization and never auto-connects. After an explicit connection to the original robot, recovery requests DISABLE and retains the task until a matching publish sequence and newer firmware source timestamp prove output-off. The record must then be durably cleared before admission or migration is released. Different connection identities, unknown feedback, disk failures, and malformed recovery records do not release occupancy. File I/O runs outside the shared connection/task locks and the transport executor; task error snapshots do not acquire the journal I/O lock.

### Leased task desktop restart recovery (development branch)

The private `leased-recovery-v1.json` record stores `kind`, original native `window`, `command_id`, the originating `profile`, and `joint4_action` only for Joint4. No target, trajectory, group items, sample request, or motion authorization is retained. The first submission through either generic Bridge IPC or the dedicated Joint4 worker requires durable preparation; cancellation during disk I/O invalidates the pending writer.

Startup restores occupancy before workspace initialization and does not connect. An explicit connection with the original identity permits only the existing task status/observe queries. It does not renew the old owner or replay/resume motion. Existing kind-specific terminal checks, including correlated nested result IDs and trajectory/Joint4 evidence, still apply. Unknown or evicted Bridge history is not completion evidence. Valid terminal proof freezes the task, and occupancy is released only after durable record cleanup. Corrupt or conflicting journals are preserved and block new actuation; explicit DISABLE remains available.

多窗口桌面要求 hello 声明 `visual_pick_cancel_id_supported:true` 后才允许开始或取消视觉 Pick；旧 Bridge 可继续只读观察，但需升级后才能执行抓取。前端退出、异常清理及取消按钮始终发送其持有的原任务编号，原生层同时核对当前任务与最终发送许可，避免迟到取消影响后继任务。

### Joint4 桌面入口退役

`call_joint4_calibration_service` 与 `save_joint4_calibration_report` 已从 Tauri invoke 注册表移除。功能页白名单不再包含 Calibration，旧窗口布局仅作迁移读取，不能打开或拆出。通用 Bridge IPC 继续拒绝 `joint4_start` / `joint4_capture` / `joint4_cancel` 绕行；旧任务由原生恢复及停止核验路径处理，不自动重发采样或重建页面。Bridge 协议本身保留兼容。

## 原生 Controller Manager IPC（非 WebSocket）

- `controller_manager_snapshot(profile)`：固定 SSH 程序读取 `/controller_manager` 的 ListControllers、ListHardwareComponents、ListParameters/GetParameters。返回 available、owned、updateRate、controllers（name/typeName/state/claimedInterfaces/requiredInterfaces/interfacesKnown/loadError）、hardware 和 fingerprint。离线时列出当前 overlay 默认机器人配置。它不 load 或 activate。
- `controller_manager_manage(profile, request, confirmed, onProgress)`：request.action 为 start/load/switch/stop；switch 提供 activate/deactivate 数组；switch/stop 必须提供确认时的 expected fingerprint。名称限定字母、数字、下划线及命名空间斜杠，最多 256 个；未知操作拒绝。原生校验实际 WebView 身份与当前连接，使用共享有限任务锁及 durable journal。
- `ROBOT_CONSOLE_MANAGER_RECEIPT=` 是固定远端程序的有界完成回执，包含 action、ok、fingerprint 和 message。部分 load/configure 失败可产生已核验的失败回执；超时和无法确认执行结束不产生成功证明。原生只在同一机器人重新读取 fingerprint 一致后释放操作，不能把一次请求受理视为成功。崩溃恢复只查票据，不重放写操作。


## 桌面 Terminal IPC（不改变 Bridge wire 协议）

授权调用窗口为 `main` 和已知 `page-*` 页面。日志不含任何控制授权能力。

| 命令 | 参数 | 结果 |
| --- | --- | --- |
| `terminal_append` | `session: string \| null`、`entries: Input[]` | 追加至已知会话；null 使用接收时原生连接上下文。最多 256 项，无效级别/长度/未知会话拒绝 |
| `terminal_read` | `after: u64` | `{entries,cursor,latest,session,host,sessions,truncated,archive_dropped,archive_error}`；最多 256 项，每个消费者独立游标 |
| `terminal_export` | `.log` 绝对 `path`、可空 `session/source/level/task/search`、`after: u64` | 导出保留窗口中符合组合筛选的文本；`level="info+"` 排除 debug；搜索覆盖完整格式化记录，和前端一致 |

`Input`：`{source,level,task?,message,key?}`；level 为 debug/info/warn/error。source 至多 80 字节，task 至多 200 字节，key 至多 512 字节，输入 message 至多 128 KiB，清理后的正文保留至多 16 KiB。可选 key 在同会话内合并内容未变的状态重复；普通事件无 key，不按正文误删重复事件。`Entry`：`{id,time,session,host,source,level,task,message}`；id 为应用内单调接收序号，time 为桌面 Unix 毫秒，session 由 epoch/profile_revision/connected 构成。日志不修改原始任务状态；未知结果仍由原有协议核验。

`terminal-open` 事件携带 `{target,source?,task?}`，target 为 main 或页面名，供页内日志入口定位 dock；`terminal-storage-error` 通知本地归档错误，同时错误保留在下一次 read 响应中。清屏和跟随均为本地视图行为，无修改服务端历史的 IPC。

SSH 日志批次按普通文件设备号/inode/字节长度/前缀指纹校验游标，保留未完成 UTF-8 行至下一次读取。每来源最多 128 KiB / 2000 行，超量插入显式截断提示；替换、截短重新读当前允许文件，不发送任意远端命令。归档只保留诊断，不参与控制任务票据恢复。

### Motor 能力查询回执排序

同一 boot 与 control_epoch 的有效 `motor_capabilities` 查询回执可能晚于新状态推送到达。桌面与原生忽略这种更旧的查询快照，保留最新源时间戳及其原始有效期；不会用迟到查询续期。推送时间戳回退、旧启动/配置代次、显式失效或过期反馈仍按失效处理。发送停止诊断分别记录页面确认超时、原生发送间隔超时，以及反馈/许可失效的实际身份与反馈龄，统一写入 Terminal。


## 驱动故障恢复（MotorControl 协议版本 3）

`motor_capabilities.motor_control.protocol_version=3` 在原有 V2 ROS 消息/服务布局上增加清故障能力；版本 2 的配置、许可和控制帧仍受支持，但不允许恢复。需先更新 ROS 硬件插件（支持版本 3 的 MotorModeGate）、桌面及 Bridge，再更新配套 executor 固件；旧 Bridge 和旧 ROS 硬件插件不接受版本 3 状态。

请求：`{op:"motor_recover_fault", request_id, boot_id, control_epoch, active_joint_mask, confirmation:"ARMED", support_confirmation:"SUPPORTED"}`。mask 必须为非零七轴子集；不接受目标、速度、模式或租约字段。用户须确认支撑机械臂、排除阻碍并冷却。准入要求新鲜版本 3 状态、`mode=3`、`fault_code=7`、无使能、无租约及无进行中模式事务，且 HardwareStatus/JointState 新鲜、所选轴有效。其他故障不能通过此接口清除。

Bridge 保留互斥，先发布 DISABLE 并等待源时间、序列号推进，然后调用现有 MotorControl 服务 `action=5`（`control_mode=0, lease_id=0`）。驱动故障可能使 `disabled_verified=false`；仅恢复准入使用独立门禁，普通配置、启动及轨迹门禁不变。固件验证实际 STOP 已发送、七轴静止且反馈新鲜，向所选驱动按实际 MIT/POS_VEL CAN ID 发送一次 `FF FF FF FF FF FF FF FB`，发送后再读取七轴状态。持续失能、无驱动故障至少 200 ms，才清除 MCU DRIVE 故障锁存并增加 epoch。2 s 内无法取得证明则失败；不发送 FC 使能、FE 零位或运动帧。

只有新鲜且匹配 boot/operation 的终态返回 `{op:"motor_recover_fault_result", request_id, terminal:true, motor_control}`；必须满足 `operation_state=2,error_code=0,fault_code=0,mode=3,disabled_verified=true,enabled_joint_mask=0,lease_id=0,owner_source_id="0",selected_joint_mask=0`，且 epoch/源时间推进。服务 accepted 不是恢复成功。失败/超时保留停止门禁并继续 DISABLE；显式停止、断连撤销未完成恢复，旧响应不复活任务。

原生任务将其记为 `fault_recovery`，与其他控制任务互斥；同页面持有的已停止 Motor 任务可以转入恢复，保留原占用直到证明完成。重连或重启桌面后，必须连接身份与原记录一致并重新明确提交恢复，才将该停止任务绑定到新连接；重连本身不发清错。恢复不能接管其他页面或其他机器人任务。持久化仅保存恢复核验元数据，重启不重发 FB/目标。成功后 UI 撤销安全确认、清空旧目标，重新运动必须显式配置并确认。

清故障的 STOP 序列确认可能先于 CAN 停止及新反馈完成。仅当固件明确返回未受理的 `NOT_DISABLED`（3），且 operation、epoch 和零租约匹配时，Bridge 在原有 4 秒期限内每隔至少 100 ms 重试同一恢复请求，不重发 STOP、不更新操作编号。已受理、结果不明、其他错误或身份变化均不自动重试；实际清故障仍需固件完整安全核验。

### MIT 关节掩码（协议 v4）

桌面 `joint_command` 请求沿用 `active_joint_mask`。配套 Bridge 将 MIT 非 DISABLE 指令发布为 `JointCommandMasked` 到配置的 command_topic 加 `_masked` 后缀；bit 0–6 对应 joint1–joint7。未选中通道的 position/velocity/kp/kd/effort 必须为零，选中轴允许目标位置为零。

固件版本通过原有 `MotorControlStatus.protocol_version=4` 宣告；状态消息布局保持不变。固件只对掩码内的轴发送使能和控制帧，TRACK 超时进入 HOLD 后保留掩码，MIT 运行及 HOLD 的 selected_joint_mask 返回该选择。改变掩码或由旧 Topic 接管须先完成显式 DISABLE 与新鲜读回确认。故障保护和全局 DISABLE 不受掩码限制。

旧 JointCommand 消息及 Topic 仍为整组控制，不能靠清零未选中通道模拟选择。旧固件或未编译新消息的 Bridge 对部分轴 MIT 明确拒绝；不静默回退整组使能。消息包、Bridge 与 MCU 固件必须配套升级。现有整组 ros2_control 发布者保持兼容。

显式 Motor 模式/租约事务的停机确认阶段使用 500 ms 有界 DISABLE 突发重发（每组 3 帧），每帧新 sequence，期限不延长。服务受理后不重发 STOP 或含糊结果的服务；故障恢复的 admission 重试继续沿用原 STOP 身份。此规则不自动关闭租约过期后的本地 HOLD。

### JTC 驱动会话读回

`position_motion_info`（含只读 `position_motion_observe`）增加 `trajectory_drive`：
`discovered/fresh/managed/ready/active/motion_inhibited/hold_for_switch` 布尔值、
`drive_mode`（`MIT` / `POS_VEL` / `unknown`）、`identification`（`none` / `gravity` / `friction`，旧版本省略按 `none` 处理）及 `message`。有效快照还包含
`joint_mask`、`motor_speed_limit`（电机 rad/s）、`boot_id/source_id`（十进制字符串）、
`control_epoch/lease_id` 和 `age_ms`。`ready` 只是驱动准入，不能代替整条运动链的 `available`。

配套插件在本生命周期已发出 DISABLE 后报告 `ready=false`，也涵盖 MIT 从 RETURN 正常转入 DISABLE 的情形。此时 Controller 可能尚未停用。`ready` 不能用来确认七轴输出关闭，也不能替代卸载回执。

Bridge 每 200 ms 查询 `/microros_stm32h723_hardware/trajectory_drive_status`，
最多一个在途查询，500 ms 超时/新鲜度以请求起始时刻计。识别新接口后不会因服务消失退回旧栈。
受管模式核验 plugin 与 MotorControlStatus 的 boot、epoch、模式、掩码及 POS_VEL 来源/租约；
POS_VEL 同时要求新鲜 Controller 列表且无 active effort 接口占用。旧接口未被发现时仍执行旧 MIT 门禁。

受管轨迹绑定驱动身份；规划期间身份变化不会执行旧轨迹。POS_VEL 路径按电机速度上限约束，
夹爪使用标定比例转换到 m/s；自动时长规划先 plan-only，再按已有连续样条校验/重定时流程执行。
直接轨迹不自动改时长，超速即拒绝。原有关节/路径/反馈/时钟/任务门禁继续有效。

受管直接轨迹需要保护性停止时，Bridge 请求 plugin 的终态 `hold`，不自动发送 DISABLE。普通取消按[对应的 JTC 目标](#direct-jtc)处理。
`trajectory_task_state` 可返回 `task_phase=canceled, terminal=true, evidence=hold_observed`：
必须是原驱动会话锁存禁止续跑、固件独立读回仍使能，并连续 200 ms 有新鲜停稳反馈。
健康 plugin 的 `hold_for_switch=true` 会冻结目标并持续发帧：MIT 读回 HOLD，POS_VEL 读回 TRACK 且原租约有效；Bridge 仍核验 boot/epoch、掩码、实际模式、来源/租约、速度能力及无故障状态。单独 TRACK 或保持标记不能证明停止。
plugin 状态查询和独立 MCU 回读都必须晚于该会话首次保持请求；保持前仍未过期的 TRACK 缓存不能完成停止确认。重发保持请求不重置首次请求边界。Bridge 在保持请求入队和发送前均检查同一会话的插件与固件回读。保持已经确认时撤销尚未发出的重试，避免旧请求影响后续会话。
异常锁存路径继续要求 plugin inhibited、固件 HOLD、租约已释放及允许的故障状态。MoveIt 执行失败、保护性取消以及普通取消无法核验时，使用同样的独立保持与停稳证据结束任务。
MoveIt 执行 Action 已返回失败时，保持造成的运动准入拒绝不会把该失败改记为取消。仍保留原 error_code，保持未确认超过 5 秒会显示 stop_failed 并保留任务。
单独的服务 ACK、状态文字或输出关闭不构成此证据。无法核验时保留任务占用；该会话不能自动恢复旧轨迹。
用户显式 DISABLE 可将受管任务转为输出关闭核验，检查原目标结果、独立读回与停稳证据后返回 `output_disabled`。取消与租约过期不会触发此转换。


桌面原生 `start_arm_mode` 的 `mode="stop"` 要求 `supportConfirmed=true`。用户逐次确认回零路径与支撑。受管 POS_VEL 调用 Jetson 上的 `trajectory_home.py --support-confirmed --manager-pid <PID>`，仅对当前手臂 JTC 提交目标。MIT 保留原有 RETURN。预设切换与显式回零使用不同入口。两种受管预设在收到关闭证明后均由 `trajectory_shutdown.py --manager-pid <PID>` 复核会话并有序卸载。未确认不会自动重复提交。该流程沿用原有 Bridge 和 MCU 消息。

只有已确认支撑的 `mode="force-exit"` 允许传入 `trajectory_shutdown.py --recover-reset`。该选项仅用于新固件已连续证明全局关闭、旧非零启动标识不同且插件已禁止运动并报告未就绪的恢复。旧常驻驱动的 `hold_for_switch=true` 还要求未配置或未激活的硬件、已禁止运动的旧会话、匹配驱动类型的首次应答和稳定的非零发布序列。在线切换的写服务在 HOLD 和 DISABLE 前都要复核进程启动时间、受管 launch、域和节点唯一性。缺失验证脚本将拒绝在线切换。

桌面原生 `start_arm_mode` 在 `mode="gravity-id"`、`mode="friction-id"` 时使用 `trajectoryDrive:{mode:"MIT",speedLimit:0.2}`。`mode="gravity-pos-vel-id"` 要求 `trajectoryDrive:{mode:"POS_VEL",speedLimit:0.2}`（速度为可调整的正数，单位 rad/s）。三个预设都须明确传 `supportConfirmed=true`。远端的 `--identification` 分别为 `gravity`、`friction`、`gravity_pos_vel`，回执、驱动读回、启动预设及 Controller 组必须匹配。进入或退出辨识模式均完整重建，不隐式回零。两种重力预设使用专用 JTC。摩擦预设复用普通受管 MIT 轨迹与补偿，并启动或复用 MoveIt 提供模型。

桌面原生 `start_arm_mode` 在 `mode="trajectory"` 时接受可选
`trajectoryDrive:{mode:"MIT"|"POS_VEL",speedLimit:number}`，并要求 `supportConfirmed=true`。
未知字段、非有限或非正速度、上述三种模式之外携带此选项均会被拒绝。仅普通 trajectory 可省略该选项以兼容旧调用。
远端单次任务日志以 `ROBOT_CONSOLE_TRAJECTORY_RECEIPT=` 保存 `kind="trajectory_drive",schema_version=1`
及上述模式身份字段；回执只表示远端步骤完成，原生还要核对同一连接中新鲜驱动读回和 active Controller 集合。
该回执纳入原有任务编号与命令摘要绑定，重连/恢复仅查询，不重新执行切换。

支持常驻切换的插件在 `trajectory_drive_status` 运行时快照中追加 `resident_switch=true`、`launch_drive_mode` 和布尔值 `prepared`。`launch_drive_mode` 对应进程启动时的预设，`drive_mode` 对应当前驱动配置。准备完成但尚未激活时 `prepared=true`，不得授权运动。旧版插件省略新增字段，要求启动与运行模式一致。

切入或切出辨识预设时，`prepare` 在发现两项写服务和唯一节点后，使用本次切换进程的 ROS 节点读取 `trajectory_drive_status`。发现及首次双向通信共用 5 秒期限。只有白名单内的状态查询可在丢失响应时重读一次。回读过期、驱动未就绪或身份不符时，切换在 HOLD 前中止。回读成功后仍需获取新鲜固件和驱动状态。HOLD 和 DISABLE 各自的回执期限仍为 500 ms，均禁止重发。

桌面固定 SSH 任务中，`prepare` 只在普通受管轨迹会话切换 MIT 与 POS_VEL 且关节组相同时传递常驻切换凭据。准备时先验证 `~/.cache/robot-console/arm-trajectory.pid` 对应 launch 的直接父进程及本工作区原始启动命令。写服务发现不提交指令，HOLD 和 DISABLE 仍分别只请求一次。它将 Manager 和 launch 的 PID、启动时刻绑定到本次停稳后前进的 DISABLE 序号以及同一 STM32 启动标识与控制代次。通过进程核验后，任务以 `--manager-pid`、`--drive`、`--speed`、`--gripper`、`--boot-id`、`--control-epoch`、`--disable-sequence` 和 `--support-confirmed` 调用一次 `trajectory_switch.py`，限时 75 秒。凭据缺失、脚本不匹配、执行异常或超时均不自动重发。此路径不新增 WebView、Bridge 或 STM32 消息。

### Controller 接口读回与桌面刷新

`controllers_info.controllers[]` 包含 `claimed_interfaces: string[]`，直接来自同一份 ListControllers 快照；空数组表示该 Controller 当前未占用命令接口，字段缺失表示旧版本未知。POS_VEL 桌面核验不将缺失字段视为空数组，任何 active effort 接口仍拒绝就绪。

原生共享 Motion 观察读取 Bridge 缓存的周期为 100 ms（单个在途查询），不会触发额外 ROS Controller 查询或控制指令。驱动来源龄加原生缓存与 IPC 龄必须小于 500 ms；断线和缓存过期不续期。

Model queries retain their existing three-second deadline. A timed-out or malformed `GetParameters` response leaves `position_motion_info` unavailable until a subsequent valid model response; no command is retried or resumed by this recovery. RGBD transport reliability follows the discovered publisher, but RCD1 capture age and 500 ms expiry semantics are unchanged.

### MoveIt 结果文本

`position_motion` 及其日志的 MoveIt 结果文本保留 `error_code=<整数>`，后附标准符号名称（例如 `-4 (CONTROL_FAILED)`）；未知值显示 `UNKNOWN`。JSON 字段、数值和任务状态语义不变。客户端不得解析人类可读文本来决定运动权限。

### Native camera operation (not a Bridge WebSocket request)

`gemini_camera_action({profile, action: "check" | "start" | "start_preview" | "start_full"})` returns
`{ok, usbPresent, rgbReady, depthReady, tfReady, resolution, message}`.
The three start actions request `realtime`, `preview`, or `full` respectively only when a
new wrist driver is needed. A running or starting instance keeps its profile. The
message reports reuse or a launch request. `resolution` comes from a Gemini optical
RGB frame received less than one second ago, and is empty when `rgbReady` is false.
Neither the selected profile nor a live process establishes image or TF readiness.
TF readiness requires base_link to Gemini optical with age below one second.
Connection changes discard pending results. Unsupported actions and SSH/lock/launch failures are explicit errors.

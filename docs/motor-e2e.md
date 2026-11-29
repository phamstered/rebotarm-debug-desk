# joint1 电机端到端测试

`scripts/motor-joint1-e2e.mjs` 验证 WebSocket → Bridge → ROS → 固件 → CAN 电机反馈链路。它不自动操作桌面 GUI，也不替代 Tauri 原生续发、页面确认和多窗口占用测试。真实运动不会进入 CI；`npm test` 包含模拟传输下的测试编排和失败边界测试。

## 前提与入口

需要 Node 22+、`npm ci` 安装的开发依赖，以及已有的本机 SSH 隧道。使用当前机器人展开后的 URDF，不能用其他机器的模型。确认周边安全、机械臂可靠支撑、其他控制任务停止；模式切换和测试收尾都会请求 DISABLE。脚本不会启动 Controller、自动清故障或接管正在运行的控制。

从现场 `/robot_description` 获取当前展开模型，例如在 Jetson 已 source ROS overlay 后，通过可靠、TRANSIENT_LOCAL 的订阅读取原始 `std_msgs/String.data`，保存为本机 XML 文件。报告保存该文件的 SHA-256，便于追溯测试模型。模型缺失、joint1 重复、mimic、无限位或限位无有效交集时拒绝测试。

只读预检（默认不会发送模式、控制或 DISABLE 指令）：

```bash
npm run e2e:motor:joint1 -- --port 18765 --urdf /tmp/current-robot.urdf --report /tmp/joint1-preflight.json
```

现场确认后执行两轮（MIT → POS_VEL，共四次运动测试，最终恢复 MIT 并核验 DISABLE）：

```bash
npm run e2e:motor:joint1 -- --port 18765 --urdf /tmp/current-robot.urdf --cycles 2 --execute --confirmed-safe --report /tmp/joint1-e2e.json
```

## 用例与通过条件

- 仅 joint1，硬编码 `active_joint_mask=1`；不能通过参数选择其他关节。监听实际两个 ROS 命令 Topic，逐帧验证其余六轴控制字段为零，DISABLE 所有字段为零；发现其他轴使能立即失败。
- 有效位置范围为 URDF joint1 与固件位置范围的交集。默认在当前位置附近 ±0.12 rad 往返，靠近限位时将往返区间移向内部，最后返回初始位置。往返点保留 0.02 rad 余量，不遍历全行程。起始位置已经越界时拒绝，不自动修正实机位置。
- 测试速度取 0.1 rad/s、URDF 速度与固件速度上限三者最小值。MIT 使用 Kp=8、Kd=2、Effort=0，以限速的目标增量运动；POS_VEL 下发逐轴速度限制。这是测试参数，不改变产品或固件的速度限制。
- 每次切换要求新鲜关闭输出证明；终态必须为模式事务成功、epoch 推进、实际模式读回正确，其他轴保持 MIT。POS_VEL 必须取得当前连接独占的 joint1 lease。
- 20 ms 发送控制帧，检查 ACK、ROS 命令序列推进、反馈持续新鲜。运行 500 ms 后必须始终 TRACK、仅 joint1 使能且没有拒绝码。发送调度间隔达到 150 ms、ACK 积压、身份改变、实际越界或速度异常立即失败。
- 每种模式不停止地依次执行三个目标；实际误差 ≤0.03 rad、速度 ≤0.05 rad/s 连续保持至少 1.5 秒且至少 30 次采样才通过。到位不自动 DISABLE。非 joint1 的位置变化达到 0.1 rad 时也停止测试。
- 每次模式运动后及最终退出均请求 DISABLE，要求本次 ACK 序列之后的新鲜固件状态、相同 boot、lease=0、无轴使能和 `disabled_verified=true`。发布 ACK 本身不算停止证明。
- 出错、Ctrl+C 或终止信号会请求停止；断线或无法获得停止证明时报告失败，不能声明输出已关闭。不会自动重试失败运动。

JSON 报告包含预检范围、计划、URDF 哈希、模式 epoch/operation、目标误差与保持时间、发送最大间隔、ROS 帧数、最终停止证明及错误。执行范围只覆盖本次小幅 joint1 运动；不代表七轴联动、全行程或任意负载已通过验证。

## 当前现场验证限制（2026-11-29）

首次 joint1-only MIT 实机执行触发了“其他轴使能”断言，测试立即中止并取得无故障的关闭输出证明。当前 MIT V1 固件使用全有效轴掩码进行使能，其他轴命令字段为零并不代表这些电机没有使能。因此目前不能将该固件的 MIT 单轴执行标记为通过；不应删除此断言来获得绿色报告。

可显式选择 `--drive POS_VEL` 单独诊断 V2（默认仍为 `both`）。报告记录 `drives`，此结果不能冒充 MIT/POS_VEL 全覆盖；结束仍配置回 MIT，但不在 MIT 下执行目标。

该限制跟踪于 [固件 Issue #49](https://github.com/phamstered/rebotarm-executor/issues/49)。本轮 [原始报告](test-reports/joint1-motor-2026-11-29.json) 同时保留 MIT 中止结果与 POS_VEL 两轮结果：POS_VEL 六个目标到位并保持、最大客户端发送间隔约 23.1 ms，收尾恢复 MIT，enabled mask=0、lease=0、fault=0、disabled_verified=true。不能据此宣称 MIT 单轴执行通过。

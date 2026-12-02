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
- 默认测试速度取 0.1 rad/s、URDF 速度与固件速度上限三者最小值。MIT 使用 Kp=8、Kd=2、Effort=0，以限速的目标增量运动；POS_VEL 下发逐轴速度限制。这是测试参数，不改变产品或固件的速度限制。
- 每次切换要求新鲜关闭输出证明；终态必须为模式事务成功、epoch 推进、实际模式读回正确，其他轴保持 MIT。POS_VEL 必须取得当前连接独占的 joint1 lease。
- 默认每 20 ms 发送控制帧，检查 ACK、ROS 命令序列推进、反馈持续新鲜。运行 500 ms 后必须始终 TRACK、仅 joint1 使能且没有拒绝码。发送调度间隔达到 150 ms、ACK 积压、身份改变、实际越界或速度异常立即失败。
- 每种模式不停止地依次执行三个目标；实际误差 ≤0.01 rad、速度 ≤0.01 rad/s 连续保持至少 1.5 秒且至少 30 次采样才通过。到位不自动 DISABLE。非 joint1 的位置变化达到 0.1 rad 时也停止测试。
- 每次模式运动后及最终退出均请求 DISABLE，要求本次 ACK 序列之后的新鲜固件状态、相同 boot、lease=0、无轴使能和 `disabled_verified=true`。发布 ACK 本身不算停止证明。
- 出错、Ctrl+C 或终止信号会请求停止；断线或无法获得停止证明时报告失败，不能声明输出已关闭。不会自动重试失败运动。

测试结束后自动生成与 `--report` 同名的 **HTML 测试报告**（例如 `joint1-e2e.html`），作为默认阅读与交付入口；JSON 保留为机器证据。成功、失败、已处理的 Ctrl+C / SIGTERM 均在停止处理结束后生成报告；参数校验失败、进程被强杀或磁盘不可写无法保证生成终态报告。只读预检明确标记为预检，不作为真机测试通过。

报告包含结论、覆盖矩阵、发送间隔与保持误差图、停止 / HOLD 证明、版本和验证边界；HTML 附录可搜索全部目标、控制流和事件。未提供的观测显示“未提供”或“未验证”，不会补零。执行范围只覆盖本次小幅 joint1 运动；不代表七轴联动、全行程或任意负载已通过验证。

### 将已有结果渲染为报告

此命令仅离线读取文件，不连接或控制电机：

```bash
npm run report:motor -- --input /tmp/joint1-e2e.json
# 可选：同时输出五页分析正文 PDF，需要本机 Chrome/Chromium
npm run report:motor -- --input /tmp/joint1-e2e.json --pdf /tmp/joint1-e2e.pdf
```

可用 `--output` 指定 HTML 路径，`--chrome` 或 `CHROME_BINARY` 指定浏览器。HTML 自带“打印 / 保存 PDF”，可离线打开，无外部资源依赖。PDF 保留分析正文；完整逐条记录在 HTML 附录内。

补充证据可显式传入 `--summary`、`--versions`、`--observer`、`--post`、`--notes` JSON 文件（未传入时不自动读取邻近文件，避免串用旧记录）。`notes` 可提供中文 `title/headline/scope/path/boundary`、`history`（problem/result）、`checks`（两列表格）和 `limitations`。原始事件用于统计目标与控制流数量；与汇总冲突、独立观测异常或复核失败会显示未通过。报告中的硬件终态注明为历史记录，不能当作设备当前状态。

## 当前现场验证限制（2026-11-29）

首次 joint1-only MIT 实机执行触发了“其他轴使能”断言，测试立即中止并取得无故障的关闭输出证明。当前 MIT V1 固件使用全有效轴掩码进行使能，其他轴命令字段为零并不代表这些电机没有使能。因此目前不能将该固件的 MIT 单轴执行标记为通过；不应删除此断言来获得绿色报告。

可显式选择 `--drive POS_VEL` 单独诊断 V2（默认仍为 `both`）。报告记录 `drives`，此结果不能冒充 MIT/POS_VEL 全覆盖；结束仍配置回 MIT，但不在 MIT 下执行目标。

该限制跟踪于 [固件 Issue #49](https://github.com/phamstered/rebotarm-executor/issues/49)。本轮 [原始报告](test-reports/joint1-motor-2026-11-29.json) 同时保留 MIT 中止结果与 POS_VEL 两轮结果：POS_VEL 六个目标到位并保持、最大客户端发送间隔约 23.1 ms，收尾恢复 MIT，enabled mask=0、lease=0、fault=0、disabled_verified=true。不能据此宣称 MIT 单轴执行通过。

## 50 轮稳定性测试

参数支持 `--cycles 1..50`、`--amplitude 0.06..0.5`（当前位置附近的往返半幅，rad）、`--speed`（测试上限 >0 且 ≤0.2 rad/s）以及 `--rate 10..100`（客户端提交频率，Hz）。默认仍为两轮、半幅 0.12 rad、0.1 rad/s、50 Hz。实际速度取请求值与 URDF/固件上限的最小值；扩大幅度后仍需满足有效限位及往返点余量。

当前固件只执行 POS_VEL 单轴运动的稳定性入口：

```bash
npm run e2e:motor:joint1 -- --port 18765 --urdf /tmp/current-robot.urdf --drive POS_VEL --cycles 50 --amplitude 0.3 --speed 0.2 --rate 100 --execute --confirmed-safe --report /tmp/joint1-soak-50.json
```

每轮配置 POS_VEL、执行三个目标并保持、核验 DISABLE，再配置回 MIT；MIT 下不执行目标。默认双模式用例也在每轮末尾恢复 MIT。每轮配置和停止均成功后才增加 `completed_cycles` 并保存检查点；中途检查点保留 `success=false`，最终停止证明成功后才标记整次成功。失败不会自动重启或累计成成功的 50 轮。

发送按单调时钟的绝对周期调度，错过的周期不补发旧帧；报告同时保存请求频率、实测平均频率、最大间隔和帧数。固件及 Bridge watchdog、单轴使能校验保持原样。ACK 容量按原来 50 Hz × 4 帧的 80 ms 预算折算：100 Hz 最多 8 帧在途，且增加最旧 ACK 等待时间必须小于 80 ms 的检查；报告记录最大 ACK 延迟。每个运动用例重置有界命令观察缓冲，避免多轮运行后旧数组下标使观察结果变空。这里的 100 Hz 只配置测试客户端，不改变桌面应用或 Bridge 内部续发周期。

报告的 `runtime` 记录客户端运行平台、Node 版本和连接地址；`stream_failed` 保存失败阶段的发送间隔、已完成 ACK 最大延迟、在途数量和最旧等待时间。若在 Jetson 本机以 `--port 8765` 运行，验证范围不包含 Mac、SSH 或 Wi-Fi，不能替代桌面经隧道的稳定性结果。两类报告须分别保留。

### 2026-11-29 实机结果

[三次运行的完整报告与独立收尾读回](test-reports/joint1-soak-2026-11-29.json) 保留失败与通过记录：

| 执行路径 | 完成轮数 | 结果 |
| --- | --- | --- |
| Mac → SSH/Wi-Fi，原 4 帧 ACK 容量 | 1/50 | 第 2 轮 ACK 积压中止，已核验关闭输出 |
| Mac → SSH/Wi-Fi，8 帧 / 80 ms ACK 预算 | 3/50 | 第 4 轮 ACK 积压中止，已核验关闭输出 |
| Jetson 本机回环，8 帧 / 80 ms ACK 预算 | 50/50 | 150 个目标全部到位并保持通过 |

最后一次完整运行的目标为 0.270115、0.870115、0.570115 rad，速度上限 0.2 rad/s，共提交 77,896 帧。各轮平均发送频率 99.80–100.01 Hz，最大发送间隔 41.60 ms、最大 ACK 延迟 44.43 ms、最大保持误差 0.01924 rad。运动及保持阶段未检测到意外 DISABLE；轮间关闭输出和模式切换为计划内动作。收尾及独立读回均确认全部 MIT、输出关闭、owner=0、lease=0、fault=0。

这次通过仅代表 Jetson 本机 Bridge/ROS/固件/POS_VEL 单轴链路；MIT 运动、Mac 隧道稳定性和桌面原生续发未据此判定通过。Mac 路径的偶发 ACK 积压见 [Issue #338](https://github.com/phamstered/rebotarm-debug-desk/issues/338)，当前证据不能单独归因于 Wi-Fi。

后续执行已收紧到位判据为 0.01 rad / 0.01 rad/s，E2E 仍保持更长的 1.5 秒稳定验证；每个 target 事件明确记录判据。上述 2026-11-29 的既有实机报告采用旧的 0.03 rad / 0.05 rad/s 判据，保留原始记录，不能作为新判据通过的证据。本次到位状态修改只进行了模拟验证，未重新驱动真实电机。

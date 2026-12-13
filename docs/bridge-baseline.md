# Bridge 回归基线与只读测量

使用 Node.js 22 或更高版本，在 Desk 仓库根目录执行。工具只从本机读取源码和既有报告。显式提供端口后，它连接 `127.0.0.1` 上已经建立的转发，发送 `hello`、`clock_sync_info` 和支持时的 `delivery_stats`。可选的 RGBD 测量只增减自己的图像订阅。不会启动 SSH、Agent、相机或控制器，不申请控制许可，不发运动或停止指令。

## 操作步骤

1. 在功能调整前保存入口清单。在线测量使用 SSH 实际转发的本地端口，示例端口只作示意。选择一个新的输出前缀，父目录需存在。
2. 固定相机、ROS 配置、主机、网络及并发负载。确认相机、时钟和 `base_link` TF 可用后分别跑两个版本，保留失败报告。手动部署步骤见 [Bridge 部署](./deploy-bridge)。
3. 打开生成的 HTML。原始证据在同名 JSON 附件。更换版本后可使用新的前缀和 `--compare`，避免覆盖旧记录。

```bash
npm run bridge:baseline -- --out /tmp/desk-inventory
npm run bridge:baseline -- --port 19413 --out /tmp/desk-clock
npm run bridge:baseline -- --port 19413 --rgbd --duration 1800 --out /tmp/desk-before
npm run bridge:baseline -- --port 19413 --rgbd --duration 1800 --compare /tmp/desk-before.json --out /tmp/desk-after
```

默认测量 60 秒，`--duration` 接受 1–7200 秒整数。`--warmup` 接受 0–60 秒整数，默认 3 秒。开启 RGBD 需要支持独立预览的 Bridge，默认腕部相机话题，目标帧 `base_link`，请求上限 320 × 240、30 fps，未启用物体检测。单独做时钟查询时无相机依赖。每次时钟查询返回后等待 180 ms 再发下一次，单次应答期限 5 秒。报告只包括当前会话，未恢复或重复发送超时请求。

## 如何解读

- 入口清点逐项检查 12 类功能的代表性源文件、入口符号、单测引用和关联测试文件，保存文件组合摘要。用例数只统计代表性前端文件中的 `it(...)` 声明。入口存在与文件摘要相同均不能替代测试通过。完整行为仍须运行 `npm test`、`npm run build` 与隔离 ROS 测试。
- 在线通过要求完整运行、查询非空且往返 P99 ≤ 50 ms、无意外断开或测量期异常帧。启用 RGBD 时，还要求有效帧率 ≥ 28 fps、最长无帧时间小于 500 ms（包括窗口首尾）。测量失败或中断退出非零，未完成的运行不能计入通过。启动等待期间的图像异常单列，断连仍会终止整轮。初次部署的时钟或 TF 预热可用 `--warmup 0` 另测。
- `clock` 的每行记录相对测量起点的发送毫秒、往返毫秒、请求编号、时钟状态及代次。`frames` 含相对接收毫秒、打包帧龄、RGB 与深度源戳。统计采用最近秩。`faults` 保留前 20 条异常摘要，异常计数不截断。`delivery` 记录会话队列读数，覆盖预热；不支持时标注未取得。数据中不存像素或预览绑定密钥。
- 接收流量只计 WebSocket 消息载荷。打包帧龄、相邻收帧间隔和请求往返是三个独立统计，不能相加当作端到端耗时。对照表只为已完成且范围、预热、时长一致的运行计算差值，网络环境与额外负载仍需人工确认一致。源戳缺失、重复或倒退、无效 TF、跨订阅帧、打包帧龄达到 500 ms 或长度不符的 RGBD 不计有效帧。
- 工具测到的是独立只读客户端，不能证明 Tauri 页面绘制速度、驱动就绪、实际电机状态或 MCU 接收间隔。30 分钟的普通预览也不能替代并发慢客户端、模型读取、100 Hz 合成 ROS 反馈及多窗口测试。

## 异常与恢复覆盖

| 场景 | 既有检查入口 | 仍需独立验证 |
|---|---|---|
| 预览断开、主连接恢复 | `src/bridgeRecoveryLogic.test.tsx`、`src-tauri/src/session/transport.rs` | SSH 整条连接丢失与设备重启期间不恢复旧目标 |
| 任务占用、关停 ACK 乱序 | `src-tauri/src/session/tasks.rs`、`src-tauri/src/session/controller_stop.rs` | [离线诊断](./motion-diagnostics)覆盖可见的指令交错，实际争用控制权需隔离验证 |
| 模式切换、旧 RETURN 的拒绝与退出 | `src-tauri/tests/test_arm_mode_lifecycle.py` | [回放诊断](./motion-diagnostics)覆盖 RETURN 之后的接收空窗，MCU 的实际响应需单独验证 |
| 租约到期、反馈故障 | `bridge/easy_debug_bridge/test/test_motor_lease_hold_ros.py` | 实际 CAN 采样、保护与故障锁存，不通过实机主动断流推断 |

涉及多个发布源或 RETURN 中断只能在模拟执行器和隔离 ROS 域中注入。只读基线不具备验证上述硬件边界的能力。


## Jetson 并发隔离实验

仅在已构建、已加载 ROS overlay 的隔离 Bridge 测试工作区执行。需要 MoveIt 测试依赖，使用未被其他测试使用的本机域 201。脚本启动临时 Bridge 和模拟硬件、图像、相机内参与 TF，结束时关闭自己的进程。请勿连接生产域。

```bash
ROS_LOCALHOST_ONLY=1 ROS_DOMAIN_ID=201 python3 -u \
  src/easy_debug_bridge/test/test_delivery_load_ros.py \
  build/easy_debug_bridge/bridge_node --seconds 1800
```

脚本以 100 Hz 模拟反馈、30 fps 的 320 × 200 RGBD 及并行时钟查询运行。每分钟创建一个停止读取普通 Topic 的客户端，并阻塞本会话的 64 MiB 模型下载。记录收到的有效帧数、最大帧间隔、查询往返分布、队列峰值和 Bridge RSS 采样。60 秒及以上的运行要求平均帧率 ≥28 fps、查询 P99 ≤50 ms。CTest 的短时用例检查隔离行为和持续出帧，不代替长时验收。此实验与通过 SSH 执行的桌面基线分开记录，不测电机或屏幕呈现。

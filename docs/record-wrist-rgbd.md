# 录制腕部 RGBD 场景

复现桌面物体检测或选中目标跟踪问题时，可保存一段带相机参数和位姿的原始数据。先让机械臂停稳，保持物体和照明不变，确认腕部相机、TF 和关节反馈已在同一 ROS 域发布。脚本只订阅观测数据，不启动相机、不控制机械臂。录制由终端独立管理，桌面工具栏不会接管它。

在 Mac 仓库根目录运行下列命令，将 `jetson` 换成当前连接的 SSH 主机名。

```bash
ssh -T jetson 'bash -s -- 8' < scripts/record-wrist-rgbd.sh
```

脚本在 Jetson 加载 ROS 2 Humble，继承远端的 ROS 域设置。时长可设为 1 到 30 秒，省略参数时为 6 秒。发现话题和启动订阅会占用部分时间。图像不压缩，640 × 480、30 Hz 的 RGB8 和 16 位深度合计约 44 MiB/s，请预留空间。

## 下载与核对

终端会打印 `Recording in` 和新建的私有目录。将示例中的 `wrist-rgbd.XXXXXXXX` 换成实际目录名。

```bash
capture=$(mktemp -d "$HOME/wrist-replay.XXXXXXXX")
scp -r jetson:wrist-rgbd.XXXXXXXX/scene "$capture/"
(cd "$capture/scene" && shasum -a 256 -c SHA256SUMS)
```

`ros2 bag info` 输出总时长和各话题计数。脚本检查 SQLite 中以下七路均有消息后才生成校验清单。

- `/cameras/left_arm/wrist/` 下的 `color/image_raw`、`aligned_depth_to_color/image_raw` 和各自的 `camera_info`。
- `/tf`、`/tf_static` 和 `/joint_states`。

出现 `Missing or empty topics` 时，按列出的名称核对发布端、ROS 域和录制时长。失败时仍保留现场文件。校验成功只表示文件传输完整。离线测试还应按消息头采集时间配对 RGB 和深度，核对分辨率、内参和对应时刻从光学帧到 `base_link` 的变换。不要用录包写入时间代替采集时间。

优先直接读包做离线测试。需要 ROS 回放时，使用与真机完全隔离的测试环境和独立 `ROS_DOMAIN_ID`，避免向现场发布历史 TF 或关节状态。原始画面和机器人状态仅保存在受控目录中，不要提交到仓库。

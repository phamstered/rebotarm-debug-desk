# Runtime 模式的三维框预览

Jetson 上的 `rebotarm_perception` 独立完成物体检测和跟踪。Desk 断开时它仍会持续处理图像。启用 `runtime_gateway:=true` 后，Bridge 将 ROS 观测附到对应的二进制 RGBD 帧。Bridge 不再为每个窗口重复运行 PCL，浏览器只绘制经过校验的三维框。

## 使用

在 Motion → Robot View 的「时钟同步 / RGBD」中勾选「物体三维框」。目标坐标系须为 `base_link`，且连接配置须使用左臂腕部相机的以下三个 Topic。自定义相机仍可单独查看点云。

| 输入 | Topic |
|---|---|
| RGB | `/cameras/left_arm/wrist/color/image_raw` |
| 对齐深度 | `/cameras/left_arm/wrist/aligned_depth_to_color/image_raw` |
| 彩色相机内参 | `/cameras/left_arm/wrist/color/camera_info` |

此模式的三维框仅供查看。Desk 不提供旧版目标选择、抓取预览或启动操作。实际抓取须由受控的本地 Runtime 任务执行，仍需通过标定、目标确认和运动授权检查。关闭 `runtime_gateway` 后，Bridge 可在[兼容模式](./basic-features#桌面物体三维框几何检测)下自行检测，带框预览最高 30 Hz。Bridge 的 `object_cuda` 参数仅作用于兼容模式。

## 同帧校验和故障定位

Bridge 以可靠、易失、深度 1 的 QoS 订阅 `/rebotarm/perception/objects`。开启检测的会话为每种相机输入最多保留 8 个共享消息引用。RGB 和深度分别精确匹配检测结果的两个源时间戳，二者时间差最多 50 ms。图像和内参须使用同一个光学坐标系。选择与 RGB 偏差不超过 50 ms 的最近内参，再核对 RGB 采集时刻的 TF。对四元数 `q` 和 `-q` 做等价处理。每个平移分量和四元数分量允许的数值偏差为 `1e-6`。

带框预览最高 10 Hz。订阅后或上一次取帧后经过 220 ms 仍没有匹配的检测结果时，Bridge 可发送当前有效点云和空框错误。TF 不一致或框数据异常也会清空该帧的框。没有有效 RGBD 时仍执行原有的 500 ms 过期规则。切换订阅或时钟代次会清空历史。若一直等待，可先在同一个 ROS 域用 `ros2 topic echo --once /rebotarm/perception/objects` 检查状态、源帧名和采集时间，再核对腕部相机 Topic 和 TF。

## 协议增量

`hello` 返回 `runtime_gateway:true`、`object_detection_supported:true`、`visual_pick_supported:false` 和 `rgb_target_tracking_supported:false`。能力标志仅表示支持接收独立感知结果。旧版 `visual_pick_preview`、`visual_pick_start`、`visual_target_release` 请求会被拒绝。

在 `subscribe_rgbd` 中设置 `detect_objects:true`。成功匹配时，`RCD1` 帧的 `objects` 增加 ROS 代次和序号，框内增加原始物体编号。三者均为十进制字符串。以下为 `objects` 示例。

```json
{
  "status": "ok",
  "message": "可见点云包围盒",
  "frame_seq": 4,
  "runtime": { "generation": "4000000000000000001", "sequence": "11" },
  "items": [
    { "id": 42, "object_id": "42", "center": [0.2, 0.1, 0.05], "size": [0.04, 0.05, 0.06], "point_count": 120 }
  ]
}
```

`frame_seq` 仅在本次预览订阅内递增。数字 `id` 用于显示，必须是正安全整数且与 `object_id` 一致。仅 `ok` 可含框。匹配成功但当前无物体时，`empty` 和 `no_table` 仍带观测代次与序号。匹配失败时 `status` 为 `error`，`items` 为空且不附带 `runtime`。桌面端拒绝将缺乏有效观测身份的框叠加在 Runtime 点云上。

# Jetson 上的 FastSAM 桌面检测

Robot View 使用兼容 Bridge 时，可用 [FastSAM-s](https://docs.ultralytics.com/models/fast-sam/) 从腕相机的 RGB 图像分割物体。每个掩膜只用同一帧的对齐深度、相机内参和采集时刻 TF 计算三维框。推理在 Jetson 本地完成，Mac 无需安装模型。Runtime Gateway 使用另一套感知节点，不读取该引擎。

## 确认运行条件

Bridge 需要 PCL、OpenCV、CUDA Toolkit 和 TensorRT 10 的开发包。构建日志应包含 `FastSAM inference enabled with TensorRT 10`。CMake 选项 `EASY_DEBUG_FASTSAM` 默认开启自动探测，可显式关闭。原有 `object_cuda` 只控制几何模式的聚类。

权重和引擎独立于代码和部署包。只使用可信的权重和本机生成的引擎。TensorRT 反序列化会加载可执行内容。请核对[模型来源和许可](https://github.com/ultralytics/ultralytics)及部署环境。不要在 Jetson 之间直接复用不同软件或硬件环境构建的引擎。

## 从权重生成引擎

下例在开发机的独立目录使用 Python 3.11 和 uv 导出。使用固定权重和静态输入，不在模型内增加 NMS。替换 SSH 主机别名为实际 Jetson。

```bash
set -e
uv venv --python 3.11 .venv
uv pip install --python .venv/bin/python 'ultralytics==8.4.251' onnx onnxslim onnxruntime
curl -fL https://github.com/ultralytics/assets/releases/download/v8.3.0/FastSAM-s.pt -o FastSAM-s.pt
echo 'c9f78716a81c7aff0d608ccc73e1b82ab3aaad86005049f6a92106a0be6d0844  FastSAM-s.pt' | shasum -a 256 -c -
.venv/bin/python -c 'from ultralytics import FastSAM; FastSAM("FastSAM-s.pt").export(format="onnx", imgsz=512, opset=17, simplify=True, dynamic=False, half=False, nms=False, device="cpu", batch=1)'
ssh jetson 'mkdir -p -m 700 ~/.local/share/easy_debug_bridge'
scp FastSAM-s.onnx jetson:.local/share/easy_debug_bridge/
```

在目标 Jetson 执行以下命令。推理内部使用 FP16，输入输出保持 FP32。仅在生成成功后替换引擎。已有现场引擎时先单独备份。

```bash
set -e
cd ~/.local/share/easy_debug_bridge
/usr/src/tensorrt/bin/trtexec --onnx=FastSAM-s.onnx --saveEngine=fastsam-s.new \
  --fp16 --memPoolSize=workspace:512 --builderOptimizationLevel=2 --skipInference
mv fastsam-s.new fastsam-s.engine
```

Bridge 按形状校验单张正方形 NCHW 输入以及单类分割的两个原始输出。512 输入对应 `[1,3,512,512]`、`[1,37,5376]` 和 `[1,32,128,128]`。动态形状、其他类别数和内置 NMS 输出均不兼容。

## 启用、验证与回退

1. 使用[部署脚本](./connect)安装带 TensorRT 支持的 Bridge。启动配置沿用现场的 ROS 域和话题。模型文件在安装树外，不随 Bridge 同步。
2. `object_detection.json` 的 `fastsam_engine` 默认为 `"auto"`。开启三维框时检查运行 Bridge 用户的 `~/.local/share/easy_debug_bridge/fastsam-s.engine`。不存在时使用原有几何检测。也可填写可信引擎的绝对路径。空字符串或旧配置缺少该字段时只启用几何检测。
3. 重新订阅并查看 Bridge 日志。首次成功执行 FastSAM 后出现 `[RGBD] FastSAM TensorRT + aligned depth`。冷启动可能有短暂检测超时。多个会话共享引擎，最后一次订阅和在途检测结束后释放资源。
4. 指定路径无效或发现引擎但构建缺少 TensorRT 时拒绝检测订阅。引擎不兼容、输入格式错误、推理超时或失败时，当前帧没有可用目标。检查 `objects.message` 和日志。恢复几何检测可将字段设为空字符串，或在自动模式下移走引擎，再重新订阅。

## 如何理解三维框

FastSAM 接收 RGB8 或 BGR8 图像。配置中的 `fastsam_confidence` 为 0 到 1 之间的最低分割分数，默认只保留高于 0.85 的实例。降低阈值会产生更多候选，包括背景和单独的侧面。此分数与选中目标的身份跟踪置信度互相独立。经等比缩放与补边、置信度筛选、非极大值抑制及原型掩膜解码后，将实例映射回原图。Bridge 用 RANSAC 核验桌面，在每个掩膜中筛选有深度支持的连通表面，并检查桌面邻域、体素点数和物理尺寸。紧贴画面边缘的掩膜会被剔除。主连通区域至少要覆盖 40% 的采样掩膜和 70% 的离桌有效点。XY 范围使用局部深度一致的实测轮廓，Z 上界剔除最高 2% 的有效样本。缺失深度、裁切、反光、遮挡、背景设备和同一物体的多个可见面都可能造成漏检或误检。三维框只代表当前可见部分，不能代替尺寸测量或碰撞模型。

[编号及视觉抓取](./basic-features#点击选择抓取候选与分段视觉-pick)仍要求连续观测、目标身份与几何核验。复选框灰色时请查看候选说明。只有现场确认相机外参、夹爪开度、TCP、桌面和 MoveIt 障碍物后，才能按现场配置完成抓取核验。安装模型不会写入任何标定或安全确认。

# 内网直连与 QUIC 彩色点云预览

## 可靠预览直连

macOS 原生客户端在可信内网默认请求明文 WebSocket 预览。图像、RGBD、三维框与跟踪数据可直接从 Jetson 到 Mac，无需 SSH 逐帧加密。仅限可信网络，链路上的设备可能读取图像。原生端验证每帧的 HMAC-SHA256 和连续序号，密钥仅在初始 SSH 握手中交换。校验失败、乱序和重放会使直连断开。在不可信网络请取消「高级 → 内网直连预览（明文）」并重新连接。

桌面启动的 Bridge 通过 SSH 会话取得本次单个 IPv4 地址对。独立启动时用 `REBOTARM_LAN_BIND`、`REBOTARM_LAN_PEER` 指定 Jetson 与 Mac 地址。两端限 RFC 1918 或 IPv4 链路本地地址，也可在两端使用 127.0.0.1 做本机测试。Bridge 仅在隧道内的读取端通过绑定后，按需开启一次性端口，限定对端地址并检查单次令牌。预览不提供指令入口。控制、资源、会话密钥经 SSH 传输。未配置、旧版 Bridge 或直连失败时使用原有隧道。Terminal 显示已协商的直连路径。

## 可选 QUIC

Robot View 可以把普通 RGBD 预览从 SSH 隧道移到有身份校验的 UDP 链路。Mac 仍使用原始 RGB 与对齐深度、内参和采集时刻的 TF 来重建点云。Jetson 端只增加预览传输适配器。没有桌面订阅时不会为这条链路编码图像。

该功能默认关闭，需要 **Jetson 端允许** 和 **桌面连接配置勾选** 两项条件。浏览器预览、旧桌面、旧 Bridge 仍可使用原有 WebSocket。只支持直接可达的内网 IPv4。SSH 跳板、端口代理和 NAT 环境应先保留原有传输。

| 内容 | 实际链路 |
|---|---|
| 普通 RGBD，带当前订阅令牌且完整帧不超过 8 MiB | 协商成功后使用 QUIC Datagram |
| 开启「物体三维框」的可选目标、RGB 跟踪帧、TF 失败 | 可靠预览 WebSocket |
| Image Topic、未带令牌或超出 QUIC 上限的 RGBD | 可靠预览 WebSocket |
| 运动请求、停止、任务查询与结果 | SSH 隧道中的控制 WebSocket |
| 资源文件 | 现有资源通道 |

预览通道没有运动指令入口，图像心跳不会延长控制租约。QUIC 发送入队不会更新抓取种子。启用目标选择时，即便 QUIC 已连接，仍须由原来的可靠预览通道完成同帧发送及目标核验。

## Jetson 安装

以下步骤适用于 Ubuntu 22.04 arm64、ROS 2 Humble、OpenSSL 3 和已具备 Bridge 构建环境的 Jetson。先确保有 `libssl-dev`、`libzstd-dev`、`curl` 和 `dpkg-deb`。桌面端使用 Quinn 与 rustls，Jetson 端是 C++ 与 MsQuic，无需安装 Rust。

从 Desk 仓库根目录执行一次。脚本下载 Microsoft 的 [MsQuic v2.6.5](https://github.com/microsoft/msquic/releases/tag/v2.6.5) 头文件和 Ubuntu arm64 库，分别校验固定 SHA-256，并解包到当前用户的新目录。脚本拒绝覆盖已存在的目录。

```bash
ssh damiao-local 'bash -s -- "$HOME/.local/opt/msquic-2.6.5"' < scripts/prepare-quic.sh
npm run generate:bridge-build-id
npm run deploy:bridge -- --host damiao-local --dry-run
npm run deploy:bridge -- --host damiao-local --backup --skip-build --skip-verify
```

首次部署且远端还没有 package 时，去掉最后一条命令中的 `--backup`。分开执行构建，显式传入 SDK 目录。已有运行时 overlay 需要按实际目录在构建前加载。

```bash
ssh damiao-local 'bash -s' <<'REMOTE'
set -e
source /opt/ros/humble/setup.bash
source "$HOME/Project/rebotarm-ros2-stack/install/setup.bash"
cd "$HOME/easy_debug_bridge"
CMAKE_BUILD_PARALLEL_LEVEL=1 MAKEFLAGS=-j1 colcon build --symlink-install \
  --packages-select easy_debug_bridge --cmake-clean-first --cmake-args -DCMAKE_BUILD_TYPE=Release \
  -DREBOTARM_MSQUIC_ROOT="$HOME/.local/opt/msquic-2.6.5"
REMOTE
```

同步到已有工作区后，保留 `--cmake-clean-first`。同步会保留源码修改时间，旧的目标文件可能比新传入的源码时间更晚。混用不同版本的压缩编码时，接收端会丢弃 CRC 不匹配的整帧。

运行中的二进制不会随构建自动替换。SDK 的 `lib` 路径记录在二进制中，启用该选项的安装需保留此目录。若希望移除依赖，在删除 SDK 前使用 `-DREBOTARM_MSQUIC_ROOT=` 重新构建并核验新的安装。相同的 Bridge 源码构建号可能具有不同的可选库，实际能力以连接日志为准。

## 授权与连接

**桌面管理的 Bridge** 在 Jetson 用户主目录创建名为 `.rebotarm-allow-quic-preview` 的空文件，权限为 0600。文件与主目录须归该用户所有，不能是符号链接，且主目录不可被同组或其他用户写入。下例只新建文件。

```bash
ssh damiao-local 'umask 077; set -C; : > "$HOME/.rebotarm-allow-quic-preview"'
```

桌面自动启动 Bridge 时，从已认证的 SSH 会话读取两端地址。不会运行标记文件中的内容。删除该标记后，下次由桌面启动的 Bridge 将不再提供 QUIC。运行期间若只需关闭 QUIC，可在桌面取消勾选并重新连接。在有运动任务时不要为了切换预览而重启服务。

**独立管理的 Bridge** 使用环境变量明确配置允许的单个 IPv4 地址对，`REBOTARM_QUIC_BIND` 为 Jetson 的接口地址，`REBOTARM_QUIC_PEER` 为 Mac 地址。仅接受 RFC 1918、IPv4 link-local 或本机 127.0.0.1。不要填写通配地址。独立管理模式需在桌面关闭自动启动 Bridge。没有设置地址对时继续使用 WebSocket。

在 Mac 的连接配置中勾选「QUIC 预览（实验性）」并重新连接。Terminal 的 Camera 日志会显示协商结果。Jetson 只有在 SSH 中的预览握手通过会话密钥校验、且桌面主动请求 QUIC 后，才会在所选地址上为该读取端分配临时 UDP 端口。若防火墙不允许直接 UDP，保留默认 WebSocket 即可。控制 WebSocket 仍只监听 127.0.0.1。

## 协议与失效处理

- 原生读取端在现有 `/preview/{preview_key}` 升级请求上附带 `X-Rebotarm-Preview: qd1`。仅在可用时，`preview_attached` 回应包含私有字段 `quic.endpoint`、`quic.cert` 和 `quic.secret`。证书为十六进制 DER，绑定值为一次连接专属的 32 字节随机数，以十六进制表示。三者均由 Rust 消费，不发送到 WebView。
- QUIC 使用 TLS 1.3，ALPN 为 `rebotarm-rgbd-v1`，以 SSH 中收到的证书作为唯一信任来源，并逐字节核对对端证书。禁止迁移和早期授权。无 QUIC Stream 业务接口。客户端仅发 40 字节的数据报，内含绑定值和本机单调时间。服务端验证后回应 `RQA1`、回显时间、服务端单调时间和累计尝试帧数。三个整数均为 64 位大端，时间单位是微秒。
- 帧体保留完整的 RCD1。先对全帧做间隔 6 字节的模 256 差分，再用 Zstandard 级别 1 无损压缩。6 字节对应两个 RGB8 像素或三个 16 位深度样本。压缩未变小时直接分块原文。解压和恢复后核对 CRC32 以及内层长度、操作名、令牌、序号和帧龄。不接受含 `objects` 或 `request_id` 的数据报。
- 发送端复用 Zstd 上下文、帧缓冲、分片描述符和 XOR 校验缓冲。每个数据报的头部和载荷通过两个缓冲区交给 MsQuic。收到发送完成或取消通知后才允许复用。应用层预先准备整帧，服务端将 IPv4 MTU 固定在 1248，桌面使用 20 字节的 QUIC 连接 ID，让完整分块在 MsQuic 2.6.5 上满足批量发送的填充条件。网络层能否合并发送取决于实际路径及 MsQuic 支持。
- 每个数据报最多承载 1100 字节分块，每 12 个数据块附一块 XOR 校验。尾组也附校验。任一组丢失一块数据时，可用其余数据和校验恢复。恢复失败不会输出局部图像。发送端发现上帧积压时跳过新帧并降低发送频率，之后逐步提高。接收端最多保留三个未完成帧，重新处理数据包时淘汰超过 200 ms 的组，完成新帧后丢弃更早的所有帧。
- 协商路径的 RCD1 和文本失败事件共用递增的 `preview_sequence`。这样先收到的 TF 失败或新订阅数据不会被迟到的数据报覆盖。接收端依据心跳回显估算本段传递耗时上界，计入原生接收队列时间，保留现有 500 ms 源帧可用期限。该值包含网络、重组和解压开销，不能当作精确单向延迟。
- UDP 握手最长 1.5 秒。每 200 ms 发送一次绑定心跳。连续超过 1 秒未收到应答，或发送计数持续前进却无法接收有效帧时，关闭这次预览连接，重新绑定现有控制会话的可靠 WebSocket。空闲没有图像也没有发送尝试时，无需切换。恢复只影响预览，不重发任何任务。当前会话不反复试探 UDP。断开预览使证书和授权随之失效。

### RQD1 数据报

所有多字节整数均为无符号大端。

| 偏移 | 内容 |
|---|---|
| 0–3 | ASCII `RQD1` |
| 4–11 | 帧序号，与 `preview_sequence` 一致 |
| 12–19 | 压缩前服务端单调时间，微秒 |
| 20–23 | 编码后的总字节数 |
| 24–27 | 原始 RCD1 总字节数 |
| 28–31 | 原始 RCD1 CRC32 |
| 32–33 | 从 0 开始的数据块编号。校验块使用组首编号 |
| 34 | 0 原文，1 差分与 Zstandard |
| 35 | 0 数据，1 XOR 校验 |
| 36 起 | 块内容。尾部短块仅在计算校验时右侧补零 |

## 隔离验证

`cargo test --manifest-path src-tauri/Cargo.toml --lib quic` 覆盖证书不匹配、真实本机 QUIC 握手、重排与丢包、坏帧、陈旧帧、超时和回退。另有一个只读探针，固定订阅隔离测试使用的 `/clock_test/*`，不会发出运动请求。

以下命令假设已经按前面的步骤将独立测试工作区 `~/easy_debug_bridge_422_quic` 构建在 Jetson，端口 8942 和本机 18942 均空闲。**测试脚本只允许在隔离域 209 启动，不能用于主工作区或生产域。** 在 Mac 上从仓库根目录构建，然后通过 SSH 启动临时模拟反馈和测试 Bridge。示例约 120 秒后自动结束。

```bash
cargo build --release --manifest-path src-tauri/Cargo.toml --example preview_probe
ssh -o ExitOnForwardFailure=yes -L 127.0.0.1:18942:127.0.0.1:8942 damiao-local '
  set -e
  cd ~/easy_debug_bridge_422_quic
  source /opt/ros/humble/setup.bash
  source ~/Project/rebotarm-ros2-stack/install/setup.bash
  source install/setup.bash
  export ROS_LOCALHOST_ONLY=1 ROS_DOMAIN_ID=209 PYTHONDONTWRITEBYTECODE=1
  export REBOTARM_QUIC_BIND=$(echo "$SSH_CONNECTION" | cut -d " " -f 3)
  export REBOTARM_QUIC_PEER=$(echo "$SSH_CONNECTION" | cut -d " " -f 1)
  python3 - 120
' < scripts/quic-preview-fixture.py > jetson-samples.csv
```

在另一终端等到模拟反馈持续产出后依次执行。

```bash
src-tauri/target/release/examples/preview_probe 18942 ws 30 > ws.json
src-tauri/target/release/examples/preview_probe 18942 quic 30 > quic.json
```

探针还支持 `lan` 和 `lan-quic`。测试这两种路径前，在隔离 Bridge 的环境中分别设置 `REBOTARM_LAN_BIND="$REBOTARM_QUIC_BIND"` 与 `REBOTARM_LAN_PEER="$REBOTARM_QUIC_PEER"`。探针要求指定通道真实建立，回退不计为该通道成功。

两次运行都先预热 3 秒。比较有效帧率、帧间隔、Bridge 源帧龄和应用层负载。负载统计包括 QUIC 分块头和校验块，直连 WebSocket 的统计含 41 字节认证前缀，排除 TLS、SSH、IP 和链路头。尝试数来自最后一次心跳，可能和测量窗口相差一个心跳周期。CSV 从第三行开始记录系统时间、累计 CPU 秒、RSS 页数与模拟相机帧数。

已在独立观察域准备连续的只读腕部相机镜像时，可以给探针追加 `--wrist-mirror`。此选项要求 Gateway 模式和默认腕部 Topic，检查 320 × 200 的 RGB8 与 16 位深度、时间严格递增、配对差不超过 50 ms、采集时刻 TF 和帧龄。不保存图像。普通模式仍要求模拟 RGB 与深度时间戳完全相同。探针直接计量指定通道，验证失败会退出，桌面应用才会自动回退。

默认使用带噪声的合成画面。仅用于压测时可在上述远端命令中加入 `export REBOTARM_PROBE_NOISE=1` 生成不可压缩噪声。只有显式指定 `export REBOTARM_PROBE_SAMPLE=1` 才会向已运行的本机 8765 Bridge 请求一张 Gemini 305 光学坐标系的 RGBD 帧，在内存中作为测试纹理重复发布。重放修改一个颜色字节，使用模拟时间戳、内参与 TF，不能用来评估标定、相机端到端延迟或真实抓取。探针不保存像素或连接密钥。

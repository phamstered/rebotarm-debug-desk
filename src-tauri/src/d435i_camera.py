"""External D435i launcher. Desktop serializes starts with arm-mode.lock."""
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import uuid

LAUNCH = ['/opt/ros/humble/bin/ros2', 'launch', 'rebotarm_gazebo', 'external_d435i.launch.py']
NODE = '/cameras/external/d435i'
TOPICS = (NODE + '/color/image_raw', NODE + '/aligned_depth_to_color/image_raw')
OPTICAL = 'd435i_color_optical_frame'


def identity(pid):
    """Refuse PID reuse, foreign ROS domains, and launchers with other arguments."""
    if type(pid) is not int or pid <= 1:
        raise ValueError('外置 D435i PID 无效')
    path = Path('/proc') / str(pid)
    try:
        fields = (path / 'stat').read_text().rsplit(') ', 1)[1].split()
        if fields[0] == 'Z':
            return None
        args = (path / 'cmdline').read_bytes().rstrip(b'\0').split(b'\0')
        env = (path / 'environ').read_bytes().split(b'\0')
        domain = os.environ.get('ROS_DOMAIN_ID', '0')
        if (args[-4:] != [os.fsencode(s) for s in LAUNCH] or int(fields[2]) != pid
                or path.stat().st_uid != os.getuid() or os.fsencode('ROS_DOMAIN_ID=' + domain) not in env):
            return None
        return dict(pid=pid, start=fields[19], domain=domain, uid=os.getuid())
    except (FileNotFoundError, ProcessLookupError, PermissionError):
        return None


def owner(record):
    if not record.exists():
        return None
    saved = json.loads(record.read_text())
    if not isinstance(saved, dict):
        raise ValueError('外置 D435i 进程记录无效，未停止现有进程')
    current = identity(saved.get('pid'))
    return current if current == saved else None


def stop_owned(record, saved):
    # Pin this process across the final identity check. Signal only ros2 launch,
    # which handles child shutdown. Never signal a group or a name pattern.
    pid = saved['pid']
    fd = os.pidfd_open(pid)
    try:
        if owner(record) != saved:
            raise RuntimeError('外置 D435i 启动器身份变化，已取消重启')
        signal.pidfd_send_signal(fd, signal.SIGINT)
    finally:
        os.close(fd)
    end = time.monotonic() + 10
    while time.monotonic() < end:
        try:
            os.killpg(pid, 0)
        except ProcessLookupError:
            record.unlink()
            return
        time.sleep(.1)
    raise RuntimeError('外置 D435i 进程尚未退出，保留现场且不重复启动')


def preflight():
    from ament_index_python.packages import get_package_share_directory
    for package, launch in ((LAUNCH[2], LAUNCH[3]), ('realsense2_camera', 'rs_launch.py')):
        if not (Path(get_package_share_directory(package)) / 'launch' / launch).is_file():
            raise RuntimeError(f'缺少 {package}/launch/{launch}，请在 Jetson 安装驱动并更新 ROS 栈')
    usb = subprocess.run(['lsusb'], capture_output=True, text=True, timeout=4, check=True)
    count = sum('8086:0b3a' in line.lower().split() for line in usb.stdout.splitlines())
    if not count:
        raise RuntimeError('未检测到外置 RealSense D435i USB 8086:0b3a')
    if count > 1:
        raise RuntimeError('检测到多台 D435i，请在终端指定 serial_no 启动外置相机')


def launch(record):
    log = record.with_suffix('.log')
    if log.exists():
        history = log.parent / 'history'
        history.mkdir(exist_ok=True)
        log.rename(history / f'{log.name}.{uuid.uuid4().hex}')
    with log.open('xb') as output:
        process = subprocess.Popen(LAUNCH, stdin=subprocess.DEVNULL, stdout=output,
                                   stderr=subprocess.STDOUT, start_new_session=True)
    current = identity(process.pid)
    if not current:
        raise RuntimeError('无法核验外置 D435i 启动器，请查看 arm-d435i.log')
    with tempfile.NamedTemporaryFile('w', dir=record.parent, delete=False) as tmp:
        json.dump(current, tmp)
    os.replace(tmp.name, record)
    return process


def graph(node):
    cameras = sum(name == 'd435i' and ns == '/cameras/external'
                  for name, ns in node.get_node_names_and_namespaces())
    if cameras > 1:
        raise RuntimeError('发现多个外置 D435i 节点，拒绝重复启动')
    counts = []
    pending = False
    for topic in TOPICS:
        pubs = node.get_publishers_info_by_topic(topic)
        # Fast DDS can discover an endpoint before its ROS node metadata.
        # An unresolved writer is neither a free topic nor a verified camera.
        for pub in pubs:
            if pub.node_name == '_NODE_NAME_UNKNOWN_' or pub.node_namespace == '_NODE_NAMESPACE_UNKNOWN_':
                pending = True
            elif f'{pub.node_namespace}/{pub.node_name}' != NODE:
                raise RuntimeError(f'外置 D435i 话题发布者冲突，未接管 {topic}')
        if len(pubs) > 1:
            raise RuntimeError(f'外置 D435i 话题发布者冲突，未接管 {topic}')
        counts.append(len(pubs))
    return None if pending else (cameras, counts)


def restart(record, node, ros):
    from rclpy.qos import qos_profile_sensor_data
    from sensor_msgs.msg import Image
    end = time.monotonic() + 3
    while time.monotonic() < end:
        ros.spin_once(node, timeout_sec=.1)
    state = graph(node)
    while state is None and time.monotonic() < end + 2:
        ros.spin_once(node, timeout_sec=.1)
        state = graph(node)
    if state is None:
        raise RuntimeError('外置 D435i 发布者身份尚未确认，未更改现有进程')
    saved = owner(record)
    if saved:
        stop_owned(record, saved)
        end = time.monotonic() + 3
        while time.monotonic() < end:
            ros.spin_once(node, timeout_sec=.1)
            state = graph(node)
            if state == (0, [0, 0]):
                break
    if state != (0, [0, 0]):
        raise RuntimeError('外置 D435i 正在由其他进程发布，请在原终端管理')
    stamps = {}
    def image(topic, msg):
        if msg.header.frame_id == OPTICAL and msg.width and msg.height and len(msg.data):
            stamps[topic] = msg.header.stamp.sec * 10**9 + msg.header.stamp.nanosec
    for topic in TOPICS:
        node.create_subscription(Image, topic, lambda msg, key=topic: image(key, msg), qos_profile_sensor_data)
    process = launch(record)
    end = time.monotonic() + 15
    while time.monotonic() < end:
        ros.spin_once(node, timeout_sec=.1)
        if process.poll() is not None:
            raise RuntimeError('外置 D435i 启动器提前退出，请查看 arm-d435i.log')
        now = node.get_clock().now().nanoseconds
        if (len(stamps) == 2 and all(0 <= now - stamp < 10**9 for stamp in stamps.values())
                and graph(node) == (1, [1, 1])):
            return process.pid
    raise RuntimeError(f'外置 D435i 未收到 {OPTICAL} 的新鲜 RGB 和对齐深度，请查看 arm-d435i.log')


def main(action):
    record = Path.home() / '.cache/robot-console/arm-d435i.pid'
    if action == 'pid':
        print((owner(record) or {}).get('pid', 0))
        return
    if action != 'start':
        raise ValueError('不支持的外置相机操作')
    preflight()
    import rclpy
    rclpy.init()
    node = rclpy.create_node('desk_d435i_probe')
    try:
        pid = restart(record, node, rclpy)
        print(f'OK|{pid}|realsense')
    finally:
        node.destroy_node()
        rclpy.shutdown()


if __name__ == '__main__':
    try:
        main(sys.argv[1])
    except Exception as error:
        print(f'D435i: {error}', file=sys.stderr)
        sys.exit(1)

"""Manual camera check/start. No controllers, motor services or command topics."""
from contextlib import ExitStack
import fcntl
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time


START_PROFILES = {'start': 'realtime', 'start_preview': 'preview', 'start_full': 'full'}
WRIST = '/cameras/left_arm/wrist'
STREAMS = {'rgb': WRIST + '/color/image_raw', 'depth': WRIST + '/aligned_depth_to_color/image_raw'}


def process_role(args):
    """Recognize ROS entry points, never an argument inside a shell/SSH command."""
    if args and Path(args[0]).name.split('.')[0] == 'python3':
        args = args[1:]
    if not args:
        return None
    program = Path(args[0]).name
    if program == 'ros2':
        wrist_launches = ('left_wrist_camera.launch.py', 'left_wrist_gemini305.launch.py',
                          'left_wrist_realsense.launch.py')
        if (len(args) > 3 and args[1:3] == ['launch', 'rebotarm_gazebo'] and args[3] in wrist_launches
                or len(args) > 2 and args[1] == 'launch' and Path(args[2]).name in wrist_launches):
            return 'camera'
        if args[1:4] == ['launch', 'microros_stm32h723_bridge', 'stm32h723_arm.launch.py']:
            return 'state' if 'state_only:=true' in args else 'relay'
        if args[1:4] == ['run', 'robot_state_publisher', 'robot_state_publisher']:
            program = 'robot_state_publisher'
    if program in ('orbbec_camera_node', 'realsense2_camera_node') and (
            '__ns:=' + WRIST in args or
            ('__ns:=/cameras/left_arm' in args and '__node:=wrist' in args)):
        return 'camera'
    if any(arg.startswith('__ns:=') and arg != '__ns:=/' for arg in args):
        return None
    if program == 'robot_state_publisher':
        return 'state'
    if program in ('stm32_state_republisher.py', 'ros2_control_node'):
        return 'relay'
    return None


def running_roles(proc=Path('/proc')):
    """Find legacy/external owners even when PID files were lost or overwritten."""
    roles = set()
    for entry in proc.iterdir():
        if not entry.name.isdigit():
            continue
        try:
            raw = (entry / 'cmdline').read_bytes().rstrip(b'\0')
            role = process_role(os.fsdecode(raw).split('\0')) if raw else None
            if not role:
                continue
            # USB is exclusive across domains. TF/JointState only serve our domain.
            if role != 'camera':
                env = (entry / 'environ').read_bytes().split(b'\0')
                domain = next((item.split(b'=', 1)[1] for item in env
                               if item.startswith(b'ROS_DOMAIN_ID=')), b'0')
                if domain != os.fsencode(os.environ.get('ROS_DOMAIN_ID', '0')):
                    continue
            roles.add(role)
        except (FileNotFoundError, ProcessLookupError, PermissionError):
            continue
    return roles


def camera_command(selected):
    if selected == 'realtime':
        from ament_index_python.packages import get_package_share_directory
        directory = Path(get_package_share_directory('rebotarm_gazebo')) / 'launch'
        if not all('realtime' in (directory / name).read_text()
                   for name in ('left_wrist_camera.launch.py', 'left_wrist_gemini305.launch.py')):
            raise RuntimeError('Jetson 暂未安装 640 × 480 实时档，请更新 rebotarm_gazebo 或选择预览 / 全幅')
    return ['ros2', 'launch', 'rebotarm_gazebo', 'left_wrist_camera.launch.py',
            'camera_backend:=gemini305', 'gemini_profile:=' + selected]


def state_command(cache, has_relay):
    if not has_relay:
        return ['ros2', 'launch', 'microros_stm32h723_bridge', 'stm32h723_arm.launch.py',
                'state_only:=true', 'enable_gripper:=false']
    # Keep the existing joint producer. Only add the missing RSP.
    from ament_index_python.packages import get_package_share_directory
    import yaml
    urdf = (Path(get_package_share_directory('rebotarm_gazebo')) / 'urdf/rebotarm.urdf').read_text()
    params = cache / 'camera-rsp.yaml'
    params.write_text(yaml.safe_dump({'robot_state_publisher': {'ros__parameters': {
        'robot_description': urdf, 'publish_frequency': 20.0}}}))
    return ['ros2', 'run', 'robot_state_publisher', 'robot_state_publisher', '--ros-args',
            '--params-file', str(params), '-r', '/joint_states:=/stm32/joint_states']


def launch_once(cache, stem, command):
    # Separate from the short request and arm locks. Only this launch process
    # inherits its owner lock, which the kernel releases when the process exits.
    with (cache / (stem + '.owner.lock')).open('a') as owner:
        try:
            fcntl.flock(owner, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return None
        args = command()
        with (cache / (stem + '.log')).open('a') as log:
            process = subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=log,
                                       stderr=subprocess.STDOUT, start_new_session=True,
                                       pass_fds=(owner.fileno(),))
        with tempfile.NamedTemporaryFile('w', dir=cache, delete=False) as record:
            record.write(str(process.pid) + '\n')
        os.replace(record.name, cache / (stem + '.pid'))
        return process


def main(action):
    with ExitStack() as stack:
        return run(action, stack)


def run(action, stack):
    if action != 'check' and action not in START_PROFILES:
        raise ValueError('Unknown camera action')
    import rclpy
    from sensor_msgs.msg import Image
    from rclpy.qos import qos_profile_sensor_data
    from tf2_ros import Buffer, TransformListener
    cache = Path.home() / '.cache/robot-console'
    cache.mkdir(parents=True, exist_ok=True)
    lock = stack.enter_context((cache / 'gemini-camera.lock').open('a'))
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if action in START_PROFILES:
            arm_lock = stack.enter_context((cache / 'arm-mode.lock').open('a'))
            fcntl.flock(arm_lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        raise RuntimeError('相机或控制操作正在进行，未重复启动。请稍后检查状态。')
    usb = subprocess.run(['lsusb'], capture_output=True, text=True, timeout=4)
    present = '2bc5:0840' in usb.stdout.lower()
    rclpy.init()
    stack.callback(rclpy.shutdown)
    node = rclpy.create_node('desk_gemini_camera_check')
    stack.callback(node.destroy_node)
    buffer = Buffer()
    listener = TransformListener(buffer, node)
    frames = {}
    def image(key, msg):
        frames[key] = (time.monotonic(), msg.width, msg.height, msg.header.frame_id)
    subs = [node.create_subscription(Image, topic,
            lambda msg, key=key: image(key, msg), qos_profile_sensor_data)
            for key, topic in STREAMS.items()]
    optical = 'gemini305_left_wrist_color_optical_frame'
    def tf_ready():
        try:
            transform = buffer.lookup_transform('base_link', optical, rclpy.time.Time())
            stamp = transform.header.stamp
            age = (node.get_clock().now().nanoseconds - stamp.sec*10**9-stamp.nanosec)/1e9
            return 0 <= age < 1.0
        except Exception:
            return False
    def spin(seconds):
        end = time.monotonic()+seconds
        while time.monotonic() < end:
            rclpy.spin_once(node, timeout_sec=.05)
    def fresh(frame):
        return bool(frame and time.monotonic()-frame[0] < 1 and frame[3] == optical)
    spin(2)
    driver = state = None
    if action in START_PROFILES:
        if not present:
            raise RuntimeError('未检测到 Gemini 305 USB 2bc5:0840')
        roles = running_roles()
        names = set(node.get_node_names())
        # A driver owns the shared wrist namespace even if its images are stale.
        # Never restart or compete with an existing camera implicitly.
        wrist_seen = ('camera' in roles or bool(frames) or
                      any(ns == WRIST or ns.startswith(WRIST + '/') or ns + '/' + name == WRIST
                          for name, ns in node.get_node_names_and_namespaces()) or
                      any(node.count_publishers(topic) for topic in STREAMS.values()))
        if not wrist_seen:
            driver = launch_once(cache, 'arm-realsense', lambda: camera_command(START_PROFILES[action]))
        if 'state' not in roles and 'robot_state_publisher' not in names and not tf_ready():
            producers = {'robot_feedback_republisher', 'stm32_state_republisher', 'controller_manager'}
            has_relay = 'relay' in roles or bool(names & producers)
            state = launch_once(cache, 'camera-state', lambda: state_command(cache, has_relay))
        end = time.monotonic()+15
        while time.monotonic() < end:
            spin(.1)
            for process, log in ((driver, 'arm-realsense.log'), (state, 'camera-state.log')):
                if process is not None and process.poll() is not None:
                    raise RuntimeError(f'启动进程已退出（{process.returncode}），请检查 {log} 后重试')
            if tf_ready() and all(fresh(frames.get(k)) for k in STREAMS):
                break
    rgb = frames.get('rgb'); depth = frames.get('depth')
    rgb_ready = fresh(rgb)
    result = dict(usbPresent=present, rgbReady=rgb_ready,
                  depthReady=fresh(depth), tfReady=tf_ready(),
                  resolution=f'{rgb[1]} × {rgb[2]}' if rgb_ready else '',
                  message='Gemini 305 状态检查完成')
    result['ok'] = all(result[k] for k in ('usbPresent','rgbReady','depthReady','tfReady'))
    if not result['tfReady']:
        result['message'] = 'base_link 到 Gemini 光学帧无新鲜 TF；检查机器人描述、标定挂载与 JointState。详见 camera-state.log'
    elif not result['ok']:
        result['message'] = 'Gemini USB/图像未就绪；现有驱动未被自动重启，详见 arm-realsense.log'
    if action in START_PROFILES:
        summary = '已提交腕部相机启动请求' if driver else '已保留现有腕部相机，未切换档位'
        result['message'] = summary + '。' + result['message']
    return result


if __name__ == '__main__':
    try:
        print(json.dumps(main(sys.argv[1]), ensure_ascii=False))
    except Exception as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)

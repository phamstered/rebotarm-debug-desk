"""Manual camera check/start. No controllers, motor services or command topics."""
from contextlib import ExitStack
import fcntl
import json
import os
from pathlib import Path
import subprocess
import sys
import time


START_PROFILES = {'start': 'realtime', 'start_preview': 'preview', 'start_full': 'full'}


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
    lock = stack.enter_context((cache / 'gemini-camera.lock').open('w'))
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    if action in START_PROFILES:
        arm_lock = stack.enter_context((cache / 'arm-mode.lock').open('w'))
        fcntl.flock(arm_lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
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
    subs = [node.create_subscription(Image, '/cameras/left_arm/wrist/'+topic,
            lambda msg, key=key: image(key, msg), qos_profile_sensor_data)
            for key, topic in [('rgb', 'color/image_raw'), ('depth', 'aligned_depth_to_color/image_raw')]]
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
    def launch(args, stem):
        log = (cache/(stem+'.log')).open('a')
        process = subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=log,
                                   stderr=subprocess.STDOUT, start_new_session=True)
        (cache/(stem+'.pid')).write_text(str(process.pid)+'\n')
        log.close()
    spin(2)
    if action in START_PROFILES:
        if not present:
            raise RuntimeError('未检测到 Gemini 305 USB 2bc5:0840')
        names = set(node.get_node_names())
        # A driver owns the shared wrist namespace even if its images are stale.
        # Never restart or compete with an existing camera implicitly.
        camera_nodes = [name for name, ns in node.get_node_names_and_namespaces()
                        if ns.startswith('/cameras/left_arm/wrist')]
        if not camera_nodes:
            selected = START_PROFILES[action]
            if selected == 'realtime':
                from ament_index_python.packages import get_package_share_directory
                directory = Path(get_package_share_directory('rebotarm_gazebo')) / 'launch'
                if not all('realtime' in (directory / name).read_text()
                           for name in ('left_wrist_camera.launch.py', 'left_wrist_gemini305.launch.py')):
                    raise RuntimeError('Jetson 暂未安装 640 × 480 实时档，请更新 rebotarm_gazebo 或选择预览 / 全幅')
            launch(['ros2','launch','rebotarm_gazebo','left_wrist_camera.launch.py',
                    'camera_backend:=gemini305', 'gemini_profile:=' + selected], 'arm-realsense')
        if 'robot_state_publisher' not in names:
            if names.intersection({'robot_feedback_republisher', 'stm32_state_republisher', 'controller_manager'}):
                # Existing joint producers must remain single-owner. Start only RSP.
                from ament_index_python.packages import get_package_share_directory
                import yaml
                urdf = (Path(get_package_share_directory('rebotarm_gazebo'))/'urdf/rebotarm.urdf').read_text()
                params = cache/'camera-rsp.yaml'
                params.write_text(yaml.safe_dump({'robot_state_publisher': {'ros__parameters': {
                    'robot_description': urdf, 'publish_frequency':20.0}}}))
                launch(['ros2','run','robot_state_publisher','robot_state_publisher','--ros-args',
                        '--params-file',str(params),'-r','/joint_states:=/stm32/joint_states'], 'camera-state')
            else:
                launch(['ros2','launch','microros_stm32h723_bridge','stm32h723_arm.launch.py',
                        'state_only:=true','enable_gripper:=false'], 'camera-state')
        end = time.monotonic()+15
        while time.monotonic() < end:
            spin(.1)
            if tf_ready() and all(k in frames and time.monotonic()-frames[k][0]<1 for k in ('rgb','depth')):
                break
    now = time.monotonic()
    rgb = frames.get('rgb'); depth = frames.get('depth')
    result = dict(usbPresent=present, rgbReady=bool(rgb and now-rgb[0]<1 and rgb[3]==optical),
                  depthReady=bool(depth and now-depth[0]<1 and depth[3]==optical), tfReady=tf_ready(),
                  resolution=f'{rgb[1]} × {rgb[2]}' if rgb else '',
                  message='Gemini 305 状态检查完成')
    result['ok'] = all(result[k] for k in ('usbPresent','rgbReady','depthReady','tfReady'))
    if not result['tfReady']:
        result['message'] = 'base_link 到 Gemini 光学帧无新鲜 TF；检查机器人描述、标定挂载与 JointState。详见 camera-state.log'
    elif not result['ok']:
        result['message'] = 'Gemini USB/图像未就绪；现有驱动未被自动重启，详见 arm-realsense.log'
    return result


if __name__ == '__main__':
    try:
        print(json.dumps(main(sys.argv[1]), ensure_ascii=False))
    except Exception as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)

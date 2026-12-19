import importlib.util
import os
from pathlib import Path
from types import SimpleNamespace as NS
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

spec = importlib.util.spec_from_file_location('camera', Path(__file__).parents[1]/'src/gemini_camera.py')
camera = importlib.util.module_from_spec(spec)
spec.loader.exec_module(camera)


class CameraTests(unittest.TestCase):
    def run_camera(self, action, usb=True, state=True, new_driver=None, installed=True,
                   roles=(), hidden=False, publishers=0, silent=False, tf=True, exit_code=None,
                   busy_lock=None):
        node = Mock()
        node.get_node_names.return_value = ['robot_state_publisher', 'wrist'] if state else ['wrist']
        node.get_node_names_and_namespaces.return_value = [] if new_driver or hidden else [('wrist','/cameras/left_arm/wrist')]
        node.count_publishers.return_value = publishers
        node.get_clock.return_value.now.return_value.nanoseconds = 10_000_000_000
        msg = NS(width=1280,height=800,header=NS(frame_id='gemini305_left_wrist_color_optical_frame'))
        callbacks=[]
        node.create_subscription.side_effect=lambda typ,topic,callback,qos: callbacks.append(callback)
        now=[0.0]
        def tick():
            now[0]+=.02
            return now[0]
        def spin(*args, **kw):
            if silent or (new_driver and not launch.called):
                return
            for callback in callbacks: callback(msg)
        ros=NS(init=Mock(),create_node=Mock(return_value=node),spin_once=spin,shutdown=Mock(),time=NS(Time=Mock()))
        def lookup(*args):
            if not tf or (not state and not launch.called):
                raise RuntimeError('TF unavailable')
            return NS(header=NS(stamp=NS(sec=10,nanosec=0)))
        buffer=Mock();buffer.lookup_transform.side_effect=lookup
        modules={'rclpy':ros,'rclpy.qos':NS(qos_profile_sensor_data=None),'sensor_msgs':NS(),
                 'sensor_msgs.msg':NS(Image=object),'tf2_ros':NS(Buffer=Mock(return_value=buffer),TransformListener=Mock())}
        with tempfile.TemporaryDirectory() as home, patch.dict(sys.modules,modules), patch.object(Path,'home',return_value=Path(home)), \
             patch.object(camera.time,'monotonic',side_effect=tick), patch.object(camera.subprocess,'run',return_value=NS(stdout='2bc5:0840' if usb else '')), \
             patch.object(camera, 'running_roles', return_value=set(roles)), \
             patch.object(camera.subprocess,'Popen') as launch:
            launch.return_value.pid=123
            launch.return_value.poll.return_value=exit_code
            launch.return_value.returncode=exit_code
            cache = Path(home)/'.cache/robot-console'
            cache.mkdir(parents=True)
            record = cache/'arm-realsense.pid'
            record.write_text('99999\n')
            if busy_lock:
                with (cache/busy_lock).open('a') as other:
                    camera.fcntl.flock(other, camera.fcntl.LOCK_EX | camera.fcntl.LOCK_NB)
                    with self.assertRaisesRegex(RuntimeError, '未重复启动'):
                        camera.main(action)
                    launch.assert_not_called()
                    ros.init.assert_not_called()
            packages = NS(get_package_share_directory=lambda _: home)
            (Path(home)/'launch').mkdir()
            for name in ('left_wrist_camera.launch.py', 'left_wrist_gemini305.launch.py'):
                (Path(home)/'launch'/name).write_text('realtime' if installed else 'full')
            (Path(home)/'urdf').mkdir()
            (Path(home)/'urdf/rebotarm.urdf').write_text('<robot/>')
            with patch.dict(sys.modules, {'ament_index_python': NS(), 'ament_index_python.packages': packages,
                                          'yaml': NS(safe_dump=str)}):
                result=camera.main(action)
            self.assertEqual(record.read_text(), '123\n' if new_driver else '99999\n')
            if new_driver:
                self.assertEqual(launch.call_count, 1)
                self.assertEqual(launch.call_args.args[0][-2:],
                                 ['camera_backend:=gemini305', 'gemini_profile:=' + new_driver])
            elif state or 'state' in roles:
                launch.assert_not_called()
            elif 'relay' in roles:
                self.assertEqual(launch.call_count, 1)
                self.assertEqual(launch.call_args.args[0][:4],
                                 ['ros2', 'run', 'robot_state_publisher', 'robot_state_publisher'])
            else:
                self.assertEqual(launch.call_count,1)
                self.assertEqual(launch.call_args.args[0], ['ros2','launch','microros_stm32h723_bridge','stm32h723_arm.launch.py','state_only:=true','enable_gripper:=false'])
            return result

    def test_manual_check_never_starts_processes(self):
        self.assertTrue(self.run_camera('check')['ok'])

    def test_start_profiles_and_earlier_stack(self):
        for action, name in [('start','realtime'), ('start_preview','preview'), ('start_full','full')]:
            self.assertTrue(self.run_camera(action, new_driver=name)['ok'])
            self.assertTrue(self.run_camera(action)['ok'])
        with self.assertRaisesRegex(RuntimeError, 'rebotarm_gazebo'):
            self.run_camera('start', new_driver='realtime', installed=False)

    def test_start_reuses_existing_camera_and_tf(self):
        self.assertTrue(self.run_camera('start')['tfReady'])

    def test_start_adds_only_readonly_state_when_absent(self):
        self.assertTrue(self.run_camera('start',state=False)['ok'])

    def test_start_requires_actual_usb(self):
        with self.assertRaisesRegex(RuntimeError, 'USB'):
            self.run_camera('start',False)

    def test_unknown_action_rejected_before_ros_import(self):
        with self.assertRaises(ValueError): camera.main('disable')

    def test_late_graph_keeps_existing_camera_and_rsp_even_without_frames(self):
        result = self.run_camera('start', state=False, hidden=True, silent=True, tf=False,
                                 roles=('camera', 'state'), installed=False)
        self.assertFalse(result['ok'])
        self.assertEqual(result['resolution'], '')
        self.assertIn('未切换档位', result['message'])

    def test_no_driver_node_but_external_publisher_or_frame_keeps_existing_camera(self):
        self.assertFalse(self.run_camera('start', hidden=True, silent=True, publishers=1)['ok'])
        result = self.run_camera('start', hidden=True, installed=False)
        self.assertTrue(result['ok'])
        self.assertEqual(result['resolution'], '1280 × 800')
        self.assertIn('未切换档位', result['message'])

    def test_existing_camera_with_missing_tf_starts_only_rsp_for_existing_relay(self):
        self.assertTrue(self.run_camera('start', hidden=True, state=False, roles=('camera', 'relay'))['ok'])

    def test_failed_process_does_not_report_ready(self):
        with self.assertRaisesRegex(RuntimeError, 'arm-realsense.log'):
            self.run_camera('start', new_driver='realtime', exit_code=1)

    def test_concurrent_request_fails_before_ros_and_can_retry(self):
        for lock in ('gemini-camera.lock', 'arm-mode.lock'):
            self.assertTrue(self.run_camera('start', busy_lock=lock, new_driver='realtime')['ok'])


class OwnerTests(unittest.TestCase):
    def test_legacy_launch_and_children_recognized_without_pid_record(self):
        for args, expected in [
            ('/usr/bin/python3 /opt/ros/humble/bin/ros2 launch rebotarm_gazebo left_wrist_camera.launch.py camera_backend:=gemini305 gemini_profile:=full', 'camera'),
            ('ros2 launch rebotarm_gazebo left_wrist_gemini305.launch.py', 'camera'),
            ('ros2 launch /home/user/launch/left_wrist_camera.launch.py', 'camera'),
            ('/opt/ros/humble/lib/orbbec_camera/orbbec_camera_node --ros-args -r __node:=wrist -r __ns:=/cameras/left_arm/wrist', 'camera'),
            ('ros2 run robot_state_publisher robot_state_publisher --ros-args --params-file camera-rsp.yaml', 'state'),
            ('ros2 launch microros_stm32h723_bridge stm32h723_arm.launch.py state_only:=true enable_gripper:=false', 'state'),
            ('/opt/ros/humble/lib/robot_state_publisher/robot_state_publisher --ros-args', 'state'),
            ('/usr/bin/python3 /workspace/stm32_state_republisher.py --ros-args', 'relay'),
            ('/bin/bash -c ros2 launch rebotarm_gazebo left_wrist_camera.launch.py', None),
            ('ros2 launch rebotarm_gazebo external_d435i.launch.py', None),
            ('realsense2_camera_node --ros-args -r __ns:=/cameras/external/d435i', None),
            ('orbbec_camera_node --ros-args -r __ns:=/cameras/left_arm/wrist_aux', None),
            ('robot_state_publisher --ros-args -r __ns:=/other', None),
        ]:
            with self.subTest(args=args):
                self.assertEqual(camera.process_role(args.split()), expected)

    def test_camera_is_exclusive_across_domains_but_state_only_matches_current_domain(self):
        with tempfile.TemporaryDirectory() as tmp:
            proc = Path(tmp)
            for pid, args, domain in [
                ('11', 'ros2 launch rebotarm_gazebo left_wrist_camera.launch.py', '9'),
                ('12', 'robot_state_publisher', '9'), ('13', 'ros2_control_node', '0'),
                ('14', '', '0'), ('15', 'sleep 600', '0')
            ]:
                entry = proc / pid
                entry.mkdir()
                (entry / 'cmdline').write_bytes(b'\0'.join(map(os.fsencode, args.split())))
                (entry / 'environ').write_text('ROS_DOMAIN_ID=' + domain + '\0')
            with patch.dict(os.environ, ROS_DOMAIN_ID='0'):
                self.assertEqual(camera.running_roles(proc), {'camera', 'relay'})
            with patch.dict(os.environ, ROS_DOMAIN_ID='9'):
                self.assertEqual(camera.running_roles(proc), {'camera', 'state'})

    def test_launch_lifetime_lock_survives_request_and_allows_retry_after_exit(self):
        with tempfile.TemporaryDirectory() as tmp:
            cache = Path(tmp)
            gate = cache / 'wait'
            command = lambda: [sys.executable, '-c',
                'import time, os, sys\nwhile os.path.exists(sys.argv[1]): time.sleep(.01)', str(gate)]
            for stem in ('arm-realsense', 'camera-state'):
                gate.touch()
                owner = camera.launch_once(cache, stem, command)
                try:
                    self.assertIsNone(camera.launch_once(cache, stem, lambda: self.fail('duplicate launch')))
                    self.assertEqual((cache / (stem + '.pid')).read_text(), str(owner.pid) + '\n')
                finally:
                    gate.unlink()
                    self.assertEqual(owner.wait(timeout=5), 0)
                retry = camera.launch_once(cache, stem, command)
                self.assertEqual(retry.wait(timeout=5), 0)
                self.assertEqual((cache / (stem + '.pid')).read_text(), str(retry.pid) + '\n')


if __name__ == '__main__': unittest.main()

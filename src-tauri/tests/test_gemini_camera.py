import importlib.util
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
    def run_camera(self, action, usb=True, state=True):
        node = Mock()
        node.get_node_names.return_value = ['robot_state_publisher', 'wrist'] if state else ['wrist']
        node.get_node_names_and_namespaces.return_value = [('wrist','/cameras/left_arm/wrist')]
        node.get_clock.return_value.now.return_value.nanoseconds = 10_000_000_000
        msg = NS(width=1280,height=800,header=NS(frame_id='gemini305_left_wrist_color_optical_frame'))
        callbacks=[]
        node.create_subscription.side_effect=lambda typ,topic,callback,qos: callbacks.append(callback)
        now=[0.0]
        def tick():
            now[0]+=.02
            return now[0]
        def spin(*args, **kw):
            for callback in callbacks: callback(msg)
        ros=NS(init=Mock(),create_node=Mock(return_value=node),spin_once=spin,shutdown=Mock(),time=NS(Time=Mock()))
        buffer=Mock();buffer.lookup_transform.return_value=NS(header=NS(stamp=NS(sec=10,nanosec=0)))
        modules={'rclpy':ros,'rclpy.qos':NS(qos_profile_sensor_data=None),'sensor_msgs':NS(),
                 'sensor_msgs.msg':NS(Image=object),'tf2_ros':NS(Buffer=Mock(return_value=buffer),TransformListener=Mock())}
        with tempfile.TemporaryDirectory() as home, patch.dict(sys.modules,modules), patch.object(Path,'home',return_value=Path(home)), \
             patch.object(camera.time,'monotonic',side_effect=tick), patch.object(camera.subprocess,'run',return_value=NS(stdout='2bc5:0840' if usb else '')), \
             patch.object(camera.subprocess,'Popen') as launch:
            launch.return_value.pid=123
            result=camera.main(action)
            if state:
                launch.assert_not_called()
            else:
                self.assertEqual(launch.call_count,1)
                self.assertEqual(launch.call_args.args[0], ['ros2','launch','microros_stm32h723_bridge','stm32h723_arm.launch.py','state_only:=true','enable_gripper:=false'])
            return result

    def test_manual_check_never_starts_processes(self):
        self.assertTrue(self.run_camera('check')['ok'])

    def test_start_reuses_existing_camera_and_tf(self):
        self.assertTrue(self.run_camera('start')['tfReady'])

    def test_start_adds_only_readonly_state_when_absent(self):
        self.assertTrue(self.run_camera('start',state=False)['ok'])

    def test_start_requires_actual_usb(self):
        with self.assertRaisesRegex(RuntimeError, 'USB'):
            self.run_camera('start',False)

    def test_unknown_action_rejected_before_ros_import(self):
        with self.assertRaises(ValueError): camera.main('disable')


if __name__ == '__main__': unittest.main()

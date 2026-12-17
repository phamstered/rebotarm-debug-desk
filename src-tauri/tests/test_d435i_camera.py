import importlib.util
import json
import os
from pathlib import Path
import signal
import sys
import tempfile
from types import SimpleNamespace as NS
import unittest
from unittest.mock import Mock, patch


spec = importlib.util.spec_from_file_location('d435i', Path(__file__).parents[1] / 'src/d435i_camera.py')
camera = importlib.util.module_from_spec(spec)
spec.loader.exec_module(camera)


class D435iTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.cache = Path(tmp.name)
        self.record = self.cache / 'arm-d435i.pid'
        self.owner = dict(pid=321, start='999', domain='0', uid=os.getuid())

    def test_preflight_needs_both_packages_and_one_supported_device(self):
        modules = {'ament_index_python': NS(),
                   'ament_index_python.packages': NS(get_package_share_directory=lambda pkg: str(self.cache / pkg))}
        with patch.dict(sys.modules, modules), patch.object(camera.subprocess, 'run') as usb:
            for package, file in [('rebotarm_gazebo', 'external_d435i.launch.py'), ('realsense2_camera', 'rs_launch.py')]:
                with self.assertRaisesRegex(RuntimeError, file):
                    camera.preflight()
                path = self.cache / package / 'launch' / file
                path.parent.mkdir(parents=True)
                path.touch()
            usb.return_value.stdout = 'ID 2bc5:0840\nID 8086:0b07\n'
            with self.assertRaisesRegex(RuntimeError, '8086:0b3a'):
                camera.preflight()
            usb.return_value.stdout += 'ID 8086:0B3A\n'
            camera.preflight()
            usb.return_value.stdout += 'ID 8086:0b3a\n'
            with self.assertRaisesRegex(RuntimeError, 'serial_no'):
                camera.preflight()

    def test_missing_invalid_or_reused_pid_is_not_ownership(self):
        with patch.object(camera, 'identity', return_value=self.owner) as probe:
            self.assertIsNone(camera.owner(self.record))
            probe.assert_not_called()
            self.record.write_text('321\n')
            with self.assertRaises(ValueError):
                camera.owner(self.record)
            for key, value in [('start', '0'), ('uid', os.getuid() + 1), ('domain', '47')]:
                self.record.write_text(json.dumps(dict(self.owner, **{key: value})))
                self.assertIsNone(camera.owner(self.record))
            self.record.write_text(json.dumps(self.owner))
            self.assertEqual(camera.owner(self.record), self.owner)
            probe.return_value = None
            self.assertIsNone(camera.owner(self.record))

    def test_launcher_identity_rejects_wrist_or_other_ros_domain(self):
        proc = self.cache / '321'
        proc.mkdir()
        (proc / 'stat').write_text('321 (ros2) S 1 321 ' + '0 ' * 16 + '999')
        (proc / 'environ').write_bytes(b'ROS_DOMAIN_ID=0\0')
        with patch.object(camera, 'Path', return_value=self.cache), patch.dict(os.environ, ROS_DOMAIN_ID='0'):
            for file in ('left_wrist_camera.launch.py', 'left_wrist_realsense.launch.py', camera.LAUNCH[-1]):
                cmd = ['/usr/bin/python3', *camera.LAUNCH[:-1], file]
                (proc / 'cmdline').write_bytes(b'\0'.join(map(os.fsencode, cmd)) + b'\0')
                actual = camera.identity(321)
                self.assertEqual(actual, self.owner if file == camera.LAUNCH[-1] else None)
            (proc / 'environ').write_bytes(b'ROS_DOMAIN_ID=6\0')
            self.assertIsNone(camera.identity(321))

    def test_shutdown_signals_only_the_reverified_launcher(self):
        self.record.write_text(json.dumps(self.owner))
        with patch.object(os, 'pidfd_open', create=True, return_value=22), patch.object(os, 'close'), \
             patch.object(signal, 'pidfd_send_signal', create=True) as send, \
             patch.object(os, 'killpg', side_effect=ProcessLookupError) as group, \
             patch.object(camera, 'identity', return_value=None) as probe:
            with self.assertRaisesRegex(RuntimeError, '身份变化'):
                camera.stop_owned(self.record, self.owner)
            send.assert_not_called()
            self.assertTrue(self.record.exists())
            probe.return_value = self.owner
            camera.stop_owned(self.record, self.owner)
            send.assert_called_once_with(22, signal.SIGINT)
            group.assert_called_once_with(321, 0)
            self.assertFalse(self.record.exists())

    def simulate(self, external=False, invalid_frame=False, stale=False, duplicate=False, pending=False):
        node = Mock()
        node.get_clock.return_value.now.return_value.nanoseconds = 11_000_000_000
        callbacks = {}
        node.create_subscription.side_effect = lambda typ, topic, cb, qos: callbacks.update({topic: cb})
        active = [external]
        node.get_node_names_and_namespaces.side_effect = lambda: [('wrist', '/cameras/left_arm/wrist')] + (
            [('d435i', '/cameras/external')] if active[0] else [])
        endpoint = NS(node_name='d435i', node_namespace='/cameras/external')
        if pending:
            endpoint = NS(node_name='_NODE_NAME_UNKNOWN_', node_namespace='_NODE_NAMESPACE_UNKNOWN_')
        node.get_publishers_info_by_topic.side_effect = lambda topic: (
            [endpoint] * (2 if duplicate else 1) if active[0] else [])
        def spin(*args, **kwargs):
            for topic, callback in callbacks.items():
                frame = camera.OPTICAL
                if invalid_frame and 'aligned_depth' in topic:
                    frame = 'gemini305_left_wrist_color_optical_frame'
                header = NS(frame_id=frame, stamp=NS(sec=8 if stale else 11, nanosec=0))
                callback(NS(header=header, width=640, height=480, data=b'example'))
        def spawn(*args, **kwargs):
            active[0] = True
            return NS(pid=321, poll=lambda: None)
        modules = {'rclpy.qos': NS(qos_profile_sensor_data=None), 'sensor_msgs.msg': NS(Image=object)}
        with patch.dict(sys.modules, modules), patch.object(camera, 'identity', return_value=self.owner), \
             patch.object(camera.time, 'monotonic', side_effect=range(100)), \
             patch.object(camera.subprocess, 'Popen', side_effect=spawn) as launch, \
             patch.object(camera, 'stop_owned') as stop:
            self.spawn = launch
            self.stop = stop
            result = camera.restart(self.record, node, NS(spin_once=spin))
            self.assertEqual(set(callbacks), {'/cameras/external/d435i/color/image_raw',
                                              '/cameras/external/d435i/aligned_depth_to_color/image_raw'})
            return result

    def test_start_leaves_wrist_pid_and_log_untouched(self):
        for file in ('arm-realsense.pid', 'arm-realsense.log'):
            (self.cache / file).write_text('wrist')
        self.assertEqual(self.simulate(), 321)
        self.stop.assert_not_called()
        self.assertEqual(self.spawn.call_args.args[0], [
            '/opt/ros/humble/bin/ros2', 'launch', 'rebotarm_gazebo', 'external_d435i.launch.py'])
        self.assertTrue(self.spawn.call_args.kwargs['start_new_session'])
        self.assertEqual(json.loads(self.record.read_text()), self.owner)
        self.assertTrue((self.cache / 'arm-d435i.log').exists())
        for file in ('arm-realsense.pid', 'arm-realsense.log'):
            self.assertEqual((self.cache / file).read_text(), 'wrist')

    def test_unknown_endpoint_is_neither_an_empty_topic_nor_a_verified_camera(self):
        with self.assertRaisesRegex(RuntimeError, '发布者身份尚未确认'):
            self.simulate(external=True, pending=True)
        self.stop.assert_not_called()
        self.spawn.assert_not_called()
        with self.assertRaisesRegex(RuntimeError, '新鲜 RGB'):
            self.simulate(pending=True)

    def test_discovery_resolves_before_confirming_start(self):
        with patch.object(camera, 'graph', side_effect=[None, (0, [0, 0]), None, (1, [1, 1])]):
            self.assertEqual(self.simulate(), 321)
        self.spawn.assert_called_once()
        self.stop.assert_not_called()

    def test_manual_or_duplicate_publishers_are_never_restarted(self):
        for duplicate in (False, True):
            with self.assertRaisesRegex(RuntimeError, '其他进程|冲突'):
                self.simulate(external=True, duplicate=duplicate)
            self.stop.assert_not_called()
            self.spawn.assert_not_called()

    def test_wrist_optical_frame_or_stale_rgbd_cannot_confirm_external_start(self):
        for invalid_frame in (True, False):
            with self.assertRaisesRegex(RuntimeError, '新鲜 RGB'):
                self.simulate(invalid_frame=invalid_frame, stale=not invalid_frame)
            self.record.unlink()


if __name__ == '__main__':
    unittest.main()

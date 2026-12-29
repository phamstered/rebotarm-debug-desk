import copy
import importlib.util
import json
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import subprocess

spec = importlib.util.spec_from_file_location('trajectory_drive_remote', Path(__file__).parents[1] / 'src/trajectory_drive_remote.py')
remote = importlib.util.module_from_spec(spec)
spec.loader.exec_module(remote)


class IO:
    def __init__(self, mode='MIT', disabled=False):
        self.events = []
        self.fail = None
        self.changed = False
        self.current = dict(schema_version=1, managed=True, active=True, ready=True, motion_inhibited=False,
                            hold_for_switch=False, drive_mode=mode, joint_mask=127, motor_speed_limit=.2,
                            boot_id='99', control_epoch=3, source_id='42', lease_id=0 if mode == 'MIT' else 5)
        self.firmware = SimpleNamespace(protocol_version=4, boot_id=99, control_epoch=3, fault_code=0,
                                        switching=False, operation_state=2, mode=3 if disabled else 1,
                                        enabled_joint_mask=0 if disabled else 127,
                                        disabled_verified=disabled, lease_id=0, last_command_sequence=10,
                                        pos_vel_supported_mask=127, velocity_limit_max=[1.] * 7,
                                        control_modes=[1 if mode == 'MIT' else 2] * 7, verified_joint_mask=127)

    def status(self):
        return copy.deepcopy(self.firmware)

    def runtime(self):
        return dict(self.current)

    def status_error(self, *args):
        return None

    def runtime_matches(self, runtime, *args):
        return runtime['managed'] and runtime['ready'] and not runtime['motion_inhibited']

    def guard(self, phase, *args):
        self.events.append(phase)
        if self.fail == phase:
            raise RuntimeError('independent proof missing')
        if phase == 'stationary' and self.changed:
            self.current['control_epoch'] += 1

    def prepare_services(self, runtime, *, resident):
        self.resident = resident
        if self.fail == 'discovery':
            raise RuntimeError('discovery timeout')

    def trigger(self, name):
        self.events.append(name)
        if self.fail == name:
            raise RuntimeError('acknowledgement unknown')
        if name == 'hold_for_switch':
            self.current['hold_for_switch'] = True
        if name == 'disable':
            self.firmware.mode = 3


class Tests(unittest.TestCase):
    def test_pos_vel_gravity_requires_matched_seven_axis_evidence(self):
        preset = 'gravity_pos_vel'
        io = self.resident('MIT')
        self.assertIsNone(remote.transition(io, 'prepare', 'POS_VEL', 127, .2, preset))
        self.assertFalse(io.resident)
        for mode, mask in [('POS_VEL', 63), ('MIT', 127)]:
            io = IO()
            with self.assertRaises(ValueError):
                remote.transition(io, 'prepare', mode, mask, .2, preset)
            self.assertEqual(io.events, [])
        io = IO('POS_VEL')
        io.current.update(identification=preset, gravity_profiles_version=1, prepared=False,
                          gravity_table_version=2, gravity_table_hold=False,
                          launch_drive_mode='POS_VEL', first_pos_vel_ack=True, first_mit_ack=False)
        io.firmware.selected_joint_mask = 127
        io.firmware.lease_id, io.firmware.owner_source_id, io.firmware.reject_code = 5, 42, 0
        self.assertEqual(remote.transition(io, 'ready', 'POS_VEL', 127, .2, preset)['identification'], preset)
        for key, value in [('gravity_table_version', 1), ('gravity_table_hold', True),
                           ('gravity_profiles_version', 0), ('prepared', True), ('first_mit_ack', True),
                           ('launch_drive_mode', 'MIT'), ('lease_id', 3), ('source_id', '43')]:
            other = copy.deepcopy(io)
            other.current[key] = value
            with self.assertRaises(RuntimeError, msg=key):
                remote.transition(other, 'ready', 'POS_VEL', 127, .2, preset)
        for key, value in [('control_modes', [2]*6 + [1]), ('pos_vel_supported_mask', 63),
                           ('selected_joint_mask', 63), ('lease_id', 0), ('reject_code', 1)]:
            other = copy.deepcopy(io)
            setattr(other.firmware, key, value)
            with self.assertRaises(RuntimeError, msg=key):
                remote.transition(other, 'ready', 'POS_VEL', 127, .2, preset)

    def test_identification_requires_cold_mit_and_matching_receipt(self):
        for preset in ('gravity', 'friction'):
            io = self.resident('POS_VEL', 'POS_VEL')
            self.assertIsNone(remote.transition(io, 'prepare', 'MIT', 127, .2, preset))
            self.assertFalse(io.resident)
            self.assertEqual(io.events.count('disable'), 1)
            io = IO()
            with self.assertRaisesRegex(RuntimeError, '预设'):
                remote.transition(io, 'ready', 'MIT', 127, .2, preset)
            io.current['identification'] = preset
            if preset == 'gravity':
                with self.assertRaisesRegex(RuntimeError, '桌面净空'):
                    remote.transition(io, 'ready', 'MIT', 127, .2, preset)
                io.current.update(gravity_table_version=2, gravity_table_hold=False)
            receipt = remote.transition(io, 'ready', 'MIT', 127, .2, preset)
            self.assertEqual(receipt['identification'], preset)
            io = self.resident('MIT')
            io.current['identification'] = preset
            self.assertIsNone(remote.transition(io, 'prepare', 'POS_VEL', 127, .2))
            self.assertFalse(io.resident)
        for mode, mask in [('POS_VEL', 127), ('MIT', 63)]:
            io = IO()
            with self.assertRaises(ValueError):
                remote.transition(io, 'prepare', mode, mask, .2, 'gravity')
            self.assertEqual(io.events, [])
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaisesRegex(RuntimeError, '更新 Jetson'):
                remote.require_identification_install(Path(tmp))

    def resident(self, mode='MIT', launch='MIT'):
        io = IO(mode)
        io.current.update(manager_pid=123, resident_switch=True, prepared=False, launch_drive_mode=launch)
        io.writer = SimpleNamespace(process=(launch, 55, 100, 39), verify_owner=lambda: None)
        trigger = io.trigger
        def send(name):
            trigger(name)
            if name == 'disable':
                io.firmware.enabled_joint_mask = io.firmware.lease_id = 0
                io.firmware.disabled_verified = True
                io.firmware.last_command_sequence += 1
        io.trigger = send
        return io

    def test_resident_handoff_is_only_for_changed_drive_and_matching_group(self):
        for source, target in [('MIT', 'POS_VEL'), ('POS_VEL', 'MIT')]:
            io = self.resident(source)
            self.assertEqual(remote.launch_drive(io.current), 'MIT')
            self.assertEqual(remote.transition(io, 'prepare', target, 127, .2),
                             (123, 55, 100, 39, 99, 3, 11))
            self.assertTrue(io.resident)
            self.assertEqual(io.events, ['hold_for_switch', 'stationary', 'disable', 'disabled', 'preflight'])
        for target, mask in [('MIT', 127), ('POS_VEL', 63)]:
            io = self.resident()
            self.assertIsNone(remote.transition(io, 'prepare', target, mask, .2))
            self.assertFalse(io.resident)
        self.assertIsNone(remote.transition(IO(), 'prepare', 'POS_VEL', 127, .2))
        for change in [dict(prepared=True), dict(launch_drive_mode=None)]:
            with self.assertRaises(RuntimeError):
                remote.launch_drive({**self.resident().current, **change})

    def test_no_resident_handoff_for_stale_or_mismatched_shutdown(self):
        for key, value in [('last_command_sequence', 10), ('last_command_sequence', 9),
                           ('boot_id', 100), ('control_epoch', 4), ('lease_id', 1),
                           ('enabled_joint_mask', 63), ('disabled_verified', False)]:
            io = self.resident()
            io.writer.verify_owner = lambda: setattr(io.firmware, key, value)
            with self.assertRaises(RuntimeError, msg=key):
                remote.transition(io, 'prepare', 'POS_VEL', 127, .2)
            self.assertEqual(io.events.count('disable'), 1)

    def test_discovery_failure_or_shutdown_during_discovery_prevents_hold(self):
        for fail in (True, False):
            io = IO()
            if fail:
                io.fail = 'discovery'
            else:
                io.prepare_services = lambda runtime, **kwargs: setattr(io.firmware, 'mode', 3)
            with self.assertRaisesRegex(RuntimeError, 'discovery'):
                remote.transition(io, 'prepare', 'MIT', 127, .2)
            self.assertEqual(io.events, [])

    def test_ambiguous_graph_or_replaced_pid_blocks_each_service_before_submission(self):
        for name in ('hold_for_switch', 'disable'):
            for changed in ('pid', 'graph'):
                io = remote.RosIO.__new__(remote.RosIO)
                io.pid = 123
                io.supervisor = None
                io.process = ('MIT', 1, 2, 3)
                calls = []
                def check_graph(names):
                    if len(names) != 2:
                        raise RuntimeError('duplicate node')
                io.node = SimpleNamespace(get_node_names_and_namespaces=lambda: ['manager', 'plugin', 'plugin'])
                io.ownership = SimpleNamespace(check_graph=check_graph,
                    manager_identity=lambda pid: ('MIT', 2, 2, 3) if changed == 'pid' else io.process)
                io.clients = {name: SimpleNamespace(service_is_ready=lambda: True, call_async=calls.append)}
                with self.assertRaisesRegex(RuntimeError, 'process changed' if changed == 'pid' else 'duplicate'):
                    io.trigger(name)
                self.assertEqual(calls, [])

    def test_desktop_supervisor_requires_live_pid_parent_workspace_profile_and_domain(self):
        def proc_stat(pid, parent, ticks):
            return f'{pid} (a ) command) S {parent} ' + '0 ' * 17 + str(ticks)
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, HOME=tmp,
                ROS_DOMAIN_ID='42', LEADER_FOLLOWER_WS='/ws'):
            root = Path(tmp)
            proc = root / 'proc'
            pid = root / '.cache/robot-console/arm-trajectory.pid'
            launch = proc / '100/stat'
            parent = proc / '50'
            cmd = parent / 'cmdline'
            domain = parent / 'environ'
            originals = {
                pid: b'50\n', launch: proc_stat(100, 50, 39).encode(),
                parent / 'stat': proc_stat(50, 1, 30).encode(), domain: b'ROS_DOMAIN_ID=42\0',
                cmd: b'bash\0/ws/scripts/start_arm_teleop.sh\0--profile=trajectory_mit\0--clean=false\0',
            }
            for path, value in originals.items():
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(value)
            identity = ('MIT', 55, 100, 39)
            self.assertEqual(remote.desktop_supervisor(identity, proc), (50, 30))
            for path, value in [
                (pid, b'51'), (pid, b'050'), (launch, proc_stat(100, 50, 40).encode()),
                (parent / 'stat', proc_stat(50, 1, 50).encode()), (domain, b'ROS_DOMAIN_ID=0\0'),
                (cmd, originals[cmd].replace(b'/ws/', b'/other/')),
                (cmd, originals[cmd].replace(b'_mit', b'_pos_vel')),
                (cmd, originals[cmd].replace(b'bash\0', b'bash\0-c\0')),
            ]:
                path.write_bytes(value)
                with self.assertRaisesRegex(RuntimeError, 'supervisor'):
                    remote.desktop_supervisor(identity, proc)
                path.write_bytes(originals[path])
            pid.unlink()
            with self.assertRaisesRegex(RuntimeError, 'supervisor'):
                remote.desktop_supervisor(identity, proc)

    def test_prepare_matches_both_services_and_graph_on_one_deadline_before_hold(self):
        for delay in (.016, 5.1):
            now = [0.]
            waits, calls = [], []
            def spin(node, timeout_sec):
                waits.append(timeout_sec)
                now[0] += timeout_sec
            def client(kind, name):
                available = .01 if name.endswith('hold_for_switch') else delay
                return SimpleNamespace(service_is_ready=lambda: now[0] >= available, call_async=calls.append)
            writer = remote.RosIO.__new__(remote.RosIO)
            writer.clients = {}
            writer.trigger_type = object
            writer.ros = SimpleNamespace(ok=lambda: True, spin_once=spin)
            writer.node = SimpleNamespace(create_client=client, get_node_names_and_namespaces=lambda: [])
            owner = SimpleNamespace(manager_identity=lambda pid: ('MIT', 55, 100, 39),
                                    check_graph=lambda names, **kwargs: now[0] >= .03)
            run = self.resident()
            run.prepare_services = writer.prepare_services
            with patch.dict(os.environ, LEADER_FOLLOWER_WS='/ws'), patch.object(remote.Path, 'is_file', return_value=True), \
                    patch.object(remote, 'load_module', return_value=owner), \
                    patch.object(remote.time, 'monotonic', side_effect=lambda: now[0]), \
                    patch.object(remote, 'desktop_supervisor', side_effect=[RuntimeError('wrong supervisor'), (50, 30), (50, 31)]):
                with self.assertRaisesRegex(RuntimeError, 'wrong supervisor'):
                    remote.transition(run, 'prepare', 'POS_VEL', 127, .2)
                self.assertEqual(run.events, [])
                self.assertFalse(writer.clients)
                if delay > 5:
                    with self.assertRaisesRegex(RuntimeError, 'disable unavailable before HOLD'):
                        remote.transition(run, 'prepare', 'POS_VEL', 127, .2)
                    self.assertAlmostEqual(now[0], 5.)
                else:
                    writer.prepare_services(run.current, resident=True)
                    self.assertAlmostEqual(now[0], .03)
                    with self.assertRaisesRegex(RuntimeError, 'supervisor changed'):
                        writer.trigger('hold_for_switch')
                self.assertLessEqual(max(waits), .01)
                self.assertEqual(calls, [])
                self.assertEqual(run.events, [])

    def test_identification_switch_requires_same_writer_read_before_hold(self):
        cases = [
            ('friction', 'gravity', {}), ('none', 'friction', {}), ('gravity', 'none', {}),
            ('none', 'none', {}), ('friction', 'gravity', {'identification': 'gravity'}),
            ('gravity', 'none', {'manager_pid': 81}), ('none', 'friction', {'source_id': '41'}),
            ('friction', 'gravity', {'ready': False}), ('gravity', 'none', {'hold_for_switch': True}),
            ('none', 'gravity', 'timeout'), ('gravity', 'friction', 'expired'),
            ('none', 'gravity', 'rejected'),
        ]
        for before, after, problem in cases:
            with self.subTest(before=before, after=after, problem=problem):
                io = IO()
                io.current.update(identification=before, manager_pid=80)
                session = remote.SessionIO.__new__(remote.SessionIO)
                session.directory, session.identification, session.writer = Path('/installed'), after, None
                io.prepare_services = session.prepare_services
                writer = remote.RosIO.__new__(remote.RosIO)
                writer.prepare_services = lambda runtime, **kwargs: 5.
                writer.trigger_type, writer.ros = object(), object()
                clients, destroyed, reads = [], [], []

                def client(kind, name):
                    self.assertIs(kind, writer.trigger_type)
                    clients.append(name)
                    return name

                writer.node = SimpleNamespace(create_client=client, destroy_client=destroyed.append)

                def read(ros, node, target, deadline):
                    self.assertIs(ros, writer.ros)
                    self.assertIs(node, writer.node)
                    self.assertEqual(deadline, 5.)
                    self.assertFalse(io.events)
                    reads.append(target)
                    if problem == 'timeout':
                        raise RuntimeError('deadline')
                    value = dict(io.current, **problem) if isinstance(problem, dict) else io.current
                    return SimpleNamespace(success=problem != 'rejected', message=json.dumps(value))

                with patch.dict('sys.modules', rclpy=SimpleNamespace(init=lambda: None)), \
                        patch.object(remote, 'RosIO', return_value=writer), \
                        patch.object(remote, 'load_module', return_value=SimpleNamespace(read_service=read)), \
                        patch.object(remote.time, 'monotonic', return_value=5. if problem == 'expired' else 4.):
                    if problem:
                        with self.assertRaisesRegex(RuntimeError, 'deadline|unconfirmed drive'):
                            remote.transition(io, 'prepare', 'MIT', 127, .2, after)
                        self.assertFalse(io.events)
                    else:
                        remote.transition(io, 'prepare', 'MIT', 127, .2, after)
                        self.assertEqual(io.events, ['hold_for_switch', 'stationary', 'disable', 'disabled', 'preflight'])
                expected = [] if before == after == 'none' else ['/microros_stm32h723_hardware/trajectory_drive_status']
                self.assertEqual(reads, expected)
                self.assertEqual(clients, expected)
                self.assertEqual(destroyed, clients)

    def test_session_observer_has_no_mutation_path_or_fallback(self):
        io = remote.SessionIO.__new__(remote.SessionIO)
        io.writer = None
        calls = []
        def observer(op, *args):
            calls.append(op)
            raise RuntimeError('expired')
        io.request = observer
        with self.assertRaisesRegex(RuntimeError, 'expired'):
            io.guard('stationary', 'MIT', 127, .2)
        with self.assertRaisesRegex(RuntimeError, 'not prepared'):
            io.trigger('disable')
        self.assertEqual(calls, [['stationary', 'MIT', 127, .2]])


    def test_boot_disabled_without_ack_is_rejected_immediately_without_commands(self):
        for phase in ('preflight', 'prepare'):
            for field, value in [('disabled_verified', False), ('last_command_sequence', 0),
                                 ('enabled_joint_mask', 1), ('lease_id', 5)]:
                io = IO(disabled=True)
                setattr(io.firmware, field, value)
                with self.assertRaisesRegex(RuntimeError, 'STM32 尚未确认输出关闭') as caught:
                    remote.transition(io, phase, 'POS_VEL', 127, .2)
                self.assertIn(field + '=', str(caught.exception))
                self.assertEqual(io.events, [])

    def test_confirmed_disabled_preflight_keeps_both_independent_guards(self):
        io = IO(disabled=True)
        remote.transition(io, 'preflight', 'POS_VEL', 127, .2)
        self.assertEqual(io.events, ['disabled', 'preflight'])
        for phase in ('disabled', 'preflight'):
            io = IO(disabled=True); io.fail = phase
            with self.assertRaises(RuntimeError):
                remote.transition(io, 'preflight', 'POS_VEL', 127, .2)
            self.assertNotIn('disable', io.events)

    def test_active_unmanaged_plugin_requires_normal_exit_before_mit_or_pos_vel(self):
        for target in ('MIT', 'POS_VEL'):
            for phase in ('preflight', 'prepare'):
                io = IO()
                io.current.update(managed=False, boot_id='0', control_epoch=0, lease_id=0)
                with self.assertRaisesRegex(RuntimeError, '回零并退出控制'):
                    remote.transition(io, phase, target, 127, .2)
                self.assertEqual(io.events, [])

    def test_inhibited_or_unconfirmed_managed_drive_keeps_the_hold_diagnostic(self):
        for update in [dict(ready=False), dict(motion_inhibited=True, managed=False)]:
            io = IO()
            io.current.update(**update)
            with self.assertRaisesRegex(RuntimeError, 'preserve HOLD'):
                remote.transition(io, 'prepare', 'MIT', 127, .2)
            self.assertEqual(io.events, [])

    def test_guard_errors_preserve_phase_and_underlying_reason(self):
        io = remote.RosIO.__new__(remote.RosIO)
        failure = SimpleNamespace(returncode=1, stdout='', stderr='fresh global DISABLE proof required')
        with patch.object(remote.subprocess, 'run', return_value=failure) as run:
            with self.assertRaisesRegex(RuntimeError, 'disabled.*fresh global DISABLE proof required'):
                io.guard('disabled', 'POS_VEL', 127, .2)
            self.assertEqual(run.call_count, 1)
        with patch.object(remote.subprocess, 'run', side_effect=subprocess.TimeoutExpired(
                'guard', 12, stderr=b'waiting for fresh status')) as run:
            with self.assertRaisesRegex(RuntimeError, 'preflight.*12.*waiting for fresh status'):
                io.guard('preflight', 'MIT', 127, .2)
            self.assertEqual(run.call_count, 1)

    def test_switch_orders_independent_hold_then_explicit_disable_and_target_preflight(self):
        for mode, target in [('MIT', 'POS_VEL'), ('POS_VEL', 'MIT')]:
            io = IO(mode)
            remote.transition(io, 'prepare', target, 127, .2)
            self.assertEqual(io.events, ['hold_for_switch', 'stationary', 'disable', 'disabled', 'preflight'])

    def test_readonly_and_already_disabled_paths_never_send_commands(self):
        io = IO()
        remote.transition(io, 'preflight', 'POS_VEL', 127, .2)
        self.assertEqual(io.events, [])
        io = IO(disabled=True)
        remote.transition(io, 'prepare', 'POS_VEL', 127, .2)
        self.assertEqual(io.events, ['disabled', 'preflight'])

    def test_unknown_hold_result_or_stationary_failure_never_disables(self):
        for failure in ['hold_for_switch', 'stationary']:
            io = IO(); io.fail = failure
            with self.assertRaises(RuntimeError):
                remote.transition(io, 'prepare', 'POS_VEL', 127, .2)
            self.assertNotIn('disable', io.events)
        io = IO(); io.changed = True
        with self.assertRaises(RuntimeError):
            remote.transition(io, 'prepare', 'POS_VEL', 127, .2)
        self.assertNotIn('disable', io.events)

    def test_disable_unknown_is_never_retried_or_reported_complete(self):
        for failure in ['disable', 'disabled', 'preflight']:
            io = IO(); io.fail = failure
            with self.assertRaises(RuntimeError):
                remote.transition(io, 'prepare', 'POS_VEL', 127, .2)
            self.assertEqual(io.events.count('disable'), 1)

    def test_capabilities_and_faults_reject_before_mutation(self):
        for key, value in [('fault_code',11), ('protocol_version',3), ('switching',True),
                           ('operation_state',1), ('mode',2), ('pos_vel_supported_mask',63),
                           ('velocity_limit_max',[.1] * 7)]:
            io = IO(); setattr(io.firmware, key, value)
            with self.assertRaises(RuntimeError):
                remote.transition(io, 'prepare', 'POS_VEL', 127, .2)
            self.assertEqual(io.events, [])
        for key, value in [('managed',False), ('ready',False), ('motion_inhibited',True)]:
            io = IO(); io.current[key] = value
            with self.assertRaises(RuntimeError):
                remote.transition(io, 'prepare', 'POS_VEL', 127, .2)
            self.assertEqual(io.events, [])

    def test_new_ready_receipt_preserves_runtime_identity_not_requested_text(self):
        io = IO('POS_VEL')
        receipt = remote.transition(io, 'ready', 'POS_VEL', 127, .2)
        self.assertEqual(receipt['kind'], 'trajectory_drive')
        self.assertEqual(receipt['boot_id'], '99')
        self.assertEqual(receipt['lease_id'], 5)
        self.assertEqual(io.events, ['ready'])
        for key, value in [('joint_mask',63), ('hold_for_switch',True), ('motor_speed_limit',.1)]:
            io = IO('POS_VEL'); io.current[key] = value
            with self.assertRaises(RuntimeError):
                remote.transition(io, 'ready', 'POS_VEL', 127, .2)


if __name__ == '__main__':
    unittest.main()

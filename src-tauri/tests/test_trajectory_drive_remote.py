import copy
import importlib.util
from pathlib import Path
from types import SimpleNamespace
import unittest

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

    def trigger(self, name):
        self.events.append(name)
        if self.fail == name:
            raise RuntimeError('acknowledgement unknown')
        if name == 'hold_for_switch':
            self.current['hold_for_switch'] = True
        if name == 'disable':
            self.firmware.mode = 3


class Tests(unittest.TestCase):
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

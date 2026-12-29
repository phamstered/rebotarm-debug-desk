from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch, Mock

import jetson as j


class UpdateTests(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        runtime = patch.object(j, "runtime_environment", return_value={})
        runtime.start()
        self.addCleanup(runtime.stop)
        root = patch.object(j, "ROOT", self.root)
        root.start()
        self.addCleanup(root.stop)
        self.slot = self.root / "release"
        self.ready = self.slot / "swap"
        self.candidate = self.slot / "candidate"
        self.motor = dict(fresh=True, disabled_verified=True, verified_joint_mask=127, enabled_joint_mask=0,
                          switching=False, lease_id=0, error_code=0, fault_code=0, operation_state=2)
        self.tasks = {"position_motion_observe": dict(busy=False, trajectory_drive=dict(hold_for_switch=False))}
        self.current = dict(pid=11, binary="old", device=["1", 2, 3], blocked=[], start="99")

    def test_new_install_requires_v2_action_services_and_hello(self):
        hello = dict(trajectory_action_supported=True, trajectory_task_supported=True)
        self.assertEqual(j.identification_query(hello), "gravity_id_status")
        self.assertNotEqual(j.advertised(hello), list(j.FEATURES))
        hello["identification_action_version"] = 2
        self.assertEqual(j.identification_query(hello), "identification_status")
        self.assertEqual(j.advertised(hello), list(j.FEATURES))
        setup = self.root / "install/setup.bash"
        setup.parent.mkdir()
        setup.touch()
        headers = setup.parent / "microros_stm32h723_bridge/include/microros_stm32h723_bridge"
        paths = ["microros_stm32h723_bridge/action/identification.hpp",
                 "microros_stm32h723_bridge/srv/identification_control.hpp", "identification_manager.hpp",
                 "gravity_regressor.hpp", "friction_regression.hpp", "gravity_profiles.hpp", "gravity_table.hpp",
                 "gravity_table_geometry.hpp"]
        for name in paths:
            path = headers / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("TABLE_Z0_V2 b601-z-xy-j2-j6-v1")
        for part in j.PARTS:
            (self.root / part).mkdir(parents=True, exist_ok=True)
        lock = self.root / "lock"
        with patch.object(j, "SETUP", setup):
            for name in paths:
                (headers / name).unlink()
                with self.assertRaisesRegex(RuntimeError, "控制栈缺少配套"):
                    j.begin(self.root / "slot", lock)
                (headers / name).write_text("TABLE_Z0_V2 b601-z-xy-j2-j6-v1")
            (headers / "gravity_regressor.hpp").write_text("v0")
            with self.assertRaisesRegex(RuntimeError, "控制栈缺少配套"):
                j.begin(self.root / "slot", lock)
        self.assertFalse(lock.exists())

    def test_identification_blocks_updates(self):
        for flag in ("identification_busy", "identification_locked", "gravity_table_hold"):
            drive = self.tasks["position_motion_observe"]["trajectory_drive"]
            drive[flag] = True
            self.assertTrue(j.blockers(self.motor, self.tasks, 0))
            del drive[flag]

    def test_guard_rejects_missing_fields_and_busy_or_enabled_devices(self):
        self.assertFalse(j.blockers(self.motor, self.tasks, 0))
        self.assertTrue(j.blockers(self.motor, self.tasks, 1))
        for key in self.motor:
            incomplete = self.motor.copy()
            del incomplete[key]
            self.assertTrue(j.blockers(incomplete, self.tasks, 0), key)
        for extra in (dict(fresh=False), dict(enabled_joint_mask=1), dict(disabled_verified=False),
                      dict(switching=True), dict(operation_state=1), dict(fault_code=4),
                      dict(lease_id=3), dict(verified_joint_mask=63)):
            self.assertTrue(j.blockers({**self.motor, **extra}, self.tasks, 0))
        for task in ({}, dict(busy=True)):
            self.assertTrue(j.blockers(self.motor, {**self.tasks, "task": task}, 0))
        self.tasks["position_motion_observe"]["trajectory_drive"]["hold_for_switch"] = True
        self.assertTrue(j.blockers(self.motor, self.tasks, 0))

    def test_guard_rechecks_process_after_opening_pidfd(self):
        with patch.object(j.os, "pidfd_open", create=True, return_value=33), \
                patch.object(j.os, "close") as close, \
                patch.object(j.signal, "pidfd_send_signal", create=True) as send:
            for diff in (dict(start="100"), dict(binary="other"), dict(pid=22), dict(clients=1)):
                with patch.object(j, "identity", return_value={**self.current, "clients": 0, **diff}):
                    with self.assertRaises(RuntimeError):
                        j.stop(self.current)
                    send.assert_not_called()
                    close.assert_called_with(33)

    def setup_candidate(self):
        for path in (self.root / j.SRC, self.candidate / j.SRC):
            (path / "config").mkdir(parents=True)
            (path / "config/site").write_text("default")
        (self.root / j.SRC / "extension").write_text("site only")
        (self.candidate / j.BUILD).mkdir(parents=True)
        (self.candidate / j.BUILD / "CMakeCache.txt").write_text("do not relocate")
        (self.candidate / j.BUILD / "bridge_node").write_bytes(b"\0binary")
        (self.candidate / j.EXECUTABLE).parent.mkdir(parents=True)
        (self.candidate / j.EXECUTABLE).symlink_to(self.candidate / j.BUILD / "bridge_node")
        (self.candidate / j.INSTALL / "site").symlink_to(self.candidate / j.SRC / "config/site")
        (self.candidate / j.INSTALL / "setup.sh").write_text(str(self.candidate / j.INSTALL))

    def test_relocate_runtime_without_stale_cache_or_extra_file_deletion(self):
        self.setup_candidate()
        j.prepare(self.candidate, self.ready)
        self.assertEqual((self.ready / j.SRC / "extension").read_text(), "site only")
        self.assertEqual((self.ready / j.EXECUTABLE).readlink(), self.root / j.BUILD / "bridge_node")
        self.assertEqual((self.ready / j.INSTALL / "site").readlink(), self.root / j.SRC / "config/site")
        self.assertEqual((self.ready / j.INSTALL / "setup.sh").read_text(), str(self.root / j.INSTALL))
        self.assertEqual((self.ready / j.BUILD / "bridge_node").read_bytes(), b"\0binary")
        self.assertFalse((self.ready / j.BUILD / "CMakeCache.txt").exists())

    def test_config_conflict_and_outside_links_are_rejected(self):
        self.setup_candidate()
        site = self.root / j.SRC / "config/site"
        site.write_text("local")
        with self.assertRaisesRegex(RuntimeError, "配置"):
            j.prepare(self.candidate, self.ready)
        self.assertEqual(site.read_text(), "local")
        site.write_text("default")
        (self.candidate / j.INSTALL / "outside").symlink_to(self.root / j.SRC / "extension")
        with self.assertRaisesRegex(RuntimeError, "安装链接"):
            j.prepare(self.candidate, self.slot / "other")

    def test_changed_hardware_identity_never_stops_a_process(self):
        with patch.object(j, "inspect", return_value={**self.current, "device": ["2", 2, 3]}), \
                patch.object(j, "stop") as stop:
            with self.assertRaisesRegex(RuntimeError, "变化"):
                j.activate(self.slot, self.current, {})
            stop.assert_not_called()

    def test_partial_exchange_and_failed_launch_reverse_only_completed_steps(self):
        self.setup_candidate()
        j.prepare(self.candidate, self.ready)
        target = dict(binary=j.sha(self.ready / j.BUILD / "bridge_node"))
        for fail_at in (0, 1, 2, 3):
            calls = []
            def swap(path, _):
                calls.append(path.relative_to(self.root))
                if len(calls) == fail_at + 1 and fail_at != 3:
                    raise OSError("exchange")
            child = Mock(pid=17)
            with patch.object(j, "inspect", return_value=self.current), patch.object(j, "stop"), \
                    patch.object(j, "sockets", return_value=([], 0)), patch.object(j, "wait_ready") as ready, \
                    patch.object(j, "exchange", side_effect=swap), \
                    patch.object(j, "launch", side_effect=[OSError("start"), child] if fail_at == 3 else [child]):
                self.assertEqual(j.activate(self.slot, self.current, target)["state"], "restored")
                self.assertEqual(calls, j.PARTS[:fail_at+1] + list(reversed(j.PARTS[:fail_at])))
                ready.assert_called_once_with(17, self.current, self.current["device"])

    def test_active_new_session_must_not_be_interrupted_to_roll_back(self):
        self.setup_candidate()
        j.prepare(self.candidate, self.ready)
        target = dict(binary=j.sha(self.ready / j.BUILD / "bridge_node"))
        child = Mock(pid=21)
        child.poll.return_value = None
        active = dict(self.current, pid=21, blocked=["busy"])
        with patch.object(j, "inspect", side_effect=[self.current, active]), patch.object(j, "stop") as stop, \
                patch.object(j, "exchange") as swap, patch.object(j, "launch", return_value=child), \
                patch.object(j, "wait_ready", side_effect=RuntimeError("new client")):
            with self.assertRaisesRegex(RuntimeError, "busy"):
                j.activate(self.slot, self.current, target)
            stop.assert_called_once_with(self.current)
            self.assertEqual(swap.call_count, 3)

    def test_only_owner_may_release_lock(self):
        lock = self.root / ".console-update-lock"
        lock.mkdir()
        (lock / "owner").write_text("a" * 32)
        with self.assertRaises(RuntimeError):
            j.run("finish", "b" * 32, "id", "version")
        self.assertTrue(lock.exists())
        j.run("finish", "a" * 32, "id", "version")
        self.assertFalse(lock.exists())

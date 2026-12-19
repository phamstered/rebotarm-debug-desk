import hashlib
import importlib.util
import json
import os
from pathlib import Path
import secrets
import shlex
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

SCRIPT = Path(__file__).parents[1] / "src/controller_remote.py"
spec = importlib.util.spec_from_file_location("controller_remote", SCRIPT)
remote = importlib.util.module_from_spec(spec)
spec.loader.exec_module(remote)


def job(command="true"):
    return {"op": "submit", "id": "controller-" + secrets.token_hex(24),
            "command_hash": hashlib.sha256(command.encode()).hexdigest(), "command": command}


class JournalTests(unittest.TestCase):
    def test_stop_rejection_receipt_is_bound_and_queries_do_not_replay(self):
        marker = self.home / 'stop-once'
        command = "printf x >> " + shlex.quote(str(marker)) + "; " + 'printf \'ROBOT_CONSOLE_ARM_RECOVERY={"kind":"stop_rejected","schema_version":1}\\n\'; exit 1'
        request = job(command)
        request['id'] = request['id'].replace('controller-', 'arm-mode-')
        self.cli(request)
        record = self.wait(request)
        self.assertEqual(record['phase'], 'uncertain')
        self.assertEqual(record['recovery'], dict(kind='stop_rejected', schema_version=1))
        self.assertEqual(record['exit_code'], 1)
        self.assertFalse(record['timed_out'])
        self.cli(request)
        self.assertEqual(marker.read_text(), 'x')
        other = job(command)
        remote.worker(self.root, self.reserve(other), command)
        self.assertNotIn('recovery', self.read(other))

    def test_stop_wait_expiry_receipt_is_bound_and_queries_do_not_replay(self):
        marker = self.home / 'stop-once'
        command = "printf x >> " + shlex.quote(str(marker)) + "; " + 'printf \'ROBOT_CONSOLE_ARM_RECOVERY={"kind":"stop_wait_expired","schema_version":1}\\n\'; exit 1'
        request = job(command)
        request['id'] = request['id'].replace('controller-', 'arm-mode-')
        self.cli(request)
        record = self.wait(request)
        self.assertEqual(record['phase'], 'uncertain')
        self.assertEqual(record['recovery'], dict(kind='stop_wait_expired', schema_version=1))
        self.assertEqual(record['exit_code'], 1)
        self.assertFalse(record['timed_out'])
        self.cli(request)
        self.assertEqual(marker.read_text(), 'x')
        other = job(command)
        remote.worker(self.root, self.reserve(other), command)
        self.assertNotIn('recovery', self.read(other))

    def test_planner_failure_preserves_recovery_receipt_without_claiming_success(self):
        command = '''printf 'ROBOT_CONSOLE_ARM_RECOVERY={"kind":"planner_failed","schema_version":1}\\n'; exit 1'''
        request = job(command)
        request['id'] = request['id'].replace('controller-', 'arm-mode-')
        remote.worker(self.root, self.reserve(request), command)
        record = self.read(request)
        self.assertEqual(record['phase'], 'uncertain')
        self.assertEqual(record['exit_code'], 1)
        self.assertFalse(record['timed_out'])
        self.assertEqual(record['recovery'], dict(kind='planner_failed', schema_version=1))
        request = job(command)
        remote.worker(self.root, self.reserve(request), command)
        self.assertNotIn('recovery', self.read(request))

    def test_failed_arm_audit_requires_a_known_exit_and_never_writes_the_journal(self):
        request = job("exit 1")
        request["id"] = request["id"].replace("controller-", "arm-mode-")
        record = self.reserve(request)
        record.update(phase="uncertain", started=True, exit_code=1, timed_out=False)
        remote.write_record(self.root, record)
        path = self.root / (request["id"] + ".json")
        before = path.read_bytes()
        with patch.object(remote, "arm_processes_quiescent", return_value=True) as probe:
            value = remote.audited_query(self.root, request["id"], request["command_hash"], 198)
            self.assertTrue(value["arm_quiescent"])
            probe.assert_called_once_with(198)
        self.assertEqual(path.read_bytes(), before)
        for changes in [dict(timed_out=True), dict(exit_code=None), dict(exit_code=-9),
                        dict(exit_code=True), dict(phase="running"), dict(started=False)]:
            remote.write_record(self.root, dict(record, **changes))
            with patch.object(remote, "arm_processes_quiescent") as probe:
                result = remote.audited_query(self.root, request["id"], request["command_hash"], 198)
                self.assertNotIn("arm_quiescent", result)
                probe.assert_not_called()
        remote.write_record(self.root, record)
        with patch.object(remote, "arm_processes_quiescent", return_value=False):
            self.assertFalse(remote.audited_query(self.root, request["id"], request["command_hash"], 198)["arm_quiescent"])

    def test_arm_absence_probe_includes_late_launchers_and_fails_closed(self):
        proc = self.home / "proc"
        proc.mkdir()
        def process(pid, command, domain=198):
            folder = proc / str(pid); folder.mkdir(exist_ok=True)
            (folder / "cmdline").write_bytes(command)
            (folder / "stat").write_text(f"{pid} (fixture) S 1 0 0")
            (folder / "environ").write_bytes(f"ROS_DOMAIN_ID={domain}".encode())
            return folder
        process(42, b"query")
        with patch.object(remote.os, "getpid", return_value=42):
            self.assertTrue(remote.arm_processes_quiescent(198, proc, self.home))
            for marker in [b"ros2_control_node", b"controller_manager/spawner", b"start_arm_teleop.sh",
                           b"stm32h723_arm.launch.py", b"trajectory_mit.launch.py", b"trajectory_pos_vel.launch.py",
                           b"ros2 control switch_controllers", b"python3 -c controller_manager client"]:
                folder = process(43, marker)
                self.assertFalse(remote.arm_processes_quiescent(198, proc, self.home))
                (folder / "environ").write_bytes(b"ROS_DOMAIN_ID=197")
                self.assertTrue(remote.arm_processes_quiescent(198, proc, self.home))
                (folder / "environ").unlink()
                self.assertFalse(remote.arm_processes_quiescent(198, proc, self.home))
            (folder / "cmdline").write_bytes(b"unrelated")
            receipt = self.home / ".cache/robot-console/arm-teaching.pid"
            receipt.parent.mkdir(parents=True, exist_ok=True); receipt.write_text("43")
            self.assertFalse(remote.arm_processes_quiescent(198, proc, self.home))
            receipt.write_text("999")
            self.assertTrue(remote.arm_processes_quiescent(198, proc, self.home))
            receipt.write_text("unknown")
            self.assertFalse(remote.arm_processes_quiescent(198, proc, self.home))
            self.assertFalse(remote.arm_processes_quiescent(None, proc, self.home))

    def test_trajectory_receipt_is_preserved_without_reexecuting_switch(self):
        receipt = dict(kind="trajectory_drive", schema_version=1, drive_mode="POS_VEL", boot_id="99", control_epoch=7, source_id="42", lease_id=8, joint_mask=127, motor_speed_limit=.2)
        line = "ROBOT_CONSOLE_TRAJECTORY_RECEIPT=" + json.dumps(receipt)
        request = job("printf '%s\\n' " + shlex.quote(line))
        request["id"] = request["id"].replace("controller-", "arm-mode-")
        self.cli(request, discard_reply=True)
        result = self.wait(request)
        self.assertEqual(result["phase"], "succeeded")
        self.assertEqual(result["receipt"], receipt)

    def test_manager_receipt_is_bound_to_one_submission_and_survives_lost_reply(self):
        marker = self.home / "manager-once"
        receipt = {"action":"load", "ok":False, "fingerprint":"a"*64, "message":"one: configure failed"}
        line = "ROBOT_CONSOLE_MANAGER_RECEIPT=" + json.dumps(receipt)
        command = "printf x >> " + shlex.quote(str(marker)) + "; printf '%s\\n' " + shlex.quote(line)
        request = job(command); request["id"] = request["id"].replace("controller-", "arm-mode-")
        self.cli(request, discard_reply=True)
        proof = self.wait(request)
        self.assertEqual(proof["phase"], "succeeded")
        self.assertEqual(proof["receipt"], receipt)
        self.cli(request)
        self.assertEqual(marker.read_text(), "x")

    def test_bag_receipt_bound_to_single_execution_and_missing_receipt_is_uncertain(self):
        marker = self.home / "bag-once"
        receipt = {"kind": "play", "active": True, "pid": 42, "domain": 197,
                   "processIdentity": "a" * 64, "pathHash": "b" * 64}
        line = "ROBOT_CONSOLE_BAG_RECEIPT=" + json.dumps(receipt)
        command = "printf x >> " + shlex.quote(str(marker)) + "; printf '%s\\n' " + shlex.quote(line)
        request = job(command); request["id"] = request["id"].replace("controller-", "bag-")
        self.cli(request, discard_reply=True)
        proof = self.wait(request)
        self.assertEqual(proof["phase"], "succeeded")
        self.assertEqual(proof["receipt"], receipt)
        self.cli(request); self.assertEqual(marker.read_text(), "x")
        for command in ["true", "printf 'ROBOT_CONSOLE_BAG_RECEIPT=broken\\n'", "printf 'ROBOT_CONSOLE_COLLECTION_RECEIPT={}\\n'"]:
            invalid = job(command); invalid["id"] = invalid["id"].replace("controller-", "bag-")
            remote.worker(self.root, self.reserve(invalid), command)
            self.assertEqual(self.read(invalid)["phase"], "uncertain")

    def test_collection_command_limit_includes_shell_quoted_configuration(self):
        request = job("x" * 40000)
        request["id"] = request["id"].replace("controller-", "collection-")
        remote.request(request)
        request["command"] = "x" * 131073
        request["command_hash"] = hashlib.sha256(request["command"].encode()).hexdigest()
        with self.assertRaisesRegex(ValueError, "invalid command"):
            remote.request(request)

    def test_collection_receipt_survives_lost_reply_and_cannot_reexecute(self):
        marker = self.home / "collection-once"
        receipt = {"state": "idle", "managed": True, "pid": 42, "processIdentity": "123", "recording": False,
                   "pendingFrames": 0, "savedEpisodes": 3, "datasetHash": "a" * 64}
        line = "ROBOT_CONSOLE_COLLECTION_RECEIPT=" + json.dumps(receipt)
        command = "sleep 0.15; printf x >> " + shlex.quote(str(marker)) + "; printf '%s\\n' " + shlex.quote(line)
        request = job(command)
        request["id"] = request["id"].replace("controller-", "collection-")
        with patch.object(remote, "COMMAND_TIMEOUT", 0.05):
            remote.submit(self.root, request["id"], request["command_hash"], command)
        proof = self.wait(request)
        self.assertEqual(proof["phase"], "succeeded")
        self.assertEqual(proof["receipt"], receipt)
        self.cli(request)
        self.assertEqual(marker.read_text(), "x")
        self.assertEqual(self.read(request)["receipt"], receipt)

    def test_collection_exit_zero_without_bounded_receipt_never_proves_success(self):
        for line in ["nothing", "ROBOT_CONSOLE_COLLECTION_RECEIPT=invalid", "ROBOT_CONSOLE_COLLECTION_RECEIPT=" + json.dumps({"large": "x" * 3000})]:
            command = "printf '%s\\n' " + shlex.quote(line)
            request = job(command)
            request["id"] = request["id"].replace("controller-", "collection-")
            remote.worker(self.root, self.reserve(request), command)
            self.assertEqual(self.read(request)["phase"], "uncertain")

    def test_arm_progress_and_log_tail_fit_record_even_with_invalid_utf8(self):
        command = f"{shlex.quote(sys.executable)} -c 'import sys; sys.stdout.buffer.write(b\"ARM_STAGE|startup|\" + bytes([255])*2000 + b\"\\n\" + bytes([255])*5000)'"
        request = job(command)
        request["id"] = request["id"].replace("controller-", "arm-mode-")
        remote.worker(self.root, self.reserve(request), command)
        proof = remote.query(self.root, request["id"], request["command_hash"])
        self.assertEqual(proof["phase"], "succeeded")
        self.assertLessEqual(len(proof["progress"]), 512)
        self.assertLess((self.root / (request["id"] + ".json")).stat().st_size, remote.MAX_RECORD_BYTES)

    def test_arm_deadline_does_not_inherit_short_controller_timeout(self):
        short = job("sleep 0.3")
        arm = job("sleep 0.3")
        arm["id"] = arm["id"].replace("controller-", "arm-mode-")
        with patch.object(remote, "COMMAND_TIMEOUT", 0.05):
            remote.submit(self.root, short["id"], short["command_hash"], short["command"])
            remote.submit(self.root, arm["id"], arm["command_hash"], arm["command"])
        self.assertTrue(self.wait(short)["timed_out"])
        result = self.wait(arm)
        self.assertEqual(result["phase"], "succeeded")
        self.assertFalse(result["timed_out"])

    def test_arm_policy_records_progress_and_only_executes_once(self):
        marker = self.home / "arm-once"
        request = job("printf 'ARM_STAGE|startup|starting\\n'; sleep 0.3; printf x >> " + shlex.quote(str(marker)))
        request["id"] = request["id"].replace("controller-", "arm-mode-")
        self.cli(request, discard_reply=True)
        deadline = time.monotonic() + 4
        while time.monotonic() < deadline:
            proof = self.read(request)
            if proof.get("progress") == "ARM_STAGE|startup|starting":
                break
            time.sleep(0.01)
        self.assertEqual(proof.get("progress"), "ARM_STAGE|startup|starting")
        self.assertEqual(self.wait(request)["phase"], "succeeded")
        self.cli(request)
        self.assertEqual(marker.read_text(), "x")
        large = job("#" + "x" * 40000)
        with self.assertRaises(ValueError):
            remote.request(large)
        large["id"] = large["id"].replace("controller-", "arm-mode-")
        remote.request(large)
        too_large = job("#" + "x" * 131072)
        too_large["id"] = too_large["id"].replace("controller-", "arm-mode-")
        with self.assertRaises(ValueError):
            remote.request(too_large)

    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.home = Path(self.directory.name)
        self.root = self.home / ".cache/rebotarm-debug-desk/controller-operations-v1"

    def cli(self, value, discard_reply=False):
        result = subprocess.run([sys.executable, str(SCRIPT)], input=json.dumps(value).encode(),
                                stdout=subprocess.DEVNULL if discard_reply else subprocess.PIPE,
                                stderr=subprocess.PIPE, env={**os.environ, "HOME": str(self.home)}, timeout=5)
        self.assertEqual(result.returncode, 0, result.stderr.decode())
        return None if discard_reply else json.loads(result.stdout)

    def read(self, request):
        return self.cli({key: value for key, value in dict(request, op="query").items() if key != "command"})

    def wait(self, request):
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            value = self.read(request)
            if value["phase"] in ("succeeded", "rejected", "uncertain"):
                return value
            time.sleep(0.01)
        self.fail("detached worker did not finish")

    def test_parent_exits_and_lost_reply_recovers_without_resubmission(self):
        output = self.home / "one execution"
        request = job(f"sleep 0.3; printf done >> {shlex.quote(str(output))}")
        self.cli(request, discard_reply=True)
        self.assertFalse(output.exists(), "parent must exit before delayed work finishes")
        result = self.wait(request)
        self.assertEqual(result["phase"], "succeeded")
        self.assertEqual(result["exit_code"], 0)
        self.assertFalse(result["timed_out"])
        self.assertEqual(output.read_text(), "done")
        for _ in range(3):
            self.read(request)
        self.assertEqual(output.read_text(), "done", "query must not execute")

    def test_duplicate_submit_is_idempotent_and_wrong_payload_cannot_take_over(self):
        output = self.home / "count"
        request = job(f"sleep 0.15; printf x >> {shlex.quote(str(output))}")
        self.cli(request)
        self.cli(request)
        changed = job("printf BAD")
        changed["id"] = request["id"]
        with self.assertRaisesRegex(ValueError, "another command"):
            remote.reserve(self.root, changed["id"], changed["command_hash"])
        self.assertEqual(self.wait(request)["phase"], "succeeded")
        self.cli(request)
        self.assertEqual(output.read_text(), "x")

    def reserve(self, request):
        return remote.reserve(self.root, request["id"], request["command_hash"])[0]

    def test_nonzero_and_timeout_are_not_completed_ros_service_proof(self):
        for command, timeout in [("exit 2", 2), ("sleep 3", 0.05)]:
            request = job(command)
            remote.worker(self.root, self.reserve(request), command, timeout)
            value = remote.query(self.root, request["id"], request["command_hash"])
            self.assertEqual(value["phase"], "uncertain")
            self.assertTrue(value["started"])
            self.assertEqual(value["timed_out"], command.startswith("sleep"))

    def test_spawn_rejection_is_proven_before_execution_and_record_write_precedes_launch(self):
        request = job()
        record = self.reserve(request)
        with patch.object(remote.subprocess, "Popen", side_effect=OSError("cannot spawn")):
            remote.worker(self.root, record, request["command"])
        proof = remote.query(self.root, request["id"], request["command_hash"])
        self.assertEqual(proof["phase"], "rejected")
        self.assertFalse(proof["started"])
        with patch.object(remote, "write_record", side_effect=OSError("disk full")), patch.object(remote.subprocess, "Popen") as spawn:
            with self.assertRaises(OSError):
                remote.worker(self.root, record, request["command"])
            spawn.assert_not_called()

    def test_missing_query_never_creates_or_executes_and_payload_is_strict(self):
        request = job("echo no")
        self.assertEqual(remote.query(self.root, request["id"], request["command_hash"])["phase"], "unknown")
        self.assertFalse(self.root.exists())
        for change in [{"id": "../escape"}, {"command_hash": "bad"}, {"op": "query"}, {"command": "other"}]:
            with self.assertRaises(ValueError):
                remote.request({**request, **change})

    def test_bounded_retention_never_evicts_unresolved_records(self):
        with patch.object(remote, "MAX_RECORDS", 3):
            pending = [job() for _ in range(3)]
            for request in pending:
                self.reserve(request)
            with self.assertRaisesRegex(ValueError, "unresolved"):
                self.reserve(job())
            remote.worker(self.root, self.reserve(pending[0]), "true")
            self.reserve(job())
            self.assertEqual(len(list(self.root.glob("controller-*.json"))), 3)
            self.assertEqual(remote.query(self.root, pending[0]["id"], pending[0]["command_hash"])["phase"], "unknown")
            self.assertEqual(remote.query(self.root, pending[1]["id"], pending[1]["command_hash"])["phase"], "reserved")

    def test_arm_failure_keeps_first_error_before_cleanup_noise(self):
        command = "printf '[ros2_control_node] [ERROR] confirmed MIT without V2 ownership\\n'; " +             "printf '%s\\n' " + shlex.quote("cleanup shutdown noise " * 300) + "; exit 1"
        request = job(command)
        request["id"] = request["id"].replace("controller-", "arm-mode-")
        remote.worker(self.root, self.reserve(request), command)
        record = self.read(request)
        self.assertEqual(record["phase"], "uncertain")
        self.assertIn("confirmed MIT without V2 ownership", record["message"])
        self.assertIn("cleanup shutdown noise", record["message"])
        self.assertLessEqual(len(record["message"]), 2048)

    def test_output_is_bounded_and_invalid_record_or_symlink_fails_closed(self):
        request = job(f"{shlex.quote(sys.executable)} -c 'print(\"x\" * 1000000)'")
        remote.worker(self.root, self.reserve(request), request["command"])
        path = self.root / (request["id"] + ".json")
        self.assertLess(path.stat().st_size, remote.MAX_RECORD_BYTES)
        record = remote.query(self.root, request["id"], request["command_hash"])
        self.assertLessEqual(len(record["message"]), 2048)
        path.write_text(json.dumps(dict(record, exit_code=1)))
        with self.assertRaisesRegex(ValueError, "success proof"):
            remote.query(self.root, request["id"], request["command_hash"])
        link = self.home / "link"
        link.symlink_to(self.root)
        with self.assertRaises(ValueError):
            remote.query(link, request["id"], request["command_hash"])


if __name__ == "__main__":
    unittest.main()

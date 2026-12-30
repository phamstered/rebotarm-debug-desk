#!/usr/bin/env python3
"""Paired stack/Bridge smoke test, only in a network-isolated Linux container.

Load the two colcon overlays. Add the matching stack package test directory to
PYTHONPATH. Reuse its mock-MCU launcher, controller readiness and safe shutdown.
--full --measured-j123 injects recorded hold angles with independent synthetic torque.
--full and --wide fit 12 or 24 poses. --preset friction tests the regular JTC.
TEST_COMPENSATION=1 with --full in MIT tests actual apply, readback, a friction
sweep with the learned model and rollback, all in this mock-only namespace.
TEST_GRAVITY_TABLE_HOLD=1 injects low synthetic feedback and checks the latched stop.
"""
import json
import math
import statistics
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
import uuid
from contextlib import contextmanager

# Docker may expose inactive tunnel devices in a network-less namespace.
up = {p.parent.name for p in Path("/sys/class/net").glob("*/flags") if int(p.read_text(), 16) & 1}
if (os.environ.get("ROS_LOCALHOST_ONLY") != "1" or os.environ.get("ROS_DOMAIN_ID") != "209"
        or up != {"lo"}
        or os.environ.get("ROS_DISCOVERY_SERVER")):
    raise SystemExit("Requires an isolated container (--network none), ROS_LOCALHOST_ONLY=1 and ROS_DOMAIN_ID=209")
if not __debug__:
    raise SystemExit("Run without Python optimization to retain assertions")

from ament_index_python.packages import get_package_prefix
import smoke_gravity_controller as stack

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "bridge/easy_debug_bridge/test"))
from ros_test_websocket import WebSocket, wait_for


class Monitor(WebSocket):
    def __init__(self, port):
        super().__init__(port)
        self.socket.settimeout(20)
        self.states = []

    def receive(self):
        row = super().receive()
        if row.get("op") == "identification_feedback":
            state = row["state"]
            assert row["command_id"] == state["command_id"]
            if not self.states or self.states[-1]["stage"] != state["stage"]:
                print(state["kind"], state["pose_index"] + 1, state["stage"], flush=True)
            assert state["sequence"] > (self.states[-1]["sequence"] if self.states else 0)
            self.states.append(state)
        return row


def connect(port):
    try:
        return Monitor(port)
    except OSError:
        return None


# Sensor overrides only, never goals. Pose 5 uses a previous stationary
# observation at the same nominal target, not the superseded path.
HOLDS = {
    1: [.414474, -.291638, -.299649, .277523, .239758, .340085],
    2: [-.419051, -.291257, -.300031, -.304990, .239758, -.341611],
    3: [.408751, -1.078622, -.744450, .279812, -.247005, .340085],
    5: [.408751, -.332074, -1.215571, .279812, .235943, -.341611],
}


def exercise(ws, peer, preset, full, beta=None):
    assert ws.request("hello")["identification_action_version"] == 2
    kind = "friction" if preset == "friction" else "gravity"
    other = "gravity" if kind == "friction" else "friction"
    mode = "POS_VEL" if peer.pos_vel_gravity else "MIT"
    plateau = kind == "gravity" and peer.pos_vel_gravity and os.environ.get("TEST_POS_PLATEAU") == "1"
    measured = kind == "gravity" and getattr(peer, "measured_j123", False)

    def ready():
        drive = ws.request("position_motion_observe").get("trajectory_drive", {})
        controllers = ws.request("controllers_info")
        return (drive.get("ready") and drive["identification_action_version"] == 2
                and not drive["identification_busy"] and not drive["identification_locked"]
                and drive["drive_mode"] == mode and drive["joint_mask"] == 127
                and controllers.get("fresh") and controllers["has_snapshot"])

    wait_for(ready, timeout=15)
    helper = Path(__file__).resolve().parents[1] / "src-tauri/src/trajectory_drive_remote.py"
    overlay = Path(get_package_prefix("microros_stm32h723_bridge")).parent.parent
    result = subprocess.run([sys.executable, helper, "ready", "--drive", mode, "--mask", "127", "--speed", str(peer.speed_limit)],
                            text=True, stdout=subprocess.PIPE, check=True, timeout=30,
                            env=dict(os.environ, LEADER_FOLLOWER_WS=str(overlay)))
    receipt = json.loads(result.stdout.split("ROBOT_CONSOLE_TRAJECTORY_RECEIPT=")[1])
    live = ws.request("position_motion_observe")["trajectory_drive"]
    for key in ("drive_mode", "joint_mask", "motor_speed_limit", "boot_id", "control_epoch", "source_id", "lease_id"):
        assert receipt[key] == live[key], (receipt, live)
    print("PASS native readiness receipt and WebSocket identity agree", mode, flush=True)

    def manage(op, **fields):
        reply = ws.request("identification_server", operation=op, kind=kind, **fields)
        assert reply["op"] == "identification_server", reply
        return reply["state"]

    assert ws.request("gravity_id_send_goal", command_id="legacy")["op"] == "error"
    initial = list(peer.model.position)
    manage("stop_server")
    wait_for(lambda: manage("get_status")[kind] == "off")
    assert manage("start_server")[kind] == "ready"
    if kind == "friction":
        peer.simulate_friction = True
        profile = os.environ.get("TEST_SWEEP_PROFILE") or "standard"
        cfg = dict(drive=mode, profile=profile, axis=1, max_effort_nm=10., timeout_ms=250)
    else:
        cfg = stack.settings(peer)
        if plateau:
            cfg.update(sampling_policy="pos_vel_plateau", settle_s=.30, window_s=.20)
        if os.environ.get("TEST_GRAVITY_SPEED"):
            cfg.update(speed=float(os.environ["TEST_GRAVITY_SPEED"]))

    def execute(cancel=False, trip=False, shutdown=False):
        wait_for(ready)
        wait_for(lambda: manage("get_status")["start_check"]["ready"], timeout=8)
        plan = manage("preview", settings=cfg)
        assert plan["drive"] == mode and plan["clearance_mm"] >= 80, plan
        assert plan["start_quiet_ms"] == 300 and plan["start_tolerance_rad"] == .03
        assert not plan["start_check"]["invalidated"]
        if measured:
            assert plan["settings"]["sampling_policy"] == "measured_j123"
            assert plan["tolerance_by_joint_rad"] == [.055, .04, .065, .03, .03, .03]
        if plateau:
            assert plan["motor_speed_limit"] == peer.speed_limit
            assert plan["settings"] == cfg and "tolerance_by_joint_rad" not in plan
        expected = "none" if peer.pos_vel_gravity else ("regressor" if beta else "urdf")
        assert plan["gravity_source"] == expected and plan.get("gravity_beta") == beta, plan
        if kind == "gravity":
            assert plan["rank"] == 10 and len(plan["segments"]) == peer.count
        else:
            assert plan["scene"] == "move_group", plan
        assert max(abs(a-b) for a, b in zip(initial, peer.model.position)) < .0001
        command = str(uuid.uuid4())
        args = dict(command_id=command, kind=kind, preview_id=plan["preview_id"])
        assert ws.request("identification_send_goal", **args)["op"] == "error"
        ws.states.clear()
        response = ws.request("identification_send_goal", confirmation="ARMED", **args)
        assert response.get("accepted"), response
        assert ws.request("identification_send_goal", kind=other, command_id=str(uuid.uuid4()),
                          preview_id=plan["preview_id"], confirmation="ARMED")["op"] == "error"
        assert not ws.request("identification_cancel", command_id="foreign")["accepted"]
        interrupted = injected = False
        deadline = time.monotonic() + plan["duration_s"] * 1.6 + 35
        try:
            while time.monotonic() < deadline:
                status = ws.request("identification_task_status", command_id=command)
                assert status.get("known"), status
                if status.get("terminal"):
                    assert not status["busy"] and status["result"]["command_id"] == command, status
                    report = status["result"]["report"]
                    assert status["result"]["bridge_stop_verified"] is True
                    assert report["stop_verified"] == status["result"]["stop_verified"]
                    assert report["outcome"] == status["result"]["task_phase"]
                    assert all(s["session"] == plan["session"] for s in ws.states)
                    return status["result"]
                ws.request("identification_heartbeat", command_id=command)
                if not interrupted and any("jtc_goal" in s for s in ws.states):
                    interrupted = True
                    if cancel:
                        assert ws.request("identification_cancel", command_id=command)["accepted"]
                    if shutdown:
                        assert manage("stop_server")[kind] == "stopping"
                    if trip:
                        peer.feedback_positions = dict(enumerate([.45, -1.1, -.35, .3, -.25, .35]))
                if peer.measured and not (cancel or trip or shutdown):
                    if not injected and peer.model.position[0] > .41:
                        peer.feedback_positions = {0: .414474, 2: -.299649}
                        injected = True
                    if injected and peer.model.position[0] < .39:
                        peer.feedback_positions = {}
                if measured and ws.states and not (cancel or trip or shutdown):
                    # Keep each reading through planning and both start fences.
                    # Release it when the mock drive actually leaves that setpoint.
                    pose = ws.states[-1]["pose_index"] + 1
                    if injected:
                        previous = plan["segments"][injected - 1]["target"]
                        if max(abs(a-b) for a, b in zip(peer.model.position, previous)) > .015:
                            peer.feedback_positions = {}
                            injected = False
                    if not injected and pose in HOLDS:
                        target = plan["segments"][pose - 1]["target"]
                        if max(abs(a-b) for a, b in zip(peer.model.position, target)) <= .012:
                            peer.feedback_positions = dict(enumerate(HOLDS[pose]))
                            injected = pose
                time.sleep(.045 if peer.measured or measured else .12)
            raise AssertionError((status, ws.states[-1:]))
        finally:
            peer.feedback_positions = {}

    if kind == "gravity":
        canceled = execute(cancel=True)
        assert canceled["task_phase"] == "canceled" and canceled["stop_verified"], canceled
        assert canceled["report"]["trace_id"] == ws.states[-1]["goal_uuid"]
        assert canceled["report"]["trace_complete"] and not canceled["report"]["applicable"]
        print("PASS preview, confirmation, exclusivity, cancellation and stop proof", flush=True)
        initial = list(peer.model.position)
        if os.environ.get("TEST_STOP_SERVER") == "1":
            stopped = execute(shutdown=True)
            assert stopped["task_phase"] == "canceled" and stopped["stop_verified"], stopped
            wait_for(lambda: manage("get_status")[kind] == "off")
            assert manage("start_server")[kind] == "ready"
            print("PASS stop_server cancels this goal, verifies rest, then retires the server", flush=True)
            initial = list(peer.model.position)
    if os.environ.get("TEST_GRAVITY_TABLE_HOLD") == "1":
        assert kind == "gravity" and not full
        failed = execute(trip=True)
        assert failed["report"]["trace_id"] == ws.states[-1]["goal_uuid"]
        assert failed["report"]["trace_complete"] and not failed["report"]["applicable"]
        assert failed["task_phase"] == "failed" and "桌面净空不足" in failed["message"], failed
        live = ws.request("position_motion_observe")["trajectory_drive"]
        assert live["hold_for_switch"] and live["gravity_table_hold"] and not live["ready"], live
        assert ws.request("identification_server", kind=kind, operation="preview", settings=cfg)["op"] == "error"
        print("PASS table guard and terminal only after verified stationary hold", mode, flush=True)
        return
    if full or kind == "friction":
        fit = execute()
        assert fit["success"] and fit["stop_verified"] and fit["task_phase"] == "succeeded", fit
        report = fit["report"]
        assert report["kind"] == kind and report["schema"] == "rebotarm.identification.v2"
        assert report["applicable"] and report["trace_id"] and report["min_live_mm"] >= 60
        folder = Path(os.environ["REBOTARM_DYNAMICS_TRACE_DIR"])
        with (folder / (report["trace_id"] + ".jsonl")).open() as events:
            header = json.loads(next(events))
            assert header["goal_uuid"] == report["trace_id"]
            assert header["gravity_model_id"] == report["model_id"]
            assert header["gravity_source"] == report["preview"]["gravity_source"]
            assert header.get("gravity_beta") == report["preview"].get("gravity_beta") == beta
            assert header["preview_id"] == report["preview"]["preview_id"]
            assert header["command_id"] == report["command_id"]
            if measured:
                assert header["mode"] == 9 and header["sampling_policy"] == "measured_j123"
                assert header["tolerance_by_joint_rad"] == report["preview"]["tolerance_by_joint_rad"]
            if kind == "gravity":
                assert header["transition_speed_rad_s"] == cfg["speed"]
            if plateau:
                assert header["sampling_policy"] == "pos_vel_plateau" and header["observation_s"] == 2.
                assert header["drift_rad"] == .002 and header["speed_rad_s"] == .02
                assert not report["review_poses"]
                for w in report["windows"]:
                    assert w["min_sample_clearance_mm"] >= 80 and w["count"] >= 10
                    assert int(w["last_ns"]) - int(w["first_ns"]) >= 200000000
            frames, captured, previous = 0, 0, 0
            accepted = {}
            sweep_origins, sweep_targets = set(), set()
            last_phase = None
            for line in events:
                row = json.loads(line)
                if row["kind"] != "state":
                    continue
                frames += 1
                stamp = int(row["source_ns"])
                assert stamp > previous
                previous = stamp
                last_phase = row["phase"]
                assert last_phase != "ABORTING"
                captured += last_phase == "CAPTURING"
                if kind == "gravity" and last_phase == "CAPTURING":
                    accepted.setdefault(row["pose"], []).append(row)
                if "sweep_band" in row:
                    assert kind == "friction" and last_phase == "MOVING"
                    origin = int(row["sweep_origin_ns"])
                    assert 0 < origin < stamp
                    sweep_origins.add(origin)
                    sweep_targets.add((row["sweep_band"], row["target_speed_rad_s"]))
            assert frames == report["raw_frames"], (frames, report["raw_frames"])
            assert last_phase == "VERIFY_STOP"
            if kind == "gravity":
                assert captured == report["selected_frames"] and not sweep_targets
                for window in report["windows"]:
                    readings = accepted[window["pose"]]
                    assert len(readings) == window["count"]
                    for j in range(6):
                        tau = [r["effort"][j] for r in readings]
                        quality = window["stability"]
                        assert math.isclose(quality["effort_std_nm"][j], statistics.pstdev(tau), abs_tol=1e-9)
                        assert math.isclose(quality["effort_span_nm"][j], max(tau) - min(tau), abs_tol=1e-9)
                        assert quality["velocity_peak_rad_s"][j] <= .02
            else:
                speeds = report["preview"]["segments"][0]["speeds"]
                assert len(sweep_origins) == 1
                assert sweep_targets == {(0, 0.)} | {
                    (i, sign * value) for i, value in enumerate(speeds, 1) for sign in (1, -1)}
        if os.environ.get("WRITE_TEST_FIXTURE") == "1":
            path = folder / ("friction-test.json" if beta else "websocket-test.json")
            feedback = [row for i, row in enumerate(ws.states) if not i or row["stage"] != ws.states[i-1]["stage"]]
            path.write_text(json.dumps(dict(plan=report["preview"], feedback=feedback, result=fit)))
        if kind == "gravity":
            assert report["rank"] == 10 and len(report["beta"]) == 10
            assert report["pose_count"] == len(report["windows"]) == peer.count
            assert report["validation_error"] < 1.e-4 < report["baseline_error"]
            assert {s["pose_index"] for s in ws.states if s["stage"] == "CAPTURING"} == set(range(peer.count))
            if measured:
                assert report["review_poses"] == sorted(HOLDS), report["review_poses"]
                for window in report["windows"]:
                    assert window["min_sample_clearance_mm"] >= 80
                    pose = window["pose"]
                    if pose in HOLDS:
                        assert window["review_mask"] == (7 if pose == 5 else 5), window
                        assert max(abs(a-b) for a, b in zip(window["position"], HOLDS[pose])) < 1.e-6
            if peer.measured:
                assert 1 in report["review_poses"] and report["windows"][0]["review_mask"] == 5, report
                for j, value in [(0, .414474), (2, -.299649)]:
                    assert abs(report["windows"][0]["position"][j] - value) < 1.e-6
            print("PASS", peer.count, mode, report["validation_error"], report["review_poses"], flush=True)
        else:
            assert {"FORWARD", "REVERSE", "PAIRING", "FITTING"} <= {s["stage"] for s in ws.states}
            assert report["axis"] == 1 and len(report["bands"]) == (3 if profile == "triple" else 2), report
            assert abs(report["joints"][0]["coulomb_nm"] - .15) < .02
            assert abs(report["joints"][0]["viscous_nm_s_rad"] - .25) < .08
            print("PASS friction", report["joints"][0], flush=True)
    manage("stop_server")
    wait_for(lambda: manage("get_status")[kind] == "off")
    assert not peer.stops and not peer.errors and not peer.model.fault_code
    assert not json.loads(peer.trigger("trajectory_drive_status"))["hold_for_switch"]
    assert abs(peer.model.position[6] + 1) < .0001 and peer.model.enabled_joint_mask == 127
    return report if full or kind == "friction" else None


def check_compensation(ws, peer, gravity):
    # This entry point is fenced to a network-less Linux fixture above.
    assert gravity["kind"] == "gravity" and gravity["preview"]["drive"] == "MIT"
    pkg = "microros_stm32h723_bridge"
    tool = Path(get_package_prefix(pkg)) / "lib" / pkg / "apply_identification.py"
    joints = [f"joint{i}" for i in range(1, 7)]

    def update(selected, *args):
        response = subprocess.run([sys.executable, str(tool), *args, "--joints", *selected,
                                   "--apply", "--confirm", "ARMED"],
                                  capture_output=True, check=False, timeout=20, text=True)
        assert response.returncode == 0, (response.stdout, response.stderr)
        return json.loads(response.stdout.strip().splitlines()[-1])["verified"]

    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "report.json"
        path.write_text(json.dumps(gravity))
        active = update(joints, "--report", str(path))
        assert active == {"gravity_enabled": True, "gravity_beta": gravity["beta"]}
        try:
            peer.measured = False
            sweep = exercise(ws, peer, "friction", False, gravity["beta"])
            path.write_text(json.dumps(sweep))
            row = update(["joint1"], "--report", str(path))
            assert row["friction_enabled"] == [True] + [False] * 5
            assert row["friction_coulomb_nm"][0] == sweep["joints"][0]["coulomb_nm"]
            assert not any(update(["joint1"], "--disable-friction")["friction_enabled"])
        finally:
            assert update(joints, "--reset-gravity") == {"gravity_enabled": False, "gravity_beta": [0.] * 10}
    print("PASS simulated apply, readback, pinned gravity in sweep, friction disable and gravity reset", flush=True)



@contextmanager
def model_server(preset):
    if preset != "friction":
        yield
        return
    # Use the desktop's actual lifecycle helper, including controller discovery.
    helper = Path(__file__).resolve().parents[1] / "src-tauri/src/moveit_lifecycle.py"
    with tempfile.TemporaryDirectory() as home:
        env = dict(os.environ, HOME=home)
        try:
            subprocess.run([sys.executable, helper, "start"], env=env, check=True, timeout=48)
            yield
        finally:
            subprocess.run([sys.executable, helper, "stop"], env=env, check=True, timeout=48)


def run(peer, preset, full=False):
    with socket.socket() as reserve:
        reserve.bind(("127.0.0.1", 0))
        port = reserve.getsockname()[1]
    executable = Path(get_package_prefix("easy_debug_bridge")) / "lib/easy_debug_bridge/bridge_node"
    verify = os.environ.get("TEST_COMPENSATION") == "1"
    if verify:
        assert full and preset == "gravity" and not peer.pos_vel_gravity
    with model_server("friction" if verify else preset), tempfile.NamedTemporaryFile(mode="w+") as log:
        process = subprocess.Popen([str(executable), "--ros-args", "-p", f"port:={port}"],
                                   stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
        try:
            ws = wait_for(lambda: connect(port))
            try:
                report = exercise(ws, peer, preset, full)
                if verify:
                    check_compensation(ws, peer, report)
            finally:
                ws.socket.close()
        except Exception:
            log.seek(0)
            print(log.read()[-2200:], file=sys.stderr)
            raise
        finally:
            stack.fixture.terminate(process)


if __name__ == "__main__":
    stack.main(gravity_test=lambda peer, full: run(
                   peer, "gravity_pos_vel" if peer.pos_vel_gravity else "gravity", full),
               friction_test=lambda peer: run(peer, "friction"),
               speed_limit=.5 if os.environ.get("TEST_POS_PLATEAU") == "1" else .2)

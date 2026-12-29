#!/usr/bin/env python3
"""Paired stack/Bridge smoke test, only in a network-isolated Linux container.

Load the two colcon overlays. Add the matching stack package test directory to
PYTHONPATH. Reuse its mock-MCU launcher, controller readiness and safe shutdown.
--full and --wide fit all 12 poses. --preset friction tests the regular JTC.
TEST_GRAVITY_TABLE_HOLD=1 injects low synthetic feedback and checks the latched stop.
"""
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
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


def connect(port):
    try:
        return WebSocket(port)
    except OSError:
        return None


def observe(ws, command, limit, kind="gravity_id"):
    deadline = time.monotonic() + limit
    while time.monotonic() < deadline:
        state = ws.request(kind + "_task_status", command_id=command)
        assert state.get("known"), state
        if state.get("terminal"):
            assert not state["busy"] and state["result"]["command_id"] == command, state
            return state["result"]
        ws.request(kind + "_heartbeat", command_id=command)
        time.sleep(.25)
    raise AssertionError(state)


def exercise(ws, peer, preset, full):
    hello = ws.request("hello")
    assert hello["managed_gravity_supported"] and hello["friction_triple_supported"], hello
    assert hello["gravity_profiles_supported"] and hello["gravity_table_supported"], hello
    pos_vel = preset == "gravity_pos_vel"
    measured = getattr(peer, "measured", False)
    expected_mode = "POS_VEL" if pos_vel else "MIT"

    def ready():
        info = ws.request("position_motion_observe")
        if preset == "friction" and len(info.get("home_positions", [])) != 6:
            return False
        drive = info.get("trajectory_drive", {})
        controllers = ws.request("controllers_info")
        return (drive.get("ready") and drive["identification"] == preset and drive["drive_mode"] == expected_mode
                and drive["joint_mask"] == 127 and controllers.get("fresh") and controllers["has_snapshot"])

    wait_for(ready)
    if preset != "friction":
        helper = Path(__file__).resolve().parents[1] / "src-tauri/src/trajectory_drive_remote.py"
        overlay = Path(get_package_prefix("microros_stm32h723_bridge")).parent.parent
        result = subprocess.run([sys.executable, helper, "ready", "--drive", expected_mode, "--mask", "127",
                                 "--speed", "0.2", "--identification", preset],
                                text=True, stdout=subprocess.PIPE, check=True, timeout=30,
                                env=dict(os.environ, LEADER_FOLLOWER_WS=str(overlay)))
        receipt = json.loads(result.stdout.split("ROBOT_CONSOLE_TRAJECTORY_RECEIPT=")[1])
        live = ws.request("position_motion_observe")["trajectory_drive"]
        for key in ("drive_mode", "identification", "joint_mask", "motor_speed_limit",
                    "boot_id", "control_epoch", "source_id", "lease_id"):
            assert receipt[key] == live[key], (receipt, live)
        print("PASS native readiness receipt and WebSocket identity agree", preset, flush=True)
    goal = dict(mode=0, gravity_table_version=2, confirmation="ARMED", joint_mask=30, lock_gripper=True, hot_reload=False,
                write_yaml=False, output_yaml_path="", max_velocity_rad_s=.15, max_effort_nm=10.,
                command_timeout_ms=100., capture_window_s=.2, settle_time_s=.25, pose_set_id=[])
    legacy = ws.request("gravity_id_send_goal", command_id="legacy", **goal)
    assert legacy["op"] == "error" and "/StartGravityID" in legacy["message"], legacy

    def send(command, **overrides):
        route, start, table = stack.goal(peer).pose_set_id
        assert table == "TABLE_Z0_V2"
        options = dict(range_confirmation="URDF_90", range_preview=route) if peer.wide else {}
        options["gravity_route"] = "managed_mit_v1"
        if pos_vel or measured:
            drive = ws.request("position_motion_observe")["trajectory_drive"]
            options["gravity_drive_identity"] = drive["gravity_drive_identity"]
            options["gravity_route"] = "managed_pos_vel_v1" if pos_vel else "managed_mit_measured_v1"
        options.update(overrides)
        return ws.request("gravity_id_send_goal", command_id=command,
                          managed_start_urad=start, **goal, **options)

    if preset != "friction":
        live = ws.request("position_motion_observe")["trajectory_drive"]
        assert live["gravity_table_version"] == 2 and not live["gravity_table_hold"], live
        outdated = {key: value for key, value in goal.items() if key != "gravity_table_version"}
        refusal = ws.request("gravity_id_send_goal", command_id="no-table", **outdated)
        assert refusal["op"] == "error" and "V2" in refusal["message"], refusal

    if pos_vel or measured:
        assert send("wrong-identity", gravity_drive_identity="1:1:1:1")["op"] == "error"
        wrong = "managed_mit_measured_v1" if pos_vel else "managed_pos_vel_v1"
        assert send("wrong-drive", gravity_route=wrong)["op"] == "error"
        print("PASS mismatched profile and stale firmware identity rejected before motion", flush=True)

    if preset == "friction":
        rejection = send("wrong-preset")
        assert rejection["op"] == "error" and "MIT" in rejection["message"], rejection
        # No automatic motion. The only positive command is a confirmed, bounded J1 sweep.
        time.sleep(1.2)
        reply = ws.request("trajectory_command", command_id="sweep", confirmation="ARMED",
                           result_protocol="jtc_action_v1", friction_joint="joint1",
                           friction_profile="triple_both", friction_start_urad=-200000)
        assert reply["accepted"], reply
        out = observe(ws, "sweep", 40, "trajectory")
        assert out["evidence"] == "jtc_succeeded", out
        assert abs(peer.model.position[0] + .2) < .003
        print("PASS friction MIT, rejected gravity, completed three-speed J1 sweep")
    else:
        reply = send("first")
        assert reply["accepted"], reply
        time.sleep(1.2)
        assert ws.request("gravity_id_cancel", command_id="first")["accepted"]
        stopped = observe(ws, "first", 9)
        assert stopped["task_phase"] == "canceled" and not stopped["success"], stopped
        assert stopped["gravity_profile"] == stack.goal(peer).mode
        print("PASS managed gravity, rejected legacy, canceled first goal and verified stop", flush=True)
        if os.environ.get("TEST_GRAVITY_TABLE_HOLD") == "1":
            assert not full
            wait_for(ready)
            reply = send("trip")
            assert reply["accepted"], reply
            time.sleep(1.)
            # No other network interfaces are up. Replace only the local
            # simulator's feedback, never send the low posture as a goal.
            peer.feedback_positions = dict(enumerate([.45, -1.1, -.35, .3, -.25, .35]))
            try:
                failed = observe(ws, "trip", 12)
                assert failed["task_phase"] == "failed" and not failed["success"], failed
                assert "桌面净空不足" in failed["message"], failed
                live = ws.request("position_motion_observe")["trajectory_drive"]
                assert live["hold_for_switch"] and live["gravity_table_hold"], live
                assert not live["ready"] and send("after-hold")["op"] == "error", live
                assert not peer.stops and not peer.errors and not peer.model.fault_code
                print("PASS table stop terminal only after verified stationary hold", preset, flush=True)
            finally:
                peer.feedback_positions = {}
            return
        if full:
            wait_for(ready)
            reply = send("fit")
            assert reply["accepted"], reply
            if measured:
                def wait_position(reached):
                    deadline = time.monotonic() + 12
                    while not reached(peer.model.position[0]):
                        assert time.monotonic() < deadline, peer.model.position
                        ws.request("gravity_id_heartbeat", command_id="fit")
                        time.sleep(.05)

                wait_position(lambda q: q > .41)
                peer.feedback_positions = {0: .414474, 2: -.299649}
                try:
                    wait_position(lambda q: q < .39)
                finally:
                    peer.feedback_positions = {}
            fit = observe(ws, "fit", 475 if peer.wide else 235)
            assert fit["gravity_profile"] == stack.goal(peer).mode, fit
            if measured:
                assert "第 1 姿 J1、J3 超过 0.030 rad，待复核" in fit["message"], fit
            assert fit["task_phase"] == "succeeded" and fit["success"] and not fit["yaml_path"], fit
            assert fit["rmse_total"] < .001 and fit["fault_code"] == 0, fit
            for i in range(1, 5):
                assert abs(fit["gravity_scales"][i] - 1.05) < .001, fit
                assert abs(fit["torque_biases_nm"][i] - .04) < .001, fit
            print("PASS 12 poses, J2-J5 scale 1.05 and bias 0.04 Nm, RMSE", fit["rmse_total"])
    assert not peer.stops and not peer.errors and not peer.model.fault_code
    assert not json.loads(peer.trigger("trajectory_drive_status"))["hold_for_switch"]
    assert abs(peer.model.position[6] + 1) < .0001 and peer.model.enabled_joint_mask == 127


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
    with model_server(preset), tempfile.NamedTemporaryFile(mode="w+") as log:
        process = subprocess.Popen([str(executable), "--ros-args", "-p", f"port:={port}"],
                                   stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
        try:
            ws = wait_for(lambda: connect(port))
            try:
                exercise(ws, peer, preset, full)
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
               friction_test=lambda peer: run(peer, "friction"))

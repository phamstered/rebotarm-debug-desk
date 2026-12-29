#!/usr/bin/env python3
"""Isolated WebSocket to ROS tests with simulated gravity action and JTC peers."""
from contextlib import contextmanager
import math
import os
from pathlib import Path
import socket
import subprocess
import sys
import threading
import time
import uuid

from ament_index_python.packages import get_package_prefix
import rclpy
from rclpy.executors import MultiThreadedExecutor
from ros_test_websocket import WebSocket, wait_for
from test_gravity_task_ros import Robot
from test_trajectory_drive_ros import DriveRobot, ARM


@contextmanager
def fixture(binary, robot, *params):
    executor = MultiThreadedExecutor(num_threads=6)
    nodes = [robot, *getattr(robot, 'jtcs', [])]
    for node in nodes:
        executor.add_node(node)
    thread = threading.Thread(target=executor.spin, daemon=True)
    thread.start()
    with socket.socket() as reserve:
        reserve.bind(('127.0.0.1', 0))
        port = reserve.getsockname()[1]
    child = subprocess.Popen([binary, '--ros-args', '-p', f'port:={port}', *params])
    ws = None
    try:
        def connect():
            assert child.poll() is None, child.returncode
            try:
                return WebSocket(port)
            except ConnectionRefusedError:
                return None
        ws = wait_for(connect)
        stack = 'microros_stm32h723_bridge'
        header = Path(get_package_prefix(stack)) / 'include' / stack / 'friction_sweep.hpp'
        source = header.read_text() if header.exists() else ''
        wide = '#define REBOTARM_HAS_WIDE_IDENTIFICATION 1' in source
        directional = '#define REBOTARM_HAS_DIRECTIONAL_FRICTION 1' in source
        triple = '#define REBOTARM_HAS_TRIPLE_FRICTION 1' in source
        hello = ws.request('hello')
        assert hello['trajectory_action_supported'] is True
        assert hello['wide_identification_supported'] is wide
        assert hello['friction_direction_supported'] is (directional and hello['friction_sweep_supported'])
        assert hello['friction_triple_supported'] is (triple and hello['friction_sweep_supported'])
        yield ws, wide, directional
    finally:
        if ws:
            ws.socket.close()
        child.terminate()
        try:
            child.wait(timeout=5)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()
        if isinstance(robot, DriveRobot):
            robot.arm.shutdown = True
        executor.shutdown()
        for node in reversed(nodes):
            node.destroy_node()
        thread.join(timeout=2)


class GravityRobot(Robot):
    def __init__(self):
        self.goals = []
        super().__init__()
        self.finish = True
        self.mode = 0
        self.speed = 0.

    def goal(self, goal):
        self.goals.append(goal)
        return super().goal(goal)


def gravity(binary):
    robot = GravityRobot()
    with fixture(binary, robot, '-p', 'command_topic:=/gravity260/commands',
                 '-p', 'status_topic:=/gravity260/status', '-p', 'joint_state_topic:=/gravity260/joints') as (ws, supported, _):
        preview = '-1200000:1200000,-1600000:-157000,-1800000:-157000,-1000000:1000000,-1000000:1000000,-1500000:1500000'
        wide = dict(range_confirmation='URDF_90', range_preview=preview)

        def submit(**changes):
            fields = dict(command_id=str(uuid.uuid4()), confirmation='ARMED', mode=0, joint_mask=30, gravity_table_version=2,
                          pose_set_id=[], max_velocity_rad_s=.15, max_effort_nm=10., write_yaml=False, hot_reload=False)
            fields.update(changes)
            return ws.request('gravity_id_send_goal', **fields)

        time.sleep(.5)
        for invalid in [dict(gravity_table_version=1), dict(mode=2), dict(mode=3), dict(pose_set_id=['URDF_90', preview]),
                        dict(max_effort_nm=10.0000001),
                        dict(max_effort_nm=28.01), dict(wide, max_effort_nm=28.01), dict(max_effort_nm=1.e-60),
                        dict(range_confirmation='URDF_90'), dict(range_preview=preview),
                        dict(wide, mode=2), dict(wide, confirmation=''), dict(wide, max_velocity_rad_s=.16)]:
            assert submit(**invalid)['op'] == 'error', invalid
        if not supported:
            assert submit(**wide)['op'] == 'error'
            assert submit(max_effort_nm=10.01)['op'] == 'error'
        assert not robot.goals
        cases = [(10., {}, 0)]
        if supported:
            cases.extend([(28., {}, 3), (10., wide, 2), (28., wide, 2)])
        for cap, options, mode in cases:
            reply = submit(max_effort_nm=cap, **options)
            assert reply.get('accepted'), reply
            goal = robot.goals[-1]
            assert goal.mode == 9
            assert list(goal.pose_set_id) == ['TABLE_Z0_V2', str(mode)] + (['URDF_90', preview] if options else [])
            assert math.isclose(goal.max_velocity_rad_s, .15, abs_tol=1.e-7)
            assert goal.max_effort_nm == cap
            wait_for(lambda: ws.request('gravity_id_task_status', command_id=reply['command_id'])['terminal'])
        print('PASS gravity goal conversion, preview admission and terminal observation', flush=True)


def friction(binary, directional=False):
    robot = DriveRobot()
    robot.start_direct()
    if directional:
        # Reproduce a healthy STM32 timestamp slightly ahead of Jetson.
        # Controller and JSB stamps stay on Jetson time.
        robot.raw_lead_ns = 6_000_000
        robot.timer.timer_period_ns = 4_000_000
        # The mock arm's URDF limits are [-1, 1]. This pose rules out a centered sweep.
        robot.positions['joint2'] = .96
    with fixture(binary, robot, '-p', 'status_topic:=/stm32/status') as (ws, has_wide, has_direction):
        def ready():
            status = ws.request('position_motion_observe')
            return status['available'] and status['trajectory_drive']['ready']

        wait_for(ready, timeout=20)
        wide = dict(range_confirmation='URDF_90', range_preview='-900000:900000')

        def submit(result_protocol='jtc_action_v1', **changes):
            fields = dict(command_id=str(uuid.uuid4()), confirmation='ARMED', friction_joint='joint2')
            if result_protocol is not None:
                fields['result_protocol'] = result_protocol
            fields.update(changes)
            return ws.request('trajectory_command', **fields)

        if directional:
            # A small drift since confirmation must not turn the preview into a target.
            options = dict(friction_direction='negative', friction_start_urad=961000)
            invalid_options = [{}, dict(friction_start_urad=961000), dict(friction_direction='negative'),
                               dict(options, friction_start_urad=963001), dict(options, confirmation=''),
                               dict(options, friction_direction='positive'), dict(options, **wide)]
            supported = has_direction
        else:
            options = wide
            invalid_options = [dict(range_preview=wide['range_preview']), dict(wide, trajectory_points=[]),
                               dict(wide, range_preview='-900000:900001'), dict(wide, confirmation='')]
            supported = has_wide
        for protocol in (None, 'future_protocol'):
            old = submit(result_protocol=protocol, **options)
            assert old['accepted'] is False and old['evidence'] == 'not_published', old
            retained = ws.request('trajectory_task_status', command_id=old['command_id'])['result']
            assert retained['task_phase'] == 'failed' and retained['evidence'] == 'not_published', retained
        for invalid in invalid_options:
            assert submit(**invalid)['evidence'] == 'not_published', invalid
        if not supported:
            assert submit(**options)['evidence'] == 'not_published'
        assert not robot.trajectories and not robot.arm.requests and not robot.arm.topic_messages
        if not supported:
            return
        reply = submit(**options)
        assert reply.get('accepted'), reply
        wait_for(lambda: len(robot.trajectories) == 1)
        path = robot.trajectories[0]
        assert list(path.joint_names) == ARM
        if directional:
            assert len(path.points) == 33 and path.points[1].velocities[1] == -.08
            assert path.points[0].positions[1] == path.points[-1].positions[1] == .96
            assert min(p.positions[1] for p in path.points) == .96 - .12
            assert max(p.positions[1] for p in path.points) == .96
        else:
            assert len(path.points) == 25
            assert min(p.positions[1] for p in path.points) == -.9
            assert max(p.positions[1] for p in path.points) == .9
        assert {p.velocities[1] for p in path.points} == {0., .08, -.08, .16, -.16}
        assert all(p.positions[k] == 0. for p in path.points for k in (0, 2, 3, 4, 5))
        duration = path.points[-1].time_from_start
        expected = 15.1 if directional else 94.7
        assert math.isclose(duration.sec + duration.nanosec * 1e-9, expected)
        command = reply['command_id']
        if directional:
            # Exercise the full 15.1 s action at the measured near-limit start.
            # No plugin HOLD should occur, even beyond the old 1 s watchdog.
            started = time.monotonic()
            while True:
                status = ws.request('trajectory_task_status', command_id=command)
                if status['terminal']:
                    assert status['result']['evidence'] == 'jtc_succeeded', status
                    break
                assert time.monotonic() - started < expected + 5, status
                assert not robot.holds and not robot.disables
                ws.request('trajectory_heartbeat', command_id=command)
                time.sleep(.4)
            assert time.monotonic() - started >= expected - .5
            assert not robot.arm.cancels
        else:
            assert ws.request('trajectory_cancel', command_id=command)['accepted']

            def canceled():
                status = ws.request('trajectory_task_status', command_id=command)
                return status['result'] if status['terminal'] else None
            assert wait_for(canceled)['evidence'] == 'jtc_canceled'
            assert robot.arm.cancels == [robot.arm.executing[0]]
        robot.arm.verify(ARM)
        assert len(robot.arm.requests) == len(robot.trajectories) == 1
        assert not robot.holds and not robot.disables and not robot.runtime['hold_for_switch']
        print(f'PASS friction preview validation and {expected}s JTC Action without plugin HOLD', flush=True)


if __name__ == '__main__':
    if os.environ.get('ROS_DOMAIN_ID') != '188' or os.environ.get('ROS_LOCALHOST_ONLY') != '1':
        raise RuntimeError('Requires isolated local domain 188')
    rclpy.init()
    try:
        gravity(sys.argv[1])
        friction(sys.argv[1])
        friction(sys.argv[1], directional=True)
    finally:
        rclpy.shutdown()

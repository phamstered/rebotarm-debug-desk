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
        supported = header.exists() and '#define REBOTARM_HAS_WIDE_IDENTIFICATION 1' in header.read_text()
        assert ws.request('hello')['wide_identification_supported'] is supported
        yield ws, supported
    finally:
        if ws:
            ws.socket.close()
        child.terminate()
        try:
            child.wait(timeout=5)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()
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
                 '-p', 'status_topic:=/gravity260/status', '-p', 'joint_state_topic:=/gravity260/joints') as (ws, supported):
        preview = '-1200000:1200000,-1600000:-157000,-1800000:-157000,-1000000:1000000,-1000000:1000000,-1500000:1500000'
        wide = dict(range_confirmation='URDF_90', range_preview=preview)

        def submit(**changes):
            fields = dict(command_id=str(uuid.uuid4()), confirmation='ARMED', mode=0, joint_mask=30,
                          pose_set_id=[], max_velocity_rad_s=.15, max_effort_nm=10., write_yaml=False, hot_reload=False)
            fields.update(changes)
            return ws.request('gravity_id_send_goal', **fields)

        time.sleep(.5)
        for invalid in [dict(mode=2), dict(mode=3), dict(pose_set_id=['URDF_90', preview]),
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
            assert goal.mode == mode
            assert list(goal.pose_set_id) == (['URDF_90', preview] if options else [])
            assert math.isclose(goal.max_velocity_rad_s, .15, abs_tol=1.e-7)
            assert goal.max_effort_nm == cap
            wait_for(lambda: ws.request('gravity_id_task_status', command_id=reply['command_id'])['terminal'])
        print('PASS gravity goal conversion, preview admission and terminal observation', flush=True)


def friction(binary):
    robot = DriveRobot()
    robot.direct_feedback = True
    with fixture(binary, robot, '-p', 'status_topic:=/stm32/status') as (ws, supported):
        def ready():
            status = ws.request('position_motion_observe')
            return status['available'] and status['trajectory_drive']['ready']

        wait_for(ready, timeout=20)
        wide = dict(range_confirmation='URDF_90', range_preview='-900000:900000')

        def submit(**changes):
            fields = dict(command_id=str(uuid.uuid4()), confirmation='ARMED', friction_joint='joint2')
            fields.update(changes)
            return ws.request('trajectory_command', **fields)

        for invalid in [dict(range_preview=wide['range_preview']), dict(wide, trajectory_points=[]),
                        dict(wide, range_preview='-900000:900001'), dict(wide, confirmation='')]:
            assert submit(**invalid)['evidence'] == 'not_published', invalid
        if not supported:
            assert submit(**wide)['evidence'] == 'not_published'
        assert not robot.trajectories
        if not supported:
            return
        reply = submit(**wide)
        assert reply.get('accepted'), reply
        wait_for(lambda: len(robot.trajectories) == 1)
        path = robot.trajectories[0]
        assert list(path.joint_names) == ARM and len(path.points) == 25
        assert min(p.positions[1] for p in path.points) == -.9
        assert max(p.positions[1] for p in path.points) == .9
        assert {p.velocities[1] for p in path.points} == {0., .08, -.08, .16, -.16}
        assert all(p.positions[k] == 0. for p in path.points for k in (0, 2, 3, 4, 5))
        duration = path.points[-1].time_from_start
        assert math.isclose(duration.sec + duration.nanosec * 1e-9, 94.7)
        command = reply['command_id']
        assert ws.request('trajectory_cancel', command_id=command)['accepted']

        def held():
            status = ws.request('trajectory_task_status', command_id=command)
            return status['result'] if status['terminal'] else None
        assert wait_for(held)['evidence'] == 'hold_observed'
        print('PASS friction preview mismatch rejection, 94.7s JTC path and verified HOLD', flush=True)


if __name__ == '__main__':
    if os.environ.get('ROS_DOMAIN_ID') != '188' or os.environ.get('ROS_LOCALHOST_ONLY') != '1':
        raise RuntimeError('Requires isolated local domain 188')
    rclpy.init()
    try:
        gravity(sys.argv[1])
        friction(sys.argv[1])
    finally:
        rclpy.shutdown()

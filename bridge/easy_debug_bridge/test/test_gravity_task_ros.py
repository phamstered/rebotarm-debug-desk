#!/usr/bin/env python3
"""Bridge and ROS action peer. Requires a localhost-only test domain."""
import json
import os
import socket
import subprocess
import sys
import threading
import time
import uuid
from contextlib import contextmanager

import rclpy
from rclpy.action import ActionServer, CancelResponse, GoalResponse
from rclpy.callback_groups import ReentrantCallbackGroup
from rclpy.executors import MultiThreadedExecutor
from rclpy.qos import qos_profile_sensor_data
from action_msgs.msg import GoalInfo
from controller_manager_msgs.msg import ControllerState
from microros_stm32h723_bridge.action import Identification
from microros_stm32h723_bridge.srv import IdentificationControl
from microros_stm32h723_bridge.msg import HardwareStatus, JointCommandMasked, JointCommandV2
from sensor_msgs.msg import JointState
from ros_test_websocket import WebSocket, wait_for
from test_trajectory_drive_ros import DriveRobot, ARM, GRIPPER


class Robot(DriveRobot):
    def __init__(self):
        self.freeze = self.finish = self.accept_commands = False
        self.speed = .1
        self.stamp = None
        self.commands = []
        self.entered = threading.Event()
        self.returned = threading.Event()
        self.cancels = 0
        self.delay_goal = .0
        self.goals = []
        self.leases = []
        self.previews = []
        self.bad_claim = False
        self.old_preview = False
        super().__init__()
        self.runtime.update(identification_action_version=2, identification_busy=False,
                            identification_locked=False, gravity_table_version=2, gravity_table_hold=False,
                            first_mit_ack=True, first_pos_vel_ack=False, prepared=False)
        self.motor.last_command_sequence = self.sequence = 101
        self.motor.operation_state = 2
        self.create_subscription(JointCommandMasked, '/stm32/joint_commands_masked',
                                 lambda _: None, qos_profile_sensor_data)
        self.create_subscription(JointCommandV2, '/stm32/joint_commands_v2', lambda _: None, qos_profile_sensor_data)
        self.create_subscription(GoalInfo, '/identification/lease', self.leases.append, 10)
        self.actions = []
        self.group = ReentrantCallbackGroup()
        for kind in ('gravity', 'friction'):
            self.actions.append(ActionServer(self, Identification, '/identification/' + kind + '/identify',
                                execute_callback=self.id_execute, goal_callback=self.id_goal, cancel_callback=self.id_cancel,
                                callback_group=self.group))
        for op in ('start_server', 'stop_server', 'get_status', 'preview'):
            self.create_service(IdentificationControl, '/identification/' + op, self.service_reply,
                                callback_group=self.group)

    def controllers(self, request, response):
        response = super().controllers(request, response)
        response.controller.append(ControllerState(name='joint_state_broadcaster', state='active',
                                   type='joint_state_broadcaster/JointStateBroadcaster'))
        if self.runtime['drive_mode'] == 'MIT':
            row = ControllerState(name='gravity_compensation_controller', state='active',
                                  type='microros_stm32h723_bridge/GravityCompensationController')
            row.claimed_interfaces = [j + '/effort' for j in ARM]
            response.controller.append(row)
        if self.bad_claim:
            response.controller[0].claimed_interfaces.pop()
        return response

    def service_reply(self, request, response):
        response.success = True
        if request.settings_json:
            cfg = json.loads(request.settings_json)
            self.previews.append(cfg)
            data = dict(kind=request.kind, preview_id=uuid.uuid4().hex, settings=cfg)
            if not self.old_preview:
                data.update(start_tolerance_rad=.03, start_quiet_ms=300,
                            start_check=dict(ready=True, quiet_ms=300, reason='ready',
                                             revision=1, axis=0, value=0., invalidated=''))
            self.last_preview_id = data['preview_id']
            response.state_json = json.dumps(data)
        else:
            response.state_json = json.dumps(dict(version=2, gravity='ready', friction='ready'))
        return response

    def id_goal(self, goal):
        self.goals.append(goal)
        self.entered.set()
        time.sleep(self.delay_goal)
        return GoalResponse.ACCEPT

    def id_cancel(self, _):
        self.cancels += 1
        return CancelResponse.ACCEPT

    def id_execute(self, handle):
        req = handle.request
        trace = bytes(handle.goal_id.uuid).hex()
        state = dict(kind=req.kind, command_id=req.command_id, stage='MOVING',
                     goal_uuid=trace, sequence=0)
        deadline = time.monotonic() + 12
        while not self.finish and not handle.is_cancel_requested and time.monotonic() < deadline:
            state['sequence'] += 1
            handle.publish_feedback(Identification.Feedback(state_json=json.dumps(state)))
            time.sleep(.025)
        if handle.is_cancel_requested:
            handle.canceled()
        else:
            handle.succeed()
        self.returned.set()
        report = dict(kind=req.kind, command_id=req.command_id, schema='rebotarm.identification.v2',
                      stop_verified=True, outcome='succeeded' if self.finish else 'canceled',
                      source='live', trace_id=trace, trace_complete=True)
        return Identification.Result(success=self.finish, stop_verified=True, message='test',
                                     fault_code=0 if self.finish else 1,
                                     report_json=json.dumps(report))

    def command(self, message):
        self.commands.append(message)
        if self.accept_commands:
            super().command(message)

    def publish(self):
        if not self.freeze or self.stamp is None:
            self.stamp = self.get_clock().now().to_msg()
        joints = JointState(name=ARM+[GRIPPER], position=[0.]*7, velocity=[self.speed]*7, effort=[0.]*7)
        hardware = HardwareStatus(mode=self.mode, active_joint_mask=127, last_command_sequence=self.sequence)
        joints.header.stamp = hardware.header.stamp = self.stamp
        self.joints_pub.publish(joints)
        self.hardware_pub.publish(hardware)


def settings(kind, drive='MIT'):
    result = dict(drive=drive, profile='standard', max_effort_nm=10, timeout_ms=250)
    if kind == 'gravity':
        result.update(pose_count=12, joint_mask=30, speed=.15, settle_s=.3, window_s=.2, relax_j13=False)
    else:
        result.update(axis=3)
    return result


def preview(ws, kind='gravity', **overrides):
    cfg = settings(kind)
    cfg.update(overrides)
    return ws.request('identification_server', operation='preview', kind=kind, settings=cfg)


def submit(ws, command, token, kind='gravity'):
    return ws.request('identification_send_goal', kind=kind, command_id=command,
                      preview_id=token, confirmation='ARMED')


def status(ws, command):
    return ws.request('identification_task_status', command_id=command)


@contextmanager
def fixture(binary, domain):
    assert os.environ.get('ROS_DOMAIN_ID') == str(domain) and os.environ.get('ROS_LOCALHOST_ONLY') == '1'
    assert not os.environ.get('ROS_DISCOVERY_SERVER')
    rclpy.init()
    robot = Robot()
    executor = MultiThreadedExecutor(num_threads=6)
    for node in [robot, *robot.jtcs]:
        executor.add_node(node)
    thread = threading.Thread(target=executor.spin, daemon=True)
    thread.start()
    with socket.socket() as reserve:
        reserve.bind(('127.0.0.1', 0))
        port = reserve.getsockname()[1]
    process = subprocess.Popen([binary, '--ros-args', '-p', f'port:={port}'])
    clients = []
    try:
        def connect():
            assert process.poll() is None
            try:
                return WebSocket(port)
            except OSError:
                return None
        owner = wait_for(connect)
        observer = WebSocket(port)
        clients.extend([owner, observer])
        assert owner.request('hello')['identification_action_version'] == 2
        assert observer.request('hello')['identification_action_version'] == 2
        wait_for(lambda: owner.request('position_motion_observe').get('trajectory_drive', {}).get('ready'))
        wait_for(lambda: owner.request('controllers_info').get('fresh'))
        wait_for(lambda: owner.request('identification_server', kind='gravity',
                                        operation='get_status').get('state', {}).get('version') == 2)
        yield robot, owner, observer
    finally:
        robot.finish = True
        robot.arm.shutdown = True
        for client in clients:
            client.socket.close()
        process.terminate()
        try:
            process.wait(5)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()
        executor.shutdown()
        for server in robot.actions:
            server.destroy()
        for node in [robot, *robot.jtcs]:
            node.destroy_node()
        rclpy.shutdown()
        thread.join(3)


def main(binary):
    with fixture(binary, 220) as (robot, owner, observer):
        token = preview(owner)['state']['preview_id']
        assert submit(observer, 'stolen', token)['op'] == 'error'
        assert not robot.entered.is_set()
        robot.delay_goal = .4
        replies = []
        pending = threading.Thread(target=lambda: replies.append(submit(owner, 'first', token)))
        pending.start()
        assert robot.entered.wait(3)
        assert submit(observer, 'conflict', token, 'friction')['op'] == 'error'
        assert observer.request('identification_heartbeat', command_id='first')['renewed'] is False
        assert observer.request('identification_cancel', command_id='first')['accepted'] is True
        pending.join(5)
        assert not pending.is_alive() and replies[0]['accepted'], replies
        assert robot.returned.wait(5)
        wait_for(lambda: status(observer, 'first')['status'] == 'awaiting_stop')
        robot.freeze = True
        robot.mode = 0
        robot.speed = 0.
        time.sleep(.8)
        assert not status(observer, 'first')['terminal'], 'replayed source stamps cannot prove stop'
        robot.freeze = False
        wait_for(lambda: status(observer, 'first')['terminal'])
        assert status(observer, 'first')['result']['task_phase'] == 'canceled'
        assert status(observer, 'first')['result']['bridge_stop_verified'] is True
        assert not status(observer, 'unknown')['known']
        assert submit(owner, 'reuse', token)['op'] == 'error'
        robot.delay_goal = 0.
        robot.returned.clear()
        robot.mode = 1
        robot.speed = .1
        token = preview(owner, 'friction')['state']['preview_id']
        assert submit(owner, 'lease', token, 'friction')['accepted']
        wait_for(lambda: robot.leases)
        assert robot.goals[-1].kind == 'friction'
        assert observer.request('identification_cancel', command_id='first')['accepted'] is False
        assert preview(observer)['op'] == 'error'
        deadline = time.monotonic() + 8
        while not robot.returned.is_set() and time.monotonic() < deadline:
            status(observer, 'lease')
            time.sleep(.1)
        assert robot.returned.is_set(), 'read-only observer incorrectly renewed lease'
        robot.mode = 0
        robot.speed = 0.
        wait_for(lambda: status(observer, 'lease')['terminal'])
        assert robot.cancels >= 2
        robot.returned.clear()
        robot.mode = 1
        robot.speed = .1
        token = preview(owner)['state']['preview_id']
        assert submit(owner, 'disable', token)['accepted']
        assert observer.request('joint_command', mode=3)['op'] == 'joint_command_ack'
        assert robot.returned.wait(5)
        robot.mode = 0
        robot.speed = 0.
        time.sleep(.5)
        assert not status(observer, 'disable')['terminal']
        robot.accept_commands = True
        wait_for(lambda: status(observer, 'disable')['terminal'])
        assert robot.mode == 3 and len(robot.commands) >= 6
        sequences = [cmd.sequence for cmd in robot.commands]
        assert len(set(sequences)) == len(sequences), sequences
        assert all(cmd.mode == 3 and all(value == 0 for field in [cmd.position, cmd.velocity, cmd.kp,
                   cmd.kd, cmd.effort] for value in field) for cmd in robot.commands)
        print('PASS delayed acknowledgement, owner, lease, mutual exclusion, confirmed stop and DISABLE')


if __name__ == '__main__':
    main(sys.argv[1])

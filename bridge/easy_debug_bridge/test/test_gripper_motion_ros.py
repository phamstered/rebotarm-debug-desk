#!/usr/bin/env python3
"""Isolated Bridge/MoveIt contract smoke. Run only with ROS_DOMAIN_ID=213.

All ROS publishers, controllers and Actions below are mocks. No motor commands
are sent. Pass the freshly built bridge_node binary as the only argument.
"""
import base64
import json
import math
import os
import signal
import socket
import struct
import subprocess
import sys
import threading
import time
import uuid

import rclpy
from rclpy.action import ActionServer, CancelResponse
from rclpy.executors import MultiThreadedExecutor
from rclpy.node import Node
from rclpy.qos import qos_profile_sensor_data
from controller_manager_msgs.msg import ControllerState
from controller_manager_msgs.srv import ListControllers
from control_msgs.msg import JointTrajectoryControllerState
from microros_stm32h723_bridge.msg import HardwareStatus
from moveit_msgs.action import ExecuteTrajectory, MoveGroup
from sensor_msgs.msg import JointState
from trajectory_msgs.msg import JointTrajectoryPoint

ARM = ['joint%d' % i for i in range(1, 7)]
GRIPPER = 'gripper_finger_left_joint'
SCALE, OFFSET = -.008612826752, .004282757541


class WebSocket:
    """Small RFC6455 text client, using stdlib only for isolated ROS tests."""
    def __init__(self, port, path="/", headers=""):
        self.events = {}
        self.command_id = None
        self.socket = socket.create_connection(('127.0.0.1', port), timeout=3)
        key = base64.b64encode(os.urandom(16)).decode()
        self.socket.sendall((f'GET {path} HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\n'
                            'Connection: Upgrade\r\nSec-WebSocket-Version: 13\r\n'
                            f'Sec-WebSocket-Key: {key}\r\n{headers}\r\n').encode())
        response = b''
        while not response.endswith(b'\r\n\r\n'):
            chunk = self.socket.recv(1)
            if not chunk:
                self.socket.close()
                raise RuntimeError('WebSocket closed during handshake')
            response += chunk
        assert b'101 Switching Protocols' in response, response

    def read(self, count):
        value = b''
        while len(value) < count:
            chunk = self.socket.recv(count - len(value))
            if not chunk:
                raise RuntimeError('WebSocket closed')
            value += chunk
        return value

    def receive(self):
        # Beast fragments larger motion-log replies across continuation frames.
        payload = b''
        while True:
            first, second = self.read(2)
            length = second & 127
            if length == 126:
                length = struct.unpack('!H', self.read(2))[0]
            elif length == 127:
                length = struct.unpack('!Q', self.read(8))[0]
            assert not second & 128, 'Server frames must not be masked'
            assert first & 15 in (0, 1), first
            payload += self.read(length)
            if first & 128:
                break
        message = json.loads(payload)
        if message.get('op') == 'position_motion':
            self.events[message['command_id']] = message
        return message

    def request(self, op, **fields):
        request_id = str(uuid.uuid4())
        if op == 'position_move':
            self.command_id = fields['command_id']
        data = json.dumps(dict(op=op, request_id=request_id, **fields)).encode()
        mask = os.urandom(4)
        header = bytes([129, 128 | len(data)]) if len(data) < 126 else bytes([129, 254]) + struct.pack('!H', len(data))
        self.socket.sendall(header + mask + bytes(x ^ mask[i % 4] for i, x in enumerate(data)))
        while True:
            reply = self.receive()
            if reply.get('request_id') == request_id or (op == 'hello' and reply.get('op') == 'hello'):
                return reply


class MockRobot(Node):
    def __init__(self):
        super().__init__('move_group')
        urdf = '<robot name="test"><link name="base_link"/>'
        for i, joint in enumerate(ARM, 1):
            parent = 'base_link' if i == 1 else 'link%d' % (i-1)
            axis = ['0 0 1', '0 1 0', '0 1 0', '1 0 0', '0 1 0', '0 0 1'][i-1]
            urdf += ('<link name="link%d"/><joint name="%s" type="revolute"><parent link="%s"/>'
                     '<child link="link%d"/><origin xyz="0 0 0.05"/><axis xyz="%s"/>'
                     '<limit lower="-1" upper="1"/></joint>') % (i, joint, parent, i, axis)
        urdf += ('<link name="gripper_link"/><joint name="tool_mount" type="fixed"><parent link="link6"/>'
                 '<child link="gripper_link"/><origin xyz="0.02 0 0.1" rpy="0 0 0.3"/></joint>'
                 '<link name="finger"/><joint name="%s" type="prismatic"><parent link="gripper_link"/>'
                 '<child link="finger"/><limit lower="0" upper="0.0715"/></joint></robot>') % GRIPPER
        srdf = '<robot name="test"><group name="arm">' + ''.join('<joint name="%s"/>' % j for j in ARM)
        srdf += '</group><group_state name="home" group="arm">' + ''.join('<joint name="%s" value="0"/>' % j for j in ARM)
        srdf += '</group_state><group name="gripper"><joint name="%s"/></group>' % GRIPPER
        srdf += '<group name="arm_with_gripper">' + ''.join('<joint name="%s"/>' % j for j in ARM + [GRIPPER]) + '</group></robot>'
        urdf = urdf.replace('</robot>',
            '<link name="worktable"><collision><origin xyz="0 0 -0.75" rpy="0 0 0"/>'
            '<geometry><box size="3 3 1.5"/></geometry></collision></link>'
            '<joint name="worktable_fixed" type="fixed"><parent link="base_link"/><child link="worktable"/>'
            '<origin xyz="0 0 0" rpy="0 0 0"/></joint></robot>')
        srdf = srdf.replace('</robot>', '<disable_collisions link1="base_link" link2="worktable"/></robot>')
        params = {'robot_description': urdf, 'robot_description_semantic': srdf,
                  'moveit_manage_controllers': False,
                  'moveit_controller_manager': 'moveit_simple_controller_manager/MoveItSimpleControllerManager',
                  'trajectory_execution.allowed_start_tolerance': .01,
                  'moveit_simple_controller_manager.controller_names': ['arm_trajectory_controller', 'gripper_trajectory_controller'],
                  'debug_desk.gripper_position_scale': SCALE, 'debug_desk.gripper_position_offset': OFFSET,
                  'debug_desk.gripper_lower': 0., 'debug_desk.gripper_upper': .05}
        for name, joints in [('arm_trajectory_controller', ARM), ('gripper_trajectory_controller', [GRIPPER])]:
            for key, value in dict(joints=joints, type='FollowJointTrajectory', action_ns='follow_joint_trajectory').items():
                params['moveit_simple_controller_manager.%s.%s' % (name, key)] = value
        for joint in ARM + [GRIPPER]:
            for key, value in dict(max_velocity=.02 if joint == GRIPPER else 1.,
                                   max_acceleration=.04 if joint == GRIPPER else 1.,
                                   has_velocity_limits=True, has_acceleration_limits=True).items():
                params['robot_description_planning.joint_limits.%s.%s' % (joint, key)] = value
        for key, value in params.items():
            self.declare_parameter(key, value)
        self.positions = dict(zip(ARM + [GRIPPER], [0.] * 6 + [.025]))
        self.groups, self.executions = [], []
        self.plans = []
        self.invalid_jtc_joint = None
        self.raw_arm_offset = 0.
        self.raw_gripper_offset = 0.
        self.broadcaster_enabled = True
        self.broadcaster_positions = None
        self.broadcaster_names = None
        self.broadcaster_stamp_offset = 0.
        self.broadcaster_frozen_stamp = None
        self.feedback_speed = 0.
        self.pause = False
        self.hold_plan = False
        self.invalid_pose_plan = False
        self.pose_measurement_bias = False
        self.pose_translation_bias = False
        self.arm_pub = self.create_publisher(JointTrajectoryControllerState, '/arm_trajectory_controller/controller_state', qos_profile_sensor_data)
        self.gripper_pub = self.create_publisher(JointTrajectoryControllerState, '/gripper_trajectory_controller/controller_state', qos_profile_sensor_data)
        self.broadcaster_pub = self.create_publisher(JointState, '/joint_states', qos_profile_sensor_data)
        self.joints_pub = self.create_publisher(JointState, '/stm32/joint_states', qos_profile_sensor_data)
        self.hardware_pub = self.create_publisher(HardwareStatus, '/stm32/status', qos_profile_sensor_data)
        self.service = self.create_service(ListControllers, '/controller_manager/list_controllers', self.controllers)
        # Reentrant callbacks allow feedback and cancellation while mock planning is held.
        from rclpy.callback_groups import ReentrantCallbackGroup
        group = ReentrantCallbackGroup()
        self.move = ActionServer(self, MoveGroup, '/move_action', execute_callback=self.plan,
                                 cancel_callback=lambda _: CancelResponse.ACCEPT, callback_group=group)
        self.execute = ActionServer(self, ExecuteTrajectory, '/execute_trajectory', execute_callback=self.run,
                                    cancel_callback=lambda _: CancelResponse.ACCEPT, callback_group=group)
        self.timer = self.create_timer(.05, self.publish)

    def controllers(self, _, response):
        for name, joints in [('arm_trajectory_controller', ARM), ('gripper_trajectory_controller', [GRIPPER])]:
            c = ControllerState(name=name, state='active', type='joint_trajectory_controller/JointTrajectoryController')
            c.claimed_interfaces = [j + '/' + interface for j in joints for interface in ['position', 'velocity']]
            response.controller.append(c)
        return response

    def publish(self):
        if self.pause:
            return
        stamp = self.get_clock().now().to_msg()
        joints = JointState()
        joints.header.stamp = stamp
        joints.name = ARM + [GRIPPER]
        joints.position = [self.positions[j] for j in ARM] + [(self.positions[GRIPPER] - OFFSET) / SCALE]
        joints.position[0] += self.raw_arm_offset
        joints.position[-1] += self.raw_gripper_offset / SCALE
        joints.velocity = [self.feedback_speed] * 6 + [0.]
        joints.effort = [0.] * 7
        self.joints_pub.publish(joints)
        if self.broadcaster_enabled:
            broadcast = JointState()
            source_ns = self.get_clock().now().nanoseconds + int(self.broadcaster_stamp_offset * 1e9)
            broadcast.header.stamp.sec = source_ns // 10**9
            broadcast.header.stamp.nanosec = source_ns % 10**9
            if self.broadcaster_frozen_stamp is not None:
                broadcast.header.stamp = self.broadcaster_frozen_stamp
            # Reverse names to exercise name-based matching; gripper is already metres.
            broadcast.name = self.broadcaster_names if self.broadcaster_names is not None else list(reversed(ARM + [GRIPPER]))
            broadcast.position = self.broadcaster_positions if self.broadcaster_positions is not None else [self.positions[j] for j in broadcast.name]
            broadcast.velocity = [0.] * len(broadcast.name)
            broadcast.effort = [0.] * len(broadcast.name)
            self.broadcaster_pub.publish(broadcast)
        for publisher, names in [(self.arm_pub, ARM), (self.gripper_pub, [GRIPPER])]:
            state = JointTrajectoryControllerState()
            state.header.stamp = stamp
            state.joint_names = names
            state.actual.positions = [float('nan') if j == self.invalid_jtc_joint else self.positions[j] for j in names]
            state.actual.velocities = [0.] * len(names)
            publisher.publish(state)
        hardware = HardwareStatus()
        hardware.mode = HardwareStatus.MODE_TRACK
        hardware.active_joint_mask = 127
        hardware.fault_code = 0
        self.hardware_pub.publish(hardware)

    def plan(self, handle):
        request = handle.request.request
        self.plans.append(request)
        self.groups.append(request.group_name)
        while self.hold_plan and not handle.is_cancel_requested:
            time.sleep(.02)
        result = MoveGroup.Result()
        if handle.is_cancel_requested:
            handle.canceled()
            result.error_code.val = -7
            return result
        names = [GRIPPER] if request.group_name == 'gripper' else ARM + ([GRIPPER] if request.group_name == 'arm_with_gripper' else [])
        constraints = request.goal_constraints[0]
        targets = {c.joint_name: c.position for c in constraints.joint_constraints}
        if constraints.position_constraints:
            assert handle.request.planning_options.plan_only
            position = constraints.position_constraints[0]
            orientation = constraints.orientation_constraints[0]
            assert position.link_name == orientation.link_name == 'link6'
            assert position.header.frame_id == orientation.header.frame_id == 'base_link'
            assert orientation.parameterization == orientation.ROTATION_VECTOR
            center = position.constraint_region.primitive_poses[0].position
            if request.allowed_planning_time == 3.:
                assert abs(math.hypot(center.x,center.y) - .04*math.sin(.005)) < 1e-8
                assert abs(center.z-.3) < 1e-8
            else:
                assert abs(center.x) < 1e-8 and abs(center.y) < 1e-8 and abs(center.z-.3) < 1e-8
            q = orientation.orientation
            yaw = 2*math.atan2(q.z, q.w)
            assert abs(q.x) < 1e-8 and abs(q.y) < 1e-8
            targets.update({j: 0. for j in ARM})
            targets['joint1'] = yaw + (.2 if self.invalid_pose_plan else 0.)
        result.planned_trajectory.joint_trajectory.joint_names = list(reversed(names))  # Exercise name-based reordering.
        for alpha, sec in [(0., 0), (.5, 3), (1., 6)]:
            point = JointTrajectoryPoint()
            point.positions = [(1-alpha)*self.positions[j] + alpha*targets[j] for j in reversed(names)]
            point.velocities = [0.] * len(names)
            point.accelerations = [0.] * len(names)
            if getattr(self, 'excessive_plan_velocity', False):
                point.velocities = [.03 if j == GRIPPER else 0. for j in reversed(names)]
            point.time_from_start.sec = sec
            result.planned_trajectory.joint_trajectory.points.append(point)
        if getattr(self, 'reported_quintic_plan', False):
            assert names == [GRIPPER]
            trajectory = result.planned_trajectory.joint_trajectory
            trajectory.points = []
            start = self.positions[GRIPPER]
            for offset, velocity, acceleration, nanosec in [(0., 0., 0., 0), (.0002, .004, .04, 100000000), (.0004, 0., 0., 200000000)]:
                point = JointTrajectoryPoint(); point.positions = [start + offset]
                point.velocities = [velocity]; point.accelerations = [acceleration]
                point.time_from_start.nanosec = nanosec; trajectory.points.append(point)
        if getattr(self, 'single_point_plan', False):
            result.planned_trajectory.joint_trajectory.points = result.planned_trajectory.joint_trajectory.points[:1]
        result.error_code.val = 1
        # Legacy arm-only requests execute through MoveGroup itself.
        if not handle.request.planning_options.plan_only:
            self.positions.update(targets)
        handle.succeed()
        return result

    def run(self, handle):
        trajectory = handle.request.trajectory.joint_trajectory
        self.executions.append(trajectory)
        self.positions.update(zip(trajectory.joint_names, trajectory.points[-1].positions))
        if self.pose_measurement_bias:
            self.positions['joint1'] += .015
            self.positions['joint6'] += .015
        if self.pose_translation_bias:
            # Parallel axes 150 mm apart. Opposite rotations preserve orientation.
            self.positions['joint2'] += .045
            self.positions['joint5'] -= .045
        result = ExecuteTrajectory.Result()
        result.error_code.val = 1
        handle.succeed()
        return result


def wait_for(fn, timeout=15):
    until = time.monotonic() + timeout
    last = None
    while time.monotonic() < until:
        last = fn()
        if last:
            return last
        time.sleep(.1)
    raise AssertionError('Timed out: %r' % last)


def main(binary):
    assert os.environ.get('ROS_DOMAIN_ID') == '213', 'Must use isolated ROS_DOMAIN_ID=213'
    rclpy.init()
    robot = MockRobot()
    executor = MultiThreadedExecutor(num_threads=4)
    executor.add_node(robot)
    thread = threading.Thread(target=executor.spin, daemon=True)
    thread.start()
    with socket.socket() as reserve:
        reserve.bind(('127.0.0.1', 0))
        port = reserve.getsockname()[1]
    with open('/tmp/joint7-bridge-smoke.log', 'w') as log:
        process = subprocess.Popen([binary, '--ros-args', '-p', 'port:=%d' % port], stdout=log, stderr=log)
        try:
            def connect():
                try:
                    return WebSocket(port)
                except OSError:
                    return None
            ws = wait_for(connect)
            info = lambda: ws.request('position_motion_info')
            def command_logs():
                snapshot = info(); entries = list(snapshot['motion_logs'])
                for _ in range(8):
                    if len(snapshot['motion_logs']) < 256: break
                    snapshot = ws.request('position_motion_info', motion_log_session=snapshot['motion_log_session'], motion_log_after=snapshot['motion_log_cursor'])
                    entries.extend(snapshot['motion_logs'])
                return [e for e in entries if e['command_id'] == ws.command_id]

            ready = wait_for(lambda: (lambda i: i if i.get('gripper_available') else None)(info()))
            assert ready['gripper_supported'] and ready['gripper_feedback_fresh'], ready
            assert abs(ready['gripper_position'] - .025) < 1e-8, ready
            def move(**fields):
                return ws.request('position_move', command_id=str(uuid.uuid4()), confirmation='ARMED', **fields)
            for targets in [{GRIPPER: .06}, {GRIPPER: -.01}, {'joint7': 0.}]:
                reply = move(joint_targets=targets, motion_duration_s=5.)
                assert reply.get('accepted') is False, reply
            assert not robot.groups
            # Raw MCU input can lead/lag the controller snapshots and still supplies clock/limits/stop.
            robot.raw_arm_offset = .1
            robot.raw_gripper_offset = .005
            time.sleep(.2)
            assert info()['available'] and info()['gripper_available'], info()
            robot.raw_arm_offset = robot.raw_gripper_offset = 0.
            for label, names, values in [
                ('gripper-out-of-range', None, [.060, 0., 0., 0., 0., 0., 0.]),
                ('missing-joint', ARM[1:] + [GRIPPER], [0.] * 5 + [.025]),
                ('duplicate', ['joint1'] * 7, [0.] * 7),
                ('nonfinite', None, [.025, 0., 0., 0., 0., 0., float('nan')]),
                ('short-array', None, [0.]),
            ]:
                robot.broadcaster_names, robot.broadcaster_positions = names, values
                bad = wait_for(lambda: (lambda i: i if not i['gripper_available'] and 'Broadcaster' in (i['message'] + i['gripper_message']) else None)(info()))
                assert move(joint_targets={GRIPPER: .03})['accepted'] is False, (label, bad)
                robot.broadcaster_names = robot.broadcaster_positions = None
                wait_for(lambda: info()['gripper_available'])
            for offset in [-2., 2.]:
                robot.broadcaster_stamp_offset = offset
                wait_for(lambda: not info()['available'])
                assert move(joint_targets={'joint1': .1})['accepted'] is False
                robot.broadcaster_stamp_offset = 0.
                wait_for(lambda: info()['gripper_available'])
            robot.broadcaster_enabled = False
            wait_for(lambda: 'Broadcaster' in info()['message'])
            assert move(joint_targets={'joint1': .1})['accepted'] is False
            robot.broadcaster_enabled = True
            wait_for(lambda: info()['gripper_available'])
            robot.broadcaster_frozen_stamp = robot.get_clock().now().to_msg()
            wait_for(lambda: 'Broadcaster' in info()['message'])
            robot.broadcaster_frozen_stamp = None
            wait_for(lambda: info()['gripper_available'])
            assert not robot.groups, 'invalid Broadcaster feedback must never admit a motion'
            for joint in ['joint2', GRIPPER]:
                robot.invalid_jtc_joint = joint
                wait_for(lambda: 'JTC actual' in info()['gripper_message'])
                assert move(joint_targets={GRIPPER: .03})['accepted'] is False
                robot.invalid_jtc_joint = None
                wait_for(lambda: info()['gripper_available'])
            assert not robot.groups, 'nonfinite actual positions cannot admit a motion'
            def completed(expected='succeeded'):
                state = info()
                event = ws.events.get(ws.command_id, {})
                phase = event.get('motion_phase')
                if state['busy'] or phase not in ('succeeded', 'failed', 'canceled'):
                    return False
                assert phase == expected, event
                return True
            # Independently valid samples can differ by more than the old arm
            # and gripper thresholds, including while a plan is pending.
            robot.broadcaster_positions = [.030, 0., 0., 0., 0., .0206003, 0.]
            robot.broadcaster_stamp_offset = -.02
            time.sleep(.3)
            snapshot = info()
            assert snapshot['available'] and snapshot['gripper_available'], snapshot
            robot.hold_plan = True
            reply = move(joint_targets={GRIPPER: .03})
            assert reply.get('accepted') is not False, reply
            wait_for(lambda: robot.plans and info()['busy'])
            time.sleep(.3)
            assert info()['busy'] and info()['gripper_available']
            # A malformed sample still cancels the plan before dispatch.
            robot.broadcaster_positions = [.025, 0., 0., 0., 0., 0., float('nan')]
            wait_for(lambda: completed('canceled'))
            assert not robot.executions
            robot.hold_plan = False
            robot.broadcaster_stamp_offset = 0.
            robot.broadcaster_positions = None
            wait_for(lambda: info()['gripper_available'])

            # This fixture has a +1 rad upper stop. The independent raw sample
            # can be slightly outside it while the controller holds the limit.
            robot.positions['joint1'] = 1.
            robot.raw_arm_offset = .01001
            wait_for(lambda: '实测起点' in info()['message'])
            assert move(joint_targets={'joint1': .1})['accepted'] is False
            robot.raw_arm_offset = .01
            wait_for(lambda: info()['available'])
            assert move(joint_targets={'joint1': 1.001})['accepted'] is False
            robot.feedback_speed = .06
            wait_for(lambda: '尚未停稳' in info()['message'])
            robot.feedback_speed = 0.
            wait_for(lambda: info()['available'])
            robot.hold_plan = True
            count = len(robot.plans)
            assert move(joint_targets={'joint2': -.1}).get('accepted') is not False
            wait_for(lambda: len(robot.plans) > count)
            plan = robot.plans[-1]
            assert plan.start_state.joint_state.position[0] == 1.
            assert plan.goal_constraints[0].joint_constraints[0].position == 1.
            assert plan.path_constraints.joint_constraints[0].position == 1.
            # A pending plan cannot move the arm. A transient sample must
            # not cancel it, but the latest sample must pass at dispatch.
            robot.raw_arm_offset = .011
            time.sleep(.35)
            pending = info()
            assert pending['busy'] and pending['available'] and not robot.executions, pending['message']
            robot.hold_plan = False
            wait_for(lambda: completed('failed'))
            assert '实测起点' in ws.events[ws.command_id]['message'] and not robot.executions
            robot.raw_arm_offset = .01
            wait_for(lambda: info()['available'])
            # A current sample inside hard limits may still be too far from
            # the first planned point. Use its raw value for this comparison.
            robot.hold_plan = True
            count = len(robot.plans)
            assert move(joint_targets={'joint2': -.1}).get('accepted') is not False
            wait_for(lambda: len(robot.plans) > count)
            robot.raw_arm_offset = -.011
            time.sleep(.2)
            robot.hold_plan = False
            wait_for(lambda: completed('failed'))
            assert '规划后实测起点已变化' in ws.events[ws.command_id]['message'] and not robot.executions
            robot.raw_arm_offset = .01
            time.sleep(.2)
            # Skipping position bounds while waiting must not mask bad data.
            robot.hold_plan = True
            count = len(robot.plans)
            assert move(joint_targets={'joint2': -.1}).get('accepted') is not False
            wait_for(lambda: len(robot.plans) > count)
            robot.raw_arm_offset = float('nan')
            wait_for(lambda: '非有限' in info()['message'])
            robot.raw_arm_offset = .01
            wait_for(lambda: completed('canceled'))
            assert not robot.executions
            count = len(robot.plans)
            reply = move(joint_targets={'joint1': .1, GRIPPER: .035}, motion_duration_s=6.)
            assert reply.get('accepted') is not False, reply
            wait_for(lambda: len(robot.plans) > count)
            robot.raw_arm_offset = .011
            time.sleep(.35)
            assert info()['busy'] and not robot.executions
            robot.raw_arm_offset = .01
            time.sleep(.2)
            robot.hold_plan = False
            wait_for(completed)
            assert len(robot.executions) == 1
            assert robot.executions[-1].points[0].positions[0] == 1.
            robot.raw_arm_offset = 0.
            assert robot.groups[-1] == 'arm_with_gripper', robot.groups
            assert abs(robot.positions[GRIPPER] - .035) < 1e-9
            assert robot.executions[-1].points[-1].time_from_start.sec == 6
            assert len(robot.executions[-1].joint_names) == 7
            reply = move(joint_targets={GRIPPER: .03})
            assert reply.get('accepted') is not False, reply
            wait_for(completed)
            assert robot.groups[-1] == 'gripper'
            assert robot.executions[-1].joint_names == [GRIPPER]
            entries = command_logs()
            assert any(e['phase']=='plan_request' and 'allowed_planning_time_s=5' in e['message'] for e in entries),entries
            assert any(e['phase']=='plan_timing' and 'duration_source=automatic' in e['message'] for e in entries),entries
            assert info()['jog_supported'] is True
            jog = dict(axis='gripper', frame='base', delta=-.001, planning_time_s=2.5)
            for invalid in [dict(jog, axis='x'), dict(jog, planning_time_s=0), dict(jog, extra=1), dict(jog, delta=.001)]:
                assert move(joint_targets={GRIPPER: .029}, motion_duration_s=6., jog=invalid)['accepted'] is False
            for delta, goal in [(-.001, .029), (.001, .030)]:
                reply = move(joint_targets={GRIPPER: goal}, motion_duration_s=6., jog=dict(jog, delta=delta))
                assert reply.get('accepted') is not False, reply
                wait_for(completed)
                arrival = ws.events[ws.command_id]['jog_arrival']
                assert abs(arrival['actual'] - delta) < 1e-8 and arrival['error'] < arrival['tolerance'], arrival
                assert any('allowed_planning_time_s=2.5' in e['message'] for e in command_logs())
            robot.single_point_plan = True
            before = len(robot.executions)
            reply = move(joint_targets={GRIPPER: robot.positions[GRIPPER] + .000434670653491825})
            assert reply.get('accepted') is not False, reply
            wait_for(completed)
            assert len(robot.executions) == before
            entries = command_logs()
            assert any(e['phase']=='plan_no_motion' for e in entries), entries
            event = ws.events[ws.command_id]
            assert event['position_error_check_enforced'] is True, event
            assert event['arrival_errors'][0]['position_tolerance'] == .0005, event
            assert any(e['phase']=='plan_point' and 'index=0 time_s=0' in e['message'] and 'positions=' in e['message'] for e in entries),entries
            assert any(e['phase']=='plan_joint_goal' and 'tolerance_above=0.0005' in e['message'] and 'target_delta=' in e['message'] for e in entries),entries
            # Off-target and malformed single-point results cannot become success.
            for off_target, bad_velocity in [(True, False), (False, True)]:
                robot.excessive_plan_velocity = bad_velocity
                reply = move(joint_targets={GRIPPER: robot.positions[GRIPPER] + (.002 if off_target else .000195)})
                assert reply.get('accepted') is not False, reply
                wait_for(lambda: completed('failed'))
                assert len(robot.executions) == before
                assert any(e['phase']=='plan_rejected' and 'no_motion_goal' in e['message'] for e in command_logs())
            robot.excessive_plan_velocity = False
            # Hold the arm moving to make the observation-only verification deterministic.
            def verifying():
                info()
                return ws.events.get(ws.command_id, {}).get('motion_phase') == 'verifying'
            for failure in ['drift', 'stale', 'cancel']:
                robot.feedback_speed = .04
                time.sleep(.15)
                assert move(joint_targets={GRIPPER: robot.positions[GRIPPER] + .000195}).get('accepted') is not False
                wait_for(verifying)
                if failure == 'drift':
                    robot.raw_gripper_offset = .002
                    robot.feedback_speed = 0.
                    wait_for(lambda: completed('failed'))
                    robot.raw_gripper_offset = 0.
                elif failure == 'stale':
                    robot.pause = True
                    wait_for(lambda: not info()['available'])
                    assert not completed(), 'stale feedback cannot release the lock'
                    robot.pause = False
                    robot.feedback_speed = 0.
                    wait_for(lambda: completed('canceled'))
                else:
                    ws.request('position_cancel', command_id=ws.command_id)
                    robot.feedback_speed = 0.
                    wait_for(lambda: completed('canceled'))
                assert len(robot.executions) == before
                wait_for(lambda: info()['gripper_available'])
            robot.single_point_plan = False
            robot.excessive_plan_velocity = True
            before = len(robot.executions)
            reply = move(joint_targets={GRIPPER: .02}, motion_duration_s=6.)
            assert reply.get('accepted') is not False, reply
            wait_for(lambda: completed('failed'))
            assert len(robot.executions) == before
            entries = command_logs()
            rejection = next(e for e in entries if e['phase']=='plan_rejected')
            assert 'joint='+GRIPPER in rejection['message'] and 'unit=m' in rejection['message'] and 'velocity_endpoints=' in rejection['message'], rejection
            assert any(e['phase']=='plan_timing' and 'duration_source=explicit' in e['message'] for e in entries),entries
            robot.excessive_plan_velocity = False
            robot.reported_quintic_plan = True
            before = len(robot.executions)
            target = robot.positions[GRIPPER] + .0004
            reply = move(joint_targets={GRIPPER: target})
            assert reply.get('accepted') is not False, reply
            wait_for(completed)
            assert len(robot.executions) == before + 1
            trajectory = robot.executions[-1]
            duration = trajectory.points[-1].time_from_start.sec + trajectory.points[-1].time_from_start.nanosec/1e9
            assert duration > .2
            scale = duration/.2
            assert abs(trajectory.points[1].velocities[0] - .004/scale) < 1e-10
            assert abs(trajectory.points[1].accelerations[0] - .04/(scale*scale)) < 1e-10
            entries = command_logs()
            assert any(e['phase']=='plan_retime' and 'joint='+GRIPPER in e['message'] for e in entries),entries
            assert any(e['phase']=='plan_timing' and 'spline_validation=passed' in e['message'] for e in entries),entries
            robot.reported_quintic_plan = False
            held = robot.positions[GRIPPER]
            reply = move(home=True)
            assert reply.get('accepted') is not False, reply
            wait_for(completed)
            assert robot.groups[-1] == 'arm' and robot.positions[GRIPPER] == held
            assert 'tcp_arrival' not in ws.events[ws.command_id]
            def pose(yaw):
                return dict(frame_id='base_link', tcp_link='gripper_link',
                            position=[.02*math.cos(yaw), .02*math.sin(yaw), .4],
                            orientation=[0., 0., math.sin((yaw+.3)/2), math.cos((yaw+.3)/2)])
            assert info()['tcp_pose_supported'] is True
            before = len(robot.groups)
            for invalid in [dict(pose(.2), frame_id='map'), dict(pose(.2), tcp_link='finger'),
                            dict(pose(.2), orientation=[0.,0.,0.,0.]),
                            dict(pose(.2), orientation=[0.,0.,0.,2.]),
                            dict(pose(.2), position=[0.,0.])]:
                assert move(tcp_pose=invalid)['accepted'] is False
            assert move(tcp_pose=pose(.2), home=False)['accepted'] is False
            assert move(tcp_pose=pose(.2), tcp_context='unknown')['accepted'] is False
            assert move(tcp_pose=pose(.2), tcp_context='robot_view', gripper_position=.025)['accepted'] is False
            assert move(joint_targets={GRIPPER: .02}, tcp_context='robot_view')['accepted'] is False
            for malformed_gripper in [None, 'oops', {}]:
                assert move(tcp_pose=pose(.2), gripper_position=malformed_gripper)['accepted'] is False
            assert len(robot.groups) == before
            reply = move(tcp_pose=pose(.2), motion_duration_s=6.)
            assert reply.get('accepted') is not False, reply
            wait_for(completed)
            assert robot.groups[-1] == 'arm'
            assert abs(robot.positions['joint1']-.2) < 1e-8
            settled = ws.events[ws.command_id]['tcp_arrival']
            assert settled['position_tolerance_m'] == .005 and settled['orientation_tolerance_rad'] == .02
            assert 0 <= settled['position_error_m'] < 1e-8 and 0 <= settled['orientation_error_rad'] < 1e-8
            reply = move(tcp_pose=pose(.1), gripper_position=.025, motion_duration_s=6.)
            assert reply.get('accepted') is not False, reply
            wait_for(completed)
            assert robot.groups[-1] == 'arm_with_gripper' and abs(robot.positions[GRIPPER]-.025)<1e-8
            assert len(ws.events[ws.command_id]['arrival_errors']) == 7
            assert ws.events[ws.command_id]['tcp_arrival']['position_error_m'] < 1e-8
            # Small yaw about the fixed TCP. The mock can only move joint1, so
            # the measured TCP also drifts by 0.2 mm (still within pose tolerance).
            for angle, delta in [(.11,.01),(.10,-.01)]:
                goal = dict(pose(angle), position=pose(angle-delta)['position'])
                reply = move(tcp_pose=goal, motion_duration_s=6.,
                             jog=dict(axis='yaw',frame='tool',delta=delta,planning_time_s=3.))
                assert reply.get('accepted') is not False, reply
                wait_for(completed)
                arrival = ws.events[ws.command_id]['jog_arrival']
                assert arrival['axis']=='yaw' and abs(arrival['actual']-delta)<1e-8, arrival
            held = robot.positions[GRIPPER]
            # A planner's success flag cannot override a wrong TCP orientation.
            robot.invalid_pose_plan = True
            before = len(robot.executions)
            reply = move(tcp_pose=pose(.2), motion_duration_s=6.)
            assert reply.get('accepted') is not False, reply
            wait_for(lambda: completed('failed'))
            assert len(robot.executions) == before
            assert 'tcp_arrival' not in ws.events[ws.command_id] and 'arrival_errors' not in ws.events[ws.command_id]
            robot.invalid_pose_plan = False
            # Per-joint errors <0.02rad can still exceed the orientation tolerance.
            robot.pose_measurement_bias = True
            # The legacy fixture has no managed MIT drive proof.
            reply = move(tcp_pose=pose(.2), motion_duration_s=6., tcp_context='robot_view')
            assert reply.get('accepted') is not False, reply
            wait_for(lambda: completed('failed'))
            robot.pose_measurement_bias = False
            settled = ws.events[ws.command_id]['tcp_arrival']
            assert not settled.get('diagnostic_only', False)
            assert math.isclose(settled['orientation_error_rad'], .03, abs_tol=1e-8), settled
            assert math.isclose(settled['position_error_m'], .04 * math.sin(.015), abs_tol=1e-8), settled
            # A small error on each joint can leave the TCP outside its 5 mm bound.
            robot.pose_translation_bias = True
            reply = move(tcp_pose=pose(.1), motion_duration_s=6.)
            assert reply.get('accepted') is not False, reply
            wait_for(lambda: completed('failed'))
            robot.pose_translation_bias = False
            failure = ws.events[ws.command_id]
            settled = failure['tcp_arrival']
            assert failure['code'] == 1 and settled['orientation_error_rad'] < 1e-8, failure
            assert math.isclose(settled['position_error_m'], .30 * math.sin(.045 / 2), abs_tol=1e-8), settled
            errors = {e['joint_name']: e for e in failure['arrival_errors']}
            assert math.isclose(errors['joint2']['position_error'], .045, abs_tol=1e-8)
            assert math.isclose(errors['joint5']['position_error'], -.045, abs_tol=1e-8)
            robot.positions['joint2'] = robot.positions['joint5'] = 0.
            time.sleep(.25)
            info()
            info()  # A status response precedes its replayed motion event.
            replay = ws.events[ws.command_id]
            assert replay['tcp_arrival'] == settled and replay['arrival_errors'] == failure['arrival_errors']
            for held_goal in [dict(joint_targets={GRIPPER: .02}), dict(tcp_pose=pose(.1), gripper_position=.02)]:
                robot.hold_plan = True
                command_id = str(uuid.uuid4())
                reply = ws.request('position_move', command_id=command_id, confirmation='ARMED', motion_duration_s=6., **held_goal)
                assert reply.get('accepted') is not False, reply
                wait_for(lambda: info()['busy'])
                before = len(robot.executions)
                ws.request('position_cancel', command_id=command_id)
                wait_for(lambda: completed('canceled'))
                assert len(robot.executions) == before and robot.positions[GRIPPER] == held
                assert 'tcp_arrival' not in ws.events[ws.command_id]
                if 'tcp_pose' in held_goal:
                    assert 'arrival_errors' not in ws.events[ws.command_id]
                robot.hold_plan = False
            robot.pause = True
            wait_for(lambda: not info()['available'])
            assert move(joint_targets={GRIPPER: .02})['accepted'] is False
            print('PASS: calibrated snapshot, limits/aliases, asynchronous positions, invalid/stale feedback, 7-axis and gripper-only execution, HOME hold, cancel-before-execute, full TCP pose constraints/offsets and orientation failures')
            ws.socket.close()
        finally:
            # Release a held callback even when a cancellation assertion fails,
            # so executor teardown cannot wait forever for its worker thread.
            robot.hold_plan = False
            process.send_signal(signal.SIGINT)
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
            executor.shutdown(timeout_sec=5)
            robot.destroy_node()
            rclpy.shutdown()


if __name__ == '__main__':
    main(sys.argv[1])

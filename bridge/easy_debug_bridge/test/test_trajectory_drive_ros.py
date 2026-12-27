#!/usr/bin/env python3
"""Real Bridge with isolated plugin/MCU/MoveIt peers; no physical motors."""
import json
import math
import os
from pathlib import Path
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import uuid

from ament_index_python.packages import get_package_prefix
import rclpy
from rclpy.action import ActionClient
from builtin_interfaces.msg import Duration
from control_msgs.action import FollowJointTrajectory
from trajectory_msgs.msg import JointTrajectoryPoint
from rclpy.callback_groups import ReentrantCallbackGroup
from rclpy.executors import MultiThreadedExecutor
from rclpy.qos import DurabilityPolicy, QoSProfile, ReliabilityPolicy, qos_profile_sensor_data
from action_msgs.msg import GoalStatus, GoalStatusArray
from std_msgs.msg import String
from std_srvs.srv import Trigger
from controller_manager_msgs.msg import ControllerState
from microros_stm32h723_bridge.msg import MotorControlStatus, JointCommand
from test_gripper_motion_ros import MockRobot, WebSocket, wait_for, ARM, GRIPPER
from test_trajectory_task_ros import DirectJTC, Robot as DirectRobot
from moveit_msgs.action import ExecuteTrajectory


class DriveRobot(MockRobot):
    def __init__(self):
        self.effort_active = False
        self.direct_feedback = False
        self.motor_enabled = True
        self.trajectories = []
        self.mode = 1
        self.sequence = 0
        self.frozen = None
        self.omit_reference = self.stale_state = False
        self.follow = False
        self.fail_execution = False
        self.cancel_case = None
        self.running = threading.Event()
        self.stop_requested = threading.Event()
        self.stop_events = []
        self.reference_goal, self.starts, self.ends = {}, {}, {}
        super().__init__()
        self.create_subscription(String, '/trajectory_execution_event', self.execution_event,
                                 QoSProfile(depth=1, reliability=ReliabilityPolicy.RELIABLE,
                                            durability=DurabilityPolicy.VOLATILE))
        # Each controller owns its own action UUID, independent of ExecuteTrajectory.
        self.jtcs = [rclpy.create_node(name + '_trajectory_controller') for name in ('arm', 'gripper')]
        self.status_pubs = [node.create_publisher(
            GoalStatusArray, '/' + node.get_name() + '/follow_joint_trajectory/_action/status',
            QoSProfile(depth=1, reliability=ReliabilityPolicy.RELIABLE,
                       durability=DurabilityPolicy.TRANSIENT_LOCAL)) for node in self.jtcs]
        self.runtime = dict(schema_version=1, managed=True, active=True, ready=True,
                            motion_inhibited=False, hold_for_switch=False, drive_mode='MIT',
                            joint_mask=127, motor_speed_limit=.2, boot_id='42', control_epoch=7,
                            source_id='123', lease_id=0)
        self.motor = MotorControlStatus()
        self.motor.protocol_version = 4
        self.motor.boot_id = 42
        self.motor.control_epoch = 7
        self.motor.mode = 1
        self.motor.verified_joint_mask = self.motor.pos_vel_supported_mask = 127
        self.motor.enabled_joint_mask = self.motor.selected_joint_mask = 127
        self.motor.control_modes = [1] * 7
        self.motor.position_min = [-10.] * 7
        self.motor.position_max = [10.] * 7
        self.motor.velocity_limit_max = [1.] * 7
        self.motor_pub = self.create_publisher(MotorControlStatus, '/stm32/motor_control_status', qos_profile_sensor_data)
        self.motor_timer = self.create_timer(.02, self.publish_motor)
        self.drive_group = ReentrantCallbackGroup()
        self.delay = 0.
        self.malformed = False
        self.holds = self.disables = 0
        self.drive_service = self.create_service(Trigger, '/microros_stm32h723_hardware/trajectory_drive_status',
                                                 self.drive_status, callback_group=self.drive_group)
        self.create_service(Trigger, '/microros_stm32h723_hardware/hold', self.hold,
                            callback_group=self.drive_group)
        self.create_subscription(JointCommand, '/stm32/joint_commands', self.command, qos_profile_sensor_data)
        self.arm = DirectJTC(self, 'arm', self.jtcs[0])

    def start_direct(self):
        # MoveIt tests publish action status manually. For the direct cases only
        # the ActionServer should own the controller's status publisher.
        for node, publisher in zip(self.jtcs, self.status_pubs):
            node.destroy_publisher(publisher)
        self.direct_feedback = True
        self.arm.start()

    def publish(self):
        # The direct fixture publishes fresh, stationary measured and desired
        # JTC samples with zero velocity on both controllers.
        if self.direct_feedback or (self.cancel_case and self.stop_requested.is_set()):
            DirectRobot.publish(self)
        else:
            super().publish()

    def publish_motor(self):
        if not self.motor_enabled:
            return
        self.motor.header.stamp = self.get_clock().now().to_msg()
        self.motor_pub.publish(self.motor)

    def controllers(self, request, response):
        response = super().controllers(request, response)
        if self.effort_active:
            row = ControllerState(name='gravity', state='active', type='gravity/Controller')
            row.claimed_interfaces = ['joint1/effort']
            response.controller.append(row)
        return response

    def drive_status(self, _, response):
        message = '{invalid' if self.malformed else json.dumps(self.runtime)
        time.sleep(self.delay)
        response.success = True
        response.message = message
        return response

    def hold(self, _, response):
        self.holds += 1
        self.runtime['hold_for_switch'] = True
        self.motor.mode = self.mode = 1 if self.runtime['drive_mode'] == 'POS_VEL' else 0
        self.stop_requested.set()
        response.success = True
        return response

    def execution_event(self, msg):
        self.stop_events.append(msg.data)
        if msg.data == 'stop':
            self.stop_requested.set()

    def jtc_goal(self, index, status):
        goal = GoalStatus(status=status)
        goal.goal_info.stamp = self.get_clock().now().to_msg()
        goal.goal_info.goal_id.uuid = list(uuid.uuid4().bytes)
        self.status_pubs[index].publish(GoalStatusArray(status_list=[goal]))
        return goal

    def plan(self, handle):
        start = handle.request.request.start_state.joint_state
        self.last_plan_start = dict(zip(start.name, start.position))
        return super().plan(handle)

    def run(self, handle):
        if self.cancel_case:
            trajectory = handle.request.trajectory.joint_trajectory
            self.executions.append(trajectory)
            # Simulate an interrupted arm move and, if present, a gripper
            # which already reached its own goal before the user canceled.
            self.positions.update(zip(trajectory.joint_names, trajectory.points[1].positions))
            self.feedback_speed = .08
            arm = self.jtc_goal(0, GoalStatus.STATUS_EXECUTING)
            if GRIPPER in trajectory.joint_names:
                self.positions[GRIPPER] = trajectory.points[-1].positions[trajectory.joint_names.index(GRIPPER)]
                self.jtc_goal(1, GoalStatus.STATUS_SUCCEEDED)
            self.running.set()
            # Like Humble, accepting an Action cancel alone does not stop the
            # execution manager. Wait for its stop event or the plugin HOLD.
            assert self.stop_requested.wait(5), 'missing stop event and fallback HOLD'
            self.feedback_speed = 0.
            if self.cancel_case == 'wrong_id':
                arm.goal_info.goal_id.uuid = list(uuid.uuid4().bytes)
            arm.status = GoalStatus.STATUS_CANCELED
            self.status_pubs[0].publish(GoalStatusArray(status_list=[arm]))
            result = ExecuteTrajectory.Result()
            result.error_code.val = -4 if self.cancel_case == 'control_failed' else -7
            handle.abort()  # MoveIt 2.5.9 reports PREEMPTED via an aborted action.
            return result
        if not self.fail_execution:
            return super().run(handle)
        self.executions.append(handle.request.trajectory.joint_trajectory)
        result = ExecuteTrajectory.Result()
        result.error_code.val = -4
        handle.abort()
        return result

    def command(self, message):
        if message.mode == 3:
            self.disables += 1
            self.motor.mode = self.mode = 3
            self.motor.disabled_verified = True
            self.motor.enabled_joint_mask = self.motor.lease_id = 0
            self.motor.last_command_sequence = self.sequence = message.sequence

    def configure_mode(self, mode):
        # A new hardware/JTC lifecycle initializes references from measured state.
        self.reference_goal.clear(); self.starts.clear(); self.ends.clear()
        self.runtime.update(drive_mode=mode, ready=True, motion_inhibited=False, hold_for_switch=False,
                            control_epoch=self.runtime['control_epoch']+1,
                            lease_id=9 if mode == 'POS_VEL' else 0)
        self.motor.disabled_verified = False
        self.motor.enabled_joint_mask = 127
        self.motor.control_epoch = self.runtime['control_epoch']
        self.motor.lease_id = self.runtime['lease_id']
        self.motor.owner_source_id = int(self.runtime['source_id']) if mode == 'POS_VEL' else 0
        self.motor.control_modes = [2 if mode == 'POS_VEL' else 1] * 7
        self.motor.mode = self.mode = 1


def main(binary):
    assert os.environ.get('ROS_DOMAIN_ID') == '212', 'Isolated ROS_DOMAIN_ID=212 required'
    assert os.environ.get('ROS_LOCALHOST_ONLY') == '1'
    rclpy.init()
    robot = DriveRobot()
    executor = MultiThreadedExecutor(num_threads=6)
    executor.add_node(robot)
    for node in robot.jtcs:
        executor.add_node(node)
    thread = threading.Thread(target=executor.spin, daemon=True)
    thread.start()
    with socket.socket() as reserve:
        reserve.bind(('127.0.0.1', 0))
        port = reserve.getsockname()[1]
    with tempfile.TemporaryFile(mode='w+') as log:
        process = subprocess.Popen([binary, '--ros-args', '-p', 'port:=%d' % port,
                                    '-p', 'status_topic:=/stm32/status'], stdout=log, stderr=log)
        ws = None
        try:
            def connect():
                try:
                    return WebSocket(port)
                except OSError:
                    return None
            ws = wait_for(connect)
            assert ws.request('hello')['trajectory_action_supported'] is True
            info = lambda: ws.request('position_motion_observe')
            def ready(mode):
                def check():
                    value = info()
                    return value['available'] and value['trajectory_drive']['ready'] and value['trajectory_drive']['drive_mode'] == mode
                wait_for(check, timeout=20)
            def move(targets, duration=None):
                fields = dict(command_id=str(uuid.uuid4()), confirmation='ARMED', joint_targets=targets)
                if duration is not None:
                    fields['motion_duration_s'] = duration
                answer = ws.request('position_move', **fields)
                assert answer.get('accepted'), answer
                return fields['command_id']
            def terminal(command):
                def check():
                    info()
                    event = ws.events.get(command, {})
                    return event if event.get('motion_phase') in ('succeeded', 'failed', 'canceled') else None
                return wait_for(check, timeout=15)

            ready('MIT')
            command = move({'joint1': .1})
            result = terminal(command)
            assert result['motion_phase'] == 'succeeded', result
            assert len(robot.executions) == 1, 'Managed MIT also validates planned paths before execution'
            robot.configure_mode('POS_VEL')
            ready('POS_VEL')
            command = move({'joint1': .9})
            result = terminal(command)
            assert result['motion_phase'] == 'succeeded', result
            plan = robot.executions[-1]
            duration = plan.points[-1].time_from_start.sec + plan.points[-1].time_from_start.nanosec / 1e9
            assert duration > 6., 'POS_VEL plan should be slowed to the motor cap: %r' % duration
            robot.effort_active = True
            wait_for(lambda: 'effort' in info()['trajectory_drive']['message'])
            rejected = ws.request('position_move', command_id=str(uuid.uuid4()), confirmation='ARMED', joint_targets={'joint1': .2})
            assert rejected.get('accepted') is False, rejected
            robot.effort_active = False
            ready('POS_VEL')

            # Bad and late plugin responses never authorize a legacy fallback.
            robot.malformed = True
            wait_for(lambda: not info()['trajectory_drive']['fresh'])
            assert not info()['available']
            robot.malformed = False
            ready('POS_VEL')
            robot.delay = .8
            wait_for(lambda: not info()['trajectory_drive']['fresh'])
            assert not info()['available']
            robot.delay = 0.
            ready('POS_VEL')

            # A new epoch during planning cancels the old result, even when the
            # actual drive name and configuration stay the same.
            robot.hold_plan = True
            count = len(robot.executions)
            command = move({'joint1': .2})
            wait_for(lambda: len(robot.groups) >= 3)
            robot.configure_mode('POS_VEL')
            result = terminal(command)
            assert result['motion_phase'] in ('canceled', 'failed'), result
            robot.hold_plan = False
            assert len(robot.executions) == count

            # Only a successful, settled Robot View MIT arm move can treat
            # measured TCP / jog deviations as diagnostics and keep planning.
            def tcp_move(yaw, **options):
                pose = dict(frame_id='base_link', tcp_link='gripper_link',
                            position=[.02 * math.cos(yaw), .02 * math.sin(yaw), .4],
                            orientation=[0., 0., math.sin((yaw + .3) / 2), math.cos((yaw + .3) / 2)])
                command = str(uuid.uuid4())
                reply = ws.request('position_move', command_id=command, confirmation='ARMED',
                                   tcp_pose=pose, motion_duration_s=6., **options)
                assert reply.get('accepted'), reply
                return terminal(command)

            robot.configure_mode('MIT')
            ready('MIT')
            # Parallel axes 150 mm apart give a start 10 mm behind the
            # zero pose along base X. The 0.334 mm Z drift is within the
            # jog's 1.25 mm start margin and its 2.5 mm planned error limit.
            bend = math.asin(.010 / .15)
            assert terminal(move({'joint1': 0., 'joint2': -bend, 'joint5': bend}))['motion_phase'] == 'succeeded'
            holds = robot.holds
            robot.pose_translation_bias = True
            result = tcp_move(0., tcp_context='robot_view',
                              jog=dict(axis='x', frame='base', delta=.010, planning_time_s=5.))
            assert result['motion_phase'] == 'succeeded' and result['code'] == 1, result
            assert result['tcp_arrival']['diagnostic_only'] is True, result
            assert result['tcp_arrival']['position_error_m'] > .005
            jog = result['jog_arrival']
            assert jog['axis'] == 'x' and jog['frame'] == 'base' and jog['delta'] == .010
            assert jog['error'] > jog['tolerance'] == .0025, jog
            assert math.isclose(jog['actual'], .010 + .15 * math.sin(.045), abs_tol=1e-8), jog
            assert robot.holds == holds and not robot.runtime['hold_for_switch']

            # No restart or mode switch. The next MoveGroup request must
            # start at the measured joints rather than the previous plan.
            result = tcp_move(.1, tcp_context='robot_view')
            assert robot.last_plan_start['joint2'] == .045 and robot.last_plan_start['joint5'] == -.045
            assert result['motion_phase'] == 'succeeded' and result['code'] == 1, result
            assert result['tcp_arrival']['diagnostic_only'] is True, result
            assert result['tcp_arrival']['position_error_m'] > .005
            assert robot.holds == holds and not robot.disables
            ready('MIT')

            # Missing context and POS_VEL still require measured pose accuracy.
            for mode, options in [('MIT', {}), ('POS_VEL', {'tcp_context': 'robot_view'})]:
                if mode == 'POS_VEL':
                    robot.configure_mode(mode)
                    ready(mode)
                holds = robot.holds
                result = tcp_move(.3 if mode == 'MIT' else .4, **options)
                assert result['motion_phase'] == 'failed' and result['code'] == 1, result
                assert result['tcp_arrival']['position_error_m'] > .005
                assert not result['tcp_arrival'].get('diagnostic_only', False)
                assert robot.holds > holds and robot.runtime['hold_for_switch'] and not robot.disables
                # Outwait the registry's pending-service deadline (500 ms)
                # and its next tick. A proven HOLD must not leave a late retry.
                confirmed_holds = robot.holds
                time.sleep(.8)
                assert robot.holds == confirmed_holds, 'extra HOLD after terminal proof'
            robot.pose_translation_bias = False

            robot.configure_mode('MIT')
            ready('MIT')
            robot.invalid_pose_plan = True
            before = len(robot.executions)
            result = tcp_move(.15, tcp_context='robot_view')
            assert result['motion_phase'] == 'failed' and 'tcp_arrival' not in result, result
            assert len(robot.executions) == before
            robot.invalid_pose_plan = False
            robot.fail_execution = True
            holds = robot.holds
            result = tcp_move(.15, tcp_context='robot_view')
            assert result['motion_phase'] == 'failed' and result['code'] == -4, result
            assert not result['tcp_arrival'].get('diagnostic_only', False)
            assert robot.holds > holds and not robot.disables
            robot.fail_execution = False

            # An aborted MoveIt execution must settle under healthy energized
            # hold, including POS_VEL TRACK with its still-valid lease.
            for mode in ('MIT', 'POS_VEL'):
                robot.configure_mode(mode)
                ready(mode)
                robot.fail_execution = True
                holds = robot.holds
                command = move({'joint1': .2})
                result = terminal(command)
                assert result['motion_phase'] == 'failed', result
                assert robot.holds > holds and not robot.disables
                assert robot.runtime['ready'] and robot.runtime['hold_for_switch']
                assert not robot.runtime['motion_inhibited']
                assert robot.motor.enabled_joint_mask == 127
                assert robot.motor.lease_id == (9 if mode == 'POS_VEL' else 0)
                robot.fail_execution = False

            def interrupt(mode, case, combined=False):
                robot.configure_mode(mode)
                ready(mode)
                robot.running.clear()
                robot.stop_requested.clear()
                robot.cancel_case = case
                epoch = robot.runtime['control_epoch']
                holds, events = robot.holds, len(robot.stop_events)
                start = robot.positions['joint1']
                targets = {'joint1': start + .02}
                if combined:
                    targets[GRIPPER] = robot.positions[GRIPPER] + .0005
                command = move(targets)
                assert robot.running.wait(5), 'execution never started'
                assert robot.groups[-1] == ('arm_with_gripper' if combined else 'arm')
                if case == 'ok':
                    # The latest JSB frame can differ from JTC actual while moving.
                    # Exercise the observed joint2 gap and a calibrated gripper gap.
                    offsets = {'joint2': .0206003, GRIPPER: -.002}
                    robot.broadcaster_positions = [
                        robot.positions[j] + offsets.get(j, 0.) for j in reversed(ARM + [GRIPPER])]
                time.sleep(.3)  # Deliver the live feedback and action statuses.
                if case == 'ok':
                    assert info()['busy'] and not robot.stop_requested.is_set()
                    assert not robot.runtime['hold_for_switch'] and robot.holds == holds
                    robot.broadcaster_positions = None
                if combined:
                    other = WebSocket(port)
                    try:
                        denied = other.request('position_cancel', command_id=command, user_cancel=True)
                        assert denied['op'] == 'error', denied
                        assert not robot.stop_requested.is_set() and info()['busy']
                    finally:
                        other.socket.close()
                fields = {} if case == 'legacy' else dict(user_cancel=True)
                ack = ws.request('position_cancel', command_id=command, **fields)
                assert ack['op'] == 'position_cancel_ack', ack
                result = terminal(command)
                robot.cancel_case = None
                assert robot.stop_events[events:] == ([] if case == 'legacy' else ['stop']), result
                assert robot.runtime['control_epoch'] == epoch and not robot.disables
                if case == 'ok':
                    assert result['motion_phase'] == 'canceled' and result['code'] == -7, result
                    assert not robot.runtime['hold_for_switch'] and robot.holds == holds
                    midpoint = robot.positions['joint1']
                    assert start < midpoint < targets['joint1']
                    ready(mode)
                    again = terminal(move({'joint1': start}))
                    assert again['motion_phase'] == 'succeeded', again
                    assert robot.last_plan_start['joint1'] == midpoint
                    time.sleep(.8)  # Outwait any delayed plugin HOLD service retry.
                    assert robot.runtime['control_epoch'] == epoch and not robot.disables
                    assert not robot.runtime['hold_for_switch'] and robot.holds == holds
                else:
                    assert robot.runtime['hold_for_switch'] and robot.holds > holds, result
                    blocked = ws.request('position_move', command_id=str(uuid.uuid4()),
                                         confirmation='ARMED', joint_targets={'joint1': start})
                    assert blocked.get('accepted') is False, blocked
                print('PASS MoveIt cancel', mode, case, 'combined' if combined else 'arm', flush=True)

            interrupt('MIT', 'ok')
            interrupt('POS_VEL', 'ok', combined=True)
            interrupt('MIT', 'wrong_id')
            interrupt('POS_VEL', 'control_failed')
            interrupt('MIT', 'legacy')

            # Ordinary JTC cancellation is goal-scoped. A failed cancellation
            # or lost lease still requires protective HOLD, never DISABLE.
            robot.start_direct()
            robot.configure_mode('POS_VEL')
            ready('POS_VEL')
            def direct(duration=10.):
                command = str(uuid.uuid4())
                start = [robot.positions[name] for name in ARM]
                goal = list(start); goal[0] -= .01
                answer = ws.request('trajectory_command', command_id=command, result_protocol='jtc_action_v1',
                    topic='/arm_trajectory_controller/joint_trajectory', joint_names=ARM,
                    trajectory_points=[dict(positions=start, velocities=[0.]*6, time_from_start=.1),
                                       dict(positions=goal, velocities=[0.]*6, time_from_start=duration)])
                assert answer.get('accepted'), answer
                return command
            def finished():
                value = ws.request('trajectory_task_status', command_id=command)
                return value if value['terminal'] else None

            holds = robot.holds
            command = direct()
            wait_for(lambda: len(robot.trajectories) == 1)
            robot.feedback_speed = .08
            time.sleep(.2)
            assert ws.request('trajectory_cancel', command_id=command)['accepted']
            wait_for(lambda: robot.arm.cancels)
            assert robot.arm.cancels == [robot.arm.executing[-1]]
            time.sleep(.4)
            assert not finished(), 'CANCELED without physical standstill must retain the lock'
            robot.feedback_speed = 0.
            result = wait_for(finished)
            assert result['result']['evidence'] == 'jtc_canceled', result
            assert robot.holds == holds and not robot.disables and not robot.runtime['hold_for_switch']

            # An aborted JTC result is a failure even at rest, never a success.
            robot.arm.abort = True
            command = direct()
            result = wait_for(finished)
            assert result['result']['task_phase'] == 'failed', result
            assert result['result']['evidence'] == 'jtc_aborted', result
            assert 'mock JTC goal tolerance' in result['result']['message'], result
            assert robot.holds == holds and not robot.disables
            robot.arm.abort = False

            # A missing cancellation result forces fallback. A HOLD request
            # without a new MCU readback cannot release the task.
            robot.arm.delay_cancel = True
            command = direct()
            wait_for(lambda: len(robot.trajectories) == 3)
            robot.motor_enabled = False
            assert ws.request('trajectory_cancel', command_id=command)['accepted']
            wait_for(lambda: robot.holds > holds)
            robot.arm.delay_cancel = False
            time.sleep(1.1)
            assert not finished()
            robot.motor_enabled = True
            result = wait_for(finished)
            assert result['result']['evidence'] == 'hold_observed', result
            assert not robot.disables
            robot.configure_mode('MIT')
            ready('MIT')
            command = direct()
            # No heartbeat: the Bridge's own five-second lease expires.
            result = wait_for(finished, timeout=12)
            assert result['result']['evidence'] == 'hold_observed', result
            assert not robot.disables
            # Explicit user DISABLE remains authoritative and can close a
            # managed task via independent output-off proof, not HOLD proof.
            robot.configure_mode('MIT')
            ready('MIT')
            command = direct(duration=1.2)
            wait_for(lambda: len(robot.trajectories) == 5)
            stopped = ws.request('joint_command', mode=3)
            assert stopped.get('op') == 'joint_command_ack', stopped
            result = wait_for(finished)
            assert result['result']['evidence'] == 'output_disabled', result
            assert robot.disables > 0
            robot.configure_mode('MIT')
            ready('MIT')
            # Use the real Jetson generator, never a WebView-supplied path.
            stack = 'microros_stm32h723_bridge'
            installed = (Path(get_package_prefix(stack)) / 'include' / stack / 'friction_sweep.hpp').is_file()
            capability = ws.request('hello').get('friction_sweep_supported')
            assert capability is installed, (capability, installed)
            if installed:
                def sweep(**changes):
                    args = dict(command_id=str(uuid.uuid4()), confirmation='ARMED', friction_joint='joint2',
                                result_protocol='jtc_action_v1')
                    args.update(changes)
                    return ws.request('trajectory_command', **args)

                total = len(robot.trajectories)
                for invalid in [dict(confirmation=''), dict(friction_joint='joint7'), dict(trajectory_points=[])]:
                    assert sweep(**invalid)['evidence'] == 'not_published'
                robot.configure_mode('POS_VEL')
                ready('POS_VEL')
                assert sweep()['evidence'] == 'not_published'
                assert len(robot.trajectories) == total
                robot.configure_mode('MIT')
                ready('MIT')
                reply = sweep()
                assert reply['accepted'], reply
                command = reply['command_id']
                wait_for(lambda: len(robot.trajectories) == total + 1)
                path = robot.trajectories[-1]
                assert list(path.joint_names) == ARM and len(path.points) == 25
                assert {p.velocities[1] for p in path.points} == {0., .08, -.08, .16, -.16}
                assert all(p.positions[k] == robot.positions[ARM[k]]
                           for p in path.points for k in (0, 2, 3, 4, 5))
                holds = robot.holds
                disables = robot.disables
                assert ws.request('trajectory_cancel', command_id=command)['accepted']
                assert wait_for(finished)['result']['evidence'] == 'jtc_canceled'
                assert robot.holds == holds and robot.disables == disables
                assert not robot.runtime['hold_for_switch']
                print('PASS friction sweep admission, 25-point MIT action and verified cancellation', flush=True)
                ready('MIT')
                start = round(robot.positions['joint2'] * 1e6)
                triple = dict(friction_profile='triple_both', friction_start_urad=start)
                for extra in [dict(friction_start_urad=start + 4000), dict(friction_direction='negative'),
                              dict(friction_profile='triple_positive'), dict(speeds=[0.08, 0.2])]:
                    assert sweep(**{**triple, **extra})['evidence'] == 'not_published'
                if ws.request('hello').get('friction_triple_supported'):
                    reply = sweep(**triple)
                    assert reply.get('accepted'), reply
                    command = reply['command_id']
                    wait_for(lambda: len(robot.trajectories) == total + 2)
                    path = robot.trajectories[-1]
                    assert len(path.points) == 33
                    assert {p.velocities[1] for p in path.points} == {0., .08, -.08, .14, -.14, .20, -.20}
                    assert ws.request('trajectory_cancel', command_id=command)['accepted']
                    assert wait_for(finished)['result']['evidence'] == 'jtc_canceled'
                    assert robot.holds == holds and robot.disables == disables
                    print('PASS three-speed friction action and verified cancellation', flush=True)
                    ready('MIT')
                else:
                    assert sweep(**triple)['evidence'] == 'not_published'
                    assert len(robot.trajectories) == total + 1
            # A second client owns a stationary goal on the same mock server.
            # Delay the Bridge's goal response until after its user cancel ACK.
            # A broadcast cancellation would incorrectly cancel both goals.
            peer = ActionClient(robot, FollowJointTrajectory, robot.arm.prefix + 'follow_joint_trajectory')
            assert peer.wait_for_server(timeout_sec=5)
            stationary = FollowJointTrajectory.Goal()
            stationary.trajectory.joint_names = ARM
            stationary.trajectory.points = [JointTrajectoryPoint(
                positions=[robot.positions[name] for name in ARM], velocities=[0.] * 6,
                time_from_start=Duration(sec=20))]
            submitted = peer.send_goal_async(stationary)
            wait_for(submitted.done)
            peer_goal = submitted.result()
            assert peer_goal.accepted
            peer_result = peer_goal.get_result_async()
            peer_id = bytes(peer_goal.goal_id.uuid)
            wait_for(lambda: robot.arm.executing[-1] == peer_id)
            count, cancels = len(robot.arm.requests), len(robot.arm.cancels)
            holds, disables = robot.holds, robot.disables
            robot.arm.allow_response.clear()
            try:
                command = direct()
                wait_for(lambda: len(robot.arm.requests) == count + 1)
                assert ws.request('trajectory_cancel', command_id=command)['accepted']
                assert not finished() and robot.arm.executing[-1] == peer_id
            finally:
                robot.arm.allow_response.set()
            result = wait_for(finished)
            assert result['result']['evidence'] == 'jtc_canceled', result
            assert robot.arm.executing[-1] != peer_id and not peer_result.done()
            assert robot.arm.cancels[cancels:] == [robot.arm.executing[-1]]
            assert robot.holds == holds and robot.disables == disables
            peer_goal.cancel_goal_async()
            wait_for(peer_result.done)
            assert peer_result.result().status == GoalStatus.STATUS_CANCELED
            print('PASS cancel during delayed goal acceptance preserved the other goal', flush=True)
            robot.arm.verify(ARM)
            robot.destroy_service(robot.drive_service)
            wait_for(lambda: not info()['trajectory_drive']['fresh'])
            status = info()['trajectory_drive']
            assert status['discovered'] and not status['ready'], status
            assert robot.disables > 0, 'Only the preceding explicit DISABLE may remove output'
            print('Managed MIT/POS_VEL admission, effort exclusion, retiming, late responses, identity change, HOLD cancellation/lease loss and sticky discovery passed')
        finally:
            if ws:
                ws.socket.close()
            process.send_signal(signal.SIGINT)
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill(); process.wait()
            log.seek(0)
            print(log.read()[-14000:])
            robot.arm.shutdown = True
            executor.shutdown()
            for node in robot.jtcs:
                node.destroy_node()
            robot.destroy_node()
            rclpy.shutdown()
            thread.join(timeout=2)


if __name__ == '__main__':
    main(sys.argv[1])

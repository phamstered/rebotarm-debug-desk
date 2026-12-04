#!/usr/bin/env python3
"""Real Bridge with isolated plugin/MCU/MoveIt peers; no physical motors."""
import json
import os
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import uuid

import rclpy
from rclpy.callback_groups import ReentrantCallbackGroup
from rclpy.executors import MultiThreadedExecutor
from rclpy.qos import qos_profile_sensor_data
from std_srvs.srv import Trigger
from controller_manager_msgs.msg import ControllerState
from microros_stm32h723_bridge.msg import MotorControlStatus, JointCommand
from test_gripper_motion_ros import MockRobot, WebSocket, wait_for, ARM, GRIPPER
from test_trajectory_task_ros import Robot as DirectRobot
from trajectory_msgs.msg import JointTrajectory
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
        self.reference_goal, self.starts, self.ends = {}, {}, {}
        super().__init__()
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
        self.create_subscription(JointTrajectory, '/arm_trajectory_controller/joint_trajectory',
                                 lambda message: DirectRobot.trajectory(self, message), 10)

    def publish(self):
        if self.direct_feedback:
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
        response.success = True
        return response

    def run(self, handle):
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
    rclpy.init()
    robot = DriveRobot()
    executor = MultiThreadedExecutor(num_threads=6)
    executor.add_node(robot)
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
            # Direct JTC cancellation/lease loss must HOLD, never DISABLE.
            robot.configure_mode('POS_VEL')
            robot.direct_feedback = True
            ready('POS_VEL')
            def direct(duration=10.):
                command = str(uuid.uuid4())
                start = [robot.positions[name] for name in ARM]
                goal = list(start); goal[0] -= .01
                answer = ws.request('trajectory_command', command_id=command,
                    topic='/arm_trajectory_controller/joint_trajectory', joint_names=ARM,
                    trajectory_points=[dict(positions=start, velocities=[0.]*6, time_from_start=.1),
                                       dict(positions=goal, velocities=[0.]*6, time_from_start=duration)])
                assert answer.get('accepted'), answer
                return command
            command = direct()
            robot.motor_enabled = False
            ws.request('trajectory_cancel', command_id=command)
            wait_for(lambda: robot.holds > 0)
            time.sleep(1.1)  # HOLD request without a new MCU readback is not proof.
            assert not ws.request('trajectory_task_status', command_id=command)['terminal']
            robot.motor_enabled = True
            def held():
                value = ws.request('trajectory_task_status', command_id=command)
                return value if value['terminal'] else None
            result = wait_for(held)
            assert result['result']['evidence'] == 'hold_observed', result
            assert not robot.disables
            robot.configure_mode('MIT')
            ready('MIT')
            command = direct()
            # No heartbeat: the Bridge's own five-second lease expires.
            result = wait_for(held, timeout=12)
            assert result['result']['evidence'] == 'hold_observed', result
            assert not robot.disables
            # Explicit user DISABLE remains authoritative and can close a
            # managed task via independent output-off proof, not HOLD proof.
            robot.configure_mode('MIT')
            ready('MIT')
            command = direct(duration=1.2)
            stopped = ws.request('joint_command', mode=3)
            assert stopped.get('op') == 'joint_command_ack', stopped
            result = wait_for(held)
            assert result['result']['evidence'] == 'output_disabled', result
            assert robot.disables > 0
            robot.configure_mode('MIT')
            ready('MIT')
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
            executor.shutdown()
            robot.destroy_node()
            rclpy.shutdown()
            thread.join(timeout=2)


if __name__ == '__main__':
    main(sys.argv[1])

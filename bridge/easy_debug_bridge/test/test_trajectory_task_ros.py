#!/usr/bin/env python3
"""Real Bridge adapter with mock ROS publishers and JTC Action servers ONLY, isolated domain 221."""
import os
import copy
import signal
import socket
import subprocess
import sys
import threading
import time
import uuid

import rclpy
from rclpy.action import ActionServer, CancelResponse, GoalResponse
from rclpy.callback_groups import ReentrantCallbackGroup
from rclpy.executors import MultiThreadedExecutor
from rclpy.qos import qos_profile_sensor_data
from control_msgs.action import FollowJointTrajectory
from control_msgs.msg import JointTrajectoryControllerState
from sensor_msgs.msg import JointState
from trajectory_msgs.msg import JointTrajectory
from microros_stm32h723_bridge.msg import HardwareStatus, JointCommand
from test_gripper_motion_ros import MockRobot, WebSocket, wait_for, ARM, GRIPPER, SCALE, OFFSET


class DirectJTC:
    """A controllable action peer and a separate spy for forbidden topic sends."""

    def __init__(self, robot, name, node=None):
        self.robot = robot
        self.node = node or robot
        self.prefix = '/' + name + '_trajectory_controller/'
        self.requests = []
        self.executing = []
        self.cancels = []
        self.topic_messages = []
        self.allow_response = threading.Event()
        self.allow_response.set()
        self.reject = self.abort = False
        self.delay_cancel = self.delay_result = False
        self.shutdown = False
        self.subscription = self.node.create_subscription(
            JointTrajectory, self.prefix + 'joint_trajectory', self.topic_messages.append, 10)

    def start(self):
        self.server = ActionServer(
            self.node, FollowJointTrajectory, self.prefix + 'follow_joint_trajectory',
            execute_callback=self.execute, goal_callback=self.accept, cancel_callback=self.cancel,
            callback_group=ReentrantCallbackGroup())

    def accept(self, goal):
        self.requests.append(goal)
        if not self.allow_response.wait(5):
            return GoalResponse.REJECT
        return GoalResponse.REJECT if self.reject else GoalResponse.ACCEPT

    def cancel(self, handle):
        self.cancels.append(bytes(handle.goal_id.uuid))
        return CancelResponse.ACCEPT

    def execute(self, handle):
        self.executing.append(bytes(handle.goal_id.uuid))
        path = handle.request.trajectory
        Robot.trajectory(self.robot, path)
        result = FollowJointTrajectory.Result()
        duration = path.points[-1].time_from_start
        end = time.monotonic() + duration.sec + duration.nanosec / 1e9
        while not self.shutdown:
            if handle.is_cancel_requested:
                if not self.delay_cancel:
                    for name in path.joint_names:
                        self.robot.reference_goal[name] = self.robot.positions[name]
                        self.robot.ends[name] = 0.
                    handle.canceled()
                    return result
            elif self.abort:
                for name in path.joint_names:
                    self.robot.reference_goal[name] = self.robot.positions[name]
                    self.robot.ends[name] = 0.
                result.error_code = result.GOAL_TOLERANCE_VIOLATED
                result.error_string = 'mock JTC goal tolerance'
                handle.abort()
                return result
            elif not self.delay_result and time.monotonic() >= end:
                handle.succeed()
                return result
            time.sleep(.01)
        if handle.is_cancel_requested:
            handle.canceled()
        else:
            handle.abort()
        return result

    def verify(self, joints):
        assert not self.topic_messages, 'Bridge duplicated an Action via the Topic'
        for request in self.requests:
            assert list(request.trajectory.joint_names) == joints
            assert not request.path_tolerance and not request.goal_tolerance
            assert request.goal_time_tolerance.sec == request.goal_time_tolerance.nanosec == 0
        assert len(set(self.executing)) == len(self.executing)


class Robot(MockRobot):
    def __init__(self):
        self.trajectories = []
        self.commands = []
        self.mode = HardwareStatus.MODE_TRACK
        self.sequence = 0
        self.frozen = None
        self.omit_reference = False
        self.stale_state = False
        self.follow = True
        self.reference_goal = {}
        self.ends = {}
        self.starts = {}
        super().__init__()
        # Direct JTC must not depend on either MoveIt Action server being up.
        self.move.destroy()
        self.execute.destroy()
        self.arm = DirectJTC(self, 'arm')
        self.arm.start()
        self.gripper = DirectJTC(self, 'gripper')  # Start after testing missing Action.
        self.command_sub = self.create_subscription(JointCommand, '/stm32/joint_commands', self.disable, qos_profile_sensor_data)

    def trajectory(self, msg):
        duration = msg.points[-1].time_from_start
        assert msg.header.stamp.sec == 0 and msg.header.stamp.nanosec == 0, "JTC must start at consumption"
        start = self.get_clock().now().nanoseconds / 1e9
        end = start + duration.sec + duration.nanosec / 1e9
        for name, value in zip(msg.joint_names, msg.points[-1].positions):
            self.reference_goal[name] = value
            self.ends[name] = end
            self.starts[name] = start
            if self.follow:
                self.positions[name] = value
        self.trajectories.append(msg)

    def disable(self, msg):
        self.commands.append(msg)
        assert msg.mode == 3
        assert all(x == 0 for values in [msg.position, msg.velocity, msg.kp, msg.kd, msg.effort] for x in values)
        self.mode = msg.mode
        self.sequence = msg.sequence

    def publish(self):
        if self.pause:
            return
        stamp = self.frozen or self.get_clock().now().to_msg()
        now = self.get_clock().now().nanoseconds / 1e9
        names = ARM + [GRIPPER]
        raw_stamp = stamp
        if getattr(self, 'raw_lead_ns', 0):
            raw_stamp = copy.deepcopy(stamp)
            raw_stamp.sec, raw_stamp.nanosec = divmod(
                stamp.sec * 10**9 + stamp.nanosec + self.raw_lead_ns, 10**9)
        joint = JointState()
        joint.header.stamp = raw_stamp
        joint.name = names
        joint.position = [self.positions[j] for j in ARM] + [(self.positions[GRIPPER] - OFFSET) / SCALE]
        joint.position[1] += self.raw_arm_offset
        joint.velocity = [self.feedback_speed] * 6 + [0.]
        joint.effort = [0.] * 7
        self.joints_pub.publish(joint)
        broadcast = JointState()
        broadcast.header.stamp = stamp
        broadcast.name = names
        broadcast.position = [self.positions[j] for j in names]
        broadcast.velocity = [0.] * 7
        self.broadcaster_pub.publish(broadcast)
        for publisher, names in [(self.arm_pub, ARM), (self.gripper_pub, [GRIPPER])]:
            state = JointTrajectoryControllerState()
            state.header.stamp = stamp
            if self.stale_state:
                state.header.stamp = copy.deepcopy(stamp)
                state.header.stamp.sec -= 2
            state.joint_names = names
            state.actual.positions = [self.positions[j] for j in names]
            state.actual.velocities = [0.] * len(names)
            if not self.omit_reference:
                state.desired.positions = [self.reference_goal.get(j, self.positions[j]) for j in names]
                elapsed = max(0, int((now - self.starts.get(names[0], now)) * 1e9))
                state.desired.time_from_start.sec = elapsed // 1000000000
                state.desired.time_from_start.nanosec = elapsed % 1000000000
                state.desired.velocities = [0. if now >= self.ends.get(j, 0.) else .001 for j in names]
            publisher.publish(state)
        hw = HardwareStatus()
        hw.header.stamp = raw_stamp
        hw.mode = self.mode
        hw.active_joint_mask = 127
        hw.last_command_sequence = self.sequence
        self.hardware_pub.publish(hw)


def main(binary):
    assert os.environ.get('ROS_DOMAIN_ID') == '221'
    assert os.environ.get('ROS_LOCALHOST_ONLY') == '1'
    rclpy.init()
    robot = Robot()
    executor = MultiThreadedExecutor(num_threads=4)
    executor.add_node(robot)
    thread = threading.Thread(target=executor.spin, daemon=True)
    thread.start()
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        port = sock.getsockname()[1]
    with open('/tmp/260-trajectory-task-ros.log', 'w') as log:
        process = subprocess.Popen([binary, '--ros-args', '-p', 'port:=%d' % port], stdout=log, stderr=log)
        clients = []
        try:
            def connect():
                try:
                    return WebSocket(port)
                except OSError:
                    return None
            ws = wait_for(connect)
            clients.append(ws)
            other = WebSocket(port)
            clients.append(other)
            assert ws.request('hello')['trajectory_action_supported'] is True

            def request(client=ws, gripper=False, duration=1.2, result_protocol='jtc_action_v1', **extras):
                names = [GRIPPER] if gripper else ARM
                start = [robot.positions[n] for n in names]
                goal = [p + (.001 if gripper else .02) for p in start]
                args = dict(command_id=str(uuid.uuid4()),
                            topic='/%s_trajectory_controller/joint_trajectory' % ('gripper' if gripper else 'arm'),
                            joint_names=names,
                            trajectory_points=[dict(positions=start, velocities=[0.] * len(names), time_from_start=.1),
                                               dict(positions=goal, velocities=[0.] * len(names), time_from_start=duration)])
                if result_protocol is not None:
                    args['result_protocol'] = result_protocol
                args.update(extras)
                return args, client.request('trajectory_command', **args)

            # Model/feedback startup refusals must prove no dispatch.
            def ready(**fields):
                args, reply = request(**fields)
                if reply.get('accepted'):
                    return args
                assert reply.get('evidence') == 'not_published', reply
                return None
            robot.arm.delay_result = True
            args = wait_for(ready)
            ident = args['command_id']
            query = lambda cid=ident, client=ws: client.request('trajectory_task_status', command_id=cid)
            assert not query()['terminal']
            assert not other.request('trajectory_heartbeat', command_id=ident)['renewed']
            assert ws.request('trajectory_heartbeat', command_id=ident)['renewed']
            duplicate = ws.request('trajectory_command', **args)
            assert duplicate['op'] == 'error', duplicate
            blocked, reply = request(other)
            assert reply.get('evidence') == 'not_published', reply
            assert query(blocked['command_id'])['result']['evidence'] == 'not_published'
            assert ws.request('position_move', command_id=str(uuid.uuid4()), confirmation='ARMED', positions=[0.] * 6)['accepted'] is False
            # Even an apparently settled endpoint cannot replace an Action result.
            wait_for(lambda: len(robot.trajectories) == 1)
            time.sleep(1.6)
            assert not query()['terminal'] and not robot.commands
            # Offset from the endpoint exceeds the former 0.01 Bridge tolerance.
            # A successful JTC result is authoritative even without a desired frame.
            robot.raw_arm_offset = .015
            robot.omit_reference = True
            time.sleep(.2)
            robot.arm.delay_result = False
            done = wait_for(lambda: (x if x['terminal'] else None) if (x := query()) else None)
            robot.raw_arm_offset = 0.
            robot.omit_reference = False
            time.sleep(.2)
            assert done['result']['evidence'] == 'jtc_succeeded', done
            assert len(robot.trajectories) == 1
            assert not robot.commands
            assert query('unknown')['known'] is False
            assert query('unknown')['terminal'] is False
            # Completion is retained for a different socket without replay.
            assert query(ident, other)['result'] == done['result']

            # Older clients cannot interpret Action terminal evidence. Refuse
            # their unmarked requests before dispatch, including on reconnect.
            for protocol in (None, 'jtc_action_v0', ['jtc_action_v1']):
                bad, reply = request(result_protocol=protocol)
                assert reply['accepted'] is False and reply['evidence'] == 'not_published', reply
                result = query(bad['command_id'], other)['result']
                assert result['task_phase'] == 'failed' and result['evidence'] == 'not_published', result
            assert len(robot.arm.requests) == 1 and not robot.arm.topic_messages

            # Strict parser, controller whitelist, dynamic bounds and nanosecond resolution.
            for extras in [dict(extra=True), dict(topic='/other/joint_trajectory'),
                           dict(trajectory_points=[dict(positions=[0.] * 6, time_from_start=.1, bogus=0)]),
                           dict(trajectory_points=[dict(positions=[.8] * 6, velocities=[0.] * 6, time_from_start=.1)]),
                           dict(trajectory_points=[dict(positions=[.02] * 6, time_from_start=.1),
                                                   dict(positions=[.02] * 6, time_from_start=.10000000001)])]:
                bad, reply = request(**extras)
                assert reply.get('evidence') == 'not_published', reply
                assert query(bad['command_id'])['terminal']
            assert len(robot.trajectories) == 1

            robot.stale_state = True
            time.sleep(.2)
            bad, reply = request()
            assert reply.get('evidence') == 'not_published', reply
            assert '时间戳' in reply['message'], reply
            robot.stale_state = False
            time.sleep(.2)

            # A JTC without an Action server must never receive a Topic fallback.
            missing, reply = request(gripper=True)
            assert reply.get('evidence') == 'not_published' and 'action' in reply['message'].lower(), reply
            assert query(missing['command_id'])['terminal']
            assert not robot.gripper.topic_messages
            # Gripper raw angle is converted to metres using saved calibration.
            robot.gripper.start()
            grip = wait_for(lambda: ready(gripper=True))
            wait_for(lambda: query(grip['command_id'])['terminal'])
            assert query(grip['command_id'])['result']['evidence'] == 'jtc_succeeded'

            # A rejection after dispatch must be retained by command_id.
            robot.arm.reject = True
            rejected, reply = request()
            assert reply['accepted'], reply
            wait_for(lambda: query(rejected['command_id'])['terminal'])
            refusal = query(rejected['command_id'])['result']
            assert refusal['task_phase'] == 'failed' and refusal['evidence'] == 'not_published', refusal
            assert len(robot.trajectories) == 2 and not robot.commands
            robot.arm.reject = False

            # Cancel ACK alone is insufficient. Withhold the terminal result until
            # the protection deadline, then withhold stationary reference proof.
            robot.follow = False
            robot.arm.delay_cancel = True
            cancel, reply = request(duration=1.5)
            assert reply.get('accepted'), reply
            wait_for(lambda: len(robot.trajectories) == 3)
            robot.omit_reference = True
            assert other.request('trajectory_cancel', command_id=cancel['command_id'])['accepted']
            wait_for(lambda: len(robot.commands) >= 3)
            assert robot.arm.cancels == [robot.arm.executing[-1]]
            assert not query(cancel['command_id'])['terminal']
            robot.arm.delay_cancel = False
            time.sleep(1.7)
            assert not query(cancel['command_id'])['terminal']
            robot.omit_reference = False
            wait_for(lambda: query(cancel['command_id'])['terminal'])
            assert query(cancel['command_id'])['result']['evidence'] == 'output_disabled'
            sequences = [m.sequence for m in robot.commands]
            assert len(sequences) == len(set(sequences))

            # Disconnect cancels the owner; another socket cannot keep it alive.
            robot.mode = HardwareStatus.MODE_TRACK
            robot.follow = True
            robot.reference_goal.clear()
            time.sleep(.2)
            lost, reply = request(client=other, duration=1.5)
            assert reply.get('accepted'), reply
            wait_for(lambda: len(robot.trajectories) == 4)
            other.socket.close()
            wait_for(lambda: query(lost['command_id'])['terminal'])
            assert query(lost['command_id'])['result']['evidence'] == 'output_disabled'
            assert len(robot.trajectories) == 4
            # Read-only polling and fresh ROS data must not extend the lease.
            robot.mode = HardwareStatus.MODE_TRACK
            robot.follow = False
            robot.reference_goal.clear()
            time.sleep(.2)
            robot.arm.delay_result = True
            leased, reply = request(duration=2.)
            assert reply.get('accepted'), reply
            started = time.monotonic()
            while time.monotonic() - started < 4.5:
                assert not query(leased['command_id'])['terminal']
                time.sleep(.1)
            wait_for(lambda: query(leased['command_id'])['terminal'], timeout=4)
            assert query(leased['command_id'])['result']['evidence'] == 'output_disabled'
            assert len(robot.trajectories) == 5
            robot.arm.delay_result = False

            # Only the independent STM32 measurement has a start margin. Both
            # controller interpolation seeds and the published points stay legal.
            robot.mode = HardwareStatus.MODE_TRACK
            robot.follow = True
            robot.reference_goal.clear()
            robot.positions['joint2'] = -1.
            robot.raw_arm_offset = -.01001
            time.sleep(.2)
            _, reply = request()
            assert reply.get('evidence') == 'not_published' and '实测起点' in reply['message'], reply
            robot.raw_arm_offset = -.00133514404296875
            robot.reference_goal['joint2'] = -1.001
            time.sleep(.2)
            _, reply = request()
            assert reply.get('evidence') == 'not_published' and '插值起点' in reply['message'], reply
            assert len(robot.trajectories) == 5
            robot.reference_goal.clear()
            time.sleep(.2)
            inward, reply = request()
            assert reply.get('accepted'), reply
            wait_for(lambda: query(inward['command_id'])['terminal'])
            assert query(inward['command_id'])['result']['evidence'] == 'jtc_succeeded'
            assert len(robot.trajectories) == 6
            assert [p.positions[1] for p in robot.trajectories[-1].points] == [-1., -.98]
            # A fresh post-publication out-of-range sample is a runtime fault,
            # even if the deviation would have been acceptable at admission.
            robot.follow = False
            robot.raw_arm_offset = 0.
            time.sleep(.2)
            running, reply = request(duration=2.)
            assert reply.get('accepted'), reply
            wait_for(lambda: len(robot.trajectories) == 7)
            robot.raw_arm_offset = -.021
            wait_for(lambda: query(running['command_id'])['terminal'], timeout=4)
            assert query(running['command_id'])['result']['evidence'] == 'output_disabled'
            assert not robot.groups and not robot.executions
            robot.arm.verify(ARM)
            robot.gripper.verify([GRIPPER])
            assert len(robot.arm.requests) == 7 and len(robot.gripper.requests) == 1
            assert not robot.gripper.cancels
            print('PASS JTC Action admission, parser, bounds, result identity, gripper units, cancel, disconnect, lease, retention')
        finally:
            for client in clients:
                client.socket.close()
            process.send_signal(signal.SIGINT)
            try:
                process.wait(timeout=8)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
            robot.arm.shutdown = robot.gripper.shutdown = True
            executor.shutdown()
            robot.destroy_node()
            rclpy.shutdown()
            thread.join(timeout=3)


if __name__ == '__main__':
    main(sys.argv[1])

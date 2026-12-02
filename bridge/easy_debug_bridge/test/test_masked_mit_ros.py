#!/usr/bin/env python3
"""Real ROS serialization and Bridge routing; isolated domain, no motor hardware."""
import os
import socket
import subprocess
import sys
import tempfile
import threading
import time
import rclpy
from rclpy.node import Node
from rclpy.qos import QoSProfile, ReliabilityPolicy
from sensor_msgs.msg import JointState
from microros_stm32h723_bridge.msg import HardwareStatus, JointCommand, JointCommandMasked, MotorControlStatus
from ros_test_websocket import WebSocket


def wait(check):
    until = time.monotonic() + 8
    while time.monotonic() < until:
        result = check()
        if result:
            return result
        time.sleep(.02)
    raise AssertionError('masked MIT isolated test timed out')


class Peer(Node):
    def __init__(self):
        super().__init__('masked_mit_peer')
        self.version = 3
        self.sequence = 0
        self.masked = []
        self.legacy = []
        qos = QoSProfile(depth=10, reliability=ReliabilityPolicy.BEST_EFFORT)
        self.status = self.create_publisher(MotorControlStatus, '/mask_test/motor_control_status', qos)
        self.hardware = self.create_publisher(HardwareStatus, '/mask_test/status', qos)
        self.joints = self.create_publisher(JointState, '/mask_test/joint_states', qos)
        self.create_subscription(JointCommand, '/mask_test/joint_commands', self.receive_legacy, qos)
        self.create_subscription(JointCommandMasked, '/mask_test/joint_commands_masked', self.receive_masked, qos)
        self.create_timer(.02, self.publish_state)

    def receive_legacy(self, message):
        self.legacy.append(message)
        self.sequence = message.sequence

    def receive_masked(self, message):
        self.masked.append(message)
        self.sequence = message.sequence

    def publish_state(self):
        stamp = self.get_clock().now().to_msg()
        s = MotorControlStatus()
        s.header.stamp = stamp
        s.protocol_version = self.version
        s.boot_id = 42
        s.control_epoch = 1
        s.mode = 3
        s.disabled_verified = True
        s.verified_joint_mask = s.pos_vel_supported_mask = 127
        s.control_modes = [1] * 7
        s.position_min = [-3.] * 7
        s.position_max = [3.] * 7
        s.velocity_limit_max = [1.] * 7
        s.last_command_sequence = self.sequence
        self.status.publish(s)
        h = HardwareStatus()
        h.header.stamp = stamp
        h.mode = 3
        h.active_joint_mask = 127
        h.last_command_sequence = self.sequence
        self.hardware.publish(h)
        j = JointState()
        j.header.stamp = stamp
        j.name = [f'joint{i}' for i in range(1, 8)]
        j.position = j.velocity = j.effort = [0.] * 7
        self.joints.publish(j)


def main(binary):
    assert os.environ.get('ROS_DOMAIN_ID') == '228'
    assert os.environ.get('ROS_LOCALHOST_ONLY') == '1'
    rclpy.init()
    node = Peer()
    thread = threading.Thread(target=rclpy.spin, args=(node,), daemon=True)
    thread.start()
    with socket.socket() as endpoint:
        endpoint.bind(('127.0.0.1', 0))
        port = endpoint.getsockname()[1]
    client = None
    with tempfile.TemporaryFile(mode='w+') as log:
        process = subprocess.Popen([binary, '--ros-args', '-p', f'port:={port}',
            '-p', 'command_topic:=/mask_test/joint_commands', '-p', 'status_topic:=/mask_test/status',
            '-p', 'joint_state_topic:=/mask_test/joint_states'], stdout=log, stderr=log)
        try:
            def connect():
                try:
                    return WebSocket(port)
                except (OSError, RuntimeError):
                    return None
            client = wait(connect)
            caps = lambda: client.request('motor_capabilities')['motor_control']
            wait(lambda: caps()['fresh'])
            frame = dict(mode=1, active_joint_mask=1, position=[0.] * 7,
                         kp=8., kd=2., velocity=0., effort=0., confirmation='ARMED')
            for version in (2, 3):
                node.version = version
                wait(lambda: caps()['protocol_version'] == version)
                reply = client.request('joint_command', **frame)
                assert reply['op'] == 'error' and 'JointCommandMasked' in reply['message'], reply
                assert not node.masked and not node.legacy
            node.version = 4
            wait(lambda: caps()['protocol_version'] == 4)
            for mask in (1, 4, 127):
                before = len(node.masked)
                reply = client.request('joint_command', **{**frame, 'active_joint_mask': mask})
                assert reply['op'] == 'joint_command_ack', reply
                wait(lambda: len(node.masked) > before)
                m = node.masked[-1]
                assert m.active_joint_mask == mask and m.sequence == reply['sequence']
                assert not node.legacy, 'masked MIT silently fell back to all-axis legacy'
                for i in range(7):
                    assert m.kp[i] == (8. if mask & (1 << i) else 0.)
                    assert m.kd[i] == (2. if mask & (1 << i) else 0.)
                    assert m.position[i] == m.velocity[i] == m.effort[i] == 0.
            count = len(node.masked)
            for mask in (0, 128, 255):
                assert client.request('joint_command', **{**frame, 'active_joint_mask': mask})['op'] == 'error'
            time.sleep(.05)
            assert len(node.masked) == count
            stop = client.request('joint_command', mode=3)
            assert stop['op'] == 'joint_command_ack'
            wait(lambda: len(node.legacy) > 0)
            for m in node.legacy:
                assert m.mode == 3 and all(value == 0 for key in ('position', 'velocity', 'kp', 'kd', 'effort') for value in getattr(m, key))
        except Exception:
            log.seek(0)
            print(log.read())
            raise
        finally:
            if client:
                client.socket.close()
            process.terminate()
            process.wait(timeout=10)
            rclpy.shutdown()
            thread.join(timeout=5)
            node.destroy_node()
    print('masked MIT ROS routing passed (no hardware)')


if __name__ == '__main__':
    main(sys.argv[1])

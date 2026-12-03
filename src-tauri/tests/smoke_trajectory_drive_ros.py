#!/usr/bin/env python3
"""Native transition subprocess + installed ROS guard, isolated simulated peers.

Run with ROS_DOMAIN_ID=213 ROS_LOCALHOST_ONLY=1 after sourcing the managed
plugin overlay. No Bridge, serial, CAN, or physical motor is used here.
"""
import json
import os
from pathlib import Path
import subprocess
import sys
import threading
import time

if os.environ.get('ROS_DOMAIN_ID') != '213' or os.environ.get('ROS_LOCALHOST_ONLY') != '1':
    raise SystemExit('Requires isolated ROS_DOMAIN_ID=213 ROS_LOCALHOST_ONLY=1')

import rclpy
from rclpy.executors import SingleThreadedExecutor
from rclpy.qos import qos_profile_sensor_data
from sensor_msgs.msg import JointState
from std_srvs.srv import Trigger
from microros_stm32h723_bridge.msg import MotorControlStatus, JointCommandMasked, JointCommandV2


class Peer:
    def __init__(self):
        self.node = rclpy.create_node('native_drive_simulated_peer')
        self.events = []
        self.velocity = 0.
        self.delay = 0.
        self.sequence = 20
        self.status = MotorControlStatus()
        self.status.protocol_version = 4
        self.status.boot_id = 42
        self.status.control_epoch = 7
        self.status.verified_joint_mask = self.status.pos_vel_supported_mask = 127
        self.status.velocity_limit_max = [1.] * 7
        self.runtime = dict(schema_version=1, managed=True, active=True, ready=True,
                            motion_inhibited=False, hold_for_switch=False, drive_mode='MIT',
                            joint_mask=127, motor_speed_limit=.2, boot_id='42', control_epoch=7,
                            source_id='123', lease_id=0)
        self.configure('MIT')
        self.motor_pub = self.node.create_publisher(MotorControlStatus, '/stm32/motor_control_status', qos_profile_sensor_data)
        self.joint_pub = self.node.create_publisher(JointState, '/stm32/joint_states', qos_profile_sensor_data)
        self.mit_pub = self.node.create_publisher(JointCommandMasked, '/stm32/joint_commands_masked', qos_profile_sensor_data)
        self.pos_pub = self.node.create_publisher(JointCommandV2, '/stm32/joint_commands_v2', qos_profile_sensor_data)
        for name, callback in [('trajectory_drive_status', self.query), ('hold_for_switch', self.hold), ('disable', self.disable)]:
            self.node.create_service(Trigger, '/microros_stm32h723_hardware/' + name, callback)
        self.node.create_timer(.01, self.publish)
        self.executor = SingleThreadedExecutor()
        self.executor.add_node(self.node)
        self.thread = threading.Thread(target=self.executor.spin)
        self.thread.start()

    def configure(self, mode):
        self.status.control_epoch += 1
        self.runtime.update(drive_mode=mode, hold_for_switch=False, lease_id=9 if mode == 'POS_VEL' else 0,
                            control_epoch=self.status.control_epoch)
        self.status.lease_id = self.runtime['lease_id']
        self.status.owner_source_id = 123 if mode == 'POS_VEL' else 0
        self.status.mode = 1
        self.status.fault_code = 0
        self.status.disabled_verified = False
        self.status.selected_joint_mask = self.status.enabled_joint_mask = 127
        self.status.control_modes = [2 if mode == 'POS_VEL' else 1] * 7

    def query(self, _, response):
        time.sleep(self.delay)
        response.success = True
        response.message = json.dumps(self.runtime)
        return response

    def hold(self, _, response):
        self.events.append('hold_for_switch')
        self.runtime['hold_for_switch'] = True
        response.success = True
        return response

    def disable(self, _, response):
        self.events.append('disable')
        self.status.mode = 3
        self.status.enabled_joint_mask = self.status.lease_id = 0
        self.status.disabled_verified = True
        response.success = True
        return response

    def publish(self):
        stamp = self.node.get_clock().now().to_msg()
        self.sequence += 1
        self.status.header.stamp = stamp
        self.status.last_command_sequence = self.sequence
        if self.status.mode != 3:
            pos = self.runtime['drive_mode'] == 'POS_VEL'
            command = JointCommandV2() if pos else JointCommandMasked()
            command.mode = 1
            command.sequence = self.sequence
            command.active_joint_mask = 127
            if pos:
                command.boot_id = self.status.boot_id
                command.control_epoch = self.status.control_epoch
                command.source_id = self.status.owner_source_id
                command.lease_id = self.status.lease_id
                command.control_mode = 2
                command.velocity_limit = [.2] * 7
            (self.pos_pub if pos else self.mit_pub).publish(command)
        self.motor_pub.publish(self.status)
        joints = JointState()
        joints.header.stamp = stamp
        joints.name = [f'joint{i}' for i in range(1, 8)]
        joints.position = [0.] * 7
        joints.velocity = [self.velocity] * 7
        self.joint_pub.publish(joints)

    def close(self):
        self.executor.shutdown()
        self.thread.join(timeout=5)
        self.node.destroy_node()


def run(phase, mode, success=True):
    helper = Path(__file__).parents[1] / 'src/trajectory_drive_remote.py'
    result = subprocess.run([sys.executable, str(helper), phase, '--drive', mode,
                             '--mask', '127', '--speed', '.2'], capture_output=True, text=True, timeout=40)
    assert (result.returncode == 0) == success, result.stdout + result.stderr
    return result.stdout


def main():
    rclpy.init()
    peer = Peer()
    try:
        for mode, target in [('MIT', 'POS_VEL'), ('POS_VEL', 'MIT')]:
            peer.configure(mode)
            before = len(peer.events)
            run('preflight', target)
            assert len(peer.events) == before, 'preflight mutated the driver'
            output = run('ready', mode)
            receipt = json.loads(output.split('ROBOT_CONSOLE_TRAJECTORY_RECEIPT=')[1].strip())
            assert receipt['drive_mode'] == mode and receipt['control_epoch'] == peer.status.control_epoch
            assert receipt['boot_id'] == '42' and receipt['joint_mask'] == 127
            run('prepare', target)
            assert peer.events[before:] == ['hold_for_switch', 'disable'], peer.events
            assert peer.status.disabled_verified and peer.status.enabled_joint_mask == 0
            run('prepare', target)
            assert len(peer.events) == before + 2, 'already-disabled path sent another command'
            print(f'PASS {mode}: fresh receipt; controlled HOLD, stationary proof, one explicit DISABLE', flush=True)
        peer.configure('MIT')
        peer.velocity = .1
        before = len(peer.events)
        run('prepare', 'POS_VEL', success=False)
        assert peer.events[before:] == ['hold_for_switch'], 'moving feedback must prevent DISABLE'
        peer.velocity = 0.
        peer.status.fault_code = 11
        before = len(peer.events)
        run('prepare', 'POS_VEL', success=False)
        assert len(peer.events) == before, 'latched fault triggered a mutation'
        peer.configure('MIT')
        peer.delay = .65
        run('preflight', 'POS_VEL', success=False)
        assert len(peer.events) == before, 'expired runtime acknowledgement triggered a mutation'
        print('PASS moving/faulted/late-query states: no DISABLE fallback or retry', flush=True)
    finally:
        peer.close()
        rclpy.shutdown()


if __name__ == '__main__':
    main()

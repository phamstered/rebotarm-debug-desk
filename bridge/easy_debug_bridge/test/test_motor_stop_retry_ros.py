#!/usr/bin/env python3
"""Drop the first STOP burst on an isolated ROS domain; never address physical motors."""
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
from ros_test_websocket import WebSocket, wait_for


def peer(stats_path):
    import rclpy
    from rclpy.node import Node
    from rclpy.qos import qos_profile_sensor_data
    from sensor_msgs.msg import JointState
    from microros_stm32h723_bridge.msg import HardwareStatus, JointCommand, MotorControlStatus
    from microros_stm32h723_bridge.srv import MotorControl
    rclpy.init()
    node = Node('stop_retry_peer')
    prefix = '/stop_retry_test/'
    qos = qos_profile_sensor_data
    status_pub = node.create_publisher(MotorControlStatus, prefix + 'motor_control_status', qos)
    hardware_pub = node.create_publisher(HardwareStatus, prefix + 'status', qos)
    joints_pub = node.create_publisher(JointState, prefix + 'joint_states', qos)
    state = MotorControlStatus()
    state.protocol_version = 4
    state.boot_id = 42
    state.control_epoch = 1
    state.mode = 3
    state.disabled_verified = True
    state.control_modes = [1] * 7
    state.verified_joint_mask = state.pos_vel_supported_mask = 127
    state.position_min, state.position_max = [-3.] * 7, [3.] * 7
    state.velocity_limit_max = [1.] * 7
    stats = {'stop_sequences': [], 'service_calls': 0, 'completed': False}
    due = None

    def stop(msg):
        assert msg.mode == 3
        assert all(v == 0 for key in ('position', 'velocity', 'kp', 'kd', 'effort') for v in getattr(msg, key))
        if stats['completed']:
            return  # Client disconnect cleanup after the assertion window.
        assert stats['service_calls'] == 0, 'STOP was retransmitted after service admission'
        stats['stop_sequences'].append(msg.sequence)
        if len(stats['stop_sequences']) <= 3:
            return  # Simulate loss of the initial three-frame burst; feedback stays fresh.
        assert len(set(stats['stop_sequences'])) == len(stats['stop_sequences'])
        state.last_command_sequence = msg.sequence

    def service(req, reply):
        nonlocal due
        assert stats['service_calls'] == 0, 'Ambiguous/accepted service was repeated'
        assert len(stats['stop_sequences']) >= 6
        assert req.action == 1 and req.control_mode == 2 and req.active_joint_mask == 1
        assert req.boot_id == 42 and req.expected_control_epoch == 1
        assert req.disable_sequence == state.last_command_sequence == stats['stop_sequences'][-1]
        stats['service_calls'] += 1
        state.owner_source_id = req.source_id
        state.operation_id = req.operation_id
        state.operation_state = 1
        state.switching = True
        due = time.monotonic() + .8  # Longer than STOP retry period; no retry in Readback.
        reply.accepted = True
        reply.operation_id = req.operation_id
        reply.control_epoch = state.control_epoch
        return reply

    def update():
        nonlocal due
        if due and time.monotonic() >= due:
            due = None
            state.control_epoch += 1
            state.control_modes[0] = 2
            state.operation_state = 2
            state.switching = False
            stats['completed'] = True
            Path(stats_path).write_text(json.dumps(stats))
        stamp = node.get_clock().now().to_msg()
        state.header.stamp = stamp
        status_pub.publish(state)
        hardware = HardwareStatus()
        hardware.header.stamp = stamp
        hardware.mode = 3
        hardware.active_joint_mask = 127
        hardware.last_command_sequence = state.last_command_sequence
        hardware_pub.publish(hardware)
        joints = JointState()
        joints.header.stamp = stamp
        joints.name = ['joint%d' % i for i in range(1, 8)]
        joints.position, joints.velocity, joints.effort = [0.] * 7, [0.] * 7, [0.] * 7
        joints_pub.publish(joints)

    node.create_subscription(JointCommand, prefix + 'joint_commands', stop, qos)
    node.create_service(MotorControl, prefix + 'motor_control', service)
    node.create_timer(.02, update)
    rclpy.spin(node)


def main(binary):
    processes, client = [], None
    with tempfile.TemporaryDirectory() as folder, socket.socket() as endpoint:
        endpoint.bind(('127.0.0.1', 0))
        port = endpoint.getsockname()[1]
        endpoint.close()
        stats_path = str(Path(folder) / 'stats.json')
        with open('/tmp/motor-stop-retry-test.log', 'w') as log:
            try:
                processes.append(subprocess.Popen([binary, '--ros-args', '-p', f'port:={port}',
                    '-p', 'command_topic:=/stop_retry_test/joint_commands',
                    '-p', 'status_topic:=/stop_retry_test/status',
                    '-p', 'joint_state_topic:=/stop_retry_test/joint_states'], stdout=log, stderr=log))
                processes.append(subprocess.Popen([sys.executable, str(Path(__file__).resolve()), '--peer', stats_path], stdout=log, stderr=log))
                def connect():
                    try:
                        return WebSocket(port)
                    except (OSError, RuntimeError):
                        return None
                client = wait_for(connect)
                client.socket.settimeout(12)
                caps = lambda: client.request('motor_capabilities')['motor_control']
                state = wait_for(lambda: (s if (s := caps())['fresh'] else None))
                started = time.monotonic()
                result = client.request('motor_set_control_mode', boot_id=state['boot_id'],
                    control_epoch=state['control_epoch'], active_joint_mask=1, control_mode='POS_VEL',
                    confirmation='ARMED', support_confirmation='SUPPORTED')
                assert result['op'] == 'motor_set_control_mode_result' and result['terminal'], result
                assert 1.2 <= time.monotonic() - started < 8
                assert result['motor_control']['disabled_verified']
                stats = json.loads(Path(stats_path).read_text())
                assert stats['completed'] and stats['service_calls'] == 1
                assert len(stats['stop_sequences']) >= 6
                assert all(p.poll() is None for p in processes)
            finally:
                if client:
                    client.socket.close()
                for process in reversed(processes):
                    if process.poll() is None:
                        process.terminate()
                        try:
                            process.wait(timeout=5)
                        except subprocess.TimeoutExpired:
                            process.kill()
                            process.wait(timeout=3)


if __name__ == '__main__':
    assert os.environ.get('ROS_DOMAIN_ID') == '229' and os.environ.get('ROS_LOCALHOST_ONLY') == '1'
    if sys.argv[1] == '--peer':
        peer(sys.argv[2])
    else:
        main(sys.argv[1])

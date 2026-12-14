#!/usr/bin/env python3
"""Lease loss in an isolated MCU peer; never publish to production topics."""
import os
import signal
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from ros_test_websocket import WebSocket, wait_for


def peer(allow_stop):
    import rclpy
    from rclpy.node import Node
    from rclpy.qos import QoSProfile, ReliabilityPolicy
    from sensor_msgs.msg import JointState
    from microros_stm32h723_bridge.msg import HardwareStatus, JointCommand, JointCommandV2, MotorControlStatus
    from microros_stm32h723_bridge.srv import MotorControl
    rclpy.init()
    node = Node('lease_hold_test_peer')
    qos = QoSProfile(depth=10, reliability=ReliabilityPolicy.BEST_EFFORT)
    prefix = '/lease_hold_test/'
    pub = node.create_publisher(MotorControlStatus, prefix + 'motor_control_status', qos)
    hardware = node.create_publisher(HardwareStatus, prefix + 'status', qos)
    joints = node.create_publisher(JointState, prefix + 'joint_states', qos)
    state = MotorControlStatus()
    state.protocol_version = 3
    state.boot_id = 42
    state.control_epoch = 1
    state.mode = 3
    state.disabled_verified = True
    state.control_modes = [1] * 7
    state.verified_joint_mask = state.pos_vel_supported_mask = 127
    state.position_min = [-3.] * 7
    state.position_max = [3.] * 7
    state.velocity_limit_max = [1.] * 7
    started = None
    held = False

    def stop(msg):
        nonlocal held
        assert msg.mode == 3
        assert not held or Path(allow_stop).exists(), 'Unexpected DISABLE destroyed firmware HOLD'
        held = False
        state.mode = 3
        state.disabled_verified = True
        state.enabled_joint_mask = state.lease_id = 0
        state.last_command_sequence = msg.sequence

    def command(msg):
        nonlocal started
        # Simulate the MCU rejecting all frames after revoking this lease.
        if held:
            return
        assert msg.lease_id == state.lease_id and msg.source_id == state.owner_source_id
        assert msg.active_joint_mask == 1
        state.mode = 1
        state.disabled_verified = False
        state.enabled_joint_mask = 1
        state.last_command_sequence = msg.sequence
        if started is None:
            started = time.monotonic()

    def service(req, response):
        assert state.disabled_verified and req.action in (1, 2)
        state.owner_source_id = req.source_id
        state.selected_joint_mask = req.active_joint_mask
        state.operation_id = req.operation_id
        state.operation_state = 2
        if req.action == 1:
            state.control_modes[0] = 2
            state.control_epoch += 1
        else:
            state.lease_id = 9
        response.accepted = True
        response.control_epoch = state.control_epoch
        response.operation_id = req.operation_id
        response.lease_id = state.lease_id
        return response

    def update():
        nonlocal held
        if started is not None and not Path(allow_stop).exists():
            age = time.monotonic() - started
            if age > .12:
                held = True
                state.mode = state.lease_id = 0
            if age > .5:
                state.fault_code = 11
        stamp = node.get_clock().now().to_msg()
        state.header.stamp = stamp
        pub.publish(state)
        hw = HardwareStatus()
        hw.header.stamp = stamp
        hw.mode = state.mode
        hw.fault_code = state.fault_code
        hw.last_command_sequence = state.last_command_sequence
        hw.active_joint_mask = 127
        hardware.publish(hw)
        js = JointState()
        js.header.stamp = stamp
        js.name = ['joint' + str(i) for i in range(1, 8)]
        js.position = [0.] * 7
        js.velocity = js.effort = [0.] * 7
        joints.publish(js)

    node.create_subscription(JointCommand, prefix + 'joint_commands', stop, qos)
    node.create_subscription(JointCommandV2, prefix + 'joint_commands_v2', command, qos)
    node.create_service(MotorControl, prefix + 'motor_control', service)
    node.create_timer(.01, update)
    # Let an in-flight publish finish before destroying the context. The
    # parent sends TERM only after verifying the final DISABLE receipt.
    stopping = False
    def stop_peer(*_):
        nonlocal stopping
        stopping = True
    signal.signal(signal.SIGTERM, stop_peer)
    try:
        while not stopping:
            rclpy.spin_once(node, timeout_sec=.1)
    finally:
        node.destroy_node()
        rclpy.shutdown()


def main(binary):
    assert os.environ.get('ROS_DOMAIN_ID') == '227'
    assert os.environ.get('ROS_LOCALHOST_ONLY') == '1'
    with tempfile.TemporaryDirectory(prefix='lease-hold-test-') as tmp:
        allow = str(Path(tmp) / 'explicit-stop')
        with socket.socket() as endpoint:
            endpoint.bind(('127.0.0.1', 0))
            port = endpoint.getsockname()[1]
        processes, sockets = [], []
        try:
            processes.append(subprocess.Popen([binary, '--ros-args', '-p', f'port:={port}',
                '-p', 'command_topic:=/lease_hold_test/joint_commands',
                '-p', 'status_topic:=/lease_hold_test/status', '-p', 'joint_state_topic:=/lease_hold_test/joint_states']))
            def connect():
                try:
                    client = WebSocket(port)
                    sockets.append(client)
                    return client
                except (OSError, RuntimeError):
                    return None
            client = wait_for(connect)
            if not client.request('hello').get('motor_control_supported'):
                return
            processes.append(subprocess.Popen([sys.executable, __file__, '--peer', allow]))
            def caps(c=client):
                return c.request('motor_capabilities')['motor_control']
            initial = wait_for(lambda: (s if (s := caps())['fresh'] else None))
            configured = client.request('motor_set_control_mode', boot_id=initial['boot_id'],
                control_epoch=initial['control_epoch'], active_joint_mask=1, control_mode='POS_VEL',
                confirmation='ARMED', support_confirmation='SUPPORTED')
            assert configured['op'] == 'motor_set_control_mode_result', configured
            state = configured['motor_control']
            grant = client.request('motor_control_lease', boot_id=state['boot_id'], control_epoch=state['control_epoch'],
                active_joint_mask=1, control_mode='POS_VEL', lease_action='acquire', confirmation='ARMED')
            assert grant['op'] == 'motor_control_lease_ack', grant
            frame = dict(boot_id=state['boot_id'], control_epoch=state['control_epoch'], lease_id=9,
                active_joint_mask=1, control_mode='POS_VEL', mode=1, confirmation='ARMED',
                position=[.2, 0., 0., 0., 0., 0., 0.], pos_vel={'velocity_limit': [.2, 0., 0., 0., 0., 0., 0.]})
            assert client.request('motor_command_v2', **frame)['op'] == 'motor_command_v2_ack'
            held = wait_for(lambda: (s if (s := caps())['mode'] == 0 and s['lease_id'] == 0 else None))
            assert held['enabled_joint_mask'] == 1 and not held['disabled_verified']
            rejected = client.request('motor_command_v2', **frame)
            assert rejected['op'] == 'error'
            assert rejected['motor_control']['mode'] == 0 and rejected['motor_control']['lease_id'] == 0, rejected
            observer = wait_for(connect)
            client.socket.close()  # Owner disconnect after HOLD must not drop torque.
            time.sleep(.7)
            held = caps(observer)
            assert held['fresh'] and held['mode'] == 0 and held['fault_code'] == 11 and held['enabled_joint_mask'] == 1, held
            assert processes[-1].poll() is None, 'MCU peer caught an automatic DISABLE'
            Path(allow).touch()
            ack = observer.request('joint_command', mode=3)
            assert ack['op'] == 'joint_command_ack'
            wait_for(lambda: caps(observer)['disabled_verified'])
        finally:
            for client in sockets:
                client.socket.close()
            for process in reversed(processes):
                if process.poll() is None:
                    process.terminate()
                    try:
                        process.wait(timeout=8)
                    except subprocess.TimeoutExpired:
                        process.kill()
                        process.wait(timeout=3)
            if len(processes) == 2:
                assert processes[-1].returncode == 0, 'MCU peer did not shut down cleanly'


if __name__ == '__main__':
    if sys.argv[1] == '--peer':
        peer(sys.argv[2])
    else:
        main(sys.argv[1])

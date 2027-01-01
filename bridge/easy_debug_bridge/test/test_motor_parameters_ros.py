#!/usr/bin/env python3
"""Real WebSocket and Humble service with an isolated, read-only MCU peer."""
from concurrent.futures import ThreadPoolExecutor
import os
import socket
import subprocess
import sys
import threading
import time

import rclpy
from rclpy.callback_groups import MutuallyExclusiveCallbackGroup
from rclpy.executors import MultiThreadedExecutor
from rclpy.qos import qos_profile_sensor_data

from ros_test_websocket import WebSocket, wait_for

RIDS = [4, 5, 6, 7, 8, 9, 11, 12, 13, 14, 20, 21, 22, 23, 24, 25, 26, 27, 28, 31, 32, 33, 34, 36]
PREFIX = '/motor_parameter_test/'
BOOT = 2**64 - 23


def test_peer(node, client, other, service):
    from microros_stm32h723_bridge.msg import JointCommand, JointCommandV2, MotorControlStatus
    publisher = node.create_publisher(MotorControlStatus, PREFIX + 'motor_control_status', qos_profile_sensor_data)
    status = MotorControlStatus(protocol_version=4, boot_id=BOOT, mode=3, control_epoch=17)
    commands = []
    for name, message in [('joint_commands', JointCommand), ('joint_commands_v2', JointCommandV2)]:
        node.create_subscription(message, PREFIX + name, commands.append, qos_profile_sensor_data)

    def publish():
        status.header.stamp = node.get_clock().now().to_msg()
        publisher.publish(status)

    node.create_timer(.04, publish)
    caps = lambda: client.request('motor_capabilities')['motor_control']
    wait_for(lambda: caps()['fresh'])
    missing = client.request('motor_parameters')
    assert missing['op'] == 'error' and 'read_motor_parameters' in missing['message'], missing
    pages = []
    scenario = 'good'
    started = threading.Event()

    def read(request, reply):
        assert request.boot_id == BOOT and request.control_epoch == 17
        assert request.snapshot_id and request.command_sequence == 0
        for key in ('page', 'boot_id', 'snapshot_id', 'control_epoch', 'command_sequence'):
            setattr(reply, key, getattr(request, key))
        pages.append((request.snapshot_id, request.page))
        if scenario == 'timeout':
            time.sleep(1.2)  # Keep publishing healthy status on an independent group.
        if scenario == 'abort':
            reply.state = reply.ABORTED
        elif not request.page or scenario == 'pending':
            reply.state = reply.PENDING
            started.set()
        else:
            reply.state = reply.READY
            reply.duration_ms = 705
            reply.register_ids = RIDS
            reply.results = [reply.OK, reply.TIMEOUT, reply.NONFINITE, reply.OK,
                             reply.TX_ERROR] + [reply.OK] * 19
            reply.raw_values = [0, 0, 0x7fc00000, 0xffffffff, 0] + [request.page] * 19
            if scenario == 'stale' and request.page == 4:
                reply.snapshot_id ^= 1
        return reply

    node.create_service(service, PREFIX + 'read_motor_parameters', read,
                        callback_group=MutuallyExclusiveCallbackGroup())
    wait_for(lambda: caps()['parameters_available'])
    for extra in ({'rid': 10}, {'value': 1}, {'page': 1}, {'confirmation': 'ARMED'}):
        assert client.request('motor_parameters', **extra)['op'] == 'error'
    status.enabled_joint_mask = 1
    wait_for(lambda: caps()['enabled_joint_mask'] == 1)
    assert client.request('motor_parameters')['op'] == 'error'
    assert not pages
    status.enabled_joint_mask = 0
    wait_for(lambda: not caps()['enabled_joint_mask'])
    reply = client.request('motor_parameters')
    assert reply['op'] == 'motor_parameters', reply
    snapshot = reply['motor_parameters']
    assert snapshot['boot_id'] == str(BOOT) and snapshot['control_epoch'] == 17
    assert snapshot['duration_ms'] == 705 and snapshot['register_ids'] == RIDS
    assert pages == [(int(snapshot['snapshot_id']), page) for page in range(8)]
    assert len(snapshot['motors']) == 7
    for axis, row in enumerate(snapshot['motors'], 1):
        assert row['joint'] == axis
        assert row['raw_values'] == [0, 0, 0x7fc00000, 0xffffffff, 0] + [axis] * 19
        assert row['results'] == [1, 2, 4, 1, 3] + [1] * 19
    for scenario in ('stale', 'abort'):
        reply = client.request('motor_parameters')
        assert reply['op'] == 'error' and 'motor_parameters' not in reply, reply
    scenario = 'timeout'
    reply = client.request('motor_parameters')
    assert reply['op'] == 'error' and '服务响应超时' in reply['message'], reply
    # The late service response cannot complete the next WebSocket request.
    scenario = 'good'
    assert client.request('motor_parameters')['op'] == 'motor_parameters'
    with ThreadPoolExecutor(max_workers=1) as pool:
        scenario = 'pending'
        started.clear()
        future = pool.submit(client.request, 'motor_parameters')
        assert started.wait(3)
        assert other.request('motor_parameters')['op'] == 'error'
        status.last_command_sequence = 1
        assert future.result(timeout=3)['op'] == 'error'
    assert not commands, 'a read must not publish DISABLE or any control frame'


def main(binary):
    assert os.environ['ROS_DOMAIN_ID'] == '225' and os.environ['ROS_LOCALHOST_ONLY'] == '1'
    with socket.socket() as endpoint:
        endpoint.bind(('127.0.0.1', 0))
        port = endpoint.getsockname()[1]
    process = subprocess.Popen([binary, '--ros-args', '-p', f'port:={port}',
                                '-p', 'command_topic:=' + PREFIX + 'joint_commands',
                                '-p', 'status_topic:=' + PREFIX + 'status',
                                '-p', 'joint_state_topic:=' + PREFIX + 'joint_states'])
    clients = []
    try:
        def connect():
            try:
                client = WebSocket(port)
                client.socket.settimeout(5)
                clients.append(client)
                return client
            except (OSError, RuntimeError):
                return None

        client = wait_for(connect)
        other = wait_for(connect)
        hello = client.request('hello')
        try:
            from microros_stm32h723_bridge.srv import ReadMotorParameters
        except ImportError:
            assert not hello['motor_parameters_supported']
            assert client.request('motor_parameters')['op'] == 'error'
            return
        assert hello['motor_parameters_supported']
        rclpy.init(args=[])
        node = rclpy.create_node('test_motor_parameter_peer')
        executor = MultiThreadedExecutor(num_threads=2)
        executor.add_node(node)
        thread = threading.Thread(target=executor.spin, daemon=True)
        thread.start()
        try:
            test_peer(node, client, other, ReadMotorParameters)
        finally:
            executor.shutdown()
            thread.join(timeout=2)
            node.destroy_node()
            rclpy.shutdown()
    finally:
        for client in clients:
            client.socket.close()
        process.terminate()
        process.wait(timeout=6)


if __name__ == '__main__':
    main(sys.argv[1])

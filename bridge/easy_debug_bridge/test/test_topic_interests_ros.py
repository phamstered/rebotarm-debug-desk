#!/usr/bin/env python3
"""Read-only Bridge subscriptions in an isolated graph with synthetic messages."""
import os
import socket
import subprocess
import sys

import rclpy
from rclpy.qos import DurabilityPolicy, QoSProfile
from std_msgs.msg import String

from test_controllers_info_ros import Client, wait_for


def verify(port, node):
    def connect():
        try:
            return Client(port)
        except ConnectionRefusedError:
            return None

    a, b = wait_for(connect), Client(port)
    try:
        topic = '/interest_fixture/text'
        publisher = node.create_publisher(String, topic, 1)
        fields = dict(topic=topic, type='std_msgs/msg/String')
        assert a.request('subscribe', **fields)['op'] == 'subscribed'
        assert a.request('unsubscribe', topic=topic)['op'] == 'error'  # legacy, no hello
        for client in (a, b):
            assert client.request('hello')['topic_unsubscribe_supported'] is True
        wait_for(lambda: publisher.get_subscription_count() == 1, timeout=5)
        publisher.publish(String(data='only a'))
        assert a.receive()['data'] == 'only a'
        # Probe without request() skipping any unintended message before its ACK.
        probe = b.send('topics')
        assert b.receive().get('request_id') == probe
        for _ in range(2):
            assert b.request('subscribe', **fields)['op'] == 'subscribed'
        assert a.request('unsubscribe', topic=topic)['op'] == 'unsubscribed'
        assert publisher.get_subscription_count() == 1
        publisher.publish(String(data='only b'))
        assert b.receive()['data'] == 'only b'
        probe = a.send('topics')
        assert a.receive().get('request_id') == probe
        assert b.request('unsubscribe', topic=topic)['op'] == 'unsubscribed'
        wait_for(lambda: publisher.get_subscription_count() == 0, timeout=5)

        # A late WS consumer must receive the retained model even though its
        # shared upstream DDS reader delivered that one-shot message earlier.
        topic = '/interest_fixture/robot_description'
        model = node.create_publisher(String, topic, QoSProfile(
            depth=1, durability=DurabilityPolicy.TRANSIENT_LOCAL))
        model.publish(String(data='<robot name="test"/>'))
        for client in (a, b):
            rid = client.send('subscribe', topic=topic, type='std_msgs/msg/String')
            messages = [client.receive(), client.receive()]
            assert any(m.get('request_id') == rid and m['op'] == 'subscribed' for m in messages)
            assert any(m.get('topic') == topic and m.get('data') == '<robot name="test"/>' for m in messages)
        assert model.get_subscription_count() == 1
        assert a.request('unsubscribe', topic=topic)['op'] == 'unsubscribed'
        b.socket.close()
        wait_for(lambda: model.get_subscription_count() == 0, timeout=5)
    finally:
        a.socket.close()
        b.socket.close()


def main():
    assert os.environ.get('ROS_DOMAIN_ID') == '198' and os.environ.get('ROS_LOCALHOST_ONLY') == '1'
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        port = sock.getsockname()[1]
    rclpy.init(args=[])
    node = rclpy.create_node('topic_interests_fixture')
    process = subprocess.Popen([sys.argv[1], '--ros-args', '-p', f'port:={port}'])
    try:
        verify(port, node)
    finally:
        process.terminate()
        process.wait(timeout=8)
        node.destroy_node()
        rclpy.shutdown()


if __name__ == '__main__':
    main()

#!/usr/bin/env python3
"""Real Gateway binary on domain 189 with delayed, synthetic observations."""
import collections
import os
import signal
import socket
import subprocess
import sys
import tempfile
import time

import rclpy
from geometry_msgs.msg import TransformStamped
from rclpy.qos import qos_profile_sensor_data
from rclpy.time import Time
from rebotarm_interfaces.msg import ObjectArray, ObjectBox
from sensor_msgs.msg import CameraInfo, Image, JointState
from tf2_ros import StaticTransformBroadcaster
from test_clock_sync_ros import BinaryWebSocket
from test_controllers_info_ros import Client, wait_for


def ns(header):
    return header['stamp']['sec'] * 10**9 + header['stamp']['nanosec']


def main(binary, home):
    assert os.environ['ROS_DOMAIN_ID'] == '189' and os.environ['ROS_LOCALHOST_ONLY'] == '1'
    rclpy.init(args=[])
    node = rclpy.create_node('gateway_object_fixture')
    prefix = '/cameras/left_arm/wrist/'
    rgb = node.create_publisher(Image, prefix + 'color/image_raw', qos_profile_sensor_data)
    depth = node.create_publisher(Image, prefix + 'aligned_depth_to_color/image_raw', qos_profile_sensor_data)
    info = node.create_publisher(CameraInfo, prefix + 'color/camera_info', qos_profile_sensor_data)
    feedback = node.create_publisher(JointState, '/stm32/joint_states', qos_profile_sensor_data)
    objects = node.create_publisher(ObjectArray, '/rebotarm/perception/objects', 1)
    camera = 'fixture_optical'
    tf = StaticTransformBroadcaster(node)
    pose = TransformStamped(child_frame_id=camera)
    pose.header.frame_id = 'base_link'
    pose.header.stamp = node.get_clock().now().to_msg()
    pose.transform.translation.x = .25
    pose.transform.rotation.w = 1.
    tf.sendTransform(pose)
    with socket.socket() as reserve:
        reserve.bind(('127.0.0.1', 0))
        port = reserve.getsockname()[1]
    # No local detector configuration exists. A second PCL pass would either
    # reject this subscription or detect zero objects in the tiny flat image.
    bridge = subprocess.Popen([binary, '--ros-args', '-p', f'port:={port}',
                               '-p', 'runtime_gateway:=true',
                               '-p', f'object_detection_config:={home}/absent.json'],
                              env=dict(os.environ, HOME=home))
    ws = None
    try:
        def connect():
            assert bridge.poll() is None
            try:
                return BinaryWebSocket(port)
            except OSError:
                return None

        ws = wait_for(connect)
        Client.send(ws, 'hello')
        hello = ws.receive()
        assert hello['runtime_gateway'] and hello['object_detection_supported'], hello
        assert not hello['visual_pick_supported'] and not hello['rgb_target_tracking_supported']
        for op in ('visual_pick_preview', 'visual_pick_start', 'visual_target_release'):
            response = ws.request(op, object_id=42, subscription_id='fixture')
            assert response['op'] == 'error' and 'Runtime' in str(response), response
        args = dict(subscription_id='fixture', detect_objects=True)
        assert ws.request('subscribe_rgbd', **args)['op'] == 'subscribed_rgbd'
        for topic in ('rgb_topic', 'depth_topic', 'camera_info_topic'):
            assert ws.request('subscribe_rgbd', **args, **{topic: '/other_camera'})['op'] == 'error'

        generation = 2**63 + 7
        images = collections.deque(maxlen=5)
        published = {}

        def sample(mode):
            stamp = node.get_clock().now()
            joint = JointState()
            joint.header.stamp = stamp.to_msg()
            feedback.publish(joint)
            color = Image(width=8, height=8, encoding='rgb8', step=24, data=[80]*192)
            color.header.frame_id, color.header.stamp = camera, stamp.to_msg()
            z = Image(width=8, height=8, encoding='16UC1', step=16, data=[244, 1]*64)
            z.header.frame_id, z.header.stamp = camera, Time(nanoseconds=stamp.nanoseconds-1000).to_msg()
            intrinsics = CameraInfo(header=color.header, width=8, height=8,
                                    k=[8., 0., 4., 0., 8., 4., 0., 0., 1.])
            info.publish(intrinsics)
            rgb.publish(color)
            depth.publish(z)
            images.append(stamp.nanoseconds)
            if len(images) == images.maxlen and mode != 'missing':
                # Four newer images have arrived before the corresponding boxes.
                capture = images[0]
                msg = ObjectArray(status='ok', source_frame=camera, generation=generation,
                                  sequence=2**63 + len(published))
                msg.header.frame_id = 'base_link'
                msg.header.stamp = msg.rgb_stamp = Time(nanoseconds=capture).to_msg()
                msg.depth_stamp = Time(nanoseconds=capture-1000).to_msg()
                msg.source_to_target.translation.x = .25
                msg.source_to_target.rotation.w = -1.  # q and -q are the same pose.
                box = ObjectBox(id=42, point_count=25)
                box.center.x = .25
                box.size.x = box.size.y = box.size.z = .04
                msg.boxes = [box]
                if mode == 'wrong_tf':
                    msg.source_to_target.translation.x = .26
                elif mode == 'wrong_source':
                    msg.source_frame = 'other_optical'
                elif mode == 'wrong_depth':
                    msg.depth_stamp = Time(nanoseconds=capture-1001).to_msg()
                elif mode == 'invalid_box':
                    box.center.x = float('nan')
                elif mode == 'empty':
                    msg.status, msg.boxes = 'empty', []
                objects.publish(msg)
                published[str(msg.sequence)] = capture
            ws.request('clock_sync_info')
            time.sleep(.03)

        def collect(mode, minimum=2):
            # Drain any in-flight capture from the preceding condition.
            for _ in range(12):
                sample(mode)
            ws.rgbd.clear()
            end = time.monotonic() + 4
            while time.monotonic() < end:
                sample(mode)
                if len(ws.rgbd) >= minimum:
                    break
            assert len(ws.rgbd) >= minimum, (mode, ws.tf_errors[-1:])
            return list(ws.rgbd)

        def matched():
            for frame in collect('ok', 5):
                data = frame['objects']
                assert frame['subscription_id'] == 'fixture' and frame['frame_age_ms'] < 500
                assert data['status'] == 'ok' and len(data['items']) == 1, data
                assert data['items'][0]['id'] == 42 and data['items'][0]['object_id'] == '42'
                assert data['runtime']['generation'] == str(generation)
                capture = published[data['runtime']['sequence']]
                assert ns(frame['rgb']['header']) == ns(frame['camera_info']['header']) == capture
                assert ns(frame['depth']['header']) == capture-1000

        # Allow clock convergence, DDS discovery and initial TF collection.
        for _ in range(36):
            sample('ok')
        matched()
        for mode in ('wrong_tf', 'wrong_source', 'wrong_depth', 'invalid_box', 'missing'):
            for frame in collect(mode):
                data = frame['objects']
                assert data['items'] == [] and data['status'] == 'error' and 'runtime' not in data, data
        assert all(frame['objects']['status'] == 'empty' for frame in collect('empty'))
        generation += 1
        matched()
        assert ws.request('unsubscribe_rgbd')['op'] == 'unsubscribed_rgbd'
        assert not ws.targets
        print('PASS: exact delayed Runtime frames, missing/mismatched observations and legacy guards')
    finally:
        if ws:
            ws.socket.close()
        if bridge.poll() is None:
            bridge.send_signal(signal.SIGINT)
            bridge.wait(timeout=10)
        node.destroy_node()
        rclpy.shutdown()


if __name__ == '__main__':
    with tempfile.TemporaryDirectory() as directory:
        main(sys.argv[1], directory)

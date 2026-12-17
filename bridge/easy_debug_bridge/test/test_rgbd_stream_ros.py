#!/usr/bin/env python3
"""Real Bridge RGBD workers with delayed TF and independent clients; domain 216 only."""
import array
import collections
import json
import os
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time

import rclpy
from geometry_msgs.msg import TransformStamped
from rclpy.executors import MultiThreadedExecutor
from rclpy.time import Time
from rclpy.utilities import get_rmw_implementation_identifier
from sensor_msgs.msg import Image, CameraInfo
from test_clock_sync_ros import ClockRobot, BinaryWebSocket
from test_gripper_motion_ros import wait_for


class StreamRobot(ClockRobot):
    def __init__(self):
        self.tf_delay = .08
        self.tf_enabled = True
        self.depth_enabled = True
        self.images_enabled = True
        self.image_lag_ns = 0
        self.last_image_ns = 0
        self.replay_older_pair = False
        self.delayed = collections.deque()
        self.image_period = .05
        self.next_image = time.monotonic()
        self.width, self.height = 2, 2
        self.data_size = None
        self.rgb_data = self.depth_data = None
        super().__init__()
        self.tf_origin_ns = self.get_clock().now().nanoseconds
        self.raw_enabled = True
        self.camera_enabled = True
        self.tf_future = False
        self.destroy_timer(self.camera_timer)
        self.camera_timer = self.create_timer(.005, self.publish_camera)

    def publish_camera(self):
        mono = time.monotonic()
        if not self.tf_enabled:
            self.delayed.clear()
        while self.delayed and self.delayed[0][0] <= mono:
            _, tf = self.delayed.popleft()
            if self.tf_enabled:
                self.dynamic_tf.sendTransform(tf)
        if mono < self.next_image:
            return
        self.next_image += (1 + int((mono - self.next_image) / self.image_period)) * self.image_period
        stamp = self.get_clock().now().to_msg()
        tf = TransformStamped()
        tf.header.stamp = stamp
        tf.header.frame_id, tf.child_frame_id = 'base_link', 'clock_mount'
        stamp_ns = stamp.sec*10**9+stamp.nanosec
        tf.transform.translation.x = .4 + .1*(stamp_ns-self.tf_origin_ns)/1e9
        tf.transform.rotation.w = 1.
        if self.tf_enabled:
            self.delayed.append((mono+self.tf_delay, tf))
        if not self.images_enabled:
            return
        # Delay only camera timestamps. Keep TF advancing, and wait for the
        # delayed stream to catch up before emitting another capture.
        stamp_ns -= self.image_lag_ns
        if stamp_ns <= self.last_image_ns:
            return
        self.last_image_ns = stamp_ns
        stamp = Time(nanoseconds=stamp_ns).to_msg()
        w, h = self.width, self.height
        if self.data_size != (w, h):
            self.rgb_data = array.array('B', [255, 0, 0])*(w*h)
            self.depth_data = array.array('B', [232, 3])*(w*h)
            self.data_size = w, h
        rgb = Image()
        rgb.header.frame_id, rgb.header.stamp = 'clock_optical', stamp
        rgb.width, rgb.height, rgb.step, rgb.encoding = w, h, w*3, 'rgb8'
        rgb.data = self.rgb_data
        depth = Image()
        depth.header.frame_id, depth.header.stamp = 'clock_optical', stamp
        depth.width, depth.height, depth.step, depth.encoding = w, h, w*2, '16UC1'
        depth.data = self.depth_data
        info = CameraInfo()
        info.header.frame_id, info.header.stamp = 'clock_optical', stamp
        info.width, info.height, info.k = w, h, [1.,0.,.5,0.,1.,.5,0.,0.,1.]
        replay = self.replay_older_pair
        if replay:
            depth.header.stamp = Time(nanoseconds=stamp_ns + 2_000_000).to_msg()
        self.info.publish(info)
        self.rgb.publish(rgb)
        if self.depth_enabled:
            self.depth.publish(depth)
            if replay:
                # A delayed, exactly synchronized pair follows the newer pair.
                late = Time(nanoseconds=stamp_ns - 110_000_000).to_msg()
                rgb.header.stamp = late
                depth.header.stamp = late
                self.rgb.publish(rgb)
                self.depth.publish(depth)


def main(binary):
    assert os.environ.get('ROS_DOMAIN_ID') == '216', 'Isolated ROS_DOMAIN_ID=216 required'
    rclpy.init()
    robot = StreamRobot()
    executor = MultiThreadedExecutor(num_threads=4)
    executor.add_node(robot)
    thread = threading.Thread(target=executor.spin, daemon=True)
    thread.start()
    with socket.socket() as reserve:
        reserve.bind(('127.0.0.1', 0))
        port = reserve.getsockname()[1]
    with tempfile.TemporaryFile(mode='w+') as log:
        process = subprocess.Popen([binary, '--ros-args', '-p', 'port:=%d'%port,
                                    '-p', 'status_topic:=/stm32/status'], stdout=log, stderr=log,
                                   env=dict(os.environ, REBOTARM_LAN_BIND='127.0.0.1',
                                            REBOTARM_LAN_PEER='127.0.0.1'))
        clients = []
        try:
            def connect():
                try:
                    client = BinaryWebSocket(port)
                    clients.append(client)
                    return client
                except OSError:
                    return None
            ws = wait_for(connect)
            wait_for(lambda: ws.request('clock_sync_info')['state'] == 'synchronized')
            def subscribe(client, token, width=2, height=2, target_frame='base_link', max_fps=12., **options):
                rate = {} if max_fps is None else {'max_fps': max_fps}
                reply = client.request('subscribe_rgbd', subscription_id=token,
                    rgb_topic='/clock_test/rgb', depth_topic='/clock_test/depth',
                    camera_info_topic='/clock_test/info', target_frame=target_frame,
                    max_width=width, max_height=height, **rate, **options)
                assert reply['op'] == 'subscribed_rgbd' and reply['subscription_id'] == token, reply
                return reply
            def drain(client, duration):
                end = time.monotonic()+duration
                while time.monotonic()<end:
                    status = client.request('clock_sync_info')
                    assert status['state'] == 'synchronized', status
                    time.sleep(.025)
            def frames(client, duration=2.):
                client.rgbd.clear();client.tf_errors.clear()
                drain(client, duration)
                return list(client.rgbd), list(client.tf_errors)
            def check_unique(items):
                stamps = [(m['rgb']['header']['stamp']['sec'], m['rgb']['header']['stamp']['nanosec']) for m in items]
                assert len(stamps) == len(set(stamps)), 'A consumed RGBD pair must never be repeated'
                for message in items:
                    stamp = message['rgb']['header']['stamp']
                    stamp_ns = stamp['sec']*10**9+stamp['nanosec']
                    expected_x = .5 + .1*(stamp_ns-robot.tf_origin_ns)/1e9
                    assert message['tf_ok'] and abs(message['pose']['translation']['x']-expected_x)<1e-5, message

            subscribe(ws, 'first')
            # Independent executors on one Context still share a Fast DDS
            # participant. Image ingress must use a separate Context/participant.
            def rgbd_endpoints(topic):
                return [endpoint for endpoint in robot.get_subscriptions_info_by_topic(topic)
                        if endpoint.node_name == 'easy_debug_rgbd_receiver']
            topics = ('/clock_test/rgb', '/clock_test/depth', '/clock_test/info')
            def wait_readers(expected):
                observed = {}
                def matches():
                    observed.update({topic: len(rgbd_endpoints(topic)) for topic in topics})
                    return observed if all(count == expected for count in observed.values()) else None
                try:
                    return wait_for(matches, timeout=6)
                except AssertionError as error:
                    raise AssertionError({'expected_readers_per_topic': expected, 'observed': observed}) from error
            endpoints = []
            for topic in topics:
                matched = wait_for(lambda topic=topic: rgbd_endpoints(topic))
                assert len(matched) == 1, (topic, matched)
                endpoints.extend(matched)
            if get_rmw_implementation_identifier().startswith('rmw_fastrtps'):
                def control_endpoint():
                    return [endpoint for endpoint in robot.get_publishers_info_by_topic('/stm32/joint_commands')
                            if endpoint.node_name == 'easy_debug_bridge']
                control = wait_for(control_endpoint)
                assert len(control) == 1, control
                control_prefix = bytes(control[0].endpoint_gid[:12])
                image_prefixes = [bytes(endpoint.endpoint_gid[:12]) for endpoint in endpoints]
                assert len(control_prefix) == 12 and any(control_prefix), control_prefix
                assert all(len(prefix) == 12 and any(prefix) for prefix in image_prefixes), image_prefixes
                assert len(set(image_prefixes)) == 1, image_prefixes
                assert all(prefix != control_prefix for prefix in image_prefixes), (
                    'RGBD ingress shares the control DDS participant', control_prefix, image_prefixes)
            wait_for(lambda: (ws.request('clock_sync_info'), bool(ws.rgbd))[1])
            for delay in (.08, .12):
                robot.tf_delay = delay
                good, errors = frames(ws, 2.)
                assert len(good) >= 8, (delay, len(good), errors)
                assert not errors, errors
                check_unique(good)
            # A second reader must receive its own frames and token.
            second = wait_for(connect)
            subscribe(second, 'parallel', target_frame='clock_mount', max_fps=8.)
            wait_readers(1)  # Both clients share one reader for each source topic.
            good, errors = frames(second, 1.5)
            assert len(good) >= 6 and not errors, (len(good), errors)
            assert all(m['subscription_id']=='parallel' and m['target_frame']=='clock_mount'
                       and abs(m['pose']['translation']['x']-.1)<1e-6 for m in good)
            # At 5 fps, several 20 Hz RGB/depth candidates accumulate between
            # sends. Most selected pairs should be the fresh ones with 2ms skew.
            robot.replay_older_pair = True
            subscribe(second, 'late-replay', target_frame='clock_mount', max_fps=5.)
            drain(second, .5)
            good, errors = frames(second, 2.)
            assert len(good) >= 5 and not errors, (len(good), errors)
            for stream in ('rgb', 'depth'):
                stamps = [(m[stream]['header']['stamp']['sec'], m[stream]['header']['stamp']['nanosec'])
                          for m in good]
                assert stamps == sorted(set(stamps)), (stream, stamps)
            fresh = sum(abs(m['stamp_diff_ns']) == 2_000_000 for m in good)
            assert fresh > len(good) // 2, [m['stamp_diff_ns'] for m in good]
            robot.replay_older_pair = False
            # A 30 Hz source can use the ordinary default; explicit 12 Hz remains honored.
            robot.image_period = 1. / 30
            for fps, supported in ((None, (22, 32)), (12., (8, 14))):
                subscribe(second, 'preview-rate', target_frame='clock_mount', max_fps=fps)
                drain(second, .5)
                good, errors = frames(second, 2.)
                assert len(good) >= 12 and not errors, (fps, len(good), errors)
                stamps = [m['rgb']['header']['stamp'] for m in good]
                ns = [s['sec'] * 10**9 + s['nanosec'] for s in stamps]
                rate = (len(ns) - 1) * 10**9 / (ns[-1] - ns[0])
                assert supported[0] < rate < supported[1], (fps, rate)
            robot.image_period = .05
            subscribe(second, 'parallel', target_frame='clock_mount', max_fps=8.)
            # Removing one client must retain the source and the other worker.
            ws.request('unsubscribe_rgbd')
            wait_readers(1)
            good, errors = frames(second, 1.)
            assert len(good) >= 3 and not errors, (len(good), errors)
            assert all(m['subscription_id']=='parallel' and m['target_frame']=='clock_mount'
                       and abs(m['pose']['translation']['x']-.1)<1e-6 for m in good)
            subscribe(ws, 'first-resumed')
            wait_readers(1)
            good, errors = frames(ws, 1.)
            assert good and not errors and all(m['subscription_id']=='first-resumed' for m in good)

            for component in ('tf_enabled', 'depth_enabled'):
                ws.tf_errors.clear()
                setattr(robot, component, False)
                started = time.monotonic()
                wait_for(lambda: (ws.request('clock_sync_info'), bool(ws.tf_errors))[1], timeout=3)
                assert time.monotonic()-started >= .35, 'Transient gaps must respect the stale grace period'
                good, errors = frames(ws, .65)
                assert not good, 'An incomplete stream must not display old cloud data'
                # One status transition, rather than one repeated failure per callback.
                assert len(errors) <= 1, errors
                setattr(robot, component, True)
                wait_for(lambda: (ws.request('clock_sync_info'), bool(ws.rgbd))[1], timeout=3)
                good, errors = frames(ws, 1.)
                assert len(good) >= 3 and not errors, (component, len(good), errors)

            # Colour-only frames are explicitly requested and never have
            # pose, depth, boxes or a fake successful TF. The other subscriber
            # sees the original contract on the very same DDS readers.
            assert ws.request('subscribe_rgbd', rgb_fallback=True)['op'] == 'error'
            assert ws.request('subscribe_rgbd', subscription_id='bad', rgb_fallback=42)['op'] == 'error'
            subscribe(ws, 'colour', max_fps=30., rgb_fallback=True)
            wait_readers(1)
            for component in ('tf_enabled', 'depth_enabled'):
                setattr(robot, component, False)
                drain(ws, .65)
                colour, _ = frames(ws, .8)
                assert len(colour) >= 5, (component, len(colour))
                for frame in colour:
                    assert frame['subscription_id'] == 'colour' and frame['rgb_only'] is True
                    assert frame['tf_ok'] is False and frame['tf_error']
                    assert frame['rgb']['header']['frame_id'] == frame['source_frame'] == 'clock_optical'
                    assert frame['data_length'] == frame['rgb']['data_length'] == 12
                    assert frame['rgb']['data_offset'] == 0 and 0 <= frame['frame_age_ms'] < 500
                    assert not {'depth', 'pose', 'objects', 'camera_info'}.intersection(frame)
                stamps = [tuple(f['rgb']['header']['stamp'][k] for k in ('sec','nanosec')) for f in colour]
                assert stamps == sorted(set(stamps))
                if component == 'depth_enabled':
                    drain(second, .25)
                    assert not frames(second, .3)[0], 'Did not opt into RGB fallback'
                    robot.images_enabled = False
                    drain(ws, .55)
                    assert not frames(ws, .35)[0], 'Frozen RGB must not be replayed'
                    robot.images_enabled = True
                setattr(robot, component, True)
                drain(ws, .6)
                recovered, _ = frames(ws, .8)
                assert len(recovered) >= 4 and all(f['tf_ok'] and 'depth' in f for f in recovered), (
                    component, [(f.get('rgb_only', False), f.get('frame_age_ms')) for f in recovered])
                check_unique(recovered)

            # Unsubscribe + resubscribe excludes every prior token after the ACK.
            ws.request('unsubscribe_rgbd')
            wait_readers(1)
            second.request('unsubscribe_rgbd')
            wait_readers(0)  # No clients remain: release all three DDS readers.
            ws.rgbd.clear();ws.tf_errors.clear()
            drain(ws, .25)
            assert not ws.rgbd and not ws.tf_errors
            subscribe(ws, 'replacement')
            wait_readers(1)  # A fresh subscription recreates exactly three readers.
            good, errors = frames(ws, 1.)
            assert good and not errors
            assert all(m['subscription_id']=='replacement' for m in good)
            # Also replace directly while an old pending TF pair may exist.
            subscribe(ws, 'newest')
            wait_readers(1)
            good, errors = frames(ws, 1.)
            assert good and all(m['subscription_id']=='newest' for m in good)

            # Stop reading a large-frame client. Its bounded write must not lock
            # another client's worker or the receive/clock callback group.
            slow = wait_for(connect)
            slow.socket.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 1024)
            subscribe(slow, 'slow', 640, 480)
            wait_readers(1)  # Different preview sizes still share the same source.
            robot.width, robot.height = 640, 480
            good, errors = frames(ws, 4.)
            assert len(good) >= 12 and not errors, (len(good), errors)
            check_unique(good)
            wait_readers(1)
            # Split delivery retains the same control session and subscription even
            # if a reader stops consuming mid-frame and the watchdog closes it.
            owner = wait_for(connect)
            payload = json.dumps({'op': 'hello', 'split_preview': True}).encode()
            mask = os.urandom(4)
            owner.socket.sendall(bytes([129, 128 | len(payload)]) + mask +
                                 bytes(value ^ mask[i % 4] for i, value in enumerate(payload)))
            hello = owner.receive()
            while hello['op'] != 'hello':
                hello = owner.receive()
            path = '/preview/' + hello['preview_key']

            def attach_preview():
                client = BinaryWebSocket(port, path)
                clients.append(client)
                assert client.receive()['op'] == 'preview_attached'
                return client

            def rejected(path):
                client = BinaryWebSocket(port, path)
                clients.append(client)
                try:
                    client.receive()
                except (RuntimeError, ConnectionResetError):
                    return
                raise AssertionError('invalid or already active preview credential accepted')

            rejected('/preview/' + '0' * 36)
            media = attach_preview()
            rejected(path)

            # Keep the split preview attached across a burst with only 35 ms
            # of source lifetime left. Static TF and tiny frames isolate the
            # admission check from transform delays and socket backpressure.
            robot.width, robot.height = 2, 2
            subscribe(owner, 'deadline', target_frame='clock_mount', max_fps=30.)

            def fresh_preview(since_ns):
                message = media.receive()
                assert message['op'] == 'rgbd_frame' and message['subscription_id'] == 'deadline', message
                if not message['tf_ok']:
                    return False  # The pause while camera timestamps catch up may report a gap.
                assert message['frame_age_ms'] <= 450., message
                stamp = message['rgb']['header']['stamp']
                return stamp['sec'] * 10**9 + stamp['nanosec'] >= since_ns

            wait_for(lambda: fresh_preview(0), timeout=4)
            before = owner.request('delivery_stats')['preview_dropped']
            robot.image_lag_ns = 465_000_000

            def skipped_pairs():
                assert owner.request('clock_sync_info')['state'] == 'synchronized'
                return owner.request('delivery_stats')['preview_dropped'] >= before + 3

            wait_for(skipped_pairs, timeout=4)
            resume_ns = robot.get_clock().now().nanoseconds
            robot.image_lag_ns = 0
            wait_for(lambda: fresh_preview(resume_ns), timeout=4)
            assert owner.request('unsubscribe_rgbd')['op'] == 'unsubscribed_rgbd'
            assert not owner.rgbd and not owner.tf_errors

            robot.width, robot.height = 640, 480
            media.socket.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 1024)
            subscribe(owner, 'split', 640, 480, target_frame='clock_mount', max_fps=30.)
            drain(owner, 2.)
            assert not owner.rgbd
            media.socket.close()
            time.sleep(.2)
            resumed = attach_preview()
            frame = resumed.receive()
            assert frame['op'] == 'rgbd_frame' and frame['subscription_id'] == 'split', frame
            assert frame['tf_ok'] and frame['rgb']['width'] == 640, frame
            assert not owner.rgbd and owner.request('unsubscribe_rgbd')['op'] == 'unsubscribed_rgbd'
            assert owner.request('clock_sync_info')['state'] == 'synchronized'
            resumed.socket.close()
            time.sleep(.2)

            def lan_offer():
                tunnel = BinaryWebSocket(port, path, 'X-Rebotarm-LAN: ws2\r\n')
                clients.append(tunnel)
                answer = tunnel.receive()
                assert answer['op'] == 'preview_attached'
                offer = answer['lan']
                host, number = offer['endpoint'].split(':')
                assert host == '127.0.0.1' and int(number) != port
                assert len(offer['token']) == 36 and offer['token'] != hello['preview_key']
                key = bytes.fromhex(offer['mac_key'])
                assert len(key) == 32
                return int(number), '/lan/' + offer['token'], key

            def denied(number, route):
                try:
                    bad = BinaryWebSocket(number, route)
                except (RuntimeError, ConnectionResetError, ConnectionRefusedError):
                    return
                bad.socket.close()
                raise AssertionError('unexpected direct upgrade on ' + route[:5])

            for bad_route in ('/', '/resources/' + '0'*36, '/lan/' + '0'*36):
                number, _, _ = lan_offer()
                denied(number, bad_route)
                time.sleep(.1)
            number, route, lan_key = lan_offer()
            direct = BinaryWebSocket(number, route)
            clients.append(direct)
            assert direct.receive() == {'op': 'lan_preview_attached'}
            direct.lan_key = lan_key
            direct.lan_sequence = 0
            denied(number, route)
            rejected(path)
            subscribe(owner, 'lan', 320, 240, target_frame='clock_mount', max_fps=30.)
            frame = direct.receive()
            assert frame['op'] == 'rgbd_frame' and frame['subscription_id'] == 'lan' and frame['tf_ok']
            assert direct.receive()['subscription_id'] == 'lan'
            assert not owner.rgbd and owner.request('unsubscribe_rgbd')['op'] == 'unsubscribed_rgbd'
            try:
                direct.request('clock_sync_info')
            except (RuntimeError, ConnectionResetError):
                pass
            else:
                raise AssertionError('direct channel accepted a command')
            assert owner.request('clock_sync_info')['state'] == 'synchronized'
            time.sleep(.2)
            number, route, lan_key = lan_offer()
            assert lan_key != direct.lan_key
            reader = BinaryWebSocket(number, route)
            clients.append(reader)
            assert reader.receive()['op'] == 'lan_preview_attached'
            owner.socket.close()
            assert reader.socket.recv(1) == b''
            time.sleep(.2)
            rejected(path)
            assert process.poll() is None
            print('PASS: 80/120ms delayed TF under continuous input; out-of-order RGBD replay; TF/depth outage grace and recovery; '
                  '30 Hz default preview and explicit 12 Hz profile, unique pairs, independent clients, shared source readers, partial/all-client release, '
                  'unsubscribe/resubscribe tokens, near-expiry drops on a live preview, slow-reader isolation')
        except Exception:
            print('Bridge process returncode:', process.poll(), file=sys.stderr)
            log.seek(0)
            print(log.read()[-22000:], file=sys.stderr)
            raise
        finally:
            for client in clients:
                client.socket.close()
            process.send_signal(signal.SIGINT)
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                process.kill();process.wait()
            executor.shutdown(timeout_sec=6)
            thread.join(timeout=2)
            robot.destroy_node();rclpy.shutdown()


if __name__ == '__main__':
    main(sys.argv[1])

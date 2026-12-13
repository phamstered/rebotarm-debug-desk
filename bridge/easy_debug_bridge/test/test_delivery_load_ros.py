"""Combined load on a disposable localhost graph. Never connects to an existing Bridge."""
import argparse
import json
import math
import os
from pathlib import Path
import signal
import socket
import subprocess
import tempfile
import threading
import time

import rclpy
from rclpy.executors import MultiThreadedExecutor
from std_msgs.msg import String

from ros_test_websocket import WebSocket, wait_for
from test_clock_sync_ros import BinaryWebSocket
from test_image_topic import receive_frame, send_json
from test_rgbd_stream_ros import StreamRobot


def measure(port, robot, process, seconds, clients):
    def connect():
        assert process.poll() is None
        try:
            return WebSocket(port)
        except ConnectionRefusedError:
            return None

    owner = wait_for(connect)
    clients.append(owner)
    hello = owner.request('hello', split_preview=True, split_resources=True)
    wait_for(lambda: owner.request('clock_sync_info')['state'] == 'synchronized')
    assert hello['delivery_stats_supported'] and hello['topic_unsubscribe_supported']
    preview = BinaryWebSocket(port, '/preview/' + hello['preview_key'])
    clients.append(preview)
    assert preview.receive()['op'] == 'preview_attached'
    assert owner.request('subscribe_rgbd', subscription_id='load', max_width=320,
                         max_height=240, max_fps=30, target_frame='base_link',
                         rgb_topic='/clock_test/rgb', depth_topic='/clock_test/depth',
                         camera_info_topic='/clock_test/info')['op'] == 'subscribed_rgbd'
    assert owner.request('subscribe', topic='/stm32/joint_states',
                         type='sensor_msgs/msg/JointState')['op'] == 'subscribed'

    # An intentionally unread client must never delay the healthy owner.
    bulk = robot.create_publisher(String, '/load/bulk', 1)
    sample = String(data='a' * 131072)
    robot.create_timer(.04, lambda: bulk.publish(sample) if bulk.get_subscription_count() else None)
    stop = threading.Event()
    errors = []
    times = []

    def read_preview():
        try:
            while not stop.is_set():
                frame = preview.receive()
                if frame['op'] == 'rgbd_frame' and frame.get('tf_ok'):
                    assert frame['subscription_id'] == 'load' and frame['frame_age_ms'] < 500
                    times.append(time.monotonic())
                    preview.rgbd.clear()
        except Exception as exc:
            if not stop.is_set():
                errors.append(exc)

    reader = threading.Thread(target=read_preview, daemon=True)
    reader.start()
    queries, gaps, counts = [], [], []
    cycles = 0
    try:
        wait_for(lambda: len(times) >= 30)
        preview.tf_errors.clear()
        started = time.monotonic()
        next_load = started
        while time.monotonic() - started < seconds:
            assert not errors and process.poll() is None, errors
            if time.monotonic() >= next_load:
                if cycles:
                    slow.socket.close()
                    asset.socket.close()
                    clients.remove(slow)
                    clients.remove(asset)
                slow = WebSocket(port)
                clients.append(slow)
                slow.socket.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 1024)
                assert slow.request('subscribe', topic='/load/bulk', type='std_msgs/msg/String')['op'] == 'subscribed'
                wait_for(lambda: bulk.get_subscription_count() == 1)
                asset = WebSocket(port, '/resources/' + hello['resource_key'])
                clients.append(asset)
                assert asset.receive()['op'] == 'resource_attached'
                send_json(asset.socket, dict(op='resource', encoding='binary', request_id='load',
                                             uri='package://load_fixture/mesh.stl'))
                final, opcode, chunk = receive_frame(asset.socket)
                assert not final and opcode == 2 and chunk.startswith(b'RCR1')
                # Leave the reader stalled while issuing clock requests.
                next_load += 60
                cycles += 1
            at = time.monotonic()
            assert owner.request('clock_sync_info')['state'] == 'synchronized'
            queries.append((time.monotonic() - at) * 1000)
            if len(queries) % 20 == 1:
                counts.append(int(Path(f'/proc/{process.pid}/status').read_text().split('VmRSS:')[1].split()[0]))
            time.sleep(.035)
        end = time.monotonic()
        stats = owner.request('delivery_stats')
        assert stats['op'] == 'delivery_stats' and stats['sent'] >= len(queries)
        assert stats['peak_messages'] <= 192 and stats['peak_bytes'] <= 48 << 20
        assert owner.request('unsubscribe', topic='/stm32/joint_states')['op'] == 'unsubscribed'
        assert owner.request('unsubscribe_rgbd')['op'] == 'unsubscribed_rgbd'
    finally:
        stop.set()
        preview.socket.shutdown(socket.SHUT_RDWR)
        reader.join(4)
    assert not errors and not reader.is_alive(), errors
    captured = [t for t in times if started <= t <= end]
    marks = [started, *captured, end]
    gaps = [(b - a) * 1000 for a, b in zip(marks, marks[1:])]
    fps = len(captured) / (end - started)
    ordered = sorted(queries)
    quantiles = [round(ordered[math.ceil(len(ordered)*q) - 1], 3) for q in (.5, .95, .99, 1)]
    result = dict(build=hello['bridge_build_id'], seconds=round(end-started, 2),
                  frames=len(captured), fps=round(fps, 2), max_gap_ms=round(max(gaps), 2),
                  query_ms=quantiles, queries=len(queries), cycles=cycles, tf_errors=len(preview.tf_errors),
                  rss_kib=[counts[0], max(counts), counts[-1]], delivery=stats)
    print('LOAD_RESULT', json.dumps(result), flush=True)
    # Short CI smoke covers isolation. Extended acceptance enforces the SLOs.
    assert fps >= 20 and max(gaps) < 500 and not preview.tf_errors, result
    if seconds >= 60:
        assert fps >= 28 and quantiles[2] <= 50, result


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('binary')
    parser.add_argument('--seconds', type=int, default=6)
    args = parser.parse_args()
    if os.environ.get('ROS_DOMAIN_ID') != '201' or os.environ.get('ROS_LOCALHOST_ONLY') != '1':
        raise SystemExit('requires isolated localhost domain 201')
    if not 4 <= args.seconds <= 7200:
        raise SystemExit('duration outside 4–7200 seconds')
    with tempfile.TemporaryDirectory() as root:
        share = Path(root) / 'share'
        marker = share / 'ament_index/resource_index/packages/load_fixture'
        marker.parent.mkdir(parents=True)
        marker.touch()
        package = share / 'load_fixture'
        package.mkdir()
        with (package / 'mesh.stl').open('wb') as mesh:
            mesh.truncate(64 << 20)
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0))
            port = sock.getsockname()[1]
        rclpy.init(args=[])
        robot = StreamRobot()
        robot.width, robot.height = 320, 200
        robot.tf_delay = .01
        robot.image_period = 1 / 30
        robot.destroy_timer(robot.timer)
        robot.timer = robot.create_timer(.01, robot.publish)
        executor = MultiThreadedExecutor(num_threads=4)
        executor.add_node(robot)
        thread = threading.Thread(target=executor.spin, daemon=True)
        thread.start()
        env = {**os.environ, 'AMENT_PREFIX_PATH': root + ':' + os.environ.get('AMENT_PREFIX_PATH', '')}
        process = subprocess.Popen([args.binary, '--ros-args', '-p', f'port:={port}',
                                    '-p', 'status_topic:=/stm32/status'], env=env)
        clients = []
        try:
            measure(port, robot, process, args.seconds, clients)
        finally:
            for client in clients:
                client.socket.close()
            process.send_signal(signal.SIGINT)
            try:
                process.wait(timeout=8)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
            executor.shutdown(timeout_sec=6)
            thread.join(timeout=2)
            robot.destroy_node()
            rclpy.shutdown()


if __name__ == '__main__':
    main()

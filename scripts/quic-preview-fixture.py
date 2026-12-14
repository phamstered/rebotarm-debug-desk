#!/usr/bin/env python3
"""Test-only, isolated Jetson publisher and Bridge. Run from a staged colcon workspace."""
import array
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import threading
import time

if os.getenv("ROS_LOCALHOST_ONLY") != "1" or os.getenv("ROS_DOMAIN_ID") != "209":
    raise SystemExit("Requires ROS_LOCALHOST_ONLY=1 and isolated ROS_DOMAIN_ID=209")

import numpy as np
import rclpy
from rclpy.executors import MultiThreadedExecutor
from geometry_msgs.msg import TransformStamped
from sensor_msgs.msg import Image, CameraInfo

package = Path("src/easy_debug_bridge")
sys.path.insert(0, str(package / "test"))
from test_clock_sync_ros import ClockRobot
from test_gripper_motion_ros import WebSocket


def sample():
    """Explicit opt-in. One read-only sample, no disk copy or physical command."""
    client = WebSocket(8765)
    try:
        # Only pixels are needed. Never use this optical-frame sample as
        # a robot pose or a selectable target.
        result = client.request("subscribe_rgbd", subscription_id="sample",
                                max_width=320, max_height=240, max_fps=5,
                                detect_objects=False,
                                target_frame="gemini305_left_wrist_color_optical_frame")
        if result.get("op") != "subscribed_rgbd":
            raise RuntimeError("RGBD unavailable")
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            data = bytearray()
            while True:
                flags, size = client.read(2)
                size &= 127
                if size in (126, 127):
                    size = int.from_bytes(client.read(2 if size == 126 else 8), "big")
                if len(data) + size > 2_000_000:
                    raise RuntimeError("Oversized sample")
                data.extend(client.read(size))
                if flags & 128:
                    break
            if data[:4] != b"RCD1":
                continue
            end = 8 + int.from_bytes(data[4:8], "big")
            meta = json.loads(data[8:end])
            rgb = meta["rgb"]
            depth = meta["depth"]
            if (meta.get("tf_ok") is True and meta.get("subscription_id") == "sample"
                    and 0 <= meta["frame_age_ms"] < 500 and len(data) - end == 320000
                    and (rgb["width"], rgb["height"]) == (320, 200)
                    and (depth["width"], depth["height"]) == (320, 200)
                    and rgb["encoding"] in ("rgb8", "bgr8") and depth["encoding"] == "16UC1"
                    and rgb["data_offset"] == 0 and depth["data_offset"] == 192000
                    and not depth["is_bigendian"]):
                return rgb["encoding"], data[end:end+192000], data[end+192000:]
    finally:
        client.socket.close()
    raise RuntimeError("No eligible RGBD sample")


class Camera(ClockRobot):
    def __init__(self):
        super().__init__()
        self.raw_enabled = True
        self.destroy_timer(self.camera_timer)
        self.camera_timer = self.create_timer(1 / 30, self.publish_camera)
        self.samples = 0
        # Deterministic synthetic RGB with texture/noise and quantized depth.
        w, h = 320, 200
        rng = np.random.default_rng(422)
        y, x = np.mgrid[:h, :w]
        color = np.stack((x + y, y, x), -1) + rng.integers(-6, 6, (h, w, 3))
        depth = (700 + y + x // 2 + rng.integers(-2, 3, (h, w))).astype("<u2")
        self.color_frame = Image(width=w, height=h, encoding="rgb8", step=w*3)
        self.depth_frame = Image(width=w, height=h, encoding="16UC1", step=w*2)
        self.color_frame.data = array.array("B", color.astype("u1").tobytes())
        self.depth_frame.data = array.array("B", depth.tobytes())
        if os.getenv("REBOTARM_PROBE_SAMPLE") == "1":
            encoding, rgb, depth = sample()
            self.color_frame.encoding = encoding
            self.color_frame.data = array.array("B", rgb)
            self.depth_frame.data = array.array("B", depth)
        elif os.getenv("REBOTARM_PROBE_NOISE") == "1":
            self.color_frame.data = array.array("B", rng.bytes(w * h * 3))
            self.depth_frame.data = array.array("B", rng.bytes(w * h * 2))
        self.intrinsics = CameraInfo(width=w, height=h, k=[320., 0., 160., 0., 320., 100., 0., 0., 1.])

    def publish_camera(self):
        stamp = self.get_clock().now().to_msg()
        tf = TransformStamped()
        tf.header.frame_id, tf.child_frame_id = "base_link", "clock_mount"
        tf.header.stamp, tf.transform.rotation.w = stamp, 1.
        self.dynamic_tf.sendTransform(tf)
        self.samples += 1
        self.color_frame.data[0] = self.samples % 256
        for pub, frame in ((self.info, self.intrinsics), (self.rgb, self.color_frame),
                           (self.depth, self.depth_frame)):
            frame.header.stamp = stamp
            frame.header.frame_id = "clock_optical"
            pub.publish(frame)


def main():
    seconds = int(sys.argv[1])
    if not 10 <= seconds <= 900:
        raise SystemExit("Fixture duration must be 10..900 seconds")
    binary = Path("install/easy_debug_bridge/lib/easy_debug_bridge/bridge_node")
    rclpy.init()
    camera = Camera()
    executor = MultiThreadedExecutor(num_threads=3)
    executor.add_node(camera)
    thread = threading.Thread(target=executor.spin, daemon=True)
    thread.start()
    with open("quic-bridge.log", "w") as log:
        process = subprocess.Popen([str(binary), "--ros-args", "-p", "port:=8942",
                                    "-p", "status_topic:=/stm32/status"],
                                   stdout=log, stderr=log)
        try:
            print("pid", process.pid, flush=True)
            print("unix_time,total_cpu_seconds,rss_pages,camera_frames", flush=True)
            for _ in range(seconds):
                if process.poll() is not None:
                    raise RuntimeError("Staged Bridge exited. See quic-bridge.log")
                fields = Path(f"/proc/{process.pid}/stat").read_text().split()
                cpu = (int(fields[13]) + int(fields[14])) / os.sysconf("SC_CLK_TCK")
                print(f"{time.time()},{cpu},{fields[23]},{camera.samples}", flush=True)
                time.sleep(1)
        finally:
            process.send_signal(signal.SIGINT)
            try:
                process.wait(timeout=12)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
            executor.shutdown(timeout_sec=5)
            thread.join(timeout=3)
            camera.destroy_node()
            rclpy.try_shutdown()


if __name__ == "__main__":
    main()

#!/usr/bin/env python3
"""A model query timeout keeps one DDS client and rejects stale replies."""
import os
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time

import rclpy
from rcl_interfaces.srv import GetParameters
from rclpy.callback_groups import ReentrantCallbackGroup
from rclpy.executors import MultiThreadedExecutor
from rclpy.qos import qos_profile_parameters
from test_gripper_motion_ros import MockRobot, WebSocket, wait_for


class ModelRobot(MockRobot):
    def __init__(self):
        super().__init__()
        self.delay = 0.
        self.calls = []
        self.bad = False
        removed = 0
        for service in list(self.services):
            if service.srv_name.lstrip('/') == 'move_group/get_parameters':
                self.destroy_service(service)
                removed += 1
        assert removed == 1, 'Replace exactly one parameter server for fault injection'
        self.model_group = ReentrantCallbackGroup()
        self.create_service(GetParameters, '/move_group/get_parameters', self.model,
                            qos_profile=qos_profile_parameters, callback_group=self.model_group)

    def model(self, request, response):
        self.calls.append(time.monotonic())
        delay, bad = self.delay, self.bad
        time.sleep(delay)
        if not bad:
            response.values = [self.get_parameter(name).get_parameter_value() for name in request.names]
        return response


def main(binary):
    assert os.environ.get('ROS_DOMAIN_ID') == '212'
    assert os.environ.get('ROS_LOCALHOST_ONLY') == '1'
    rclpy.init()
    robot = ModelRobot()
    executor = MultiThreadedExecutor(num_threads=6)
    executor.add_node(robot)
    thread = threading.Thread(target=executor.spin, daemon=True)
    thread.start()
    with socket.socket() as reserve:
        reserve.bind(('127.0.0.1', 0)); port = reserve.getsockname()[1]
    with tempfile.TemporaryFile(mode='w+') as log:
        process = subprocess.Popen([binary, '--ros-args', '-p', f'port:={port}',
                                    '-p', 'status_topic:=/stm32/status'], stdout=log, stderr=log)
        ws = None
        try:
            def connect():
                try: return WebSocket(port)
                except OSError: return None
            ws = wait_for(connect)
            info = lambda: ws.request('position_motion_info')
            wait_for(lambda: info()['available'], timeout=20)
            robot.delay = 4.
            calls = len(robot.calls)
            wait_for(lambda: len(robot.calls) > calls, timeout=5)
            wait_for(lambda: '模型查询超时' in info()['message'], timeout=12)
            assert not info()['available']
            # Late replies must not restore availability while all queries exceed the deadline.
            end = time.monotonic() + 5
            while time.monotonic() < end:
                assert not info()['available']
                time.sleep(.15)
            assert len(robot.calls) - calls <= 4, robot.calls
            robot.delay = 0.
            robot.bad = True
            wait_for(lambda: 'MoveIt 配置不可用' in info()['message'], timeout=10)
            assert not info()['available']
            robot.bad = False
            wait_for(lambda: info()['available'], timeout=10)
            log.flush(); log.seek(0)
            assert 'failed to send response' not in log.read()
            print('PASS: bounded model polling, timeout, late reply rejection, malformed model, recovery')
        except Exception:
            log.seek(0); print(log.read()[-12000:], file=sys.stderr); raise
        finally:
            if ws: ws.socket.close()
            process.send_signal(signal.SIGINT)
            try: process.wait(timeout=10)
            except subprocess.TimeoutExpired: process.kill(); process.wait()
            executor.shutdown(timeout_sec=6); thread.join(timeout=2)
            robot.destroy_node(); rclpy.shutdown()


if __name__ == '__main__': main(sys.argv[1])

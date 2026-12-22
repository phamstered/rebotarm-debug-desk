"""Fixed managed-JTC transition steps, embedded by the native mode workflow.

Only prepare can mutate; failures never fall back to DISABLE or restart motion.
The caller has already obtained explicit on-site support confirmation.
"""
import argparse
import importlib.util
import json
import math
import os
from pathlib import Path
from types import SimpleNamespace
import subprocess
import sys
import time

IDENTITY = ('drive_mode', 'joint_mask', 'motor_speed_limit', 'boot_id',
            'control_epoch', 'source_id', 'lease_id')


def validate_request(drive, mask, speed):
    if drive not in ('MIT', 'POS_VEL') or mask not in (63, 127):
        raise ValueError('invalid trajectory drive or controller joint group')
    if not math.isfinite(speed) or speed <= 0:
        raise ValueError('motor speed cap must be finite and positive')


def target_capability(status, drive, mask, speed):
    if status.protocol_version != 4 or not status.boot_id or not status.control_epoch:
        raise RuntimeError('protocol 4 with current firmware identity required')
    if status.fault_code or status.switching or status.operation_state == 1:
        raise RuntimeError('firmware fault or another drive operation is pending')
    if status.mode not in (0, 1, 3):
        raise RuntimeError('RETURN must finish before changing trajectory drive')
    if drive == 'POS_VEL':
        for index in range(7):
            if mask & (1 << index):
                if not status.pos_vel_supported_mask & (1 << index):
                    raise RuntimeError('POS_VEL is not qualified for the requested group')
                limit = status.velocity_limit_max[index]
                if not math.isfinite(limit) or speed > limit + 1e-7 or limit <= 0:
                    raise RuntimeError('requested speed exceeds firmware capability')
    elif any(status.control_modes[i] != 1 or not status.verified_joint_mask & (1 << i)
             for i in range(7) if not mask & (1 << i)):
        raise RuntimeError('unselected joints must already have verified MIT configuration')


def check_current(io, status):
    runtime = io.runtime()
    if runtime.get('active') is True and runtime.get('managed') is False and runtime.get('motion_inhibited') is False:
        raise RuntimeError('当前驱动未受管，无法在线切换 Trajectory。若正在运行 Teleop，请先使用“回零并退出控制”，完成后再启动 Trajectory。'
                           '若回零失败，请先支撑机械臂和夹爪，再展开“直接关闭输出…”并确认。')
    mode, mask, speed = runtime.get('drive_mode'), runtime.get('joint_mask'), runtime.get('motor_speed_limit')
    if mode not in ('MIT', 'POS_VEL') or type(mask) is not int or not 0 < mask <= 127:
        raise RuntimeError('running controller has no valid managed drive identity; stop it explicitly first')
    if type(speed) not in (int, float) or not math.isfinite(speed) or speed <= 0:
        raise RuntimeError('invalid running speed cap')
    if io.status_error(status, mode, mask, speed, 'ready') or not io.runtime_matches(runtime, status, mode, mask, speed, 'ready'):
        raise RuntimeError('running plugin and firmware readback do not agree; preserve HOLD and recover explicitly')
    return runtime


def require_disabled_readback(status):
    # A reset reports mode=DISABLE before any explicit output-off ACK exists.
    # Reject it immediately rather than hiding the reason behind a slow guard.
    if (status.mode != 3 or status.enabled_joint_mask or not status.disabled_verified
            or status.lease_id or not status.last_command_sequence):
        raise RuntimeError(
            'STM32 尚未确认输出关闭：'
            f'mode={status.mode}, enabled_joint_mask={status.enabled_joint_mask}, '
            f'disabled_verified={status.disabled_verified}, lease_id={status.lease_id}, '
            f'last_command_sequence={status.last_command_sequence}。'
            '请在可靠支撑后明确执行“直接关闭输出”，收到确认后重试；'
            '本次预检不会自动发送 DISABLE。')


def transition(io, phase, drive, mask, speed):
    validate_request(drive, mask, speed)
    status = io.status()
    target_capability(status, drive, mask, speed)
    if phase == 'ready':
        io.guard('ready', drive, mask, speed)
        status = io.status()
        runtime = check_current(io, status)
        if runtime['drive_mode'] != drive or runtime['joint_mask'] != mask or abs(runtime['motor_speed_limit'] - speed) > 1e-7 or runtime.get('hold_for_switch') is not False:
            raise RuntimeError('new runtime does not match the requested drive')
        return dict(kind='trajectory_drive', schema_version=1, **{key: runtime[key] for key in IDENTITY})
    if status.mode == 3:
        require_disabled_readback(status)
        io.guard('disabled', drive, mask, speed)
        io.guard('preflight', drive, mask, speed)
        return None
    original = check_current(io, status)
    if phase == 'prepare':
        # Establish both clients before reading the identity that authorizes
        # the mutation. Discovery can outlast the validity of a status sample.
        io.prepare_services(original)
        status = io.status()
        target_capability(status, drive, mask, speed)
        if status.mode == 3:
            raise RuntimeError('drive stopped during discovery; no mutation submitted')
        current = check_current(io, status)
        if any(current.get(key) != original.get(key) for key in (*IDENTITY, 'manager_pid')):
            raise RuntimeError('drive identity changed during discovery; no command sent')
    if phase == 'preflight':
        return None
    if phase != 'prepare':
        raise ValueError('unknown transition phase')
    io.trigger('hold_for_switch')
    io.guard('stationary', original['drive_mode'], original['joint_mask'], original['motor_speed_limit'])
    current = check_current(io, io.status())
    if any(current.get(key) != original.get(key) for key in (*IDENTITY, 'manager_pid')) or current.get('hold_for_switch') is not True:
        raise RuntimeError('drive identity changed while stopping; output state preserved')
    # This is the sole output-off action, authorized by explicit mode-switch
    # confirmation and independent stationary proof. No exception handler retries it.
    io.trigger('disable')
    io.guard('disabled', drive, mask, speed)
    io.guard('preflight', drive, mask, speed)
    return None


class RosIO:
    def __init__(self, *, services_only=False):
        import rclpy
        from std_srvs.srv import Trigger
        self.ros = rclpy
        self.trigger_type = Trigger
        self.node = rclpy.create_node('robot_console_trajectory_transition', start_parameter_services=False)
        self.clients = {}
        if services_only:
            return
        from rclpy.qos import QoSProfile, ReliabilityPolicy
        from microros_stm32h723_bridge.msg import MotorControlStatus
        from ament_index_python.packages import get_package_prefix
        self.sample = None
        self.sample_at = 0
        self.sample_stamp = 0
        self.received = 0
        path = Path(get_package_prefix('microros_stm32h723_bridge')) / 'lib/microros_stm32h723_bridge/trajectory_drive_guard.py'
        self.guard_module = load_module(path)
        self.status_error = self.guard_module.status_error
        self.runtime_matches = self.guard_module.runtime_matches
        self.node.create_subscription(MotorControlStatus, '/stm32/motor_control_status', self.receive,
                                      QoSProfile(depth=10, reliability=ReliabilityPolicy.BEST_EFFORT))

    def receive(self, message):
        stamp = message.header.stamp.sec * 1000000000 + message.header.stamp.nanosec
        age = (self.node.get_clock().now().nanoseconds - stamp) / 1e9
        if not -.05 <= age < .5 or stamp <= self.sample_stamp or not 0 <= message.header.stamp.nanosec < 1000000000:
            return
        self.sample, self.sample_at, self.sample_stamp = message, time.monotonic(), stamp
        self.received += 1

    def status(self):
        print('Trajectory preflight: reading fresh firmware status', file=sys.stderr, flush=True)
        count, deadline = self.received, time.monotonic() + 3
        while self.ros.ok() and time.monotonic() < deadline:
            self.ros.spin_once(self.node, timeout_sec=.03)
            if self.received > count and time.monotonic() - self.sample_at < .5:
                return self.sample
        raise RuntimeError('fresh firmware status unavailable')

    def prepare_services(self, runtime):
        directory = (Path(os.environ.get('LEADER_FOLLOWER_WS', '')) /
                     'install/microros_stm32h723_bridge/lib/microros_stm32h723_bridge')
        if not directory.is_absolute() or not (directory / 'trajectory_shutdown.py').is_file():
            raise RuntimeError('需先更新 ROS 控制栈以验证运行中的控制器，未发送命令')
        self.ownership = load_module(directory / 'trajectory_shutdown.py')
        self.pid = runtime.get('manager_pid')
        if type(self.pid) is not int or self.pid <= 1:
            raise RuntimeError('invalid manager PID, no command sent')
        self.process = self.ownership.manager_identity(self.pid)
        if self.process[0] != runtime['drive_mode']:
            raise RuntimeError('managed launch does not match active drive')
        for name in ('hold_for_switch', 'disable'):
            self.clients[name] = self.node.create_client(self.trigger_type, '/microros_stm32h723_hardware/' + name)
        end = time.monotonic() + 5
        for name, client in self.clients.items():
            if not client.wait_for_service(timeout_sec=max(0., end - time.monotonic())):
                raise RuntimeError(name + ' service unavailable before HOLD; no command sent')

        while not self.ownership.check_graph(self.node.get_node_names_and_namespaces(), discovering=True):
            if not self.ros.ok() or time.monotonic() >= end:
                raise RuntimeError('managed nodes missing before HOLD; no command sent')
            self.ros.spin_once(self.node, timeout_sec=.03)

    def verify_owner(self):
        if self.ownership.manager_identity(self.pid) != self.process:
            raise RuntimeError('managed process changed; preserving command state')
        self.ownership.check_graph(self.node.get_node_names_and_namespaces())

    def call(self, name):
        client = self.clients.get(name) or self.node.create_client(self.trigger_type, '/microros_stm32h723_hardware/' + name)
        try:
            if not (client.service_is_ready() if name in self.clients else client.wait_for_service(timeout_sec=2)):
                raise RuntimeError(name + ' service unavailable')
            if name in ('hold_for_switch', 'disable'):
                self.verify_owner()
            sent = time.monotonic()
            future = client.call_async(self.trigger_type.Request())
            self.ros.spin_until_future_complete(self.node, future, timeout_sec=.5)
            if not future.done() or time.monotonic() - sent >= .5:
                raise RuntimeError(name + ' acknowledgement expired; no retry')
            reply = future.result()
            if not reply.success:
                raise RuntimeError(name + ' rejected: ' + reply.message)
            return reply.message
        finally:
            if name not in self.clients:
                self.node.destroy_client(client)

    def trigger(self, name):
        if name not in ('hold_for_switch', 'disable'):
            raise ValueError('unknown mutation')
        self.call(name)

    def runtime(self):
        value = json.loads(self.call('trajectory_drive_status'))
        if not isinstance(value, dict):
            raise RuntimeError('invalid plugin runtime')
        return value

    def guard(self, phase, drive, mask, speed):
        print(f'Trajectory check: {phase}', file=sys.stderr, flush=True)
        try:
            result = subprocess.run(
                ['ros2', 'run', 'microros_stm32h723_bridge', 'trajectory_drive_guard.py', phase,
                 '--drive', drive, '--mask', str(mask), '--speed', str(speed), '--timeout', '8'],
                capture_output=True, text=True, timeout=12)
        except subprocess.TimeoutExpired as error:
            detail = error.stderr or error.stdout or b''
            if isinstance(detail, bytes):
                detail = detail.decode('utf-8', errors='replace')
            raise RuntimeError(f'Trajectory {phase} 检查超时（12 秒）：{detail[-3000:]}') from None
        if result.returncode:
            detail = result.stderr.strip() or result.stdout.strip() or f'exit={result.returncode}'
            raise RuntimeError(f'Trajectory {phase} 检查失败：{detail[-3000:]}') from None


def load_module(path):
    spec = importlib.util.spec_from_file_location(path.stem, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class SessionIO:
    """Reuse the Jetson observer across SSH calls. No mutations cross its socket."""

    def __init__(self, directory):
        self.request = load_module(directory / 'trajectory_session.py').request
        guard = load_module(directory / 'trajectory_drive_guard.py')
        self.status_error = guard.status_error
        self.runtime_matches = guard.runtime_matches
        self.writer = None

    def status(self):
        print('Trajectory preflight: reading fresh firmware status', file=sys.stderr, flush=True)
        return SimpleNamespace(**self.request('motor', 5))

    def runtime(self):
        value = self.request('runtime', 4)
        if not isinstance(value, dict):
            raise RuntimeError('invalid plugin runtime')
        return value

    def guard(self, phase, drive, mask, speed):
        started = time.monotonic()
        try:
            result = self.request([phase, drive, mask, speed])
        except Exception as error:
            raise RuntimeError(f'Trajectory {phase} 检查失败：{error}') from None
        print(f'{result} elapsed_ms={(time.monotonic()-started)*1000:.0f}', file=sys.stderr, flush=True)

    def prepare_services(self, runtime):
        if self.writer is None:
            import rclpy
            rclpy.init()
            self.writer = RosIO(services_only=True)
            self.writer.prepare_services(runtime)

    def trigger(self, name):
        if self.writer is None:
            raise RuntimeError('transition services not prepared')
        self.writer.trigger(name)

    def close(self):
        if self.writer is not None:
            self.writer.node.destroy_node()
            self.writer.ros.shutdown()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('phase', choices=('preflight', 'prepare', 'ready'))
    parser.add_argument('--drive', choices=('MIT', 'POS_VEL'), required=True)
    parser.add_argument('--mask', type=int, required=True)
    parser.add_argument('--speed', type=float, required=True)
    args = parser.parse_args()
    validate_request(args.drive, args.mask, args.speed)
    # No linear algebra here. Do not start a BLAS pool alongside the 100 Hz writer.
    os.environ['OPENBLAS_NUM_THREADS'] = '1'
    directory = (Path(os.environ.get('LEADER_FOLLOWER_WS', '')) /
                 'install/microros_stm32h723_bridge/lib/microros_stm32h723_bridge')
    observer = directory.is_absolute() and (directory / 'trajectory_session.py').is_file()
    if observer:
        io = SessionIO(directory)
    else:
        # Older overlays lack the observer. Never fall back on an RPC failure.
        import rclpy
        rclpy.init()
        io = RosIO()
    started = time.monotonic()
    try:
        receipt = transition(io, args.phase, args.drive, args.mask, args.speed)
        if receipt:
            print('ROBOT_CONSOLE_TRAJECTORY_RECEIPT=' + json.dumps(receipt, separators=(',', ':')), flush=True)
    finally:
        print(f'Trajectory {args.phase} elapsed_ms={(time.monotonic()-started)*1000:.0f}', file=sys.stderr, flush=True)
        if observer:
            io.close()
        else:
            io.node.destroy_node()
            rclpy.shutdown()


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        print(str(error), file=sys.stderr, flush=True)
        sys.exit(1)

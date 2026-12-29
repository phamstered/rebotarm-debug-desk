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
import stat
from types import SimpleNamespace
import subprocess
import sys
import time

IDENTITY = ('drive_mode', 'joint_mask', 'motor_speed_limit', 'boot_id',
            'control_epoch', 'source_id', 'lease_id')
TRANSITION_IDENTITY = (*IDENTITY, 'identification', 'manager_pid', 'resident_switch', 'launch_drive_mode', 'prepared')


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


def launch_drive(runtime):
    drive = runtime['drive_mode']
    if runtime.get('resident_switch') is True:
        launch = runtime.get('launch_drive_mode')
        if launch not in ('MIT', 'POS_VEL') or runtime.get('prepared') is not False:
            raise RuntimeError('resident launch identity or active drive not confirmed')
        return launch
    return drive


def desktop_supervisor(process, proc=Path('/proc')):
    """Require the desktop-owned launch tree before touching a resident drive."""
    launch_mode, _, launch_pid, launch_ticks = process
    ws = os.environ['LEADER_FOLLOWER_WS']
    record = Path.home() / '.cache/robot-console/arm-trajectory.pid'
    try:
        info = record.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid():
            raise ValueError('unexpected PID file type or owner')
        value = record.read_text().rstrip('\n')
        pid = int(value)
        if pid < 10 or str(pid) != value:
            raise ValueError('invalid supervisor PID')
        launch = (proc / str(launch_pid) / 'stat').read_text().rsplit(')', 1)[1].split()
        if int(launch[1]) != pid or int(launch[19]) != launch_ticks or launch[0] == 'Z':
            raise ValueError('launch parent or start time changed')
        parent = proc / str(pid)
        fields = (parent / 'stat').read_text().rsplit(')', 1)[1].split()
        ticks = int(fields[19])
        if fields[0] == 'Z' or not 0 < ticks <= launch_ticks or parent.stat().st_uid != os.geteuid():
            raise ValueError('invalid supervisor owner or start time')
        command = (parent / 'cmdline').read_bytes().split(b'\0')
        expected = [b'bash', os.fsencode(ws + '/scripts/start_arm_teleop.sh'),
                    b'--profile=trajectory_' + launch_mode.lower().encode()]
        if command[:3] != expected:
            raise ValueError('supervisor workspace, script or original profile mismatch')
        env = (parent / 'environ').read_bytes().split(b'\0')
        domains = [v.split(b'=', 1)[1] for v in env if v.startswith(b'ROS_DOMAIN_ID=')]
        if (domains or [b'0']) != [os.environ.get('ROS_DOMAIN_ID', '0').encode()]:
            raise ValueError('supervisor ROS domain mismatch')
        return pid, ticks
    except (OSError, ValueError, IndexError) as error:
        raise RuntimeError(f'Cannot verify desktop trajectory supervisor: {error}') from None


def resident_handoff(io, original, before):
    # Reuse is bound to this exact stop and process tree. A later query cannot
    # authorize an older prepare after a reboot, newer command or PID reuse.
    writer = getattr(io, 'writer', io)
    writer.verify_owner()
    status = io.status()
    require_disabled_readback(status)
    if (str(status.boot_id) != original['boot_id'] or status.control_epoch != original['control_epoch']
            or not 0 < ((status.last_command_sequence - before) & 0xffffffff) < 0x80000000
            or status.fault_code or status.switching or status.operation_state == 1):
        raise RuntimeError('resident DISABLE identity changed or did not advance')
    _, start, launch, launch_start = writer.process
    return (original['manager_pid'], start, launch, launch_start, status.boot_id,
            status.control_epoch, status.last_command_sequence)


def require_identification_install(root, identification='gravity'):
    package = 'microros_stm32h723_bridge'
    prefix = root / 'install' / package
    share = prefix / 'share' / package
    # A matching GUI/Bridge alone cannot prove that the deployed supervisor,
    # controller plugin and its shutdown handler are installed.
    required = {
        root / 'scripts/start_arm_teleop.sh': '--identification=',
        prefix / 'lib' / package / 'activate_pos_vel.py': 'gravity_id_arm_controller',
        prefix / 'lib' / package / 'trajectory_shutdown.py': 'GRAVITY_ID_CONTROLLERS',
        prefix / 'lib' / package / 'trajectory_services.py': 'def read_service(',
        share / 'launch/stm32h723_arm.launch.py': 'arm_gravity_id.yaml',
        share / 'config/arm_gravity_id.yaml': 'gravity_identification_controller',
        share / 'gravity_compensation_controller.xml': 'GravityIdentificationController',
        share / 'urdf/rebotarm.arm.micro_ros.xacro': 'gravity_id',
    }
    if identification in ('gravity', 'gravity_pos_vel'):
        required[prefix / 'include' / package / 'gravity_table.hpp'] = 'TABLE_Z0_V2'
    if identification == 'gravity_pos_vel':
        required.update({
            root / 'scripts/start_arm_teleop.sh': 'gravity_pos_vel',
            prefix / 'lib' / package / 'activate_pos_vel.py': 'gravity_pos_vel',
            prefix / 'lib' / package / 'trajectory_shutdown.py': 'POS_VEL_GRAVITY_CONTROLLERS',
            prefix / 'lib' / package / 'trajectory_home.py': 'gravity_pos_vel',
            prefix / 'include' / package / 'gravity_profiles.hpp': 'kManagedPosVel',
            share / 'config/arm_gravity_id_pos_vel.yaml': 'PosVelGravityIdentificationController',
            share / 'gravity_compensation_controller.xml': 'PosVelGravityIdentificationController',
            share / 'launch/stm32h723_arm.launch.py': 'arm_gravity_id_pos_vel.yaml',
            share / 'urdf/rebotarm.arm.micro_ros.xacro': 'pos_vel_source_time',
        })
    for path, marker in required.items():
        if not path.is_file() or marker not in path.read_text():
            raise RuntimeError(f'辨识模式尚未安装完整，请先更新 Jetson 控制栈（{path.name}）')
    for library in ('hardware', 'gravity_controller'):
        path = prefix / 'lib' / f'lib{package}_{library}.so'
        marker = b'gravity_id'
        if identification == 'gravity_pos_vel':
            marker = b'gravity_profiles_version' if library == 'hardware' else b'PosVelGravityIdentificationController'
        binary = path.read_bytes() if path.is_file() else b''
        if identification in ('gravity', 'gravity_pos_vel'):
            guard = b'gravity_table_version' if library == 'hardware' else b'TABLE_Z0_V2'
            if guard not in binary:
                raise RuntimeError(f'控制栈缺少桌面净空检查 V2，请重新编译安装 {path}')
        if marker not in binary:
            raise RuntimeError(f'请重新构建并安装 Jetson 控制栈（{path.name}）')


def transition(io, phase, drive, mask, speed, identification='none'):
    validate_request(drive, mask, speed)
    pos_vel_gravity = identification == 'gravity_pos_vel'
    if identification != 'none' and not (
            (identification == 'gravity' and drive == 'MIT' and mask == 127) or
            (identification == 'friction' and drive == 'MIT') or
            (pos_vel_gravity and drive == 'POS_VEL' and mask == 127)):
        raise ValueError('辨识驱动与预设不匹配，重力辨识还需要七轴含夹爪')
    status = io.status()
    target_capability(status, drive, mask, speed)
    if phase == 'ready':
        io.guard('ready', drive, mask, speed)
        status = io.status()
        runtime = check_current(io, status)
        if runtime['drive_mode'] != drive or runtime['joint_mask'] != mask or abs(runtime['motor_speed_limit'] - speed) > 1e-7 or runtime.get('hold_for_switch') is not False:
            raise RuntimeError('new runtime does not match the requested drive')
        if runtime.get('identification', 'none') != identification:
            raise RuntimeError('运行中的控制器与辨识预设不匹配')
        if identification in ('gravity', 'gravity_pos_vel') and (
                runtime.get('gravity_table_version') != 2 or runtime.get('gravity_table_hold') is not False):
            raise RuntimeError('未核验重力辨识桌面净空检查 V2 或已锁存保持')
        if pos_vel_gravity and (
                runtime.get('gravity_profiles_version') != 1 or runtime.get('launch_drive_mode') != drive or
                runtime.get('prepared') is not False or runtime.get('first_pos_vel_ack') is not True or
                runtime.get('first_mit_ack') is not False or status.pos_vel_supported_mask != 127 or
                status.verified_joint_mask != 127 or status.enabled_joint_mask != 127 or
                status.selected_joint_mask != 127 or status.mode != 1 or status.operation_state != 2 or
                status.reject_code or not status.lease_id or not status.owner_source_id or
                runtime.get('source_id') != str(status.owner_source_id) or
                runtime.get('lease_id') != status.lease_id or list(status.control_modes) != [2] * 7):
            raise RuntimeError('POS_VEL 重力辨识的七轴模式、控制源或租约未确认')
        receipt = dict(kind='trajectory_drive', schema_version=1, **{key: runtime[key] for key in IDENTITY})
        if identification != 'none':
            receipt['identification'] = identification
        return receipt
    if status.mode == 3:
        require_disabled_readback(status)
        io.guard('disabled', drive, mask, speed)
        io.guard('preflight', drive, mask, speed)
        return None
    original = check_current(io, status)
    resident = (identification == 'none' and original.get('identification', 'none') == 'none'
                and original.get('resident_switch') is True and original['drive_mode'] != drive
                and original['joint_mask'] == mask)
    if phase == 'prepare':
        # Establish both clients before reading the identity that authorizes
        # the mutation. Discovery can outlast the validity of a status sample.
        io.prepare_services(original, resident=resident)
        status = io.status()
        target_capability(status, drive, mask, speed)
        if status.mode == 3:
            raise RuntimeError('drive stopped during discovery; no mutation submitted')
        current = check_current(io, status)
        if any(current.get(key) != original.get(key) for key in TRANSITION_IDENTITY):
            raise RuntimeError('drive identity changed during discovery; no command sent')
    if phase == 'preflight':
        return None
    if phase != 'prepare':
        raise ValueError('unknown transition phase')
    io.trigger('hold_for_switch')
    io.guard('stationary', original['drive_mode'], original['joint_mask'], original['motor_speed_limit'])
    stationary = io.status()
    current = check_current(io, stationary)
    if (any(current.get(key) != original.get(key) for key in TRANSITION_IDENTITY)
            or current.get('hold_for_switch') is not True):
        raise RuntimeError('drive identity changed while stopping; output state preserved')
    # This is the sole output-off action, authorized by explicit mode-switch
    # confirmation and independent stationary proof. No exception handler retries it.
    io.trigger('disable')
    io.guard('disabled', drive, mask, speed)
    io.guard('preflight', drive, mask, speed)
    if resident:
        return resident_handoff(io, original, stationary.last_command_sequence)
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

    def prepare_services(self, runtime, *, resident):
        directory = (Path(os.environ.get('LEADER_FOLLOWER_WS', '')) /
                     'install/microros_stm32h723_bridge/lib/microros_stm32h723_bridge')
        if not directory.is_absolute() or not (directory / 'trajectory_shutdown.py').is_file():
            raise RuntimeError('需先更新 ROS 控制栈以验证运行中的控制器，未发送命令')
        self.ownership = load_module(directory / 'trajectory_shutdown.py')
        self.pid = runtime.get('manager_pid')
        if type(self.pid) is not int or self.pid <= 1:
            raise RuntimeError('invalid manager PID, no command sent')
        self.process = self.ownership.manager_identity(self.pid)
        if self.process[0] != launch_drive(runtime):
            raise RuntimeError('managed launch does not match active drive')
        if runtime.get('resident_switch') is True and not (directory / 'trajectory_switch.py').is_file():
            raise RuntimeError('resident switch helper missing, no command sent')
        self.supervisor = desktop_supervisor(self.process) if resident else None
        for name in ('hold_for_switch', 'disable'):
            self.clients[name] = self.node.create_client(self.trigger_type, '/microros_stm32h723_hardware/' + name)
        end = time.monotonic() + 5
        while True:
            missing = [name for name, client in self.clients.items() if not client.service_is_ready()]
            graph = self.ownership.check_graph(self.node.get_node_names_and_namespaces(), discovering=True)
            left = end - time.monotonic()
            if not self.ros.ok() or left <= 0:
                detail = ', '.join(missing) or 'managed nodes'
                raise RuntimeError(detail + ' unavailable before HOLD; no command sent')
            if not missing and graph:
                return end
            self.ros.spin_once(self.node, timeout_sec=min(.01, left))

    def prove_status_round_trip(self, runtime, deadline, read_service):
        # The observer is a different DDS participant. Its readback does not
        # prove that this new writer can receive a response. Use the stack's
        # allowlisted read helper, never a HOLD or DISABLE, as the first RPC.
        client = self.node.create_client(
            self.trigger_type, '/microros_stm32h723_hardware/trajectory_drive_status')
        try:
            reply = read_service(self.ros, self.node, client, deadline)
            status = json.loads(reply.message) if reply.success else None
            if (time.monotonic() >= deadline or not isinstance(status, dict)
                    or status.get('ready') is not True or status.get('managed') is not True
                    or status.get('active') is not True or status.get('motion_inhibited') is not False
                    or any(status.get(key) != runtime.get(key) for key in
                           (*TRANSITION_IDENTITY, 'hold_for_switch'))):
                raise RuntimeError('unconfirmed drive identity on transition client; no command sent')
        finally:
            self.node.destroy_client(client)

    def verify_owner(self):
        if self.ownership.manager_identity(self.pid) != self.process:
            raise RuntimeError('managed process changed; preserving command state')
        if self.supervisor is not None and desktop_supervisor(self.process) != self.supervisor:
            raise RuntimeError('desktop supervisor changed; preserving command state')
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

    def __init__(self, directory, identification='none'):
        self.directory = directory
        self.identification = identification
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

    def prepare_services(self, runtime, *, resident):
        if self.writer is None:
            import rclpy
            rclpy.init()
            self.writer = RosIO(services_only=True)
            deadline = self.writer.prepare_services(runtime, resident=resident)
            if self.identification != 'none' or runtime.get('identification', 'none') != 'none':
                read_service = load_module(self.directory / 'trajectory_services.py').read_service
                self.writer.prove_status_round_trip(runtime, deadline, read_service)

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
    parser.add_argument('--identification', choices=('none', 'gravity', 'gravity_pos_vel', 'friction'), default='none')
    args = parser.parse_args()
    if args.identification != 'none':
        require_identification_install(Path(os.environ['LEADER_FOLLOWER_WS']), args.identification)
    validate_request(args.drive, args.mask, args.speed)
    # No linear algebra here. Do not start a BLAS pool alongside the 100 Hz writer.
    os.environ['OPENBLAS_NUM_THREADS'] = '1'
    directory = (Path(os.environ.get('LEADER_FOLLOWER_WS', '')) /
                 'install/microros_stm32h723_bridge/lib/microros_stm32h723_bridge')
    observer = directory.is_absolute() and (directory / 'trajectory_session.py').is_file()
    if observer:
        io = SessionIO(directory, args.identification)
    else:
        # Older overlays lack the observer. Never fall back on an RPC failure.
        import rclpy
        rclpy.init()
        io = RosIO()
    started = time.monotonic()
    try:
        receipt = transition(io, args.phase, args.drive, args.mask, args.speed, args.identification)
        if args.phase == 'prepare':
            if receipt is None:
                print('cold', flush=True)
            else:
                print('resident', *receipt, flush=True)
        elif receipt:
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

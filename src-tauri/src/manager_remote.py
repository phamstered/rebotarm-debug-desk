"""Fixed, journalled Controller Manager operations. No arbitrary executable input.

Snapshots enumerate the running manager's declared types, not installed plugins.
A new managed process starts its hardware inactive. Mutations are never replayed
on timeout; only explicitly allowlisted read-only services may retry within their deadline.
"""
import hashlib
import json
import math
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import time

MANAGER = '/controller_manager'
NAME = re.compile(r'^[A-Za-z0-9_/]+$')
READ_ONLY_SERVICES = {MANAGER + '/' + name: kind for name, kind in (
    ('list_controllers', 'ListControllers'), ('list_hardware_components', 'ListHardwareComponents'),
    ('list_parameters', 'ListParameters'), ('get_parameters', 'GetParameters'))}


class ReadOnlyQueryError(Exception):
    """No fresh observation; not evidence that a mutation ran or Manager stopped."""


def fingerprint(snapshot):
    fields = {k: snapshot[k] for k in ('available', 'controllers', 'hardware')}
    fields['processIdentity'] = snapshot.get('processIdentity', [])
    return hashlib.sha256(json.dumps(fields, sort_keys=True).encode()).hexdigest()


def switch_plan(rows, activate, deactivate):
    by_name = {r['name']: r for r in rows}
    if len(set(activate + deactivate)) != len(activate + deactivate):
        raise ValueError('Controller selection contains duplicates or overlap')
    if not activate and not deactivate:
        raise ValueError('No Controllers selected')
    for name in activate + deactivate:
        if name not in by_name or by_name[name]['state'] not in ('active', 'inactive'):
            raise ValueError(f'{name}: load and configure before switching')
    claims = {}
    for name in activate:
        row = by_name[name]
        if not row['interfacesKnown']:
            raise ValueError(f'{name}: required command interfaces unavailable; upgrade ROS control')
        for interface in row['requiredInterfaces']:
            if interface in claims:
                raise ValueError(f'{name} conflicts with {claims[interface]} on {interface}')
            claims[interface] = name
    conflicts = sorted(r['name'] for r in rows if r['state'] == 'active'
                       and r['name'] not in activate + deactivate
                       and set(r['claimedInterfaces']).intersection(claims))
    if conflicts:
        raise ValueError('Explicitly confirm stopping conflicting Controllers: ' + ', '.join(conflicts))


class Ros:
    def __init__(self):
        import rclpy
        from rclpy.node import Node
        self.rclpy = rclpy
        rclpy.init()
        self.node = Node('robot_console_manager_' + str(os.getpid()))
        self.read_clients = {}

    def close(self):
        self.node.destroy_node()
        self.read_clients.clear()
        self.rclpy.shutdown()

    def read(self, service, kind, request, timeout):
        # Reuse the same DDS request/reply endpoints on a lost first reply.
        # Never reuse an incomplete future or count a late reply as a newer read.
        client = self.read_clients.get(service)
        if client is None:
            client = self.node.create_client(kind, service)
            self.read_clients[service] = client
        deadline = time.monotonic() + timeout
        if not client.wait_for_service(timeout_sec=min(timeout, 2)):
            raise RuntimeError(service + ' unavailable')
        for attempt in range(2):
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            future = client.call_async(request or kind.Request())
            try:
                self.rclpy.spin_until_future_complete(self.node, future, timeout_sec=remaining / (2 - attempt))
                if future.done():
                    try:
                        result = future.result()
                    except Exception as error:
                        raise ReadOnlyQueryError(service + '：只读响应失败：' + str(error)) from error
                    if result is None:
                        raise ReadOnlyQueryError(service + '：只读查询未返回有效响应')
                    return result
            finally:
                if not future.done():
                    client.remove_pending_request(future)
                    future.cancel()
        raise ReadOnlyQueryError(service + '：只读状态查询超时（已进行有界重试）；当前状态待核验，未执行控制操作')

    def call(self, service, kind, request=None, timeout=5):
        if READ_ONLY_SERVICES.get(service) == kind.__name__:
            return self.read(service, kind, request, timeout)
        client = self.node.create_client(kind, service)
        try:
            if not client.wait_for_service(timeout_sec=min(timeout, 2)):
                raise RuntimeError(service + ' unavailable')
            future = client.call_async(request or kind.Request())
            self.rclpy.spin_until_future_complete(self.node, future, timeout_sec=timeout)
            if not future.done():
                raise TimeoutError(service + ': result unknown; do not retry automatically')
            return future.result()
        finally:
            self.node.destroy_client(client)

    def params(self, node, names):
        from rcl_interfaces.srv import GetParameters
        return self.call(node + '/get_parameters', GetParameters, GetParameters.Request(names=names)).values

    def description_ready(self, expected, timeout=2):
        from std_msgs.msg import String
        from rclpy.qos import QoSProfile, ReliabilityPolicy, DurabilityPolicy
        messages = []
        qos = QoSProfile(depth=1, reliability=ReliabilityPolicy.RELIABLE,
                         durability=DurabilityPolicy.TRANSIENT_LOCAL)
        sub = self.node.create_subscription(String, '/robot_description', lambda msg: messages.append(msg.data), qos)
        try:
            deadline = time.monotonic() + timeout
            while time.monotonic() < deadline:
                self.rclpy.spin_once(self.node, timeout_sec=.1)
                publishers = self.node.get_publishers_info_by_topic('/robot_description')
                if len(publishers) > 1:
                    raise ValueError('Multiple /robot_description publishers; resolve duplicates before starting Manager')
                if len(publishers) == 1 and messages:
                    if model_geometry(messages[-1]) != model_geometry(expected):
                        raise ValueError('/robot_description model differs from Manager URDF; existing publisher preserved')
                    return True
            if self.node.get_publishers_info_by_topic('/robot_description'):
                raise ValueError('/robot_description publisher exists but no compatible transient-local URDF was received')
            return False
        finally:
            self.node.destroy_subscription(sub)

    def feedback_ready(self, expected, timeout=2):
        # Discovery/parameter proof is enough to start a Manager with hardware
        # off. Data freshness remains enforced by the relay and RGBD consumer.
        topics = ('/robot_feedback/joint_states', '/robot_feedback/tf_joint_states')
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            self.rclpy.spin_once(self.node, timeout_sec=.1)
            endpoints = [self.node.get_publishers_info_by_topic(topic) for topic in topics]
            if any(len(items) > 1 for items in endpoints):
                raise ValueError('Multiple robot feedback publishers; preserve existing processes and resolve duplicates')
            if not all(endpoints):
                continue
            owners = {(item.node_namespace.rstrip('/') + '/' + item.node_name) for items in endpoints for item in items}
            if len(owners) != 1:
                raise ValueError('Robot feedback topics have different publishers')
            values = self.params(owners.pop(), list(expected))
            actual = {key: {1: value.bool_value, 3: value.double_value, 4: value.string_value}.get(value.type)
                      for key, value in zip(expected, values)}
            if actual != expected:
                raise ValueError('Existing robot feedback calibration/topics differ from Manager URDF; publisher preserved')
            return True
        if any(self.node.get_publishers_info_by_topic(topic) for topic in topics):
            raise ValueError('Incomplete robot feedback publisher; inspect its configuration')
        return False

    def snapshot(self):
        from controller_manager_msgs.srv import ListControllers, ListHardwareComponents
        from rcl_interfaces.srv import ListParameters
        try:
            actual = self.call(MANAGER + '/list_controllers', ListControllers).controller
        except RuntimeError:
            if manager_processes():
                raise ReadOnlyQueryError('Controller Manager 进程仍在，但状态服务不可达；当前状态待核验')
            from ament_index_python.packages import get_package_share_directory
            import yaml
            config = Path(get_package_share_directory('microros_stm32h723_bridge')) / 'config/arm_controllers.yaml'
            parameters = yaml.safe_load(config.read_text())['controller_manager']['ros__parameters']
            catalog = [dict(name=name, typeName=value['type'], state='unloaded', claimedInterfaces=[], requiredInterfaces=[], interfacesKnown=False)
                       for name, value in parameters.items() if isinstance(value, dict) and isinstance(value.get('type'), str)]
            result = dict(available=False, controllers=sorted(catalog, key=lambda r:r['name']), hardware=[], updateRate=parameters.get('update_rate'), manager=MANAGER, owned=owned_process() is not None)
            result['processIdentity'] = manager_processes()
            result['fingerprint'] = fingerprint(result)
            return result
        names = self.call(MANAGER + '/list_parameters', ListParameters).result.names
        keys = sorted(n for n in names if n.endswith('.type') and NAME.fullmatch(n[:-5]))
        values = self.params(MANAGER, keys) if keys else []
        configured = {k[:-5]: v.string_value for k, v in zip(keys, values) if v.type == 4 and v.string_value}
        rows = {name: dict(name=name, typeName=kind, state='unloaded', claimedInterfaces=[], requiredInterfaces=[], interfacesKnown=False) for name, kind in configured.items()}
        for row in actual:
            rows[row.name] = dict(name=row.name, typeName=row.type, state=row.state,
                                 claimedInterfaces=list(row.claimed_interfaces),
                                 requiredInterfaces=list(getattr(row, 'required_command_interfaces', [])),
                                 interfacesKnown=hasattr(row, 'required_command_interfaces'))
        try:
            failures = json.loads((cache() / 'load-errors.json').read_text())
        except (OSError, ValueError):
            failures = {}
        for name, row in rows.items():
            if row['state'] in ('unloaded', 'unconfigured') and name in failures:
                row['loadError'] = str(failures[name])[:512]
        components = self.call(MANAGER + '/list_hardware_components', ListHardwareComponents).component
        hardware = [dict(name=c.name, state=c.state.label, plugin=c.class_type) for c in components]
        rate = self.params(MANAGER, ['update_rate'])[0]
        result = dict(available=True, controllers=sorted(rows.values(), key=lambda r: r['name']),
                      hardware=hardware, updateRate=rate.integer_value if rate.type == 2 else None,
                      manager=MANAGER, owned=owned_process() is not None)
        result['processIdentity'] = manager_processes()
        result['fingerprint'] = fingerprint(result)
        return result

    def load(self):
        from controller_manager_msgs.srv import LoadController, ConfigureController
        errors = []
        for row in self.snapshot()['controllers']:
            name = row['name']
            if row['state'] not in ('unloaded', 'unconfigured'):
                continue  # Existing active state is never reset.
            stage('startup', f'{name}: load + configure → inactive')
            try:
                if row['state'] == 'unloaded':
                    response = self.call(MANAGER + '/load_controller', LoadController, LoadController.Request(name=name))
                    if not response.ok:
                        errors.append(name + ': load failed'); continue
                response = self.call(MANAGER + '/configure_controller', ConfigureController, ConfigureController.Request(name=name))
                if not response.ok:
                    errors.append(name + ': configure failed')
            except TimeoutError:
                raise  # A service still in flight is not a known partial failure.
            except RuntimeError as error:
                errors.append(name + ': ' + str(error))
        root = cache(); root.mkdir(parents=True, exist_ok=True, mode=0o700)
        (root / 'load-errors.json').write_text(json.dumps({e.split(':', 1)[0]: e for e in errors}))
        return errors

    def fresh_hardware(self, topic, require_disabled=True):
        from microros_stm32h723_bridge.msg import HardwareStatus
        from rclpy.qos import qos_profile_sensor_data
        stamps = []
        def received(msg):
            stamp = msg.header.stamp.sec * 1000000000 + msg.header.stamp.nanosec
            if msg.fault_code != 0 or msg.mode not in (0, 1, 3) or (require_disabled and msg.mode != 3):
                stamps.clear(); return
            if not stamps or stamp > stamps[-1]:
                stamps.append(stamp)
        sub = self.node.create_subscription(HardwareStatus, topic, received, qos_profile_sensor_data)
        try:
            deadline = time.monotonic() + 4
            while time.monotonic() < deadline and len(stamps) < 3:
                self.rclpy.spin_once(self.node, timeout_sec=.1)
            if len(stamps) < 3:
                raise ValueError('Requires three fresh advancing fault-free HardwareStatus samples' + (' in DISABLE' if require_disabled else '; RETURN cannot be interrupted'))
        finally:
            self.node.destroy_subscription(sub)

    def fresh_mit(self, topic, disabled=False, require_v2=False):
        try:
            from microros_stm32h723_bridge.msg import MotorControlStatus
        except ImportError:
            if require_v2:
                raise ValueError("V2 status was observed but ROS message support is missing")
            return  # Only a session that has never observed V2 may use legacy proof.
        from rclpy.qos import qos_profile_sensor_data
        valid = []
        def received(msg):
            if (msg.protocol_version in (2, 3, 4) and msg.boot_id and not msg.switching
                    and (disabled or (msg.verified_joint_mask == 127 and list(msg.control_modes) == [1] * 7))
                    and msg.owner_source_id == 0 and msg.lease_id == 0 and msg.fault_code == 0
                    and (not disabled or (msg.disabled_verified and msg.mode == 3 and msg.enabled_joint_mask == 0))):
                valid.append(True)
        sub = self.node.create_subscription(MotorControlStatus, topic, received, qos_profile_sensor_data)
        try:
            deadline = time.monotonic() + 3
            while time.monotonic() < deadline and not valid:
                self.rclpy.spin_once(self.node, timeout_sec=.1)
            if not valid:
                raise ValueError('Restore all seven axes to verified MIT and release V2 ownership before activation')
        finally:
            self.node.destroy_subscription(sub)

    def switch(self, request):
        from controller_manager_msgs.srv import SwitchController, SetHardwareComponentState
        from lifecycle_msgs.msg import State
        before = self.snapshot()
        if before['fingerprint'] != request.get('expected'):
            raise ValueError('Controller/hardware state changed; refresh and confirm again')
        activate, deactivate = request['activate'], request['deactivate']
        switch_plan(before['controllers'], activate, deactivate)
        # A teaching-configured hardware cannot be converted into stiff control
        # through a generic controller operation. Exit through the preset workflow.
        description = self.params(MANAGER, ['robot_description'])[0].string_value
        import xml.etree.ElementTree as ET
        root = ET.fromstring(description)
        if any(p.attrib.get('name') == 'drag_teaching' and (p.text or '').strip().lower() == 'true' for p in root.iter('param')):
            raise ValueError('Exit drag teaching through the supported preset workflow first')
        if activate:
            self.fresh_mit(request['commandTopic'].rsplit('/', 1)[0] + '/motor_control_status', require_v2=request.get('requireV2', False))
            inactive = [h for h in before['hardware'] if h['state'] == 'inactive']
            if inactive:
                self.fresh_hardware(request['statusTopic'])
            else:
                self.fresh_hardware(request['statusTopic'], require_disabled=False)
            command_activation = any(r['name'] in activate and r['requiredInterfaces'] for r in before['controllers'])
            for hardware in inactive if command_activation else []:
                response = self.call(MANAGER + '/set_hardware_component_state', SetHardwareComponentState,
                    SetHardwareComponentState.Request(name=hardware['name'], target_state=State(id=3, label='active')))
                if not response.ok:
                    raise ValueError(hardware['name'] + ': hardware activation rejected; inspect actual state')
        response = self.call(MANAGER + '/switch_controller', SwitchController,
            SwitchController.Request(activate_controllers=activate, deactivate_controllers=deactivate, strictness=2, activate_asap=False), timeout=12)
        after = self.snapshot()
        states = {r['name']: r['state'] for r in after['controllers']}
        if not response.ok or any(states.get(n) != 'active' for n in activate) or any(states.get(n) != 'inactive' for n in deactivate):
            raise ValueError('Switch did not reach all requested states; inspect actual state')


def cache():
    return Path.home() / '.cache/robot-console/manager' / os.environ.get('ROS_DOMAIN_ID', '0')


def identity(pid):
    root = Path('/proc') / str(pid)
    return dict(pid=pid, start=root.joinpath('stat').read_text().split(') ', 1)[1].split()[19],
                exe=os.readlink(root / 'exe'), domain=os.environ.get('ROS_DOMAIN_ID', '0'))


def processes_for(suffix):
    result = []
    for entry in Path('/proc').iterdir():
        if not entry.name.isdigit():
            continue
        try:
            if not os.readlink(entry / 'exe').endswith(suffix):
                continue
            env = dict(item.split(b'=', 1) for item in (entry / 'environ').read_bytes().split(b'\0') if b'=' in item)
            if env.get(b'ROS_DOMAIN_ID', b'0').decode() == os.environ.get('ROS_DOMAIN_ID', '0'):
                result.append(identity(int(entry.name)))
        except (OSError, ValueError, IndexError):
            continue
    return sorted(result, key=lambda p:p['pid'])


def manager_processes():
    return processes_for('/controller_manager/ros2_control_node')


def owned_process(filename='process.json'):
    try:
        saved = json.loads((cache() / filename).read_text())
        return saved if identity(saved['pid']) == saved else None
    except (OSError, ValueError, KeyError, IndexError):
        return None


def stage(phase, message):
    print('ARM_STAGE|' + phase + '|' + message, flush=True)


def model_geometry(description):
    import xml.etree.ElementTree as ET
    root = ET.fromstring(description)
    if root.tag != 'robot' or not root.findall('link'):
        raise ValueError('Invalid robot_description model')
    # Controller-specific parameters do not change the rendered robot geometry.
    for child in root.findall('ros2_control'):
        root.remove(child)
    return ET.canonicalize(ET.tostring(root, encoding='unicode'), strip_text=True)


def feedback_parameters(description):
    import xml.etree.ElementTree as ET
    root = ET.fromstring(description)
    systems = [c for c in root.findall('ros2_control')
               if c.findtext('hardware/plugin') == 'microros_stm32h723_bridge/MicroRosSystem']
    if not systems:
        return None  # Mock/other hardware keeps its own feedback path.
    if len(systems) != 1:
        raise ValueError('Expected one MicroRosSystem for robot feedback')
    system = systems[0]
    params = {p.attrib['name']: p.text for p in system.findall('hardware/param')}
    include = any(j.get('name') == 'gripper_finger_left_joint' for j in system.findall('joint'))
    scale = float(params.get('gripper_position_scale', 'nan') if include else 1.)
    offset = float(params.get('gripper_position_offset', 'nan') if include else 0.)
    if not math.isfinite(scale) or abs(scale) < 1e-12 or not math.isfinite(offset):
        raise ValueError('Missing or invalid gripper calibration in Manager URDF')
    topic = params.get('state_topic', '/stm32/joint_states')
    if not topic or not topic.startswith('/') or not NAME.fullmatch(topic):
        raise ValueError('Invalid hardware state_topic in Manager URDF')
    return dict(use_sim_time=False, input_topic=topic, output_topic='/robot_feedback/joint_states',
                include_gripper=include, publish_tf_feedback=True,
                gripper_position_scale=scale, gripper_position_offset=offset)


def record_auxiliary(child, filename, executable):
    # A script can briefly be /usr/bin/env before exec; do not journal that
    # transient identity or later cleanup would mistake our child for external.
    expected = str(Path(executable).resolve())
    deadline = time.monotonic() + 2
    while time.monotonic() < deadline and child.poll() is None:
        saved = identity(child.pid)
        if saved['exe'] == expected:
            (cache() / filename).write_text(json.dumps(saved))
            return
        time.sleep(.01)
    raise RuntimeError('Auxiliary executable identity not confirmed: ' + str(child.pid))


def feedback_processes():
    # The relay is a Python executable, so /proc/exe points to Python.
    result = []
    for entry in Path('/proc').iterdir():
        if not entry.name.isdigit():
            continue
        try:
            args = (entry / 'cmdline').read_bytes().split(b'\0')
            env = dict(item.split(b'=', 1) for item in (entry / 'environ').read_bytes().split(b'\0') if b'=' in item)
            if (any(arg.endswith(b'/stm32_state_republisher.py') for arg in args)
                    and b'__node:=robot_feedback_republisher' in args
                    and env.get(b'ROS_DOMAIN_ID', b'0').decode() == os.environ.get('ROS_DOMAIN_ID', '0')):
                result.append(identity(int(entry.name)))
        except (OSError, ValueError, IndexError):
            continue
    return result


def ensure_feedback(ros, parameters):
    if ros.feedback_ready(parameters):
        return
    if owned_process('feedback-process.json') or feedback_processes():
        if ros.feedback_ready(parameters, timeout=5):
            return
        raise ValueError('Robot feedback process exists but is unavailable; inspect its log')
    from ament_index_python.packages import get_package_prefix
    import yaml
    executable = Path(get_package_prefix('microros_stm32h723_bridge')) / 'lib/microros_stm32h723_bridge/stm32_state_republisher.py'
    if not executable.is_file():
        raise ValueError('Installed ROS stack lacks stm32_state_republisher.py; update the stack')
    root = cache(); root.mkdir(parents=True, exist_ok=True, mode=0o700)
    params = root / 'feedback.yaml'
    params.write_text(yaml.safe_dump({'robot_feedback_republisher': {'ros__parameters': parameters}}))
    stage('startup', '启动只读反馈转发，独立提供机器人 TF')
    with (root / 'feedback.log').open('ab', buffering=0) as log:
        child = subprocess.Popen([sys.executable, str(executable), '--ros-args', '-r', '__node:=robot_feedback_republisher',
                                  '--params-file', str(params)],
                                 stdin=subprocess.DEVNULL, stdout=log, stderr=log, start_new_session=True)
    record_auxiliary(child, 'feedback-process.json', sys.executable)
    if not ros.feedback_ready(parameters, timeout=5) or child.poll() is not None:
        raise RuntimeError('Robot feedback startup unconfirmed; inspect ' + str(root / 'feedback.log'))


def owned_rsp_uses_feedback(saved):
    try:
        args = Path('/proc', str(saved['pid']), 'cmdline').read_bytes().split(b'\0')
        return b'/joint_states:=/robot_feedback/tf_joint_states' in args
    except OSError:
        return False


def ensure_state_publisher(ros, description):
    model_geometry(description)
    feedback = feedback_parameters(description)
    ready = ros.description_ready(description)  # Reject incompatible/duplicate URDF before mutations.
    owned = owned_process('state-publisher-process.json') if feedback else None
    if owned and not owned_rsp_uses_feedback(owned):
        snapshot = ros.snapshot()
        if any(r['state'] == 'active' and r['claimedInterfaces'] for r in snapshot['controllers']):
            raise ValueError('Stop command Controllers before upgrading owned TF feedback')
        ensure_feedback(ros, feedback)
        stop_state_publisher()  # Only this application's exact legacy RSP, never Manager/hardware.
        ready = False
    elif feedback:
        ensure_feedback(ros, feedback)
    if ready:
        stage('startup', '复用现有 /robot_description 发布者，URDF 已核验')
        return
    # The shared arm-mode lock serializes our starts. An existing but not yet
    # discovered/remapped process must never trigger a second local publisher.
    if processes_for('/robot_state_publisher/robot_state_publisher'):
        if ros.description_ready(description, timeout=5):
            return
        raise ValueError('robot_state_publisher process exists but /robot_description is unavailable; inspect its remapping/log')
    from ament_index_python.packages import get_package_prefix
    import yaml
    root = cache(); root.mkdir(parents=True, exist_ok=True, mode=0o700)
    params = root / 'state-publisher.yaml'
    params.write_text(yaml.safe_dump({'robot_state_publisher': {'ros__parameters': {
        'robot_description': description, 'use_sim_time': False, 'ignore_timestamp': bool(feedback)}}}))
    executable = Path(get_package_prefix('robot_state_publisher')) / 'lib/robot_state_publisher/robot_state_publisher'
    stage('startup', '启动 robot_state_publisher，等待 /robot_description')
    with (root / 'state-publisher.log').open('ab', buffering=0) as log:
        child = subprocess.Popen([str(executable), '--ros-args', '--params-file', str(params)] +
            (['-r', '/joint_states:=/robot_feedback/tf_joint_states'] if feedback else []),
            stdin=subprocess.DEVNULL, stdout=log, stderr=log, start_new_session=True)
    record_auxiliary(child, 'state-publisher-process.json', executable)
    if not ros.description_ready(description, timeout=5):
        raise RuntimeError('robot_state_publisher did not publish URDF; see ' + str(root / 'state-publisher.log'))
    if child.poll() is not None:
        raise RuntimeError('robot_state_publisher exited during startup; inspect its log')


def stop_state_publisher():
    stop_owned_auxiliary('state-publisher-process.json')


def stop_owned_auxiliary(filename):
    saved = owned_process(filename)
    if not saved:
        return  # Reused external publishers are never stopped.
    fd = os.pidfd_open(saved['pid'])
    try:
        if owned_process(filename) != saved:
            raise ValueError('robot_state_publisher process identity changed')
        signal.pidfd_send_signal(fd, signal.SIGINT)
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline and owned_process(filename):
            time.sleep(.1)
        if owned_process(filename):
            raise RuntimeError('Owned auxiliary stop unconfirmed: ' + filename)
    finally:
        os.close(fd)


def start_manager(ros):
    if ros.snapshot()['available']:
        ensure_state_publisher(ros, ros.params(MANAGER, ['robot_description'])[0].string_value)
        return  # Preserve the Manager and all hardware/controller states.
    if manager_processes():
        raise ValueError('A Manager process exists in this domain but service is unavailable; inspect its log before starting another')
    from ament_index_python.packages import get_package_share_directory, get_package_prefix
    import yaml
    import xml.etree.ElementTree as ET
    share = Path(get_package_share_directory('microros_stm32h723_bridge'))
    config = share / 'config/arm_controllers.yaml'
    description = subprocess.check_output(['xacro', str(share / 'urdf/rebotarm.arm.micro_ros.xacro'), 'enable_gripper:=true'], text=True, timeout=10)
    hardware = [c.attrib['name'] for c in ET.fromstring(description).findall('ros2_control')]
    if not hardware:
        raise ValueError('Robot description contains no ros2_control hardware')
    ensure_state_publisher(ros, description)
    params = yaml.safe_load(config.read_text())
    manager = params['controller_manager']['ros__parameters']
    manager['robot_description'] = description
    manager['hardware_components_initial_state'] = {'inactive': hardware}
    root = cache(); root.mkdir(parents=True, exist_ok=True, mode=0o700)
    (root / 'parameters.yaml').write_text(yaml.safe_dump(params))
    executable = Path(get_package_prefix('controller_manager')) / 'lib/controller_manager/ros2_control_node'
    with (root / 'manager.log').open('ab', buffering=0) as log:
        process = subprocess.Popen([str(executable), '--ros-args', '--params-file', str(root / 'parameters.yaml')], stdin=subprocess.DEVNULL, stdout=log, stderr=log, start_new_session=True)
    (root / 'process.json').write_text(json.dumps(identity(process.pid)))
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise RuntimeError('Manager exited; see ' + str(root / 'manager.log'))
        if ros.snapshot()['available']:
            return
        time.sleep(.2)
    raise TimeoutError('Manager startup result unknown; inspect process before retry')


def stop_manager(ros, request):
    snapshot = ros.snapshot()
    if snapshot['fingerprint'] != request.get('expected'):
        raise ValueError('Manager changed; refresh and confirm again')
    if any(r['state'] == 'active' for r in snapshot['controllers']):
        raise ValueError('Deactivate all Controllers before stopping Manager')
    saved = owned_process()
    if not saved:
        raise ValueError('Manager is externally owned; only its original launcher may stop it')
    ros.fresh_hardware(request['statusTopic'])
    ros.fresh_mit(request['commandTopic'].rsplit('/', 1)[0] + '/motor_control_status', disabled=True, require_v2=request.get('requireV2', False))
    fd = os.pidfd_open(saved['pid'])
    try:
        if owned_process() != saved:
            raise ValueError('Manager process identity changed')
        signal.pidfd_send_signal(fd, signal.SIGINT)
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline and owned_process():
            time.sleep(.1)
        if owned_process() or ros.snapshot()['available']:
            raise RuntimeError('Manager stop unconfirmed')
        stop_state_publisher()
        stop_owned_auxiliary('feedback-process.json')
    finally:
        os.close(fd)


def operation_receipt(action, errors, after):
    receipt = dict(action=action, ok=not errors, fingerprint=after['fingerprint'], message='; '.join(errors)[:400])
    while len(json.dumps(receipt, ensure_ascii=True)) > 900:
        receipt['message'] = receipt['message'][:-1]
    return receipt


def execute_request(ros, request):
    action = request['action']
    if action not in ('snapshot', 'start', 'load', 'switch', 'stop'):
        raise ValueError('Unsupported manager operation')
    if action == 'snapshot':
        print(json.dumps(ros.snapshot())); return
    import fcntl
    root = Path.home() / '.cache/robot-console'; root.mkdir(parents=True, exist_ok=True, mode=0o700)
    with (root / 'arm-mode.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        errors = []
        try:
            if action in ('start', 'load'):
                start_manager(ros)
                errors = ros.load()
            elif action == 'switch':
                ros.switch(request)
            elif action == 'stop':
                stop_manager(ros, request)
        except ValueError as error:
            errors = [str(error)]
        after = ros.snapshot()
        # Known partial load failures are terminal; timeouts/errors above are not.
        receipt = operation_receipt(action, errors, after)
        print('ROBOT_CONSOLE_MANAGER_RECEIPT=' + json.dumps(receipt), flush=True)


def main():
    ros = Ros()
    try:
        request = json.loads(sys.argv[1])
        if request == {'action': 'observe'}:
            observe(ros)
        else:
            execute_request(ros, request)
    finally:
        ros.close()


def observe(ros):
    """Read-only SSH worker. EOF ends it; no mutation dispatch is reachable."""
    cold = True
    while True:  # Connection-owned SSH stdin: wait through idle gaps, exit on EOF.
        line = sys.stdin.readline(256)
        if not line:
            return
        request = json.loads(line)
        if (not line.endswith('\n') or set(request) != {'id'}
                or type(request['id']) is not int or not 0 <= request['id'] < 2**53):
            raise ValueError('Invalid read-only observation request')
        for attempt in range(2 if cold else 1):
            try:
                response = dict(id=request['id'], snapshot=ros.snapshot())
                break
            except ReadOnlyQueryError as error:
                response = dict(id=request['id'], error=str(error))
                if cold and attempt == 0:
                    continue  # Recheck once while initial DDS reply endpoints converge.
                break
            except Exception as error:
                response = dict(id=request['id'], error=str(error))
                break
        cold = False
        print(json.dumps(response), flush=True)


if __name__ == '__main__':
    try:
        main()
    except ReadOnlyQueryError as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)

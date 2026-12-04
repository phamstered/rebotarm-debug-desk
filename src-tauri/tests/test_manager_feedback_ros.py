"""Read-only TF regression with synthetic feedback in an isolated ROS domain.
ROS_DOMAIN_ID=199 python3 test_manager_feedback_ros.py /path/to/manager_remote.py
Never starts a controller or publishes a motor command.
"""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import xml.etree.ElementTree as ET


def main():
    if not 180 <= int(os.environ.get('ROS_DOMAIN_ID', '0')) <= 210:
        raise SystemExit('An isolated ROS_DOMAIN_ID (180..210) is required')
    spec = importlib.util.spec_from_file_location('manager_remote', sys.argv[1])
    m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
    from ament_index_python.packages import get_package_share_directory
    from sensor_msgs.msg import JointState
    from rclpy.qos import qos_profile_sensor_data
    from tf2_ros import Buffer, TransformListener
    ros = m.Ros()
    if m.manager_processes() or m.feedback_processes() or m.processes_for('/robot_state_publisher/robot_state_publisher'):
        raise SystemExit('Domain has existing robot processes; refusing to test')
    share = Path(get_package_share_directory('microros_stm32h723_bridge'))
    description = subprocess.check_output(['xacro',str(share/'urdf/rebotarm.arm.micro_ros.xacro'),'enable_gripper:=true'],text=True)
    model = ET.fromstring(description)
    for c in model.findall('ros2_control'): model.remove(c)
    legacy = ET.tostring(model,encoding='unicode')
    with tempfile.TemporaryDirectory(prefix='manager-feedback-test-') as folder:
        m.cache = lambda: Path(folder)
        try:
            # Reproduce the old Manager's RSP: no broadcaster or /joint_states.
            m.ensure_state_publisher(ros, legacy)
            previous = m.owned_process('state-publisher-process.json')
            m.ensure_state_publisher(ros, description)
            current = m.owned_process('state-publisher-process.json')
            relay = m.owned_process('feedback-process.json')
            assert previous != current and relay and m.owned_rsp_uses_feedback(current)
            m.ensure_state_publisher(ros, description)
            assert m.owned_process('state-publisher-process.json') == current
            assert m.owned_process('feedback-process.json') == relay
            buffer = Buffer(); listener = TransformListener(buffer, ros.node)
            observed = []
            sub = ros.node.create_subscription(JointState, '/robot_feedback/tf_joint_states', observed.append, qos_profile_sensor_data)
            pub = ros.node.create_publisher(JointState, '/stm32/joint_states', qos_profile_sensor_data)
            def feed(seconds, future=False):
                end = time.monotonic()+seconds
                while time.monotonic()<end:
                    msg=JointState();msg.header.stamp=ros.node.get_clock().now().to_msg()
                    if future: msg.header.stamp.sec += 60
                    msg.name=[f'joint{i}' for i in range(1,7)]+['gripper_finger_left_joint']
                    msg.position=[.1]*6+[.5];msg.velocity=[0.]*7;msg.effort=[0.]*7
                    pub.publish(msg);ros.rclpy.spin_once(ros.node,timeout_sec=.01);time.sleep(.01)
            feed(3)
            assert observed, 'Guarded feedback did not arrive'
            expected=m.feedback_parameters(description)
            assert abs(observed[-1].position[-1]-(.5*expected['gripper_position_scale']+expected['gripper_position_offset']))<1e-9
            transform=buffer.lookup_transform('base_link','camera_link',ros.rclpy.time.Time())
            assert transform.header.stamp.sec>0
            feed(.3, future=True); baseline=len(observed)
            feed(.6, future=True)
            assert len(observed)==baseline, 'Invalid-time input was republished'
            feed(1)
            assert len(observed)>baseline, 'Valid feedback did not recover'
            assert not m.manager_processes()
            assert not ros.node.get_publishers_info_by_topic('/stm32/joint_commands')
            assert not ros.node.get_publishers_info_by_topic('/stm32/joint_commands_v2')
            ros.node.destroy_publisher(pub);ros.node.destroy_subscription(sub)
            print(json.dumps(dict(result='passed',legacyMigration=True,idempotent=True,tf='base_link <- camera_link',gripper='calibrated',invalidTime='rejected',motorCommands=0)))
        finally:
            m.stop_state_publisher();m.stop_owned_auxiliary('feedback-process.json')
            assert not m.owned_process('state-publisher-process.json')
            assert not m.owned_process('feedback-process.json')
    ros.node.destroy_node();ros.rclpy.shutdown()


if __name__ == '__main__': main()

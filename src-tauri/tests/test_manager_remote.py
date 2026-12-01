import json
import importlib.util
from pathlib import Path
import unittest
from types import SimpleNamespace as Obj
from unittest.mock import patch, Mock

spec = importlib.util.spec_from_file_location('manager_remote', Path(__file__).parents[1] / 'src/manager_remote.py')
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)


def row(name, state='inactive', interfaces=('joint1/position',)):
    return dict(name=name, typeName='example/Controller', state=state, requiredInterfaces=list(interfaces), claimedInterfaces=list(interfaces) if state=='active' else [], interfacesKnown=True)


class ManagerTests(unittest.TestCase):
    def test_unicode_failure_receipt_stays_within_journal_limit(self):
        receipt=m.operation_receipt('load',['配置失败'*500],{'fingerprint':'a'*64})
        self.assertFalse(receipt['ok'])
        self.assertLessEqual(len(json.dumps(receipt,ensure_ascii=True)),900)
        self.assertTrue(receipt['message'])

    def test_internal_conflicts_and_unconfirmed_preemption_are_rejected(self):
        rows = [row('a'), row('b'), row('old', 'active')]
        with self.assertRaisesRegex(ValueError, 'conflicts'):
            m.switch_plan(rows, ['a', 'b'], ['old'])
        with self.assertRaisesRegex(ValueError, 'Explicitly confirm'):
            m.switch_plan(rows, ['a'], [])
        m.switch_plan(rows, ['a'], ['old'])

    def test_state_only_broadcaster_and_independent_effort_can_coexist(self):
        rows=[row('position'),row('effort',interfaces=('joint1/effort',)),row('state',interfaces=())]
        m.switch_plan(rows,['position','effort','state'],[])

    def test_unknown_metadata_and_unconfigured_are_not_activatable(self):
        for state,known in [('unloaded',True),('unconfigured',True),('inactive',False)]:
            r=row('a',state); r['interfacesKnown']=known
            with self.assertRaises(ValueError):m.switch_plan([r],['a'],[])
        with self.assertRaises(ValueError):m.switch_plan([row('a')],['a'],['a'])

    def test_fingerprint_ignores_ui_and_rate_but_detects_ownership_and_state_changes(self):
        s=dict(available=True,controllers=[row('a')],hardware=[dict(name='hw',state='inactive')])
        original=m.fingerprint(s)
        self.assertEqual(original,m.fingerprint(dict(s,owned=True,updateRate=100)))
        s['hardware'][0]['state']='active';self.assertNotEqual(original,m.fingerprint(s))
        s['hardware'][0]['state']='inactive';s['controllers'][0]['requiredInterfaces']=['joint2/position'];self.assertNotEqual(original,m.fingerprint(s))

    def test_start_preserves_existing_manager_without_spawning(self):
        ros=Obj(snapshot=lambda:dict(available=True), params=lambda *_:[Obj(string_value='<robot/>')])
        with patch.object(m.subprocess,'Popen') as spawn, patch.object(m,'ensure_state_publisher') as ensure:
            m.start_manager(ros)
            spawn.assert_not_called()
            ensure.assert_called_once_with(ros, '<robot/>')

    def test_geometry_comparison_ignores_control_parameters_but_not_limits(self):
        a='<robot name="arm"><link name="base"/><joint name="j"><limit lower="-1" upper="1"/></joint></robot>'
        b=a.replace('</robot>', '<ros2_control name="hw"><param name="drag">true</param></ros2_control></robot>')
        self.assertEqual(m.model_geometry(a), m.model_geometry(b))
        self.assertNotEqual(m.model_geometry(a),m.model_geometry(a.replace('upper="1"','upper="2"')))
        with self.assertRaises(ValueError):m.model_geometry('<robot/>')

    def test_existing_publisher_reused_without_spawn_or_process_mutation(self):
        ros=Obj(description_ready=Mock(return_value=True))
        with patch.object(m.subprocess,'Popen') as spawn, patch.object(m,'processes_for') as scan:
            m.ensure_state_publisher(ros, '<robot><link name="base"/></robot>')
            spawn.assert_not_called(); scan.assert_not_called()

    def test_discovery_delay_and_remapped_live_process_never_spawn_duplicate(self):
        for ready in (True,False):
            ros=Obj(description_ready=Mock(side_effect=[False,ready]))
            with patch.object(m,'processes_for',return_value=[{'pid':123}]), patch.object(m.subprocess,'Popen') as spawn:
                if ready:m.ensure_state_publisher(ros,'<robot><link name="base"/></robot>')
                else:
                    with self.assertRaisesRegex(ValueError,'process exists'):
                        m.ensure_state_publisher(ros,'<robot><link name="base"/></robot>')
                spawn.assert_not_called()

    def test_conflicting_publisher_never_spawns(self):
        ros=Obj(description_ready=Mock(side_effect=ValueError('Multiple publishers')))
        with patch.object(m.subprocess,'Popen') as spawn:
            with self.assertRaisesRegex(ValueError,'Multiple'):
                m.ensure_state_publisher(ros,'<robot><link name="base"/></robot>')
            spawn.assert_not_called()

    def test_external_state_publisher_is_not_stopped(self):
        with patch.object(m,'owned_process',return_value=None), patch.object(m.os,'pidfd_open',create=True) as opening:
            m.stop_state_publisher(); opening.assert_not_called()

    def test_stop_requires_exact_owned_process_and_no_active_controllers(self):
        s=dict(available=True,controllers=[row('a','active')],hardware=[])
        s['fingerprint']=m.fingerprint(s)
        with self.assertRaisesRegex(ValueError,'Deactivate'):
            m.stop_manager(Obj(snapshot=lambda:s),dict(expected=s['fingerprint']))



MICRO = '<robot><link name="base"/><ros2_control name="hw"><hardware><plugin>microros_stm32h723_bridge/MicroRosSystem</plugin><param name="state_topic">/stm32/joint_states</param><param name="gripper_position_scale">-0.008</param><param name="gripper_position_offset">0.004</param></hardware><joint name="gripper_finger_left_joint"/></ros2_control></robot>'

class FeedbackTests(unittest.TestCase):
    def test_model_calibration_and_missing_gripper(self):
        p = m.feedback_parameters(MICRO)
        self.assertEqual((p['gripper_position_scale'], p['gripper_position_offset']), (-.008, .004))
        self.assertTrue(p['publish_tf_feedback']); self.assertTrue(p['include_gripper'])
        self.assertEqual(p['output_topic'], '/robot_feedback/joint_states')
        p = m.feedback_parameters(MICRO.replace('<joint name="gripper_finger_left_joint"/>', ''))
        self.assertFalse(p['include_gripper']); self.assertEqual(p['gripper_position_scale'], 1.)
        self.assertIsNone(m.feedback_parameters('<robot/>'))

    def test_invalid_calibration_fails_before_process_changes(self):
        for replacement in ('nan', 'inf', '0', '1e-15'):
            with self.assertRaisesRegex(ValueError, 'calibration'):
                m.feedback_parameters(MICRO.replace('-0.008', replacement))
        with self.assertRaisesRegex(ValueError, 'calibration'):
            m.feedback_parameters(MICRO.replace('<param name="gripper_position_scale">-0.008</param>', ''))

    def test_live_compatible_relay_is_reused(self):
        ros=Obj(feedback_ready=Mock(return_value=True))
        with patch.object(m.subprocess,'Popen') as spawn:
            m.ensure_feedback(ros, m.feedback_parameters(MICRO)); spawn.assert_not_called()

    def test_incompatible_relay_is_preserved_and_rejected(self):
        ros=Obj(feedback_ready=Mock(side_effect=ValueError('calibration differs')))
        with patch.object(m.subprocess,'Popen') as spawn:
            with self.assertRaisesRegex(ValueError,'calibration'):
                m.ensure_feedback(ros, m.feedback_parameters(MICRO))
            spawn.assert_not_called()

    def test_discovery_delay_never_duplicates_owned_relay(self):
        ros=Obj(feedback_ready=Mock(side_effect=[False,False]))
        with patch.object(m,'owned_process',return_value={'pid':12}), patch.object(m.subprocess,'Popen') as spawn:
            with self.assertRaisesRegex(ValueError,'process exists'):
                m.ensure_feedback(ros, m.feedback_parameters(MICRO))
            spawn.assert_not_called()

    def test_external_rsp_kept_and_relay_ensured(self):
        ros=Obj(description_ready=Mock(return_value=True))
        with patch.object(m,'owned_process',return_value=None), patch.object(m,'ensure_feedback') as relay, patch.object(m,'stop_state_publisher') as stop, patch.object(m.subprocess,'Popen') as spawn:
            m.ensure_state_publisher(ros,MICRO)
            relay.assert_called_once();stop.assert_not_called();spawn.assert_not_called()

    def test_active_commands_prevent_legacy_rsp_migration(self):
        ros=Obj(description_ready=Mock(return_value=True),snapshot=lambda:dict(controllers=[row('moving','active')]))
        with patch.object(m,'owned_process',return_value={'pid':12}), patch.object(m,'owned_rsp_uses_feedback',return_value=False), patch.object(m,'ensure_feedback') as relay, patch.object(m,'stop_state_publisher') as stop:
            with self.assertRaisesRegex(ValueError,'Stop command Controllers'):
                m.ensure_state_publisher(ros,MICRO)
            relay.assert_not_called();stop.assert_not_called()

    def test_auxiliary_journal_waits_for_final_executable_identity(self):
        import tempfile
        with tempfile.TemporaryDirectory() as folder:
            child=Obj(pid=12,poll=lambda:None)
            expected=str(Path('/usr/bin/python3').resolve())
            final=dict(pid=12,start='123',exe=expected,domain='199')
            with patch.object(m,'cache',return_value=Path(folder)), patch.object(m,'identity',side_effect=[dict(final,exe='/usr/bin/env'),final]), patch.object(m.time,'sleep'):
                m.record_auxiliary(child,'feedback-process.json','/usr/bin/python3')
            self.assertEqual(json.loads((Path(folder)/'feedback-process.json').read_text()),final)

    def test_feedback_readiness_checks_both_topics_and_calibration(self):
        ros=m.Ros.__new__(m.Ros)
        endpoint=Obj(node_name='robot_feedback_republisher',node_namespace='/')
        ros.node=Obj(get_publishers_info_by_topic=Mock(return_value=[endpoint]))
        ros.rclpy=Obj(spin_once=lambda *a,**k:None)
        expected={'include_gripper':True,'gripper_position_scale':-.008,'output_topic':'/robot_feedback/joint_states'}
        def value(v):
            return Obj(type=1 if isinstance(v,bool) else 3 if isinstance(v,float) else 4, bool_value=v, double_value=v, string_value=v)
        ros.params=Mock(return_value=[value(v) for v in expected.values()])
        self.assertTrue(ros.feedback_ready(expected))
        ros.params.return_value[1]=value(.008)
        with self.assertRaisesRegex(ValueError,'calibration/topics differ'):ros.feedback_ready(expected)
        ros.node.get_publishers_info_by_topic.return_value=[endpoint,endpoint]
        with self.assertRaisesRegex(ValueError,'Multiple'):ros.feedback_ready(expected)

if __name__=='__main__':unittest.main()

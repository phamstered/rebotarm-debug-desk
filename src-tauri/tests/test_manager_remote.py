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



class QueryTests(unittest.TestCase):
    def make_ros(self, outcomes):
        now = [0.0]
        class Future:
            def __init__(self, value): self.value=value; self.canceled=False
            def done(self): return self.value is not None or self.canceled
            def result(self): return self.value
            def cancel(self): self.canceled=True
        client=Mock()
        client.wait_for_service.return_value=True
        client.call_async.side_effect=lambda request: Future(outcomes.pop(0))
        ros=m.Ros.__new__(m.Ros);ros.read_clients={};ros.node=Mock()
        ros.node.create_client.return_value=client
        def spin(node,future,timeout_sec): now[0] += .01 if future.done() else timeout_sec
        ros.rclpy=Obj(spin_until_future_complete=Mock(side_effect=spin))
        return ros,client,now

    def test_lost_read_response_retries_on_same_client_within_original_deadline(self):
        ros,client,now=self.make_ros([None,Obj(controller=[]),Obj(controller=[])])
        kind=type('ListControllers',(),{'Request':Mock(return_value=Obj())})
        with patch.object(m.time,'monotonic',side_effect=lambda:now[0]):
            self.assertEqual(ros.call(m.MANAGER+'/list_controllers',kind).controller,[])
            ros.call(m.MANAGER+'/list_controllers',kind)
        self.assertLessEqual(now[0],5)
        self.assertEqual(client.call_async.call_count,3)
        ros.node.create_client.assert_called_once()
        client.remove_pending_request.assert_called_once()
        self.assertTrue(client.remove_pending_request.call_args.args[0].canceled)
        ros.node.destroy_client.assert_not_called()

    def test_exhausted_read_is_unknown_state_not_an_unknown_mutation(self):
        ros,client,now=self.make_ros([None,None])
        kind=type('ListControllers',(),{'Request':Mock(return_value=Obj())})
        with patch.object(m.time,'monotonic',side_effect=lambda:now[0]):
            with self.assertRaisesRegex(m.ReadOnlyQueryError,'只读状态查询超时'):
                ros.call(m.MANAGER+'/list_controllers',kind)
        self.assertEqual(now[0],5)
        self.assertEqual(client.call_async.call_count,2)
        self.assertEqual(client.remove_pending_request.call_count,2)

    def test_mutations_or_mismatched_service_types_never_replay(self):
        for service,name in [('switch_controller','SwitchController'),('load_controller','LoadController'),
                             ('configure_controller','ConfigureController'),('list_controllers','SwitchController'),
                             ('set_hardware_component_state','SetHardwareComponentState')]:
            ros,client,now=self.make_ros([None])
            kind=type(name,(),{'Request':Mock(return_value=Obj())})
            with self.assertRaisesRegex(TimeoutError,'result unknown; do not retry'):
                ros.call(m.MANAGER+'/'+service,kind)
            client.call_async.assert_called_once()
            ros.node.destroy_client.assert_called_once_with(client)

    def test_cold_start_recheck_is_bounded_and_not_repeated_on_later_queries(self):
        import io
        ros=Obj(snapshot=Mock(side_effect=m.ReadOnlyQueryError('unavailable')))
        stream=io.StringIO('{"id":1}\n{"id":2}\n');output=io.StringIO()
        with patch.object(m.sys,'stdin',stream),patch.object(m.sys,'stdout',output),patch.object(m.select,'select',return_value=([stream],[],[])):
            m.observe(ros)
        self.assertEqual(ros.snapshot.call_count,3)
        self.assertEqual([json.loads(s) for s in output.getvalue().splitlines()],
                         [{'id':1,'error':'unavailable'},{'id':2,'error':'unavailable'}])

    def test_read_worker_only_accepts_ids_and_keeps_read_errors_recoverable(self):
        import io
        ros=Obj(snapshot=Mock(side_effect=[m.ReadOnlyQueryError('cold'),{'available':True},m.ReadOnlyQueryError('timeout')]))
        stream=io.StringIO('{"id":1}\n{"id":2}\n')
        output=io.StringIO()
        with patch.object(m.sys,'stdin',stream),patch.object(m.sys,'stdout',output),patch.object(m.select,'select',return_value=([stream],[],[])):
            m.observe(ros)
        self.assertEqual([json.loads(s) for s in output.getvalue().splitlines()],
                         [{'id':1,'snapshot':{'available':True}},{'id':2,'error':'timeout'}])
        self.assertEqual(ros.snapshot.call_count,3)
        for value in [{'id':1,'action':'stop'},{'action':'load'},{'id':True},{'id':-1}]:
            stream=io.StringIO(json.dumps(value)+'\n');ros.snapshot.reset_mock()
            with patch.object(m.sys,'stdin',stream),patch.object(m.select,'select',return_value=([stream],[],[])):
                with self.assertRaises(ValueError):m.observe(ros)
            ros.snapshot.assert_not_called()

if __name__=='__main__':unittest.main()

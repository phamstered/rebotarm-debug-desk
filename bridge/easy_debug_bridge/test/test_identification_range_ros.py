#!/usr/bin/env python3
"""Identification v2 uses the ordinary managed seven-axis profile, never arbitrary paths."""
import sys

from test_gravity_task_ros import fixture, preview, submit, status, wait_for


def main(binary):
    with fixture(binary, 188) as (robot, ws, observer):
        def rejected(reply):
            assert reply['op'] == 'error', reply

        def accepted(kind='gravity', **opts):
            reply = preview(ws, kind, **opts)
            assert reply['op'] == 'identification_server', reply
            value = reply['state']
            assert value['kind'] == kind and value['settings'] == robot.previews[-1]
            assert all(value['settings'][key] == arg for key, arg in opts.items())
            return value['preview_id']

        def drive(mode):
            robot.configure_mode(mode)
            robot.runtime.update(first_mit_ack=mode == 'MIT', first_pos_vel_ack=mode == 'POS_VEL')

            def verified():
                state = ws.request('position_motion_observe')['trajectory_drive']
                return state['ready'] and state['drive_mode'] == mode
            wait_for(verified)
            wait_for(lambda: ws.request('controllers_info')['fresh'])
            wait_for(lambda: preview(ws, drive=mode)['op'] == 'identification_server')

        for kind in ('gravity', 'friction'):
            for op in ('start_server', 'get_status', 'stop_server'):
                reply = ws.request('identification_server', kind=kind, operation=op)
                assert reply['operation'] == op and not reply['bridge_busy'], reply
                rejected(ws.request('identification_server', kind=kind, operation=op, settings={}))
        rejected(ws.request('identification_server', kind='gravity', operation='apply'))
        rejected(ws.request('gravity_id_send_goal', command_id='obsolete'))
        rejected(preview(ws, 'unknown'))
        for opts in (
                dict(sampling_policy=None), dict(sampling_policy='auto'),
                dict(sampling_policy='measured_j123', relax_j13=True),
                dict(sampling_policy='measured_j123', profile='wide'),
                dict(tolerance_by_joint_rad=[.1]*6),
                dict(pose_count=18), dict(pose_count=12.5), dict(joint_mask=1), dict(joint_mask=63),
                dict(profile='wide', relax_j13=True), dict(drive='POS_VEL'), dict(speed=2.001),
                dict(sampling_policy='pos_vel_plateau', settle_s=.3, window_s=.2),
                dict(timeout_ms=251), dict(max_effort_nm=29), dict(profile='triple'),
                dict(target=[0.]*6), dict(poses=[]), dict(kp=30), dict(integral_limit=3),
                dict(beta=[1.]*10), dict(relax_j13='yes'), dict(window_s=0), dict(settle_s=0)):
            rejected(preview(ws, **opts))
        for opts in (dict(sampling_policy='measured_j123'),
                     dict(axis=0), dict(axis=7), dict(axis=2.5), dict(drive='POS_VEL'),
                     dict(start=0), dict(speeds=[.08, .16]), dict(profile='triple_positive')):
            rejected(preview(ws, 'friction', **opts))
        assert not robot.previews and not robot.goals
        # A syntactically valid request reaches the manager, but a reply
        # without the continuous start guard must never produce a usable token.
        robot.old_preview = True

        def old_reply():
            # DDS discovery can still reject the request before it reaches
            # the peer. Check the very first reply from the legacy peer.
            reply = preview(ws)
            rejected(reply)
            return reply if robot.previews else None

        old = wait_for(old_reply)
        assert '连续静稳' in old['message'] and len(robot.previews) == 1 and not robot.goals, old
        rejected(submit(ws, 'legacy', robot.last_preview_id))
        assert not robot.goals
        assert ws.request('identification_server', kind='gravity', operation='get_status')['op'] == 'identification_server'
        robot.old_preview = False
        accepted(speed=.5)
        accepted(speed=2.)
        for count in (12, 24):
            accepted(pose_count=count, sampling_policy='measured_j123')
            for profile in ('standard', 'wide'):
                accepted(profile=profile, pose_count=count, relax_j13=profile == 'standard')
        for profile in ('standard', 'wide', 'triple'):
            accepted('friction', profile=profile, axis=6)
        initial = accepted()
        token = accepted(pose_count=24)
        rejected(submit(ws, 'superseded', initial))
        rejected(submit(ws, 'wrongkind', token, 'friction'))
        rejected(submit(observer, 'stolen', token))
        for overrides in (dict(confirmation=''), dict(settings={}), dict(poses=[]),
                          dict(preview_id='bad'), dict(trajectory_points=[])):
            args = dict(kind='gravity', command_id='invalid', confirmation='ARMED', preview_id=token)
            args.update(overrides)
            rejected(ws.request('identification_send_goal', **args))
        ws.request('identification_server', operation='stop_server', kind='gravity')
        rejected(submit(ws, 'stale', token))
        robot.bad_claim = True
        wait_for(lambda: preview(ws)['op'] == 'error')
        robot.bad_claim = False
        wait_for(lambda: preview(ws)['op'] == 'identification_server')
        robot.runtime.update(identification_locked=True)
        wait_for(lambda: preview(ws)['op'] == 'error')
        robot.runtime.update(identification_locked=False)
        wait_for(lambda: preview(ws)['op'] == 'identification_server')
        token = accepted()
        robot.motor.reject_code = 1
        wait_for(lambda: preview(ws)['op'] == 'error')
        robot.motor.reject_code = 0
        drive('POS_VEL')
        rejected(submit(ws, 'changed', token))
        rejected(preview(ws, 'friction'))
        rejected(preview(ws, drive='POS_VEL', sampling_policy='measured_j123'))
        rejected(preview(ws, drive='POS_VEL', relax_j13=True))
        rejected(preview(ws, drive='POS_VEL', speed=1.001))
        rejected(preview(ws, drive='POS_VEL', sampling_policy='pos_vel_plateau', settle_s=.29, window_s=.2))
        accepted(drive='POS_VEL', speed=.2, sampling_policy='pos_vel_plateau', settle_s=.3, window_s=.2)
        rejected(preview(ws))
        assert not robot.goals and not robot.trajectories
        robot.finish = True
        robot.speed = 0.
        for count in (12, 24):
            token = accepted(drive='POS_VEL', pose_count=count)
            command = 'pos-' + str(count)
            assert submit(ws, command, token)['accepted']
            wait_for(lambda: status(observer, command)['terminal'])
            row = status(ws, command)['result']
            assert row['success'] and row['stop_verified'] and row['report']['command_id'] == command, row
            rejected(submit(ws, 'again', token))
        drive('MIT')
        token = accepted('friction', profile='triple', axis=2)
        assert submit(ws, 'friction', token, 'friction')['accepted']
        wait_for(lambda: status(ws, 'friction')['terminal'])
        assert [g.kind for g in robot.goals] == ['gravity', 'gravity', 'friction']
        assert not robot.trajectories
        print('PASS typed preview, 12/24, provenance, admission, drive, invalidation, action-only routing')


if __name__ == '__main__':
    main(sys.argv[1])

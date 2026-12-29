#!/usr/bin/env python3
"""Real WebSocket -> C++ Gateway -> Runtime, without vision or robot hardware."""
from contextlib import ExitStack, contextmanager
import os
from pathlib import Path
import signal
import socket
import subprocess
import sys
import tempfile

from ament_index_python.packages import get_package_prefix
from ros_test_websocket import WebSocket, wait_for


@contextmanager
def process(home, binary, *params):
    args = [binary, '--ros-args']
    for param in params:
        args.extend(['-p', param])
    child = subprocess.Popen(args, env=dict(os.environ, HOME=home))
    try:
        yield child
    finally:
        if child.poll() is None:
            child.send_signal(signal.SIGINT)
            try:
                child.wait(timeout=8)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()
                raise


def task(ws, operation, key='', expected='runtime_state', **params):
    reply = ws.request('runtime_task', operation=operation, command_id=key, **params)
    assert reply['op'] == expected, reply
    if expected == 'runtime_rejected':
        assert reply['command_id'] == key and reply['message'], reply
    if expected != 'runtime_state':
        return reply['message']
    state = reply['runtime']
    assert not key or state['command_id'] == key, state
    assert isinstance(state['revision'], str) and state['revision'].isdigit(), state
    assert 'session_id' not in state, state
    return state


def ready(ws, runtime):
    assert runtime.poll() is None, runtime.returncode
    reply = ws.request('runtime_task', operation='observe')
    # DDS may briefly retain the previous process's service during a restart.
    # Retry only this discovery read, never a submission.
    if reply['op'] == 'error' and any(
            reason in reply['message'] for reason in ('服务未就绪', '响应超时')):
        return False
    assert reply['op'] == 'runtime_state', reply
    return reply['runtime']


def inspect(ws, key):
    state = task(ws, 'submit', key, kind='inspect')
    assert state['busy'] and state['supervised'] and not state['terminal'], state
    assert state['kind'] == 'inspect' and state['phase'] == 'running', state
    assert state['stage'] == 'waiting_frames', state
    return state


def canceled(ws, key):
    state = task(ws, 'observe', key)
    if not state['terminal']:
        return False
    assert not state['busy'] and state['phase'] == 'canceled', state
    return state


def main(binary):
    if os.environ.get('ROS_DOMAIN_ID') != '191' or os.environ.get('ROS_LOCALHOST_ONLY') != '1':
        raise RuntimeError('Requires isolated local domain 191')
    runtime = Path(get_package_prefix('rebotarm_runtime')) / 'lib/rebotarm_runtime/runtime_node'
    with socket.socket() as reserve:
        reserve.bind(('127.0.0.1', 0))
        port = reserve.getsockname()[1]
    with tempfile.TemporaryDirectory() as home, ExitStack() as stack:
        bridge = stack.enter_context(process(home, binary, f'port:={port}', 'runtime_gateway:=true'))

        def connect():
            assert bridge.poll() is None, bridge.returncode
            try:
                client = WebSocket(port)
            except ConnectionRefusedError:
                return None
            stack.callback(client.socket.close)
            hello = client.request('hello')
            assert hello['runtime_gateway'] is True
            assert hello['identification_action_version'] == 0
            assert hello['trajectory_action_supported'] is False
            return client

        owner, reader = wait_for(connect), wait_for(connect)
        # A refusal before dispatch is unambiguous and cannot be queued for later.
        reason = task(owner, 'submit', 'offline', 'runtime_rejected', kind='inspect')
        assert '服务未就绪' in reason, reason
        for op in ('position_move', 'position_group_start', 'position_group_resume',
                   'trajectory_command', 'motor_command_v2', 'motor_control_lease',
                   'motor_set_control_mode', 'motor_recover_fault', 'joint_command',
                   'identification_server', 'identification_send_goal', 'joint4_start', 'joint4_capture', 'visual_pick_start'):
            reply = owner.request(op, command_id='legacy')
            assert reply['op'] == 'error' and 'Runtime' in reply['message'], (op, reply)

        with process(home, runtime, 'profile:=observe') as node:
            idle = wait_for(lambda: ready(owner, node))
            assert idle['phase'] == 'idle' and not idle['busy'], idle
            task(owner, 'observe', 'offline', 'error')
            task(owner, 'submit', 'spoof', 'error', kind='inspect', session_id='forged')
            task(owner, 'resolve', 'spoof', 'error', confirmation='STOP_VERIFIED')
            task(owner, 'submit', 'remote', 'runtime_rejected', kind='group',
                 plan='missing', confirmation='ARMED')
            first = inspect(owner, 'first')
            assert task(reader, 'observe', 'first') == first
            for operation in ('heartbeat', 'cancel'):
                reason = task(reader, operation, 'first', 'error')
                assert '非任务所属会话' in reason, reason
            task(reader, 'submit', 'busy', 'runtime_rejected', kind='inspect')
            assert task(owner, 'heartbeat', 'first') == first
            assert task(owner, 'cancel', 'first')['phase'] == 'stopping'
            receipt = wait_for(lambda: canceled(owner, 'first'))
            assert int(receipt['revision']) > int(first['revision'])

            # Reading the previous receipt cannot adopt or release the next task.
            inspect(owner, 'disconnect')
            assert task(owner, 'observe', 'first') == receipt
            task(owner, 'heartbeat', 'disconnect')
            owner.socket.close()
            # Explicit disconnect cancellation must beat the independent 3 s lease.
            wait_for(lambda: canceled(reader, 'disconnect'), timeout=2)

            inspect(reader, 'read-only')
            # Polling even from the owner must not renew its lease.
            wait_for(lambda: canceled(reader, 'read-only'), timeout=6)
            assert task(reader, 'observe', 'first') == receipt

        # Same journal, new profile. No plan or action server is installed. A
        # valid confirmation must still reach the remote permission gate first.
        with process(home, runtime, 'profile:=motion', 'allow_remote_motion:=false') as node:
            previous = wait_for(lambda: ready(reader, node))
            assert previous['command_id'] == 'read-only' and previous['terminal'], previous
            reason = task(reader, 'submit', 'forbidden', 'runtime_rejected',
                          kind='group', plan='missing', confirmation='ARMED')
            assert '未启用远程运动授权' in reason, reason
            assert task(reader, 'observe') == previous
            task(reader, 'observe', 'forbidden', 'error')
    print('PASS: Gateway supervision, ownership, disconnect, read-only lookup and motion denial')


if __name__ == '__main__':
    main(sys.argv[1])

"""Read-only split resource transport with a temporary package, no ROS publishers."""
import base64
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile

from ros_test_websocket import WebSocket, wait_for
from test_image_topic import receive_frame, send_json
from test_viewer_transport import receive, request


def assert_closed(client):
    try:
        assert client.socket.recv(1) == b'', 'ownerless or duplicate resource socket accepted'
    except ConnectionResetError:
        pass
    finally:
        client.socket.close()


def verify(port, process):
    def connect():
        assert process.poll() is None, 'Bridge exited'
        try:
            return WebSocket(port)
        except ConnectionRefusedError:
            return None

    legacy = wait_for(connect)
    owner = WebSocket(port)
    prefix = 'package://isolated_assets/'
    mesh = dict(op='resource', uri=prefix+'mesh.stl', encoding='binary')
    try:
        assert 'resource_key' not in legacy.request('hello')
        assert request(legacy.socket, mesh)['raw'] == b'test'
        hello = owner.request('hello', split_resources=True, split_preview=True)
        key = hello['resource_key']
        assert len(key) == 36 and hello['preview_key'] != key
        path = '/resources/' + key
        assert owner.request(**mesh)['op'] == 'error'
        assert_closed(WebSocket(port, '/resources/' + hello['preview_key']))
        channel = WebSocket(port, path)
        assert channel.receive()['op'] == 'resource_attached'
        assert_closed(WebSocket(port, path))
        # A management, subscription or command request may not reach dispatch.
        assert channel.request('topics')['op'] == 'error'
        assert channel.request('hello')['op'] == 'error'
        assert request(channel.socket, mesh)['raw'] == b'test'
        for fixture, data in [('empty', b''), ('chunks', bytes(range(256)) * 257)]:
            assert request(channel.socket, {**mesh, 'uri': prefix + fixture + '.stl'})['raw'] == data
        assert base64.b64decode(channel.request('resource', uri=mesh['uri'])['base64']) == b'test'
        for name in ('../mesh.stl', '/etc/passwd', 'missing', 'oversize.stl'):
            assert channel.request('resource', uri=prefix+name)['op'] == 'error'
        # Owner loss immediately revokes the credential and any attached reader.
        owner.socket.close()
        assert_closed(channel)
        assert_closed(WebSocket(port, path))
        # Stall a 64 MiB download halfway through its first message. Concurrent
        # queries on the same owner must still complete within its 3 s timeout.
        path = '/resources/' + legacy.request('hello', split_resources=True)['resource_key']
        channel = WebSocket(port, path)
        try:
            assert channel.receive()['op'] == 'resource_attached'
            channel.socket.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 1024)
            send_json(channel.socket, {**mesh, 'uri': prefix+'limit.stl', 'request_id': 'large'})
            final, opcode, chunk = receive_frame(channel.socket)
            assert not final and opcode == 2 and chunk.startswith(b'RCR1')
            assert legacy.request('clock_sync_info')['op'] == 'clock_sync_info'
        finally:
            channel.socket.close()
    finally:
        legacy.socket.close()
        owner.socket.close()


def main():
    assert os.environ.get('ROS_DOMAIN_ID') == '197'
    assert os.environ.get('ROS_LOCALHOST_ONLY') == '1'
    with tempfile.TemporaryDirectory() as root:
        share = Path(root) / 'share'
        marker = share / 'ament_index/resource_index/packages/isolated_assets'
        marker.parent.mkdir(parents=True)
        marker.touch()
        package = share / 'isolated_assets'
        package.mkdir()
        (package / 'mesh.stl').write_bytes(b'test')
        (package / 'empty.stl').touch()
        (package / 'chunks.stl').write_bytes(bytes(range(256)) * 257)
        for name, size in [('limit', 64 << 20), ('oversize', (64 << 20) + 1)]:
            with (package / (name + '.stl')).open('wb') as handle:
                handle.truncate(size)
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0))
            port = sock.getsockname()[1]
        env = {**os.environ, 'AMENT_PREFIX_PATH': root + ':' + os.environ.get('AMENT_PREFIX_PATH', '')}
        process = subprocess.Popen([sys.argv[1], '--ros-args', '-p', f'port:={port}'], env=env)
        try:
            verify(port, process)
        finally:
            process.terminate()
            process.wait(timeout=10)


if __name__ == '__main__':
    main()

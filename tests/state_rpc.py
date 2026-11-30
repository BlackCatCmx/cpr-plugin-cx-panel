"""验证插件状态读写的 RPC 合同与版本冲突处理"""

import json
import queue
import struct
import subprocess
import sys
import threading
from pathlib import Path


def verify(binary):
    process = subprocess.Popen(
        [str(Path(binary).resolve())],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
    )
    frames = queue.Queue()
    record = None
    sequence = -1

    def exact(size):
        value = bytearray()
        while len(value) < size:
            chunk = process.stdout.read(size - len(value))
            if not chunk:
                raise EOFError('Plugin process closed stdout')
            value.extend(chunk)
        return bytes(value)

    def read_frames():
        try:
            while True:
                metadata_size, payload_size = struct.unpack('>IQ', exact(12))
                metadata = json.loads(exact(metadata_size))
                payload = exact(payload_size)
                offset = metadata.pop('request_context_bytes', 0)
                data_size = metadata.pop('data_bytes', 0)
                data = json.loads(payload[offset:offset + data_size]) if data_size else None
                frames.put((metadata, data, payload[offset + data_size:]))
        except Exception as error:
            frames.put(error)

    def take():
        frame = frames.get(timeout=10)
        if isinstance(frame, Exception):
            raise frame
        return frame

    def send(metadata, data=None, payload=b''):
        if data is not None:
            encoded = json.dumps(data).encode()
            metadata = dict(metadata, data_bytes=len(encoded))
            payload = encoded + payload
        encoded = json.dumps(metadata).encode()
        process.stdin.write(struct.pack('>IQ', len(encoded), len(payload)) + encoded + payload)
        process.stdin.flush()

    def request(method, path, body=None):
        nonlocal record, sequence
        sequence += 2
        context = dict(
            call_id=sequence, instance_id='state-test', generation=1,
            incarnation='state-test', stage='management', timeout_ms=10000,
            resource_stream=False, resource_scope_id=f'state-test-{sequence}',
        )
        send(dict(type='call', id=sequence, method='management.handle', context=context),
             dict(method=method, path=path, query='', headers=[],
                  content_type='application/json' if body is not None else None),
             json.dumps(body).encode() if body is not None else b'')
        while True:
            metadata, data, payload = take()
            kind = metadata['type']
            if kind == 'resume':
                send(dict(type='resumed', id=metadata['id'], epoch=metadata['epoch']))
            elif kind in ('suspend', 'callback_consumed'):
                continue
            elif kind == 'callback':
                operation = metadata['method']
                if operation in ('host.state.get', 'host.state.put'):
                    # 对照宿主 runtime/src/callback/private_state.rs：正文必须为空，结果在元数据
                    assert payload == b'', f'{operation} requires an empty payload'
                    assert data['namespace'] == 'card-order' and data['key'] == 'accounts'
                    if operation == 'host.state.get':
                        result = dict(record=record)
                    else:
                        expected = record['version'] if record is not None else None
                        if data['expected_version'] != expected:
                            send(dict(type='error', id=metadata['id'], error=dict(
                                code='conflict', message='state version conflicts', send_state='not_sent')))
                            continue
                        record = dict(value=data['value'], version=(expected or 0) + 1, schema_version=1)
                        result = dict(version=record['version'])
                    send(dict(type='result', id=metadata['id']), result)
                elif operation == 'host.auth.list':
                    assert data == {} and json.loads(payload) == dict(provider_id='openai', cursor=None, limit=200)
                    send(dict(type='result', id=metadata['id']), {},
                         json.dumps(dict(accounts=[], next_cursor=None)).encode())
                else:
                    raise AssertionError(f'Unexpected callback: {operation}')
            elif kind == 'result':
                assert metadata['id'] == sequence
                return data['status'], json.loads(payload)
            else:
                raise AssertionError(f'Unexpected frame: {metadata}')

    threading.Thread(target=read_frames, daemon=True).start()
    try:
        send(dict(type='hello', handshake=dict(
            protocol_version=7, artifact_sha256='a' * 64, plugin_id='blackcatcmx.cx-panel',
            instance_id='state-test', generation=1, incarnation='state-test', contributes={},
        )), {})
        assert take()[0]['type'] == 'ready'
        assert request('GET', 'api/accounts') == (200, dict(accounts=[], orderVersion=None))
        assert request('POST', 'api/order', dict(accountIds=[], version=None)) == (200, dict(version=1))
        assert request('GET', 'api/accounts') == (200, dict(accounts=[], orderVersion=1))
        assert request('POST', 'api/order', dict(accountIds=[], version=1)) == (200, dict(version=2))
        status, body = request('POST', 'api/order', dict(accountIds=[], version=1))
        assert status == 409 and body['error']
        assert record['version'] == 2
        record['value'] = ['deleted-account']
        assert request('GET', 'api/accounts') == (200, dict(accounts=[], orderVersion=3))
        assert record['value'] == []
        print('PASS: state RPC params/results, empty payloads, create/read/update, conflict and deleted-account cleanup')
    finally:
        process.terminate()
        process.wait(timeout=10)
        process.stdin.close()
        process.stdout.close()
        process.stderr.close()


if __name__ == '__main__':
    verify(sys.argv[1])

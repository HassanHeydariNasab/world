"""Measure 1,000,000 distinct 4 KiB UTF-8 documents on an isolated Valkey.

Run: python3 research/valkey_million_documents.py
Persistence/TCP are disabled. Only this temporary process/data is removed.
"""

import json
from pathlib import Path
import random
import subprocess
import tempfile
import time
from uuid import UUID

import redis


COUNT = 1_000_000
TEXT_BYTES = 4096
CARRIERS = 100_000
MAXMEMORY = 8 * 1024 ** 3
OUTPUT = Path(__file__).with_name('valkey_million_documents_results.json')


def available_memory():
    values = dict(line.split(':', 1) for line in Path('/proc/meminfo').read_text().splitlines())
    available = int(values['MemAvailable'].split()[0]) * 1024
    # Honor any visible cgroup limits in addition to host-available memory.
    for line in Path('/proc/self/cgroup').read_text().splitlines():
        if line.startswith('0::'):
            group = Path('/sys/fs/cgroup') / line.split('::', 1)[1].lstrip('/')
            while group != Path('/sys/fs'):
                limit, current = group / 'memory.max', group / 'memory.current'
                if limit.is_file() and current.is_file():
                    raw = limit.read_text().strip()
                    if raw != 'max':
                        available = min(available, int(raw) - int(current.read_text()))
                group = group.parent
    return available


def payload(index):
    prefix = f'{index:016d}'.encode('ascii')
    filler = 'سند '.encode('utf-8')
    remainder = TEXT_BYTES - len(prefix)
    value = prefix + filler * (remainder // len(filler)) + b'x' * (remainder % len(filler))
    assert len(value) == TEXT_BYTES
    return value


def snapshot(client, process, label, started):
    memory = client.info('memory')
    status = {}
    for line in Path(f'/proc/{process.pid}/status').read_text().splitlines():
        if line.startswith(('VmRSS:', 'VmHWM:', 'VmSwap:')):
            key, value = line.split(':', 1)
            status[key] = int(value.split()[0]) * 1024
    return {'stage': label, 'elapsed_seconds': round(time.monotonic() - started, 3),
            'keys': client.dbsize(), 'used_memory_bytes': memory['used_memory'],
            'used_memory_rss_bytes': memory['used_memory_rss'],
            'used_memory_peak_bytes': memory['used_memory_peak'],
            'os_rss_bytes': status['VmRSS'], 'os_peak_rss_bytes': status['VmHWM'],
            'os_swap_bytes': status['VmSwap'], 'mem_fragmentation_ratio': memory['mem_fragmentation_ratio'],
            'available_memory_bytes': available_memory()}


def check_headroom():
    if available_memory() < 3 * 1024 ** 3:
        raise RuntimeError('Stopped isolated load to preserve at least 3 GiB of available RAM')


def main():
    initial_available = available_memory()
    if initial_available < MAXMEMORY + 3 * 1024 ** 3:
        raise RuntimeError('Need at least 11 GiB available before this isolated load')
    assert payload(0).decode('utf-8').startswith('0000000000000000')
    started = time.monotonic()
    with tempfile.TemporaryDirectory(prefix='world-million-documents-') as directory:
        socket = str(Path(directory) / 'store.sock')
        with (Path(directory) / 'store.log').open('w') as log:
            process = subprocess.Popen(['valkey-server', '--port', '0', '--unixsocket', socket,
                                        '--unixsocketperm', '700', '--save', '', '--appendonly', 'no',
                                        '--maxmemory', str(MAXMEMORY), '--maxmemory-policy', 'noeviction',
                                        '--dir', directory], stdout=log, stderr=subprocess.STDOUT)
            client = redis.Redis(unix_socket_path=socket, socket_connect_timeout=1, socket_timeout=30)
            try:
                deadline = time.monotonic() + 10
                while True:
                    try:
                        client.ping()
                        break
                    except redis.ConnectionError:
                        if process.poll() is not None or time.monotonic() > deadline:
                            raise RuntimeError('Valkey startup failed: ' +
                                               (Path(directory) / 'store.log').read_text())
                        time.sleep(0.05)
                server = client.info('server')
                assert server['server_name'] == 'valkey'
                stages = [snapshot(client, process, 'empty', started)]
                pipe = client.pipeline(transaction=False)
                inserted = 0
                for index in range(COUNT):
                    pipe.hset('content:{world}', str(UUID(int=index + 1)), payload(index))
                    if (index + 1) % 512 == 0 or index + 1 == COUNT:
                        replies = pipe.execute()
                        assert all(reply == 1 for reply in replies), 'Duplicate document field'
                        inserted += len(replies)
                    if (index + 1) % 100_000 == 0:
                        check_headroom()
                        memory = client.info('memory')['used_memory']
                        print(f'Text: {index + 1:,}/{COUNT:,}; {memory / 1e9:.3f} GB allocated', flush=True)
                assert inserted == COUNT and client.hlen('content:{world}') == COUNT
                stages.append(snapshot(client, process, 'one_million_text_bodies', started))

                for index in range(COUNT):
                    identity = str(UUID(int=index + 1))
                    carrier = str(UUID(int=10_000_000 + index % CARRIERS))
                    pipe.hset('documents:{world}', identity, 'p:' + carrier)
                    pipe.sadd('carried:{world}:' + carrier, identity)
                    if (index + 1) % 1000 == 0:
                        replies = pipe.execute()
                        assert all(reply == 1 for reply in replies), 'Duplicate custody/index entry'
                    if (index + 1) % 100_000 == 0:
                        check_headroom()
                        print(f'Custody: {index + 1:,}/{COUNT:,}', flush=True)
                assert client.hlen('documents:{world}') == COUNT
                assert client.dbsize() == CARRIERS + 2
                # Verify every carrier count without retrieving all document bodies.
                for start in range(0, CARRIERS, 1000):
                    for index in range(start, start + 1000):
                        pipe.scard('carried:{world}:' + str(UUID(int=10_000_000 + index)))
                    assert all(count == COUNT // CARRIERS for count in pipe.execute())
                samples = [0, COUNT - 1] + random.Random(0).sample(range(COUNT), 100)
                for index in samples:
                    identity = str(UUID(int=index + 1))
                    carrier = str(UUID(int=10_000_000 + index % CARRIERS))
                    value = client.hget('content:{world}', identity)
                    assert value == payload(index)
                    assert value.decode('utf-8').encode('utf-8') == value
                    assert client.hget('documents:{world}', identity) == ('p:' + carrier).encode()
                    assert client.sismember('carried:{world}:' + carrier, identity)
                stages.append(snapshot(client, process, 'text_plus_custody_indexes', started))
                time.sleep(2)
                final = snapshot(client, process, 'settled_text_plus_custody_indexes', started)
                stages.append(final)
                result = {'recorded_on': '2026-10-19', 'server_name': server['server_name'],
                          'server_version': server['valkey_version'],
                          'allocator': client.info('memory')['mem_allocator'],
                          'documents': COUNT, 'utf8_bytes_per_document': TEXT_BYTES,
                          'raw_text_bytes': COUNT * TEXT_BYTES, 'carriers': CARRIERS,
                          'documents_per_carrier': COUNT // CARRIERS,
                          'persistence': 'disabled; no replicas', 'maxmemory_bytes': MAXMEMORY,
                          'layout': 'UUID -> text hash; UUID -> carrier hash; one UUID set per carrier',
                          'excluded': ['Player records', 'food Items', 'live clients',
                                       'persistence/replication buffers', 'application memory',
                                       'history/compression/deduplication'],
                          'initial_available_memory_bytes': initial_available,
                          'validation': {'distinct_insertions': inserted,
                                         'all_carrier_counts_checked': CARRIERS,
                                         'text_and_custody_samples_checked': len(samples),
                                         'passed': True},
                          'measurements': stages}
                OUTPUT.write_text(json.dumps(result, indent=2) + '\n')
                print(f'PASS: {COUNT:,} x {TEXT_BYTES:,} bytes; '
                      f'{final["used_memory_bytes"] / 1e9:.3f} GB allocated; '
                      f'{final["os_rss_bytes"] / 1e9:.3f} GB RSS; '
                      f'{final["os_swap_bytes"]:,} swap bytes. Saved {OUTPUT}', flush=True)
            finally:
                client.close()
                process.terminate()
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait(timeout=5)


if __name__ == '__main__':
    main()

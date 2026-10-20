"""Isolated Redis/Valkey memory and movement probe; not the game server.

Run: python3 research/redis_probe.py --server-binary valkey-server --output research/valkey_probe_results.json
For Redis, select its actual server binary and a distinct output file.
Uses installed redis-py and the chosen server. Starts only a private temporary
Unix socket instance; never connects to or modifies an existing service.
"""

import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
from math import isqrt
from pathlib import Path
import subprocess
import tempfile
import threading
import time
from uuid import UUID

import redis


# shortcut: tests movement only, replace with full command/failure handling before gameplay use.
MOVE = """
local id, token = ARGV[1], ARGV[2]
local dx, dy, cap = tonumber(ARGV[3]), tonumber(ARGV[4]), tonumber(ARGV[5])
if not dx or not dy or not cap or cap < 0 or cap ~= math.floor(cap)
   or math.abs(dx) + math.abs(dy) ~= 1
   or dx ~= math.floor(dx) or dy ~= math.floor(dy) then
    return {0, 'invalid'}
end
local p = redis.call('HMGET', KEYS[1], 'token', 'health', 'food', 'x', 'y')
if p[1] ~= token then return {0, 'token'} end
local health, food, x, y = tonumber(p[2]), tonumber(p[3]), tonumber(p[4]), tonumber(p[5])
if not health or health <= 1 or not food or food < 0 or food > cap
   or not x or not y then return {0, 'unsupported_state'} end
local old = x .. ',' .. y
local dest = (x + dx) .. ',' .. (y + dy)
if redis.call('HGET', KEYS[2], old) ~= id then return {0, 'index'} end
if redis.call('HEXISTS', KEYS[2], dest) == 1 then return {0, 'occupied'} end
local item = redis.call('HGET', KEYS[3], dest)
local pile = 0
if item then
    if string.sub(item, 1, 2) ~= 'f:' then return {0, 'unsupported_item'} end
    pile = tonumber(string.sub(item, 3))
    if not pile or pile <= 0 then return {0, 'invalid_item'} end
end
local collected = math.min(pile, cap - food)
local remainder = pile - collected
-- All expected validation precedes writes. Redis script errors do not roll back.
redis.call('HDEL', KEYS[2], old)
redis.call('HSET', KEYS[2], dest, id)
redis.call('HSET', KEYS[1], 'x', x + dx, 'y', y + dy,
           'health', health - 1, 'food', food + collected)
if item then
    if remainder == 0 then redis.call('HDEL', KEYS[3], dest)
    else redis.call('HSET', KEYS[3], dest, 'f:' .. remainder) end
end
return {1, collected, remainder}
"""


def player_id(index):
    return str(UUID(int=index + 1))


def check_collision(client, use_function=False):
    move = client.register_script(MOVE)
    if use_function:
        client.execute_command('FUNCTION', 'LOAD',
                               '#!lua name=world_probe\nredis.register_function('
                               "'probe_move', function(KEYS, ARGV)\n" + MOVE + '\nend)')

        def move(keys, args):
            return client.execute_command('FCALL', 'probe_move', len(keys), *keys, *args)

    a, b = 'p:{race}:a', 'p:{race}:b'
    occupancy, ground = 'occ:{race}', 'ground:{race}'
    for _ in range(100):
        client.delete(a, b, occupancy, ground)
        for key, identity, x in [(a, 'a', -1), (b, 'b', 1)]:
            client.hset(key, mapping={'token': identity, 'health': 10,
                                     'food': 7, 'x': x, 'y': 0})
            client.hset(occupancy, f'{x},0', identity)
        client.hset(ground, '0,0', 'f:8')
        barrier = threading.Barrier(2)

        def attempt(key, identity, dx):
            barrier.wait(timeout=5)
            return move(keys=[key, occupancy, ground],
                        args=[identity, identity, dx, 0, 10])

        with ThreadPoolExecutor(max_workers=2) as pool:
            first = pool.submit(attempt, a, 'a', 1)
            second = pool.submit(attempt, b, 'b', -1)
            results = [first.result(timeout=10), second.result(timeout=10)]
        assert sorted(result[0] for result in results) == [0, 1], results
        assert [result for result in results if not result[0]] == [[0, 'occupied']]
        assert client.hlen(occupancy) == 2
        assert client.hget(ground, '0,0') == 'f:5'
        assert sum(int(client.hget(key, 'food')) for key in [a, b]) + 5 == 22
        assert sorted(int(client.hget(key, 'health')) for key in [a, b]) == [9, 10]
        for key, identity in [(a, 'a'), (b, 'b')]:
            position = f"{client.hget(key, 'x')},{client.hget(key, 'y')}"
            assert client.hget(occupancy, position) == identity
        before = client.hgetall(a)
        assert move(keys=[a, occupancy, ground], args=['a', 'bad', 1, 0, 10]) == [0, 'token']
        assert move(keys=[a, occupancy, ground], args=['a', 'a', 1, 1, 10]) == [0, 'invalid']
        assert client.hgetall(a) == before
    client.delete(a, b, occupancy, ground)
    return {'mode': 'function' if use_function else 'eval',
            'races': 100, 'concurrent_attempts': 200,
            'passed': True, 'scope': 'partial-food move, index consistency, bad token/vector'}


def snapshot(client, label, players, food_piles, documents, baseline):
    memory = client.info('memory')
    return {'label': label, 'players': players, 'food_piles': food_piles,
            'documents_metadata_only': documents, 'keys': client.dbsize(),
            'used_memory': memory['used_memory'],
            'increment_over_empty': memory['used_memory'] - baseline,
            'used_memory_rss': memory['used_memory_rss'],
            'player_memory_usage': client.memory_usage('p:{world}:' + player_id(0)),
            'player_encoding': client.object('encoding', 'p:{world}:' + player_id(0))}


def measure(client):
    # Fresh instance after race checks: no production service or FLUSH command.
    assert client.dbsize() == 0
    baseline = client.info('memory')['used_memory']
    snapshots = []
    current_players, current_piles = 0, 0
    player_columns = isqrt(100_000) + 1
    for count in [10_000, 100_000]:
        pipe = client.pipeline(transaction=False)
        for index in range(current_players, count):
            identity = player_id(index)
            token = hashlib.sha256(identity.encode()).hexdigest()
            x, y = (index % player_columns) * 20, (index // player_columns) * 20
            pipe.hset('p:{world}:' + identity,
                      mapping={'id': identity, 'name': f'Player {index:09d}',
                               'x': x, 'y': y, 'health': 100, 'food': 0, 'token': token})
            pipe.hset('players:{world}', f'{x},{y}', identity)
            pipe.hset('tokens:{world}', token, identity)
            if (index + 1) % 1000 == 0:
                pipe.execute()
        pipe.execute()
        # 200 food/player, mostly piles of 30, matches the proposed supply target.
        piles = (200 * count + 29) // 30
        for index in range(current_piles, piles):
            x, y = (index % 2000) * 2 + 1, (index // 2000) * 2 + 1
            amount = min(30, 200 * count - index * 30)
            pipe.hset('ground:{world}', f'{x},{y}', f'f:{amount}')
            if (index + 1) % 1000 == 0:
                pipe.execute()
        # Earlier target's final pile may have been short; now it is an interior pile.
        if current_piles:
            previous = current_piles - 1
            pipe.hset('ground:{world}', f'{(previous % 2000) * 2 + 1},{(previous // 2000) * 2 + 1}', 'f:30')
        pipe.execute()
        assert client.hlen('players:{world}') == count
        assert client.hlen('tokens:{world}') == count
        assert client.hlen('ground:{world}') == piles
        snapshots.append(snapshot(client, 'world', count, piles, 0, baseline))
        current_players, current_piles = count, piles
        print(f'Measured {count:,} Players and {piles:,} food piles.', flush=True)
    current_documents = 0
    for documents in [100_000, 1_000_000]:
        pipe = client.pipeline(transaction=False)
        for index in range(current_documents, documents):
            identity = str(UUID(int=10_000_000 + index))
            carrier = player_id(index % current_players)
            pipe.hset('documents:{world}', identity, 'p:' + carrier)
            pipe.sadd('carried:{world}:' + carrier, identity)
            if (index + 1) % 1000 == 0:
                pipe.execute()
        pipe.execute()
        assert client.hlen('documents:{world}') == documents
        assert client.scard('carried:{world}:' + player_id(0)) == documents // current_players
        snapshots.append(snapshot(client, 'with_document_metadata', current_players,
                                  current_piles, documents, baseline))
        current_documents = documents
        print(f'Measured metadata/custody indexes for {documents:,} carried documents.', flush=True)
    pipe = client.pipeline(transaction=False)
    for index in range(current_players):
        pipe.hset('p:{world}:' + player_id(index), 'name', 'N' * 128)
        if (index + 1) % 1000 == 0:
            pipe.execute()
    pipe.execute()
    snapshots.append(snapshot(client, '128_byte_names_with_document_metadata', current_players,
                              current_piles, current_documents, baseline))
    return baseline, snapshots


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--server-binary', default='redis-server')
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix='world-store-probe-') as directory:
        socket = str(Path(directory) / 'store.sock')
        with (Path(directory) / 'store.log').open('w') as log:
            process = subprocess.Popen([args.server_binary, '--port', '0', '--unixsocket', socket,
                                        '--unixsocketperm', '700', '--save', '', '--appendonly', 'no',
                                        '--maxmemory-policy', 'noeviction', '--dir', directory],
                                       stdout=log, stderr=subprocess.STDOUT)
            client = redis.Redis(unix_socket_path=socket, decode_responses=True,
                                 socket_connect_timeout=1, socket_timeout=10)
            try:
                deadline = time.monotonic() + 10
                while True:
                    try:
                        client.ping()
                        break
                    except redis.ConnectionError:
                        if process.poll() is not None or time.monotonic() > deadline:
                            raise RuntimeError('Temporary server did not start: ' +
                                               (Path(directory) / 'store.log').read_text())
                        time.sleep(0.05)
                race = check_collision(client)
                function_race = check_collision(client, use_function=True)
                baseline, snapshots = measure(client)
                server = client.info('server')
                result = {'server_name': server.get('server_name', 'redis'),
                          'server_version': server.get('valkey_version', server['redis_version']),
                          'server_binary': args.server_binary,
                          'redis_compatibility_version': server['redis_version'],
                          'allocator': client.info('memory')['mem_allocator'],
                          'persistence': 'disabled for isolated memory measurement',
                          'empty_baseline_bytes': baseline, 'movement_probe': race,
                          'function_movement_probe': function_race,
                          'assumptions': {'player_name_bytes': 16, 'token_bytes': 64,
                                          'uuid_bytes': 36, 'food_per_player': 200,
                                          'typical_food_pile': 30,
                                          'indexes': ['player occupancy', 'token lookup',
                                                      'ground food', 'document custody',
                                                      'per-carrier document set'],
                                          'excluded': ['document text', 'connections at MMO scale',
                                                       'AOF/replica buffers', 'fork copy-on-write',
                                                       'spatial subscription indexes', 'application RAM']},
                          'measurements': snapshots}
                args.output.parent.mkdir(parents=True, exist_ok=True)
                args.output.write_text(json.dumps(result, indent=2) + '\n')
                print(f'100 EVAL and 100 FCALL collision races passed; '
                      f'{result["server_name"]} {result["server_version"]}; '
                      f'results saved to {args.output}.', flush=True)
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

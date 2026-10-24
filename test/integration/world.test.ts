import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { createClient } from 'redis';
import sharp from 'sharp';
import {
  CreateBucketCommand,
  DeleteObjectsCommand,
  DeleteBucketCommand,
  ListObjectsV2Command,
} from '@aws-sdk/client-s3';
import { createAvatarStorage } from '../../src/avatars.ts';
import { WebSocket } from 'ws';
import { signup, login } from '../../src/auth.ts';
import { createDatabase } from '../../src/database.ts';
import { Initial1792368000000 } from '../../migrations/1792368000000-Initial.ts';
import { EmailIdentity1792368000001 } from '../../migrations/1792368000001-EmailIdentity.ts';
import { AuthorityIdentity1792368000002 } from '../../migrations/1792368000002-AuthorityIdentity.ts';
import { PlayerAvatar1792454400000 } from '../../migrations/1792454400000-PlayerAvatar.ts';
import type { DataSource, EntityManager } from 'typeorm';
import { readConfig } from '../../src/config.ts';
import { ApiError } from '../../src/errors.ts';
import { createHealthServer } from '../../src/server.ts';
import { auditWorld, backup, restore } from '../../src/recovery.ts';
import * as actions from '../../src/world.ts';
import { worldScript } from '../../src/valkey.ts';
import type { Actor, Valkey, Stores } from '../../src/stores.ts';
test('isolated headless world acceptance and failure checks', { timeout: 120000 }, async (t) => {
  const config = readConfig();
  const schema = `world_test_${randomUUID().replaceAll('-', '')}`;
  const directory = await mkdtemp(join(tmpdir(), 'world-test-'));
  const socket = join(directory, 'valkey.sock');
  let processStore: ReturnType<typeof spawn> | undefined;
  async function stopStore() {
    if (processStore && processStore.exitCode === null) {
      const ended = once(processStore, 'exit');
      processStore.kill('SIGTERM');
      await ended;
    }
  }
  async function startStore() {
    await rm(socket, { force: true });
    processStore = spawn(
      'valkey-server',
      [
        '--port',
        '0',
        '--unixsocket',
        socket,
        '--unixsocketperm',
        '700',
        '--dir',
        directory,
        '--appendonly',
        'yes',
        '--appendfsync',
        'always',
        '--maxmemory',
        '64mb',
        '--maxmemory-policy',
        'noeviction',
      ],
      { stdio: 'ignore' },
    );
    await once(processStore, 'spawn');
    for (let attempt = 0; attempt < 100; attempt++) {
      if (processStore.exitCode !== null) throw new Error('Private Valkey failed to start');
      if (
        await access(socket).then(
          () => true,
          () => false,
        )
      )
        return;
      await delay(25);
    }
    throw new Error('Private Valkey startup timed out');
  }
  const admin = new pg.Pool({ connectionString: config.databaseUrl });
  let sql: DataSource | undefined;
  let client: Valkey | undefined;
  let server: ReturnType<typeof createHealthServer> | undefined;
  t.after(async () => {
    if (server?.listening) await new Promise<void>((resolve) => server!.close(() => resolve()));
    if (client?.isOpen) client.destroy();
    if (sql?.isInitialized) await sql.destroy();
    await stopStore();
    await rm(directory, { recursive: true, force: true });
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const testUrl = new URL(config.databaseUrl);
  testUrl.searchParams.set('options', `-c search_path=${schema} -c synchronous_commit=on`);
  await startStore();
  client = createClient({
    disableOfflineQueue: true,
    socket: { path: socket, reconnectStrategy: false },
  });
  client.on('error', () => {});
  await client.connect();
  // Build the previous schema as an upgrade fixture; normal startup runs the merge.
  sql = await createDatabase(testUrl.toString())
    .setOptions({
      migrations: [
        Initial1792368000000,
        EmailIdentity1792368000001,
        AuthorityIdentity1792368000002,
        PlayerAvatar1792454400000,
      ],
    })
    .initialize();
  let world: Stores = { sql, valkey: client };
  await actions.initializeWorld(world);
  await t.test(
    'startup merges legacy current text and shared copies without truncation',
    async () => {
      const [account] = await sql!.query(
        "INSERT INTO players(email,password_hash) VALUES ('legacy@example.invalid','fixture') RETURNING id",
      );
      const session = await actions.createSession(world, account.id);
      const [text] = await sql!.query(
        'INSERT INTO document_content(content) VALUES ($1) RETURNING content_ref',
        ['🌍'.repeat(1024 * 1024) + 'x'],
      );
      const ids = [randomUUID(), randomUUID()];
      for (const id of ids) {
        await sql!.query('INSERT INTO documents(id) VALUES ($1)', [id]);
        await client!.hSet('docrefs', id, text.content_ref);
        await client!.sAdd(`pd:${account.id}`, id);
      }
      await sql!.query('INSERT INTO document_content(content) VALUES ($1)', [
        'unreachable history',
      ]);
      await sql!.destroy();
      sql = createDatabase(testUrl.toString(), client);
      await assert.rejects(sql.initialize(), /documents_content_size/);
      assert.equal(await client!.hGet('meta', 'maintenance'), 'merge-documents');
      await admin.query(
        `UPDATE ${schema}.document_content SET content='preserved سند 🌍' WHERE content_ref=$1`,
        [text.content_ref],
      );
      await client!.hDel('docrefs', ids[1]!);
      sql = createDatabase(testUrl.toString(), client);
      await assert.rejects(sql.initialize(), /Documents without SQL content/);
      assert.equal(
        (await admin.query(`SELECT count(*) FROM ${schema}.documents`)).rows[0].count,
        '2',
      );
      await client!.hSet('docrefs', ids[1]!, text.content_ref);
      sql = await createDatabase(testUrl.toString(), client).initialize();
      world = { sql, valkey: client! };
      await actions.initializeWorld(world);
      assert.equal(await client!.exists('docrefs'), 0);
      assert.equal(await client!.hGet('meta', 'maintenance'), null);
      assert.equal(
        (await sql.query("SELECT to_regclass('document_content') AS name"))[0].name,
        null,
      );
      for (const id of ids) {
        assert.deepEqual(
          await actions.readDocument(world, { id: account.id, token: session.token }, { id }),
          { id, content: 'preserved سند 🌍' },
        );
      }
    },
  );
  let store = client;
  let arena = 200;
  async function fixture(name = 'fixture'): Promise<Actor> {
    const row = await sql!.query(
      'INSERT INTO players(email,password_hash) VALUES ($1,$2) RETURNING id',
      [`${randomUUID()}@example.invalid`, 'test-fixture-not-for-login'],
    );
    const session = await actions.createSession(world, row[0].id, name);
    return { id: session.playerId, token: session.token };
  }
  async function place(a: Actor, x: number, y: number, health = 90, food = 0) {
    const old = await store.hGetAll(`p:${a.id}`);
    await store.hDel(`g:${old.x},${old.y}`, 'playerId');
    const dest = await store.hGetAll(`g:${x},${y}`);
    assert(!dest.playerId && !dest.contentId, 'fixture destination occupied');
    await store.hDel(`g:${x},${y}`, 'food');
    await store.hSet(`g:${x},${y}`, { playerId: a.id });
    await store.hSet(`p:${a.id}`, {
      x: String(x),
      y: String(y),
      health: String(health),
      food: String(food),
    });
    await store.hIncrBy('meta', 'sumX', x - Number(old.x));
    await store.hIncrBy('meta', 'sumY', y - Number(old.y));
    await store.hIncrBy('meta', 'totalFood', food - Number(old.food) - Number(dest.food ?? 0));
    await store.hSet('meta', { minX: '-10000', minY: '-10000', maxX: '10000', maxY: '10000' });
  }
  async function pile(x: number, y: number, food: number) {
    const old = Number((await store.hGet(`g:${x},${y}`, 'food')) ?? 0);
    await store.hSet(`g:${x},${y}`, { food: String(food) });
    await store.hIncrBy('meta', 'totalFood', food - old);
  }
  async function snapshot() {
    const result: Record<string, unknown> = {};
    for (const key of (await store.keys('*')).sort()) {
      const type = await store.type(key);
      result[key] =
        type === 'hash'
          ? Object.fromEntries(Object.entries(await store.hGetAll(key)).sort())
          : type === 'set'
            ? (await store.sMembers(key)).sort()
            : await store.get(key);
    }
    return result;
  }
  const rejects = (promise: Promise<unknown>, code: string) =>
    assert.rejects(promise, (error: unknown) => error instanceof ApiError && error.code === code);
  await t.test(
    'tile color changes only the occupied tile and survives item transfers',
    async () => {
      const a = await fixture(),
        b = await fixture();
      const x = arena;
      arena += 100;
      const from = { x, y: 0 };
      await place(a, x, 0, 90, 5);
      await place(b, x - 1, 0);
      const api = createHealthServer(async () => {}, world);
      api.listen(0, '127.0.0.1');
      await once(api, 'listening');
      const url = `http://127.0.0.1:${(api.address() as { port: number }).port}/tile-color`;
      function paint(body: unknown, token = a.token) {
        return fetch(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${token}`,
            'x-player-id': a.id,
          },
          body: JSON.stringify(body),
        });
      }
      try {
        const before = await snapshot();
        assert.equal((await paint({ from, color: '#abcdef' }, 'f'.repeat(64))).status, 401);
        assert.equal((await paint({ from, color: 'red' })).status, 400);
        const stale = await paint({ from: { x: x - 1, y: 0 }, color: '#abcdef' });
        assert.equal(stale.status, 409);
        assert.deepEqual(await stale.json(), { error: 'stale_position' });
        assert.deepEqual(await snapshot(), before);
        assert.equal((await paint({ from, color: '#AbCdEf' })).status, 200);
        assert.equal((await actions.getPlayer(world, a)).player.health, 90);
        assert.equal((await actions.getPlayer(world, a)).player.food, 5);
        await actions.movePlayer(world, a, { from, dx: 1, dy: 0 });
        assert.deepEqual(await store.hGetAll(`g:${x},0`), { color: '#abcdef' });
        const view = await actions.getNearbyWorld(world, a, 2);
        assert.deepEqual(
          view.tiles.find((tile: any) => tile.position.x === x && tile.position.y === 0),
          {
            position: from,
            color: '#abcdef',
          },
        );
        await rejects(
          actions.changeTileColor(world, a, { from, color: '#000000' }),
          'stale_position',
        );
        await actions.movePlayer(world, b, { from: { x: x - 1, y: 0 }, dx: 1, dy: 0 });
        await actions.changeTileColor(world, b, { from, color: '#123456' });
        const document = await actions.createDocument(world, b, { content: 'painted tile' });
        await actions.dropDocument(world, b, { id: document.id });
        await actions.movePlayer(world, b, { from, dx: -1, dy: 0 });
        await actions.movePlayer(world, a, { from: { x: x + 1, y: 0 }, dx: -1, dy: 0 });
        assert((await actions.getPlayer(world, a)).documents.includes(document.id));
        await actions.dropFood(world, a, { amount: 2 });
        await actions.movePlayer(world, a, { from, dx: 1, dy: 0 });
        assert.equal(
          (await actions.movePlayer(world, a, { from: { x: x + 1, y: 0 }, dx: -1, dy: 0 }))
            .collected,
          2,
        );
        assert.equal(await store.hGet(`g:${x},0`, 'color'), '#123456');
        await auditWorld(sql!, store);
        await store.hSet(`g:${x},0`, 'color', 'invalid');
        await assert.rejects(auditWorld(sql!, store));
        await rejects(actions.getNearbyWorld(world, a, 2), 'invalid_state');
        await store.hSet(`g:${x},0`, 'color', '#123456');
      } finally {
        await new Promise<void>((resolve) => api.close(() => resolve()));
      }
    },
  );
  await t.test(
    'spawn uses SQL identities, remote separation, food and session replacement',
    async () => {
      const a = await fixture('Alice'),
        b = await fixture('Bob');
      const ap = (await actions.getPlayer(world, a)).player,
        bp = (await actions.getPlayer(world, b)).player;
      assert.equal(ap.health, 100);
      assert.equal(ap.food, 0);
      assert(
        Math.abs(ap.position.x - bp.position.x) + Math.abs(ap.position.y - bp.position.y) >= 10,
      );
      assert(
        (await actions.getNearbyWorld(world, a, 8)).tiles.some((tile: any) => tile.item?.food > 0),
      );
      const login = await actions.createSession(world, a.id);
      await rejects(actions.getPlayer(world, a), 'unauthorized');
      assert.deepEqual(
        (await actions.getPlayer(world, { id: a.id, token: login.token })).player,
        ap,
      );
    },
  );
  await t.test(
    'two contenders: exactly one enters; loser pays/collects nothing; departure food stays',
    async () => {
      const a = await fixture(),
        b = await fixture();
      const x = arena;
      arena += 100;
      await place(a, x - 1, 0, 90, 47);
      await place(b, x + 1, 0, 90, 47);
      await pile(x, 0, 8);
      await pile(x - 1, 0, 30);
      const before = await store.hGet('meta', 'totalFood');
      const rival = createClient({ socket: { path: socket, reconnectStrategy: false } });
      rival.on('error', () => {});
      await rival.connect();
      const outcomes = await Promise.allSettled([
        actions.movePlayer(world, a, { from: { x: x - 1, y: 0 }, dx: 1, dy: 0 }),
        actions.movePlayer({ sql: sql!, valkey: rival }, b, {
          from: { x: x + 1, y: 0 },
          dx: -1,
          dy: 0,
        }),
      ]);
      rival.destroy();
      assert.equal(outcomes.filter((o) => o.status === 'fulfilled').length, 1);
      const winner = outcomes.find((o) => o.status === 'fulfilled')!;
      if (winner.status === 'fulfilled') {
        assert.equal(winner.value.collected, 3);
        assert.equal(winner.value.remainder, 5);
      }
      assert.equal(await store.hGet(`g:${x},0`, 'food'), '5');
      assert.equal(await store.hGet(`g:${x - 1},0`, 'food'), '30');
      const loser = outcomes[0]!.status === 'rejected' ? a : b;
      const lp = (await actions.getPlayer(world, loser)).player;
      assert.equal(lp.food, 47);
      assert.equal(lp.health, 90);
      assert.equal(await store.hGet('meta', 'totalFood'), before);
      assert.equal(
        (await actions.getPlayer(world, a)).player.position.x === x ||
          (await actions.getPlayer(world, b)).player.position.x === x,
        true,
      );
    },
  );
  await t.test(
    'exact drop examples, idle reads, leaving and re-entering preserve ground food',
    async () => {
      for (const initial of [0, 2]) {
        const a = await fixture();
        const x = arena;
        arena += 100;
        await place(a, x, 0, 90, 8);
        if (initial) await pile(x, 0, initial);
        const drop = await actions.dropFood(world, a, { amount: 3 });
        assert.equal(drop.player.food, 5);
        assert.equal(drop.ground, initial + 3);
        assert.equal(drop.player.health, 90);
        for (let i = 0; i < 3; i++)
          assert.equal((await actions.getPlayer(world, a)).player.food, 5);
        await actions.movePlayer(world, a, { from: { x, y: 0 }, dx: 1, dy: 0 });
        assert.equal(await store.hGet(`g:${x},0`, 'food'), String(initial + 3));
        await actions.eatFood(world, a, { amount: 1 });
        const back = await actions.movePlayer(world, a, {
          from: { x: x + 1, y: 0 },
          dx: -1,
          dy: 0,
        });
        assert.equal(back.collected, initial + 3);
        assert.equal(back.remainder, 0);
        assert.equal(back.player.food, 7 + initial);
        assert.equal(await store.hGet(`g:${x},0`, 'food'), null);
        assert.equal(await store.hGet(`g:${x},0`, 'playerId'), a.id);
      }
    },
  );
  await t.test(
    'partial/current-tile drops, full-storage entry, eating and stale context',
    async () => {
      const a = await fixture();
      const x = arena;
      arena += 100;
      await place(a, x, 0, 90, 30);
      await pile(x, 0, 90);
      const drop = await actions.dropFood(world, a, { amount: 30 });
      assert.equal(drop.dropped, 10);
      assert.equal(drop.carried, 20);
      assert.equal(drop.player.health, 90);
      assert.equal(drop.player.position.x, x);
      await actions.eatFood(world, a, { amount: 999 });
      assert.equal((await actions.getPlayer(world, a)).player.food, 10);
      assert.equal(await store.hGet(`g:${x},0`, 'food'), '100');
      await rejects(actions.eatFood(world, a, { amount: 1 }), 'nothing_to_eat');
      await place(a, x, 0, 90, 50);
      await pile(x + 1, 0, 8);
      const move = await actions.movePlayer(world, a, { from: { x, y: 0 }, dx: 1, dy: 0 });
      assert.equal(move.collected, 0);
      assert.equal(move.remainder, 8);
      const state = await snapshot();
      await rejects(
        actions.movePlayer(world, a, { from: { x, y: 0 }, dx: 1, dy: 0 }),
        'stale_position',
      );
      assert.deepEqual(await snapshot(), state);
    },
  );
  await t.test(
    'documents: UTF-8 text, carrier controls, in-place edits and physical exchange',
    async () => {
      const a = await fixture(),
        b = await fixture();
      const x = arena;
      arena += 100;
      await place(a, x, 0);
      await place(b, x + 1, 0, 90, 50);
      const original = await actions.createDocument(world, a, { content: '' });
      const other = await actions.createDocument(world, a, { content: 'other' });
      await actions.editDocument(world, a, { id: original.id, content: 'سند 🌍' });
      assert.equal(
        (await sql!.query('SELECT count(*) FROM documents WHERE id=$1', [original.id]))[0].count,
        '1',
      );
      assert.equal((await actions.readDocument(world, a, { id: other.id })).content, 'other');
      await rejects(actions.readDocument(world, b, { id: original.id }), 'not_carried');
      await actions.dropDocument(world, a, { id: original.id });
      assert.equal(await store.hGet(`g:${x},0`, 'playerId'), a.id);
      await rejects(actions.dropFood(world, a, { amount: 1 }), 'ground_full');
      await rejects(actions.dropDocument(world, a, { id: other.id }), 'ground_full');
      await actions.movePlayer(world, a, { from: { x, y: 0 }, dx: 0, dy: 1 });
      assert.equal(await store.hGet(`g:${x},0`, 'contentId'), original.id);
      const pickup = await actions.movePlayer(world, b, {
        from: { x: x + 1, y: 0 },
        dx: -1,
        dy: 0,
      });
      assert.equal(pickup.documentId, original.id);
      assert.equal(pickup.player.food, 50);
      assert.equal((await actions.readDocument(world, b, { id: original.id })).content, 'سند 🌍');
      await actions.deleteDocument(world, b, { id: original.id });
      await rejects(actions.readDocument(world, b, { id: original.id }), 'not_carried');
      assert.equal((await actions.readDocument(world, a, { id: other.id })).content, 'other');
    },
  );
  await t.test(
    'HTTP attacks validate reach, drop an absent victim inventory, and respawn without victim commands',
    async () => {
      const a = await fixture('Attacker'),
        b = await fixture('Absent victim');
      const x = arena;
      arena += 100;
      await place(a, x, 0, 90, 0);
      await place(b, x + 1, 1, 1, 9);
      const doc = await actions.createDocument(world, b, { content: 'loot remains readable سند' });
      const headers = {
        'content-type': 'application/json',
        authorization: `Bearer ${a.token}`,
        'x-player-id': a.id,
      };
      server = createHealthServer(async () => {}, world);
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      assert(address && typeof address !== 'string');
      const base = `http://127.0.0.1:${address.port}`;
      const post = (path: string, body: unknown) =>
        fetch(base + path, { method: 'POST', headers, body: JSON.stringify(body) });
      try {
        for (const targetId of [a.id, b.id]) {
          const before = await snapshot();
          const rejected = await post('/attack', { targetId });
          assert.equal(rejected.status, 409);
          assert.equal((await rejected.json()).error, 'out_of_reach');
          assert.deepEqual(await snapshot(), before);
        }
        await place(b, x + 1, 0, 1, 9);
        const before = await snapshot();
        const attacked = await post('/attack', { targetId: b.id });
        assert.equal(attacked.status, 200);
        const result = await attacked.json();
        assert.equal(result.player.health, 89);
        assert.equal(result.target.id, b.id);
        assert.equal(result.target.health, 100);
        assert.equal(result.target.food, 0);
        assert(
          Math.abs(result.target.position.x - (x + 1)) + Math.abs(result.target.position.y) >= 20,
        );
        const victim = await actions.getPlayer(world, b);
        assert.deepEqual(victim.documents, []);
        assert.deepEqual(victim.player.position, result.target.position);
        assert.equal(await store.hGet(`g:${x + 1},0`, 'playerId'), null);
        const added = Object.entries(await snapshot()).filter(
          ([key]) => key.startsWith('g:') && !(key in before),
        );
        assert.equal(added.filter(([, value]) => (value as any).food === '9').length, 1);
        const docs = added.filter(([, value]) => (value as any).contentId === doc.id);
        assert.equal(docs.length, 1);
        const [gx, gy] = docs[0]![0].slice(2).split(',').map(Number) as [number, number];
        await place(a, gx - 1, gy, 90, 0);
        const picked = await post('/move', { from: { x: gx - 1, y: gy }, dx: 1, dy: 0 });
        assert.equal(picked.status, 200);
        assert.equal((await picked.json()).documentId, doc.id);
        const read = await post('/documents/read', { id: doc.id });
        assert.equal(read.status, 200);
        assert.equal((await read.json()).content, 'loot remains readable سند');
        assert.equal((await post('/respawn', {})).status, 404);
      } finally {
        await new Promise<void>((resolve) => server!.close(() => resolve()));
        server = undefined;
      }
    },
  );
  await t.test(
    'an attacker spending their last health still damages the target before automatically respawning',
    async () => {
      const a = await fixture(),
        b = await fixture();
      const x = arena;
      arena += 100;
      await place(a, x, 0, 1, 6);
      await place(b, x + 1, 0, 5, 4);
      const doc = await actions.createDocument(world, a, { content: 'last attack' });
      const kept = await actions.createDocument(world, b, { content: 'survivor' });
      const attack = await actions.attackPlayer(world, a, { targetId: b.id });
      assert.equal(attack.player.health, 100);
      assert.equal(attack.player.food, 0);
      assert.equal(attack.target.health, 4);
      assert.equal(attack.target.food, 4);
      assert.deepEqual(attack.target.position, { x: x + 1, y: 0 });
      assert.deepEqual((await actions.getPlayer(world, a)).documents, []);
      assert.deepEqual((await actions.getPlayer(world, b)).documents, [kept.id]);
      const drops = [];
      for (const key of await store.keys('g:*'))
        if ((await store.hGet(key, 'contentId')) === doc.id) drops.push(key);
      assert.equal(drops.length, 1);
      assert.equal(await store.hGet(`g:${x},0`, 'playerId'), null);
    },
  );
  await t.test(
    'sign-in automatically recovers a dead Player saved by an earlier version',
    async () => {
      const a = await fixture();
      const x = arena;
      arena += 100;
      await place(a, x, 0, 0, 0);
      const session = await actions.createSession(world, a.id);
      const current = await actions.getPlayer(world, { id: a.id, token: session.token });
      assert.equal(current.player.id, a.id);
      assert.equal(current.player.health, 100);
      assert.equal(current.player.food, 0);
      assert(Math.abs(current.player.position.x - x) + Math.abs(current.player.position.y) >= 20);
      assert.equal(await store.hGet(`g:${x},0`, 'playerId'), null);
    },
  );
  await t.test(
    'mutual final-health attacks drop both inventories once and automatically respawn both players',
    async () => {
      const a = await fixture(),
        b = await fixture();
      const x = arena;
      arena += 100;
      await place(a, x, 0, 1, 8);
      await place(b, x + 1, 0, 1, 7);
      await pile(x, 0, 5);
      const docs = [
        await actions.createDocument(world, a, { content: 'money' }),
        await actions.createDocument(world, a, { content: 'second paper' }),
        await actions.createDocument(world, b, { content: 'other inventory' }),
      ];
      const before = await snapshot();
      const attack = await actions.attackPlayer(world, a, { targetId: b.id });
      for (const [actor, player, oldX] of [
        [a, attack.player, x],
        [b, attack.target, x + 1],
      ] as const) {
        assert.equal(player.id, actor.id);
        assert.equal(player.health, 100);
        assert.equal(player.food, 0);
        const current = await actions.getPlayer(world, actor);
        assert.deepEqual(current.player.position, player.position);
        assert.deepEqual(current.documents, []);
        assert(Math.abs(player.position.x - oldX) + Math.abs(player.position.y) >= 20);
        assert.equal(await store.hGet(`g:${oldX},0`, 'playerId'), null);
        assert.equal(
          await store.hGet(`g:${player.position.x},${player.position.y}`, 'playerId'),
          actor.id,
        );
        assert(
          (await actions.getNearbyWorld(world, actor, 8)).tiles.some(
            (tile: any) => tile.item?.food > 0,
          ),
        );
      }
      assert.equal(await store.hGet(`g:${x},0`, 'food'), '5');
      const added = Object.entries(await snapshot()).filter(
        ([key]) => key.startsWith('g:') && !(key in before),
      );
      const food = added
        .map(([, value]) => Number((value as any).food ?? 0))
        .filter(Boolean)
        .sort((a, b) => a - b);
      assert.deepEqual(
        food.filter((amount) => amount !== 20),
        [7, 8],
      );
      assert.equal(
        Number(await store.hGet('meta', 'totalFood')),
        Number((before.meta as any).totalFood) + food.filter((amount) => amount === 20).length * 20,
      );
      for (const doc of docs) {
        const locations = added.filter(([, value]) => (value as any).contentId === doc.id);
        assert.equal(locations.length, 1);
        assert.equal(
          (await sql!.query('SELECT id FROM documents WHERE id=$1', [doc.id])).length,
          1,
        );
      }
      const after = await snapshot();
      await rejects(actions.attackPlayer(world, a, { targetId: b.id }), 'out_of_reach');
      await rejects(
        actions.movePlayer(world, a, { from: { x, y: 0 }, dx: 1, dy: 0 }),
        'stale_position',
      );
      assert.deepEqual(await snapshot(), after);
      const visitor = await fixture();
      await place(visitor, x, -1, 90, 0);
      const entered = await actions.movePlayer(world, visitor, {
        from: { x, y: -1 },
        dx: 0,
        dy: 1,
      });
      assert.equal(entered.collected, 5);
    },
  );
  await t.test(
    'attack and collection validate in authority arrival order with no priority pass',
    async () => {
      for (const first of ['move', 'attack']) {
        const attacker = await fixture(),
          traveler = await fixture();
        const x = arena;
        arena += 100;
        await place(attacker, x + 1, 0, 5, 0);
        await place(traveler, x, 0, 2, 0);
        await pile(x, 1, 3);
        const before = await store.hGet('meta', 'totalFood');
        const move = () => actions.movePlayer(world, traveler, { from: { x, y: 0 }, dx: 0, dy: 1 });
        const attack = () => actions.attackPlayer(world, attacker, { targetId: traveler.id });
        if (first === 'move') {
          await move();
          await rejects(attack(), 'out_of_reach');
          assert.equal((await actions.getPlayer(world, attacker)).player.health, 5);
          assert.equal((await actions.getPlayer(world, traveler)).player.health, 1);
        } else {
          await attack();
          await move();
          assert.equal((await actions.getPlayer(world, attacker)).player.health, 4);
          assert.equal((await actions.getPlayer(world, traveler)).player.health, 100);
          assert.equal((await actions.getPlayer(world, traveler)).player.food, 0);
        }
        assert([0, 20].includes(Number(await store.hGet('meta', 'totalFood')) - Number(before))); // Spawn supply may add 20 food.
      }
    },
  );
  await t.test(
    'movement death includes newly collected food and preserves destination remainder',
    async () => {
      const a = await fixture();
      const x = arena;
      arena += 100;
      await place(a, x, 0, 1, 47);
      await pile(x + 1, 0, 8);
      const before = await store.hGet('meta', 'totalFood');
      const move = await actions.movePlayer(world, a, { from: { x, y: 0 }, dx: 1, dy: 0 });
      assert.equal(move.collected, 3);
      assert.equal(move.remainder, 5);
      assert.equal(move.player.health, 100);
      assert.equal(move.player.food, 0);
      assert.equal(await store.hGet(`g:${x + 1},0`, 'food'), '5');
      assert([0, 20].includes(Number(await store.hGet('meta', 'totalFood')) - Number(before))); // Spawn supply may add 20 food.
      assert(
        (
          await Promise.all((await store.keys('g:*')).map((key) => store.hGet(key, 'food')))
        ).includes('50'),
      );
    },
  );
  await t.test(
    'ten-health combat fixtures match one, two and five attacker damage arithmetic',
    async () => {
      for (const attackers of [1, 2, 5]) {
        const target = await fixture();
        const x = arena;
        arena += 100;
        await place(target, x, 0, 10);
        const participants = await Promise.all(Array.from({ length: attackers }, () => fixture()));
        for (let i = 0; i < participants.length; i++) {
          const actor = participants[i]!;
          await place(actor, x + 1, 0, 10);
          let result: any;
          for (let hit = 0; hit < 10 / attackers; hit++)
            result = await actions.attackPlayer(world, actor, { targetId: target.id });
          assert.equal(result.player.health, attackers === 1 ? 100 : 10 - 10 / attackers);
          // Fixture relocation isolates attack costs from travel costs in the arithmetic example.
          if (attackers > 1) await place(actor, x + 10 + i * 2, 0, result.player.health);
        }
        assert.equal((await actions.getPlayer(world, target)).player.health, 100);
      }
    },
  );
  await t.test(
    'capacity-10 fixture gives 7/10/8 -> 10 carried and 5 ground; crowded death expands bounds',
    async () => {
      const isolated = createClient({
        database: 3,
        socket: { path: socket, reconnectStrategy: false },
      });
      isolated.on('error', () => {});
      await isolated.connect();
      try {
        const row = await sql!.query(
          'INSERT INTO players(email,password_hash) VALUES($1,$2) RETURNING id',
          [`${randomUUID()}@example.invalid`, 'fixture'],
        );
        const identity = (
          await sql!.query('SELECT authority_id FROM world_storage WHERE singleton')
        )[0].authority_id;
        await isolated.eval(worldScript, {
          arguments: [
            JSON.stringify({
              command: {
                type: 'init',
                authorityId: identity,
                capacity: 10,
                groundCapacity: 100,
                seed: 12345,
                now: 0,
              },
            }),
          ],
        });
        const model = { sql: sql!, valkey: isolated };
        const session = await actions.createSession(model, row[0].id, 'fixture');
        const actor = { id: session.playerId, token: session.token };
        assert.equal((await actions.getPlayer(model, actor)).foodCapacity, 10);
        const old = await isolated.hGetAll(`p:${actor.id}`),
          x = Number(old.x),
          y = Number(old.y);
        const existing = Number((await isolated.hGet(`g:${x + 1},${y}`, 'food')) ?? 0);
        await isolated.hSet(`p:${actor.id}`, 'food', '7');
        await isolated.hSet(`g:${x + 1},${y}`, 'food', '8');
        await isolated.hIncrBy('meta', 'totalFood', 7 + 8 - existing);
        const move = await actions.movePlayer(model, actor, { from: { x, y }, dx: 1, dy: 0 });
        assert.equal(move.player.food, 10);
        assert.equal(move.collected, 3);
        assert.equal(move.remainder, 5);
        for (const key of await isolated.keys('g:*')) await isolated.del(key);
        await isolated.hSet(`p:${actor.id}`, { x: '-1', y: '0', health: '1', food: '5' });
        await isolated.hSet('g:-1,0', 'playerId', actor.id);
        await isolated.hSet('meta', {
          minX: '-40',
          maxX: '40',
          minY: '-40',
          maxY: '40',
          sumX: '-1',
          sumY: '0',
          totalFood: String(81 * 81 + 5),
        });
        const batch = isolated.multi();
        for (let gx = -40; gx <= 40; gx++)
          for (let gy = -40; gy <= 40; gy++) batch.hSet(`g:${gx},${gy}`, 'food', '1');
        await batch.exec();
        const death = await actions.movePlayer(model, actor, {
          from: { x: -1, y: 0 },
          dx: 1,
          dy: 0,
        });
        assert.equal(death.player.health, 100);
        assert.equal(death.player.food, 0);
        const extent = await isolated.hGetAll('meta');
        assert(
          Number(extent.minX) < -40 ||
            Number(extent.maxX) > 40 ||
            Number(extent.minY) < -40 ||
            Number(extent.maxY) > 40,
        );
        assert([0, 20].includes(Number(extent.totalFood) - (81 * 81 + 5)));
        assert.equal((await auditWorld(sql!, isolated)).players, 1);
      } finally {
        isolated.destroy();
      }
    },
  );
  await t.test(
    'wrong-type preflight and injected mid-commit failures preserve exact stored state',
    async () => {
      const a = await fixture();
      const x = arena;
      arena += 100;
      await place(a, x, 0, 90, 8);
      let before = await snapshot();
      const raw = await store.eval(worldScript, {
        arguments: [
          JSON.stringify({
            playerId: a.id,
            token: a.token,
            command: { type: 'dropFood', amount: 3 },
            failAfter: 1,
          }),
        ],
      });
      assert.equal(JSON.parse(String(raw)).error, 'store_failure');
      assert.deepEqual(await snapshot(), before);
      await store.set(`g:${x + 1},0`, 'wrong-type');
      before = await snapshot();
      await rejects(
        actions.movePlayer(world, a, { from: { x, y: 0 }, dx: 1, dy: 0 }),
        'invalid_state',
      );
      assert.deepEqual(await snapshot(), before);
      await store.del(`g:${x + 1},0`);
      const b = await fixture();
      await place(a, x, 0, 1, 8);
      await place(b, x + 1, 0, 1, 7);
      await actions.createDocument(world, a, { content: 'rollback paper' });
      before = await snapshot();
      for (const failAfter of [1, 3, 6]) {
        const raw = await store.eval(worldScript, {
          arguments: [
            JSON.stringify({
              playerId: a.id,
              token: a.token,
              command: { type: 'attack', targetId: b.id },
              failAfter,
            }),
          ],
        });
        assert.equal(JSON.parse(String(raw)).error, 'store_failure');
        assert.deepEqual(await snapshot(), before);
      }
    },
  );
  await t.test(
    'edits serialize in one row; SQL failure, maintenance and lost custody roll back content',
    async () => {
      const a = await fixture();
      const x = arena;
      arena += 100;
      await place(a, x, 0);
      const document = await actions.createDocument(world, a, { content: 'old' });
      const edits = await Promise.allSettled(
        ['one', 'two'].map((content) =>
          actions.editDocument(world, a, { id: document.id, content }),
        ),
      );
      assert.equal(edits.filter((e) => e.status === 'fulfilled').length, 2);
      const current = await actions.readDocument(world, a, { id: document.id });
      assert(['one', 'two'].includes(current.content));
      const state = await snapshot();
      const unavailable = new Proxy(sql!, {
        get(target, key) {
          if (key === 'transaction')
            return async () => {
              throw new Error('injected SQL failure');
            };
          return Reflect.get(target, key, target);
        },
      });
      await assert.rejects(
        actions.editDocument({ sql: unavailable, valkey: store }, a, {
          id: document.id,
          content: 'lost',
        }),
        /injected SQL failure/,
      );
      assert.deepEqual(await snapshot(), state);
      await store.hSet('meta', 'maintenance', 'test');
      await rejects(
        actions.editDocument(world, a, { id: document.id, content: 'not backed up' }),
        'maintenance',
      );
      await store.hDel('meta', 'maintenance');
      assert.equal(
        (await actions.readDocument(world, a, { id: document.id })).content,
        current.content,
      );
      const interrupted = new Proxy(sql!, {
        get(target, key) {
          if (key === 'transaction')
            return (work: (manager: EntityManager) => Promise<unknown>) =>
              target.transaction(async (manager) =>
                work(
                  new Proxy(manager, {
                    get(target, key) {
                      if (key === 'getRepository')
                        return (entity: Parameters<DataSource['getRepository']>[0]) => {
                          const repository = target.getRepository(entity);
                          return new Proxy(repository, {
                            get(target, key) {
                              if (key === 'update')
                                return async (id: string, value: { content: string }) => {
                                  const result = await target.update(id, value);
                                  await actions.dropDocument(world, a, { id });
                                  return result;
                                };
                              return Reflect.get(target, key, target);
                            },
                          });
                        };
                      return Reflect.get(target, key, target);
                    },
                  }),
                ),
              );
          return Reflect.get(target, key, target);
        },
      });
      await rejects(
        actions.editDocument({ sql: interrupted, valkey: store }, a, {
          id: document.id,
          content: 'not published',
        }),
        'not_carried',
      );
      assert.equal(
        (await sql!.query('SELECT content FROM documents WHERE id=$1', [document.id]))[0].content,
        current.content,
      );
      assert.equal(await store.hGet(`g:${x},0`, 'contentId'), document.id);
    },
  );
  await t.test(
    'OOM rejects writes without inventory loss; read-only resynchronization still works',
    async () => {
      const a = await fixture();
      const x = arena;
      arena += 100;
      await place(a, x, 0, 90, 8);
      const before = await snapshot();
      await store.configSet('maxmemory', '1');
      try {
        await assert.rejects(
          actions.eatFood(world, a, { amount: 1 }),
          (error) => error instanceof ApiError && error.status === 503,
        );
        assert.equal((await actions.getPlayer(world, a)).player.food, 8);
        assert.deepEqual(await snapshot(), before);
      } finally {
        await store.configSet('maxmemory', '64mb');
      }
    },
  );
  await t.test(
    'HTTP signup/login, password hashes, private views and forged commands',
    async () => {
      server = createHealthServer(async () => {}, world);
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      assert(address && typeof address !== 'string');
      const base = `http://127.0.0.1:${address.port}`;
      const credentials = {
        email: `${randomUUID()}@example.invalid`,
        password: 'short',
        name: 'Alice',
      };
      async function post(path: string, data: unknown, headers: Record<string, string> = {}) {
        return fetch(base + path, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...headers },
          body: JSON.stringify(data),
        });
      }
      const signup = await post('/auth/signup', credentials);
      assert.equal(signup.status, 200);
      const registered = (await signup.json()) as any;
      const headers = {
        'x-player-id': registered.playerId,
        authorization: `Bearer ${registered.token}`,
      };
      const me = await fetch(base + '/me', { headers });
      assert.equal(me.status, 200);
      assert(!JSON.stringify(await me.json()).includes(registered.token));
      const row = await sql!.query('SELECT email,password_hash FROM players WHERE id=$1', [
        registered.playerId,
      ]);
      assert.equal(row[0].email, credentials.email.toLowerCase());
      assert.match(row[0].password_hash, /^\$2b\$12\$/);
      assert(!row[0].password_hash.includes(credentials.password));
      assert.equal((await post('/auth/signup', credentials)).status, 409);
      assert.equal(
        (await post('/auth/signup', { ...credentials, password: 'a'.repeat(73) })).status,
        400,
      );
      assert.equal(
        (await post('/auth/login', { email: credentials.email, password: '🌍'.repeat(19) })).status,
        400,
      );
      assert.equal((await post('/auth/logout', { health: 100 }, headers)).status, 400);
      assert.equal((await post('/commands', { type: 'eat', amount: 1 }, headers)).status, 404);
      for (const body of ['{', Buffer.from([0x7b, 0x22, 0xc3, 0x28, 0x22, 0x7d])]) {
        const response = await fetch(base + '/eat', {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body,
        });
        assert.equal(response.status, 400);
        assert.equal(((await response.json()) as { error: string }).error, 'invalid_json');
      }
      assert.equal(
        (
          await fetch(base + '/eat', {
            method: 'POST',
            headers: { ...headers, 'content-type': 'text/plain' },
            body: '{}',
          })
        ).status,
        415,
      );
      assert.equal(
        (await post('/documents/create', { content: 'x'.repeat(4 * 1024 * 1024 + 1) }, headers))
          .status,
        400,
      );
      assert.equal((await post('/eat', { content: 'x'.repeat(1024 * 1024) }, headers)).status, 413);
      const content = '🌍'.repeat(1024 * 1024);
      const created = await post('/documents/create', { content }, headers);
      assert.equal(created.status, 200);
      const paper = (await created.json()) as { id: string };
      assert.equal(
        (
          (await (await post('/documents/read', { id: paper.id }, headers)).json()) as {
            content: string;
          }
        ).content,
        content,
      );
      assert.equal(
        (
          await post(
            '/documents/edit',
            { id: paper.id, content: '\x01'.repeat(4 * 1024 * 1024) },
            headers,
          )
        ).status,
        200,
      );
      assert.equal(
        (
          await post(
            '/documents/edit',
            { id: paper.id, content: '🌍'.repeat(1024 * 1024) + 'x' },
            headers,
          )
        ).status,
        400,
      );
      assert.equal((await post('/documents/copy', { id: paper.id }, headers)).status, 404);
      const invalid = await post('/eat', { amount: 1, health: 100 }, headers);
      assert.equal(invalid.status, 400);
      assert.deepEqual(await invalid.json(), { error: 'invalid_input' });
      const rejectedPassword = 'private-invalid-password-' + 'x'.repeat(73);
      const rejected = await post('/auth/login', {
        email: credentials.email,
        password: rejectedPassword,
      });
      assert.equal(rejected.status, 400);
      const rejectedBody = await rejected.text();
      assert.deepEqual(JSON.parse(rejectedBody), { error: 'invalid_input' });
      assert(!rejectedBody.includes(rejectedPassword));
      assert(!rejectedBody.includes(credentials.email));
      const invalidNested = await post(
        '/move',
        { from: { x: 0, y: 0, health: 100 }, dx: 1, dy: 0 },
        headers,
      );
      assert.equal(invalidNested.status, 400);
      assert.equal((await post('/eat', { amount: '1' }, headers)).status, 400);
      const bad = await post('/auth/login', {
        email: credentials.email,
        password: 'wrong password long enough',
      });
      assert.equal(bad.status, 401);
      const login = await post('/auth/login', {
        email: credentials.email,
        password: credentials.password,
      });
      assert.equal(login.status, 200);
      assert.equal((await fetch(base + '/me', { headers })).status, 401);
      const fresh = (await login.json()) as any;
      const freshHeaders = { ...headers, authorization: `Bearer ${fresh.token}` };
      const view = await fetch(base + '/view?radius=8', { headers: freshHeaders });
      assert.equal(view.status, 200);
      const rendered = JSON.stringify(await view.json());
      assert(
        !rendered.includes('token') &&
          !rendered.includes('password_hash') &&
          !rendered.includes('email'),
      );
      const logout = await post('/auth/logout', {}, freshHeaders);
      assert.equal(logout.status, 200);
      assert.equal((await fetch(base + '/me', { headers: freshHeaders })).status, 401);
      const child = spawn(process.execPath, ['scripts/client.ts'], {
        env: {
          ...process.env,
          WORLD_EMAIL: credentials.email,
          WORLD_PASSWORD: credentials.password,
          WORLD_API_URL: base,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdout = '',
        stderr = '';
      child.stdout.on('data', (chunk) => (stdout += chunk));
      child.stderr.on('data', (chunk) => (stderr += chunk));
      child.stdin.end('me\nview\n');
      const [exit] = await once(child, 'exit');
      assert.equal(exit, 0, stderr);
      assert(stdout.includes('Alice'));
      assert(!stdout.includes('"token"'));
      const attempts = await Promise.all(
        [1, 2, 3].map(() =>
          post('/auth/login', { email: credentials.email, password: 'wrong password long enough' }),
        ),
      );
      assert(attempts.some((response) => response.status === 503));
      assert(attempts.some((response) => response.status === 401));
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    },
  );
  await t.test('browser signs in and sends commands directly with a server cookie', async () => {
    const api = createHealthServer(async () => {}, world);
    api.listen(0, '127.0.0.1');
    await once(api, 'listening');
    const base = `http://127.0.0.1:${(api.address() as { port: number }).port}`;
    const origin = process.env.FRONTEND_ORIGIN ?? 'http://127.0.0.1:5173';
    const clients: WebSocket[] = [];
    try {
      const credentials = {
        email: `${randomUUID()}@example.invalid`,
        password: 'direct browser test password',
        name: 'Direct browser',
      };
      const signup = await fetch(base + '/auth/signup', {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify(credentials),
      });
      assert.equal(signup.status, 200);
      assert.equal(signup.headers.get('access-control-allow-origin'), origin);
      assert(!JSON.stringify(await signup.json()).includes('token'));
      const login = await fetch(base + '/auth/login', {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({ email: credentials.email, password: credentials.password }),
      });
      assert.equal(login.status, 200);
      const data = (await login.json()) as { playerId: string; token?: string };
      assert.equal(data.token, undefined);
      const setCookie = login.headers.get('set-cookie')!;
      assert.match(setCookie, /HttpOnly/);
      assert.match(setCookie, /SameSite=Strict/);
      const cookie = setCookie.split(';')[0]!;
      assert.equal((await fetch(base + '/me', { headers: { origin, cookie } })).status, 200);
      assert.equal(
        (
          await fetch(base + '/rename', {
            method: 'POST',
            headers: { cookie, 'content-type': 'application/json' },
            body: JSON.stringify({ name: 'forged' }),
          })
        ).status,
        403,
      );
      const wsUrl = base.replace('http:', 'ws:') + '/socket';
      const anonymous = new WebSocket(wsUrl, { origin });
      clients.push(anonymous);
      assert.equal((await once(anonymous, 'close'))[0], 4001);
      const denied = new WebSocket(wsUrl, { origin: 'https://other.invalid', headers: { cookie } });
      clients.push(denied);
      const rejected = await new Promise<number>((resolve) => {
        denied.on('error', () => {});
        denied.on('unexpected-response', (_request, response) => {
          response.resume();
          denied.terminate();
          resolve(response.statusCode!);
        });
      });
      assert.equal(rejected, 401);
      const ws = new WebSocket(wsUrl, { origin, headers: { cookie } });
      clients.push(ws);
      const messages: any[] = [];
      ws.on('message', (raw) => messages.push(JSON.parse(raw.toString())));
      async function waitFor(predicate: (message: any) => boolean) {
        for (let i = 0; i < 200; i++) {
          const message = messages.find(predicate);
          if (message) return message;
          await delay(10);
        }
        assert.fail('Direct browser socket response did not arrive');
      }
      await waitFor((message) => message.type === 'state');
      const id = randomUUID();
      ws.send(JSON.stringify({ id, command: 'rename', body: { name: 'Direct WS' } }));
      const result = await waitFor((message) => message.id === id);
      assert.equal(result.result.player.name, 'Direct WS');
      const closed = once(ws, 'close');
      const logout = await fetch(base + '/auth/logout', {
        method: 'POST',
        headers: { origin, cookie, 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(logout.status, 200);
      assert.match(logout.headers.get('set-cookie')!, /Expires=Thu, 01 Jan 1970/);
      assert.equal((await closed)[0], 4001);
      assert.equal((await fetch(base + '/me', { headers: { origin, cookie } })).status, 401);
    } finally {
      for (const ws of clients) ws.terminate();
      await new Promise<void>((resolve) => api.close(() => resolve()));
    }
  });
  await t.test(
    'private RustFS avatar upload, validation, replacement and world views',
    { skip: !process.env.S3_ENDPOINT },
    async () => {
      const storage = createAvatarStorage()!;
      storage.bucket = `world-test-${randomUUID()}`;
      const actor = await fixture('Avatar player');
      const api = createHealthServer(async () => {}, world);
      world.avatars = storage;
      let ws: WebSocket | undefined;
      try {
        await storage.client.send(new CreateBucketCommand({ Bucket: storage.bucket }));
        api.listen(0, '127.0.0.1');
        await once(api, 'listening');
        const port = (api.address() as { port: number }).port;
        const base = `http://127.0.0.1:${port}`;
        const image = await sharp({
          create: { width: 64, height: 48, channels: 3, background: '#2859bd' },
        })
          .png()
          .toBuffer();
        const headers = {
          'content-type': 'image/png',
          origin: process.env.FRONTEND_ORIGIN ?? 'http://127.0.0.1:5173',
          cookie: `world_session=${encodeURIComponent(JSON.stringify({ playerId: actor.id, token: actor.token }))}`,
        };
        ws = new WebSocket(base.replace('http:', 'ws:') + '/socket', { headers });
        const messages: any[] = [];
        ws.on('message', (raw) => messages.push(JSON.parse(raw.toString())));
        async function waitForAvatar() {
          for (let i = 0; i < 200; i++) {
            if (
              messages.some((message) => message.type === 'avatar' && message.playerId === actor.id)
            )
              return;
            await delay(10);
          }
          assert.fail('Avatar refresh notification missing');
        }
        await once(ws, 'message');
        const missing = await fetch(`${base}/avatars/${actor.id}`);
        assert.equal(missing.status, 404);
        assert.equal(missing.headers.get('cache-control'), 'no-store');
        const upload = await fetch(`${base}/avatar`, { method: 'POST', headers, body: image });
        assert.equal(upload.status, 200);
        const { avatarUrl } = (await upload.json()) as { avatarUrl: string };
        assert.equal(avatarUrl, `/avatars/${actor.id}`);
        await waitForAvatar();
        // World snapshots must remain independent of PostgreSQL after authentication.
        const withoutSql = { ...world, sql: undefined } as unknown as Stores;
        const current = await actions.getPlayer(withoutSql, actor);
        assert.equal(current.player.avatarUrl, avatarUrl);
        const view = await actions.getNearbyWorld(withoutSql, actor, 8);
        assert.equal(
          view.tiles.find((tile: any) => tile.player?.id === actor.id).player.avatarUrl,
          avatarUrl,
        );
        const downloaded = await fetch(base + avatarUrl);
        assert.equal(downloaded.status, 200);
        assert.equal(downloaded.headers.get('content-type'), 'image/webp');
        assert.equal(downloaded.headers.get('cache-control'), 'no-store');
        const firstImage = Buffer.from(await downloaded.arrayBuffer());
        const metadata = await sharp(firstImage).metadata();
        assert.equal(metadata.width, 256);
        assert.equal(metadata.height, 256);
        const key = avatarUrl.slice('/avatars/'.length);
        const anonymous = await fetch(`${process.env.S3_ENDPOINT}/${storage.bucket}/${key}`);
        assert.ok([401, 403].includes(anonymous.status));
        assert.equal(
          (await fetch(`${base}/avatar`, { method: 'POST', headers, body: 'not an image' })).status,
          400,
        );
        assert.equal(
          (
            await fetch(`${base}/avatar`, {
              method: 'POST',
              headers,
              body: Buffer.alloc(2 * 1024 * 1024 + 1),
            })
          ).status,
          413,
        );
        assert.equal(
          (
            await fetch(`${base}/avatar`, {
              method: 'POST',
              headers: { ...headers, authorization: `Bearer ${'a'.repeat(64)}` },
              body: image,
            })
          ).status,
          401,
        );
        assert.equal((await actions.getPlayer(world, actor)).player.avatarUrl, avatarUrl);
        messages.length = 0;
        const replacement = await sharp({
          create: { width: 64, height: 48, channels: 3, background: '#ff0000' },
        })
          .png()
          .toBuffer();
        const replaced = await fetch(`${base}/avatar`, {
          method: 'POST',
          headers,
          body: replacement,
        });
        assert.equal(replaced.status, 200);
        const next = (await replaced.json()) as { avatarUrl: string };
        assert.equal(next.avatarUrl, avatarUrl);
        assert.equal((await actions.getPlayer(world, actor)).player.avatarUrl, next.avatarUrl);
        await waitForAvatar();
        const refreshed = await fetch(base + avatarUrl);
        assert.notDeepEqual(Buffer.from(await refreshed.arrayBuffer()), firstImage);
        const objects = await storage.client.send(
          new ListObjectsV2Command({ Bucket: storage.bucket }),
        );
        assert.deepEqual(
          objects.Contents?.map(({ Key }) => Key),
          [actor.id],
        );
      } finally {
        ws?.terminate();
        if (api.listening) await new Promise<void>((resolve) => api.close(() => resolve()));
        const objects = await storage.client.send(
          new ListObjectsV2Command({ Bucket: storage.bucket }),
        );
        if (objects.Contents?.length)
          await storage.client.send(
            new DeleteObjectsCommand({
              Bucket: storage.bucket,
              Delete: { Objects: objects.Contents.map(({ Key }) => ({ Key: Key! })) },
            }),
          );
        await storage.client.send(new DeleteBucketCommand({ Bucket: storage.bucket }));
        storage.client.destroy();
        delete world.avatars;
      }
    },
  );
  await t.test(
    'WebSocket commands push nearby state, reject forged actions, and revoke sessions',
    async () => {
      const a = await fixture('Socket Alice'),
        b = await fixture('Socket Bob'),
        far = await fixture('Far away');
      const x = arena;
      arena += 100;
      await place(a, x, x, 90, 5);
      await place(b, x + 1, x, 90, 5);
      await place(far, x + 80, x, 90, 5);
      server = createHealthServer(async () => {}, world);
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      assert(address && typeof address !== 'string');
      const base = `ws://127.0.0.1:${address.port}/socket`;
      const clients: WebSocket[] = [];
      async function connect(actor: Actor) {
        const messages: any[] = [];
        const ws = new WebSocket(base, {
          headers: { authorization: `Bearer ${actor.token}`, 'x-player-id': actor.id },
        });
        clients.push(ws);
        ws.on('message', (data) => messages.push(JSON.parse(data.toString())));
        await once(ws, 'open');
        async function waitFor(predicate: (value: any) => boolean) {
          for (let i = 0; i < 200; i++) {
            const result = messages.find(predicate);
            if (result) return result;
            await delay(10);
          }
          assert.fail('Expected WebSocket message did not arrive');
        }
        await waitFor((message) => message.type === 'state');
        async function command(command: string, body: unknown) {
          const id = randomUUID();
          ws.send(JSON.stringify({ id, command, body }));
          return waitFor((message) => message.type === 'result' && message.id === id);
        }
        return { ws, messages, waitFor, command };
      }
      try {
        const missing = new WebSocket(base, {
          headers: {
            authorization: `Bearer ${'a'.repeat(64)}`,
            'x-player-id': randomUUID(),
          },
        });
        clients.push(missing);
        const missingClosed = once(missing, 'close');
        await once(missing, 'open');
        assert.equal((await missingClosed)[0], 4001);
        const first = await connect(a),
          second = await connect(b),
          distant = await connect(far);
        const initial = first.messages[0];
        assert.equal(initial.current.foodCapacity, 50);
        assert(!JSON.stringify(initial).includes('token'));
        assert(!JSON.stringify(initial).includes(far.id));
        assert.equal(
          (await first.command('tile-color', { from: { x, y: x }, color: '#ed34ab' })).error,
          undefined,
        );
        for (const client of [first, second])
          await client.waitFor(
            (message) =>
              message.type === 'state' &&
              message.view.tiles.some(
                (tile: any) =>
                  tile.position.x === x && tile.position.y === x && tile.color === '#ed34ab',
              ),
          );
        assert.equal(
          (await second.command('rename', { name: 'Renamed neighbor' })).error,
          undefined,
        );
        await first.waitFor(
          (message) =>
            message.type === 'state' &&
            message.view.tiles.some((tile: any) => tile.player?.name === 'Renamed neighbor'),
        );
        assert.equal(distant.messages.filter((message) => message.type === 'state').length, 1);
        assert.equal(
          (await second.command('move', { from: { x: x + 1, y: x }, dx: 0, dy: 1 })).error,
          undefined,
        );
        await first.waitFor(
          (message) =>
            message.type === 'state' &&
            message.view.tiles.some(
              (tile: any) => tile.player?.id === b.id && tile.position.y === x + 1,
            ),
        );
        const invalid = await first.command('eat', { amount: 1, health: 100 });
        assert.equal(invalid.status, 400);
        assert.equal((await actions.getPlayer(world, a)).player.health, 90);
        const created = (await first.command('documents/create', { content: 'WebSocket text سند' }))
          .result;
        const read = await first.command('documents/read', { id: created.id });
        assert.equal(read.result.content, 'WebSocket text سند');
        assert.equal(
          (
            await first.command('documents/edit', {
              id: created.id,
              content: 'Updated',
            })
          ).error,
          undefined,
        );
        assert.equal(
          (
            await first.command('documents/edit', {
              id: created.id,
              content: 'Saved again',
            })
          ).error,
          undefined,
        );
        const maxContent = '🌍'.repeat(1024 * 1024);
        assert.equal(
          (await first.command('documents/edit', { id: created.id, content: maxContent })).error,
          undefined,
        );
        assert.equal(
          (await first.command('documents/read', { id: created.id })).result.content,
          maxContent,
        );
        assert.equal(
          (await first.command('documents/edit', { id: created.id, content: maxContent + 'x' }))
            .error,
          'invalid_input',
        );
        assert.equal(
          (await first.command('documents/read', { id: created.id })).result.content,
          maxContent,
        );
        await actions.renamePlayer(world, b, { name: 'Changed outside socket' });
        await first.waitFor(
          (message) =>
            message.type === 'state' &&
            message.view.tiles.some((tile: any) => tile.player?.name === 'Changed outside socket'),
        );

        await place(a, x, x, 90, 5);
        await place(b, x + 1, x, 1, 7);
        const loot = await actions.createDocument(world, b, { content: 'death over socket' });
        const attacked = await first.command('attack', { targetId: b.id });
        assert.equal(attacked.result.player.health, 89);
        assert.equal(attacked.result.target.id, b.id);
        assert.equal(attacked.result.target.health, 100);
        assert.equal(attacked.result.target.food, 0);
        const respawned = await second.waitFor(
          (message) => message.type === 'state' && message.current.player.health === 100,
        );
        assert.deepEqual(respawned.current.documents, []);
        assert.deepEqual(respawned.current.player.position, attacked.result.target.position);
        await first.waitFor(
          (message) =>
            message.type === 'state' &&
            message.current.player.health === 89 &&
            !message.view.tiles.some((tile: any) => tile.player?.id === b.id),
        );
        assert.equal(await store.sIsMember(`pd:${b.id}`, loot.id), 0);
        const dropped = [];
        for (const key of await store.keys('g:*'))
          if ((await store.hGet(key, 'contentId')) === loot.id) dropped.push(key);
        assert.equal(dropped.length, 1);
        const ended = once(second.ws, 'close');
        await actions.createSession(world, b.id);
        assert.equal((await ended)[0], 4001);
        const loggedOut = once(first.ws, 'close');
        assert.equal((await first.command('auth/logout', {})).result.loggedOut, true);
        assert.equal((await loggedOut)[0], 4001);
      } finally {
        for (const ws of clients) ws.terminate();
        await new Promise<void>((resolve) => server!.close(() => resolve()));
        server = undefined;
      }
    },
  );
  await t.test(
    'secret farm route preserves occupants and atomically reaches 20% tile coverage',
    async () => {
      const isolated = createClient({
        database: 5,
        socket: { path: socket, reconnectStrategy: false },
      });
      isolated.on('error', () => {});
      await isolated.connect();
      const model = { sql: sql!, valkey: isolated };
      const token = 'f'.repeat(64);
      const api = createHealthServer(async () => {}, model, token);
      try {
        const identity = (
          await sql!.query('SELECT authority_id FROM world_storage WHERE singleton')
        )[0].authority_id;
        await isolated.eval(worldScript, {
          arguments: [
            JSON.stringify({
              command: {
                type: 'init',
                authorityId: identity,
                capacity: 50,
                groundCapacity: 100,
                seed: 12345,
                now: 0,
              },
            }),
          ],
        });
        const a = await fixture();
        const session = await actions.createSession(model, a.id, 'farmer');
        const farmer = { id: a.id, token: session.token };
        const document = await actions.createDocument(model, farmer, {
          content: 'Keep this document',
        });
        await actions.dropDocument(model, farmer, { id: document.id });
        const b = await fixture();
        await actions.createSession(model, b.id, 'neighbor');
        async function state() {
          const entries = await Promise.all(
            (await isolated.keys('*'))
              .sort()
              .map(async (key) => [
                key,
                (await isolated.type(key)) === 'set'
                  ? (await isolated.sMembers(key)).sort()
                  : await isolated.hGetAll(key),
              ]),
          );
          return Object.fromEntries(entries);
        }
        const before = await state();
        api.listen(0, '127.0.0.1');
        await once(api, 'listening');
        const base = `http://127.0.0.1:${(api.address() as { port: number }).port}`;
        function post(authorization?: string, body: unknown = {}) {
          return fetch(base + '/crons/seed-food', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              ...(authorization ? { authorization } : {}),
            },
            body: JSON.stringify(body),
          });
        }
        for (const authorization of [
          undefined,
          'Bearer short',
          `Bearer ${'e'.repeat(64)}`,
          `Bearer ${farmer.token}`,
        ]) {
          const response = await post(authorization);
          assert.equal(response.status, 401);
          assert.deepEqual(await response.json(), { error: 'unauthorized' });
        }
        assert.equal(
          (await fetch(base + '/crons/seed-food?token=' + token, { method: 'POST' })).status,
          401,
        );
        assert.equal(
          (
            await fetch(base + '/crons/seed-food', {
              headers: { authorization: `Bearer ${token}` },
            })
          ).status,
          404,
        );
        assert.equal((await post(`Bearer ${token}`, { coverage: 1 })).status, 400);
        assert.deepEqual(await state(), before);
        const responses = await Promise.all([post(`Bearer ${token}`), post(`Bearer ${token}`)]);
        assert(responses.every((response) => response.status === 200));
        const results = (await Promise.all(responses.map((response) => response.json()))) as any[];
        assert.equal(results.filter((result) => result.generated === 0).length, 1);
        const result = results.find((result) => result.generated > 0)!;
        const after = await state();
        const planted = new Set<string>();
        assert(result.farms.some((farm: any) => farm.maxX > farm.minX && farm.maxY > farm.minY));
        for (const farm of result.farms) {
          for (let x = farm.minX; x <= farm.maxX; x++) {
            for (let y = farm.minY; y <= farm.maxY; y++) {
              assert(x >= Number(before.meta.minX) && x <= Number(before.meta.maxX));
              assert(y >= Number(before.meta.minY) && y <= Number(before.meta.maxY));
              const key = `g:${x},${y}`;
              assert(!planted.has(key));
              planted.add(key);
              assert(!before[key]);
              assert(!after[key].playerId && !after[key].contentId);
              assert(Number(after[key].food) >= 20 && Number(after[key].food) <= 40);
            }
          }
        }
        assert.equal(planted.size, result.addedTiles);
        for (const [key, value] of Object.entries(before))
          if (key !== 'meta') assert.deepEqual(after[key], value);
        for (const field of ['minX', 'minY', 'maxX', 'maxY'])
          assert.equal(after.meta[field], before.meta[field]);
        const foodTiles = Object.keys(after).filter(
          (key) => key.startsWith('g:') && after[key].food,
        ).length;
        assert.equal(result.foodTiles, foodTiles);
        assert.equal(
          result.totalTiles,
          (Number(before.meta.maxX) - Number(before.meta.minX) + 1) *
            (Number(before.meta.maxY) - Number(before.meta.minY) + 1),
        );
        assert(foodTiles >= Math.ceil(result.totalTiles / 5));
        assert.equal(result.coverage, foodTiles / result.totalTiles);
        assert.equal(
          result.generated,
          [...planted].reduce((sum, key) => sum + Number(after[key].food), 0),
        );
        assert.equal(
          Number(after.meta.totalFood),
          Number(before.meta.totalFood) + result.generated,
        );
        const repeated = (await (await post(`Bearer ${token}`)).json()) as any;
        assert.equal(repeated.generated, 0);
        assert.deepEqual(repeated.farms, []);
        assert.deepEqual(await state(), after);
        await auditWorld(sql!, isolated);

        // Simulate collecting enough piles to fall below the target, then top up again.
        const consumed = [...planted].slice(0, foodTiles - Math.ceil(result.totalTiles / 5) + 1);
        for (const key of consumed) {
          await isolated.del(key);
          await isolated.hIncrBy('meta', 'totalFood', -Number(after[key].food));
        }
        assert((await actions.plantFarms(model)).addedTiles > 0);
        await auditWorld(sql!, isolated);

        // A document-packed world leaves only a one-tile-wide strip available.
        await isolated.flushDb();
        await isolated.hSet('meta', {
          ...before.meta,
          players: '0',
          sumX: '0',
          sumY: '0',
          totalFood: '0',
          minX: '0',
          maxX: '4',
          minY: '0',
          maxY: '4',
        });
        for (let x = 0; x < 5; x++) {
          if (x === 2) continue;
          for (let y = 0; y < 5; y++) {
            const paper = (
              await sql!.query(
                "INSERT INTO documents(content) VALUES ('farm obstacle') RETURNING id",
              )
            )[0];
            await isolated.hSet(`g:${x},${y}`, 'contentId', paper.id);
          }
        }
        const narrow = await actions.plantFarms(model);
        assert.equal(narrow.foodTiles, 5);
        assert.equal(narrow.coverage, 0.2);
        assert(narrow.farms.every((farm: any) => farm.minX === 2 && farm.maxX === 2));
        await auditWorld(sql!, isolated);
        for (let y = 0; y < 5; y++) {
          const paper = (
            await sql!.query("INSERT INTO documents(content) VALUES ('farm obstacle') RETURNING id")
          )[0];
          await isolated.hDel(`g:2,${y}`, 'food');
          await isolated.hSet(`g:2,${y}`, 'contentId', paper.id);
        }
        await isolated.hSet('meta', 'totalFood', '0');
        await auditWorld(sql!, isolated);
        const blocked = await state();
        const response = await post(`Bearer ${token}`);
        assert.equal(response.status, 409);
        assert.deepEqual(await response.json(), { error: 'insufficient_farm_space' });
        assert.deepEqual(await state(), blocked);
      } finally {
        if (api.listening) await new Promise<void>((resolve) => api.close(() => resolve()));
        isolated.destroy();
      }
    },
  );
  await t.test(
    'supply is bounded, counts hoards and never catches up missed intervals',
    async () => {
      const now = Math.floor(Date.now() / 1000);
      await store.hSet('meta', 'lastSupply', String(now - 6000));
      const before = Number(await store.hGet('meta', 'totalFood'));
      const count = Number(await store.hGet('meta', 'players'));
      const result = await actions.replenishFood(world, now);
      assert(result.generated <= 20 * Math.max(1, count));
      assert.equal(Number(await store.hGet('meta', 'totalFood')), before + result.generated);
      assert.equal((await actions.replenishFood(world, now)).generated, 0);
    },
  );
  await t.test('color-only tiles remain available for food generation', async () => {
    const isolated = createClient({
      database: 6,
      socket: { path: socket, reconnectStrategy: false },
    });
    isolated.on('error', () => {});
    await isolated.connect();
    const model = { sql: sql!, valkey: isolated };
    try {
      await isolated.hSet('meta', {
        ...(await store.hGetAll('meta')),
        players: '0',
        sumX: '0',
        sumY: '0',
        minX: '0',
        maxX: '4',
        minY: '0',
        maxY: '4',
        totalFood: '0',
      });
      const painted = isolated.multi();
      for (let x = 0; x < 5; x++)
        for (let y = 0; y < 5; y++) painted.hSet(`g:${x},${y}`, 'color', '#abcdef');
      await painted.exec();
      const result = await actions.plantFarms(model);
      assert(result.foodTiles >= 5);
      assert.equal((await isolated.keys('g:*')).length, 25);
      for (const key of await isolated.keys('g:*'))
        assert.equal(await isolated.hGet(key, 'color'), '#abcdef');
      await auditWorld(sql!, isolated);
    } finally {
      await isolated.flushDb();
      isolated.destroy();
    }
  });
  await t.test(
    'SIGKILL and AOF recovery preserve acknowledged Players, token, food, inventory and SQL references',
    async () => {
      const a = await fixture();
      const document = await actions.createDocument(world, a, { content: 'persistent سند' });
      const before = await actions.getPlayer(world, a);
      await actions.changeTileColor(world, a, { from: before.player.position, color: '#123abc' });
      const nearby = await actions.getNearbyWorld(world, a, 1);
      client!.destroy();
      const crashed = once(processStore!, 'exit');
      processStore!.kill('SIGKILL');
      await crashed;
      await startStore();
      client = createClient({
        disableOfflineQueue: true,
        socket: { path: socket, reconnectStrategy: false },
      });
      client.on('error', () => {});
      await client.connect();
      store = client;
      world = { sql: sql!, valkey: client };
      await actions.initializeWorld(world);
      assert.deepEqual(await actions.getPlayer(world, a), before);
      assert.deepEqual(await actions.getNearbyWorld(world, a, 1), nearby);
      assert.equal(
        (await actions.readDocument(world, a, { id: document.id })).content,
        'persistent سند',
      );
    },
  );
  await t.test(
    'whole-world audit: unique locations, SQL references, food conservation and integer counters',
    async () => {
      let totalFood = 0,
        count = 0,
        sumX = 0,
        sumY = 0;
      const locations = new Map<string, string>();
      const sqlIds = new Set(
        (await sql!.query('SELECT id FROM documents')).map((r: { id: string }) => r.id),
      );
      for (const key of await store.keys('p:*')) {
        const p = await store.hGetAll(key),
          id = key.slice(2);
        assert.equal(await store.hGet(`g:${p.x},${p.y}`, 'playerId'), id);
        assert(Number.isSafeInteger(Number(p.x)) && Number.isSafeInteger(Number(p.y)));
        assert(
          Number(p.health) >= 0 &&
            Number(p.health) <= 100 &&
            Number(p.food) >= 0 &&
            Number(p.food) <= 50,
        );
        count++;
        sumX += Number(p.x);
        sumY += Number(p.y);
        totalFood += Number(p.food);
        for (const paper of await store.sMembers(`pd:${id}`)) {
          assert(!locations.has(paper));
          locations.set(paper, key);
          if (Number(p.health) === 0) assert.fail('dead Player retains papers');
        }
      }
      for (const key of await store.keys('g:*')) {
        const g = await store.hGetAll(key);
        assert(Object.keys(g).length > 0);
        assert(!(g.food && g.contentId));
        if (g.food) {
          assert(Number(g.food) > 0 && Number(g.food) <= 100);
          totalFood += Number(g.food);
        }
        if (g.playerId) {
          const p = await store.hGetAll(`p:${g.playerId}`);
          assert.equal(key, `g:${p.x},${p.y}`);
        }
        if (g.contentId) {
          assert(!locations.has(g.contentId));
          locations.set(g.contentId, key);
        }
      }
      for (const id of locations.keys()) assert(sqlIds.has(id));
      assert.equal(await store.exists('docrefs'), 0);
      const meta = await store.hGetAll('meta');
      assert.equal(Number(meta.totalFood), totalFood);
      assert.equal(Number(meta.players), count);
      assert.equal(Number(meta.sumX), sumX);
      assert.equal(Number(meta.sumY), sumY);
      assert.deepEqual(await auditWorld(sql!, store), {
        players: count,
        food: totalFood,
        documents: locations.size,
      });
    },
  );
  await t.test(
    'coordinated backup/restore: fencing, checksums, empty targets, and failure quarantine',
    async () => {
      const missing = createClient({
        database: 4,
        socket: { path: socket, reconnectStrategy: false },
      });
      missing.on('error', () => {});
      await missing.connect();
      try {
        await rejects(actions.initializeWorld({ sql: sql!, valkey: missing }), 'authority_missing');
        assert.equal(await missing.dbSize(), 0);
      } finally {
        missing.destroy();
      }
      const credentials = {
        email: `${randomUUID()}@example.invalid`,
        password: 'backup password long enough',
        name: 'Recovered',
      };
      const registered = await signup(world, credentials);
      const a = { id: registered.playerId, token: registered.token };
      const document = await actions.createDocument(world, a, { content: 'backup سند' });
      await actions.changeTileColor(world, a, {
        from: (await actions.getPlayer(world, a)).player.position,
        color: '#456def',
      });
      await store.hSet('meta', 'maintenance', 'test-fence');
      try {
        await rejects(actions.renamePlayer(world, a, { name: 'blocked' }), 'maintenance');
        assert.equal((await actions.getPlayer(world, a)).player.id, a.id);
      } finally {
        await store.hDel('meta', 'maintenance');
      }
      const before = await snapshot(),
        destination = join(directory, 'snapshot');
      const summary = await backup(sql!, store, testUrl.toString(), destination);
      assert.deepEqual(await snapshot(), before);
      assert.equal((await stat(destination)).mode & 0o777, 0o700);
      assert.equal((await stat(join(destination, 'postgres.dump'))).mode & 0o777, 0o600);
      const original = await readFile(join(destination, 'manifest.json'), 'utf8');
      const targetDb = `world_restore_${randomUUID().replaceAll('-', '')}`;
      await admin.query(`CREATE DATABASE ${targetDb}`);
      const targetUrl = new URL(testUrl);
      targetUrl.pathname = `/${targetDb}`;
      const targetSql = await createDatabase(targetUrl.toString())
        .setOptions({ migrationsRun: false })
        .initialize();
      const targetStore = createClient({
        database: 1,
        socket: { path: socket, reconnectStrategy: false },
      });
      targetStore.on('error', () => {});
      await targetStore.connect();
      try {
        await writeFile(
          join(destination, 'manifest.json'),
          JSON.stringify({ ...JSON.parse(original), postgres: 'broken' }),
        );
        await assert.rejects(
          restore(targetSql, targetStore, targetUrl.toString(), destination),
          /checksum mismatch/,
        );
        assert.equal(await targetStore.dbSize(), 0);
        await writeFile(join(destination, 'manifest.json'), original);
        await targetSql.query(
          'CREATE FUNCTION public.restore_blocker() RETURNS integer LANGUAGE SQL AS $$SELECT 1$$',
        );
        await assert.rejects(
          restore(targetSql, targetStore, targetUrl.toString(), destination),
          /empty PostgreSQL/,
        );
        await targetSql.query('DROP FUNCTION public.restore_blocker()');
        assert.deepEqual(
          await restore(targetSql, targetStore, targetUrl.toString(), destination),
          summary,
        );
        const restored = { sql: targetSql, valkey: targetStore };
        await actions.initializeWorld(restored);
        assert.deepEqual(await actions.getPlayer(restored, a), await actions.getPlayer(world, a));
        assert.deepEqual(
          await actions.getNearbyWorld(restored, a, 1),
          await actions.getNearbyWorld(world, a, 1),
        );
        assert.equal(
          (await actions.readDocument(restored, a, { id: document.id })).content,
          'backup سند',
        );
        const recoveredSession = await login(restored, {
          email: credentials.email,
          password: credentials.password,
        });
        assert.equal(recoveredSession.playerId, a.id);
        const recoveredActor = { id: a.id, token: recoveredSession.token };
        await assert.rejects(
          restore(targetSql, targetStore, targetUrl.toString(), destination),
          /empty PostgreSQL/,
        );
        assert.equal((await actions.getPlayer(restored, recoveredActor)).player.id, a.id);
        await targetStore.hSet(`p:${a.id}`, 'x', '1');
        await rejects(
          actions.initializeWorld({ sql: targetSql, valkey: targetStore }),
          'authority_halted',
        );
        assert.equal(await targetStore.hGet('meta', 'halted'), '1');
      } finally {
        targetStore.destroy();
        await targetSql.destroy();
        await admin.query(`DROP DATABASE ${targetDb}`);
      }
      const failedDb = `world_restore_${randomUUID().replaceAll('-', '')}`;
      await admin.query(`CREATE DATABASE ${failedDb}`);
      const failedUrl = new URL(testUrl);
      failedUrl.pathname = `/${failedDb}`;
      const failedSql = await createDatabase(failedUrl.toString())
        .setOptions({ migrationsRun: false })
        .initialize();
      const failedStore = createClient({
        database: 2,
        socket: { path: socket, reconnectStrategy: false },
      });
      failedStore.on('error', () => {});
      await failedStore.connect();
      try {
        const broken = new Proxy(failedStore, {
          get(target, key) {
            if (key === 'restore')
              return async () => {
                throw new Error('injected restore failure');
              };
            const value = Reflect.get(target, key, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
        await assert.rejects(
          restore(failedSql, broken, failedUrl.toString(), destination),
          /injected restore failure/,
        );
        assert(await failedStore.hGet('meta', 'maintenance'));
        await rejects(
          actions.initializeWorld({ sql: failedSql, valkey: failedStore }),
          'maintenance',
        );
      } finally {
        failedStore.destroy();
        await failedSql.destroy();
        await admin.query(`DROP DATABASE ${failedDb}`);
      }
    },
  );
});

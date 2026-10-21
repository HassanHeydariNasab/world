import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer } from 'ws';
import { WorldConnection } from '../src/lib/connection.ts';
import { RequestError } from '../src/lib/world.ts';

const state = {
  type: 'state',
  current: {
    player: { id: 'player', name: 'Player', health: 90, food: 5, position: { x: 0, y: 0 } },
    documents: [],
    foodCapacity: 50,
  },
  view: { tiles: [], bounds: { minX: -32, maxX: 31, minY: -32, maxY: 31 } },
};

test(
  'socket commands use no fetch, correlate errors, and reconnect without replaying lost writes',
  { timeout: 8000 },
  async (t) => {
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await once(server, 'listening');
    const address = server.address() as { port: number };
    let snapshots = 0,
      received = 0;
    const avatars: string[] = [];
    const fetchMock = t.mock.method(globalThis, 'fetch', async () => {
      throw new Error('HTTP gameplay is forbidden');
    });
    server.on('connection', (ws) => {
      ws.send(JSON.stringify(state));
      ws.send(JSON.stringify({ type: 'avatar', playerId: 'player' }));
      ws.on('message', (raw) => {
        received++;
        const message = JSON.parse(raw.toString());
        if (message.command === 'move') ws.terminate();
        else
          ws.send(
            JSON.stringify({
              type: 'result',
              id: message.id,
              status: 403,
              error: 'not_carried',
            }),
          );
      });
    });
    const connection = new WorldConnection(`ws://127.0.0.1:${address.port}`, {
      avatar: (id) => avatars.push(id),
      state: () => {
        snapshots++;
      },
      status: () => {},
      ended: () => {},
    });
    t.after(async () => {
      connection.close();
      for (const ws of server.clients) ws.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    async function waitFor(count: number) {
      for (let i = 0; i < 300 && snapshots < count; i++) await delay(10);
      assert.ok(snapshots >= count);
    }
    await waitFor(1);
    await assert.rejects(
      connection.command('documents/edit', {}),
      (error: unknown) =>
        error instanceof RequestError &&
        error.code === 'not_carried' &&
        error.status === 403 &&
        !error.uncertain,
    );
    await assert.rejects(
      connection.command('move', { from: { x: 0, y: 0 }, dx: 1, dy: 0 }),
      (error: unknown) => error instanceof RequestError && error.uncertain,
    );
    await waitFor(2);
    assert.equal(received, 2);
    assert.deepEqual(avatars, ['player', 'player', 'player', 'player']);
    assert.equal(fetchMock.mock.callCount(), 0);
  },
);

test(
  'closing a connection rejects an in-flight mutation without leaving a pending promise',
  { timeout: 3000 },
  async (t) => {
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await once(server, 'listening');
    const address = server.address() as { port: number };
    let ready = false;
    server.on('connection', (ws) => ws.send(JSON.stringify(state)));
    const connection = new WorldConnection(`ws://127.0.0.1:${address.port}`, {
      avatar: () => {},
      state: () => {
        ready = true;
      },
      status: () => {},
      ended: () => {},
    });
    t.after(async () => {
      connection.close();
      for (const ws of server.clients) ws.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    for (let i = 0; i < 100 && !ready; i++) await delay(10);
    assert.equal(ready, true);
    const result = connection.command('move', { from: { x: 0, y: 0 }, dx: 1, dy: 0 });
    connection.close();
    await assert.rejects(
      result,
      (error: unknown) => error instanceof RequestError && error.uncertain,
    );
  },
);

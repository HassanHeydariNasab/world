import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { createHealthServer } from '../src/server.ts';
import type { Stores } from '../src/stores.ts';

test('liveness stays available when readiness fails; failures disclose no credentials', async (t) => {
  let ready = true;
  const server = createHealthServer(async () => {
    if (!ready) throw new Error('postgresql://private-password@localhost');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  for (const path of ['/healthz', '/readyz']) {
    assert.equal((await fetch(base + path)).status, 200);
  }
  ready = false;
  const response = await fetch(base + '/readyz');
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { status: 'not_ready' });
  assert.equal((await fetch(base + '/healthz')).status, 200);
  assert.equal((await fetch(base + '/players')).status, 404);
  assert.equal((await fetch(base + '/readyz', { method: 'POST' })).status, 404);
});

test('direct browser requests allow only the configured origin and credentialed preflights', async (t) => {
  const server = createHealthServer(async () => {});
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const origin = process.env.FRONTEND_ORIGIN ?? 'http://127.0.0.1:5173';
  const preflight = await fetch(base + '/avatar', {
    method: 'OPTIONS',
    headers: {
      origin,
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'content-type',
    },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), origin);
  assert.equal(preflight.headers.get('access-control-allow-credentials'), 'true');
  assert.match(preflight.headers.get('access-control-allow-headers')!, /Content-Type/);
  assert.equal(
    (await fetch(base + '/healthz', { headers: { origin: 'https://other.invalid' } })).status,
    403,
  );
});

test('cron route is disabled without a configured secret', async (t) => {
  const server = createHealthServer(async () => {}, {} as Stores);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const response = await fetch(
    `http://127.0.0.1:${(server.address() as { port: number }).port}/crons/seed-food`,
    { method: 'POST', headers: { authorization: `Bearer ${'f'.repeat(64)}` } },
  );
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: 'not_found' });
});

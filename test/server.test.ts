import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { createHealthServer } from '../src/server.ts';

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

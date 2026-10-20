import assert from 'node:assert/strict';
import { test } from 'node:test';
import { distance, request, serverUrl, errorMessage, RequestError } from '../src/lib/world.ts';

test('cardinal adjacency excludes diagonals and overlapping tiles', () => {
  assert.equal(distance({ x: -2, y: 4 }, { x: -1, y: 4 }), 1);
  assert.equal(distance({ x: -2, y: 4 }, { x: -1, y: 5 }), 2);
  assert.equal(distance({ x: -2, y: 4 }, { x: -2, y: 4 }), 0);
});
test('authentication calls the world server directly with browser credentials', async (t) => {
  const mocked = t.mock.method(globalThis, 'fetch', async (url: unknown, options?: RequestInit) => {
    assert.equal(String(url), serverUrl('/auth/login').href);
    assert.equal(options?.credentials, 'include');
    assert.deepEqual(JSON.parse(String(options?.body)), { email: 'test@example.invalid' });
    return Response.json({ playerId: 'player' });
  });
  assert.deepEqual(await request('auth/login', { email: 'test@example.invalid' }), {
    playerId: 'player',
  });
  assert.equal(mocked.mock.callCount(), 1);
});
test('lost signup is uncertain and never automatically retried', async (t) => {
  const mocked = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('lost response');
  });
  await assert.rejects(request('auth/signup', {}), (error: unknown) => {
    assert.ok(error instanceof RequestError);
    assert.equal(error.uncertain, true);
    assert.match(errorMessage(error), /may have completed/);
    return true;
  });
  assert.equal(mocked.mock.callCount(), 1);
});

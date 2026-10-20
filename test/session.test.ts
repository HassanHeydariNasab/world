import assert from 'node:assert/strict';
import type { IncomingMessage } from 'node:http';
import { test } from 'node:test';
import { requestActor } from '../src/session.ts';
import { ApiError } from '../src/errors.ts';

test('server authenticates header or HTTP-only cookie sessions and rejects malformed credentials', () => {
  const session = { playerId: '11111111-1111-4111-8111-111111111111', token: 'a'.repeat(64) };
  const cookie = `other=value; world_session=${encodeURIComponent(JSON.stringify(session))}`;
  const actor = (headers: IncomingMessage['headers']) =>
    requestActor({ headers } as IncomingMessage);
  assert.deepEqual(actor({ cookie }), { id: session.playerId, token: session.token });
  assert.deepEqual(
    actor({ 'x-player-id': session.playerId, authorization: `Bearer ${session.token}` }),
    { id: session.playerId, token: session.token },
  );
  for (const headers of [{}, { cookie: 'world_session=%zz' }, { cookie, authorization: 'invalid' }])
    assert.throws(
      () => actor(headers),
      (error: unknown) => error instanceof ApiError && error.status === 401,
    );
});

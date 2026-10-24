import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dummyHash, hashPassword, verifyPassword } from '../src/passwords.ts';

test('short passwords can be hashed and verified without trimming or strength rules', async () => {
  for (const password of ['a', ' ', '🔑']) {
    const hash = await hashPassword(password);
    assert.equal(await verifyPassword(password, hash), true);
    assert.equal(await verifyPassword(password + 'x', hash), false);
  }
});

test('salted bcrypt hashes reject altered passwords, oversized input and unsafe encodings', async () => {
  const password = 'correct horse سند battery';
  const first = await hashPassword(password),
    second = await hashPassword(password);
  assert.notEqual(first, second);
  assert.match(first, /^\$2b\$12\$/);
  assert.throws(() => hashPassword('a'.repeat(73)));
  assert.throws(() => hashPassword('🌍'.repeat(19)));
  assert.equal(await verifyPassword('a'.repeat(73), first), false);
  assert(!first.includes(password));
  assert.equal(await verifyPassword(password, first), true);
  assert.equal(await verifyPassword(password + 'x', first), false);
  assert.equal(await verifyPassword(password, dummyHash), false);
  assert.equal(await verifyPassword(password, first.replace('$12$', '$31$')), false);
});

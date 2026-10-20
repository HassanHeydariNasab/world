import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readConfig } from '../src/config.ts';

const env = { DATABASE_URL: 'postgresql://localhost/world', VALKEY_URL: 'redis://localhost:6379' };

test('config defaults to loopback and validates supplied ports/URLs without leaking credentials', () => {
  assert.equal(readConfig(env).host, '127.0.0.1');
  assert.equal(readConfig(env).port, 3000);
  assert.equal(readConfig({ ...env, PORT: '4321' }).port, 4321);
  for (const PORT of ['0', '-1', '65536', '3.2', '3000junk', '']) {
    assert.throws(() => readConfig({ ...env, PORT }), /PORT/);
  }
  assert.throws(() => readConfig({}), /DATABASE_URL/);
  assert.throws(() => readConfig({ ...env, VALKEY_URL: 'redis:///missing-host' }), /VALKEY_URL/);
  assert.throws(
    () => readConfig({ ...env, VALKEY_URL: 'http://secret@localhost' }),
    (error: Error) => {
      assert.match(error.message, /VALKEY_URL/);
      assert.doesNotMatch(error.message, /secret/);
      return true;
    },
  );
  assert.throws(() => readConfig({ ...env, HOST: ' ' }), /HOST/);
});

test('cron route defaults to disabled and requires a long header-safe secret when enabled', () => {
  assert.equal(readConfig(env).cronSecret, '');
  assert.equal(readConfig({ ...env, CRON_SECRET: '' }).cronSecret, '');
  const token = 'f'.repeat(64);
  assert.equal(readConfig({ ...env, CRON_SECRET: token }).cronSecret, token);
  for (const CRON_SECRET of ['short', 'f'.repeat(257), 'f'.repeat(32) + '\n']) {
    assert.throws(
      () => readConfig({ ...env, CRON_SECRET }),
      (error: Error) => error.message === 'CRON_SECRET is invalid',
    );
  }
});

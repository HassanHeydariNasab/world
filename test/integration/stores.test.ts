import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { createDatabase, Account, Document, DocumentContent } from '../../src/database.ts';
import { createClient } from 'redis';
import { readConfig } from '../../src/config.ts';

test('PostgreSQL identities/UTF-8 text and Valkey partial hash writes round-trip', async () => {
  const config = readConfig();
  const database = createDatabase(config.databaseUrl);
  const sql = database.createQueryRunner();
  const valkey = createClient({ url: config.valkeyUrl, socket: { reconnectStrategy: false } });
  valkey.on('error', () => {});
  const key = `p:${randomUUID()}`;
  try {
    await database.initialize();
    await sql.connect();
    await valkey.connect();
    await sql.startTransaction();
    const account = await sql.manager.getRepository(Account).save({
      email: `${randomUUID()}@example.invalid`,
      password_hash: 'test-fixture-not-a-real-hash',
    });
    assert.match(account.id, /^[0-9a-f-]{36}$/);
    const document = await sql.manager.getRepository(Document).save({});
    assert.match(document.id, /^[0-9a-f-]{36}$/);
    for (const content of ['', 'سند Alice 🌍']) {
      const row = await sql.manager.getRepository(DocumentContent).save({ content });
      assert.equal(row.content, content);
      assert.match(row.content_ref, /^[0-9a-f-]{36}$/);
    }
    await valkey.hSet(key, {
      name: 'Alice',
      token: 'test-token',
      x: '12',
      y: '-3',
      health: '95',
      food: '8',
    });
    await valkey.hSet(key, { x: '13', y: '-3', health: '94' });
    assert.deepEqual(await valkey.hmGet(key, ['name', 'token', 'x', 'y', 'health', 'food']), [
      'Alice',
      'test-token',
      '13',
      '-3',
      '94',
      '8',
    ]);
    assert.equal(await valkey.hExists(key, 'email'), 0);
    assert.equal(await valkey.hExists(key, 'password_hash'), 0);
  } finally {
    if (sql.isTransactionActive) await sql.rollbackTransaction();
    await sql.release();
    if (database.isInitialized) await database.destroy();
    if (valkey.isReady) await valkey.del(key);
    if (valkey.isOpen) valkey.destroy();
  }
});

test('running migrations again preserves the applied schema without duplicate DDL', async () => {
  const run = promisify(execFile);
  for (let pass = 0; pass < 2; pass++) {
    const { stdout } = await run(process.execPath, ['scripts/migrate.ts']);
    assert.match(stdout, /Database schema is current/);
    assert.doesNotMatch(stdout, /Applied 001_initial/);
  }
});

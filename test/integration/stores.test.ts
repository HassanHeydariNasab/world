import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createDatabase, Account, Document } from '../../src/database.ts';
import { createClient } from 'redis';
import pg from 'pg';
import { readConfig } from '../../src/config.ts';

test('PostgreSQL identities/UTF-8 text and Valkey partial hash writes round-trip', async () => {
  const config = readConfig();
  const valkey = createClient({ url: config.valkeyUrl, socket: { reconnectStrategy: false } });
  valkey.on('error', () => {});
  const schema = `stores_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: config.databaseUrl });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const databaseUrl = new URL(config.databaseUrl);
  databaseUrl.searchParams.set('options', `-c search_path=${schema} -c synchronous_commit=on`);
  const database = createDatabase(databaseUrl.toString(), valkey);
  const sql = database.createQueryRunner();
  const key = `p:${randomUUID()}`;
  try {
    await valkey.connect();
    await database.initialize();
    await sql.connect();
    await sql.startTransaction();
    const account = await sql.manager.getRepository(Account).save({
      email: `${randomUUID()}@example.invalid`,
      password_hash: 'test-fixture-not-a-real-hash',
    });
    assert.match(account.id, /^[0-9a-f-]{36}$/);
    for (const content of ['', 'سند Alice 🌍']) {
      const row = await sql.manager.getRepository(Document).save({ content });
      assert.equal(row.content, content);
      assert.match(row.id, /^[0-9a-f-]{36}$/);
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
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});

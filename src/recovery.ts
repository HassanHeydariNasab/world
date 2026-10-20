import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, mkdir, open, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import type { DataSource } from 'typeorm';
import { RESP_TYPES } from 'redis';
import { integerSchema, uuidSchema, playerSchema } from './validation.ts';
import type { Valkey } from './stores.ts';

const exec = promisify(execFile);
async function checksum(path: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}
function pgConnection(databaseUrl: string) {
  const url = new URL(databaseUrl);
  const password = url.searchParams.get('password') ?? decodeURIComponent(url.password);
  url.password = '';
  url.searchParams.delete('password');
  // libpq URI options use percent-encoded spaces, not form-style plus signs.
  url.search = url.search.replaceAll('+', '%20');
  return { url: url.toString(), env: { ...process.env, PGPASSWORD: password } };
}

export async function auditWorld(sql: DataSource, client: Valkey) {
  const meta = await client.hGetAll('meta');
  assert.equal(meta.version, '1');
  assert(!meta.halted, 'Authority is quarantined; use a known-good backup');
  assert.equal((await sql.query('SHOW synchronous_commit'))[0].synchronous_commit, 'on');
  const identity = await sql.query(
    'SELECT authority_id, initialized FROM world_storage WHERE singleton',
  );
  assert.equal(identity.length, 1);
  assert(
    meta.authorityId === identity[0].authority_id ||
      (!identity[0].initialized && !meta.authorityId),
    'PostgreSQL and Valkey authority identities do not match',
  );
  const cap = integerSchema.min(1).parse(Number(meta.capacity)),
    pileCap = integerSchema.min(cap).parse(Number(meta.groundCapacity));
  const playerStateSchema = playerSchema(cap);
  const groundFoodSchema = integerSchema.min(1).max(pileCap);
  const minX = integerSchema.parse(Number(meta.minX)),
    maxX = integerSchema.parse(Number(meta.maxX));
  const minY = integerSchema.parse(Number(meta.minY)),
    maxY = integerSchema.parse(Number(meta.maxY));
  assert(minX <= maxX && minY <= maxY);
  const locations = new Map<string, string>();
  const seen = new Set<string>();
  const playerIds: string[] = [];
  async function verifyPlayerIds() {
    if (!playerIds.length) return;
    assert.equal(
      (await sql.query('SELECT id FROM players WHERE id=ANY($1::uuid[])', [playerIds])).length,
      playerIds.length,
    );
    playerIds.length = 0;
  }
  let players = 0,
    food = 0,
    sumX = 0,
    sumY = 0;
  for await (const batch of client.scanIterator({ COUNT: 1000 })) {
    for (const key of batch) {
      if (seen.has(key)) continue;
      seen.add(key);
      assert.equal(await client.pTTL(key), -1, `Authoritative TTL: ${key}`);
      if (key === 'meta' || key === 'docrefs') continue;
      if (key.startsWith('p:')) {
        const id = uuidSchema.parse(key.slice(2)),
          raw = await client.hGetAll(key);
        const player = playerStateSchema.parse({
          id,
          name: raw.name,
          token: raw.token,
          position: { x: Number(raw.x), y: Number(raw.y) },
          health: Number(raw.health),
          food: Number(raw.food),
        });
        playerIds.push(id);
        if (playerIds.length === 1000) await verifyPlayerIds();
        assert.equal(
          await client.hGet(`g:${player.position.x},${player.position.y}`, 'playerId'),
          id,
        );
        players++;
        food += player.food;
        sumX += player.position.x;
        sumY += player.position.y;
        if (player.health === 0) {
          assert.equal(player.food, 0);
          assert.equal(await client.sCard(`pd:${id}`), 0);
        }
      } else if (key.startsWith('pd:')) {
        assert(await client.exists(`p:${uuidSchema.parse(key.slice(3))}`));
        for await (const papers of client.sScanIterator(key, { COUNT: 1000 })) {
          for (const paper of papers) {
            uuidSchema.parse(paper);
            if (locations.get(paper) === key) continue;
            assert(!locations.has(paper), `Duplicate document: ${paper}`);
            locations.set(paper, key);
          }
        }
      } else if (key.startsWith('g:')) {
        const pair = key.slice(2).split(',');
        assert.equal(pair.length, 2);
        const x = integerSchema.parse(Number(pair[0])),
          y = integerSchema.parse(Number(pair[1]));
        assert.equal(key, `g:${x},${y}`);
        assert(
          x >= minX && x <= maxX && y >= minY && y <= maxY,
          'Ground record outside saved extent',
        );
        const g = await client.hGetAll(key);
        assert(Object.keys(g).length > 0);
        assert(Object.keys(g).every((field) => ['food', 'contentId', 'playerId'].includes(field)));
        assert(!(g.food && g.contentId));
        if (g.food) food += groundFoodSchema.parse(Number(g.food));
        if (g.playerId) {
          const p = await client.hGetAll(`p:${uuidSchema.parse(g.playerId)}`);
          assert.equal(p.x, String(x));
          assert.equal(p.y, String(y));
        }
        if (g.contentId) {
          uuidSchema.parse(g.contentId);
          assert(!locations.has(g.contentId), `Duplicate document: ${g.contentId}`);
          locations.set(g.contentId, key);
        }
      } else throw new Error(`Unexpected world key: ${key}`);
    }
  }
  await verifyPlayerIds();
  const refsSeen = new Set<string>();
  for await (const batch of client.hScanIterator('docrefs', { COUNT: 1000 })) {
    const entries = [
      ...new Map(
        batch.filter((entry) => !refsSeen.has(entry.field)).map((entry) => [entry.field, entry]),
      ).values(),
    ];
    const ids = [...new Set(entries.map((entry) => uuidSchema.parse(entry.field)))];
    const refs = [...new Set(entries.map((entry) => uuidSchema.parse(entry.value)))];
    if (!ids.length) continue;
    assert.equal(
      (await sql.query('SELECT id FROM documents WHERE id=ANY($1::uuid[])', [ids])).length,
      ids.length,
    );
    assert.equal(
      (
        await sql.query(
          'SELECT content_ref FROM document_content WHERE content_ref=ANY($1::uuid[])',
          [refs],
        )
      ).length,
      refs.length,
    );
    for (const entry of entries) {
      assert(locations.delete(entry.field));
      refsSeen.add(entry.field);
    }
  }
  assert.equal(locations.size, 0, 'Documents without SQL reference');
  assert.equal(integerSchema.min(0).parse(Number(meta.players)), players);
  assert.equal(integerSchema.min(0).parse(Number(meta.totalFood)), food);
  assert.equal(integerSchema.parse(Number(meta.sumX)), sumX);
  assert.equal(integerSchema.parse(Number(meta.sumY)), sumY);
  return { players, food, documents: refsSeen.size };
}

export async function backup(
  sql: DataSource,
  client: Valkey,
  databaseUrl: string,
  directory: string,
) {
  await mkdir(dirname(directory), { recursive: true, mode: 0o700 });
  await mkdir(directory, { mode: 0o700 }); // Refuse to overwrite a previous snapshot.
  const owner = randomUUID();
  if (!(await client.hSetNX('meta', 'maintenance', owner)))
    throw new Error('World already in maintenance');
  try {
    const summary = await auditWorld(sql, client);
    const connection = pgConnection(databaseUrl);
    const pgPath = join(directory, 'postgres.dump'),
      valkeyPath = join(directory, 'valkey.jsonl');
    await exec('pg_dump', ['--dbname', connection.url, '--format=custom', '--file', pgPath], {
      env: connection.env,
    });
    await chmod(pgPath, 0o600);
    const file = await open(valkeyPath, 'wx', 0o600);
    const seen = new Set<string>();
    const binary = client.withTypeMapping({ [RESP_TYPES.BLOB_STRING]: Buffer });
    try {
      for await (const batch of client.scanIterator({ COUNT: 1000 })) {
        for (const key of batch) {
          if (seen.has(key)) continue;
          seen.add(key);
          const dump = await binary.dump(key);
          assert(Buffer.isBuffer(dump), 'World changed while snapshotting');
          await file.writeFile(JSON.stringify({ key, value: dump.toString('base64') }) + '\n');
        }
      }
      await file.sync();
    } finally {
      await file.close();
    }
    await writeFile(
      join(directory, 'manifest.json'),
      JSON.stringify(
        {
          format: 1,
          summary,
          postgres: await checksum(pgPath),
          valkey: await checksum(valkeyPath),
        },
        null,
        2,
      ) + '\n',
      { flag: 'wx', mode: 0o600 },
    );
    return summary;
  } finally {
    await client.eval(
      `if redis.call('HGET','meta','maintenance') == ARGV[1] then return redis.call('HDEL','meta','maintenance') end return 0`,
      { arguments: [owner] },
    );
  }
}

export async function restore(
  sql: DataSource,
  client: Valkey,
  databaseUrl: string,
  directory: string,
) {
  const manifest = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8'));
  assert.equal(manifest.format, 1, 'Unsupported backup format');
  const pgPath = join(directory, 'postgres.dump'),
    valkeyPath = join(directory, 'valkey.jsonl');
  assert.equal(await checksum(pgPath), manifest.postgres, 'SQL snapshot checksum mismatch');
  assert.equal(await checksum(valkeyPath), manifest.valkey, 'Valkey snapshot checksum mismatch');
  const objects = await sql.query(`SELECT 1 FROM pg_namespace n
    WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema' AND (
      EXISTS (SELECT 1 FROM pg_class c WHERE c.relnamespace=n.oid) OR
      EXISTS (SELECT 1 FROM pg_proc p WHERE p.pronamespace=n.oid) OR
      EXISTS (SELECT 1 FROM pg_type t WHERE t.typnamespace=n.oid)) LIMIT 1`);
  assert.equal(objects.length, 0, 'Restore requires an empty PostgreSQL target');
  assert.equal(await client.dbSize(), 0, 'Restore requires an empty Valkey target');
  assert(await client.hSetNX('meta', 'maintenance', randomUUID()), 'Target already restoring');
  const connection = pgConnection(databaseUrl);
  await exec(
    'pg_restore',
    [
      '--dbname',
      connection.url,
      '--single-transaction',
      '--exit-on-error',
      '--no-owner',
      '--no-privileges',
      pgPath,
    ],
    { env: connection.env },
  );
  const input = createInterface({ input: createReadStream(valkeyPath), crlfDelay: Infinity });
  const restored = new Set<string>();
  for await (const line of input) {
    const entry = JSON.parse(line);
    assert(typeof entry.key === 'string' && typeof entry.value === 'string');
    assert(!restored.has(entry.key), 'Duplicate snapshot key');
    restored.add(entry.key);
    // Only meta already exists, as the fail-closed restore fence. Other keys must be new.
    await client.restore(entry.key, 0, Buffer.from(entry.value, 'base64'), {
      REPLACE: entry.key === 'meta',
    });
    if (entry.key === 'meta')
      assert(await client.hGet('meta', 'maintenance'), 'Snapshot missing maintenance fence');
  }
  const summary = await auditWorld(sql, client);
  assert.deepEqual(summary, manifest.summary, 'Snapshot summary mismatch');
  const counts = (await client.sendCommand(['WAITAOF', '1', '0', '3000'])) as number[];
  assert.equal(Number(counts[0]), 1, 'Restore AOF not durable');
  await client.hDel('meta', 'maintenance');
  assert.equal(
    Number(((await client.sendCommand(['WAITAOF', '1', '0', '3000'])) as number[])[0]),
    1,
  );
  return summary;
}

import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { createDatabase } from '../src/database.ts';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error('DATABASE_URL is required');
const database = createDatabase(databaseUrl);
const client = database.createQueryRunner();
try {
  await database.initialize();
  await client.connect();
  await client.startTransaction();
  // One migration writer; transactional DDL also rolls back a failed first bootstrap.
  await client.query('SELECT pg_advisory_xact_lock(72016413)');
  await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version text PRIMARY KEY,
    checksum text NOT NULL
  )`);
  const directory = new URL('../migrations/', import.meta.url);
  const files = (await readdir(directory))
    .filter((name) => /^\d{3}_[a-z0-9_]+\.sql$/.test(name))
    .sort();
  for (const version of files) {
    const sql = await readFile(new URL(version, directory), 'utf8');
    const checksum = createHash('sha256').update(sql).digest('hex');
    const applied = await client.query(
      'SELECT checksum FROM schema_migrations WHERE version = $1',
      [version],
    );
    if (applied.length) {
      if (applied[0].checksum !== checksum)
        throw new Error(`Applied migration changed: ${version}`);
      continue;
    }
    await client.query(sql);
    await client.query('INSERT INTO schema_migrations(version, checksum) VALUES ($1, $2)', [
      version,
      checksum,
    ]);
    console.log(`Applied ${version}`);
  }
  await client.commitTransaction();
  console.log('Database schema is current.');
} catch {
  if (client.isTransactionActive) await client.rollbackTransaction().catch(() => {});
  console.error(
    'Migration failed; transaction rolled back. Check connectivity and migration files.',
  );
  process.exitCode = 1;
} finally {
  await client.release();
  if (database.isInitialized) await database.destroy();
}

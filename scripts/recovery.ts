import { resolve } from 'node:path';
import { createDatabase } from '../src/database.ts';
import { createClient } from 'redis';
import { readConfig } from '../src/config.ts';
import { documentMigrationFence } from '../migrations/1792454400001-MergeDocuments.ts';
import { initializeWorld } from '../src/world.ts';
import { backup, restore } from '../src/recovery.ts';

const mode = process.argv[2],
  directory = process.argv[3];
if (!['backup', 'restore'].includes(mode ?? '') || !directory)
  throw new Error('Use recovery <backup|restore> <directory>');
const config = readConfig();
const client = createClient({
  url: config.valkeyUrl,
  disableOfflineQueue: true,
  socket: { reconnectStrategy: false },
});
client.on('error', () => {});
const sql = createDatabase(config.databaseUrl, client);
// Restore must connect to an empty target before importing the saved schema.
if (mode === 'restore') sql.setOptions({ migrationsRun: false });
try {
  await client.connect();
  await sql.initialize();
  if (mode === 'backup' && (await client.hGet('meta', 'maintenance')) === documentMigrationFence)
    await initializeWorld({ sql, valkey: client });
  const result = await (mode === 'backup' ? backup : restore)(
    sql,
    client,
    config.databaseUrl,
    resolve(directory),
  );
  console.log(JSON.stringify({ operation: mode, directory: resolve(directory), ...result }));
} catch {
  console.error(
    'Recovery operation failed. Incomplete backups have no valid manifest; unfinished restores remain fenced. Inspect the targets before proceeding.',
  );
  process.exitCode = 1;
} finally {
  if (client.isOpen) client.destroy();
  if (sql.isInitialized) await sql.destroy();
}

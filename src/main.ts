import { once } from 'node:events';
import { createDatabase } from './database.ts';
import { createClient } from 'redis';
import { readConfig } from './config.ts';
import { createHealthServer } from './server.ts';
import { initializeWorld, replenishFood } from './world.ts';

const config = readConfig();
const postgres = createDatabase(config.databaseUrl);
const valkey = createClient({
  url: config.valkeyUrl,
  disableOfflineQueue: true,
  socket: { connectTimeout: 3000, reconnectStrategy: false },
});
valkey.on('error', () => console.error('Valkey connection error'));
const stores = { sql: postgres, valkey, halted: false };

async function checkReady() {
  const [schema, pong, flags] = await Promise.all([
    postgres.query('SELECT version FROM schema_migrations WHERE version = $1', [
      '003_authority_identity.sql',
    ]),
    valkey.withCommandOptions({ abortSignal: AbortSignal.timeout(3000) }).ping(),
    valkey.hmGet('meta', ['maintenance', 'halted']),
  ]);
  if (schema.length !== 1 || pong !== 'PONG' || stores.halted || flags.some(Boolean))
    throw new Error('Stores not ready');
}

const server = createHealthServer(checkReady, stores);
let supplyRunning = false;
const supplyTimer = setInterval(async () => {
  if (supplyRunning || !server.listening) return;
  supplyRunning = true;
  try {
    await replenishFood(stores);
  } catch {
    console.error('Food replenishment failed; no automatic command replay');
  } finally {
    supplyRunning = false;
  }
}, 60_000);
supplyTimer.unref();
async function closeStores() {
  if (valkey.isOpen) valkey.destroy();
  if (postgres.isInitialized) await postgres.destroy();
}

try {
  await postgres.initialize();
  await valkey.connect();
  await checkReady();
  await initializeWorld(stores);
  server.listen(config.port, config.host);
  await once(server, 'listening');
  console.log(`World server listening at http://${config.host}:${config.port}`);
} catch {
  console.error('Startup failed. Check database URLs/services and run npm run db:migrate.');
  clearInterval(supplyTimer);
  await closeStores();
  process.exitCode = 1;
}

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  clearInterval(supplyTimer);
  const deadline = setTimeout(() => process.exit(1), 5000);
  deadline.unref();
  if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  await closeStores();
  clearTimeout(deadline);
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);

import { decoratePlayers } from './avatars.ts';
import { randomBytes, randomInt } from 'node:crypto';
import { Document } from './database.ts';
import { ApiError } from './errors.ts';
import {
  uuidSchema,
  textSchema,
  viewRadiusSchema,
  nonnegativeIntegerSchema,
  moveInputSchema,
  foodInputSchema,
  attackInputSchema,
  renameInputSchema,
  tileColorInputSchema,
  createDocumentInputSchema,
  documentInputSchema,
  editDocumentInputSchema,
} from './validation.ts';
import { documentMigrationFence } from '../migrations/1792454400001-MergeDocuments.ts';
import { auditWorld } from './recovery.ts';
import { mutateWorld, queryWorld } from './valkey.ts';
import type { Actor, Stores } from './stores.ts';

export async function initializeWorld(stores: Stores) {
  if ((await stores.sql.query('SHOW synchronous_commit'))[0].synchronous_commit !== 'on') {
    throw new Error('PostgreSQL synchronous_commit must be on');
  }
  const persistence = await stores.valkey.info('persistence');
  const policy = await stores.valkey.configGet(['maxmemory-policy', 'appendfsync']);
  if (
    !persistence.includes('aof_enabled:1') ||
    policy['maxmemory-policy'] !== 'noeviction' ||
    policy.appendfsync !== 'always'
  ) {
    throw new Error('World authority requires AOF appendfsync always and noeviction');
  }
  await stores.sql.query(
    'INSERT INTO world_storage(singleton) VALUES (true) ON CONFLICT DO NOTHING',
  );
  const identity = (
    await stores.sql.query('SELECT authority_id, initialized FROM world_storage WHERE singleton')
  )[0];
  const [version, authorityId, maintenance, halted] = await stores.valkey.hmGet('meta', [
    'version',
    'authorityId',
    'maintenance',
    'halted',
  ]);
  if (maintenance && maintenance !== documentMigrationFence) throw new ApiError(503, 'maintenance');
  if (halted) throw new ApiError(503, 'authority_halted', true);
  if (authorityId && authorityId !== identity.authority_id)
    throw new ApiError(503, 'authority_mismatch');
  if (!version && identity.initialized) throw new ApiError(503, 'authority_missing', true);
  if (!version && (await stores.valkey.dbSize()) !== 0) throw new ApiError(503, 'invalid_state');
  if (version) {
    try {
      await auditWorld(stores.sql, stores.valkey);
    } catch {
      stores.halted = true;
      await stores.valkey.hSet('meta', 'halted', '1').catch(() => {});
      throw new ApiError(503, 'authority_halted', true);
    }
  }
  if (maintenance === documentMigrationFence) {
    await stores.valkey.del('docrefs');
    await stores.valkey.hDel('meta', 'maintenance');
  }
  await mutateWorld(stores, undefined, {
    type: 'init',
    authorityId: identity.authority_id,
    capacity: 50,
    groundCapacity: 100,
    seed: randomInt(1, 2147483647),
    now: Math.floor(Date.now() / 1000),
  });
  await stores.sql.query('UPDATE world_storage SET initialized = true WHERE singleton');
}

export async function createSession(stores: Stores, id: string, name = '') {
  const token = randomBytes(32).toString('hex');
  const result = await mutateWorld(
    stores,
    { id: uuidSchema.parse(id), token: '' },
    { type: 'session', name: textSchema.parse(name), token },
  );
  return { ...result, playerId: id, token };
}
export async function getPlayer(stores: Stores, actor: Actor) {
  const result = await queryWorld(stores, actor, { type: 'me' });
  decoratePlayers([result.player]);
  return result;
}
export async function getNearbyWorld(stores: Stores, actor: Actor, radius: number) {
  const result = await queryWorld(stores, actor, {
    type: 'view',
    radius: viewRadiusSchema.parse(radius),
  });
  decoratePlayers(result.tiles.flatMap((tile: any) => (tile.player ? [tile.player] : [])));
  return result;
}
export function replenishFood(stores: Stores, now = Math.floor(Date.now() / 1000)) {
  return mutateWorld(stores, undefined, {
    type: 'supply',
    now: nonnegativeIntegerSchema.parse(now),
  });
}
export function plantFarms(stores: Stores) {
  return mutateWorld(stores, undefined, { type: 'farms' });
}
export function movePlayer(stores: Stores, actor: Actor, value: unknown) {
  const input = moveInputSchema.parse(value);
  return mutateWorld(stores, actor, { type: 'move', ...input });
}
export function eatFood(stores: Stores, actor: Actor, value: unknown) {
  const input = foodInputSchema.parse(value);
  return mutateWorld(stores, actor, { type: 'eat', ...input });
}
export function dropFood(stores: Stores, actor: Actor, value: unknown) {
  const input = foodInputSchema.parse(value);
  return mutateWorld(stores, actor, { type: 'dropFood', ...input });
}
export function attackPlayer(stores: Stores, actor: Actor, value: unknown) {
  const input = attackInputSchema.parse(value);
  return mutateWorld(stores, actor, { type: 'attack', ...input });
}
export function renamePlayer(stores: Stores, actor: Actor, value: unknown) {
  const input = renameInputSchema.parse(value);
  return mutateWorld(stores, actor, { type: 'rename', ...input });
}
export function changeTileColor(stores: Stores, actor: Actor, value: unknown) {
  const input = tileColorInputSchema.parse(value);
  return mutateWorld(stores, actor, { type: 'tileColor', ...input });
}
export function logout(stores: Stores, actor: Actor) {
  return mutateWorld(stores, actor, { type: 'logout' });
}

// shortcut: retain unpublished/deleted SQL rows; reclaim with a coordinated storage policy.
export async function createDocument(stores: Stores, actor: Actor, value: unknown) {
  const { content } = createDocumentInputSchema.parse(value);
  await getPlayer(stores, actor);
  const document = await stores.sql.getRepository(Document).save({ content });
  return mutateWorld(stores, actor, { type: 'documentCreate', newId: document.id });
}
export async function readDocument(stores: Stores, actor: Actor, value: unknown) {
  const { id } = documentInputSchema.parse(value);
  return stores.sql.transaction(async (manager) => {
    const document = await manager.getRepository(Document).findOne({
      where: { id },
      lock: { mode: 'pessimistic_read' },
    });
    await queryWorld(stores, actor, { type: 'documentRead', id });
    if (!document) throw new ApiError(503, 'missing_content');
    return document;
  });
}
export async function editDocument(stores: Stores, actor: Actor, value: unknown) {
  const { id, content } = editDocumentInputSchema.parse(value);
  return stores.sql.transaction(async (manager) => {
    const repository = manager.getRepository(Document);
    const document = await repository.findOne({
      where: { id },
      lock: { mode: 'pessimistic_write' },
    });
    if (!document) {
      await queryWorld(stores, actor, { type: 'documentRead', id });
      throw new ApiError(503, 'missing_content');
    }
    await repository.update(id, { content });
    // Validate after the SQL write, so a lost session/custody or maintenance rolls it back.
    return queryWorld(stores, actor, { type: 'documentEdit', id });
  });
}
export function deleteDocument(stores: Stores, actor: Actor, value: unknown) {
  const input = documentInputSchema.parse(value);
  return mutateWorld(stores, actor, { type: 'documentDelete', ...input });
}
export function dropDocument(stores: Stores, actor: Actor, value: unknown) {
  const input = documentInputSchema.parse(value);
  return mutateWorld(stores, actor, { type: 'documentDrop', ...input });
}

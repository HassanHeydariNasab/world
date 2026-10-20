import { decoratePlayers } from './avatars.ts';
import { randomBytes, randomInt } from 'node:crypto';
import { Document, DocumentContent } from './database.ts';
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
  createDocumentInputSchema,
  documentInputSchema,
  copyDocumentInputSchema,
  editDocumentInputSchema,
} from './validation.ts';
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
  if (maintenance) throw new ApiError(503, 'maintenance');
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
  await decoratePlayers(stores, [result.player]);
  return result;
}
export async function getNearbyWorld(stores: Stores, actor: Actor, radius: number) {
  const result = await queryWorld(stores, actor, {
    type: 'view',
    radius: viewRadiusSchema.parse(radius),
  });
  await decoratePlayers(
    stores,
    result.tiles.flatMap((tile: any) => (tile.player ? [tile.player] : [])),
  );
  return result;
}
export function replenishFood(stores: Stores, now = Math.floor(Date.now() / 1000)) {
  return mutateWorld(stores, undefined, {
    type: 'supply',
    now: nonnegativeIntegerSchema.parse(now),
  });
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
export function respawnPlayer(stores: Stores, actor: Actor) {
  return mutateWorld(stores, actor, { type: 'respawn' });
}
export function logout(stores: Stores, actor: Actor) {
  return mutateWorld(stores, actor, { type: 'logout' });
}

// SQL commits before Valkey publication, which rechecks the session, custody and expected reference.
// shortcut: retain unreachable SQL versions; reclaim only with a coordinated storage policy.
export async function createDocument(stores: Stores, actor: Actor, value: unknown) {
  const { content } = createDocumentInputSchema.parse(value);
  await getPlayer(stores, actor);
  const { document, version } = await stores.sql.transaction(async (manager) => {
    const document = await manager.getRepository(Document).save({});
    const version = await manager.getRepository(DocumentContent).save({ content });
    return { document, version };
  });
  return mutateWorld(stores, actor, {
    type: 'documentCreate',
    newId: document.id,
    newRef: version.content_ref,
  });
}
export async function readDocument(stores: Stores, actor: Actor, value: unknown) {
  const { id } = documentInputSchema.parse(value);
  const current = await queryWorld(stores, actor, { type: 'documentRead', id });
  const version = await stores.sql
    .getRepository(DocumentContent)
    .findOneBy({ content_ref: current.contentRef });
  if (!version) throw new ApiError(503, 'missing_content');
  await queryWorld(stores, actor, { type: 'documentRead', id, expectedRef: current.contentRef });
  return { id, contentRef: current.contentRef, content: version.content };
}
export async function editDocument(stores: Stores, actor: Actor, value: unknown) {
  const { id, expectedRef, content } = editDocumentInputSchema.parse(value);
  await queryWorld(stores, actor, { type: 'documentRead', id, expectedRef });
  const version = await stores.sql.getRepository(DocumentContent).save({ content });
  return mutateWorld(stores, actor, {
    type: 'documentEdit',
    id,
    expectedRef,
    newRef: version.content_ref,
  });
}
export async function copyDocument(stores: Stores, actor: Actor, value: unknown) {
  const { id, expectedRef } = copyDocumentInputSchema.parse(value);
  await queryWorld(stores, actor, { type: 'documentRead', id, expectedRef });
  const document = await stores.sql.getRepository(Document).save({});
  return mutateWorld(stores, actor, {
    type: 'documentCopy',
    id,
    expectedRef,
    newId: document.id,
    newRef: expectedRef,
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

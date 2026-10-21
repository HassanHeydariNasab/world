import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { ApiError } from './errors.ts';
import type { Actor, Stores } from './stores.ts';

const changes = new WeakMap<Stores, EventEmitter>();
export function onWorldChange(stores: Stores, listener: (avatarPlayerId?: string) => void) {
  let events = changes.get(stores);
  if (!events) {
    events = new EventEmitter();
    changes.set(stores, events);
  }
  events.on('change', listener);
  return () => {
    events.removeListener('change', listener);
  };
}

export function notifyWorldChange(stores: Stores, avatarPlayerId?: string) {
  changes.get(stores)?.emit('change', avatarPlayerId);
}

export const worldScript = await readFile(new URL('./world.lua', import.meta.url), 'utf8');
const readScript = worldScript.replace(/^#!lua\n/, '#!lua flags=no-writes\n');
type Result = Record<string, any>;
const statuses: Record<string, number> = {
  unauthorized: 401,
  not_carried: 403,
  not_found: 404,
  dead: 409,
  occupied: 409,
  stale_position: 409,
  ground_full: 409,
  nothing_to_eat: 409,
  out_of_reach: 409,
  out_of_bounds: 409,
  already_exists: 409,
  insufficient_farm_space: 409,
};

async function evaluateScript(
  stores: Stores,
  actor: Actor | undefined,
  action: Record<string, unknown>,
  readOnly: boolean,
): Promise<Result> {
  if (stores.halted) throw new ApiError(503, 'authority_halted', true);
  const args = {
    arguments: [JSON.stringify({ command: action, playerId: actor?.id, token: actor?.token })],
  };
  try {
    const raw = readOnly
      ? await stores.valkey.evalRo(readScript, args)
      : await stores.valkey.eval(worldScript, args);
    const result = JSON.parse(String(raw)) as Result;
    if (result.error) {
      if (result.error === 'authority_halted') stores.halted = true;
      throw new ApiError(statuses[result.error] ?? 503, result.error, result.uncertain ?? false);
    }
    for (const field of ['documents', 'tiles', 'farms']) {
      if (result[field] && !Array.isArray(result[field])) result[field] = [];
    }
    if (!readOnly) {
      const counts = (await stores.valkey.sendCommand(['WAITAOF', '1', '0', '3000'])) as number[];
      if (Number(counts[0]) !== 1) throw new ApiError(503, 'uncertain_outcome', true);
    }
    return result;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    // Never replay a write when a disconnected client cannot establish its outcome.
    throw new ApiError(503, readOnly ? 'store_unavailable' : 'uncertain_outcome', !readOnly);
  }
}

export async function mutateWorld(
  stores: Stores,
  actor: Actor | undefined,
  action: Record<string, unknown>,
) {
  try {
    return await evaluateScript(stores, actor, action, false);
  } finally {
    notifyWorldChange(stores);
  }
}
export function queryWorld(stores: Stores, actor: Actor, action: Record<string, unknown>) {
  return evaluateScript(stores, actor, action, true);
}

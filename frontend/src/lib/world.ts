import type { Position, Player as StoredPlayer } from '../../../src/model.ts';

export type { Position };
export type Player = Omit<StoredPlayer, 'token'> & { avatarUrl: string | null };
export type PlayerState = { player: Player; documents: string[]; foodCapacity: number };
export type Tile = {
  position: Position;
  player?: Player;
  item?: { food: number };
  documentId?: string;
};
export type View = {
  tiles: Tile[];
  bounds: { minX: number; maxX: number; minY: number; maxY: number };
};
export type Paper = { id: string; contentRef: string; content: string };
export const distance = (a: Position, b: Position) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
export const positionKey = (p: Position) => `${p.x},${p.y}`;
export const serverUrl = (path: string) =>
  new URL(path, import.meta.env?.VITE_WORLD_SERVER_URL ?? 'http://127.0.0.1:3000');

export class RequestError extends Error {
  status: number;
  code: string;
  uncertain: boolean;
  constructor(status: number, code: string, uncertain = false) {
    super(code);
    this.status = status;
    this.code = code;
    this.uncertain = uncertain;
  }
}

export async function request<T>(path: 'auth/signup' | 'auth/login', body: unknown): Promise<T> {
  const post = body !== undefined;
  try {
    const response = await fetch(serverUrl(`/${path}`), {
      credentials: 'include',
      method: post ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json' },
      ...(post ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(15_000),
    });
    const data = await response.json();
    if (!response.ok) throw new RequestError(response.status, data.error, data.uncertain);
    return data;
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw new RequestError(503, 'connection_failed', post);
  }
}

const messages: Record<string, string> = {
  invalid_avatar: 'Choose a valid JPEG, PNG or WebP image.',
  avatar_too_large: 'Avatar images must be at most 2 MiB.',
  avatars_unavailable: 'Avatar storage is unavailable. Please try again.',
  upload_busy: 'An image upload is already in progress. Please try again.',
  invalid_credentials: 'Email or password is incorrect.',
  invalid_input: 'Check your input. Passwords need 12 characters and at most 72 UTF-8 bytes.',
  email_in_use: 'This email has an account. Sign in to continue.',
  unauthorized: 'Your session ended. Sign in again.',
  occupied: 'Another player occupies that tile.',
  stale_position: 'Your position changed.',
  out_of_bounds: 'You have reached the edge of the world.',
  ground_full: 'There is no room for that item on your tile.',
  nothing_to_eat: 'You need carried food and missing health to eat.',
  stale_document:
    'This document changed. Your draft is safe; reload the paper before editing again.',
  not_carried: 'You are no longer carrying that document.',
  dead: 'Your player has died. Refresh your state to continue.',
  out_of_reach: 'Move next to a living player to attack.',
  maintenance: 'The world is under maintenance. Please try again shortly.',
  auth_busy: 'Sign-in is busy. Please try again shortly.',
  connection_failed: 'Cannot reach the world server.',
  request_too_large: 'This request exceeds the 1 MiB limit.',
};
export function errorMessage(error: unknown) {
  if (!(error instanceof RequestError)) return 'Something went wrong.';
  return `${messages[error.code] ?? error.code.replaceAll('_', ' ')}${error.uncertain ? ' The action may have completed. Check your position and inventory before repeating it.' : ''}`;
}

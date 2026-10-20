import type { IncomingMessage } from 'node:http';
import { ApiError } from './errors.ts';
import { bearerTokenSchema, uuidSchema } from './validation.ts';
import type { Actor } from './stores.ts';

export const cookieName = 'world_session';
export function requestActor(request: IncomingMessage): Actor {
  let id: unknown = request.headers['x-player-id'];
  let authorization = request.headers.authorization;
  if (!id && !authorization) {
    try {
      const value = request.headers.cookie
        ?.split(';')
        .map((part) => part.trim())
        .find((part) => part.startsWith(`${cookieName}=`))
        ?.slice(cookieName.length + 1);
      const session = JSON.parse(decodeURIComponent(value ?? 'null'));
      id = session?.playerId;
      authorization = `Bearer ${session?.token}`;
    } catch {
      throw new ApiError(401, 'unauthorized');
    }
  }
  const token = bearerTokenSchema.safeParse(authorization);
  const player = uuidSchema.safeParse(id);
  if (!token.success || !player.success) throw new ApiError(401, 'unauthorized');
  return { id: player.data, token: token.data };
}

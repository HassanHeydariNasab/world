import type { Server } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { z, ZodError } from 'zod';
import { ApiError } from './errors.ts';
import { emptyInputSchema, uuidSchema, documentRequestLimit } from './validation.ts';
import { requestActor } from './session.ts';
import { onWorldChange } from './valkey.ts';
import type { Actor, Stores } from './stores.ts';
import * as world from './world.ts';

const commands = {
  move: world.movePlayer,
  eat: world.eatFood,
  'drop-food': world.dropFood,
  attack: world.attackPlayer,
  rename: world.renamePlayer,
  'tile-color': world.changeTileColor,
  'auth/logout': (stores: Stores, actor: Actor, body: unknown) => {
    emptyInputSchema.parse(body);
    return world.logout(stores, actor);
  },
  'documents/create': world.createDocument,
  'documents/read': world.readDocument,
  'documents/edit': world.editDocument,
  'documents/delete': world.deleteDocument,
  'documents/drop': world.dropDocument,
};
const messageSchema = z.strictObject({
  id: uuidSchema,
  command: z.enum(Object.keys(commands) as [keyof typeof commands, ...(keyof typeof commands)[]]),
  body: z.unknown(),
});

export function attachRealtime(server: Server, stores: Stores, frontendOrigin: string) {
  const sockets = new WebSocketServer({ noServer: true, maxPayload: documentRequestLimit });
  const updates = new Set<(avatarPlayerId?: string) => void>();
  // shortcut: recheck subscribed views per change; add spatial fanout when measured load needs it.
  const unsubscribe = onWorldChange(stores, (avatarPlayerId) => {
    for (const update of updates) update(avatarPlayerId);
  });
  server.on('upgrade', (request, socket, head) => {
    if (request.url !== '/socket') {
      socket.destroy();
      return;
    }
    if (
      (request.headers.origin && request.headers.origin !== frontendOrigin) ||
      sockets.clients.size >= 128
    ) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      return;
    }
    let actor: Actor;
    try {
      actor = requestActor(request);
    } catch {
      sockets.handleUpgrade(request, socket, head, (ws) => ws.close(4001, 'Sign in required'));
      return;
    }
    sockets.handleUpgrade(request, socket, head, (ws) => {
      let visiblePlayers = new Set<string>();
      let updating = false,
        dirty = true,
        executing = false,
        previous = '',
        alive = true;
      const send = (message: unknown) => {
        if (ws.readyState !== WebSocket.OPEN) return;
        if (ws.bufferedAmount > 1024 * 1024) {
          ws.terminate();
          return;
        }
        ws.send(JSON.stringify(message));
      };
      async function update() {
        dirty = true;
        if (updating || executing) return;
        updating = true;
        try {
          while (dirty && ws.readyState === WebSocket.OPEN && !executing) {
            dirty = false;
            const [current, view] = await Promise.all([
              world.getPlayer(stores, actor),
              world.getNearbyWorld(stores, actor, 8),
            ]);
            if (executing) {
              dirty = true;
              break;
            }
            visiblePlayers = new Set([
              actor.id,
              ...view.tiles.flatMap((tile: any) => (tile.player ? [tile.player.id] : [])),
            ]);
            const snapshot = JSON.stringify({ current, view });
            if (snapshot !== previous) {
              send({ type: 'state', current, view });
              previous = snapshot;
            }
          }
        } catch (error) {
          if (error instanceof ApiError && [401, 404].includes(error.status)) {
            ws.close(4001, 'Session ended');
          } else {
            ws.close(1013, 'World unavailable');
          }
        } finally {
          updating = false;
        }
      }
      const notify = (avatarPlayerId?: string) => {
        if (avatarPlayerId && visiblePlayers.has(avatarPlayerId))
          send({ type: 'avatar', playerId: avatarPlayerId });
        void update();
      };
      updates.add(notify);
      ws.on('pong', () => {
        alive = true;
      });
      const heartbeat = setInterval(() => {
        if (!alive) {
          ws.terminate();
          return;
        }
        alive = false;
        ws.ping();
      }, 30_000);
      heartbeat.unref();
      ws.on('error', () => {});
      ws.on('close', () => {
        updates.delete(notify);
        clearInterval(heartbeat);
      });
      ws.on('message', async (raw, binary) => {
        let id: string | undefined;
        let accepted = false;
        try {
          if (binary) throw new ApiError(400, 'invalid_input');
          const message = messageSchema.parse(JSON.parse(raw.toString()));
          id = message.id;
          if (executing) throw new ApiError(503, 'server_busy');
          executing = true;
          accepted = true;
          const result = await commands[message.command](stores, actor, message.body);
          send({ type: 'result', id, result });
          if (message.command === 'auth/logout') {
            ws.close(4001, 'Signed out');
            return;
          }
        } catch (error) {
          const failure =
            error instanceof ApiError
              ? error
              : error instanceof ZodError || error instanceof SyntaxError
                ? new ApiError(400, 'invalid_input')
                : new ApiError(503, 'store_unavailable', true);
          send({
            type: 'result',
            id,
            status: failure.status,
            error: failure.code,
            uncertain: failure.uncertain,
          });
          if (!id) ws.close(1008, 'Invalid command');
          else if (failure.status === 401) ws.close(4001, 'Session ended');
        } finally {
          if (accepted) {
            executing = false;
            void update();
          }
        }
      });
      void update();
    });
  });
  // Upgraded connections otherwise prevent the HTTP server from finishing shutdown.
  server.on('close', () => {
    unsubscribe();
    sockets.close();
  });
  const close = server.close.bind(server);
  server.close = ((callback?: (error?: Error) => void) => {
    for (const ws of sockets.clients) ws.terminate();
    return close(callback);
  }) as typeof server.close;
}

import { uploadAvatar, readAvatar } from './avatars.ts';
import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import express from 'express';
import { ZodError } from 'zod';
import type { ErrorRequestHandler, RequestHandler, Request, Response } from 'express';
import { attachRealtime } from './realtime.ts';
import { signup, login } from './auth.ts';
import { ApiError } from './errors.ts';
import { emptyInputSchema, documentRequestLimit } from './validation.ts';
import { cookieName, requestActor as actor } from './session.ts';
import type { Stores } from './stores.ts';
import {
  getPlayer,
  getNearbyWorld,
  movePlayer,
  eatFood,
  dropFood,
  attackPlayer,
  renamePlayer,
  changeTileColor,
  logout,
  createDocument,
  readDocument,
  editDocument,
  deleteDocument,
  dropDocument,
  plantFarms,
} from './world.ts';

export function createHealthServer(
  checkReady: () => Promise<void>,
  stores?: Stores,
  cronSecret = '',
) {
  const frontendOrigin = new URL(process.env.FRONTEND_ORIGIN ?? 'http://127.0.0.1:5173').origin;
  const app = express();
  app.disable('x-powered-by');
  app.use((request, response, next) => {
    response.vary('Origin');
    const origin = request.get('origin');
    if (origin && origin !== frontendOrigin) throw new ApiError(403, 'invalid_origin');
    if (origin)
      response.set({
        'Access-Control-Allow-Origin': frontendOrigin,
        'Access-Control-Allow-Credentials': 'true',
        'Access-Control-Allow-Methods': 'GET, POST',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Player-Id',
      });
    if (
      !origin &&
      request.method === 'POST' &&
      !request.get('authorization') &&
      request.headers.cookie?.includes(`${cookieName}=`)
    )
      throw new ApiError(403, 'invalid_origin');
    if (request.method === 'OPTIONS') {
      response.sendStatus(204);
      return;
    }
    next();
  });
  let active = 0;
  app.use((_request, response, next) => {
    response.set('Cache-Control', 'no-store');
    if (active >= 128) {
      response.status(503).json({ error: 'server_busy' });
      return;
    }
    active++;
    let finished = false;
    function release() {
      if (!finished) {
        finished = true;
        active--;
      }
    }
    response.once('finish', release);
    response.once('close', release);
    next();
  });
  app.get('/healthz', (_request, response) => {
    response.json({ status: 'ok' });
  });
  app.get('/readyz', async (_request, response) => {
    try {
      await checkReady();
      response.json({ status: 'ok' });
    } catch {
      response.status(503).json({ status: 'not_ready' });
    }
  });
  if (stores) {
    app.post(
      '/avatar',
      async (req, _res, next) => {
        await getPlayer(stores, actor(req));
        next();
      },
      express.raw({ type: ['image/jpeg', 'image/png', 'image/webp'], limit: '2mb' }),
      async (req: Request, res: Response) => {
        if (!Buffer.isBuffer(req.body)) throw new ApiError(415, 'invalid_avatar');
        res.json(await uploadAvatar(stores, actor(req), req.body));
      },
    );
    app.get('/avatars/:playerId', async (req: Request, res: Response) => {
      const body = await readAvatar(stores.avatars, String(req.params.playerId));
      res
        .set({
          'Content-Type': 'image/webp',
          'X-Content-Type-Options': 'nosniff',
        })
        .send(body);
    });
    const json = (limit = 1024 * 1024): RequestHandler[] => [
      (request: Request, _response: express.Response, next: express.NextFunction) => {
        if (!request.is('application/json')) throw new ApiError(415, 'json_required');
        next();
      },
      express.json({
        limit,
        verify: (_request, _response, buffer) => {
          try {
            new TextDecoder('utf-8', { fatal: true }).decode(buffer);
          } catch {
            throw new ApiError(400, 'invalid_json');
          }
        },
      }),
    ];
    app.post(
      '/crons/seed-food',
      (req: Request, _res: Response, next: express.NextFunction) => {
        if (!cronSecret) throw new ApiError(404, 'not_found');
        const expected = Buffer.from(`Bearer ${cronSecret}`);
        const supplied = Buffer.from(req.get('authorization') ?? '');
        if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected))
          throw new ApiError(401, 'unauthorized');
        next();
      },
      json(),
      async (req: Request, res: Response) => {
        emptyInputSchema.parse(req.body);
        res.json(await plantFarms(stores));
      },
    );
    app.post('/auth/signup', json(), async (req: Request, res: Response) => {
      sendSession(req, res, await signup(stores, req.body));
    });
    app.post('/auth/login', json(), async (req: Request, res: Response) => {
      sendSession(req, res, await login(stores, req.body));
    });
    function sendSession(req: Request, res: Response, result: Awaited<ReturnType<typeof login>>) {
      if (!req.get('origin')) {
        res.json(result);
        return;
      }
      const { token, ...publicResult } = result;
      res.cookie(cookieName, JSON.stringify({ playerId: result.playerId, token }), {
        httpOnly: true,
        sameSite: 'strict',
        secure: frontendOrigin.startsWith('https:'),
        path: '/',
      });
      res.json(publicResult);
    }
    app.get('/me', async (req: Request, res: Response) => {
      res.json(await getPlayer(stores, actor(req)));
    });
    app.get('/view', async (req: Request, res: Response) => {
      res.json(await getNearbyWorld(stores, actor(req), Number(req.query.radius ?? '8')));
    });
    app.post('/move', json(), async (req: Request, res: Response) => {
      res.json(await movePlayer(stores, actor(req), req.body));
    });
    app.post('/eat', json(), async (req: Request, res: Response) => {
      res.json(await eatFood(stores, actor(req), req.body));
    });
    app.post('/drop-food', json(), async (req: Request, res: Response) => {
      res.json(await dropFood(stores, actor(req), req.body));
    });
    app.post('/attack', json(), async (req: Request, res: Response) => {
      res.json(await attackPlayer(stores, actor(req), req.body));
    });
    app.post('/rename', json(), async (req: Request, res: Response) => {
      res.json(await renamePlayer(stores, actor(req), req.body));
    });
    app.post('/tile-color', json(), async (req: Request, res: Response) => {
      res.json(await changeTileColor(stores, actor(req), req.body));
    });
    app.post('/auth/logout', json(), async (req: Request, res: Response) => {
      emptyInputSchema.parse(req.body);
      const result = await logout(stores, actor(req));
      res.clearCookie(cookieName, { path: '/' });
      res.json(result);
    });
    app.post(
      '/documents/create',
      json(documentRequestLimit),
      async (req: Request, res: Response) => {
        res.json(await createDocument(stores, actor(req), req.body));
      },
    );
    app.post('/documents/read', json(), async (req: Request, res: Response) => {
      res.json(await readDocument(stores, actor(req), req.body));
    });
    app.post('/documents/edit', json(documentRequestLimit), async (req: Request, res: Response) => {
      res.json(await editDocument(stores, actor(req), req.body));
    });
    app.post('/documents/delete', json(), async (req: Request, res: Response) => {
      res.json(await deleteDocument(stores, actor(req), req.body));
    });
    app.post('/documents/drop', json(), async (req: Request, res: Response) => {
      res.json(await dropDocument(stores, actor(req), req.body));
    });
  }
  app.use((_request, _response) => {
    throw new ApiError(404, 'not_found');
  });
  const errors: ErrorRequestHandler = (error, _request, response, _next) => {
    let failure: ApiError;
    if (error instanceof ApiError) failure = error;
    else if (error instanceof ZodError) failure = new ApiError(400, 'invalid_input');
    else if (error?.type === 'entity.too.large') failure = new ApiError(413, 'request_too_large');
    else if (['entity.parse.failed', 'entity.verify.failed'].includes(error?.type))
      failure = new ApiError(400, 'invalid_json');
    else if (error?.status === 415) failure = new ApiError(415, 'json_required');
    else failure = new ApiError(503, 'store_unavailable', true);
    response
      .status(failure.status)
      .json({ error: failure.code, ...(failure.uncertain ? { uncertain: true } : {}) });
  };
  app.use(errors);
  const server = createServer(app);
  if (stores) attachRealtime(server, stores, frontendOrigin);
  server.requestTimeout = 10_000;
  server.headersTimeout = 10_000;
  return server;
}

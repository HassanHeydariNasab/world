import { createServer } from 'node:http';
import express from 'express';
import { ZodError } from 'zod';
import type { ErrorRequestHandler, RequestHandler, Request, Response } from 'express';
import { signup, login } from './auth.ts';
import { ApiError } from './errors.ts';
import { emptyInputSchema, uuidSchema, bearerTokenSchema } from './validation.ts';
import type { Actor, Stores } from './stores.ts';
import {
  getPlayer,
  getNearbyWorld,
  movePlayer,
  eatFood,
  dropFood,
  attackPlayer,
  renamePlayer,
  respawnPlayer,
  logout,
  createDocument,
  readDocument,
  editDocument,
  copyDocument,
  deleteDocument,
  dropDocument,
} from './world.ts';

function actor(request: Request): Actor {
  const token = bearerTokenSchema.safeParse(request.get('authorization'));
  if (!token.success || !request.get('x-player-id')) throw new ApiError(401, 'unauthorized');
  return { id: uuidSchema.parse(request.get('x-player-id')), token: token.data };
}

export function createHealthServer(checkReady: () => Promise<void>, stores?: Stores) {
  const app = express();
  app.disable('x-powered-by');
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
    const json: RequestHandler[] = [
      (request: Request, _response: express.Response, next: express.NextFunction) => {
        if (!request.is('application/json')) throw new ApiError(415, 'json_required');
        next();
      },
      express.json({
        limit: '1mb',
        verify: (_request, _response, buffer) => {
          try {
            new TextDecoder('utf-8', { fatal: true }).decode(buffer);
          } catch {
            throw new ApiError(400, 'invalid_json');
          }
        },
      }),
    ];
    app.post('/auth/signup', json, async (req: Request, res: Response) => {
      res.json(await signup(stores, req.body));
    });
    app.post('/auth/login', json, async (req: Request, res: Response) => {
      res.json(await login(stores, req.body));
    });
    app.get('/me', async (req: Request, res: Response) => {
      res.json(await getPlayer(stores, actor(req)));
    });
    app.get('/view', async (req: Request, res: Response) => {
      res.json(await getNearbyWorld(stores, actor(req), Number(req.query.radius ?? '8')));
    });
    app.post('/move', json, async (req: Request, res: Response) => {
      res.json(await movePlayer(stores, actor(req), req.body));
    });
    app.post('/eat', json, async (req: Request, res: Response) => {
      res.json(await eatFood(stores, actor(req), req.body));
    });
    app.post('/drop-food', json, async (req: Request, res: Response) => {
      res.json(await dropFood(stores, actor(req), req.body));
    });
    app.post('/attack', json, async (req: Request, res: Response) => {
      res.json(await attackPlayer(stores, actor(req), req.body));
    });
    app.post('/rename', json, async (req: Request, res: Response) => {
      res.json(await renamePlayer(stores, actor(req), req.body));
    });
    app.post('/respawn', json, async (req: Request, res: Response) => {
      emptyInputSchema.parse(req.body);
      res.json(await respawnPlayer(stores, actor(req)));
    });
    app.post('/auth/logout', json, async (req: Request, res: Response) => {
      emptyInputSchema.parse(req.body);
      res.json(await logout(stores, actor(req)));
    });
    app.post('/documents/create', json, async (req: Request, res: Response) => {
      res.json(await createDocument(stores, actor(req), req.body));
    });
    app.post('/documents/read', json, async (req: Request, res: Response) => {
      res.json(await readDocument(stores, actor(req), req.body));
    });
    app.post('/documents/edit', json, async (req: Request, res: Response) => {
      res.json(await editDocument(stores, actor(req), req.body));
    });
    app.post('/documents/copy', json, async (req: Request, res: Response) => {
      res.json(await copyDocument(stores, actor(req), req.body));
    });
    app.post('/documents/delete', json, async (req: Request, res: Response) => {
      res.json(await deleteDocument(stores, actor(req), req.body));
    });
    app.post('/documents/drop', json, async (req: Request, res: Response) => {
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
  server.requestTimeout = 10_000;
  server.headersTimeout = 10_000;
  return server;
}

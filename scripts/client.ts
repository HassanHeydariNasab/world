import { createInterface } from 'node:readline';

const mode = process.argv[2] ?? 'login';
const base = process.env.WORLD_API_URL ?? 'http://127.0.0.1:3000';
let playerId = '',
  token = '';
async function request(path: string, data?: unknown) {
  const response = await fetch(new URL(path, base), {
    method: data === undefined ? 'GET' : 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}`, 'x-player-id': playerId } : {}),
    },
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    signal: AbortSignal.timeout(10_000),
  }).catch(() => {
    throw new Error(
      'Connection failed; an action may have completed. Inspect me/view before retrying.',
    );
  });
  const result = (await response.json()) as Record<string, any>;
  if (!response.ok)
    throw new Error(
      `${response.status} ${result.error}${result.uncertain ? '; outcome uncertain: inspect state before any retry' : ''}`,
    );
  return result;
}

const routes: Record<string, string> = {
  move: '/move',
  eat: '/eat',
  dropFood: '/drop-food',
  attack: '/attack',
  rename: '/rename',
  respawn: '/respawn',
  logout: '/auth/logout',
  documentCreate: '/documents/create',
  documentRead: '/documents/read',
  documentEdit: '/documents/edit',
  documentCopy: '/documents/copy',
  documentDelete: '/documents/delete',
  documentDrop: '/documents/drop',
};
async function submit(line: string) {
  const { type, ...input } = JSON.parse(line);
  if (!Object.hasOwn(routes, type)) throw new Error('Unknown command');
  return request(routes[type]!, input);
}

try {
  if (!['signup', 'login'].includes(mode)) throw new Error('Use client [signup|login]');
  const email = process.env.WORLD_EMAIL,
    password = process.env.WORLD_PASSWORD;
  if (!email || !password)
    throw new Error('Set WORLD_EMAIL and WORLD_PASSWORD in your ignored .env');
  const session = await request(`/auth/${mode}`, {
    email,
    password,
    ...(mode === 'signup' ? { name: process.env.WORLD_NAME ?? '' } : {}),
  });
  playerId = session.playerId;
  token = session.token;
  console.log(JSON.stringify({ player: session.player, documents: session.documents }));
  console.log(
    'Enter me, view, or one JSON command per line. EOF exits; your Player remains in the world.',
  );
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of input) {
    if (!line.trim()) continue;
    try {
      const result =
        line === 'me'
          ? await request('/me')
          : line === 'view'
            ? await request('/view')
            : await submit(line);
      console.log(JSON.stringify(result));
    } catch (error) {
      console.error(
        error instanceof Error ? error.message : 'Request failed; inspect state before retrying',
      );
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Client failed');
  process.exitCode = 1;
}

import { randomUUID } from 'node:crypto';
import { S3Client, PutObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import sharp from 'sharp';
import { z } from 'zod';
import { ApiError } from './errors.ts';
import { queryWorld, notifyWorldChange } from './valkey.ts';
import type { Actor, Stores } from './stores.ts';

const storageSchema = z.object({
  S3_ENDPOINT: z.url({ protocol: /^https?$/, hostname: /.+/ }),
  S3_REGION: z.string().min(1).default('us-east-1'),
  S3_BUCKET: z.string().regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/),
  S3_ACCESS_KEY_ID: z.string().min(1),
  S3_SECRET_ACCESS_KEY: z.string().min(1),
});
export type AvatarStorage = { client: S3Client; bucket: string };
export function createAvatarStorage(
  env: NodeJS.ProcessEnv = process.env,
): AvatarStorage | undefined {
  if (!env.S3_ENDPOINT) return;
  const parsed = storageSchema.safeParse(env);
  if (!parsed.success) throw new Error(`${String(parsed.error.issues[0]!.path[0])} is invalid`);
  const config = parsed.data;
  return {
    bucket: config.S3_BUCKET,
    client: new S3Client({
      endpoint: config.S3_ENDPOINT,
      region: config.S3_REGION,
      credentials: {
        accessKeyId: config.S3_ACCESS_KEY_ID,
        secretAccessKey: config.S3_SECRET_ACCESS_KEY,
      },
      forcePathStyle: true,
      maxAttempts: 1,
    }),
  };
}

export async function decoratePlayers(stores: Stores, players: Record<string, any>[]) {
  if (!players.length) return;
  const rows: { id: string; avatar_key: string | null }[] = await stores.sql.query(
    'SELECT id, avatar_key FROM players WHERE id=ANY($1::uuid[])',
    [players.map((player) => player.id)],
  );
  const keys = new Map(rows.map((row) => [row.id, row.avatar_key]));
  for (const player of players)
    player.avatarUrl = keys.get(player.id) ? `/avatars/${keys.get(player.id)}` : null;
}

export async function normalizeAvatar(input: Buffer) {
  if (input.length > 2 * 1024 * 1024) throw new ApiError(413, 'avatar_too_large');
  try {
    const image = sharp(input, { limitInputPixels: 16_000_000 });
    const metadata = await image.metadata();
    if (!metadata.format || !['jpeg', 'png', 'webp'].includes(metadata.format))
      throw new Error('format');
    return await image.rotate().resize(256, 256, { fit: 'cover' }).webp({ quality: 85 }).toBuffer();
  } catch {
    throw new ApiError(400, 'invalid_avatar');
  }
}
let active = 0;
export async function uploadAvatar(stores: Stores, actor: Actor, input: Buffer) {
  await queryWorld(stores, actor, { type: 'me' });
  if (!stores.avatars) throw new ApiError(503, 'avatars_unavailable');
  if (active >= 2) throw new ApiError(503, 'upload_busy');
  active++;
  try {
    const body = await normalizeAvatar(input);
    const key = `${actor.id}/${randomUUID()}.webp`;
    await stores.avatars.client.send(
      new PutObjectCommand({
        Bucket: stores.avatars.bucket,
        Key: key,
        Body: body,
        ContentType: 'image/webp',
      }),
      { abortSignal: AbortSignal.timeout(10_000) },
    );
    await queryWorld(stores, actor, { type: 'me' });
    // shortcut: replaced/unpublished objects are retained; add cleanup when storage growth warrants it.
    await stores.sql.query('UPDATE players SET avatar_key=$1 WHERE id=$2', [key, actor.id]);
    notifyWorldChange(stores);
    return { avatarUrl: `/avatars/${key}` };
  } finally {
    active--;
  }
}

export async function readAvatar(storage: AvatarStorage | undefined, key: string) {
  if (!storage) throw new ApiError(503, 'avatars_unavailable');
  if (!/^[0-9a-f-]{36}\/[0-9a-f-]{36}\.webp$/.test(key)) throw new ApiError(404, 'not_found');
  try {
    const result = await storage.client.send(
      new GetObjectCommand({ Bucket: storage.bucket, Key: key }),
      { abortSignal: AbortSignal.timeout(10_000) },
    );
    if (!result.Body) throw new ApiError(404, 'not_found');
    return Buffer.from(await result.Body.transformToByteArray());
  } catch (error) {
    if ((error as { name?: string }).name === 'NoSuchKey') throw new ApiError(404, 'not_found');
    throw error;
  }
}

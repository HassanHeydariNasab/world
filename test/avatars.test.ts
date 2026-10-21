import assert from 'node:assert/strict';
import { test } from 'node:test';
import sharp from 'sharp';
import {
  normalizeAvatar,
  createAvatarStorage,
  decoratePlayers,
  readAvatar,
} from '../src/avatars.ts';
import { S3Client, CopyObjectCommand } from '@aws-sdk/client-s3';
import type { QueryRunner } from 'typeorm';
import { PlayerAvatarKey1792540800000 } from '../migrations/1792540800000-PlayerAvatarKey.ts';
import { ApiError } from '../src/errors.ts';

test('avatar URLs derive only from player UUIDs, with no storage lookup', () => {
  const players = [{ id: '00112233-4455-6677-8899-aabbccddeeff' }] as Record<string, any>[];
  decoratePlayers(players);
  assert.equal(players[0]!.avatarUrl, '/avatars/00112233-4455-6677-8899-aabbccddeeff');
  decoratePlayers([]);
});

test('avatar reads validate UUIDs before accessing S3 and propagate storage failures', async (t) => {
  const storage = createAvatarStorage({
    S3_ENDPOINT: 'http://localhost:29000',
    S3_BUCKET: 'avatar-test',
    S3_ACCESS_KEY_ID: 'test',
    S3_SECRET_ACCESS_KEY: 'test',
  })!;
  t.after(() => storage.client.destroy());
  let key: string | undefined;
  let failure: Error | undefined;
  const send = t.mock.method(storage.client, 'send', async (command: any) => {
    key = command.input.Key;
    if (failure) throw failure;
    return { Body: { transformToByteArray: async () => Buffer.from('image') } };
  });
  for (const invalid of [
    '../private',
    'x'.repeat(36),
    '00112233-4455-6677-8899-aabbccddeeff/old.webp',
  ])
    await assert.rejects(readAvatar(storage, invalid), (error: ApiError) => error.status === 404);
  assert.equal(send.mock.callCount(), 0);
  assert.deepEqual(
    await readAvatar(storage, '00112233-4455-6677-8899-AABBCCDDEEFF'),
    Buffer.from('image'),
  );
  assert.equal(key, '00112233-4455-6677-8899-aabbccddeeff');
  failure = Object.assign(new Error('missing'), { name: 'NoSuchKey' });
  await assert.rejects(readAvatar(storage, key!), (error: ApiError) => error.status === 404);
  failure = new Error('unavailable');
  await assert.rejects(readAvatar(storage, key!), failure);
});

test('avatar migration preserves existing objects before dropping SQL references', async (t) => {
  const env = {
    S3_ENDPOINT: 'http://localhost:29000',
    S3_BUCKET: 'avatar-test',
    S3_ACCESS_KEY_ID: 'test',
    S3_SECRET_ACCESS_KEY: 'test',
  };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const row = {
    id: '00112233-4455-6677-8899-aabbccddeeff',
    avatar_key: '00112233-4455-6677-8899-aabbccddeeff/old.webp',
  };
  const queries: string[] = [];
  const runner = {
    async query(query: string) {
      queries.push(query);
      return [row];
    },
  } as QueryRunner;
  const send = t.mock.method(S3Client.prototype, 'send', async (command: any) => {
    assert(command instanceof CopyObjectCommand);
    assert.equal(command.input.Key, row.id);
    assert.equal(command.input.CopySource, `avatar-test/${encodeURIComponent(row.avatar_key)}`);
    assert.equal(command.input.CacheControl, 'no-store');
    assert.equal(queries.length, 1);
    return {};
  });
  const migration = new PlayerAvatarKey1792540800000();
  await migration.up(runner);
  assert.equal(send.mock.callCount(), 1);
  assert.equal(queries[1], 'ALTER TABLE players DROP COLUMN avatar_key');
  queries.length = 0;
  send.mock.mockImplementation(async () => {
    throw new Error('copy failed');
  });
  await assert.rejects(migration.up(runner), /copy failed/);
  assert.equal(queries.length, 1);
});

test('avatars decode real raster input, remove metadata and normalize to bounded WebP', async () => {
  const source = await sharp({
    create: { width: 40, height: 20, channels: 3, background: '#2859bd' },
  })
    .png()
    .toBuffer();
  const output = await normalizeAvatar(source);
  const metadata = await sharp(output).metadata();
  assert.equal(metadata.format, 'webp');
  assert.equal(metadata.width, 256);
  assert.equal(metadata.height, 256);
  assert.equal(metadata.exif, undefined);
  for (const invalid of [
    Buffer.from('not an image'),
    Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>'),
  ])
    await assert.rejects(
      normalizeAvatar(invalid),
      (error: unknown) => error instanceof ApiError && error.code === 'invalid_avatar',
    );
  await assert.rejects(
    normalizeAvatar(Buffer.alloc(2 * 1024 * 1024 + 1)),
    (error: unknown) => error instanceof ApiError && error.status === 413,
  );
  const huge = await sharp({
    create: { width: 5000, height: 4000, channels: 3, background: '#fff' },
  })
    .png()
    .toBuffer();
  await assert.rejects(
    normalizeAvatar(huge),
    (error: unknown) => error instanceof ApiError && error.code === 'invalid_avatar',
  );
});

test('S3 configuration stays optional and reports missing variable names without credentials', () => {
  assert.equal(createAvatarStorage({}), undefined);
  assert.throws(
    () =>
      createAvatarStorage({
        S3_ENDPOINT: 'http://localhost:29000',
        S3_ACCESS_KEY_ID: 'private-test-key',
      }),
    (error: Error) => !error.message.includes('private-test-key'),
  );
});

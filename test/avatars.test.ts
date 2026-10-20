import assert from 'node:assert/strict';
import { test } from 'node:test';
import sharp from 'sharp';
import { normalizeAvatar, createAvatarStorage } from '../src/avatars.ts';
import { ApiError } from '../src/errors.ts';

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

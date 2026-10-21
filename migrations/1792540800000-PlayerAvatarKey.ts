import assert from 'node:assert/strict';
import { CopyObjectCommand } from '@aws-sdk/client-s3';
import type { MigrationInterface, QueryRunner } from 'typeorm';
import { createAvatarStorage } from '../src/avatars.ts';

export class PlayerAvatarKey1792540800000 implements MigrationInterface {
  async up(runner: QueryRunner) {
    const rows: { id: string; avatar_key: string }[] = await runner.query(
      'SELECT id, avatar_key FROM players WHERE avatar_key IS NOT NULL',
    );
    if (rows.length) {
      const storage = createAvatarStorage();
      assert(storage, 'Avatar migration requires the configured S3 storage');
      try {
        for (const row of rows) {
          await storage.client.send(
            new CopyObjectCommand({
              Bucket: storage.bucket,
              Key: row.id,
              CopySource: `${storage.bucket}/${encodeURIComponent(row.avatar_key)}`,
              MetadataDirective: 'REPLACE',
              ContentType: 'image/webp',
              CacheControl: 'no-store',
            }),
            { abortSignal: AbortSignal.timeout(10_000) },
          );
        }
      } finally {
        storage.client.destroy();
      }
    }
    await runner.query('ALTER TABLE players DROP COLUMN avatar_key');
  }

  async down(): Promise<void> {
    throw new Error('Avatar overwrites cannot reconstruct previous version references');
  }
}

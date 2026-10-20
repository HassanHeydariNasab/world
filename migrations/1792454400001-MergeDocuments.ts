import assert from 'node:assert/strict';
import type { MigrationInterface, QueryRunner } from 'typeorm';
import type { Valkey } from '../src/stores.ts';
import { auditWorld } from '../src/recovery.ts';
import { uuidSchema } from '../src/validation.ts';

export const documentMigrationFence = 'merge-documents';

// The legacy document-to-text mapping exists only in the paired Valkey store.
export function mergeDocumentsMigration(valkey?: Valkey) {
  return class MergeDocuments1792454400001 implements MigrationInterface {
    async up(runner: QueryRunner) {
      const [{ count }] = await runner.query('SELECT count(*) FROM documents');
      if (Number(count)) {
        assert(valkey?.isReady, 'Document migration requires the connected paired Valkey store');
        const [identity] = await runner.query(
          'SELECT authority_id, initialized FROM world_storage',
        );
        const meta = await valkey.hGetAll('meta');
        assert(!meta.halted, 'Cannot migrate a quarantined world');
        assert(
          !identity?.initialized || meta.authorityId === identity.authority_id,
          'Document migration requires matching authority identities',
        );
        const acquired = await valkey.hSetNX('meta', 'maintenance', documentMigrationFence);
        assert(
          acquired || meta.maintenance === documentMigrationFence,
          'World already in maintenance',
        );
        assert.equal(
          Number(((await valkey.sendCommand(['WAITAOF', '1', '0', '3000'])) as number[])[0]),
          1,
        );
      }
      await runner.query('ALTER TABLE documents ADD COLUMN content text');
      if (Number(count)) {
        for await (const batch of valkey!.hScanIterator('docrefs', { COUNT: 1000 })) {
          for (const { field, value } of batch) {
            const rows = await runner.query(
              `
              UPDATE documents d SET content = c.content FROM document_content c
              WHERE d.id=$1 AND c.content_ref=$2 RETURNING d.id`,
              [uuidSchema.parse(field), uuidSchema.parse(value)],
            );
            assert.equal(rows[1], 1, 'Missing legacy document identity or text');
          }
        }
      }
      // Unlinked IDs and historical text have no physical document to preserve.
      await runner.query(`
        DELETE FROM documents WHERE content IS NULL;
        ALTER TABLE documents ALTER COLUMN content SET NOT NULL;
        ALTER TABLE documents ADD CONSTRAINT documents_content_size CHECK (octet_length(content) <= 4194304);
      `);
      if (Number(count)) await auditWorld(runner, valkey!);
      await runner.query('DROP TABLE document_content');
      // initializeWorld audits the committed schema before releasing the durable fence.
    }
    async down(): Promise<void> {
      throw new Error('Document storage merge cannot reconstruct discarded text history');
    }
  };
}

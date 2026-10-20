import 'reflect-metadata';
import { fileURLToPath } from 'node:url';
import { DataSource, EntitySchema } from 'typeorm';

export const Account = new EntitySchema<{ id: string; email: string; password_hash: string }>({
  name: 'Account',
  tableName: 'players',
  columns: {
    id: { type: 'uuid', primary: true, generated: 'uuid' },
    email: { type: 'text', unique: true },
    password_hash: { type: 'text' },
  },
});
export const Document = new EntitySchema<{ id: string }>({
  name: 'Document',
  tableName: 'documents',
  columns: { id: { type: 'uuid', primary: true, generated: 'uuid' } },
});
export const DocumentContent = new EntitySchema<{ content_ref: string; content: string }>({
  name: 'DocumentContent',
  tableName: 'document_content',
  columns: {
    content_ref: { type: 'uuid', primary: true, generated: 'uuid' },
    content: { type: 'text' },
  },
});

export function createDatabase(url: string) {
  return new DataSource({
    type: 'postgres',
    url,
    entities: [Account, Document, DocumentContent],
    migrations: [fileURLToPath(new URL('../migrations/*.ts', import.meta.url))],
    migrationsRun: true,
    synchronize: false,
    extra: {
      max: 5,
      connectionTimeoutMillis: 3000,
      statement_timeout: 3000,
      options: '-c synchronous_commit=on',
    },
  });
}

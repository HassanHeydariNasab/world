import 'reflect-metadata';
import { DataSource, EntitySchema } from 'typeorm';
import { Initial1792368000000 } from '../migrations/1792368000000-Initial.ts';
import { EmailIdentity1792368000001 } from '../migrations/1792368000001-EmailIdentity.ts';
import { AuthorityIdentity1792368000002 } from '../migrations/1792368000002-AuthorityIdentity.ts';
import { PlayerAvatar1792454400000 } from '../migrations/1792454400000-PlayerAvatar.ts';
import { mergeDocumentsMigration } from '../migrations/1792454400001-MergeDocuments.ts';
import { PlayerAvatarKey1792540800000 } from '../migrations/1792540800000-PlayerAvatarKey.ts';
import type { Valkey } from './stores.ts';

export const Account = new EntitySchema<{ id: string; email: string; password_hash: string }>({
  name: 'Account',
  tableName: 'players',
  columns: {
    id: { type: 'uuid', primary: true, generated: 'uuid' },
    email: { type: 'text', unique: true },
    password_hash: { type: 'text' },
  },
});
export const Document = new EntitySchema<{ id: string; content: string }>({
  name: 'Document',
  tableName: 'documents',
  columns: {
    id: { type: 'uuid', primary: true, generated: 'uuid' },
    content: { type: 'text' },
  },
});

export function createDatabase(url: string, valkey?: Valkey) {
  return new DataSource({
    type: 'postgres',
    url,
    entities: [Account, Document],
    migrations: [
      Initial1792368000000,
      EmailIdentity1792368000001,
      AuthorityIdentity1792368000002,
      PlayerAvatar1792454400000,
      mergeDocumentsMigration(valkey),
      PlayerAvatarKey1792540800000,
    ],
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

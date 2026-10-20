import type { DataSource } from 'typeorm';
import type { createClient } from 'redis';

export type Valkey = ReturnType<typeof createClient<{}, {}, {}, 3, {}>>;
export type Stores = { sql: DataSource; valkey: Valkey; halted?: boolean };
export type Actor = { id: string; token: string };

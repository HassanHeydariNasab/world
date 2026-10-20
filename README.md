# World

Persistent headless simulation using Node.js 24, TypeScript, Express 5, TypeORM, Zod, bcrypt, PostgreSQL 18 and Valkey 9.1.2. Accounts, documents, cardinal movement, food, combat, death, respawn, and replenishment are implemented. There is one world. PostgreSQL holds private accounts and immutable document identities/text; Valkey holds changing physical state and current text references.

## Local development

Install Node.js 24.14 or newer in the 24.x line and Docker Compose, then:

For a fresh checkout, create `.env` once; keep an existing `.env` so the running database credentials continue to match.

```sh
cp .env.example .env
chmod 600 .env
npm ci
npm run services:up
npm run dev
```

The API listens at `http://127.0.0.1:3000`. PostgreSQL uses loopback port 25432 and Valkey uses 26379 to avoid the usual local service ports. `.env` is ignored; its example credentials are for local development only. If changing the PostgreSQL password, update both POSTGRES_PASSWORD and DATABASE_URL before first initialization. Existing database volumes retain their original credentials.

```sh
curl --fail http://127.0.0.1:3000/healthz
curl --fail http://127.0.0.1:3000/readyz
npm run check
npm run test:integration
```

`/healthz` checks the HTTP process; `/readyz` checks database connections, schema and maintenance/quarantine state. Startup audits saved world/index/SQL-reference invariants and requires AOF with appendfsync always and noeviction. Invalid saved state prevents startup. `npm start` runs without the development watcher. SIGINT/SIGTERM closes the HTTP listener and database clients.

`services:down` stops this project's containers while preserving volumes. `services:up` restores them. Restart the app after a lost Valkey connection; writes are not buffered/replayed while disconnected.

TypeORM applies pending migrations automatically when the database initializes (`migrationsRun: true`). Schema synchronization stays disabled. Existing schemas must have matching TypeORM migration history.

Create a migration with `npx typeorm migration:create migrations/DescribeChange`, use `import type { MigrationInterface, QueryRunner } from 'typeorm'` for Node's native TypeScript support, and implement its `up` and `down` methods. Timestamped migration classes are discovered automatically. Run `npm run format`, review the SQL, then restart the app to apply it. Never edit an applied migration; TypeORM tracks names/timestamps rather than file checksums.

Integration tests require local `valkey-server` 9.1.2, `pg_dump`/`pg_restore` matching PostgreSQL 18, and development PostgreSQL credentials allowed to create temporary schemas/databases. Tests start a private Unix-socket Valkey, use generated SQL schemas/databases, and remove only their fixtures. Do not point tests at production. The suite covers independent-connection contention, exact food examples, session replacement, document conflicts, crowded placement, mutual death, OOM, compensation after injected write failure, SIGKILL/AOF recovery, and coordinated backup/restore. MMO load and a human playtest remain open.

## Headless client and API

Add your `WORLD_EMAIL`, `WORLD_PASSWORD`, and optionally `WORLD_NAME` to the ignored `.env`, then:

```sh
npm run client -- signup
# Later sessions:
npm run client
```

Email is trimmed/lowercased and unique ignoring case. Passwords require at least 12 characters and at most 72 UTF-8 bytes. bcrypt uses cost 12 and library-generated salts; oversized passwords are rejected rather than silently truncated. See the [bcrypt byte-limit documentation](https://github.com/kelektiv/node.bcrypt.js#security-issues-and-concerns). At most two password operations run concurrently; excess requests receive 503 rather than queueing. See [password-storage guidance](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html). Signup that loses its response or fails after SQL commit can be recovered through login with the same email/password; login reuses the same Player UUID and body.

The client accepts `me`, `view`, or one JSON command per line. Closing it leaves the Player present and attackable. It keeps its token in memory and never prints it.

| Route                | Input / result                                                                             |
| -------------------- | ------------------------------------------------------------------------------------------ |
| `POST /auth/signup`  | `{email,password,name}` → Player ID, single-session token, current Player and document IDs |
| `POST /auth/login`   | `{email,password}` → same Player with a replacement token; old token stops working         |
| `GET /me`            | Current Player and carried document IDs; token/email/password hash omitted                 |
| `GET /view?radius=8` | Sparse nearby Players, ground food and document IDs; radius 0–16 bounds response work      |

Authenticated requests use `X-Player-Id: <UUID>` and `Authorization: Bearer <token>`. Tokens never appear in public state. Request bodies must be JSON, at most 1 MiB as an HTTP resource limit. Encoded malformed Unicode/NUL text is rejected because PostgreSQL text cannot represent it. The earlier proposed 8-KiB document ceiling and count quotas are not enforced.

Each mutation/query has a named function in `src/world.ts`, called directly from its Express route. There are no World/Auth service classes or generic action dispatcher. For example:

```ts
await movePlayer(stores, actor, { from: { x: 12, y: -3 }, dx: 1, dy: 0 });
await eatFood(stores, actor, { amount: 10 });
await createDocument(stores, actor, { content: 'Hello' });
```

POST bodies contain the fields below, without a `type` field. The CLI still accepts typed JSON intentions and maps them to these routes. The former `/commands` endpoint has been removed.

| Route                    | Body                                                             | CLI type         |
| ------------------------ | ---------------------------------------------------------------- | ---------------- |
| `POST /move`             | `from:{x,y}`, `dx`, `dy`; one cardinal tile with expected source | `move`           |
| `POST /eat`              | Positive integer `amount`                                        | `eat`            |
| `POST /drop-food`        | Positive integer `amount`; drops only what fits                  | `dropFood`       |
| `POST /attack`           | Adjacent living `targetId`; both participants lose one health    | `attack`         |
| `POST /rename`           | Arbitrary `name`                                                 | `rename`         |
| `POST /respawn`          | `{}`                                                             | `respawn`        |
| `POST /auth/logout`      | `{}`                                                             | `logout`         |
| `POST /documents/create` | Arbitrary `content`, including empty text                        | `documentCreate` |
| `POST /documents/read`   | Carried document `id`                                            | `documentRead`   |
| `POST /documents/edit`   | `id`, current `expectedRef`, new `content`                       | `documentEdit`   |
| `POST /documents/copy`   | `id`, current `expectedRef`; creates a distinct document UUID    | `documentCopy`   |
| `POST /documents/delete` | Carried document `id`                                            | `documentDelete` |
| `POST /documents/drop`   | Carried document `id`                                            | `documentDrop`   |

Example CLI inputs (replace the move's source with the position from `me`):

```json
{"type":"move","from":{"x":12,"y":-3},"dx":1,"dy":0}
{"type":"eat","amount":10}
{"type":"dropFood","amount":3}
{"type":"documentCreate","content":"I will exchange food for guard duty."}
```

Create/read responses include document `id` and `contentRef`; use that reference for edit/copy conflict checks. The carrier may read/edit/copy/delete/drop any carried paper, regardless of who created it. Drop at the current tile, leave, and let another Player enter to exchange food or documents. Food and documents never collect while standing still. No chat, bank permissions, guaranteed payment, online state, or gameplay command queue is added.

Schema validation failures return HTTP 400 with `{error:"invalid_input"}`; submitted values and Zod issue details are omitted. Environment configuration is validated with Zod and reports only the invalid variable name. Invalid commands change nothing. HTTP 409 means the current action context cannot proceed; 401 means the token is stale/invalid. A 503 with `uncertain:true`, a timeout, or lost connection requires state inspection before retrying; the server never automatically replays moves, attacks or document publications.

## Durability, backup and restore

The initial contract is one standalone Valkey primary with noeviction, AOF appendfsync always, and a checked local `WAITAOF` before acknowledging mutations. PostgreSQL writes use synchronous_commit on. Actions plan their complete effects, validate state/types, then update only changed fields in one Lua execution. A failed command compensates fields already written; unsuccessful compensation quarantines the authority. Startup audits references, occupancy and conserved counters before serving actions. No automatic replica promotion/failover is configured.

The one-row SQL `world_storage` metadata and Valkey `meta.authorityId` bind the two stores. This is storage identity, not another gameplay entity or world prefix. Once initialized, an empty/mismatched Valkey target is refused instead of silently creating a replacement world against existing accounts; restore a matching pair.

Text/identity rows commit in PostgreSQL before a carrier/session-validated reference publication in Valkey. Edits compare the expected reference; copies share immutable text until edited. Deletion unlinks the Item. Unreachable SQL rows are deliberately retained, including failed publications and older edits; there is no unsafe automatic garbage collection or secure-erasure promise. Monitor storage growth when planning capacity.

```sh
npm run backup -- backups/first-snapshot
```

Backup briefly fences world mutations (503 maintenance; reads remain available), audits state, exports PostgreSQL and binary Valkey values, and records checksums plus a common summary. Snapshot directories/files are private. An incomplete snapshot without a valid manifest cannot restore. A crashed backup process may leave maintenance set; stop that worker and inspect it before clearing `meta.maintenance` through administrative tooling.

Restore to a **separately provisioned empty PostgreSQL database and empty Valkey target**, overriding DATABASE_URL and VALKEY_URL in the environment:

```sh
npm run restore -- backups/first-snapshot
```

The restore command disables automatic migrations so the target stays empty before import, and refuses any existing tables/Valkey data. It checks both files, restores SQL transactionally, imports Valkey behind a maintenance fence, verifies every physical/document reference and counter, waits for local fsync, then activates the target. Failure leaves the unfinished target fenced; use fresh empty targets for another attempt. Start the app against the restored targets to apply any pending migrations. Keep the source stopped when switching to the recovered world. Only restore your own trusted backups.

SIGKILL/AOF recovery and a complete PostgreSQL-plus-Valkey restore are tested. Disk-full/I/O fault injection, sustained load, very large death inventories, replicas and failover remain unverified. Large inventories and dense placement can block the single primary while an atomic action completes; no carrying quota is imposed to hide that limit.

## Structure and storage

- `src/validation.ts`: strict Zod schemas for canonical Player/Item state, gameplay inputs, credentials and authorization headers. `src/model.ts` infers the canonical types from those schemas.
- `src/world.ts`: named gameplay functions, document publication, supply and startup audit.
- `src/world.lua`, `src/valkey.ts`: atomic store updates, read-only queries, local fsync acknowledgements and error translation.
- `src/database.ts`: TypeORM EntitySchemas and PostgreSQL DataSource with migration discovery, `migrationsRun: true` and `synchronize: false`.
- `src/stores.ts`: plain connection and actor types passed to functions.
- `src/auth.ts`, `src/passwords.ts`: plain signup/login functions and salted bcrypt.
- `src/server.ts`, `src/main.ts`: Express routes, resource backpressure, readiness and lifecycle.
- `src/recovery.ts`, `scripts/recovery.ts`: coordinated backups and empty-target restore.
- `migrations/`: timestamped TypeORM migrations with `up`/`down` methods for the PostgreSQL account/document schema, applied automatically on database initialization. Immutable document text is currently an application contract, not a SQL update permission/trigger.
- `test/`: configuration/HTTP checks and separate real-store integration checks.
- [Specification](World_System_Specification.md), [schema and research](REDIS_DESIGN.md), [task tracker](TODO.md).

Valkey keys are `p:<player UUID>` hashes, `g:<x>,<y>` hashes, `pd:<player UUID>` inventory SETs, `docrefs`, and `meta`. UUIDs come from PostgreSQL. No `{world}` prefix or separate per-property keys are used. Health/food/coordinates use validated safe integers; metadata persists bounds, counters, seed/PRNG and supply timing. Initial balance remains 50 carried food, 100 per ground pile and one health per movement/attack.

The local Valkey container has a 512-MiB allocation limit. This is a development allocation, not an MMO capacity claim. No frontend or production deployment is included. See TODO.md for remaining verification, capacity, playtesting and tuning.

Node runs erasable TypeScript directly; `tsc --noEmit` checks types separately. TypeORM uses [EntitySchemas](https://typeorm.io/docs/entity/separating-entity-definition/) without decorators or custom entity classes. [Express 5](https://expressjs.com/en/api/) handles HTTP routing and JSON parsing; [Zod](https://zod.dev/api) validates the inputs. `npm run format` applies Prettier; `npm run check` checks formatting, types and unit tests. No frontend is included. See [Node TypeScript support](https://nodejs.org/docs/latest-v24.x/api/typescript.html).

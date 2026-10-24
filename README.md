# World

Persistent headless simulation using Node.js 24, TypeScript, Express 5, TypeORM, Zod, bcrypt, PostgreSQL 18 and Valkey 9.1.2. Accounts, documents, cardinal movement, food, combat, death, respawn, and replenishment are implemented. There is one world. PostgreSQL holds private accounts and immutable document identities/text; Valkey holds changing physical state and current text references.

## Local development

Install Node.js 24.14 or newer in the 24.x line and Docker Compose, then:

For a fresh checkout, create `.env` once; keep an existing `.env` so the running database credentials continue to match.

```sh
cp .env.example .env
chmod 600 .env
# Set unique S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY in .env first.
npm ci
npm run services:up
docker compose exec backend node scripts/setup-avatars.ts
```

Compose automatically includes `compose.override.yaml` for local commands, publishing the frontend at `http://127.0.0.1:5173` and the API at `http://127.0.0.1:3000`, waiting for storage and API readiness before starting dependent services. PostgreSQL uses loopback port 25432 and Valkey uses 26379 to avoid the usual local service ports. `.env` is ignored; its example credentials are for local development only. If changing the PostgreSQL password, use a URL-safe value and update both POSTGRES_PASSWORD and DATABASE_URL before first initialization. Existing database volumes retain their original credentials.

RustFS provides private S3 storage on loopback port 29000, with its console on 29001 and files in the `rustfs_data` Docker volume. Generate separate random S3 access/secret values (for example with `openssl rand -hex 32`) and put them in `.env`; Compose and the API use the same values. `npm run avatars:setup` creates the private bucket idempotently. The API reads `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY`; omitting the endpoint disables uploads for headless installations.

```sh
curl --fail http://127.0.0.1:3000/healthz
curl --fail http://127.0.0.1:3000/readyz
npm run check
npm run test:integration
```

`/healthz` checks the HTTP process; `/readyz` checks database connections, schema and maintenance/quarantine state. Startup audits saved world/index/SQL-reference invariants and requires AOF with appendfsync always and noeviction. Invalid saved state prevents startup. `npm start` runs without the development watcher. SIGINT/SIGTERM closes the HTTP listener and database clients.

`services:down` stops this project's containers while preserving volumes. `services:up` restores them. Use `docker compose up -d --build --wait` after changing application code, and `docker compose logs backend frontend` to inspect the app logs. Restart the app after a lost Valkey connection; writes are not buffered/replayed while disconnected.

If Docker's build network cannot reach npm while the host can, use `BUILD_NETWORK=host docker compose up -d --build --wait`. This only changes build networking.

TypeORM applies pending migrations automatically when the database initializes (`migrationsRun: true`). Schema synchronization stays disabled. Existing schemas must have matching TypeORM migration history.

Create a migration with `npx typeorm migration:create migrations/DescribeChange`, use `import type { MigrationInterface, QueryRunner } from 'typeorm'` for Node's native TypeScript support, and implement its `up` and `down` methods. Timestamped migration classes are discovered automatically. Run `npm run format`, review the SQL, then restart the app to apply it. Never edit an applied migration; TypeORM tracks names/timestamps rather than file checksums.

Integration tests require local `valkey-server` 9.1.2, `pg_dump`/`pg_restore` matching PostgreSQL 18, and development PostgreSQL credentials allowed to create temporary schemas/databases. Tests start a private Unix-socket Valkey, use generated SQL schemas/databases, and remove only their fixtures. Do not point tests at production. The suite covers independent-connection contention, exact food examples, session replacement, document conflicts, crowded placement, mutual death, OOM, compensation after injected write failure, SIGKILL/AOF recovery, and coordinated backup/restore. MMO load and a human playtest remain open.

## Dokploy deployment

Deploy only `compose.yaml` (equivalent to `docker compose -f compose.yaml up -d --build --wait`). The base file publishes no host ports; keep `compose.override.yaml` out of deployment commands. In Dokploy's Domains tab, route the frontend domain to service `frontend`, container port `5173`, and the API domain to service `backend`, container port `3000`. Host port `3000` can remain in use by Dokploy or another application. Remove any manually configured host-port publications for these services.

Set `FRONTEND_ORIGIN=https://play.example.com` and `VITE_WORLD_SERVER_URL=https://world.example.com` to your actual frontend and API origins before building, and configure unique PostgreSQL/S3 credentials. Keep both HTTPS domains on the same site for the session cookie. Rebuild the frontend after changing its public API URL. After the first deployment, initialize avatar storage with `docker compose -f compose.yaml exec backend node scripts/setup-avatars.ts`. Application health checks and storage connections stay inside the Compose network.

## Place food farms

Set `CRON_SECRET` to a secret generated with `openssl rand -hex 32`, then restart the API (rebuild/recreate the backend when using Compose). This is the shared secret for cron jobs; an empty or unset secret disables the route. Keep it on the server, separate from player tokens.

```sh
curl --fail-with-body -X POST https://world.example.com/crons/seed-food \
  -H "Authorization: Bearer $CRON_SECRET" \
  -H 'Content-Type: application/json' \
  -d '{}'
```

Each call adds rectangular patches, usually 3–8 tiles per side, until at least 20% of all tiles inside the current saved bounds contain ground food. Every new tile has 20–40 food, within pile capacity. Entire patches must be empty: no players, ground documents, or existing food inside them. Existing food counts toward coverage and is preserved, as are player inventories and documents. Crowded areas fall back to narrow rectangles. Bounds do not expand, and a world with too many occupied tiles returns `409 insufficient_farm_space` without changes.

The response includes `generated` food quantity, `addedTiles`, `foodTiles`, `totalTiles`, fractional `coverage`, and `farms` rectangles (`minX`, `minY`, `maxX`, `maxY`). Calls at or above 20% add nothing. This guarantees coverage when the call completes; harvesting and later world expansion can lower it, so call again when needed. Admin generation counts toward total food and can exceed the ordinary supply budget, pausing automatic replenishment until consumption brings it below that target.

Placement is atomic and durable through the existing world mutation path. Whole-world planning blocks the Valkey primary while running; very large worlds need batched generation before using this route at scale. Use HTTPS for remote requests, or loopback HTTP when calling directly on the server. Supply the token in the authorization header, never in the URL.

## SvelteKit frontend

The client lives in `frontend/` and uses Svelte 5, SvelteKit 3 with the Node adapter, Lucide icons, and native browser WebSockets. `npm run services:up` starts both application containers alongside the storage services.

For development with hot reload, stop the application containers and start the API and Vite on the host in separate terminals:

```sh
docker compose stop frontend backend
npm run dev
# In another terminal:
npm run dev:web
```

Open [the entry page](http://127.0.0.1:5173). The `/signup` and `/login` pages open `/world` after authentication. Create an account or sign in, then click an empty adjacent map tile to move. Arrow keys and WASD are also available. Food, combat, documents and renaming use the existing authoritative world functions. Death drops carried food and documents, then automatically respawns the same Player at 100 health with empty inventory, even with the client closed. No respawn button or command is needed.

Use **Tile color** below the map to paint the tile you are standing on. Colors remain on the ground after you leave and update live for nearby players. Any player standing on a painted tile can recolor it. Painting costs no health or food and does not affect items, movement, spawning or food generation.

The browser connects directly to the world server for authentication, WebSockets and avatar media. SvelteKit serves the interface and has no API routes or WebSocket proxy. `VITE_WORLD_SERVER_URL` defaults to `http://127.0.0.1:3000`; set it in `frontend/.env` before building to change the public server address. Set `FRONTEND_ORIGIN` on the world server to the frontend's exact origin (default `http://127.0.0.1:5173`); the server allows credentialed CORS and WebSocket upgrades only from that browser origin. Headless clients continue to use their existing authorization headers.

For Compose, set `VITE_WORLD_SERVER_URL` in the root `.env` to the API address reachable by the browser, then run `docker compose up -d --build --wait`. This build argument is public and must contain no secrets. Both images exclude local environment files and run as the non-root `node` user. The backend connects to PostgreSQL, Valkey and RustFS by their Compose service names; browser requests use the published API address.

The Avatar button uploads JPEG, PNG or WebP images up to 2 MiB. The API validates and re-encodes them as 256×256 WebP, strips metadata, and overwrites the private RustFS object whose key is the player's UUID. Public images are served directly at `/avatars/<player UUID>` with caching disabled; WebSocket notifications refresh connected clients after uploads. Player responses derive this URL from the UUID without querying PostgreSQL. Players without an image show the default icon. Startup migration copies existing avatars to their UUID keys before removing the SQL references; old versioned objects are retained. S3 credentials stay on the world server.

All gameplay commands and document reads travel over the socket. The server pushes the player's state and 8-tile local view after world mutations, only sending a subscription when its snapshot changes. There is no browser polling or manual refresh. The current single-process API publishes changes from its HTTP/WS actions and food supply; external direct store writes and mutations in other API processes are not subscription sources. Every change currently rechecks active views; spatial fanout and cross-process pub/sub are deferred until needed for measured load.

The client reconnects and receives a fresh snapshot after a lost connection; it never replays pending commands. Lost mutation responses are reported as uncertain, so inspect position/inventory before repeating an action. Unsaved document text survives pushed state updates while alive. Automatic respawn clears the draft and closes the editor and its confirmation. Closing/reloading the page prompts before discarding unsaved text; drafts are not persisted after closing it.

```sh
npm run check:web
npm run build:web
# With the API running:
HOST=127.0.0.1 PORT=5173 npm start --workspace frontend
```

Production runs the standard Node adapter's `frontend/build/index.js`. Serve both frontend and world server over HTTPS, forward WebSocket upgrades to the world server, and keep both on the same site (for example `play.example.com` and `world.example.com`) for the server's HTTP-only, SameSite=Strict session cookie. HTTPS frontend origins make that cookie Secure. Browser auth responses omit the token; no token is stored in JavaScript or localStorage. Use the same hostname in local development too (`127.0.0.1` on both ports). No deployment is performed by these commands.

The frontend shares the root npm lockfile. `npm run check` includes frontend checks; builds are separate.

The Rule book and Role book are available on the entry/authentication pages and in the world.
They open in place without leaving the game or discarding document drafts. The rule book
explains movement, food, documents, trade, combat, death, and absence; the role book suggests
player-created professions and institutions that use those same mechanics.

### WebSocket protocol

Browsers connect directly to the world server's `/socket` with its HTTP-only session cookie and an allowed Origin. A missing or expired cookie closes with code 4001 so the interface shows sign-in. Headless clients connect with `X-Player-Id` and `Authorization: Bearer ...` headers. The server authenticates before sending `{type:"state",current:{player,documents,foodCapacity},view:{tiles,bounds}}` and pushes further changed snapshots. Only public Player fields and local ground metadata are included.

Send `{id:"<request UUID>",command:"move",body:{from:{x,y},dx:1,dy:0}}`. Command names match the HTTP paths below without their leading slash. Only gameplay/document commands and `auth/logout` are accepted; signup/login remain HTTP. Each reply is `{type:"result",id,result}` or `{type:"result",id,status,error,uncertain}`. Invalid envelopes close the connection; command validation failures retain the request ID. Incoming command messages are limited to 1 MiB, one command runs per connection at a time, and slow consumers disconnect rather than accumulating an unbounded queue. Request IDs correlate replies; they are not durable command receipts. Heartbeat pings detect broken links; session replacement/logout closes the connection with code 4001.

## Headless client and API

Add your `WORLD_EMAIL`, `WORLD_PASSWORD`, and optionally `WORLD_NAME` to the ignored `.env`, then:

```sh
npm run client -- signup
# Later sessions:
npm run client
```

Email is trimmed/lowercased and unique ignoring case. Passwords can be any nonempty value up to 72 UTF-8 bytes, with no strength requirements. bcrypt uses cost 12 and library-generated salts; oversized passwords are rejected rather than silently truncated. See the [bcrypt byte-limit documentation](https://github.com/kelektiv/node.bcrypt.js#security-issues-and-concerns). At most two password operations run concurrently; excess requests receive 503 rather than queueing. See [password-storage guidance](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html). Signup that loses its response or fails after SQL commit can be recovered through login with the same email/password; login reuses the same Player UUID and body.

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
| `POST /tile-color`       | Expected current `from:{x,y}`, `color` as `#RRGGBB`              | `tileColor`      |
| `POST /auth/logout`      | `{}`                                                             | `logout`         |
| `POST /documents/create` | `content`: empty text through 4 MiB of UTF-8                     | `documentCreate` |
| `POST /documents/read`   | Carried document `id`                                            | `documentRead`   |
| `POST /documents/edit`   | `id`, new `content` (at most 4 MiB of UTF-8)                     | `documentEdit`   |
| `POST /documents/delete` | Carried document `id`                                            | `documentDelete` |
| `POST /documents/drop`   | Carried document `id`                                            | `documentDrop`   |

Example CLI inputs (replace the move's source with the position from `me`):

```json
{"type":"move","from":{"x":12,"y":-3},"dx":1,"dy":0}
{"type":"eat","amount":10}
{"type":"dropFood","amount":3}
{"type":"documentCreate","content":"I will exchange food for guard duty."}
```

Create responses include document `id`; reads return `id` and `content`. Edits update that document's single SQL row, with no version field or expected reference. Concurrent edits serialize and the last committed edit wins. The carrier may read/edit/delete/drop any carried paper, regardless of who created it. There is no duplicate/copy action. Content is limited to 4 MiB (4,194,304 UTF-8 bytes), including empty text. Drop at the current tile, leave, and let another Player enter to exchange food or documents. Food and documents never collect while standing still. No chat, bank permissions, guaranteed payment, online state, or gameplay command queue is added.

Schema validation failures return HTTP 400 with `{error:"invalid_input"}`; submitted values and Zod issue details are omitted. Environment configuration is validated with Zod and reports only the invalid variable name. Invalid commands change nothing. HTTP 409 means the current action context cannot proceed; 401 means the token is stale/invalid. A 503 with `uncertain:true`, a timeout, or lost connection requires state inspection before retrying; the server never automatically replays moves, attacks or document publications.

## Durability, backup and restore

Avatar image bytes live in RustFS and are **not included** in the SQL/Valkey backup below. Back up and restore the RustFS volume separately; avatar object keys are player UUIDs.

The initial contract is one standalone Valkey primary with noeviction, AOF appendfsync always, and a checked local `WAITAOF` before acknowledging mutations. PostgreSQL writes use synchronous_commit on. Actions plan their complete effects, validate state/types, then update only changed fields in one Lua execution. A failed command compensates fields already written; unsuccessful compensation quarantines the authority. Startup audits references, occupancy and conserved counters before serving actions. No automatic replica promotion/failover is configured.

The one-row SQL `world_storage` metadata and Valkey `meta.authorityId` bind the two stores. This is storage identity, not another gameplay entity or world prefix. Once initialized, an empty/mismatched Valkey target is refused instead of silently creating a replacement world against existing accounts; restore a matching pair.

Each document stores `id` and mutable `content` in PostgreSQL's `documents` table. Creation commits that row before carrier/session-validated inventory publication in Valkey. Edits use a SQL row lock and revalidate session/custody/maintenance before committing; a rejected action rolls back the text update. Backups fence world writes and lock the document table to drain pending edits. Deletion unlinks the Item; failed creations and deleted SQL rows remain retained, with no automatic garbage collection or secure-erasure promise.

The automatic TypeORM storage migration uses the connected paired Valkey store to merge each document's current text into its identity row. It preserves IDs and existing copied documents, audits custody, and removes the old `document_content` table, text history and `docrefs` index. Missing text or existing content above 4 MiB fails the migration without truncation and leaves the world fenced for inspection/retry. Stop the previous server before upgrading, and take a paired backup with the previous release first. Earlier backups require the matching previous release to restore before upgrading; the migration cannot reconstruct removed history.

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
- `migrations/`: individually imported TypeORM migrations applied automatically on database initialization. The document merge receives the paired Valkey connection because the legacy text mapping lives there.
- `test/`: configuration/HTTP checks and separate real-store integration checks.
- [Specification](World_System_Specification.md), [schema and research](REDIS_DESIGN.md), [task tracker](TODO.md).

Valkey keys are `p:<player UUID>` hashes, `g:<x>,<y>` hashes, `pd:<player UUID>` inventory SETs, and `meta`. UUIDs come from PostgreSQL. No `{world}` prefix or separate per-property keys are used. Health/food/coordinates use validated safe integers; metadata persists bounds, counters, seed/PRNG and supply timing. Initial balance remains 50 carried food, 100 per ground pile and one health per movement/attack.

The local Valkey container has a 512-MiB allocation limit. This is a development allocation, not an MMO capacity claim. A SvelteKit browser client is included; production deployment is not. See TODO.md for remaining verification, capacity, playtesting and tuning.

Node runs erasable TypeScript directly; `tsc --noEmit` checks types separately. TypeORM uses [EntitySchemas](https://typeorm.io/docs/entity/separating-entity-definition/) without decorators or custom entity classes. [Express 5](https://expressjs.com/en/api/) handles HTTP routing and JSON parsing; [Zod](https://zod.dev/api) validates the inputs. `npm run format` applies Prettier; `npm run check` checks formatting, types and unit tests. See [Node TypeScript support](https://nodejs.org/docs/latest-v24.x/api/typescript.html).

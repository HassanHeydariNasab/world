# Redis/Valkey world-state feasibility and measured memory

19 October 2026. This file preserves the architecture decisions and historical memory experiments. The subsequent headless implementation now provides authentication, gameplay and coordinated recovery; see README.md. No production deployment or MMO-scale validation is claimed.

## Immediate commands and competing moves

Execute each request when received. There is no application command queue, scheduler round, or attack-priority pass. Requests on different connections have no universal client-send order: the authoritative store's atomic execution order determines the winner.

Keep Player.position as canonical state and maintain an additional sparse coordinate-to-Player index. This index is implementation data, not a tile entity. A Redis Function or Lua script performs one complete movement operation:

1. Validate the current token, live Player, integer cardinal step, current position/index agreement, and action context.
2. Check the destination Player index. If occupied, reject before changing health, food, Items, or either index entry.
3. Validate destination Item handling, capacity, movement health cost, and any death consequences before writes.
4. Atomically update the position/index, food transfer, health, and required Item changes.

If A and B target the same empty tile, the first successful atomic operation claims it. The next operation sees it occupied and fails without collecting food or paying movement cost. Every writer, including spawn/respawn, must use the same mutation boundary. A client-side check followed by separate writes, or SETNX followed by unrelated updates, is insufficient.

[Redis Functions](https://redis.io/docs/latest/develop/programmability/functions-intro/) prevent other clients from interleaving execution, but Redis does not provide SQL-style rollback after a runtime error. Validate before writes, prevent type/numeric errors, and test memory-limit and persistence failures explicitly; the implementation stages/validates changes and explicitly compensates already-written fields, with quarantine on failed compensation. Broader storage/network faults remain V.08. [Redis transaction limitations](https://redis.io/docs/latest/interact/transactions/).

## Selected storage split

There is one world. PostgreSQL stores Player/account UUIDs, private email and password hashes, document UUIDs, and document text. Valkey stores the frequently changing Player body/session state, ground food, document custody, current text references, and ordinary world settings. Email/password hashes and document text are not cached in Valkey. These are physical storage choices for Player and Item, not additional gameplay entities.

The implemented initial layout below supersedes the earlier `{world}`-tagged layout. Historical scripts/results retain their original keys so their measurements remain reproducible; their memory totals do not measure the new per-coordinate hash layout.

### Proposed Valkey schema

Implemented in src/world.lua and src/world.ts. This heading retains its original anchor for existing links. Use plain keys `p:<player-id>` and `g:<x>,<y>` without literal braces or a world prefix. Player/document IDs come from PostgreSQL. Coordinates are normalized decimal integers with no whitespace or alternate encodings, for example `g:12,-3`. Hash values are strings; integer parsing/range checks happen at the authoritative action boundary.

| Key              | Valkey type | Fields / members                                                    | Purpose                                                                                                                                                                                    |
| ---------------- | ----------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `p:<player-id>`  | HASH        | `name`, `token`, `x`, `y`, `health`, `food`                         | Live Player state; UUID is already in the key and PostgreSQL, so do not duplicate it as a hash field.                                                                                      |
| `g:<x>,<y>`      | HASH        | Optional `playerId`, optional positive `food`, optional `contentId` | Sparse coordinate lookup for Player occupancy and one ground Item. `playerId` is the Player standing there, not the Item's owner. `contentId` is the stable document UUID from PostgreSQL. |
| `pd:<player-id>` | SET         | Carried PostgreSQL document UUIDs                                   | Selected physical encoding of the conceptual Player documents array: membership/add/remove without rewriting the full array.                                                               |
| `docrefs`        | HASH        | Document UUID → immutable SQL text reference                        | Current content pointer, distinct from the stable document UUID; used by the implemented SQL-first publication contract.                                                                   |
| `meta`           | HASH        | Seed, current bounds, settings, retained Player count, total food   | Ordinary persisted configuration/counters for §10; update affected counters with their action.                                                                                             |

Hash fields cannot contain a native nested array or SET. A `documents` hash field would have to be an encoded string such as JSON; that is possible, but not recommended for unlimited inventories. Keep `pd:<player-id>` as the one authoritative carried-document membership representation, rather than storing both a SET and a duplicate array. Inventory responses may still expose an array. This is an internal index of Item.playerId, not an added canonical Player field or a carrying limit.

For `g:<x>,<y>`, absent fields mean absent occupants/Items; never store literal NULL strings. Food and contentId are mutually exclusive; either may coexist with playerId. A record with playerId alone is valid, as is a food/document record with no Player. Remove fields individually when an occupant leaves or an Item is removed, and delete the key only when no fields remain. Clearing playerId must preserve food/contentId, and collecting an Item must preserve playerId. Death releases inventory and automatically respawns the Player in the same atomic operation, clearing the old playerId while preserving any ground Item. Ground food respects the configured capacity (initially 100); a value of 123 would exceed that initial setting.

Example logical snapshot with short aliases instead of full UUIDs and a dummy token:

```text
p:alice   HASH  name="Alice" token=example-token x=12 y=-3 health=95 food=8
pd:alice  SET   paper-1
g:12,-3   HASH  playerId=alice food=30
g:13,-3   HASH  contentId=paper-2
docrefs   HASH  paper-1 -> text-v1
               paper-2 -> text-v2
```

Alice stands over 30 food without collecting while stationary. Paper 1 is carried; paper 2 is on the adjacent tile. Each document ID has exactly one physical location: one pd SET or one ground contentId. Only trusted, validated actions mutate these representations. Item.playerId is derived from membership in pd, whereas g.playerId indexes Player.position; those meanings must not be confused. No separate global occupancy/custody hash is required for these action lookups.

Commands submit Player UUID plus token; the function reads `p:<player-id>` and checks its current token. No reverse token lookup is used. Login verifies PostgreSQL credentials before issuing/replacing the Valkey token. Email/password hashes are private authentication storage, not public Player fields. No authoritative world/index key expires or evicts. There are no online flags, command queues, or document-count ceilings.

### Frequent Player updates: use a hash and write changed fields

Recommended inner write for a move (not a complete safe movement operation on its own):

```text
HSET p:<player-id> x 13 y -3 health 94
```

A single [HSET](https://valkey.io/commands/hset/) changes the supplied fields together without resending name, token, food, or document inventory. Use HMGET for selected reads. Hashes are a good fit for small related fields; Valkey's [memory guidance](https://valkey.io/topics/memory-optimization/) specifically recommends small hashes over individual property keys. Exact encoding and memory depend on actual field lengths; arbitrary long names may change the compact encoding.

| Representation / write                | Changed data sent                                   | Concurrency and cost                                                                                                                                                                                                                        |
| ------------------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| One hash, HSET x/y/health             | Only the three fields                               | Recommended: one command/round trip; preserves other fields. Still validate and calculate against current state inside the authoritative function.                                                                                          |
| One hash, HSET every field            | Entire scalar Player snapshot                       | One command, but resends unchanged data and can overwrite a concurrently replaced token/name/food with stale values. No benefit for an ordinary move.                                                                                       |
| One serialized JSON/string value, SET | Entire serialized Player, possibly all document IDs | Requires full serialization/replacement and a guarded read-modify-write. A stale snapshot can erase concurrent changes. Reasonable for whole-value replacement workloads, not this frequent partial-update pattern.                         |
| Separate keys per property, MSET      | x/y/health key names plus values                    | MSET updates them atomically in one command too; it does not require three round trips. Repeats the Player UUID in every key, adds top-level key overhead, and complicates grouped reads/lifecycle. No separate expiry/lifecycle need here. |
| Separate SET commands                 | Each property separately                            | Not atomic as a group; pipelining reduces round trips but does not make the commands indivisible. Use a function/transaction if this encoding is chosen.                                                                                    |

[MSET](https://valkey.io/commands/mset/) is a valid atomic multi-key write, but neither MSET nor HSET alone validates movement or prevents stale client calculations. The recommendation is based on this access pattern, not an unmeasured claim that HSET always has lower CPU latency than SET/MSET. No throughput or new-schema allocation benchmark has run.

### PostgreSQL identity, text, and publication

Physical tables from migrations/1792368000000-Initial.ts, now applied. The EmailIdentity migration adds a case-insensitive email uniqueness index:

```sql
CREATE TABLE players (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    email text NOT NULL UNIQUE,
    password_hash text NOT NULL
);

CREATE TABLE documents (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid()
);

CREATE TABLE document_content (
    content_ref uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    content text NOT NULL
);
```

Use committed INSERT ... RETURNING id results as the Player/document IDs in Valkey. PostgreSQL's [gen_random_uuid](https://www.postgresql.org/docs/current/functions-uuid.html) generates UUIDs. Password_hash holds the password library's salted, encoded password-hash output, never the password itself; email normalization/uniqueness and account validation must use one defined application policy. src/auth.ts implements trimmed/lowercase email, salted bcrypt cost 12 and current-session replacement through plain signup/login functions and TypeORM EntitySchemas; real HTTP integration verifies them. Signup/login and spawn are not a distributed atomic transaction; reuse the committed Player ID after interrupted provisioning rather than creating another account.

The documents table reserves stable Item identifiers allocated in PostgreSQL; it does not store carrier/location. document_content holds immutable text snapshots, and docrefs selects the current snapshot in Valkey. Independent copies have distinct document rows/IDs and may share immutable text until edited. This separates identity from content version, not gameplay entities. Empty text is valid; SQL NULL is not document text. Do not infer custody from the mere existence of a PostgreSQL row.

- **Create:** commit a fresh SQL document ID and text row first. A Valkey function revalidates the living actor/current token and atomically inserts docrefs plus pd membership only if that document ID is not already published. Failed publication leaves unreachable SQL rows, not a visible incomplete Item.
- **Edit:** commit a fresh text row, then compare-and-swap docrefs only if the actor is alive/currently authenticated, SISMEMBER confirms they still carry the document, and the expected old reference matches. Reject concurrent/stale edits; never update a text row in place.
- **Copy:** allocate/commit a distinct PostgreSQL document ID first. Revalidate source custody and expected content reference, then atomically publish the fresh document's pd membership and docrefs entry. Later edits affect only that document's pointer.
- **Read:** authorize current pd membership/session, fetch the SQL text selected by docrefs, and recheck state before returning if it could have changed during the fetch. SQL failure returns an error, never substituted empty content. Ground placement grants no separate read permission.
- **Move/pickup/drop/death:** mutate only Valkey Player, g fields, and pd membership atomically; no SQL write is needed. A move clears the source g.playerId while retaining ground food/documents, claims the destination g.playerId, handles any destination Item, and updates p.x/y/health/food. Picking up a document removes contentId and adds pd membership; docrefs is unchanged.
- **Delete:** validate the carrier, then atomically remove pd membership and docrefs. Do not immediately delete SQL identity/content rows: copies, in-flight publications/reads, and recoverable backups may still require them.

Only the trusted application may publish content references, after SQL commit; clients cannot supply arbitrary references. The selected implementation checks local WAITAOF with AOF always, uses synchronous SQL commits, returns uncertain outcomes without replay, and provides fenced paired backup/empty-target restore. It deliberately retains unreachable SQL rows; no garbage collector is implemented, and storage growth still needs measurement. Restore both stores with all SQL identities/text required by the restored Valkey references before serving actions. A Valkey script is not a distributed transaction or rollback of SQL work.

### Conflicting moves and deployment boundary

One complete action is one Valkey Function/Lua call: validate token, expected source, current Player/g agreement, destination g.playerId, Item handling, and death consequences; then write all affected records. The first valid contender claims the destination playerId; the next rejects without health/food cost. Test wrong types, numeric errors, OOM, persistence failures, and full death handling; runtime errors do not provide SQL-style rollback.

Plain keys run on one standalone primary; automatic failover/replicas are not configured in this initial contract. One world does not itself waive Valkey Cluster's [same-slot requirement](https://valkey.io/topics/cluster-spec/) for multi-key actions. The removed {world} tag was a Cluster co-location mechanism, not a gameplay world entity; this untagged design does not claim compatibility with arbitrary Cluster sharding. [Functions/scripts](https://valkey.io/topics/programmability/) provide the noninterleaving boundary on the authoritative primary. Spatial queries, large inventories/deaths, and throughput still need measurement.

## Layout measured locally

| Data             | Representation                                                                                              |
| ---------------- | ----------------------------------------------------------------------------------------------------------- |
| Player           | One hash per UUID: id, 16-byte name, integer x/y/health/food, 64-byte token                                 |
| Player occupancy | One sparse hash: coordinate → Player UUID                                                                   |
| Token lookup     | One hash: token → Player UUID                                                                               |
| Ground Items     | One sparse hash: coordinate → food amount or document reference; food does not require another per-pile key |
| Document custody | One hash: document UUID → carrier or ground position; ground documents also occupy the ground index         |
| Carried papers   | One set per carrier, containing document UUIDs, for inventory lookup and death release                      |

These are storage encodings and indexes of Player/Item, not additional canonical entity types. There are no empty-tile records. The probe loads carried document metadata only; ground documents have an additional coordinate-index cost.

The world keys share `{world}` for same-slot atomic access. This deliberately keeps one interacting world on one Redis primary. Redis Cluster requires atomic multi-key operations to use the [same hash slot](https://redis.io/docs/latest/operate/oss_and_stack/reference/cluster-spec/); tagging every key with the world does not spread that world across cores/nodes. Regional partitioning needs a separate cross-region interaction design. Large global hashes also need locality/index work before claiming an MMO spatial-query solution.

## Original Redis measurements

The saved Redis 7.2.5 baseline below remains in [redis_probe_results.json](research/redis_probe_results.json). Run the same [redis_probe.py](research/redis_probe.py) workload against installed Valkey using the existing redis-py client:

```sh
python3 research/redis_probe.py --server-binary valkey-server --output research/valkey_probe_results.json
```

The script starts its own temporary Unix-socket process with TCP and persistence disabled, then terminates it. It does not connect to existing services. The current `/usr/bin/redis-server` is a symlink to Valkey, so its command name does not establish engine identity. The probe now records `server_name`, actual `server_version`, and the separately labeled Redis compatibility version. Reproducing the historical Redis baseline requires an actual Redis 7.2.5 binary and a different output filename; this trial did not reinstall Redis.

Measured Redis 7.2.5, 64-bit, jemalloc 5.3.0. Values below are Redis `used_memory`, in decimal MB; these are not host RSS or provisioned RAM. State includes all retained Players, whether or not their clients are connected. Food supply is 200 per Player, mostly in piles of 30, with zero food initially carried.

| Retained Players             | Ground-food piles | Carried document metadata | Redis memory |
| ---------------------------- | ----------------- | ------------------------- | ------------ |
| 10,000                       | 66,667            | 0                         | 12.5 MB      |
| 100,000                      | 666,667           | 0                         | 111.0 MB     |
| 100,000                      | 666,667           | 100,000                   | 142.5 MB     |
| 100,000                      | 666,667           | 1,000,000                 | 304.5 MB     |
| 100,000, with 128-byte names | 666,667           | 1,000,000                 | 358.1 MB     |

The empty baseline was 1.28 MB. At 100,000 Players with one million document references, RSS was about 370 MB. The 128-byte-name case changes the Player hashes from listpack to hashtable; arbitrary long/multibyte names can therefore cost more than the added text alone. See [Redis compact encodings](https://redis.io/docs/latest/operate/oss_and_stack/management/optimization/memory-optimization/) and [MEMORY USAGE](https://redis.io/docs/latest/commands/memory-usage/).

At these samples, each additional carried document costs approximately 180–315 bytes including custody and carrier indexes, depending on distribution and compact encodings. Unlimited documents mean no fixed RAM upper bound, even when their text is outside Redis. Stockpiles split into many tiny piles cost more than the same food in fewer large piles.

## Valkey 9.1.2 trial and comparison

Raw results: [valkey_probe_results.json](research/valkey_probe_results.json). Tested installed Valkey 9.1.2, 64-bit, jemalloc 5.3.1; INFO reports Redis compatibility version 7.2.4, which is not the engine version. No global services or system configuration were changed.

The exact movement Lua body used with Redis worked unchanged through EVAL/EVALSHA and through a loaded server function invoked with FCALL. Each mode passed 100 two-client races, or 200 races and 400 racing move requests total. Every race had exactly one entrant, an unchanged losing Player, matching position/occupancy, three food collected with five remaining, conserved total food, and invalid token/vector rejection. No application command queue was used.

The same five dataset stages produced these `used_memory` results in decimal MB:

| Dataset                                                 | Saved Redis 7.2.5 | Valkey 9.1.2 | Lower memory in this sample |
| ------------------------------------------------------- | ----------------- | ------------ | --------------------------- |
| 10,000 Players + 66,667 food piles                      | 12.5 MB           | 9.1 MB       | 27.1%                       |
| 100,000 Players + 666,667 food piles                    | 111.0 MB          | 80.4 MB      | 27.6%                       |
| Same world + 100,000 document references                | 142.5 MB          | 105.5 MB     | 26.0%                       |
| Same world + 1,000,000 document references              | 304.5 MB          | 257.5 MB     | 15.5%                       |
| Same million-reference world with 128-byte Player names | 358.1 MB          | 297.5 MB     | 16.9%                       |

The Valkey empty baseline was 1.33 MB. At the million-reference stage, sampled RSS was about 329 MB. Document custody adds about 169–251 bytes per document across these stages; the average at ten documents per Player was about 177 bytes per document. Player hashes remained listpacks for the 16-byte names and became hashtables for 128-byte names.

This compares saved Redis results with a new Valkey run, not simultaneous builds on controlled identical runtimes. Allocator versions, defaults, and measurement timing differ. The dataset shape and counts match, but these percentages are not universal product claims and do not measure speed, real concurrent-player capacity, or persistence overhead.

The subsequent [headless implementation](README.md) selects PostgreSQL identity/text plus one Valkey primary, with authentication, complete physical actions, explicit compensation, startup audits, local fsync acknowledgements and coordinated recovery. D.10 records that initial decision as DONE. V.08 and B.* retain broad fault, scale and playtest work; the historical small probe below is not evidence for those later capabilities.

### Valkey planning estimates

Using the measured layout, the approximate dataset budgets are:

| Retained Players | World without document metadata | With ten carried documents per Player | Initial RAM budget per Valkey node |
| ---------------- | ------------------------------- | ------------------------------------- | ---------------------------------- |
| 10,000           | measured 9.1 MB                 | estimated 27 MB                       | 1 GB                               |
| 100,000          | measured 80.4 MB                | measured 257.5 MB                     | 1–2 GB                             |
| 1,000,000        | estimated 0.8 GB                | estimated 2.6 GB                      | 8–12 GB                            |

The million-Player row is an extrapolation, not a run of a million Players. The same exclusions, unlimited-document growth, tiny-pile overhead, separate replica RAM, and persistence headroom below still apply.

## Document text in Valkey: size and count recommendation

Raw allocation samples: [valkey_document_text_results.json](research/valkey_document_text_results.json). A separate temporary Valkey 9.1.2 instance held 10,000 distinct valid UTF-8 bodies in one `content:{world}` hash, using UUID fields. Persistence and TCP were disabled. The bodies contained ASCII identity prefixes plus Persian text, and assertions checked exact UTF-8 byte lengths and round-trip reads. There was no compression, deduplication, history, Player data, custody metadata, or live document-action implementation in this test.

| Text per document   | Measured text/hash allocation per document in 10k samples | Complete documents at 1 million count           |
| ------------------- | --------------------------------------------------------- | ----------------------------------------------- |
| 256 bytes           | about 395 bytes                                           | about 0.57 GB                                   |
| 1 KiB (1,024 bytes) | about 1,358 bytes                                         | about 1.54 GB                                   |
| 4 KiB (4,096 bytes) | about 5,198 bytes                                         | **measured 5.37 GB**, including custody indexes |
| 8 KiB (8,192 bytes) | about 10,322 bytes                                        | about 10.50 GB                                  |

The 256-byte, 1-KiB, and 8-KiB million-document values are extrapolations from 10,000 text samples plus the earlier measured average of about 177 bytes/document for custody and carrier indexes. The 4-KiB value is now measured at one million documents; details follow. None is an upper bound or provisioned RAM. Ground documents require an additional occupancy entry. Add the world, allocator/RSS overhead, connection buffers, persistence peaks, replicas, and application separately. A mixed size distribution should be budgeted by summing its allocation buckets, not just multiplying average text length.

**Recommended first planning targets, not adopted rules:**

- Budget around 1 KiB of average UTF-8 text per document. Short notes, receipts, and currency papers can be substantially smaller.
- Propose an 8 KiB maximum UTF-8 text length per document. This is an application size ceiling recommendation, not a Valkey limitation and not yet enforced or added to the agreed gameplay rules. Count encoded bytes, not characters; Persian and emoji can use multiple bytes per character.
- Initially capacity-test one million documents per world. For 100,000 retained Players this models ten documents per Player on average; it is not a per-Player or world creation/carrying quota. Test skewed inventories separately because death work depends on the largest carried inventory.
- For that 100,000-Player/one-million-document scenario with about 1 KiB text, expect roughly 1.6 GB of dataset allocation including the previously measured world. Start budgeting 8 GB per dedicated Valkey node for operational headroom, then validate actual RSS, write rates, backups, and persistence peaks. A replica needs its own allocation; application/WebSocket memory is separate.
- If the same million documents are all near the proposed 8 KiB ceiling, the document data alone is about 10.5 GB; an 8 GB node would not fit it. Provision based on measured size distribution and growth. Unlimited document count never implies unlimited physical RAM, and this study introduces no automatic deletion, expiry, or Item eviction.

This historical study showed that complete documents could fit in Valkey at these targets. The user subsequently selected PostgreSQL for content; the selected split above supersedes that alternative. Neither option has completed durable acknowledgements, restore/failover verification, or full document-action tests.

### Actual one-million-document 4-KiB measurement

Run [valkey_million_documents.py](research/valkey_million_documents.py):

```sh
python3 research/valkey_million_documents.py
```

Raw results: [valkey_million_documents_results.json](research/valkey_million_documents_results.json). This was an actual load of **1,000,000 distinct documents, each exactly 4,096 UTF-8 bytes**, on Valkey 9.1.2, 64-bit, jemalloc 5.3.1. No compression or deduplication was used. Each text value contained its own identity prefix and valid Persian text. The experiment used an isolated temporary Unix socket, no TCP listener, no persistence/replicas, an 8-GiB noeviction allocation limit, and available-memory guards. The temporary server was stopped and its data removed after measurement.

| Measurement                                       | Decimal GB   | GiB           |
| ------------------------------------------------- | ------------ | ------------- |
| Raw document text                                 | 4.096 GB     | 3.815 GiB     |
| Valkey allocation: text hash only                 | 5.196 GB     | 4.839 GiB     |
| Valkey allocation: text + custody/carrier indexes | **5.373 GB** | **5.004 GiB** |
| Settled process resident RAM (Linux VmRSS)        | **5.469 GB** | **5.093 GiB** |
| Peak resident RAM during this run (Linux VmHWM)   | 5.486 GB     | 5.109 GiB     |
| Process swap                                      | 0 bytes      | 0 bytes       |

Custody modeled 100,000 carriers with ten documents each, using one UUID-to-carrier hash plus a document UUID set per carrier. Player records, food Items, live clients, history, persistence/replication buffers, and application memory were excluded. Text-only and full-document stages were measured in the same process; the settled sample was taken after a two-second pause. These are dataset/load measurements, not steady gameplay throughput or persistence peak measurements.

Checks passed: all one million text insertions were distinct, both document hashes contained one million entries, all 100,000 carrier counts were ten, and 102 deterministic samples matched exact content, UTF-8 round-trip, carrier, and inventory membership. The previous 4-KiB estimate of about 5.38 GB closely matched the measured allocation; production provisioning must still include the excluded state and durability overhead.

### Compression options (not benchmarked)

To reduce document RAM, compress `Item.content` in the application before `HSET` and decompress after `HGET`. Keep numeric world state and custody indexes uncompressed. A candidate is Zstd level 3, retaining the original bytes when compression is not beneficial; validate decoded length before accepting decompressed text. This is a proposal, not an implemented storage format or adopted document-size limit.

[Valkey GLIDE](https://glide.valkey.io/how-to/compressing-data/) offers experimental automatic ZSTD/LZ4 compression since client version 2.4.0 for string `SET`/`GET` commands and variants. Its documented automatic command support does not include the hash operations used by this study, which need explicit application compression. Valkey 9.1.2's [rdbcompression setting](https://raw.githubusercontent.com/valkey-io/valkey/9.1.2/valkey.conf) compresses snapshot strings on disk using LZF; it does not compress the resident document values.

No compressed allocation or CPU/latency measurements have run. The million-document test used highly repetitive synthetic Persian filler, so its compression ratio would overstate savings for varied real documents. Benchmark representative text before changing the RAM budget; indexes and other world state remain additional costs.

## Original Redis planning estimates

The 10,000/100,000 base-world rows above are measured. The following extrapolations use roughly 1.1 KB per retained Player for the world layout and about 190–200 bytes per document at ten carried documents per Player. They are not measurements of a million-Player world.

| Retained Players | World data, no document metadata | With 10 carried documents per Player | Initial RAM budget per Redis node |
| ---------------- | -------------------------------- | ------------------------------------ | --------------------------------- |
| 10,000           | about 13 MB                      | about 32 MB                          | 1 GB                              |
| 100,000          | about 111 MB                     | about 305 MB                         | 1–2 GB                            |
| 1,000,000        | about 1.1 GB                     | about 3.0 GB                         | 8–12 GB                           |

RAM budgets are starting estimates for Redis, not a whole server recommendation. They reserve room beyond dataset bytes for fragmentation, operating overhead, persistence, and growth. Add memory for PostgreSQL, the application, WebSocket clients, spatial/subscription indexes, and additional buffers. A replica needs its own comparable RAM allocation. Persistence rewriting under heavy writes can temporarily approach twice normal memory: [Redis administration guidance](https://redis.io/docs/latest/operate/oss_and_stack/management/admin/).

## Durability and remaining checks

The following exclusions describe the historical research probes. The current runtime additionally tests strict OOM rejection, injected compensation, SQL publication races, SIGKILL/AOF recovery and a paired PostgreSQL/Valkey restore. Its selected local durability/recovery contract and remaining broader faults are documented in README.md and TODO.md V.08.

Use noeviction and no TTLs on authoritative Player/Item/index data: memory exhaustion must not silently remove Players or food. This still needs safe overload/error handling; it does not make a failed multi-write script roll back.

Snapshots alone or default AOF every-second syncing do not meet a promise that every acknowledged move survives a crash. For a Redis authority, select and test AOF fsync policy and the acknowledgement contract, plus a replica/backup/restore policy. Redis 7.2+ [WAITAOF](https://redis.io/docs/latest/commands/waitaof/) can wait for local/replica fsync on the same connection, and its returned counts/timeouts must be checked. It does not itself make failover strongly consistent; failed/uncertain acknowledgements must not trigger blind replay.

The saved Redis probe passed 100 two-client races; the new Valkey trial passed 100 EVAL plus 100 FCALL races. Both exclude movement death, attacks, document actions, random placement, OOM/persistence fault injection, failover, network latency, and MMO throughput. Unbounded random search or releasing a huge document inventory inside a blocking function requires additional design; memory feasibility alone does not establish execution capacity. Valkey's [migration documentation](https://valkey.io/topics/migration/) confirms the client/Lua compatibility model; its [WAITAOF documentation](https://valkey.io/commands/waitaof/) retains the need to check fsync acknowledgements and explicitly warns that this does not create strongly consistent failover. Those durability paths were not exercised in this trial.

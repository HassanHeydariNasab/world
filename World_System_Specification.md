# World Simulation System Specification

Version 18 · 20 October 2026

## 1 Purpose and decision status

Build a persistent multiplayer simulation whose basic physical and economic rules allow players to organize societies. Establish the system independently of character appearance, rendering, controls, and other front-end choices.

The canonical model has exactly two entity types: **Player** and **Item**. Players establish countries, borders, professions, leadership, trade relationships, and money through their behavior and arbitrary text.

This specification distinguishes:

- **Agreed gameplay:** requirements established in the design discussion, including integer quantities, cardinal movement and attack reach, current-tile drops, immediate command execution, and communication through documents.
- **Initial implementation defaults:** concrete algorithms and balance values chosen for the first headless implementation in section 10. These are configurable and need playtesting.
- **Initial implementation contract:** PostgreSQL holds Player IDs, private email/password hashes, document IDs and mutable text. One standalone Valkey primary holds physical state through plain Player/coordinate keys. Node.js 24/TypeScript, atomic Lua actions, local fsync acknowledgements and coordinated backup/restore are implemented; broad fault, MMO load and human playtest evidence remain tracked separately. Example acceptance quantities are fixtures, not production balance settings.

## 2 Agreed gameplay

| ID  | Rule                                                                                                                                                                                                                                                                                                                    |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| G01 | Health is the single survival and action resource. There is no separate stamina, energy, or passive hunger meter.                                                                                                                                                                                                       |
| G02 | Health is a number from 0 to 100. Zero means dead. Movement consumes health; standing still does not.                                                                                                                                                                                                                   |
| G03 | Each move attempts exactly one tile left, right, up, or down. A diagonal journey requires two separate moves.                                                                                                                                                                                                           |
| G04 | Each position contains at most one Player and at most one ground Item. A Player may share a tile with remaining food or a food/document Item dropped at their current position. Empty positions are not stored.                                                                                                         |
| G05 | Farming means collecting food already on the ground. There is no timed farming action or online-state requirement.                                                                                                                                                                                                      |
| G06 | Ground food is an Item with positive food and no content. Piles greater than one make travel to collect them worthwhile; smaller remainders remain valid food.                                                                                                                                                          |
| G07 | Immediately before entering a food tile in a valid move, automatically collect as much as fits in Player.food. The player enters even if food remains. Delete the Item only when fully collected. Standing on food, dropping food, or freeing storage does not trigger collection.                                      |
| G08 | Food restores health up to 100. Eating is limited only by carried food and missing health, with no timed allowance, eating quota, or reset clock. Food carrying capacity is limited.                                                                                                                                    |
| G09 | A document is an Item with food equal to 0 and text content up to 4 MiB of UTF-8. Document carrying capacity is unlimited.                                                                                                                                                                                              |
| G10 | Other players cannot directly take food or documents carried by a living player.                                                                                                                                                                                                                                        |
| G11 | Trading consists of dropping food/documents at the player's current tile and collecting ground Items through movement. Drops are limited only by ground capacity; partial drops leave the remainder carried. Dropping never triggers immediate collection. Payment is voluntary; deception and nonpayment are possible. |
| G12 | Each attack costs the attacker one health and removes one health from the cardinally adjacent target without moving either player. Both deductions occur before death resolution. Health never falls below 0.                                                                                                           |
| G13 | Combat has no levels, damage upgrades, or player classes. The current direction has no gameplay attack cooldown or attack quota.                                                                                                                                                                                        |
| G14 | At zero health, the player dies and their carried food and documents fall onto available ground tiles for others to collect.                                                                                                                                                                                            |
| G15 | Death automatically respawns the Player far from the previous location and existing population centers after releasing inventory in the same atomic operation. Returning costs travel time and health.                                                                                                                  |
| G16 | A player remains in the world with their health, position, and inventory when no commands are being submitted. They remain attackable and take no automatic defensive actions.                                                                                                                                          |
| G17 | There is no online or offline gameplay state. A single-session token authenticates commands; it does not determine world presence or attackability.                                                                                                                                                                     |
| G18 | Institutions have no special engine authority. A country, bank, army, profession, passport, or currency exists through player recognition and enforcement. They are all organic!                                                                                                                                        |

### Scope boundaries

There are no separate Life, Connection, Document, Farm Action, Ruleset, or Command receipt entities. Documents use Item.content; carried food uses Player.food. Configuration values are ordinary settings, not an entity model.

The baseline excludes construction, mining, additional production chains, seeds, water, crop tending, timed cultivation, combat progression, and automated political permissions. It does not introduce automatic banking, guaranteed contracts, escrow, land claims, citizenship privileges, or official leadership privileges.

Any living player can create any number of documents. The current carrier can read, edit, delete, or drop any carried document, with no authorship, authenticity, or provenance permissions. Document content is limited to 4 MiB (4,194,304 UTF-8 bytes), and there is no duplication action or version field. Players communicate through Item.content; there is no separate chat or messaging system.

## 3 Canonical state

### Player

| Field    | Type and constraint           | Meaning                                                                                                      |
| -------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------ |
| id       | UUID                          | Identifies the player; allocated and persisted in PostgreSQL, also used in Valkey keys/references.           |
| name     | Arbitrary text                | For example: hiring guard, honest banker, John, or Jane. Names grant no permissions or profession mechanics. |
| position | Integer coordinates `{x, y}`  | The tile occupied by the player.                                                                             |
| health   | Integer, `0 <= health <= 100` | Zero means dead; positive means alive. No separate status field is needed.                                   |
| token    | Session token                 | Authenticates the player's single session. Replacing it invalidates the previous token.                      |
| food     | Integer, `food >= 0`          | Carried food, bounded by the configured food storage limit.                                                  |

Player represents both identity and physical state. Death does not create a separate entity. Respawn updates the same Player record with the selected position, health, and starting food.

The token is private authentication data, excluded from public views of other players. It does not imply an online-state flag. Multiple clients cannot establish independent valid sessions for the same player.

PostgreSQL stores the same Player UUID with private email and password_hash for account authentication. Password_hash contains the password library's salted, encoded hash, never the password itself. Credentials are authentication storage attached to Player identity, not extra public gameplay fields or an additional canonical entity. Valkey stores the changing name, token, position, health and carried food; email/password hashes are not cached there. Login verifies PostgreSQL credentials before issuing/replacing the Player's current Valkey token.

### Item

| Field    | Type and constraint                   | Meaning                                                                         |
| -------- | ------------------------------------- | ------------------------------------------------------------------------------- |
| food     | Integer, `food >= 0`                  | Positive for ground food, bounded by ground-pile capacity; zero for a document. |
| content  | Nullable arbitrary text               | Present for a document; null for food.                                          |
| playerId | Nullable Player UUID                  | Carrier of a document. If set, content must be present and food must be 0.      |
| position | Nullable integer coordinates `{x, y}` | Ground position; null when a player carries the Item (document)                 |

Exactly these three Item forms are valid:

| Form             | food           | content        | playerId     | position    |
| ---------------- | -------------- | -------------- | ------------ | ----------- |
| Ground food      | Greater than 0 | null           | null         | Ground tile |
| Ground document  | 0              | Arbitrary text | null         | Ground tile |
| Carried document | 0              | Arbitrary text | Carrier's id | null        |

An Item has exactly one location: a ground position or a carrier. An Item with food equal to 0 and no content is invalid. A food Item reduced to 0 is deleted.

Carried food is aggregated in Player.food, not represented by carried Items. Collection reduces or deletes a ground-food Item and increases Player.food by the same amount. Dropping food reverses that transfer.

Carried documents remain Items with playerId set and position null. They occupy no ground tile and use no food capacity. A player always has space to carry another document.

### Sparse positions and occupancy

Only Player.position and non-null Item.position represent occupied positions. There are no empty-position records, separate tile entities, or fertility entities.

Player positions are unique among Players, and ground Item positions are unique among ground Items. Two Players or two ground Items cannot share a tile. A Player may share a tile with remaining food or a dropped food/document Item. Sharing a position never makes the Item carried or triggers collection. Each tile has one ground-Item slot; a food Item also has a configurable quantity capacity. Health 0 is transient during death resolution: release inventory, free the old position, and automatically respawn the same Player before committing. Retain absent Players; do not automatically delete them.

World extent grows with total retained Player count and the configured target tiles per Player, including Players without clients. The world is sparse and can expand for placement; there is no fixed full-world failure condition. All gameplay quantities and coordinates use integers.

Position and carrier indexes may accelerate lookups without introducing gameplay entities. Ground stockpiles are ordinary food Items and documents on distinct tiles. Physical custody grants no general property law or institution permissions.

## 4 Authoritative execution

Clients submit intentions authenticated by Player.token. The simulation validates current health, position, inventory, occupancy, and limits before committing all effects atomically. Clients cannot set their own health, food balance, or ownership.

For each voluntary command:

1. Validate structure and the actor's current session token.
2. Require positive health for voluntary gameplay actions.
3. Read authoritative state and validate the requested action.
4. Apply all effects and immediate death consequences in one store-level atomic operation under the selected failure/durability contract.
5. Durably commit, acknowledge the result, and publish public changes.

There is no online-state check and no pending farm action. Closing a client or replacing a token does not remove its Player from the world.

Commands execute as they arrive, with no per-Player application queue, scheduler round, or attack-priority pass. The authoritative store serializes conflicting atomic operations. Across concurrent requests/connections, execution order at that boundary determines which action wins; a common client-send timestamp is not assumed. Reject invalid requests without changes; subsequent requests execute independently.

Player.position remains canonical. Maintain a sparse coordinate-to-Player occupancy index as implementation data, and update both inside the same atomic operation. A move validates authoritative state and destination occupancy, then changes source/destination index entries, Player.position, food, health, and any death drops together. For two moves into one empty tile, the first successful operation claims it and the second rejects without movement, food transfer, or health cost. Spawn/respawn and every other writer use the same mutation boundary; client-side check-then-write is insufficient.

No persistent command-receipt entity is required. Repeating a move or attack can execute it again; clients resynchronize rather than blindly replay after uncertain outcomes. Validate submitted tokens at atomic execution, so a replaced token fails. Movement requests include the expected source position as request context, not a Player field; stale requests after another move or respawn reject rather than move the new state unexpectedly.

Apply ordinary transport backpressure and explicit overload rejection without storing a gameplay command queue or inventing a gameplay attack cooldown/document-count quota. Successful movement reports position, food collected, and ground remainder, including zero collection. Partial drops report the amount dropped and the remainder still carried. A response is successful only after the chosen durability acknowledgement succeeds; a timeout after mutation can leave an uncertain outcome that needs state resynchronization.

## 5 Action contracts

### Movement and automatic food collection

**Intent:** move one tile left, right, up, or down.

The only valid displacement vectors are `(-1, 0)`, `(1, 0)`, `(0, -1)`, and `(0, 1)`. Zero displacement, diagonal displacement, and multi-tile displacement are invalid moves. Reaching `(x + 1, y + 1)` from `(x, y)` requires two separately validated moves through an intermediate tile.

Collection is a pre-entry step of a valid move, not a response to sharing a position with an Item. Validate the complete move first, including any Player blocking the destination. Then collect from the destination Item before updating Player.position, and apply movement health cost. All effects commit atomically; a rejected move collects nothing. Never collect from the departure tile as part of leaving it. Initial document interaction uses the same pre-entry pickup: transfer the document before entry.

| Destination                                                    | Outcome                                                                                                                           |
| -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Empty                                                          | Enter the tile and apply the one-tile movement health cost.                                                                       |
| Another Player, alive or dead, with or without food underneath | Reject without displacement or food transfer.                                                                                     |
| Food Item that fits entirely in remaining capacity             | Add all its food to Player.food, delete the Item, enter the cleared tile, and apply movement health cost atomically.              |
| Food Item larger than remaining capacity                       | Transfer only what fits, reduce the Item, enter the tile alongside the remaining food, and apply movement health cost atomically. |
| Food Item when already at capacity                             | Enter the tile and apply movement health cost. Collect nothing; the Item remains on the same tile as the player.                  |
| Document Item                                                  | Carry the document and enter the cleared tile atomically; document capacity is unlimited.                                         |

The food transfer is `min(item.food, max(0, food_storage_limit - player.food))`. A partial pickup never discards or relocates the remainder, blocks entry because of food capacity, or moves the player back. Once the player leaves, the remaining ground food stays on that tile. Re-entering attempts collection again. Standing still, eating to free storage, dropping food, and loading persisted state do not trigger collection. There is no continuous collection check or drop-and-collect loop.

Example: with 7 carried food, capacity 10, and 8 food on the adjacent tile, the player collects 3 before entry, then enters carrying 10 with 5 left on the ground beneath them. The move incurs the normal one-tile health cost.

Movement cost applies to every completed tile transition, including entry onto food when storage is full. Invalid moves incur no movement health cost. If a move reduces health to 0, resolve death at the destination atomically. Food collected during that move is included in the death drop; any uncollected food remains on the destination tile.

Initial movement cost is one integer health per completed tile. Every living Player can pay that cost, including their final health point. Commands execute on arrival; no additional movement timer is introduced. No fractional movement-cost remainder field is part of Player.

### Farming and food supply

Farming is the ground-food collection above. It is not a timed command, job, production process, or pending entity. No online status, fertile-ground record, or cultivation timer is required.

When no command is submitted, a player remains still and collects nothing automatically. Food availability does not depend on whether nearby players have running clients.

New food is represented by ordinary Items placed only on empty tiles. Section 10 defines initial placement, replenishment, and quantities. Typical generated piles contain 20–40 food; partial pickup or a final small generation budget may leave smaller positive amounts. Supply depends on world state, never running clients. There is no downtime catch-up burst.

### Eating

**Intent:** consume Player.food to restore health.

Require a living actor and a positive integer request. Consume `min(requested_food, Player.food, 100 - Player.health)` and restore exactly that much health atomically. If this amount is zero, reject without changes. Excess requested food is not wasted. Eating uses carried food, never ground food directly.

There is no additional per-eat cap, timed allowance, cooldown, reset clock, or allowance bookkeeping across sessions/death. Food and missing health are the only eating limits. Eating while standing over food does not trigger pickup.

### Dropping and document pickup

**Food drop:** request a positive integer amount at Player.position without moving the player. The amount actually dropped is `min(requested_food, Player.food, available_ground_food_capacity)`; undropped food remains carried.

- If no ground Item is there, available capacity is the ground-pile limit. Transfer only the amount that fits into one new ground-food Item.
- If food is already there, available capacity is `max(0, ground_food_limit - Item.food)`. Transfer what fits and merge into that same Item.
- Do not overwrite a document or create a second ground Item. If the tile contains a document, reject the food drop without changing inventory.
- If nothing fits or no food is carried, reject without changes. Otherwise commit the partial/full transfer atomically. Do not collect after dropping; position and health remain unchanged.

Example: a player carrying 8 food drops 3 at their current position. They now carry 5 and stand over a ground pile of 3, without collecting it again. If a pile of 2 was already there, it becomes 5 instead. Leaving the tile keeps the pile there; a later valid move back onto it attempts collection before entry.

Example with initial ground capacity 100: a pile contains 90 and the Player requests a drop of 30 while carrying 30. Transfer 10, leave a pile of 100, and retain 20 carried food.

**Document drop:** place a selected carried document at Player.position, clearing playerId and setting position atomically. The Player does not block their own drop. Any existing ground Item fills the one Item slot, so a document cannot overwrite food or another document. For a batch of documents, at most one fits on an empty current tile; leave all undropped documents carried. Dropping never triggers pickup.

Ground Items have no exclusive collection right for their previous holder, and nobody can collect a living player's carried property.

Food and document pickup happen only before entry during movement. Use an opaque storage reference to select a specific carried document; this is an implementation identifier, not an additional canonical Item field. Any living player can create any number of carried documents, and the carrier can read, edit, delete, or drop them. No author-only controls, provenance restrictions, or document-count limit apply.

There is no required exchange command. An offer does not reserve goods or enforce payment.

### Attacking

**Intent:** attack a living target exactly one cardinal tile away, without moving.

1. Validate the current token and the living attacker and target.
2. Require Manhattan distance one between attacker and target; reject self-targeting and diagonal/distant targets. The target need not have a running client.
3. Deduct one health from each participant together, clamping health to 0.
4. Resolve every resulting death before acknowledging the attack.

An attacker may spend their final health point. Neither death cancels the accepted damage to the other participant. Dead players cannot act.

No additional line-of-sight mechanic is needed for cardinal adjacency in this model. Arrival-time authoritative execution follows section 4; accepted damage is applied before death resolution, with no gameplay attack cooldown.

## 6 Death, absence, and respawn

### Death resolution

When health changes from positive to 0, release carried food and documents in the same transaction:

1. Resolve death immediately when Player.health reaches 0; do not wait for a client request.
2. Convert positive Player.food into ground food and set Player.food to 0.
3. Clear each carried document's playerId and assign a ground position.
4. Place each resulting Item on a distinct empty tile.
5. Automatically respawn the same Player with 100 health, no carried food/documents, and the current token, freeing the death tile in the same atomic operation.

Existing ground food/documents remain unchanged. For released inventory, randomly choose moderately distant positions using the expanding placement algorithm in section 10; retry on conflicts. Reserve distinct empty positions for every released Item before committing, including both inventories in mutual death. Initial carried-food capacity is below ground-pile capacity, so released food fits in one Item.

There is no fixed full-world rejection branch: enlarge the sampling area and world extent when needed and keep trying. This conserves inventory without overwriting Items, stacking Players, or deleting overflow. Placement may expand far enough to accommodate any finite inventory.

Death release runs once on the transition to 0. Afterwards, the Player has respawned with 100 health, Player.food is 0, and no documents remain carried by that player, so repeated processing cannot duplicate the inventory. No separate life or corpse entity is needed.

### Absence and sessions

Closing a client leaves the same Player in place with unchanged health, food, and documents. The player remains attackable, with no automatic voluntary movement, collection, eating, or defense. Death still drops inventory and respawns the Player automatically while the client is closed.

The current token controls the same Player record. Issuing a replacement invalidates the previous token without changing world presence. Loading a player again returns persisted state, including the new position and empty inventory after death and automatic respawn during absence.

### Remote respawn

Respawn updates the same Player UUID at an empty location far from the death position and population centers, with reachable ground food under cardinal movement and health rules.

Initial spawn and respawn use the same randomized placement algorithm as death-drop placement, described in section 10. Use all retained Players when measuring separation, independent of running clients. Retry conflicting candidates and expand rather than returning a no-space failure. Keep reachable food available under the explicit spawn-supply rule.

Respawn runs automatically as part of death resolution, without a fee, waiting period, manual command, or running client. Atomically update the same UUID to 100 health and zero carried food at the selected position; retain the current token and reject stale source-position requests at atomic execution. Initial spawn uses the same health, food, and location rules. No separate corpse entity or automatic inactive-player cleanup is introduced. Signing in also automatically respawns a dead Player saved by an earlier version.

## 7 Economy and social behavior

Players collect food to recover movement and combat costs and exchange it for services. Protecting reserves, escorting travelers, transporting food, and handling deposits require no additional production industry.

Idle players survive without eating because idle health does not drain. Food demand depends on activity. Spoilage and automatic decay have not been adopted. Collection transfers existing food; only the selected world-supply policy creates new food.

Limited food carrying and unlimited document carrying let players exchange food for paper claims. A receipt, currency note, passport, or agreement is an ordinary Item with food 0 and text content. It has no guaranteed truth, authority, backing, redemption, or acceptance.

Bank reserves are ground-food Items on distinct tiles. Human representatives and guards perform deposits, withdrawals, protection, and record keeping through ordinary actions. Fraud, broken promises, and stolen reserves remain possible.

Players can recognize leaders, declare borders, demand payment, or form armies. Names such as hiring guard and honest banker are arbitrary text. Institutions and labels grant no special engine permissions.

## 8 Invariants

1. Player and Item are the only canonical entity types, with the fields in section 3.
2. A Player has one position and one current session token; token replacement cannot create another body.
3. Health stays between 0 and 100. Zero means dead; stationary time never drains health.
4. A completed move changes exactly one coordinate by exactly one tile.
5. Each tile has at most one Player and at most one ground Item. A Player may share a tile with remaining food or a dropped food/document Item. Ground food respects pile capacity. Empty positions are not stored.
6. Every Item is ground food, a ground document, or a carried document, with the specified location and content constraints.
7. Player.food stays nonnegative and within its storage limit. Documents use none of that capacity.
8. Automatic food pickup occurs only before entering the destination of a valid move and transfers only what fits. The player enters even if food remains, with normal movement health cost and no move back. Standing still, freeing storage, dropping food, and loading state do not trigger pickup.
9. Clearing a food pile deletes the Item. Otherwise, the food stays on the destination tile alongside the player; its playerId remains null.
10. Collection, drops, and death transfers conserve inventory. Food/document drops use the current tile and transfer only what fits without immediate pickup. World supply creates food; eating consumes it. Players freely create documents and freely modify/delete carried documents.
11. A living player's carried property cannot be collected by another player. Death releases it once onto distinct available tiles.
12. Each accepted attack applies both health deductions together and resolves resulting deaths. Health deductions saturate at 0.
13. Farming has no timer, pending entity, or online-state prerequisite.
14. Eating consumes only the food actually restored as health, up to 100, with no clock, quota, or allowance state.
15. Failed commands have no partial effects. Movement and its food transfer, including zero collection at full storage, are reported accurately.
16. Acknowledged state survives recovery within the selected durability contract.
17. Social labels confer no hidden action permissions.

## 9 Persistence and recovery

Persist Player and Item with the specified fields. Save a world seed or definition and ordinary configuration when required; these are implementation metadata, not additional gameplay entities.

SQL world_storage and Valkey meta.authorityId carry one matching storage identity. Once initialized, a missing/mismatched authority is rejected instead of creating a fresh world against existing accounts. This is recovery metadata for the single world, not a gameplay entity or per-world key prefix.

Use transactions and enforce position uniqueness separately among Players and among ground Items. A Player and ground food, including their own dropped food, may persist at the same position regardless of free storage; a dropped document may also persist beneath its Player. Save movement, movement health cost, carried food, and destination pickup together. Save partial food/document drops and retained inventory atomically with no position change. Recovery preserves these states without triggering pickup, moving the player back, or deleting ground Items.

Acknowledge successful execution only after durable commit. Crash recovery preserves food, document custody, death drops, occupancy, and the atomically committed respawn without duplication. No online state, eating allowance, or pending farm action needs recovery. There is no application command queue to recover; interrupted or unacknowledged requests require state resynchronization. Replenishment resumes normally after downtime without replaying missed intervals.

Start with one authoritative world process and a transaction-capable store. Event sourcing, distributed services, and persistent command receipts are not required. Storage/runtime recommendation remains in section 11.

## 10 Balance parameters and consequences

| Parameter                                          | Status                                                                                                                                |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Maximum health                                     | Fixed at 100.                                                                                                                         |
| Health, food, coordinates, and gameplay quantities | Integers throughout.                                                                                                                  |
| Attack cost and damage                             | One health each; floor at 0.                                                                                                          |
| Attack cooldown                                    | No gameplay cooldown.                                                                                                                 |
| Movement geometry                                  | One cardinal tile per move.                                                                                                           |
| Movement health cost and rate                      | Initially one health per tile; requests execute on arrival without an extra gameplay timer.                                           |
| Food recovery                                      | One carried food restores one health, capped at 100.                                                                                  |
| Eating                                             | min(requested food, carried food, missing health); no clock or additional quota.                                                      |
| Food storage                                       | Initially 50 carried food.                                                                                                            |
| Ground capacity                                    | One Item per tile; initially at most 100 food in its pile. Food drops transfer only what fits; documents occupy the single Item slot. |
| Document storage                                   | Unlimited.                                                                                                                            |
| Partial food pickup                                | Collect what fits before entry, then enter with any remaining food underneath the player. Full storage does not block movement.       |
| Collection trigger                                 | Immediately before entering an Item's tile in a valid move; no collection from merely standing there.                                 |
| Voluntary food drop                                | At the current position, merge only what fits the ground-pile limit; retain the rest without immediate collection.                    |
| Food supply                                        | Random piles of 20–40; bounded replenishment and explicit spawn supply below.                                                         |
| Respawn                                            | Automatic in the death operation; same random placement as initial spawn, 100 health, zero carried food/documents.                    |

### Initial implementation algorithms

These are concrete first-pass settings selected in response to the request for reasonable numbers/algorithms. They are not measured balance results.

- **World density:** let N be all retained Players, at least one for sizing. Target 400 tiles per Player, initially use a square of side `max(64, ceil_sqrt(400 * N))`, and never shrink existing extent automatically. Compute integer square-root rounding without fractional gameplay state. Bounds grow further to include placement candidates; empty tiles remain implicit.
- **Random placement:** use the previous/death position as reference, or the current population's integer-coordinate center for first spawn (origin for an empty world). Sample integer offsets with Manhattan distance 20–40. Require an empty tile and initially at least 10 tiles' Manhattan separation from other Players. Retry conflicts. After each 64 failed samples, increase the outer distance by 20 and expand bounds as needed. Use this same search for initial spawn, respawn, and each death-dropped Item, reserving all results within the transaction.
- **Food distribution:** choose empty tiles uniformly in the current extent; generate piles with a uniform integer amount from 20 through 40, capped by the remaining generation budget. Count all carried and ground food, including stockpiles, toward an ordinary supply target of `200 * max(1, N)`. Initial generation fills that target; normal replenishment every 60 seconds creates at most `20 * max(1, N)` food and never more than the target deficit. Hoarded food therefore counts against replenishment rather than causing unlimited automatic growth. No food decays.
- **Spawn food:** require ground food within 8 cardinal steps of the spawn candidate on a route not blocked by Players. If absent, generate a starter pile of 20 on a reachable empty tile as part of the spawn transaction, retrying placement as needed. Count this explicit spawn supply toward total food; it may temporarily exceed the ordinary target, in which case normal replenishment pauses until consumption creates a deficit. Spawn food is world generation, not a transfer from another Player.
- **Cron farm placement:** `POST /crons/seed-food`, protected by the shared `CRON_SECRET`, generates rectangular patches of ordinary ground food until at least 20% of tiles within the current bounds contain food. Entire new rectangles must be empty of Players and Items; existing food counts toward coverage and remains unchanged. Prefer 3–8-tile sides, falling back to narrow rectangles in crowded areas. Preserve bounds and fail atomically if occupied tiles make 20% impossible. Count generated quantities toward total food, allowing this explicit generation to exceed the ordinary supply target. Coverage is guaranteed at completion of each cron call; harvesting and world expansion can reduce it afterward. No farm entity or automatic cultivation is introduced.
- **Downtime:** do not accumulate missed food-generation intervals. Resume the normal 60-second schedule after recovery. Food supply timing has no connection to eating or farming actions.
- **Configuration:** persist current extent, world seed/definition, and settings as metadata. Initially load settings at startup and reject incompatible decreases below existing carried/ground quantities rather than silently destroying food. Require ground-pile capacity at least as large as carried-food capacity so a death release fits one food Item. Changes to numeric bounds or capacities require validation against saved state.

Tune travel distance, movement cost, food spacing, supply, and carrying capacity together. Eating has no independent timed allowance. Earlier small numbers are examples, not maximum-health settings.

With ten starting health per participant as a test fixture, and no healing or retaliation:

| Attacks against one target           | Result                                          |
| ------------------------------------ | ----------------------------------------------- |
| One attacker delivers ten hits       | Both die.                                       |
| Two attackers deliver five hits each | Target dies; both attackers retain five health. |
| Five attackers deliver two hits each | Target dies; all attackers retain eight health. |

Healing and retaliation change outcomes. With no attack cooldown, ordering and latency affect opportunities to eat, flee, or intervene. Useful measurements include food generated and consumed, stockpile growth, travel between food piles, capacity-blocked collection, and return time after death.

## 11 Remaining recommendation and measurement work

The gameplay decisions in TODO.md D.01–D.09 and D.11 are recorded above. D.12 was performance planning, not a gameplay rule or implementation blocker: measure population, command latency, and Item/document growth during scripted tests. There is no new population cap, document-count limit, or automatic inactive-player deletion requirement.

**D.10 initial implementation selected:** PostgreSQL stores document text, Player/account UUIDs, private email and salted password hashes. Player/document UUIDs in Valkey come from PostgreSQL. There is one world and one standalone Valkey primary: `p:<player-id>` hashes, sparse `g:<x>,<y>` hashes, `pd:<player-id>` inventory SETs and ordinary `meta`. g.playerId indexes the Player standing there; food or contentId independently represents the single ground Item. There are no world tags, per-property keys or gameplay command queues. Node.js 24/TypeScript uses Express routes, TypeORM EntitySchemas, Zod schemas for validation and inferred canonical types, bcrypt cost 12, a Redis-compatible Valkey client, Prettier and built-in testing. Each mutation/query is a named function; no World/Auth service classes or generic TypeScript action dispatcher are used. Passwords can be any nonempty value with no strength requirements, limited to 72 UTF-8 bytes to avoid bcrypt truncation. The [headless implementation](README.md) now provides signup/login, current-token enforcement, views, movement, food, combat, death, respawn, document actions, replenishment, a CLI, startup audits and coordinated recovery. See [world actions](src/world.lua), [text publication](src/world.ts), [recovery](src/recovery.ts), [schema](REDIS_DESIGN.md#proposed-valkey-schema), and [tests](test/integration/world.test.ts). Historical memory probes are research evidence for their original layouts, not measurements of this implementation under MMO load.

For the Valkey candidate, use a short server function or Lua script per complete action; the trial exercised both EVAL and FCALL with the same movement body. The [Valkey migration documentation](https://valkey.io/topics/migration/) describes compatible Redis clients and Lua APIs. Read occupancy and current Player state, validate all expected rejection conditions, then write the physical state and indexes without client interleaving. Redis/Valkey atomic execution does not provide automatic SQL-style rollback after a runtime error. Type, numeric, memory-limit, and storage-error behavior must preserve the specification's rejection/atomicity contract; the small movement probe does not establish that complete guarantee.

Document **text and stable IDs are stored in one PostgreSQL `documents` table** with `id` and mutable `content` fields. Text is limited to 4 MiB of UTF-8, including empty text, with no version field or duplicate/copy action. Physical custody/location and occupancy mutate in Valkey with movement/death. Creation commits SQL before publishing inventory; edits lock/update one SQL row and revalidate current carrier/session/life/maintenance before commit. Concurrent edits serialize and the last committed edit wins. Deletion unlinks custody and retains the SQL row; failed creation rows also remain retained. The automatic migration preserves active IDs/current text, audits custody and discards the legacy text-history table/reference index. There is no text cache, count quota, authorship restriction or provenance entity. Backup freezes world writes, drains text updates with a SQL table lock, exports both stores with checksums, and resumes only the source. Restore refuses nonempty targets and audits physical/SQL references and conserved counters. See [recovery instructions](README.md#durability-backup-and-restore) and [identity details](REDIS_DESIGN.md#postgresql-identity-text-and-publication). Storage cleanup and growth monitoring remain capacity work.

**Historical text-in-Valkey experiments, superseded by PostgreSQL selection:** the separate text-allocation study measured 10,000 bodies at 256 bytes, 1 KiB, 4 KiB, and 8 KiB. At 1 KiB per body, extrapolated text plus carried-document metadata is about 1.54 GB per million documents; this is not a million-body benchmark or a RAM upper bound. See [document sizing study](REDIS_DESIGN.md#document-text-in-valkey-size-and-count-recommendation) and [raw samples](research/valkey_document_text_results.json).

The requested full-scale test subsequently loaded **one million actual 4-KiB document bodies** on Valkey 9.1.2. Text alone used 5.196 GB of Valkey allocation; adding custody and inventory indexes for 100,000 modeled carriers produced 5.373 GB allocated and 5.469 GB settled resident RAM, with zero process swap. Persistence, replicas, Player/food records, and live clients were excluded. Exact insertion counts, all carrier counts, and sampled content/custody checks passed. See [full-scale measurement](REDIS_DESIGN.md#actual-one-million-document-4-kib-measurement), [reproducible probe](research/valkey_million_documents.py), and [results](research/valkey_million_documents_results.json). This establishes the measured dataset footprint, not production durability or gameplay throughput.

Earlier planning recommendation only: target around 1 KiB average text, consider an 8 KiB UTF-8 byte ceiling per document, and capacity-test one million documents with skewed inventories. The earlier proposed byte ceiling was superseded by the adopted 4 MiB UTF-8 limit; unlimited document creation/carrying remains the agreed rule. One million is a capacity-test target, not a gameplay count limit. With PostgreSQL selected for content, measure SQL storage/read costs and Valkey metadata separately; the current document layout has not been memory-benchmarked.

The selected local contract uses noeviction/no TTLs, AOF appendfsync always, checked [WAITAOF](https://valkey.io/commands/waitaof/) local count one before acknowledged mutation, and PostgreSQL synchronous_commit on. No automatic replica promotion is configured; local fsync does not imply strongly consistent failover. Strict Lua flags reject OOM writes while read-only inspection remains available. The complete action is planned/validated before writes, changed fields commit without interleaving, and a failed write compensates only already-written fields. Failed compensation quarantines the authority; startup audits and known-good backups are required before reuse. SIGKILL/AOF recovery, injected write failure, wrong types, OOM, stale text publication, and a paired SQL/Valkey restore are tested. Disk/I/O fault injection, lost-acknowledgement coverage, replicas/failover and large-load behavior remain verification work.

The Valkey 9.1.2 trial passed 100 EVAL plus 100 FCALL two-client contention races. At 100,000 retained Players and 666,667 food piles it used about 80.4 MB, or 257.5 MB with one million carried-document custody references. Saved Redis 7.2.5 values for the same dataset shape were 111 MB and 304.5 MB. This is a comparison to a historical run with a different allocator version, not a controlled speed benchmark. Text, large client populations, persistence/replica buffers, spatial subscriptions, and application RAM are excluded. A million-Player estimate is an extrapolation, not a measured MMO capacity result. Arbitrary names, unlimited documents, and many tiny ground piles can increase memory substantially.

For frequent Player writes, recommend one hash and one HSET containing only changed fields, such as x/y/health, inside the complete authoritative action. Rewriting a full snapshot wastes unchanged data and may overwrite concurrent token/name/food changes. Separate property keys with MSET can also update together, but add key overhead without a current need. This is an access-pattern recommendation, not a latency benchmark.

Atomic multi-key Redis/Valkey operations run on one primary; Cluster adds a [same-slot requirement](https://valkey.io/topics/cluster-spec/). The implementation uses dynamic coordinate keys on a standalone primary and claims no arbitrary Cluster sharding support. Historical probes keep their original {world} tags/global hashes for reproducibility. Measure new-layout latency/memory including persistence peaks and worst-case unbounded document/death work before partitioning decisions. No count quota is imposed to hide blocking or memory costs.

## 12 Headless implementation and verification

### Build order

1. Implement Player and Item validation, sparse position lookup, and global occupancy constraints.
2. Add single-session authentication and ordered atomic actions.
3. Add cardinal movement, health cost, automatic food pickup, capacity limits, and shared Player-food tiles after partial or zero collection.
4. Add food dropping at the current position with pile merging and no immediate pickup, document carrying and dropping, eating, and the selected food-supply policy.
5. Add combat, death drops, persistence during absence, and remote respawn of the same Player.
6. Add durable storage and recovery scenarios; resolve uncertain outcomes and stale commands within the minimal model.
7. Resolve document actions and exercise receipts and agreements without banking or government commands.
8. Run scripted players and a small human playtest to adjust balance and identify missing physical interactions.

A command runner or minimal API client is sufficient for the first harness. Rendering, character art, animations, and front-end layout are outside this work.

### Acceptance scenarios

| Scenario                                                             | Required outcome                                                                                                                                                  |
| -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Still player, with or without a running client                       | No health drain or automatic collection; player remains present and attackable.                                                                                   |
| Token replacement                                                    | Only the current token authorizes new commands; no inventory or world-state reset.                                                                                |
| Cardinal, diagonal, or multi-tile move                               | Only a cardinal one-tile request can succeed. A diagonal journey needs two separately validated moves.                                                            |
| Move toward a Player, including one with health 0 or food underneath | No second Player enters; no displacement or food transfer.                                                                                                        |
| Food pile fits remaining capacity                                    | Transfer all food, delete the Item, enter the tile, and charge movement cost atomically.                                                                          |
| 7 carried food, capacity 10, adjacent pile of 8                      | Enter the tile, carry 10, leave 5 beneath the player, and incur normal movement health cost.                                                                      |
| Full food storage                                                    | The pre-entry collection takes nothing; enter with the entire Item beneath the player and incur normal movement health cost.                                      |
| Leave a tile shared with food                                        | Player moves normally; the remaining food stays on its ground tile.                                                                                               |
| Re-enter after freeing capacity                                      | Collect what now fits; delete the Item if cleared, otherwise keep the remainder beneath the player.                                                               |
| Free storage by eating while standing on food                        | Ground food is unchanged; no collection happens until a later valid move onto that tile.                                                                          |
| Collect ground food                                                  | No farming timer, fertility record, or online-state check.                                                                                                        |
| Generate food on an occupied tile                                    | No overlapping Item is created.                                                                                                                                   |
| Carry a document while food storage is full                          | Always has document capacity; carry it before entry and enter the cleared tile.                                                                                   |
| Carry 8 food and drop 3 at the current position                      | Carry 5, remain at the same position above a ground pile of 3, and do not immediately collect it or pay movement health cost.                                     |
| Drop 3 where a ground-food pile already contains 2                   | Reduce carried food by 3 and increase the existing Item.food to 5; create no second Item and trigger no pickup.                                                   |
| Drop food and remain on the tile                                     | Repeated state updates do not collect the drop or create a loop.                                                                                                  |
| Drop food where a ground document exists                             | Reject without reducing carried food or overwriting the document.                                                                                                 |
| Leave and return to dropped food                                     | Leaving does not collect it. A valid return move collects what fits before entering the tile.                                                                     |
| Drop a document                                                      | Place it at the current Player position if its ground-Item slot is free; never collect it immediately.                                                            |
| Concurrent collection attempts                                       | No duplicate food or document custody; at most one Player enters the tile, even when ground food remains.                                                         |
| Attempt to take a living player's carried property                   | Rejected even when their client is closed.                                                                                                                        |
| Eating with excess requests, little food, or full health             | Restore min(requested, carried food, missing health); no waste, health above 100, clock, or quota.                                                                |
| Move and collect food, then reach zero health                        | Drop all carried and collected food, preserve uncollected ground food, then automatically respawn with 100 health and empty inventory. Eating is never automatic. |
| Both combat participants have one health                             | Both inventories drop once onto distinct empty tiles; both Players automatically respawn with 100 health and empty inventories.                                   |
| Multiple attackers                                                   | Match the combat examples without healing or retaliation.                                                                                                         |
| Attack and collection arrive together                                | Execute each as received at the atomic authority; the first processed action commits, and the next validates the resulting state. No attack-priority scheduler.   |
| Partial food drop into an almost full pile                           | With capacity 100, pile 90, and request/carried food 30, drop 10 and retain 20.                                                                                   |
| Drop several carried documents                                       | Only one fits an empty current tile; undropped documents stay carried. An existing Item prevents all document drops.                                              |
| Create, edit, or delete carried documents                            | Any living Player can create any number; the carrier controls documents without author/provenance permissions.                                                    |
| Invalid request followed by valid requests                           | Reject the invalid request without changes; later requests execute independently on arrival with no application command queue.                                    |
| Placement conflicts or a crowded sampling area                       | Retry random candidates and expand search/world extent; never lose inventory or reject solely because the sampled area is full.                                   |
| Initial spawn and respawn                                            | Use the same placement, health, food, and reachable-supply rules; automatic respawn retains the Player UUID and token and requires no client command.             |
| Communication                                                        | Players exchange ordinary text documents; there is no separate message or chat entity.                                                                            |

The system is ready for a front end when the selected contracts run in a persistent headless simulation and scenario tests preserve these invariants. Banking, countries, and armies remain behaviors supported through Player and Item interactions.

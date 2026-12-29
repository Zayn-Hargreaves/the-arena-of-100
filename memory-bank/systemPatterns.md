# System Patterns: Arena of 100

> **Core memory-bank file 2/4**  
> Documentation of production architecture and implemented design patterns in the codebase.  
> Recruiter & System Design overview: see `recruiter-summary.md`

---

## 1. Architecture Snapshot

```mermaid
graph TD
    Client["Web Client (Next.js 15 + React 19 + Zustand)"]
    LB["Reverse Proxy / Nginx Load Balancer"]

    subgraph AppCluster ["Distributed API Cluster"]
        Node1["API Node 1 (NestJS/Fastify)"]
        Node2["API Node 2 (NestJS/Fastify)"]
        Node3["API Node 3 (NestJS/Fastify)"]
    end

    subgraph DataPlane ["Distributed Data & HA Layer"]
        RedisPubSub["Redis Sentinel HA Bus<br/>(Socket.io Adapter + State Leases + Elo ZSET)"]
        PostgresDB[("PostgreSQL 16 Database<br/>(Prisma + Row Locks + Audit Logs)")]
    end

    Client -->|WebSocket / HTTPS| LB
    LB -->|Sticky Sessions| Node1
    LB -->|Sticky Sessions| Node2
    LB -->|Sticky Sessions| Node3

    Node1 <-->|Cross-Node Pub/Sub & Lease| RedisPubSub
    Node2 <-->|Cross-Node Pub/Sub & Lease| RedisPubSub
    Node3 <-->|Cross-Node Pub/Sub & Lease| RedisPubSub

    Node1 -->|Persist & Tx Lock| PostgresDB
    Node2 -->|Persist & Tx Lock| PostgresDB
    Node3 -->|Persist & Tx Lock| PostgresDB
```

- **Modular Monolith with Package Boundaries**:
  - `packages/shared`: Shared contracts, Zod schemas, event factories (`createEvent`), error codes, and constants.
  - `packages/game-core`: Pure deterministic state machine (`MatchStateMachine`), card resolution engine, class engine, tie-break algorithms (zero external framework dependencies).
  - `apps/api`: NestJS + Fastify HTTP runtime + Socket.io gateway + Redis Sentinel connection pool + Prisma ORM.
  - `apps/web`: Next.js 15 (App Router) + React 19 + Zustand modular slice store + Tailwind CSS + full i18n support.
- **Server-Authoritative Gameplay**: All countdowns, answer validity, card interactions, eliminations, and rankings are calculated on the backend.
- **Distributed State & Real-Time Sync**:
  - Redis Socket.IO Adapter for multi-node cross-worker WebSocket broadcasting.
  - Redis Sentinel HA (1 Master, 2 Replicas, 3 Sentinels) with auto-reconnection on `READONLY` master failover.
  - Monotonic `seqNo` Append-Only Event Log for delta state replay (`EVENT_BATCH`).

---

## 2. Core Implemented Patterns

### 1. Deterministic State Machine Pattern

**Location**: `packages/game-core/src/match-state-machine.ts`

```mermaid
stateDiagram-v2
    [*] --> CREATED
    CREATED --> TOPIC_VOTING: Pre-match topic ban draft (optional)
    CREATED --> COUNTDOWN: Direct start countdown
    TOPIC_VOTING --> COUNTDOWN: Voting deadline (phaseEndsAt)
    COUNTDOWN --> ROUND_ACTIVE: Round starts; 15s answer window

    state ROUND_ACTIVE {
        [*] --> QuestionBroadcast
        QuestionBroadcast --> CardResolution: Instant Batch (<=50ms)
        CardResolution --> AnswerSubmission: Idempotent (submissionId)
    }

    ROUND_ACTIVE --> ROUND_EVALUATING: Server Deadline Cutoff / All Answered
    ROUND_EVALUATING --> ROUND_RESULT: Persist outcomes + roundResultStartedAt

    state ROUND_RESULT {
        CorrectAnswer --> StayAlive
        WrongOrTimeout --> ELIMINATED
        ELIMINATED --> SpectatorMode: Drop-in Spectating UI
    }

    ROUND_RESULT --> ROUND_ACTIVE: Survivors > 1 (after RESULT_DISPLAY_MS)
    ROUND_RESULT --> FINISHED: Survivor <= 1 / TieBreak / Disband
    FINISHED --> [*]: Tombstone + Elo Calculation & Streak Rewards
```

- `MatchStatus` (source of truth: `packages/shared/src/state.ts`): `CREATED` -> `TOPIC_VOTING` -> `COUNTDOWN` -> `ROUND_ACTIVE` -> `ROUND_EVALUATING` -> `ROUND_RESULT` -> `FINISHED`.
- `RoomStatus` (separate lifecycle): `WAITING` -> `COUNTDOWN` -> `STARTING` -> `IN_GAME` -> `FINISHED`.
- Spectators are NOT a `PlayerStatus` value and are NOT stored in `MatchState.players`; role travels on socket `JoinMode` (`joinedAs`).
- Handles round generation, answer validation, immediate elimination, card modifier applications, and winner determination.
- Fully isolated and tested with 280+ pure unit tests in `@arena/game-core`.

### 2. Distributed Owner Lease & Fencing Token Pattern

**Location**: `apps/api/src/modules/match/match-ownership.service.ts` + `match-ownership.store.ts`

- Multi-node scalability: only one worker node holds the active execution lease for a specific match.
- Redis-based owner key with TTL and monotonic fencing token to prevent split-brain execution during node failover.
- Worker node crashes trigger automated lease acquisition by healthy peer nodes.

### 3. Delta Replay & Event Sourcing Contract

**Location**: `packages/game-core/src/match-state-machine.ts` + `apps/api/src/gateways/handlers/match.handler.ts`

- Every match mutation generates an immutable event with a monotonic `seqNo`.
- When a client reconnects, it transmits its `lastSeenSeqNo`. The server evaluates:
  - If `seqNo` is within retained history window: emits lightweight `EVENT_BATCH` (delta packets).
  - If `seqNo == 0` or stale: emits full `SNAPSHOT`.
- Result: Instant, zero-flicker re-hydration over mobile/unstable connections.

### 4. Event-Driven Self-Rearming Consumer Pattern

**Location**: `apps/api/src/modules/match/match-command.service.ts`

- High-throughput command processing for 100+ players submitting answers simultaneously in a 200ms burst.
- Replaced timer-bound `setInterval(250ms)` with a self-rearming read loop + dynamic batching (`BATCH=128`).
- Offloaded `XAUTOCLAIM` to background cadence, dropping p95 answer latency from **1,126ms to 201ms (-82%)**.

### 5. Idempotent Command & Concurrency Control Pattern

**Location**: `apps/api/src/gateways/handlers/match.handler.ts` & `apps/api/src/modules/room/room.service.ts`

- **Submission Idempotency**: `submitAnswer` accepts a unique `submissionId` per client round attempt, caching the canonical result to prevent duplicate processing on network retries.
- **Transactional Row Locking**: `SELECT ... FOR UPDATE` in PostgreSQL prevents race conditions during simultaneous room joins.
- **Socket Generation Counters**: Protects against stale socket kick races during rapid tab refreshes.

### 6. Card & Effect Batch Resolution Pipeline

**Location**: `packages/game-core/src/card-engine.ts` + `spec/class-cards-phase.md`

- 18 tactical cards (Offense/Defense) resolved immediately within a strict AOE cap (<=2/round).
- Micro-batched into `CARD_RESOLVED_BATCH` (<=50ms) to guarantee clock-drift safety and client synchronization.

### 7. Matchmaking & Dynamic Elo Queue (Redis ZSET)

**Location**: `apps/api/src/modules/matchmaking/`

- Players enter Redis Sorted Sets scored by their Elo rating.
- Background worker scans rating windows ($[Elo - \Delta, Elo + \Delta]$) with exponential window expansion.
- Automated bot backfill ensures games pop within acceptable player wait thresholds.

---

## 3. Reliability & Fault Tolerance Patterns

1. **Redis Sentinel HA & `reconnectOnError`**: Automatically catches `READONLY` exceptions during Redis master failover and transparently redirects commands to newly elected masters.
2. **Graceful Degradation**: If third-party question APIs fail, the system falls back to a curated local PostgreSQL question pool.
3. **Admin Kill-Switch & Audit Event Log**: Immediate operational kill-switch with append-only database audit logs for operational security and auditability.

---

## 4. Storage Ownership Matrix & Distributed Invariants

Single source of truth for deciding **which layer stores what**. Any change introducing a new Redis key, cache, or cross-node write path MUST fit one tier below.

| Tier   | Backing Store                  | Authoritative?                  | What Lives Here                                                                                                                                                                                                                                                                                                                                                | Owner Module / Key Contract                                                                                                                                     | Mandatory Rules                                                                                                                                                                                                                                                                                                                                        |
| :----- | :----------------------------- | :------------------------------ | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **T0** | Node In-Memory (`Map` / `Set`) | **No** (rebuildable)            | `stateMachines` cache, `botPlayerIdsCache`, active timer handles, local countdown slots                                                                                                                                                                                                                                                                        | `MatchService`, `MatchTimerRegistry`, `LobbyCountdownService`                                                                                                   | Bounded size + TTL/eviction on terminal state; re-check guard after every `await`; never the only copy of in-flight state                                                                                                                                                                                                                              |
| **T1** | Redis Read Cache / Hash        | **No** (derived from T2 / T3)   | `room:<id>` Hash, `room:<id>:players`, `room:details:<id>`, `room:code:<code>`, `rooms:public:list`, match read cache (`MATCH_CACHE_TTL_SEC = 5s`) + `match:gen:<id>`, leaderboard cache                                                                                                                                                                       | `RoomCacheStore` (`room-cache.store.ts`), `MatchService`, `leaderboard-cache.helper.ts`                                                                         | Always use exported key builders; invalidation must protect BOTH write and read paths (generation/epoch); never assume `countVer` inside a deletable key survives rebuild; reconcile must not overwrite in-flight deltas                                                                                                                               |
| **T2** | Redis Authoritative Coord      | **Yes** (ephemeral distributed) | `match:owner:<id>`, `match:fence:<id>`, `match:active`, `match:tombstone:<id>`, `match:state:<id>` (fenced single-blob CAS — v2 codec), `match:state-revision:<id>`, `match:cmd:<id>` (Streams), `match:applied:<id>`, `match:cmd:dead-letter`, `match:recovery:dead-letter`, `matchmaking:queue:zset`, `botReservationKey`/`roomBotReservationsKey`, presence | `MatchOwnershipService` (`match-ownership.store.ts`), `MatchCommandService` (`match-command.keys.ts`), `matchmaking-queue.store.ts`, `bot-reservation.store.ts` | Single-writer via owner lease + fencing token; Lua scripts via `defineCommand`/`EVALSHA` with contract doc comments; unknown Lua replies must NOT map to valid CAS miss; `SCAN`/delete must respect `REDIS_KEY_PREFIX`; blocking `XREADGROUP` uses dedicated reader client; destructive pop/remove needs rollback or retry index on downstream failure |
| **T3** | PostgreSQL (Prisma)            | **Yes** (durable SoR)           | Users, Rooms, `RoomPlayer`, Matches, `MatchPlayer`, Questions, Daily Challenge streaks, Elo ratings, Audit logs                                                                                                                                                                                                                                                | Domain services (`RoomService`, `MatchService`, `RankingsService`, `AdminService`)                                                                              | Row/advisory locks in deterministic ascending ID order for concurrent joins/launches; bulk SQL `UPDATE ... FROM (VALUES ...)` for hot batch writes; durable audit trail for admin/critical ops                                                                                                                                                         |

> **Current persistence decision**: Fenced single-blob CAS (`match:state:<id>` + `match:state-revision:<id>`) is the authoritative runtime snapshot for recovery, orphan takeover, reconnect, and `finishMatch`. Do NOT mix incremental `HSET` writes with single-blob CAS unless introduced by a dedicated RFC with real Redis integration tests.

### Non-Negotiable Distributed Invariants

1. **Single-Writer Command Routing**: Non-owner nodes MUST NOT mutate `MatchStateMachine`. Forward `submit_answer`, `player_disconnect`, `player_reconnect`, `card_pick`, `card_play`, and `vote_ban_topic` via `MatchCommandService` (`makeCommandEnvelope` -> Redis Stream `match:cmd:<id>`).
2. **`PersistOutcome`-Before-Side-Effects**: Evaluate the fenced CAS outcome (`APPLIED` vs non-applied/`RETRY`/`BLIND`) BEFORE emitting broadcasts, arming timers, or writing follow-up DB rows. Evict stale local state machine on non-applied outcome where required (never drop bootstrap retry state blindly before first successful write).
3. **Lease & Tombstone Hygiene**: Heartbeats/renewals are scoped to their fence/lease token so an old heartbeat cannot release a reacquired lease. Normal finish, disband, and dead-letter write `match:tombstone:<id>` and remove from `match:active` atomically.
4. **Dedup & Idempotency**: Every stream command carries `eventId` (dedup via `match:applied:<id>`); answer submissions also carry `submissionId`; card picks validate `offerSeqNo`.
5. **Persisted Deadlines & Timer Groups**: Rebuild timers from `phaseEndsAt` / `roundResultStartedAt` / `offerExpiresAt`, never fixed constants. Separate card-offer expiry timers from round-phase timers so early round end never cancels offer expiry. Re-check cancellation/phase status after every `await` before arming a timer.
6. **Client/Server Replay Parity**: Any field needed after reconnect (`targetRoundNo`, `currentRoundNo`, vote ownership, elimination reason) MUST be carried in both the live event and the replay/snapshot path. Client snapshot fallbacks must NOT overwrite newer confirmed state (e.g., newer `myVotedTopic` or mismatched `currentRoundNo`).
7. **Transaction & Broadcast Hygiene**: Never run Redis I/O, non-`tx` Prisma queries, or `try/catch`-swallowed DB errors (`25P02` abort) inside `prisma.$transaction`, and never pre-claim public `status = 'FINISHED'` before scores/stats commit. Never broadcast private per-player data (`isCorrect`, `correctAnswer`, hidden cards, full `CARD_OFFER`, `CLASS_ASSIGNED`) to whole rooms.
8. **Client Socket Lifecycle & Protocol Correlation**: Keep a single reused WebSocket per authenticated user session (do not open a new socket per room/match), and disconnect/recreate it cleanly on user identity switch (`Alice → Bob`). New or refactored request/stream flows (`JOIN_ROOM`, `CREATE_ROOM`, `JOIN_MATCHMAKING`, room/match events) SHOULD carry end-to-end correlation IDs (`requestId` / `queueAttemptId`) and explicit `(roomId, matchId)` scope—mirroring `commandId` on `VOTE_BAN_TOPIC` and `CARD_*`—so stale cross-scope events are dropped deterministically. Target client state modeling is a single discriminated session union (`idle | queuing | matched | in_room | in_match | terminated`) so contradictory states (e.g., active `match A` alongside `matchedRoomId B`) are unrepresentable.

> Detailed pre-push checklists & idempotency matrix (distilled from PRs #68–#117): `.agents/skills/distributed-arch-review/SKILL.md` (`references/backend-and-stores.md` & `references/frontend-testing-and-ops.md`).

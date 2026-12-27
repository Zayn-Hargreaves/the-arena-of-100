---
name: distributed-arch-review
description: >-
  Pre-push architectural self-review and implementation checklist for Arena of 100
  (distilled from 600+ review threads across PRs #68–#117). Use before implementing
  or pushing changes touching Redis stores/caches, Lua scripts, Sentinel HA,
  MatchStateMachine, MatchService, MatchCommandService, MatchOwnershipService,
  RoomService/RoomCacheStore, matchmaking/bots, daily rewards, auth/cookies,
  Prisma transactions/migrations, timers, WebSocket privacy/replay, Zustand stores,
  or load-test/chaos harnesses.
---

# Distributed Architecture Implement & Pre-Push Review

Single sources of truth:

- Architecture & T0–T3 ownership: `memory-bank/systemPatterns.md` §4
- Exact lifecycle enums: `packages/shared/src/state.ts`
- Deep checklists distilled from PRs #68–#117:
  - Backend, stores, idempotency matrix, DB tx, Redis/Lua/Sentinel, privacy, game-core: [backend-and-stores.md](./references/backend-and-stores.md)
  - Frontend stores, auth/session races, a11y/i18n, test realism, load-test/chaos, intentional trade-offs: [frontend-testing-and-ops.md](./references/frontend-testing-and-ops.md)

## Workflow

1. **Classify the Diff & Load Only Relevant References**
   - Identify every file touched across: T0 (in-memory), T1 (Redis cache), T2 (Redis authoritative/Streams/Lua/Sentinel), T3 (Prisma/SQL/migrations), Auth/Cookies, Gateway/Socket, `@arena/game-core`, `@arena/shared`, `@arena/web` (stores/hooks/UI), Infra/TF/CI, and `load-test/`.
   - Read [backend-and-stores.md](./references/backend-and-stores.md) for any API/Redis/DB/game-core/shared/infra change.
   - Read [frontend-testing-and-ops.md](./references/frontend-testing-and-ops.md) for any web/store/test/load-test/chaos change (and always check its **Intentional Trade-Offs** section before flagging known decisions).

2. **Verify Layer & Store Ownership (T0–T3)**
   - Every Redis key uses an exported key builder, handles `REDIS_KEY_PREFIX`, and preserves/re-applies TTL on `INCR`/recreate.
   - T0 caches are bounded (max size + TTL/eviction), never hold the only copy of in-flight state, and never pretend to guard the whole cluster.
   - T1 caches guard **both** write and read paths with external/monotonic generation (never sole in-key `countVer`), return discriminated `OK`/`MISSING`/`ERROR` (never `NaN`/`null` on Redis error), and stay isolated from T2 delete `try` blocks.
   - No mixing incremental `HSET` writes into `match:state:<id>` single-blob CAS (deferred pending RFC).

3. **Verify Single-Writer, Fencing, `PersistOutcome` & Terminal Cleanup**
   - All match mutations route via `MatchCommandService` (`makeCommandEnvelope` → `match:cmd:<id>`); non-owners never mutate `MatchStateMachine`.
   - Every caller gates DB writes, broadcasts, and timers on `PersistOutcome === "APPLIED"`, propagates non-`APPLIED` to avoid premature stream `XACK`, and evicts mutated T0 SM on `RETRY`/`BLIND`.
   - Every terminal path (including natural timer finish) calls `ownership.release()`, writes tombstone, removes `match:active`, and disposes stream; non-terminal handoff preserves stream + `match:active`.

4. **Verify Idempotency, DB Transactions & Redis/Lua/Sentinel Hygiene**
   - Walk through the **Idempotency & Compensation Matrix** in [backend-and-stores.md](./references/backend-and-stores.md) for every touched command/operation.
   - Inside `prisma.$transaction`: ZERO Redis calls, ZERO `this.prisma.*` calls, ZERO `try/catch` swallowing PG `25P02` aborts; lock user + old + target rooms in ascending ID order; project scalar `SELECT 1 FROM pg_advisory_xact_lock(...)`; never pre-claim public `status = 'FINISHED'` before scores/stats commit.
   - Lua scripts use `defineCommand`/`EVALSHA`, derive dynamic keys from prefixed `KEYS` (never `ARGV` prefixes), throw on unknown replies, and guard against `ioredis` `autoResendUnfulfilledCommands`.
   - Blocking `XREADGROUP` uses dedicated `duplicate({ maxRetriesPerRequest: null })` readers, logs errors (incl. `NOGROUP`), and handles `BLOCK 0`.

5. **Verify Privacy, Auth, Phase/Timers, Determinism & Replay Parity**
   - Gate actor/phase/deadline inside `MatchStateMachine` and handlers; never broadcast private fields (`isCorrect`, `correctAnswer`, hidden cards, full `CARD_OFFER`, `CLASS_ASSIGNED`) to whole rooms (`.except()` or private `player:${userId}`).
   - Arm timers from persisted deadlines (`phaseEndsAt`, `roundResultStartedAt`, `offerExpiresAt`), separate offer timers from phase timers, re-check cancel/phase/identity after every `await`.
   - Keep live events, canonical event log, snapshot/delta replay, and frontend updaters 100% symmetric; share constants/types/helpers through `@arena/shared` root exports.

6. **Verify Frontend Races, Test Realism & PR Scope**
   - Check `authGeneration`/`AuthSupersededError`, `heartbeatInterval` cleanup, `lastSeenSeqNo`/ref resets, `commandId` rollback maps, `userId`-keyed caches (never `username` or `accessToken`), a11y/i18n parity.
   - Confirm tests exercise real failure/race/hang/abort paths (mock `$transaction` abort, unknown Lua reply, pending heartbeat after reacquire, hanging `quit()`, single-field mismatch, exact `ErrorCode`).
   - Flag oversized multi-tier PRs and sanitize any `load-test/results/*.json` artifacts (no JWTs/`setup_data`).
   - Do NOT auto-run lint/build unless explicitly requested; state clearly which checks were run.

## Output Format for Self-Review

Report findings grouped by severity:

1. **P0 (Critical — Split-Brain / Data Loss / Privacy Leak / Tx Abort)**: exact file + invariant violated + minimal fix.
2. **P1 (Major — Race / Leak / Drift / Replay or Auth Mismatch)**: exact file + failure interleaving + fix.
3. **Missing Failure-Path Tests**: exact edge cases lacking faithful assertions.
4. **Docs / PR Scope / Intentional Trade-Off Check**: drift against `memory-bank/systemPatterns.md` §4, `packages/shared/src/state.ts`, or PR scope.

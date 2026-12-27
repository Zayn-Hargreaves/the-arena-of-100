---
name: distributed-arch-review
description: >-
  Pre-push architectural self-review and implementation checklist for Arena of 100.
  Use before implementing or pushing changes touching Redis stores/caches, Lua scripts,
  MatchStateMachine, MatchService, MatchCommandService, MatchOwnershipService,
  RoomService/RoomCacheStore, matchmaking workers, timers, WebSocket reconnect/replay,
  or Zustand socket updaters.
---

# Distributed Architecture Implement & Pre-Push Review

Read `memory-bank/systemPatterns.md` §4 (Storage Ownership Matrix & Distributed Invariants) and `packages/shared/src/state.ts` before starting. Keep every change strictly aligned with that single source of truth.

## Workflow

1. **Map Touched State to Storage Tiers (T0–T3)**
   - List every state/key read or written in the diff and assign it to T0 (in-memory), T1 (Redis cache), T2 (Redis authoritative/coordination), or T3 (PostgreSQL).
   - Reject any new Redis key built inline — reuse or extend exported key builders (`match-ownership.store.ts`, `match-command.keys.ts`, `room-cache.store.ts`, `bot-reservation.store.ts`, `matchmaking-queue.store.ts`).
   - Verify `REDIS_KEY_PREFIX` compatibility for any `SCAN` / bulk delete / ops script.
   - Verify T0 caches have bounded size + TTL/eviction on terminal state, and no in-flight state exists _only_ in T0.
   - Confirm you are NOT mixing incremental `HSET` writes into `match:state:<id>` single-blob CAS (deferred pending RFC).

2. **Check Single-Writer, Fencing & `PersistOutcome`**
   - Confirm no non-owner handler or service mutates `MatchStateMachine` directly; route commands through `MatchCommandService` using `makeCommandEnvelope`.
   - Confirm every fenced persist checks `PersistOutcome` (`APPLIED`) _before_ emitting sockets, arming timers, or writing DB side effects.
   - Confirm lease renewals/releases compare ownership token/fence (no stale heartbeat killing a reacquired lease).
   - Confirm terminal paths write `match:tombstone:<id>`, remove from `match:active`, deregister/dispose streams, and evict local caches.
   - Confirm every stream/replay command is idempotent (`eventId`, `submissionId`, `offerSeqNo` where applicable).

3. **Check Redis / Lua / Concurrency Failure Paths**
   - Confirm Lua scripts use `defineCommand` / `EVALSHA`, include a contract comment describing atomicity and return values, and do NOT map unknown/error replies to valid CAS misses.
   - Confirm blocking commands (`XREADGROUP BLOCK`) run on a dedicated reader connection, never the shared command client.
   - Confirm multi-step destructive ops (pop queue ticket, delete bot reservation, decrement cached count after DB commit) either execute atomically or retain a rollback / retry / reconcile marker on partial failure.
   - Confirm T1 cache invalidation protects BOTH write and read paths (generation/lifecycle identity survives key delete/rebuild; `countVer` inside a deletable key is not the sole guard).
   - Confirm concurrent DB transactions acquire row/advisory locks in deterministic ascending ID order.

4. **Check Phase Transitions, Timers & Replay Parity**
   - Verify exact enums from `packages/shared/src/state.ts` (`MatchStatus` vs `RoomStatus`; never mix `WAITING` into `MatchStatus`; spectators use socket `JoinMode`).
   - Verify timers derive remaining ms from persisted deadlines (`phaseEndsAt`, `roundResultStartedAt`, `offerExpiresAt`), not fixed duration constants.
   - Verify card-offer expiry timers live in a separate group from round-phase timers so early round end cannot cancel them.
   - Verify async timer callbacks re-check match cancellation and current phase _after_ every `await` before arming follow-up timers or emitting events.
   - Verify live event payloads and replay/snapshot payloads carry the same fields (e.g., `targetRoundNo`, `currentRoundNo`, authoritative vote state, elimination reason).
   - Verify frontend updaters guard fallback snapshots with `currentRoundNo` / confirmation checks and reset per-match refs and `lastSeenSeqNo` on `matchId` change or `disconnect()`.

5. **Check PR Scope & Regression Tests (Before Push)**
   - Keep PRs focused on one vertical slice or one tier when possible; if a PR crosses T1/T2/T3 + UI, split it or document the cross-tier invariant explicitly in the PR description.
   - Verify tests cover failure/race/stale-owner paths (not only happy paths): non-applied `PersistOutcome`, Redis error/unknown Lua return, stale heartbeat/reacquire, partial failure retry, cancel-during-await, and mismatched `roundNo` replay.
   - Do NOT auto-run lint/build unless explicitly requested; clearly report which checks were executed.

## Output Format for Self-Review

Report findings grouped by severity:

1. **P0 (Invariant Violation / Data Loss / Split-Brain)**: cite exact file + invariant violated + minimal fix.
2. **P1 (Race / Leak / Drift / Replay Mismatch)**: cite exact file + failure interleaving + fix.
3. **Missing Failure-Path Tests**: list exact edge cases lacking assertions.
4. **Docs / PR Scope**: flag any drift against `memory-bank/systemPatterns.md` §4 or `packages/shared/src/state.ts`.

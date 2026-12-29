# Frontend, Testing Realism, Load-Test & Intentional Trade-Offs Checklist

Distilled from review threads across PRs #68–#117. Load alongside `SKILL.md` for `@arena/web`, tests, `load-test/`, or when checking known intentional trade-offs.

---

## 1. Frontend Replay, Socket Store & Cross-Tab/Auth Races

- **Deferred `REQUEST_SNAPSHOT` vs pushed `SNAPSHOT`**: Never apply a pushed `SNAPSHOT` (advancing `lastSeenSeqNo`) when a deferred cursor-aware delta request is still pending. Clear `pendingSnapshotRequest = null` _outside_ the `matchId === data.matchId` guard so match switches don't leak it. (#74)
- **Full state reset on `disconnect()`, `matchId` switch & `applySnapshotState()`**: Reset `lastSeenSeqNo: 0`, `eliminationReason: null`, `pendingAnswer`, `lastAnswerResult`, `cardState`, `remainingCount`, and all page hook refs (including `terminationNotifiedRef`). Clear `topicVoting` both on `TOPIC_VOTING_FINISHED` and when hydrating later-phase snapshots. (#74, #87, #90, #116)
- **`EVENT_BATCH` safety & symmetry**: Trigger full `SNAPSHOT` fallback if `EVENT_BATCH` arrives with null/mismatched `state.match`. Validate payload shape (no blind `as unknown as ReplayEvent` or `as Player[]` casts — skip `ReplayEventSchema.safeParse()` only for explicitly unhandled events) and enforce ascending `seqNo`. Mirror **every** live-updater side effect (`room.status`, `countdownEndsAt`, `pendingAnswer`, `lastAnswerResult`, `eliminationReason`) inside `applyEventBatchState`. (#74, #107, #116)
- **Multi-channel & cross-match ID scoping**: Spread `state.match` only when `state.match?.id === data.matchId`. Reject `MATCH_STARTING`/`MATCH_STARTED` for a different `roomId` and `ANSWER_RESULT` when `activeMatchId` is null. Share one `matchId` resolver between store actions and updaters. Guard `topicVoting.matchId === match?.id` and `hostVersion` monotonicity. (#90, #105, #107, #110, #111)
- **Socket reuse, correlation IDs & session state shape**: Reuse one WebSocket within a single user session, but disconnect and recreate the socket on user identity switch (`Alice → Bob`) instead of relying solely on `isStaleUserRestore` filters. Scope every lifecycle/termination flag (`roomTerminated`, `terminatedRoomId`, `terminatedMatchId`), cleanup effect, and buffered termination flush strictly to the matching `(roomId, matchId)` so late events from A cannot clobber or poison B (including under `ROOM_TERMINATED(A) → SNAPSHOT(B) → SNAPSHOT(A)` or `MATCHMAKING_MATCHED(B) → SNAPSHOT(A) → ROOM_TERMINATED(B)`). Prefer explicit protocol correlation IDs (`requestId` for `JOIN_ROOM`/`CREATE_ROOM`, `queueAttemptId` for `MATCHMAKING_STATUS`/`MATCHMAKING_MATCHED`, `(roomId, matchId)` on room/match events) and, for future refactors, a discriminated session state union (`idle | queuing | matched | in_room | in_match | terminated`) rather than layering additional flat booleans/epochs/refs.
- **Optimistic rollback & correlation**: Key pending command Maps & rollbacks by `commandId` (never a single slot or first `(matchId, cardId)` match). Clear pending Maps on **all** reset paths (`disconnect()`, socket `"disconnect"` listener, auth errors, phase-exit events). Never let disconnect roll back a server-accepted vote; never let stale fallback snapshot overwrite a newer confirmed vote; guard fallback timer effects with `(eff.targetRoundNo ?? eff.roundNo) === currentRoundNo`. (#90, #105, #111)
- **Card state & server-authoritative timing**: Persist `offerSeqNoByCardId` inside Zustand `CardState` (not local page state). Route `CARD_RESOLVED` by `targetRoundNo` (current round → `activeRoundEffects`, future → `pendingNextRoundEffects`). Keep `SECOND_CHANCE` eligibility symmetric across UI tile, hook, store (`hasExistingSubmission`), and `MatchStateMachine`. Derive countdowns from `expiresAtServer` → `remainingMs` → `GAME_CONFIG` fallback, keyed on stable `sourceSeqNo`. Never infer tie-break winner locally when `winnerId` is missing. (#87, #91, #105)
- **Auth & socket connect races**:
  - Guard every async auth result (`refresh`, `login`, socket `AUTHENTICATED`) against `authGeneration` / active token before mutating store, disconnecting sockets, firing follow-up API calls (`syncAvatarOnServer`), or caching user data. Swallow `AuthSupersededError` cleanly in UI modals. (#111, #112)
  - Clear old `heartbeatInterval` synchronously **before** replacing `socket` in `connect()`. Always call `removeAllListeners()` before `disconnect()`. Start `waitForAuthAck` _after_ `await refreshAccessToken()` completes (right before emitting `AUTHENTICATE`). Guard `set({ socket: null })` with `get().socket === newSocket`. Surface explicit `error` state when user acts while disconnected (or await `connect()`). (#92, #105, #107, #116)
  - Include `ensureCsrfToken()` within `apiFetch` `timeoutMs`, and fetch CSRF tokens with `cache: "no-store"`. Never store `guestSecret` in `localStorage`. (#105, #112)
- **Client caches & Daily rollover**:
  - Key user-scoped React Query caches by stable `userId` (never `username`!), and clear cache on **any** `prevId !== nextId` (not just `nextId === null`). (#88, #111)
  - Never put `accessToken` in React Query `queryKey` (token refresh resets active Daily quiz!). Reset quiz state and leaderboard cache when `dateKey` flips. (#85)
- **Store perf, URL/fetch safety & React lifecycle**:
  - Use atomic selectors / `useShallow` instead of bare `useSocketStore()`. Keep module-level Map mutations outside Zustand `set(prev => ...)` updaters. Freeze/factory-create initial state constants. (#105, #107, #116)
  - `encodeURIComponent()` dynamic URL path segments; match endpoint schemas strictly (no `as TargetType` cast of incompatible fallback routes). Distinguish `wasTimeout()` from external `AbortSignal` (return `null` on abort, suppress state writes); avoid `AbortSignal.any` without fallback (`browserslist`). (#87)
  - No `Math.random()` in render/memo (hydration mismatch), no reading `mountedAtRef.current` initialized to `0` on first paint, no inline callbacks in focus-trap `useEffect` deps, add `offerSeqNo` to refocus deps, clear transient overlays via `onComplete` and on _all_ state-machine exit transitions (incl. intermediate states & rejected pending actions), guard `getCardDefinition()` against unknown socket IDs. (#105, #112)

---

## 2. Accessibility & i18n Systemic Rules

- **Full `en`+`vi` i18n parity**: Zero hardcoded display strings (cards, topics, errors, `aria-label`, `title`) in components or `@arena/shared`. Route everything through `next-intl` with matching interpolation tokens, ICU plurals (`=0`), and no double-rendered `{count}`. (#86, #87, #88, #90, #92)
- **HTML semantics & keyboard traps**:
  - Never wrap block `<div>`s in `<output>` (phrasing content only) — use `<div role="status">`. (#112)
  - Keep `tabIndex={0}` + label on scrollable `<section overflow-y-auto>`. (#112)
  - Preserve `autoFocus` on primary form input inside Radix `<Modal>` (otherwise close `X` steals initial focus). (#112)
  - Ensure `aria-controls` targets exist in DOM, `disabled` buttons apply `disabled:` styles, `z-50` dialogs have `role="dialog"` + `aria-modal="true"` + `tabIndex={-1}` fallback trap (for when all buttons are disabled), buttons keep `focus-visible` + `type="button"`, live badges use `role="status"`/`aria-live="polite"`, and color badges always carry text/`aria-label`. (#87, #88, #90, #105, #107, #112)

---

## 3. Testing Realism & Proof Quality

- **Faithful mocks (never simulate impossible runtime behavior)**:
  - Prisma `$transaction(tx)` mock must model PostgreSQL `25P02` abort rollback (not forward directly to global mock). (#88)
  - `setIfGenMatches` mock must not mutate `currentGen` unconditionally; Socket.IO `to()`/`except()` mocks must inspect channel args; `pg_index` absence is `[]` (not `{ indexrelid: null }`); don't override Redis `exec()` while leaving real `SET` live; don't mock out `reconcileRoomPlayerCount` / `getBotPlayerIds` when testing them. (#86, #88, #90, #92, #112)
- **Force the actual failure / race / hang branches**:
  - `assertOwnership=false` / `RETRY` gating DB + emit + timer; `SADD match:active` succeeding then all `renewLease` retries throwing; stale heartbeat resolving _after_ release+reacquire; concurrent 2-channel Pub/Sub reset barrier; hanging `quit()` timeout (fake timer); unknown Lua reply rejection; combined oracle failure + coverage gap; `FOR UPDATE` call-order assertions. (#75, #77, #81, #112)
- **Tests must fail for the exact claimed reason**:
  - Capture `todayKey()` once per test (no UTC midnight flake). (#84)
  - Assert specific `ErrorCode` (not bare `toThrow(RoomError)`). (#100)
  - Reset `redis.del` mock before ticking retry timer; assert validation error message on `toThrow(...)`; test wrong fields one at a time (not 3 combined); avoid `toBeTypeOf("object")` (matches `null`/arrays); honor `disabled` inside mocked child components; don't give winner higher `survivedRounds` in `winnerId`-override tests. (#87, #88, #90, #94, #100, #105)
- **Vitest / tooling traps**:
  - `vi.hoisted()` for mocks referenced in `vi.mock()`. Vitest 2 single-fn generics `vi.fn<(...) => ...>()`. Restore shared mocks in `afterEach`. Dynamically re-import state Maps after `vi.resetModules()`. Wrap async rejections in `act()`. Escape `[locale]` in `vitest.config.ts` coverage glob. Named `import { sleep } from "k6"`. Use `fileURLToPath(import.meta.url)` for Node 20+ portability. Don't import another package's internal `node_modules/.../built/`. Avoid `as any` to mutate private fields. (#78, #80, #81, #90, #110, #111, #112)

---

## 4. Load-Test, Chaos Harness & Evidence Integrity

- **Zero leaked secrets in artifacts**: Strip/redact `setup_data.rooms[*].hostToken` and cookies before writing `load-test/results/*.json`. Never hardcode default `ADMIN` JWT secrets in scripts (fail closed or require explicit opt-in flag). (#81, #82, #90)
- **Timing, topology & envelope accuracy**: Start telemetry/distribution pollers _before_ `k6 run`. Require same-snapshot multi-node split, `authFailures === 0`, `pollErrors === 0`, full node coverage, and live `nodeId` re-probe after failover. Match actual HTTP envelope (root vs `.data`). Derive wait timeouts from single scenario config; give each chaos phase its own deadline; abort as `INCONCLUSIVE` instead of killing after `FINISHED` or missed kill-round. (#79, #81)
- **No fake PASS/FAIL values**: Keep missing metrics `null` (never `answerP95 ?? 0`, never `passed: true` placeholder, never `fence: null` fake split-brain). Flag conflicting duplicate `eventId` payloads; share single `dedupeRoundEvents`/`groupValidByEventId`/`deriveRecovery` helpers with deterministic equal-`t` tie-break. Avoid deprecated `--summary-export`. Validate CLI flags fail-fast (no `NaN`/unknown keys/missing bounds/`null === null`). Handle `WriteStream` and `spawn` `.on("error")`. Validate `metrics.<name>.values.*` schema and never compare mismatched load/topology runs as "adapter overhead". (#79, #81, #82)
- **Doc sync**: Never narrow mandatory repo guardrails when summarizing them in plans. Keep benchmarks, test counts, durations, and supported topologies accurate (label historical runs with date/commit/scope). (#68, #77, #82, #83, #84, #108)

---

## 5. Intentional Trade-Offs (Do NOT Re-Flag Without New RFC)

These decisions are explicitly locked in the repo (PR #112, #114–#117):

1. **`match:state:<id>` fenced single-blob CAS** — incremental `HSET` + phase-boundary snapshot is intentionally deferred to a dedicated RFC with real Redis integration tests. (PR #117)
2. **Guest secret `HttpOnly` cookie only (no `localStorage`/body migration shim)** — intentional pre-production hardening (supersedes earlier PR #110/#111 migration requests). (PR #112 T13)
3. **10s client refresh timeout** — kept intentionally to prevent `inFlightConnectPromise` hanging indefinitely (paired with `authGeneration`, 30s server grace window, and Lua CAS). (PR #112 T12)
4. **`incrementJoinCacheWithTimeout` inside `FOR UPDATE` lock** — kept as-is for join/reconcile ordering. (PR #115)
5. **Per-match disconnect serialization in `PresenceService`** — kept intact to prevent lost updates on empty SM cache. (PR #115)
6. **`hostVersion` strict `>` (no DB trigger for mixed-version writers)** — accepted for initial pre-production deploy; revisit before production rolling deploys. (PR #112 T24)

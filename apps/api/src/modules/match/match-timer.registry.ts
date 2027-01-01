// ============================================================
// MatchTimerRegistry — in-memory bookkeeping for the game loop
//
// Extracted from GameLoopService. Owns the per-match runtime state
// that never touches the DB or Redis:
//   - active setTimeout handles (round/countdown/result timers)
//   - used question ids (F2 anti-repeat)
//   - expected answer counts (early-termination tracking)
//   - the H1 round-end and B1 match-finish idempotency guards
//
// The idempotency guards are the subtle correctness surface: they
// serialise concurrent callers so a round is not ended twice and a
// match is not finished twice. Exposing them as intention-revealing
// methods (beginEndRound/beginFinish) makes that contract explicit and
// unit-testable in isolation.
//
// State is fully encapsulated: callers (and tests) go through the
// intention-revealing methods below, never the raw Maps/Sets.
// ============================================================

export class MatchTimerRegistry {
  /** matchId -> set of live setTimeout handles for that match. */
  private readonly activeTimers = new Map<string, Set<NodeJS.Timeout>>();
  /**
   * matchId -> set of live card-offer expiry timers. Kept separate from
   * `activeTimers` so early round termination (`clearTimers`) cancels only
   * round phase timers without killing pending card-offer deadlines.
   */
  private readonly activeOfferTimers = new Map<string, Set<NodeJS.Timeout>>();
  /** matchId -> set of question ids already served (F2 anti-repeat). */
  private readonly usedQuestionIds = new Map<string, Set<string>>();
  /** matchId -> surviving player count expected to answer this round. */
  private readonly expectedAnswers = new Map<string, number>();
  /** H1: matchIds whose endRound is currently in flight. */
  private readonly endingRounds = new Set<string>();
  /** B1: matchIds whose finishMatchLoop is currently in flight. */
  private readonly finishingMatches = new Set<string>();
  /** B1: matchId -> runtime generation that owns the in-flight finish guard. */
  private readonly finishingGenerations = new Map<string, number>();
  /**
   * B1.1: matchId -> in-flight finishMatchLoop promise. Lets concurrent
   * callers (e.g. `forceFinishMatchForDisband`) await the natural finish
   * instead of returning early and racing the in-flight persist.
   */
  private readonly finishingPromises = new Map<string, Promise<void>>();
  /** Monotonic registry-wide runtime generation counter (never resets on dispose). */
  private nextRuntimeGen = 1;
  /** matchId -> active runtime generation. */
  private readonly runtimeGenerations = new Map<string, number>();
  /**
   * matchId -> runtime generation whose FINISHED state persisted to Redis
   * (`APPLIED`) but whose post-persist finalize (DB finish, broadcast,
   * release, dispose) has not yet completed.
   */
  private readonly pendingFinalizeGenerations = new Map<string, number>();

  // ---- Runtime generations ------------------------------------

  beginRuntime(matchId: string): number {
    const next = this.nextRuntimeGen++;
    this.runtimeGenerations.set(matchId, next);
    return next;
  }

  getRuntimeGeneration(matchId: string): number {
    return this.runtimeGenerations.get(matchId) ?? 0;
  }

  // ---- Timers -------------------------------------------------

  /**
   * Ensure a timer set exists for the match and return it. Used by
   * `executeCountdown` to register the set BEFORE `setTimeout` returns
   * (M5 fix), closing the window where `clear` could run before the
   * timer handle was tracked.
   */
  ensureMatch(matchId: string): Set<NodeJS.Timeout> {
    let set = this.activeTimers.get(matchId);
    if (!set) {
      set = new Set();
      this.activeTimers.set(matchId, set);
    }
    return set;
  }

  addTimer(matchId: string, timer: NodeJS.Timeout): void {
    this.ensureMatch(matchId).add(timer);
  }

  clearTimers(matchId: string): void {
    const timers = this.activeTimers.get(matchId);
    if (timers) {
      for (const t of timers) {
        clearTimeout(t);
      }
      this.activeTimers.delete(matchId);
    }
  }

  hasTimers(matchId: string): boolean {
    return this.activeTimers.has(matchId);
  }

  // ---- Card-offer timers --------------------------------------

  ensureOfferTimers(matchId: string): Set<NodeJS.Timeout> {
    let set = this.activeOfferTimers.get(matchId);
    if (!set) {
      set = new Set();
      this.activeOfferTimers.set(matchId, set);
    }
    return set;
  }

  addOfferTimer(matchId: string, timer: NodeJS.Timeout): void {
    this.ensureOfferTimers(matchId).add(timer);
  }

  clearOfferTimers(matchId: string): void {
    const timers = this.activeOfferTimers.get(matchId);
    if (timers) {
      for (const t of timers) {
        clearTimeout(t);
      }
      this.activeOfferTimers.delete(matchId);
    }
  }

  hasOfferTimers(matchId: string): boolean {
    return this.activeOfferTimers.has(matchId);
  }

  getOfferTimerSet(matchId: string): Set<NodeJS.Timeout> | undefined {
    return this.activeOfferTimers.get(matchId);
  }

  // ---- Used questions (F2) ------------------------------------

  initUsedQuestions(matchId: string): void {
    this.usedQuestionIds.set(matchId, new Set());
  }

  markQuestionUsed(matchId: string, questionId: string): void {
    this.ensureUsedQuestions(matchId).add(questionId);
  }

  getUsedQuestions(matchId: string): Set<string> | undefined {
    return this.usedQuestionIds.get(matchId);
  }

  private ensureUsedQuestions(matchId: string): Set<string> {
    let set = this.usedQuestionIds.get(matchId);
    if (!set) {
      set = new Set();
      this.usedQuestionIds.set(matchId, set);
    }
    return set;
  }

  // ---- Expected answers (early termination) -------------------

  setExpectedAnswers(matchId: string, count: number): void {
    this.expectedAnswers.set(matchId, count);
  }

  getExpectedAnswers(matchId: string): number {
    return this.expectedAnswers.get(matchId) ?? 0;
  }

  // ---- H1 round-end idempotency -------------------------------

  /** Acquire the round-end guard. Returns false if already in flight. */
  beginEndRound(matchId: string): boolean {
    if (this.endingRounds.has(matchId)) return false;
    this.endingRounds.add(matchId);
    return true;
  }

  endEndRound(matchId: string): void {
    this.endingRounds.delete(matchId);
  }

  isEndingRound(matchId: string): boolean {
    return this.endingRounds.has(matchId);
  }

  // ---- B1 match-finish idempotency ----------------------------

  /** Acquire the match-finish guard. Returns false if already in flight. */
  beginFinish(matchId: string, runtimeGen?: number): boolean {
    if (this.finishingMatches.has(matchId)) return false;
    this.finishingMatches.add(matchId);
    const ownerGen = runtimeGen ?? this.runtimeGenerations.get(matchId);
    if (ownerGen !== undefined) {
      this.finishingGenerations.set(matchId, ownerGen);
    }
    return true;
  }

  endFinish(matchId: string, runtimeGen?: number): void {
    if (
      runtimeGen !== undefined &&
      this.finishingGenerations.get(matchId) !== runtimeGen
    ) {
      return;
    }
    this.finishingMatches.delete(matchId);
    this.finishingGenerations.delete(matchId);
    this.finishingPromises.delete(matchId);
  }

  isFinishing(matchId: string, runtimeGen?: number): boolean {
    if (!this.finishingMatches.has(matchId)) return false;
    if (runtimeGen === undefined) return true;
    return this.finishingGenerations.get(matchId) === runtimeGen;
  }

  /**
   * Store the in-flight `finishMatchLoop` promise so concurrent callers
   * can `awaitFinish(matchId)` instead of returning early and racing the
   * persist. Must be called AFTER `beginFinish` succeeds.
   */
  registerFinishPromise(matchId: string, promise: Promise<void>): void {
    this.finishingPromises.set(matchId, promise);
  }

  /**
   * Resolve when the in-flight `finishMatchLoop` for `matchId` settles.
   * Returns `Promise.resolve()` when no finish is in flight — caller-
   * friendly: never throws, never hangs. Awaits the same promise that
   * the runner created, so rejections propagate to the awaiter.
   */
  awaitFinish(matchId: string): Promise<void> {
    return this.finishingPromises.get(matchId) ?? Promise.resolve();
  }

  // ---- Post-persist match finalize tracking -------------------

  markPendingFinalize(matchId: string, runtimeGen: number): void {
    this.pendingFinalizeGenerations.set(matchId, runtimeGen);
  }

  clearPendingFinalize(matchId: string): void {
    this.pendingFinalizeGenerations.delete(matchId);
  }

  isPendingFinalize(matchId: string, runtimeGen: number): boolean {
    return this.pendingFinalizeGenerations.get(matchId) === runtimeGen;
  }

  // ---- Lifecycle ----------------------------------------------

  /**
   * Clear all timers and drop the per-match tracking maps. Mirrors the
   * cleanup done by `cancelMatchLoop` and the end of `finishMatchLoop`.
   * Does NOT touch the idempotency guards — those are released by their
   * own try/finally so a thrown error still frees the match.
   */
  disposeMatch(matchId: string): void {
    this.clearTimers(matchId);
    this.clearOfferTimers(matchId);
    this.usedQuestionIds.delete(matchId);
    this.expectedAnswers.delete(matchId);
    this.runtimeGenerations.delete(matchId);
    this.pendingFinalizeGenerations.delete(matchId);
    // NOTE: finishingPromises is intentionally NOT deleted here.
    // endFinish() is the sole method responsible for removing that entry so
    // that concurrent callers (e.g. forceFinishMatchForDisband) can still
    // awaitFinish() after disposeMatch is called during teardown.
  }

  /**
   * Dispose timers only if `matchId` is still on `expectedGeneration`, so a
   * stale async continuation from a superseded runtime cannot wipe timers
   * armed by a newer `resumeMatchLoop` / `startMatchLoop`.
   */
  disposeMatchIfRuntime(matchId: string, expectedGeneration: number): boolean {
    if (this.getRuntimeGeneration(matchId) !== expectedGeneration) {
      return false;
    }
    this.disposeMatch(matchId);
    return true;
  }
}
